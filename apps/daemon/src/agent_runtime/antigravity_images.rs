//! Read submitted images from Antigravity's native session transcript and upload directory.
use super::antigravity_settings;
use crate::agent::{ShellEnvironment, native_records};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

const STEP_PREFIX: &str = "step:";
const MAX_IMAGE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct MediaEntry {
    pub mime_type: String,
    pub uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PromptRecord {
    pub step_index: u64,
    pub text: String,
    pub truncated: bool,
    pub media: Vec<MediaEntry>,
}

impl PromptRecord {
    pub(super) fn matches_text(&self, expected: &str, allow_prefix: bool) -> bool {
        if text_matches(&self.text, expected, allow_prefix) {
            return true;
        }
        if !self.truncated {
            return false;
        }
        let expected = expected.trim();
        let Some((head, tail)) = split_truncated(self.text.trim()) else {
            return false;
        };
        if head.is_empty() || !expected.starts_with(head) {
            return false;
        }
        allow_prefix || (expected.ends_with(tail) && head.len() + tail.len() < expected.len())
    }
}

fn split_truncated(text: &str) -> Option<(&str, &str)> {
    const OPEN: &str = "\n<truncated ";
    const CLOSE: &str = " bytes>\n";
    let start = text.find(OPEN)?;
    let rest = &text[start + OPEN.len()..];
    let close = rest.find(CLOSE)?;
    let digits = &rest[..close];
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some((&text[..start], &rest[close + CLOSE.len()..]))
}

#[derive(Debug, Clone)]
pub(super) struct PendingPrompt {
    pub turn_id: String,
    pub client_message_id: String,
    pub text: String,
    pub image_count: usize,
    pub has_details: bool,
}

pub(super) fn prompt_id(step_index: u64) -> String {
    format!("{STEP_PREFIX}{step_index}")
}

pub(super) fn parse_prompt_id(id: &str) -> Option<u64> {
    id.strip_prefix(STEP_PREFIX)?.parse::<u64>().ok()
}

pub(super) fn text_matches(recorded: &str, expected: &str, allow_prefix: bool) -> bool {
    let recorded = recorded.trim();
    let expected = expected.trim();
    if recorded == expected {
        return true;
    }
    allow_prefix && !expected.is_empty() && recorded.starts_with(expected)
}

pub(super) fn resolve_pending(
    prompts: &[PromptRecord],
    mut after_step: Option<u64>,
    pending: &VecDeque<PendingPrompt>,
) -> Vec<(usize, u64)> {
    let mut resolved = Vec::new();
    for (index, item) in pending.iter().enumerate() {
        let Some(found) = prompts.iter().find(|record| {
            after_step.is_none_or(|step| record.step_index > step)
                && record.matches_text(&item.text, item.has_details)
                && if item.image_count == 0 {
                    record.media.is_empty()
                } else {
                    !record.media.is_empty()
                }
        }) else {
            break;
        };
        after_step = Some(found.step_index);
        resolved.push((index, found.step_index));
    }
    resolved
}

pub(super) async fn list_prompts(
    env: &ShellEnvironment,
    arguments: &[String],
    session_id: &str,
) -> Vec<PromptRecord> {
    let Some(brain_dir) = session_brain_dir(env, arguments, session_id) else {
        return Vec::new();
    };
    let transcript = transcript_path(&brain_dir);
    native_records::read(move |stop| {
        let mut prompts = Vec::new();
        native_records::scan::<()>(&transcript, stop, |line| {
            if !line.contains("\"USER_INPUT\"") {
                return None;
            }
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                return None;
            };
            if record["type"] != "USER_INPUT" {
                return None;
            }
            let step_index = record["step_index"].as_u64()?;
            let text = record["content"]
                .as_str()
                .map(extract_user_request)
                .unwrap_or_default();
            let truncated = record["truncated_fields"]
                .as_array()
                .is_some_and(|fields| fields.iter().any(|field| field == "content"));
            let media = parse_media(&record["media"]);
            prompts.push(PromptRecord {
                step_index,
                text,
                truncated,
                media,
            });
            None
        });
        Some(prompts)
    })
    .await
    .unwrap_or_default()
}

