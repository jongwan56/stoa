use serde::{Deserialize, Serialize};
use stoa_domain::PaneId;
use uuid::Uuid;

/// Additional plaintext on Host-global events only, negotiated on the Agent socket upgrade.
/// Older Servers reject frames containing fields they have not advertised.
#[derive(Clone, Copy)]
pub struct AgentGlobalField {
    pub header: &'static str,
    pub name: &'static str,
    pub events: &'static [&'static str],
}

pub const AGENT_GLOBAL_FIELDS: &[AgentGlobalField] = &[
    AgentGlobalField {
        header: "stoa-agent-pending-question",
        name: "pendingQuestion",
        events: &["statusSnapshot"],
    },
    AgentGlobalField {
        header: "stoa-agent-running-since",
        name: "runningSince",
        events: &["turnState", "statusSnapshot"],
    },
    AgentGlobalField {
        header: "stoa-agent-completed-at",
        name: "completedAt",
        events: &["turnState", "statusSnapshot"],
    },
];

/// Plaintext metadata shared by the relay encoder and decoder, including attachment frames.
pub fn agent_public_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "snapshot" => &["chunkIndex", "chunkCount"],
        "turnState" => &["streamEpoch", "runtimeSequence", "turnId", "state"],
        "statusSnapshot" => &[
            "streamEpoch",
            "runtimeSequence",
            "turnId",
            "state",
            "hostUpdate",
        ],
        "attention" => &[
            "streamEpoch",
            "runtimeSequence",
            "reason",
            "turnId",
            "requestId",
            "timestamp",
        ],
        "attentionCleared" => &["streamEpoch", "runtimeSequence"],
        "attentionResolved" => &["streamEpoch", "runtimeSequence", "requestId"],
        "commandReceipt" => &["operationId", "accepted", "code"],
        "projectionCreated" => &["projectionPaneId"],
        "forkCreated" => &["forkPaneId"],
        _ => &[],
    }
}

/// Content-free reason for rejecting an attachment before key agreement.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[repr(u8)]
#[serde(rename_all = "snake_case")]
pub enum RelayAdmissionError {
    KeyGenerationStale = 1,
    KeyRotating = 2,
    KeysMissing = 3,
    InvalidAttach = 4,
    AttachmentUnavailable = 5,
}

impl RelayAdmissionError {
    pub const fn from_wire(value: u64) -> Option<Self> {
        match value {
            1 => Some(Self::KeyGenerationStale),
            2 => Some(Self::KeyRotating),
            3 => Some(Self::KeysMissing),
            4 => Some(Self::InvalidAttach),
            5 => Some(Self::AttachmentUnavailable),
            _ => None,
        }
    }
}

