//! Share links of an Agent Pane: the HTTP bodies that make and open them, and what a guest's
//! Agent socket may ask of the shared Pane.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use stoa_domain::PaneId;
use uuid::Uuid;

/// What a share link lets its guests do.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PaneShareMode {
    /// Read the conversation, its history and subagents, and the images sent in it.
    Read,
    /// Everything a member does inside the Pane.
    Write,
}

/// How long a share link lasts.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PaneShareLifetime {
    Hour,
    Day,
    Week,
    Month,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PaneShareCreateRequest {
    pub intent_id: Uuid,
    pub issue_proof: String,
    pub mode: PaneShareMode,
    pub lifetime: PaneShareLifetime,
}

/// Someone who opened a share link.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PaneShareGuest {
    /// The name a guest of a `write` link gave; `read` guests give none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub opened_at: String,
    pub last_seen_at: String,
}

/// A share link that still opens. The link itself is shown only when it is made.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PaneShare {
    pub id: Uuid,
    pub pane_id: PaneId,
    pub mode: PaneShareMode,
    /// The link's last characters, to tell links apart.
    pub hint: String,
    pub created_at: String,
    pub expires_at: String,
    /// The share a guest forked this Pane from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<Uuid>,
    pub guests: Vec<PaneShareGuest>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PaneShareList {
    pub shares: Vec<PaneShare>,
}

/// A new share link and the only time its URL is told.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PaneShareCreated {
    pub share: PaneShare,
    pub url: String,
}

/// Opens a share link in this browser. A `write` link needs the guest's name.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ShareOpenRequest {
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_name: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ShareOpenResult {
    /// This browser is the link's guest until the window closes; `/shares/{shareId}` shows it.
    Opened { share_id: Uuid },
    /// The link lets its guests write; it opens once they give a name.
    NameRequired,
}

/// What a guest's page shows of the shared Pane.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ShareView {
    pub id: Uuid,
    pub pane_id: PaneId,
    pub mode: PaneShareMode,
    pub key_share_id: Uuid,
    pub expires_at: String,
    /// The Pane's Host is connected; the conversation lives only there.
    pub host_online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_name: Option<String>,
}

/// The share link of a Pane the guest forked, opened in this browser.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ShareForkOpened {
    pub share_id: Uuid,
    pub key_share_id: Uuid,
}

/// What the Server does with one command from a guest's Agent socket.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ShareCommand {
    /// Pass it to the Host.
    Allow,
    /// Pass it to the Host: it asks the agent for work, so the guest's turn notifies the link's
    /// maker.
    Request,
    /// Refuse it.
    Deny,
}

/// The `protocol` requests a `read` guest may send: they only read the conversation.
const READ_PROTOCOL_REQUESTS: &[&str] = &[
    "agent.timeline.search.request",
    "agent.provider_subagents.list.request",
    "agent.provider_subagents.timeline.get.request",
    "list_commands_request",
    "get_providers_snapshot_request",
];