pub(super) async fn read_image(
    env: &ShellEnvironment,
    arguments: &[String],
    session_id: &str,
    step_index: u64,
    index: u64,
) -> Option<(String, Vec<u8>)> {
    let index = usize::try_from(index).ok()?;
    let brain_dir = session_brain_dir(env, arguments, session_id)?;
    let transcript = transcript_path(&brain_dir);
    native_records::read(move |stop| {
        let entry = native_records::scan(&transcript, stop, |line| {
            if !line.contains("\"USER_INPUT\"") || !line.contains("\"media\"") {
                return None;
            }
            let record: Value = serde_json::from_str(line).ok()?;
            if record["type"] != "USER_INPUT" || record["step_index"].as_u64() != Some(step_index) {
                return None;
            }
            Some(parse_media(&record["media"]).into_iter().nth(index))
        })
        .flatten()?;
        let bytes = read_session_file(&brain_dir, Path::new(&entry.uri))?;
        Some((entry.mime_type, bytes))
    })
    .await
}

pub(super) fn session_brain_dir(
    env: &ShellEnvironment,
    arguments: &[String],
    session_id: &str,
) -> Option<PathBuf> {
    // Antigravity stores each session under `<app_data_dir>/brain/<uuid>`. Never accept an
    // external identifier that is not a UUID as a path segment.
    Uuid::parse_str(session_id).ok()?;
    Some(
        antigravity_settings::app_data_dir(env, arguments)?
            .join("brain")
            .join(session_id),
    )
}

pub(super) fn transcript_path(brain_dir: &Path) -> PathBuf {
    brain_dir
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl")
}

fn parse_media(value: &Value) -> Vec<MediaEntry> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let mime = item["mime_type"].as_str()?;
            if !valid_image_mime(mime) {
                return None;
            }
            let uri = item["uri"].as_str().filter(|uri| !uri.is_empty())?;
            Some(MediaEntry {
                mime_type: mime.to_owned(),
                uri: uri.to_owned(),
            })
        })
        .collect()
}

