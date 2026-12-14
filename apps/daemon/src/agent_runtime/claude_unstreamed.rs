//! What Claude Code writes to a session's transcript but never streams, read from the transcript
//! as it is written:
//! - the summary of a turn's Stop hooks ("Ran 2 stop hooks" with each error or feedback), after a
//!   round was announced and at the turn's result;
//! - what a background task reported that woke the idle session (a Monitor event), before the
//!   turn it began answers.
use super::{
    claude_messages::{TaskNotice, prompt_text},
    claude_unsupported,
};
use crate::agent::{ShellEnvironment, native_claude, native_records};
use serde_json::Value;
use std::{
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub(super) enum Row {
    /// An item the conversation shows as a replay does.
    Item(Value),
    /// A task's notice that woke the session, recorded as the message that began its turn.
    Woke(TaskNotice),
}

#[derive(Default)]
pub(super) struct Unstreamed {
    transcript: Option<PathBuf>,
    /// How much of the transcript the conversation already shows or was read.
    read: u64,
    /// A round of Stop hooks ran whose summary was not read yet.
    hooks: bool,
    /// Claude Code began a turn itself, which has not answered yet.
    waking: bool,
}

impl Unstreamed {
    /// Follows `session` from what its transcript holds now, which its history shows.
    pub(super) async fn follow(env: &ShellEnvironment, cwd: &Path, session: &str) -> Self {
        let transcript = find(env, cwd, session).await;
        let read = transcript
            .as_deref()
            .and_then(|path| std::fs::metadata(path).ok())
            .map_or(0, |file| file.len());
        Self {
            transcript,
            read,
            hooks: false,
            waking: false,
        }
    }

    /// Takes note of `frame` when it says a round of Stop hooks ran (the round's feedback to
    /// Claude, or the terminal's notice that a hook failed), or that the turn answers.
    pub(super) fn observe(&mut self, frame: &Value) {
        if matches!(
            frame["type"].as_str(),
            Some("stream_event" | "assistant" | "result")
        ) {
            self.waking = false;
        }
        let notice = frame["type"] == "system"
            && frame["subtype"] == "notification"
            && frame["key"] == "stop-hook-error";
        let content = &frame["message"]["content"];
        let feedback = frame["type"] == "user"
            && frame["isSynthetic"] == true
            && content
                .as_str()
                .or_else(|| content[0]["text"].as_str())
                .is_some_and(|text| text.starts_with("Stop hook feedback:"));
        self.hooks |= notice || feedback;
    }

    /// Claude Code began a turn nobody sent a prompt for: what woke it is read until it answers.
    pub(super) fn woke(&mut self) {
        self.waking = true;
    }

    pub(super) fn expecting(&self) -> bool {
        self.hooks || self.waking
    }

    /// The rows written since the last read. What woke the session is among them only while its
    /// turn has not answered; a later read passes it, as it would show out of place.
    pub(super) async fn take(
        &mut self,
        env: &ShellEnvironment,
        cwd: &Path,
        session: &str,
    ) -> Vec<Row> {
        if self.transcript.is_none() {
            self.transcript = find(env, cwd, session).await;
        }
        let Some(path) = self.transcript.clone() else {
            return Vec::new();
        };
        let from = self.read;
        let waking = self.waking;
        let Some((read, rows)) = native_records::read(move |_| appended(&path, from, waking)).await
        else {
            return Vec::new();
        };
        self.read = read;
        if rows.iter().any(|row| matches!(row, Row::Item(_))) {
            self.hooks = false;
        }
        rows
    }
}

async fn find(env: &ShellEnvironment, cwd: &Path, session: &str) -> Option<PathBuf> {
    let home = native_claude::config_dir(env);
    let folder = cwd.to_owned();
    let filename = format!("{session}.jsonl");
    native_records::read(move |deadline| {
        native_claude::find_transcript(&folder.join(home), Some(&folder), &filename, deadline)
    })
    .await
}

/// The rows in what was appended after `from` (with what woke the session if `waking`), and where
/// the last finished line ends.
fn appended(path: &Path, from: u64, waking: bool) -> Option<(u64, Vec<Row>)> {
    let mut file = std::fs::File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    if length <= from {
        // A rewritten transcript is history again.
        return Some((length, Vec::new()));
    }
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut bytes = Vec::new();
    file.take(length - from).read_to_end(&mut bytes).ok()?;
    let finished = bytes.iter().rposition(|byte| *byte == b'\n')? + 1;
    let rows = String::from_utf8_lossy(&bytes[..finished])
        .lines()
        .filter(|line| {
            line.contains("stop_hook_summary") || (waking && line.contains("<task-notification>"))
        })
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|record| {
            if record["type"] == "system" && record["subtype"] == "stop_hook_summary" {
                return claude_unsupported::record(&record).map(Row::Item);
            }
            if !waking || record["type"] != "user" {
                return None;
            }
            // A task's end has a frame of its own.
            TaskNotice::recorded(
                &prompt_text(&record["message"]["content"]),
                record["uuid"].as_str(),
            )
            .filter(|notice| !notice.ended)
            .map(Row::Woke)
        })
        .collect();
    Some((from + finished as u64, rows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn item(row: &Row) -> &Value {
        match row {
            Row::Item(item) => item,
            Row::Woke(notice) => &notice.row,
        }
    }

    #[test]
    fn a_summary_is_read_once_and_only_when_its_line_is_finished() {
        let path = std::env::temp_dir().join(format!("stoa-stop-{}", uuid::Uuid::new_v4()));
        let row = json!({"type":"system","subtype":"stop_hook_summary","hookCount":1,
            "hookErrors":["lint"]});
        std::fs::write(&path, "{\"type\":\"user\"}\n").unwrap();
        let (read, items) = appended(&path, 0, false).unwrap();
        assert!(items.is_empty());
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        write!(file, "{row}").unwrap();
        assert!(appended(&path, read, false).is_none());
        writeln!(file).unwrap();
        let (read, items) = appended(&path, read, false).unwrap();
        assert_eq!(
            item(&items[0])["message"],
            "Ran 1 stop hook\nStop hook error: lint"
        );
        assert!(appended(&path, read, false).unwrap().1.is_empty());
        std::fs::remove_file(path).unwrap();
    }

    /// Rows Claude Code 2.1.332 wrote when a Monitor event, then the Monitor's end, woke the idle
    /// session; neither was streamed.
    #[test]
    fn what_woke_the_session_is_read_only_while_it_wakes() {
        let event = json!({"type":"user","uuid":"a2b25422","origin":{"kind":"task-notification"},
            "message":{"role":"user","content":"<task-notification>\n<task-id>bp0gee3pe</task-id>\n<summary>Monitor event: \"Tick lines\"</summary>\n<event>tick-1</event>\n</task-notification>"}});
        let end = json!({"type":"user","uuid":"23adbeeb","origin":{"kind":"task-notification"},
            "message":{"role":"user","content":"<task-notification>\n<task-id>bp0gee3pe</task-id>\n<tool-use-id>toolu_01</tool-use-id>\n<status>completed</status>\n<summary>Monitor \"Tick lines\" stream ended</summary>\n<event>tick-2</event>\n</task-notification>"}});
        let path = std::env::temp_dir().join(format!("stoa-woke-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, format!("{event}\n{end}\n")).unwrap();
        assert!(appended(&path, 0, false).unwrap().1.is_empty());
        let (_, rows) = appended(&path, 0, true).unwrap();
        // The end is drawn from its own frame.
        assert_eq!(rows.len(), 1);
        let Row::Woke(notice) = &rows[0] else {
            panic!("not a wake");
        };
        assert_eq!(notice.row["callId"], "task_notification_a2b25422");
        assert_eq!(
            notice.row["detail"]["label"],
            "Monitor event: \"Tick lines\""
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn feedback_and_the_failure_notice_announce_a_round() {
        let mut hooks = Unstreamed::default();
        hooks.observe(&json!({"type":"user","message":{"content":"Stop hook feedback: x"}}));
        assert!(!hooks.expecting());
        hooks.observe(&json!({"type":"user","isSynthetic":true,
            "message":{"content":[{"type":"text","text":"Stop hook feedback:\n- fix"}]}}));
        assert!(hooks.expecting());
    }

    #[test]
    fn a_woken_turn_is_read_until_it_answers() {
        let mut rows = Unstreamed::default();
        rows.woke();
        rows.observe(&json!({"type":"system","subtype":"status","status":"requesting"}));
        assert!(rows.expecting());
        rows.observe(&json!({"type":"stream_event","event":{"type":"message_start"}}));
        assert!(!rows.expecting());
    }
}
