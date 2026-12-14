//! What Claude Code sends or records that the conversation does not draw. The lists name what is
//! left out on purpose, as Claude Code's terminal leaves it out of its conversation. A record the
//! terminal draws becomes its line (`claude_notices`); anything else, or a drawn record whose shape
//! this Host does not know, becomes an unsupported item, so nothing the terminal shows disappears
//! silently.
use super::claude_notices;
use serde_json::{Value, json};

const RAW_LIMIT: usize = 4_000;

pub(super) fn item(kind: &str, value: &Value) -> Value {
    let mut raw = serde_json::to_string_pretty(value).unwrap_or_default();
    let mut item = json!({"type":"unsupported","provider":"claude","kind":kind});
    if let Some((end, _)) = raw.char_indices().nth(RAW_LIMIT) {
        raw.truncate(end);
        item["truncated"] = json!(true);
    }
    item["raw"] = json!(raw);
    item
}

/// The item for a message of the live stream, unless the Host reads it or leaves it out.
pub(super) fn frame(frame: &Value) -> Option<Value> {
    let kind = frame["type"].as_str()?;
    let subtype = frame["subtype"].as_str().unwrap_or_default();
    if kind != "system" {
        let ignored = matches!(
            kind,
            // Read for the turn, or answered, elsewhere.
            "assistant" | "user" | "stream_event" | "result" | "rate_limit_event"
                | "control_request" | "control_cancel_request" | "control_response"
                | "conversation_reset" | "command_lifecycle"
                // The call's own row shows it running.
                | "tool_progress"
                // A summary of calls the conversation already shows.
                | "tool_use_summary"
                // Placeholder text of the terminal's input.
                | "prompt_suggestion"
                | "keep_alive"
        );
        return (!ignored).then(|| item(kind, frame));
    }
    let ignored = read_elsewhere(subtype)
        || match subtype {
            // The terminal shows these in its spinner, or nowhere in the conversation.
            "control_request_progress"
            | "hook_started"
            | "hook_progress"
            | "thinking_tokens"
            | "worker_shutting_down"
            | "commands_changed"
            | "files_persisted"
            | "elicitation_complete" => true,
            // The call's result, or the failed turn, carries the same message.
            "permission_denied" | "model_refusal_no_fallback" => true,
            "informational" => frame["level"] == "info",
            "hook_response" => frame["outcome"] == "success",
            "plugin_install" => frame["status"] != "failed",
            // Points at the Stop hook summary, which the conversation shows.
            "notification" => frame["key"] == "stop-hook-error",
            _ => false,
        };
    (!ignored).then(|| item(&format!("system/{subtype}"), frame))
}

fn read_elsewhere(subtype: &str) -> bool {
    matches!(
        subtype,
        "init"
            | "status"
            | "api_retry"
            | "compact_boundary"
            | "task_notification"
            | "task_started"
            | "task_updated"
            | "task_progress"
            | "background_tasks_changed"
            | "session_state_changed"
            | "session_title_changed"
            | "peer_message_hold"
            | "local_command"
    )
}

/// The item for a content block of an assistant message that is neither text nor a tool's.
pub(super) fn block(block: &Value) -> Option<Value> {
    let kind = block["type"].as_str()?;
    let ignored = matches!(
        kind,
        // Reasoning without text, and a search for tools; the terminal draws neither.
        "redacted_thinking" | "tool_search_tool_result" | "image" | "document"
    );
    (!ignored).then(|| item(&format!("content/{kind}"), block))
}

/// The item for a transcript record other than a user's or the assistant's message.
pub(super) fn record(record: &Value) -> Option<Value> {
    match record["type"].as_str()? {
        "attachment" => {
            let attachment = &record["attachment"];
            draws_attachment(attachment).then(|| {
                claude_notices::attachment(attachment).unwrap_or_else(|| {
                    item(
                        &format!(
                            "attachment/{}",
                            attachment["type"].as_str().unwrap_or_default()
                        ),
                        &without_envelope(record),
                    )
                })
            })
        }
        "system" => {
            let subtype = record["subtype"].as_str().unwrap_or_default();
            if read_elsewhere(subtype)
                || matches!(
                    subtype,
                    "api_error"
                        | "turn_duration"
                        | "thinking"
                        | "placed"
                        | "model_refusal_no_fallback"
                        | "file_snapshot"
                )
            {
                return None;
            }
            let summary = subtype == "stop_hook_summary";
            let drawn = if summary {
                // The terminal summarizes Stop hooks only when one of them reported something.
                filled(&record["hookErrors"])
                    || filled(&record["hookAdditionalContext"])
                    || record["preventedContinuation"] == true
                    || record["hookLabel"].is_string()
            } else {
                record["level"] != "info"
            };
            drawn.then(|| {
                if summary {
                    claude_notices::stop_hooks(record)
                } else {
                    claude_notices::system(record)
                }
                .unwrap_or_else(|| item(&format!("system/{subtype}"), &without_envelope(record)))
            })
        }
        _ => None,
    }
}

