//! The line Claude Code's terminal draws for a transcript record that is neither a message nor a
//! call: a file read in with the prompt, instructions it loaded, skills it restored after a
//! compaction, the Stop hooks that reported something. Each keeps the terminal's words, with the
//! kind the App says them by in its own language.
use serde_json::{Value, json};

fn notice(level: &str, message: String, kind: &str, params: Value) -> Value {
    json!({"type":"notification","level":level,"message":message,
        "messageText":{"kind":format!("claude.record.{kind}"),"params":params}})
}

fn plural(count: u64, noun: &str) -> String {
    if count == 1 {
        format!("{count} {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

fn text<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value[field].as_str().filter(|text| !text.is_empty())
}

fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

/// The line for an attachment the terminal draws, or `None` when it is not one this Host knows
/// the shape of.
pub(super) fn attachment(attachment: &Value) -> Option<Value> {
    let (message, kind, params) = match attachment["type"].as_str()? {
        "file" | "already_read_file" => {
            let path = text(attachment, "displayPath")?;
            let content = &attachment["content"];
            let lines = content["file"]["numLines"].as_u64();
            let cells = content["file"]["cells"].as_array().map(Vec::len);
            match (content["type"].as_str(), lines, cells) {
                (Some("text"), Some(count), _) if attachment["truncated"] == true => (
                    format!("Read {path} ({count}+ lines)"),
                    "readMore",
                    json!({"path":path,"count":count}),
                ),
                (Some("text"), Some(count), _) => (
                    format!("Read {path} ({})", plural(count, "line")),
                    "readLines",
                    json!({"path":path,"count":count}),
                ),
                (Some("notebook"), _, Some(count)) => (
                    format!("Read {path} ({count} cells)"),
                    "readCells",
                    json!({"path":path,"count":count}),
                ),
                _ => (format!("Read {path}"), "read", json!({"path":path})),
            }
        }
        "directory" => {
            let path = text(attachment, "displayPath")?;
            (
                format!("Listed directory {path}/"),
                "listedDirectory",
                json!({"path":path}),
            )
        }
        "compact_file_reference" => {
            let path = text(attachment, "displayPath")?;
            (
                format!("Referenced file {path}"),
                "referencedFile",
                json!({"path":path}),
            )
        }
        "nested_memory" => {
            let path = text(attachment, "displayPath")?;
            (format!("Loaded {path}"), "loaded", json!({"path":path}))
        }
        "plan_file_reference" => match text(attachment, "planFilePath") {
            Some(path) => (
                format!("Plan file referenced ({path})"),
                "planFileReferenced",
                json!({"path":path}),
            ),
            None => ("Plan referenced".into(), "planReferenced", json!({})),
        },
        "skill_listing" => {
            let count = attachment["skillCount"].as_u64()?;
            (
                format!("{} available", plural(count, "skill")),
                "skillsAvailable",
                json!({"count":count}),
            )
        }
        "agent_listing_delta" => {
            let count = added_agent_types(attachment) as u64;
            (
                format!(
                    "{count} agent {} available",
                    if count == 1 { "type" } else { "types" }
                ),
                "agentTypesAvailable",
                json!({"count":count}),
            )
        }
        "invoked_skills" => {
            let restored = attachment["skills"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|skill| skill["name"].as_str())
                .collect::<Option<Vec<_>>>()?;
            if restored.is_empty() {
                let skills = strings(&attachment["skillsToReload"])
                    .collect::<Vec<_>>()
                    .join(", ");
                (
                    format!("Skills Claude may reload ({skills})"),
                    "skillsMayReload",
                    json!({"skills":skills}),
                )
            } else {
                let skills = restored.join(", ");
                (
                    format!("Skills restored ({skills})"),
                    "skillsRestored",
                    json!({"skills":skills}),
                )
            }
        }
        "task_status" => {
            let description = text(attachment, "description")?;
            let status = text(attachment, "status")?;
            let (said, kind) = match status {
                "completed" => ("completed in background", "task.completed"),
                "killed" => ("stopped", "task.killed"),
                "running" => ("still running in background", "task.running"),
                other => (other, "task.other"),
            };
            (
                format!("Task \"{description}\" {said}"),
                kind,
                json!({"description":description,"status":status}),
            )
        }
        "hook_system_message" => {
            let hook = text(attachment, "hookName")?;
            let said = text(attachment, "content")?;
            (
                format!("{hook} says: {said}"),
                "hookSays",
                json!({"hook":hook,"message":said}),
            )
        }
        _ => return None,
    };
    Some(notice("info", message, kind, params))
}

/// The agent types an agent listing added that are not a built-in plugin's, which the terminal
/// counts.
pub(super) fn added_agent_types(attachment: &Value) -> usize {
    let built_in = strings(&attachment["builtInPluginTypes"]).collect::<Vec<_>>();
    strings(&attachment["addedTypes"])
        .filter(|kind| !built_in.contains(kind))
        .count()
}

/// The summary of a round of Stop hooks: "Ran 2 stop hooks", then what stopped the turn and each
/// hook's error or feedback, red with an error and gold with only feedback.
pub(super) fn stop_hooks(record: &Value) -> Option<Value> {
    let count = record["hookCount"].as_u64()?;
    let prevented = record["preventedContinuation"] == true;
    let errors = strings(&record["hookErrors"]).collect::<Vec<_>>();
    let feedback = strings(&record["hookAdditionalContext"]).collect::<Vec<_>>();
    let detail = prevented
        .then(|| text(record, "stopReason").map(str::to_owned))
        .flatten()
        .into_iter()
        .chain(
            errors
                .iter()
                .map(|error| format!("Stop hook error: {error}")),
        )
        .chain(
            feedback
                .iter()
                .map(|said| format!("Stop hook feedback: {said}")),
        )
        .collect::<Vec<_>>()
        .join("\n");
    let level = if !errors.is_empty() {
        "error"
    } else if prevented || !feedback.is_empty() {
        "warning"
    } else {
        "info"
    };
    let heading = format!(
        "Ran {count} stop {}",
        if count == 1 { "hook" } else { "hooks" }
    );
    let message = if detail.is_empty() {
        heading
    } else {
        format!("{heading}\n{detail}")
    };
    Some(
        json!({"type":"notification","level":level,"message":message,
        "messageText":{"kind":"claude.stopHooks","params":{"count":count,"detail":detail}}}),
    )
}

/// A system record the terminal draws as its words, in the colour of its level: Claude Code's own
/// sentence, which the App shows as written.
pub(super) fn system(record: &Value) -> Option<Value> {
    let content = text(record, "content")?;
    let level = match record["level"].as_str() {
        Some("warning") => "warning",
        Some("error") => "error",
        _ => "info",
    };
    Some(json!({"type":"notification","level":level,"message":content}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(item: &Value) -> (&str, &str) {
        (
            item["message"].as_str().unwrap(),
            item["messageText"]["kind"].as_str().unwrap(),
        )
    }

    #[test]
    fn attachments_read_as_the_terminal_draws_them() {
        let file = json!({"type":"file","displayPath":"apps/web/a.ts",
            "content":{"type":"text","file":{"numLines":258}}});
        assert_eq!(
            said(&attachment(&file).unwrap()),
            ("Read apps/web/a.ts (258 lines)", "claude.record.readLines")
        );
        let memory = json!({"type":"nested_memory","displayPath":"CLAUDE.md"});
        assert_eq!(
            said(&attachment(&memory).unwrap()),
            ("Loaded CLAUDE.md", "claude.record.loaded")
        );
        let skills = json!({"type":"invoked_skills","skills":[{"name":"a"},{"name":"b"}]});
        assert_eq!(
            said(&attachment(&skills).unwrap()),
            ("Skills restored (a, b)", "claude.record.skillsRestored")
        );
        let agents = json!({"type":"agent_listing_delta","addedTypes":["x","plugin:y"],
            "builtInPluginTypes":["plugin:y"]});
        assert_eq!(
            said(&attachment(&agents).unwrap()),
            (
                "1 agent type available",
                "claude.record.agentTypesAvailable"
            )
        );
        let task = json!({"type":"task_status","description":"Build","status":"running"});
        assert_eq!(
            said(&attachment(&task).unwrap()),
            (
                "Task \"Build\" still running in background",
                "claude.record.task.running"
            )
        );
        // A shape the Host does not know is left to the unsupported row.
        assert_eq!(attachment(&json!({"type":"nested_memory"})), None);
    }

    #[test]
    fn a_stop_hook_summary_heads_what_the_hooks_reported() {
        let summary = json!({"hookCount":1,"hookErrors":["Reply in Korean."],
            "hookAdditionalContext":[],"preventedContinuation":false});
        let row = stop_hooks(&summary).unwrap();
        assert_eq!(row["level"], "error");
        assert_eq!(
            row["message"],
            "Ran 1 stop hook\nStop hook error: Reply in Korean."
        );
        assert_eq!(
            row["messageText"]["params"]["detail"],
            "Stop hook error: Reply in Korean."
        );
        let stopped = json!({"hookCount":2,"hookErrors":[],"hookAdditionalContext":["Check"],
            "preventedContinuation":true,"stopReason":"Blocked"});
        let row = stop_hooks(&stopped).unwrap();
        assert_eq!(row["level"], "warning");
        assert_eq!(
            row["message"],
            "Ran 2 stop hooks\nBlocked\nStop hook feedback: Check"
        );
    }
}
