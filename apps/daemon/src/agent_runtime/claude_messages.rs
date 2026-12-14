//! Claude's user-facing prompt text and the sender recorded for an agent message.
use super::{live_state::HistoryRow, timeline::RecordedOutcome};
use serde_json::{Value, json};
use std::sync::LazyLock;

static ANSI: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").expect("ANSI control sequence"));

pub(super) fn prompt_text(content: &Value) -> String {
    content.as_str().map(str::to_owned).unwrap_or_else(|| {
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    })
}

fn tag<'a>(value: &'a str, name: &str) -> Option<&'a str> {
    let (_, body) = value.split_once(&format!("<{name}>"))?;
    let (body, _) = body.split_once(&format!("</{name}>"))?;
    Some(body.trim())
}

pub(super) fn command_prompt(text: &str) -> Option<String> {
    if !text.trim_start().starts_with("<command-") {
        return None;
    }
    let command = tag(text, "command-name").or_else(|| tag(text, "command-message"))?;
    if command.is_empty() {
        return None;
    }
    let name = if command.starts_with('/') {
        command.to_owned()
    } else {
        format!("/{command}")
    };
    match tag(text, "command-args").filter(|args| !args.is_empty()) {
        Some(args) => Some(format!("{name} {args}")),
        None => Some(name),
    }
}

pub(super) fn local_output(content: &Value) -> Option<Vec<Value>> {
    let parts = if let Some(text) = content.as_str() {
        vec![text.trim()]
    } else {
        content
            .as_array()?
            .iter()
            .map(|block| {
                (block["type"] == "text").then_some(())?;
                block["text"].as_str().map(str::trim)
            })
            .collect::<Option<Vec<_>>>()?
    };
    let mut notices = Vec::new();
    let mut recognized = false;
    for part in parts.into_iter().filter(|part| !part.is_empty()) {
        let name = if part.starts_with("<local-command-stdout") {
            "local-command-stdout"
        } else if part.starts_with("<local-command-stderr") {
            "local-command-stderr"
        } else {
            return None;
        };
        recognized = true;
        let text = ANSI.replace_all(tag(part, name).unwrap_or_default(), "");
        let text = text.trim();
        if !text.is_empty() && text != "(no content)" {
            notices.push(json!({"type":"notification","level":if name=="local-command-stderr"{"error"}else{"info"},
                "message":text,"markdown":true}));
        }
    }
    recognized.then_some(notices)
}

/// The record Claude Code leaves when a stop interrupts a turn, during a tool call or not.
const INTERRUPTED: [&str; 2] = [
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
];

/**
 * The rows for a user message that is only interrupt records, one for each, as Claude Code's
 * terminal draws them: the dim `Interrupted · What should Claude do instead?` in their place.
 */
pub(super) fn interrupted(content: &Value) -> Option<Vec<Value>> {
    let texts = if let Some(text) = content.as_str() {
        vec![text]
    } else {
        content
            .as_array()?
            .iter()
            .map(|block| (block["type"] == "text").then(|| block["text"].as_str())?)
            .collect::<Option<Vec<_>>>()?
    };
    (!texts.is_empty() && texts.iter().all(|text| INTERRUPTED.contains(&text.trim()))).then(|| {
        texts
            .iter()
            .map(|_| {
                json!({"type":"notification","level":"info",
                    "message":"Interrupted · What should Claude do instead?",
                    "messageText":{"kind":"claude.turnInterrupted"}})
            })
            .collect()
    })
}

/// The SDK mirrors this transcript flag in snake case. Retry records are system
/// messages and have no terminal outcome.
pub(super) fn assistant_outcome(record: &Value) -> Option<RecordedOutcome> {
    if record["type"] != "assistant" {
        return None;
    }
    if record["isApiErrorMessage"] == true || record["is_api_error_message"] == true {
        Some(RecordedOutcome::Failed)
    } else if record["isAbortedMidStream"] == true || record["aborted"] == true {
        Some(RecordedOutcome::Interrupted)
    } else {
        None
    }
}

pub(super) fn api_error_item(record: &Value) -> Option<Value> {
    let message = prompt_text(&record["message"]["content"]);
    (!message.is_empty()).then(|| json!({"type":"error","message":message}))
}