fn valid_image_mime(mime: &str) -> bool {
    mime.starts_with("image/")
        && mime.len() > 6
        && mime[6..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+-.".contains(&byte))
}

fn read_session_file(brain_dir: &Path, path: &Path) -> Option<Vec<u8>> {
    if !path.is_absolute() {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let canonical_brain = fs::canonicalize(brain_dir).ok()?;
    let canonical_file = fs::canonicalize(path).ok()?;
    if !canonical_file.starts_with(&canonical_brain) {
        return None;
    }
    fs::read(&canonical_file).ok()
}

pub(super) fn extract_user_request(content: &str) -> String {
    let Some(start) = content.find("<USER_REQUEST>") else {
        return content.to_owned();
    };
    let rest = &content[start + "<USER_REQUEST>".len()..];
    let Some(end) = rest
        .find("</USER_REQUEST>\n<ADDITIONAL_METADATA>")
        .or_else(|| rest.find("</USER_REQUEST>\r\n<ADDITIONAL_METADATA>"))
        .or_else(|| rest.find("</USER_REQUEST>"))
    else {
        return content.to_owned();
    };
    let body = &rest[..end];
    let body = body
        .strip_prefix("\r\n")
        .or_else(|| body.strip_prefix('\n'))
        .unwrap_or(body);
    let body = body
        .strip_suffix("\r\n")
        .or_else(|| body.strip_suffix('\n'))
        .unwrap_or(body);
    body.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn extracts_user_request_across_line_endings_empty_bodies_and_quoted_tags() {
        assert_eq!(
            extract_user_request(
                "<USER_REQUEST>\n이 오류 무시해도 돼?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n..."
            ),
            "이 오류 무시해도 돼?"
        );
        assert_eq!(
            extract_user_request("<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n..."),
            ""
        );
        assert_eq!(
            extract_user_request("<USER_REQUEST>\r\nfirst\r\nsecond\r\n</USER_REQUEST>"),
            "first\r\nsecond"
        );
        assert_eq!(
            extract_user_request(
                "<USER_REQUEST>\nquote </USER_REQUEST> inside\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n..."
            ),
            "quote </USER_REQUEST> inside"
        );
        assert_eq!(extract_user_request("plain text"), "plain text");
    }

    #[test]
    fn matches_truncated_user_request_records_when_marked_truncated() {
        let truncated = PromptRecord {
            step_index: 4,
            text: "start of long prompt\n<truncated 12345 bytes>\nend of long prompt".into(),
            truncated: true,
            media: vec![MediaEntry {
                mime_type: "image/png".into(),
                uri: "/tmp/img.png".into(),
            }],
        };
        assert!(truncated.matches_text(
            "start of long prompt middle body omitted by compact log end of long prompt",
            false
        ));
        assert!(!truncated.matches_text("start of long prompt different ending", false));
        assert!(truncated.matches_text("start of long prompt middle body", true));

        let untruncated = PromptRecord {
            truncated: false,
            ..truncated
        };
        assert!(!untruncated.matches_text(
            "start of long prompt middle body omitted by compact log end of long prompt",
            false
        ));
    }

    #[tokio::test]
    async fn lists_prompts_and_reads_validated_session_images() {
        let root = std::env::temp_dir().join(format!("stoa-agy-images-{}", Uuid::now_v7()));
        let session = Uuid::now_v7().to_string();
        let brain = root.join(".custom/cli/brain").join(&session);
        let logs = brain.join(".system_generated/logs");
        let uploads = brain.join(".user_uploaded");
        fs::create_dir_all(&logs).unwrap();
        fs::create_dir_all(&uploads).unwrap();

        let first_png = uploads.join("uploaded_media_1.png");
        let second_jpg = uploads.join("uploaded_media_2.jpg");
        let outside = root.join("secret.png");
        fs::write(&first_png, b"\x89PNGone").unwrap();
        fs::write(&second_jpg, b"\xff\xd8two").unwrap();
        fs::write(&outside, b"secret").unwrap();

        let mut transcript = fs::File::create(logs.join("transcript.jsonl")).unwrap();
        for record in [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\n첫 질문\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n",
                "media": [
                    {"mime_type": "image/png", "uri": first_png},
                    {"mime_type": "image/jpeg", "uri": second_jpg},
                    {"mime_type": "application/pdf", "uri": first_png}
                ]
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "content": "답변"
            }),
            json!({
                "step_index": 12,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n",
                "media": [
                    {"mime_type": "image/png", "uri": outside}
                ]
            }),
        ] {
            writeln!(transcript, "{record}").unwrap();
        }
        drop(transcript);

        let env = ShellEnvironment::from([("HOME".into(), root.to_str().unwrap().into())]);
        let args = vec![
            "acp".into(),
            "--gemini-dir=.custom".into(),
            "--app-data-dir".into(),
            "cli".into(),
        ];

        let prompts = list_prompts(&env, &args, &session).await;
        assert_eq!(prompts.len(), 2);
        assert_eq!(prompts[0].step_index, 0);
        assert_eq!(prompts[0].text, "첫 질문");
        assert_eq!(prompts[0].media.len(), 2);
        assert_eq!(prompts[1].step_index, 12);
        assert_eq!(prompts[1].text, "");

        assert_eq!(
            read_image(&env, &args, &session, 0, 0).await,
            Some(("image/png".into(), b"\x89PNGone".to_vec()))
        );
        assert_eq!(
            read_image(&env, &args, &session, 0, 1).await,
            Some(("image/jpeg".into(), b"\xff\xd8two".to_vec()))
        );
        assert!(read_image(&env, &args, &session, 0, 2).await.is_none());
        // Files outside the session's brain directory are refused.
        assert!(read_image(&env, &args, &session, 12, 0).await.is_none());
        // Non-UUID session IDs are refused.
        assert!(read_image(&env, &args, "../escape", 0, 0).await.is_none());

        #[cfg(unix)]
        {
            let link = uploads.join("link.png");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let mut transcript = fs::OpenOptions::new()
                .append(true)
                .open(logs.join("transcript.jsonl"))
                .unwrap();
            writeln!(
                transcript,
                "{}",
                json!({
                    "step_index": 20,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "content": "<USER_REQUEST>\nsymlink\n</USER_REQUEST>",
                    "media": [{"mime_type": "image/png", "uri": link}]
                })
            )
            .unwrap();
            drop(transcript);
            assert!(read_image(&env, &args, &session, 20, 0).await.is_none());
        }

        fs::remove_dir_all(root).unwrap();
    }
}
