//! Editing an agent's JSON settings file in place, as its CLI would: keys keep their order.
use crate::error::{DaemonError, DaemonResult};
use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{MapAccess, SeqAccess, Visitor},
    ser::{SerializeMap, SerializeSeq},
};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// A JSON value whose objects keep their keys in the order the file has them. The workspace's
/// `serde_json` sorts object keys, which would reorder a person's settings file.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    /// Sets a nested key, creating objects on the way; `None` removes it. A key that exists keeps
    /// its place; a new one goes last.
    pub(crate) fn set(&mut self, path: &[&str], value: Option<Json>) {
        let Json::Object(entries) = self else {
            return;
        };
        let Some((key, rest)) = path.split_first() else {
            return;
        };
        let position = entries.iter().position(|(name, _)| name == key);
        if rest.is_empty() {
            match (position, value) {
                (Some(index), None) => {
                    entries.remove(index);
                }
                (Some(index), Some(value)) => entries[index].1 = value,
                (None, Some(value)) => entries.push(((*key).to_owned(), value)),
                (None, None) => {}
            }
            return;
        }
        match position {
            Some(index) if matches!(entries[index].1, Json::Object(_)) => {
                entries[index].1.set(rest, value);
            }
            _ if value.is_none() => {}
            Some(index) => {
                let mut created = Json::Object(Vec::new());
                created.set(rest, value);
                entries[index].1 = created;
            }
            None => {
                let mut created = Json::Object(Vec::new());
                created.set(rest, value);
                entries.push(((*key).to_owned(), created));
            }
        }
    }
}

impl From<&serde_json::Value> for Json {
    fn from(value: &serde_json::Value) -> Self {
        use serde_json::Value;
        match value {
            Value::Null => Json::Null,
            Value::Bool(value) => Json::Bool(*value),
            Value::Number(number) => Json::Number(number.clone()),
            Value::String(text) => Json::String(text.clone()),
            Value::Array(items) => Json::Array(items.iter().map(Json::from).collect()),
            Value::Object(fields) => Json::Object(
                fields
                    .iter()
                    .map(|(key, value)| (key.clone(), Json::from(value)))
                    .collect(),
            ),
        }
    }
}

impl From<&str> for Json {
    fn from(text: &str) -> Self {
        Json::String(text.to_owned())
    }
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Json::Null => serializer.serialize_unit(),
            Json::Bool(value) => serializer.serialize_bool(*value),
            Json::Number(number) => number.serialize(serializer),
            Json::String(text) => serializer.serialize_str(text),
            Json::Array(items) => {
                let mut sequence = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    sequence.serialize_element(item)?;
                }
                sequence.end()
            }
            Json::Object(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (key, value) in entries {
                    map.serialize_entry(key, value)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct JsonVisitor;
        impl<'de> Visitor<'de> for JsonVisitor {
            type Value = Json;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_none<E>(self) -> Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_bool<E>(self, value: bool) -> Result<Json, E> {
                Ok(Json::Bool(value))
            }
            fn visit_i64<E>(self, value: i64) -> Result<Json, E> {
                Ok(Json::Number(value.into()))
            }
            fn visit_u64<E>(self, value: u64) -> Result<Json, E> {
                Ok(Json::Number(value.into()))
            }
            fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<Json, E> {
                serde_json::Number::from_f64(value)
                    .map(Json::Number)
                    .ok_or_else(|| E::custom("not a JSON number"))
            }
            fn visit_str<E>(self, value: &str) -> Result<Json, E> {
                Ok(Json::String(value.to_owned()))
            }
            fn visit_string<E>(self, value: String) -> Result<Json, E> {
                Ok(Json::String(value))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Json, A::Error> {
                let mut values = Vec::new();
                while let Some(value) = items.next_element()? {
                    values.push(value);
                }
                Ok(Json::Array(values))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
                // As JSON.parse: a repeated key keeps its first place and its last value.
                let mut entries: Vec<(String, Json)> = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, Json>()? {
                    match entries.iter_mut().find(|(name, _)| *name == key) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((key, value)),
                    }
                }
                Ok(Json::Object(entries))
            }
        }
        deserializer.deserialize_any(JsonVisitor)
    }
}

/// Edits a JSON settings file in place: keys keep their order, the file is replaced atomically
/// with the permissions it had (a new file gets the usual ones, as the CLI makes it), a symbolic
/// link stays and its target is edited (or made, when the link names a file not there yet), and if
/// the file changes while being edited (the CLI wrote it) the edit starts over from what is there
/// now instead of overwriting it. A file the CLI reads with a byte order mark or as UTF-16 is
/// written back as UTF-8, as the CLI writes it. A file that is not a JSON object is left alone.
pub(crate) fn edit(file: &Path, change: impl Fn(&mut Json)) -> DaemonResult<()> {
    let target = link_target(file)?;
    for _ in 0..3 {
        let original = read_bytes(&target)?;
        let text = decode(&original).ok_or_else(|| not_json(file))?;
        let mut settings = if text.trim().is_empty() {
            Json::Object(Vec::new())
        } else {
            serde_json::from_str(&text).map_err(|_| not_json(file))?
        };
        if !matches!(settings, Json::Object(_)) {
            return Err(DaemonError::configuration(format!(
                "{} does not hold a JSON object, so it was left as it is",
                file.display()
            )));
        }
        change(&mut settings);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temporary = target.with_file_name(format!(
            "{}.{}.tmp",
            target
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            uuid::Uuid::new_v4()
        ));
        let mut text = serde_json::to_string_pretty(&settings)?;
        text.push('\n');
        std::fs::write(&temporary, text)?;
        if let Ok(metadata) = std::fs::metadata(&target) {
            std::fs::set_permissions(&temporary, metadata.permissions())?;
        }
        if digest(&read_bytes(&target)?) != digest(&original) {
            let _ = std::fs::remove_file(&temporary);
            continue;
        }
        std::fs::rename(&temporary, &target)?;
        return Ok(());
    }
    Err(DaemonError::configuration(format!(
        "{} kept changing while it was saved; try again",
        file.display()
    )))
}