pub(super) fn outcome_row(
    record: &Value,
    turn: Option<&str>,
    outcome: RecordedOutcome,
) -> HistoryRow {
    HistoryRow {
        item: outcome.item(),
        turn: turn.map(str::to_owned),
        message: record["uuid"].as_str().map(str::to_owned),
        time: record["timestamp"]
            .as_str()
            .filter(|stamp| stamp.parse::<jiff::Timestamp>().is_ok())
            .map(str::to_owned),
    }
}

/**
 * The MCP servers Claude Code reports, in a turn's `init`, as failed to start, as the warnings
 * Codex's startup reports fill. A server that needs a sign-in is not a warning: the terminal only
 * counts those on its `/status` screen.
 */
pub(super) fn mcp_warnings(servers: &Value) -> Vec<Value> {
    servers
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|server| {
            let name = string(&server["name"])?;
            (server["status"] == "failed").then(|| {
                json!({"source":"mcpServer","server":name,
                    "reports":[{"status":"failed","error":null,"signInRequired":false}]})
            })
        })
        .collect()
}

/// A compaction's metadata: snake case in the live stream, camel case in the transcript.
fn compaction_data(frame: &Value) -> &Value {
    frame
        .get("compact_metadata")
        .unwrap_or(&frame["compactMetadata"])
}

/// The tokens a compaction left in the context window, when Claude Code says.
pub(super) fn compacted_tokens(frame: &Value) -> Option<u64> {
    let data = compaction_data(frame);
    data["post_tokens"]
        .as_u64()
        .or_else(|| data["postTokens"].as_u64())
}

pub(super) fn compaction(frame: &Value) -> Value {
    let data = compaction_data(frame);
    let mut item = json!({"type":"compaction","status":"completed",
        "trigger":if data["trigger"]=="manual"{"manual"}else{"auto"},
    });
    if let Some(tokens) = data["pre_tokens"]
        .as_u64()
        .or_else(|| data["preTokens"].as_u64())
    {
        item["preTokens"] = json!(tokens);
    }
    item
}

/// Another session's message Claude Code held back, as the terminal's line for it says. The frame
/// carries no words of its own.
pub(super) fn peer_hold(frame: &Value) -> Option<Value> {
    let sender = match (string(&frame["from_name"]), string(&frame["from"])) {
        (Some(name), Some(from)) => format!("{name} ({from})"),
        (Some(one), None) | (None, Some(one)) => one.into(),
        (None, None) => "another session".into(),
    };
    let (level, kind, message) = match frame["state"].as_str()? {
        "held" => {
            let cause = match frame["cause"].as_str().unwrap_or_default() {
                "mode-mismatch" => "modeMismatch",
                "no-mode-asserted" | "mode-unknown" => "noMode",
                "bypass-default" => "bypass",
                "explicit-setting" | "managed-setting" | "repo-setting" | "invalid-setting" => {
                    "setting"
                }
                _ => "other",
            };
            (
                "warning",
                format!("held.{cause}"),
                format!("Held a message from {sender}; it was not delivered to Claude."),
            )
        }
        "released" => (
            "info",
            "released".into(),
            format!("Delivered the held message from {sender} to Claude."),
        ),
        "dropped" => {
            let reason = match frame["reason"].as_str().unwrap_or_default() {
                "expired" => "expired",
                "refused" => "refused",
                "dropped" => "limited",
                "discarded" => "ended",
                _ => "other",
            };
            (
                "warning",
                format!("dropped.{reason}"),
                format!("Dropped the held message from {sender}."),
            )
        }
        _ => return None,
    };
    Some(
        json!({"type":"notification","level":level,"message":message,
        "messageText":{"kind":format!("claude.peerMessage.{kind}"),"params":{"sender":sender}}}),
    )
}

/// A notice that a background task ended or reported something: a live `task_notification`, or the
/// message Claude Code records to wake the conversation with it.
pub(super) struct TaskNotice {
    /// The call that started the task.
    pub call: Option<String>,
    /// It tells that the task ended, not something the task reported on the way.
    pub ended: bool,
    pub row: Value,
}

