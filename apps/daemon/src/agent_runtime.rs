//! Provider protocol interpreters, history readers, timeline state, registry and settings.
//!
//! Runs inside the Daemon process on top of the Thin Agent Process Host (`crate::agent_host`),
//! so Daemon updates apply immediately to running agent sessions without restarting them.
pub(crate) mod acp_copilot;
pub(crate) mod acp_elicitation;
pub(crate) mod acp_extensions;
pub(crate) mod acp_live;
pub(crate) mod acp_tools;
pub(crate) mod antigravity_images;
pub(crate) mod antigravity_settings;
pub(crate) mod antigravity_subagents;
pub(crate) mod antigravity_tools;
pub(crate) mod antigravity_transcript;
pub(crate) mod catalog;
pub(crate) mod claude_approvals;
pub(crate) mod claude_children;
pub(crate) mod claude_fork;
pub(crate) mod claude_history;
pub(crate) mod claude_live;
pub(crate) mod claude_messages;
pub(crate) mod claude_notices;
pub(crate) mod claude_options;
pub(crate) mod claude_pipe;
pub(crate) mod claude_settings;
pub(crate) mod claude_tools;
pub(crate) mod claude_unstreamed;
pub(crate) mod claude_unsupported;
pub(crate) mod claude_usage;
pub(crate) mod codex_background;
pub(crate) mod codex_children;
pub(crate) mod codex_commands;
pub(crate) mod codex_events;
pub(crate) mod codex_fork;
pub(crate) mod codex_history;
pub(crate) mod codex_live;
pub(crate) mod codex_options;
pub(crate) mod codex_questions;
pub(crate) mod codex_requests;
pub(crate) mod codex_warnings;
pub(crate) mod idle;
pub(crate) mod json_file;
pub(crate) mod live_state;
pub(crate) mod mcp_servers;
pub(crate) mod native;
pub(crate) mod native_protocol;
pub(crate) mod native_search;
pub(crate) mod prompt;
pub mod registry;
pub(crate) mod session;
pub(crate) mod subagents;
pub(crate) mod timeline;

use crate::error::Message;
use serde_json::{Value, json};
use stoa_protocol::AgentText;

/// A turn that failed for `error`: in the language of the work in progress, and as the sentence
/// each device showing the Pane reads in its own (`errorText`) when it is one of the Host's.
pub(crate) fn turn_failed(turn: &str, error: &Message) -> Value {
    let mut event = json!({"type":"turn_failed","turnId":turn,"error":error.to_string()});
    if let Some(said) = error.text() {
        event["errorText"] = json!(said);
    }
    event
}

/// Why an agent's process ended, as [`crate::agent_host::exit_error`] tells it, or `ended` when it
/// ended by itself without a word.
pub(crate) fn exit_reason(
    exit: crate::agent_host::wire::ChildExit,
    ended: fn() -> (String, AgentText),
) -> Message {
    crate::agent_host::exit_error(exit).map_or_else(|| ended().into(), |error| error.message())
}