/// Judges a guest's Agent command, given as its JSON. Attach and detach are judged by the Pane
/// they name, elsewhere. A `write` guest does what a member does inside the Pane, except opening
/// other Panes the guest could not see: a subagent Pane, a draft, or a fork anywhere but beside.
/// A `read` guest only reads, and anything unknown is refused.
#[must_use]
pub fn share_command(mode: PaneShareMode, command: &Value) -> ShareCommand {
    let kind = command["type"].as_str().unwrap_or_default();
    let method = command["action"]["method"].as_str().unwrap_or_default();
    match kind {
        "attach" | "detach" => ShareCommand::Allow,
        "providerAction" => match (mode, method) {
            (_, "history" | "attachmentDownload") => ShareCommand::Allow,
            (PaneShareMode::Read, "protocol") => {
                let request = command["action"]["args"][0]["type"].as_str();
                if request.is_some_and(|request| READ_PROTOCOL_REQUESTS.contains(&request)) {
                    ShareCommand::Allow
                } else {
                    ShareCommand::Deny
                }
            }
            (PaneShareMode::Write, "send") => ShareCommand::Request,
            // The agent's own settings are the Host owner's, outside any Pane.
            (_, "saveNativeSettings") => ShareCommand::Deny,
            (PaneShareMode::Write, "createDraft") | (PaneShareMode::Read, _) => ShareCommand::Deny,
            (PaneShareMode::Write, _) => ShareCommand::Allow,
        },
        "uploadStart" | "uploadChunk" | "uploadComplete" if mode == PaneShareMode::Write => {
            ShareCommand::Allow
        }
        "forkAgent" if mode == PaneShareMode::Write && command["placement"] == "beside" => {
            ShareCommand::Allow
        }
        _ => ShareCommand::Deny,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn action(method: &str, args: &Value) -> Value {
        json!({"type": "providerAction", "action": {"type": "provider", "method": method, "args": args}})
    }

    fn protocol(request: &str) -> Value {
        action("protocol", &json!([{"type": request, "requestId": "r"}]))
    }

    #[test]
    fn read_guests_only_read() {
        let read = PaneShareMode::Read;
        for allowed in [
            json!({"type": "attach"}),
            json!({"type": "detach"}),
            action("history", &json!([{}])),
            action("attachmentDownload", &json!(["a"])),
            protocol("agent.timeline.search.request"),
            protocol("agent.provider_subagents.list.request"),
            protocol("agent.provider_subagents.timeline.get.request"),
            protocol("list_commands_request"),
            protocol("get_providers_snapshot_request"),
        ] {
            assert_eq!(
                share_command(read, &allowed),
                ShareCommand::Allow,
                "{allowed}"
            );
        }
        for denied in [
            action("send", &json!(["hi"])),
            action("createDraft", &json!([{}])),
            protocol("agent_permission_response"),
            protocol("cancel_agent_request"),
            protocol("clear_agent_attention"),
            protocol("set_agent_mode_request"),
            protocol("fs.file.subscribe.request"),
            protocol("file_explorer_request"),
            protocol("file_download_token_request"),
            protocol("refresh_providers_snapshot_request"),
            protocol("a_request_this_build_does_not_know"),
            action("protocol", &json!([])),
            action("protocol", &json!("text")),
            json!({"type": "uploadStart"}),
            json!({"type": "openSubagent"}),
            json!({"type": "forkAgent", "placement": "beside"}),
            json!({"type": "somethingNew"}),
            json!({}),
        ] {
            assert_eq!(share_command(read, &denied), ShareCommand::Deny, "{denied}");
        }
    }

    #[test]
    fn write_guests_work_in_the_pane_but_open_no_pane_they_cannot_see() {
        let write = PaneShareMode::Write;
        assert_eq!(
            share_command(write, &action("send", &json!(["hi"]))),
            ShareCommand::Request
        );
        for allowed in [
            json!({"type": "attach"}),
            action("history", &json!([{}])),
            action("attachmentDownload", &json!(["a"])),
            protocol("agent_permission_response"),
            protocol("cancel_agent_request"),
            protocol("set_agent_model_request"),
            protocol("agent.rewind.request"),
            protocol("fs.file.subscribe.request"),
            protocol("file_explorer_request"),
            protocol("a_request_this_build_does_not_know"),
            json!({"type": "uploadStart"}),
            json!({"type": "uploadChunk"}),
            json!({"type": "uploadComplete"}),
            json!({"type": "forkAgent", "placement": "beside"}),
        ] {
            assert_eq!(
                share_command(write, &allowed),
                ShareCommand::Allow,
                "{allowed}"
            );
        }
        for denied in [
            action("createDraft", &json!([{}])),
            // Saving changes the Host owner's agent settings, beyond the Pane.
            action("saveNativeSettings", &json!([{"choices": {"model": "x"}}])),
            json!({"type": "openSubagent"}),
            json!({"type": "forkAgent", "placement": "workspace"}),
            json!({"type": "somethingNew"}),
        ] {
            assert_eq!(
                share_command(write, &denied),
                ShareCommand::Deny,
                "{denied}"
            );
        }
    }
}
