//! Read a submitted image from the Codex session that passed it to the model.
use super::{BASE64, ShellEnvironment, native_records};
use base64::Engine as _;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::Instant,
};
use uuid::Uuid;

pub(crate) async fn read_image(
    env: &ShellEnvironment,
    thread: &str,
    message: &str,
    index: u64,
) -> Option<(String, Vec<u8>)> {
    // Rollout names end in the native UUID. Never use an external identifier as a path.
    Uuid::parse_str(thread).ok()?;
    let home = codex_home(env)?;
    let thread = thread.to_owned();
    let message = message.to_owned();
    let index = usize::try_from(index).ok()?;
    native_records::read(move |stop| {
        find_rollouts(&home, &thread, stop)
            .iter()
            .find_map(|rollout| read_rollout(rollout, &message, index, stop))
    })
    .await
}

pub(crate) fn codex_home(env: &ShellEnvironment) -> Option<PathBuf> {
    if let Some(explicit) = env.get("CODEX_HOME").filter(|value| !value.is_empty()) {
        let home = PathBuf::from(explicit);
        return home.is_absolute().then_some(home);
    }
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env.get(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_owned()))
        .map(|home| home.join(".codex"))
}

/// The thread's rollout files. A reverted thread goes on in a new file named
/// `-{thread}_{rollout}.jsonl`, and the kept prefix stays in the earlier ones.
fn find_rollouts(home: &Path, thread: &str, stop: Instant) -> Vec<PathBuf> {
    let suffix = format!("-{thread}.jsonl");
    let continued = format!("-{thread}_");
    let mut found = Vec::new();
    let mut folders = vec![home.join("archived_sessions"), home.join("sessions")];
    while let Some(folder) = folders.pop() {
        if Instant::now() >= stop {
            return found;
        }
        let Ok(entries) = fs::read_dir(folder) else {
            continue;
        };
        let mut dirs = Vec::new();
        for entry in entries.flatten() {
            if Instant::now() >= stop {
                return found;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                dirs.push(entry.path());
            } else if kind.is_file()
                && let Some(name) = entry.file_name().to_str()
                && name.starts_with("rollout-")
                && (name.ends_with(&suffix)
                    || (name.contains(&continued) && name.ends_with(".jsonl")))
            {
                found.push(entry.path());
            }
        }
        dirs.sort_unstable();
        folders.extend(dirs);
    }
    found
}

enum Image {
    Url(String),
    Local(String),
}

fn read_rollout(
    file: &Path,
    message_id: &str,
    index: usize,
    stop: Instant,
) -> Option<(String, Vec<u8>)> {
    let (turn, images) = find_message(file, message_id, stop)?;
    let paths: HashSet<_> = images
        .iter()
        .filter_map(|image| match image {
            Image::Local(path) => Some(path.as_str()),
            Image::Url(_) => None,
        })
        .collect();
    let stored = read_sent(file, turn.as_deref(), &paths, stop);
    images
        .iter()
        .filter_map(|image| match image {
            Image::Url(url) => data_url(url),
            Image::Local(path) => data_url(stored.get(path)?),
        })
        .nth(index)
        .and_then(|(mime, data)| Some((mime.to_owned(), BASE64.decode(data).ok()?)))
}

fn data_url(url: &str) -> Option<(&str, &str)> {
    let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
    (!mime.is_empty() && !mime.contains([';', ','])).then_some((mime, data))
}

fn find_message(file: &Path, id: &str, stop: Instant) -> Option<(Option<String>, Vec<Image>)> {
    native_records::scan(file, stop, |line| {
        if !line.contains(id) || !line.contains("UserMessage") {
            return None;
        }
        let frame: Value = serde_json::from_str(line).ok()?;
        let payload = &frame["payload"];
        let item = &payload["item"];
        if item["type"] != "UserMessage" || item["id"] != id {
            return None;
        }
        let images = item["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| match part["type"].as_str()? {
                "local_image" | "localImage" => Some(Image::Local(part["path"].as_str()?.into())),
                "image" => Some(Image::Url(
                    part["url"]
                        .as_str()
                        .or_else(|| part["image_url"].as_str())?
                        .into(),
                )),
                _ => None,
            })
            .collect();
        Some((payload["turn_id"].as_str().map(str::to_owned), images))
    })
}