fn not_json(file: &Path) -> DaemonError {
    DaemonError::configuration(format!(
        "{} is not valid JSON, so it was left as it is",
        file.display()
    ))
}

/// The file a settings path names: a symbolic link's target, even one not made yet, or the path
/// itself.
fn link_target(file: &Path) -> DaemonResult<PathBuf> {
    match std::fs::canonicalize(file) {
        Ok(target) => Ok(target),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Follows each link of a chain to the file not there yet, as creating it through the
            // link would; past 40 links the system gives up too.
            let mut target = file.to_path_buf();
            for _ in 0..40 {
                match std::fs::symlink_metadata(&target) {
                    Ok(metadata) if metadata.file_type().is_symlink() => {
                        let link = std::fs::read_link(&target)?;
                        target = target
                            .parent()
                            .map_or(link.clone(), |folder| folder.join(&link));
                    }
                    _ => return Ok(target),
                }
            }
            Err(std::io::Error::other(format!("{} links in a loop", file.display())).into())
        }
        Err(error) => Err(error.into()),
    }
}

fn read_bytes(file: &Path) -> DaemonResult<Vec<u8>> {
    match std::fs::read(file) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Settings text as the agent CLIs decode it: UTF-8, or UTF-16 with a byte order mark; a byte order
/// mark is not part of the text.
pub(crate) fn decode(bytes: &[u8]) -> Option<String> {
    let utf16 = |little: bool| {
        let units = bytes[2..]
            .chunks_exact(2)
            .map(|pair| {
                if little {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                }
            })
            .collect::<Vec<_>>();
        String::from_utf16(&units).ok()
    };
    match bytes {
        [0xff, 0xfe, ..] => utf16(true),
        [0xfe, 0xff, ..] => utf16(false),
        [0xef, 0xbb, 0xbf, rest @ ..] => String::from_utf8(rest.to_vec()).ok(),
        _ => String::from_utf8(bytes.to_vec()).ok(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory() -> PathBuf {
        let path = std::env::temp_dir().join(format!("stoa-json-file-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn an_edit_keeps_the_other_keys_their_order_and_the_file_mode() {
        let folder = directory();
        let file = folder.join("settings.json");
        std::fs::write(
            &file,
            "{\"theme\":\"dark\",\"model\":\"opus\",\"permissions\":{\"allow\":[\"Bash(ls)\"]},\"n\":1.5}",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        edit(&file, |settings| {
            settings.set(&["model"], Some("sonnet".into()));
            settings.set(&["permissions", "defaultMode"], Some("plan".into()));
            settings.set(
                &["modelSettings", "claude-x", "effortLevel"],
                Some("high".into()),
            );
            settings.set(&["theme"], None);
            settings.set(&["absent", "deep"], None);
        })
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "{\n  \"model\": \"sonnet\",\n  \"permissions\": {\n    \"allow\": [\n      \"Bash(ls)\"\n    ],\n    \"defaultMode\": \"plan\"\n  },\n  \"n\": 1.5,\n  \"modelSettings\": {\n    \"claude-x\": {\n      \"effortLevel\": \"high\"\n    }\n  }\n}\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn a_file_that_is_not_an_object_is_left_alone() {
        let folder = directory();
        let file = folder.join("settings.json");
        for text in ["[1]", "{not json"] {
            std::fs::write(&file, text).unwrap();
            assert!(edit(&file, |_| {}).is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        }
    }

    #[test]
    fn a_file_with_a_byte_order_mark_is_edited_and_written_as_utf8() {
        let folder = directory();
        let file = folder.join("settings.json");
        let utf16 = [0xff, 0xfe]
            .into_iter()
            .chain("{\"a\":1}".encode_utf16().flat_map(u16::to_le_bytes))
            .collect::<Vec<u8>>();
        for bytes in ["\u{feff}{\"a\":1}".as_bytes().to_vec(), utf16] {
            std::fs::write(&file, bytes).unwrap();
            edit(&file, |settings| settings.set(&["b"], Some("c".into()))).unwrap();
            assert_eq!(
                std::fs::read_to_string(&file).unwrap(),
                "{\n  \"a\": 1,\n  \"b\": \"c\"\n}\n"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_file_not_made_yet_stays_a_link() {
        let folder = directory();
        let link = folder.join("settings.json");
        std::os::unix::fs::symlink("current.json", &link).unwrap();
        std::os::unix::fs::symlink("dotfiles-settings.json", folder.join("current.json")).unwrap();
        edit(&link, |settings| {
            settings.set(&["model"], Some("opus".into()))
        })
        .unwrap();
        for name in ["settings.json", "current.json"] {
            let metadata = std::fs::symlink_metadata(folder.join(name)).unwrap();
            assert!(metadata.file_type().is_symlink(), "{name}");
        }
        assert!(
            std::fs::read_to_string(folder.join("dotfiles-settings.json"))
                .unwrap()
                .contains("opus")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_settings_file_stays_a_link() {
        let folder = directory();
        let target = folder.join("real.json");
        std::fs::write(&target, "{}").unwrap();
        let link = folder.join("settings.json");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        edit(&link, |settings| {
            settings.set(&["model"], Some("opus".into()))
        })
        .unwrap();
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(std::fs::read_to_string(&target).unwrap().contains("opus"));
    }
}