/// Whether the terminal draws an attachment, by the conditions of its renderer.
fn draws_attachment(attachment: &Value) -> bool {
    let stop_hook = matches!(
        attachment["hookEvent"].as_str(),
        Some("Stop" | "SubagentStop")
    );
    match attachment["type"].as_str().unwrap_or_default() {
        "skill_listing" => attachment["isInitial"] != true,
        "agent_listing_delta" => {
            attachment["isInitial"] != true && claude_notices::added_agent_types(attachment) > 0
        }
        "invoked_skills" => filled(&attachment["skills"]) || filled(&attachment["skillsToReload"]),
        "instruction_files_not_loaded" => filled(&attachment["paths"]),
        // A Stop hook's outcome is drawn by its summary row.
        "hook_blocking_error"
        | "hook_non_blocking_error"
        | "hook_error_during_execution"
        | "hook_stopped_continuation" => !stop_hook,
        "hook_cancelled" => {
            attachment["hookEvent"] == "UserPromptSubmit" && attachment["timedOut"] == true
        }
        "goal_status" => attachment["sentinel"] != true,
        "tool_hosts_notice"
        | "claude_app_notice"
        | "tool_hosts_correction"
        | "tool_host_result_lines" => filled(&attachment["lines"]),
        "directory"
        | "file"
        | "already_read_file"
        | "compact_file_reference"
        | "at_mention_reference"
        | "pdf_reference"
        | "selected_lines_in_ide"
        | "selected_lines_in_diff"
        | "nested_memory"
        | "withheld_memory"
        | "relevant_memories"
        | "dynamic_skill"
        | "plan_file_reference"
        | "diagnostics"
        | "mcp_resource"
        | "hook_deferred_tool"
        | "hook_system_message"
        | "hook_permission_decision"
        | "task_status"
        | "teammate_shutdown_batch"
        | "teammate_mailbox" => true,
        _ => false,
    }
}

fn filled(value: &Value) -> bool {
    value.as_array().is_some_and(|items| !items.is_empty())
}

/// A record without the fields every record repeats.
fn without_envelope(record: &Value) -> Value {
    let mut copy = record.clone();
    if let Some(fields) = copy.as_object_mut() {
        for field in [
            "parentUuid",
            "logicalParentUuid",
            "isSidechain",
            "userType",
            "entrypoint",
            "cwd",
            "sessionId",
            "version",
            "gitBranch",
            "slug",
        ] {
            fields.remove(field);
        }
    }
    copy
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_nobody_reads_stays_visible() {
        let shown = frame(&json!({"type":"system","subtype":"memory_recall","memories":[]}));
        assert_eq!(shown.unwrap()["kind"], "system/memory_recall");
        let shown = frame(&json!({"type":"auth_status","error":"expired"})).unwrap();
        assert_eq!(shown["kind"], "auth_status");
        assert!(shown["raw"].as_str().unwrap().contains("expired"));
    }

    #[test]
    fn what_the_terminal_leaves_out_stays_out() {
        for left_out in [
            json!({"type":"tool_progress"}),
            json!({"type":"command_lifecycle","state":"queued"}),
            json!({"type":"system","subtype":"session_state_changed"}),
            json!({"type":"system","subtype":"informational","level":"info"}),
            json!({"type":"system","subtype":"hook_response","outcome":"success"}),
            json!({"type":"system","subtype":"plugin_install","status":"started"}),
            json!({"type":"system","subtype":"notification","key":"stop-hook-error"}),
        ] {
            assert_eq!(frame(&left_out), None, "{left_out}");
        }
        for shown in [
            json!({"type":"system","subtype":"informational","level":"warning"}),
            json!({"type":"system","subtype":"hook_response","outcome":"error"}),
            json!({"type":"system","subtype":"plugin_install","status":"failed"}),
        ] {
            assert!(frame(&shown).is_some(), "{shown}");
        }
    }

    #[test]
    fn a_stop_hook_summary_shows_only_what_a_hook_reported() {
        let mut summary = json!({"type":"system","subtype":"stop_hook_summary","level":"suggestion",
            "hookErrors":[],"sessionId":"s"});
        assert_eq!(record(&summary), None);
        summary["hookErrors"] = json!(["lint failed"]);
        // Without the count its heading needs, the summary is not one this Host knows.
        let shown = record(&summary).unwrap();
        assert_eq!(shown["kind"], "system/stop_hook_summary");
        assert!(!shown["raw"].as_str().unwrap().contains("sessionId"));
        summary["hookCount"] = json!(1);
        let shown = record(&summary).unwrap();
        assert_eq!(shown["type"], "notification");
        assert_eq!(
            shown["message"],
            "Ran 1 stop hook\nStop hook error: lint failed"
        );
    }

    #[test]
    fn a_long_copy_is_cut_between_characters() {
        let shown = item("x", &json!("가".repeat(RAW_LIMIT + 10)));
        assert_eq!(shown["truncated"], true);
        assert_eq!(shown["raw"].as_str().unwrap().chars().count(), RAW_LIMIT);
    }
}