fn read_sent(
    file: &Path,
    turn: Option<&str>,
    paths: &HashSet<&str>,
    stop: Instant,
) -> HashMap<String, String> {
    let mut sent = HashMap::new();
    if paths.is_empty() {
        return sent;
    }
    native_records::scan::<()>(file, stop, |line| {
        if !line.contains("\"input_image\"") {
            return None;
        }
        let frame: Value = serde_json::from_str(line).ok()?;
        let message = &frame["payload"];
        if message["type"] != "message" || message["role"] != "user" {
            return None;
        }
        let native_turn = message["internal_chat_message_metadata_passthrough"]["turn_id"].as_str();
        if turn
            .zip(native_turn)
            .is_some_and(|(expected, actual)| expected != actual)
        {
            return None;
        }
        let mut current = None;
        for part in message["content"].as_array().into_iter().flatten() {
            match part["type"].as_str() {
                Some("input_text") => {
                    if let Some(text) = part["text"].as_str() {
                        if text == "</image>" {
                            current = None;
                        } else if let Some(path) = image_opening(text) {
                            current = Some(path);
                        }
                    }
                }
                Some("input_image") => {
                    if let Some(path) = current
                        && paths.contains(path)
                        && let Some(url) = part["image_url"].as_str()
                    {
                        sent.entry(path.into()).or_insert_with(|| url.into());
                    }
                }
                _ => {}
            }
        }
        (sent.len() == paths.len()).then_some(())
    });
    sent
}

fn image_opening(text: &str) -> Option<&str> {
    let attributes = text.strip_prefix("<image name=")?.strip_suffix("\">")?;
    let (name, path) = attributes.split_once("path=\"")?;
    (!name.contains('>')).then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs::File, io::Write};

    #[tokio::test]
    async fn reads_inline_and_recorded_paths_and_omits_images_codex_did_not_send() {
        let root = std::env::temp_dir().join(format!("stoa-codex-images-{}", Uuid::now_v7()));
        let thread = Uuid::now_v7().to_string();
        let archive = root.join("archived_sessions");
        fs::create_dir_all(&archive).unwrap();
        let mut rollout =
            File::create(archive.join(format!("rollout-2026-11-21-{thread}.jsonl"))).unwrap();
        for record in [
            json!({"payload":{"turn_id":"right-turn","item":{"type":"UserMessage","id":"message",
                "content":[{"type":"local_image","path":"missing.png"},{"type":"image","url":"data:image/png;base64,AQ=="},{"type":"localImage","path":"C:\\test\\a.png"}]}}}),
            json!({"payload":{"type":"message","role":"user","internal_chat_message_metadata_passthrough":{"turn_id":"wrong-turn"},
                "content":[{"type":"input_text","text":"<image name=[Image #1] path=\"C:\\test\\a.png\">"},{"type":"input_image","image_url":"data:image/png;base64,Aw=="}]}}),
            json!({"payload":{"type":"message","role":"user","internal_chat_message_metadata_passthrough":{"turn_id":"right-turn"},
                "content":[{"type":"input_text","text":"<image name=[Image #2] path=\"C:\\test\\a.png\">"},{"type":"input_image","image_url":"data:image/png;base64,Ag=="}]}}),
        ] {
            writeln!(rollout, "{record}").unwrap();
        }
        drop(rollout);
        let local = ShellEnvironment::from([("CODEX_HOME".into(), root.to_str().unwrap().into())]);
        assert_eq!(
            read_image(&local, &thread, "message", 0).await,
            Some(("image/png".into(), vec![1]))
        );
        assert_eq!(
            read_image(&local, &thread, "message", 1).await,
            Some(("image/png".into(), vec![2]))
        );
        assert!(read_image(&local, &thread, "message", 2).await.is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn reads_images_on_both_sides_of_a_revert() {
        let root = std::env::temp_dir().join(format!("stoa-codex-revert-{}", Uuid::now_v7()));
        let thread = Uuid::now_v7().to_string();
        let day = root.join("sessions/2026/12/02");
        fs::create_dir_all(&day).unwrap();
        for (name, message, byte) in [
            (
                format!("rollout-2026-12-02T10-44-37-{thread}.jsonl"),
                "kept",
                "AQ==",
            ),
            (
                format!(
                    "rollout-2026-12-02T10-44-43-{thread}_{}.jsonl",
                    Uuid::now_v7()
                ),
                "after",
                "Ag==",
            ),
        ] {
            let record = json!({"payload":{"item":{"type":"UserMessage","id":message,
                "content":[{"type":"image","url":format!("data:image/png;base64,{byte}")}]}}});
            fs::write(day.join(name), format!("{record}\n")).unwrap();
        }
        let local = ShellEnvironment::from([("CODEX_HOME".into(), root.to_str().unwrap().into())]);
        assert_eq!(
            read_image(&local, &thread, "kept", 0).await,
            Some(("image/png".into(), vec![1]))
        );
        assert_eq!(
            read_image(&local, &thread, "after", 0).await,
            Some(("image/png".into(), vec![2]))
        );
        fs::remove_dir_all(root).unwrap();
    }
}