impl TaskNotice {
    pub(super) fn live(frame: &Value) -> Self {
        let field = |name: &str| string(&frame[name]).map(str::to_owned);
        Self::new(
            frame["uuid"].as_str(),
            [
                field("task_id"),
                field("tool_use_id"),
                field("status"),
                field("summary"),
                field("output_file"),
            ],
            None,
        )
    }

    pub(super) fn recorded(text: &str, message: Option<&str>) -> Option<Self> {
        if !text.trim_start().starts_with("<task-notification>") {
            return None;
        }
        let field = |name: &str| {
            tag(text, name)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        Some(Self::new(
            message,
            [
                field("task-id"),
                field("tool-use-id"),
                field("status"),
                field("summary"),
                field("output-file"),
            ],
            Some(text),
        ))
    }

    fn new(
        message: Option<&str>,
        [task, call, status, summary, output]: [Option<String>; 5],
        text: Option<&str>,
    ) -> Self {
        let state = match status.as_deref() {
            Some("failed" | "error") => "failed",
            Some("killed" | "stopped" | "canceled" | "cancelled") => "canceled",
            _ => "completed",
        };
        let mut detail = json!({"type":"plain_text","icon":"wrench"});
        if let Some(summary) = &summary {
            detail["label"] = json!(summary);
        } else {
            let kind = match status.as_deref() {
                Some("stopped") => "killed",
                status => status.unwrap_or("notification"),
            };
            detail["label"] = json!(format!("Background task {kind}"));
            if kind
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
            {
                detail["labelText"] = json!({"kind":format!("claude.backgroundTask.{kind}")});
            }
        }
        if let Some(text) = text.or(summary.as_deref()) {
            detail["text"] = json!(text);
        }
        let mut metadata = json!({"synthetic":true,"source":"claude_task_notification"});
        for (key, value) in [
            ("taskId", &task),
            ("toolUseId", &call),
            ("status", &status),
            ("outputFile", &output),
        ] {
            if let Some(value) = value {
                metadata[key] = json!(value);
            }
        }
        let id = message.or(task.as_deref()).unwrap_or_default();
        let error = (state == "failed")
            .then(|| json!({"message":summary.as_deref().unwrap_or("Background task failed")}));
        let row = json!({"type":"tool_call","callId":format!("task_notification_{id}"),
            "name":"task_notification","status":state,"error":error,
            "detail":detail,"metadata":metadata});
        Self {
            call,
            ended: status.is_some(),
            row,
        }
    }
}

/// The retry an `api_retry` message announces, or nothing without its counters.
pub(super) fn turn_retry(frame: &Value) -> Option<Value> {
    let attempt = frame["attempt"].as_u64()?;
    let max = frame["max_retries"].as_u64()?;
    let delay = frame["retry_delay_ms"].as_f64()?.max(0.0) as u64;
    let at = jiff::Timestamp::now()
        .checked_add(std::time::Duration::from_millis(delay))
        .ok()?;
    Some(
        json!({"attempt":attempt,"maxRetries":max,"retryAt":format!("{at:.3}"),
        "errorStatus":frame["error_status"].as_u64(),"error":frame["error"].as_str()}),
    )
}

pub(super) fn peer_message(origin: &Value, text: &str, message: Option<&str>) -> Option<Value> {
    if origin["kind"] != "peer" {
        return None;
    }
    let name = string(&origin["name"]).or_else(|| string(&origin["from"]))?;
    let handback = origin["handback"] == true;
    let reported = if handback {
        string(&origin["handbackReportText"]).map(|body| match string(&origin["handbackNote"]) {
            Some(note) => format!("{note}\n\n{body}"),
            None => body.into(),
        })
    } else {
        None
    };
    let body = reported
        .or_else(|| origin["body"].as_str().map(str::to_owned))
        .unwrap_or_else(|| {
            let members = origin["members"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|member| member["body"].as_str())
                .collect::<Vec<_>>();
            if members.is_empty() {
                text.into()
            } else {
                members.join("\n\n")
            }
        });
    let mut item = json!({"type":"user_message","text":body,"sender":{"kind":"agent","name":name}});
    if let Some(message) = message {
        item["messageId"] = json!(message);
    }
    if let Some(task) = string(&origin["senderTaskId"]) {
        item["sender"]["taskId"] = json!(task);
    }
    if handback {
        item["sender"]["handback"] = json!(true);
    }
    Some(item)
}

fn string(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_and_a_recorded_compaction_read_alike() {
        for (data, pre, post) in [
            ("compact_metadata", "pre_tokens", "post_tokens"),
            ("compactMetadata", "preTokens", "postTokens"),
        ] {
            let frame = json!({data:{"trigger":"manual",pre:150,post:9}});
            assert_eq!(compaction(&frame)["preTokens"], 150);
            assert_eq!(compaction(&frame)["trigger"], "manual");
            assert_eq!(compacted_tokens(&frame), Some(9));
        }
    }

    #[test]
    fn only_interrupt_records_read_as_the_interrupt_line() {
        let both = interrupted(
            &json!([{"type":"text","text":"[Request interrupted by user]"},
            {"type":"text","text":"[Request interrupted by user for tool use]"}]),
        )
        .unwrap();
        assert_eq!(both.len(), 2);
        assert_eq!(both[0]["messageText"]["kind"], "claude.turnInterrupted");
        assert!(interrupted(&json!("[Request interrupted by user] and more")).is_none());
        assert!(interrupted(&json!([])).is_none());
    }

    #[test]
    fn mcp_servers_that_failed_to_start_are_warnings() {
        let warnings = mcp_warnings(&json!([
            {"name":"broken","status":"failed"},{"name":"mail","status":"needs-auth"},
            {"name":"docs","status":"connected"},{"name":"slow","status":"pending"},
        ]));
        assert_eq!(
            warnings,
            [json!({"source":"mcpServer","server":"broken",
                    "reports":[{"status":"failed","error":null,"signInRequired":false}]}),]
        );
    }

    #[test]
    fn a_held_message_says_who_sent_it_and_why_it_waits() {
        let held = peer_hold(
            &json!({"state":"held","cause":"mode-mismatch","from":"s1","from_name":"Reviewer"}),
        )
        .unwrap();
        assert_eq!(held["level"], "warning");
        assert_eq!(
            held["messageText"],
            json!({"kind":"claude.peerMessage.held.modeMismatch","params":{"sender":"Reviewer (s1)"}})
        );
        let dropped = peer_hold(&json!({"state":"dropped","reason":"expired"})).unwrap();
        assert_eq!(
            dropped["messageText"]["kind"],
            "claude.peerMessage.dropped.expired"
        );
        assert_eq!(peer_hold(&json!({"state":"new"})), None);
    }

    #[test]
    fn a_retry_without_its_counters_is_not_one() {
        let retry = turn_retry(&json!({"attempt":2,"max_retries":10,"retry_delay_ms":565.5,
            "error_status":529,"error":"overloaded"}))
        .unwrap();
        assert_eq!(retry["attempt"], 2);
        assert_eq!(retry["errorStatus"], 529);
        assert!(retry["retryAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(turn_retry(&json!({"attempt":2})), None);
    }

    #[test]
    fn a_background_tasks_end_reads_alike_live_and_recorded() {
        let live = TaskNotice::live(&json!({"uuid":"u","task_id":"t","tool_use_id":"c",
            "status":"stopped","summary":"wait a bit"}));
        let recorded = TaskNotice::recorded(
            "<task-notification>\n<task-id>t</task-id>\n<tool-use-id>c</tool-use-id>\n\
             <status>killed</status>\n<summary>wait a bit</summary>\n</task-notification>",
            Some("u"),
        )
        .unwrap();
        for notice in [&live, &recorded] {
            assert_eq!(notice.call.as_deref(), Some("c"));
            assert_eq!(notice.row["status"], "canceled");
            assert_eq!(notice.row["detail"]["label"], "wait a bit");
            assert_eq!(notice.row["callId"], "task_notification_u");
        }
        assert!(live.ended && recorded.ended);
        let event = TaskNotice::recorded(
            "<task-notification><task-id>t</task-id><event>tick 1</event></task-notification>",
            Some("e"),
        )
        .unwrap();
        assert!(!event.ended);
        assert!(TaskNotice::recorded("about <task-notification>", None).is_none());
        let wordless = TaskNotice::live(&json!({"status":"completed"}));
        assert_eq!(
            wordless.row["detail"]["labelText"]["kind"],
            "claude.backgroundTask.completed"
        );
    }
}