/// The only unsealed Agent error allowed before a keyed reply.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AgentAdmission {
    Error {
        pane_id: PaneId,
        attachment_id: Uuid,
        code: RelayAdmissionError,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentShareRoute {
    pub share_id: Uuid,
    pub key_share_id: Uuid,
    pub mode: crate::PaneShareMode,
}

/// Only routing metadata is outside the Agent stream's ciphertext. The Host accepts the
/// original attach cursor as the first command after sending Keyed.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AgentWireClient {
    Attach {
        pane_id: PaneId,
        attachment_id: Uuid,
        client_salt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        g: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        share: Option<AgentShareRoute>,
        /// The attaching device's language tag (`en`, `ko`), which the Server adds to every
        /// attachment it relays. The Daemon answers this attachment in it, and in its Host's
        /// language when an attachment names none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        language: Option<String>,
    },
    Command {
        pane_id: PaneId,
        attachment_id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        operation_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sequence: Option<String>,
        sealed: String,
    },
    Detach {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
}

impl AgentWireClient {
    pub const fn address(&self) -> (PaneId, Uuid) {
        match self {
            Self::Attach {
                pane_id,
                attachment_id,
                ..
            }
            | Self::Command {
                pane_id,
                attachment_id,
                ..
            }
            | Self::Detach {
                pane_id,
                attachment_id,
            } => (*pane_id, *attachment_id),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AgentKeyAgreement {
    Keyed {
        pane_id: PaneId,
        attachment_id: Uuid,
        host_salt: String,
    },
}

/// Daemon decisions the Server applies to the authorized guest attachment.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AgentShareNotice {
    ShareRequestAdmitted {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
    ShareForkCreated {
        pane_id: PaneId,
        attachment_id: Uuid,
        fork_pane_id: PaneId,
    },
    ShareDownloadAllowed {
        pane_id: PaneId,
        attachment_id: Uuid,
        session_id: Uuid,
    },
}

pub fn valid_agent_stream_payload(ciphertext: &str) -> bool {
    let len = ciphertext.len();
    (32..=crate::AGENT_FRAME_CIPHERTEXT_LIMIT).contains(&len)
        && len % 4 != 1
        && ciphertext
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Server-to-Web routing on the shared `/ws/agents` connection. The client sends
/// ordinary AgentClientMessage frames, including Attach and Detach.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentRelayMessage {
    Event {
        pane_id: PaneId,
        attachment_id: Uuid,
        /// Unchanged AgentDaemonMessage JSON. Keep additive fields from newer
        /// Daemons and avoid re-encoding the full runtime payload in the relay.
        text: String,
    },
    Closed {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
}

/// Routing fields every Agent client command carries. Relays route and authorize by this
/// header, so a command this build does not support is rejected on its own instead of
/// failing the shared connection.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentClientHeader {
    #[serde(rename = "type")]
    pub kind: String,
    pub pane_id: PaneId,
    pub attachment_id: Uuid,
    #[serde(default)]
    pub operation_id: Option<Uuid>,
}

impl AgentClientHeader {
    /// Commands of the current Web client. The the Host engine owns every agent interaction,
    /// so other agent commands are no longer accepted from any client.
    #[must_use]
    pub fn is_supported(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "attach"
                | "detach"
                | "uploadStart"
                | "uploadChunk"
                | "uploadComplete"
                | "openSubagent"
                | "forkAgent"
                | "providerAction"
        )
    }
}

/// Routing fields of an Agent Daemon event. The Server routes every event by this header
/// and interprets only the events it understands, so newer Daemons keep relaying.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentDaemonHeader {
    #[serde(rename = "type")]
    pub kind: String,
    pub pane_id: PaneId,
    #[serde(default)]
    pub attachment_id: Option<Uuid>,
    #[serde(default)]
    pub chunk_index: Option<u32>,
    #[serde(default)]
    pub chunk_count: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_header_reads_only_routing_fields() {
        let pane = PaneId::new();
        let attachment = Uuid::now_v7();
        let header: AgentClientHeader = serde_json::from_value(serde_json::json!({
            "type": "unknownCommand",
            "paneId": pane,
            "attachmentId": attachment,
            "operationId": attachment,
            "sequence": 3,
            "text": "x"
        }))
        .unwrap();
        assert_eq!(header.pane_id, pane);
        assert_eq!(header.operation_id, Some(attachment));
        assert!(!header.is_supported());
        for kind in [
            "attach",
            "detach",
            "uploadChunk",
            "openSubagent",
            "forkAgent",
            "providerAction",
        ] {
            assert!(
                AgentClientHeader {
                    kind: kind.into(),
                    ..header.clone()
                }
                .is_supported()
            );
        }
    }

    #[test]
    fn daemon_header_accepts_events_this_build_does_not_model() {
        let pane = PaneId::new();
        let header: AgentDaemonHeader = serde_json::from_value(serde_json::json!({
            "type": "subagentsUpdated",
            "paneId": pane,
            "streamEpoch": Uuid::now_v7(),
            "runtimeSequence": 4,
            "subagents": []
        }))
        .unwrap();
        assert_eq!(
            (header.kind.as_str(), header.pane_id),
            ("subagentsUpdated", pane)
        );
        assert_eq!(header.attachment_id, None);
    }
}
