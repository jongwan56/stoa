use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use stoa_domain::{DaemonId, Name, PaneId, Tab, TabId, Workspace, WorkspaceId};
use uuid::Uuid;

use crate::AgentNotificationMode;

/// Target size for batching timeline transfers, not an input or frame rejection limit.
pub const AGENT_MAX_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
/// Unsplittable messages can exceed the transfer target. Bound them at the
/// browser's maximum opaque transfer size, before adding encryption overhead.
pub const AGENT_FRAME_PLAINTEXT_LIMIT: usize = 128 * 1024 * 1024;
pub const AGENT_FRAME_CIPHERTEXT_LIMIT: usize =
    ((AGENT_FRAME_PLAINTEXT_LIMIT + 24) * 4).div_ceil(3);

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentAttachment {
    pub id: Uuid,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub sha256: String,
}

/// The images a user sent with one Agent message, kept on the Host as the Pane's attachments.
/// `client_message_id` is the ID the Composer gave the message; `provider_message_id` is the
/// agent's own ID for it once the agent reports it, which is how its history names the message.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentMessageImages {
    pub client_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_message_id: Option<String>,
    pub images: Vec<AgentAttachment>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentItemKind {
    UserMessage,
    Progress,
    ReasoningSummary,
    Plan,
    Command,
    Tool,
    WebSearch,
    ImageView,
    FileChange,
    FinalAnswer,
    Approval,
    Question,
    TurnStatus,
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentItemStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
    Declined,
    Interrupted,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentFileChange {
    pub path: String,
    pub kind: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentContentKind {
    Image,
    Audio,
    Resource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentContentItem {
    pub kind: AgentContentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    /// A Host path or an HTTP(S) resource. Local paths are read through the Host capability.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    /// Bounded provider-returned base64. It is rendered as media and never exposed as raw detail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentQuestionOption {
    pub label: String,
    pub description: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub options: Vec<AgentQuestionOption>,
    #[serde(default)]
    pub secret: bool,
    #[serde(default)]
    pub allow_other: bool,
    #[serde(default = "default_true")]
    pub required: bool,
    #[serde(default)]
    pub multiple: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanStep {
    pub text: String,
    pub status: AgentItemStatus,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentContextKind {
    Skill,
    File,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentContextReference {
    pub kind: AgentContextKind,
    pub name: String,
    pub path: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentProviderAction {
    /// A public the Host engine method on the Pane's runtime.
    Provider { method: String, args: Value },
}

/// Data returned by provider actions that answer instead of only acknowledging.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentProviderActionResult {
    Provider { value: Value },
}

/// What kind of refusal a `CommandReceipt` reports, for a page that acts on it; the receipt's
/// `code` still says it in words.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentCommandRefusal {
    /// The Host's Stoa does not know the request, usually because it is older than the page.
    UnsupportedRequest,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentTimelineItem {
    /// Async questions keep the turn running and are answered through steering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<AgentMessageDelivery>,
    pub id: String,
    pub turn_id: String,
    pub kind: AgentItemKind,
    pub status: AgentItemStatus,
    /// Unix milliseconds when a question or approval was requested, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_at: Option<i64>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    /// Provider-reported turn start, converted from Unix seconds to milliseconds.
    /// Only populated on turnStatus items; never inferred from a local clock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    /// Unix milliseconds when the Daemon denies this pending approval on the user's behalf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_deny_at_ms: Option<u64>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub files: Vec<AgentFileChange>,
    #[serde(default)]
    pub content: Vec<AgentContentItem>,
    #[serde(default)]
    pub questions: Vec<AgentQuestion>,
    #[serde(default)]
    pub decisions: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub attachments: Vec<AgentAttachment>,
    #[serde(default)]
    pub context: Vec<AgentContextReference>,
    #[serde(default)]
    pub steps: Vec<AgentPlanStep>,
    #[serde(default)]
    pub resolution: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentMessageDelivery {
    Async,
}

/// Why the Host says an agent needs the user: its turn ended, it asks permission (including a
/// question), or it entered an error state.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentAttentionReason {
    Finished,
    Response,
    Permission,
    Error,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentTurnState {
    Idle,
    Running,
    Completed,
    Failed,
    Interrupted,
    Recovering,
    Unavailable,
}

/// Work an agent's provider keeps running after its turn ends and that wakes the agent when it
/// finishes, such as a background shell or subagent.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentBackgroundTask {
    pub id: String,
    /// The provider's kind of work, such as Claude's `local_bash` or `local_agent`.
    pub kind: String,
    pub description: String,
}

/// What a client needs about an Agent Pane besides its the Host state, which the Host owns.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimeMetadata {
    /// The Host provider ID, such as `claude`, `codex` or an ACP agent's ID.
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Why the Pane cannot take input right now, shown above its conversation, in the Host's
    /// language.
    #[serde(default)]
    pub blocked_reason: Option<String>,
    /// The Host sentence `blocked_reason` is, which each reader renders in their own language;
    /// absent for words no catalog holds, such as an agent's own error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason_text: Option<crate::AgentText>,
}

impl AgentRuntimeMetadata {
    /// Says why the Pane cannot take input, with the sentence it is when it is one; `None` lets
    /// it take input again.
    pub fn set_blocked_reason(&mut self, reason: Option<(String, Option<crate::AgentText>)>) {
        let (reason, text) = reason.unzip();
        self.blocked_reason = reason;
        self.blocked_reason_text = text.flatten();
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimeSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_state: Option<Value>,
    pub stream_epoch: Uuid,
    pub runtime_sequence: u64,
    pub turn_id: Option<String>,
    pub state: AgentTurnState,
    /// Notification summaries of the conversation; the Host state travels in `provider_state`.
    pub items: Vec<AgentTimelineItem>,
    pub history_complete: bool,
    #[serde(default)]
    pub metadata: AgentRuntimeMetadata,
    /// Every message of the Pane that the user sent images with.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub message_images: Vec<AgentMessageImages>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentClientMessage {
    Attach {
        pane_id: PaneId,
        attachment_id: Uuid,
        #[serde(default)]
        stream_epoch: Option<Uuid>,
        #[serde(default)]
        after_sequence: Option<u64>,
        /// The complete provider snapshot this client can still reconstruct from.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        snapshot_base: Option<Uuid>,
    },
    UploadStart {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        upload_attempt_id: Uuid,
        attachment: AgentAttachment,
    },
    UploadChunk {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        upload_attempt_id: Uuid,
        file_id: Uuid,
        offset: u64,
        data: String,
    },
    UploadComplete {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        upload_attempt_id: Uuid,
        file_id: Uuid,
    },
    OpenSubagent {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        subagent_id: String,
    },
    /// Forks the Root Agent's native session through the turn `boundary` names, the original
    /// Fork menu's `boundaryCursor`/`boundaryMessageId`, into a new Root Agent Pane.
    ForkAgent {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        boundary: Value,
        placement: AgentForkPlacement,
    },
    ProviderAction {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        action: AgentProviderAction,
    },
    Detach {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
}

impl AgentClientMessage {
    #[must_use]
    pub const fn pane_id(&self) -> PaneId {
        match self {
            Self::Attach { pane_id, .. }
            | Self::UploadStart { pane_id, .. }
            | Self::UploadChunk { pane_id, .. }
            | Self::UploadComplete { pane_id, .. }
            | Self::OpenSubagent { pane_id, .. }
            | Self::ForkAgent { pane_id, .. }
            | Self::ProviderAction { pane_id, .. }
            | Self::Detach { pane_id, .. } => *pane_id,
        }
    }

    #[must_use]
    pub const fn attachment_id(&self) -> Uuid {
        match self {
            Self::Attach { attachment_id, .. }
            | Self::UploadStart { attachment_id, .. }
            | Self::UploadChunk { attachment_id, .. }
            | Self::UploadComplete { attachment_id, .. }
            | Self::OpenSubagent { attachment_id, .. }
            | Self::ForkAgent { attachment_id, .. }
            | Self::ProviderAction { attachment_id, .. }
            | Self::Detach { attachment_id, .. } => *attachment_id,
        }
    }
}

/// Where a forked Root Agent opens: beside its source, or in a new `Fork` Workspace.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentForkPlacement {
    Beside,
    Workspace,
}

/// Status of a Root Agent Pane running on an outdated Agent Host generation.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentPaneHostUpdate {
    pub generation: u16,
    pub target_generation: u16,
    pub compatible: bool,
    pub can_move: bool,
    pub resumable: bool,
}

/// A running turn is awaiting a question answer or tool approval.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPendingQuestion {
    /// Oldest known request time, in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[expect(clippy::large_enum_variant)]
pub enum AgentDaemonMessage {
    Provider {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        envelope: Value,
    },
    ProviderActionResult {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        result: AgentProviderActionResult,
    },
    Snapshot {
        pane_id: PaneId,
        attachment_id: Uuid,
        transfer_id: Uuid,
        chunk_index: u32,
        chunk_count: u32,
        snapshot: Box<AgentRuntimeSnapshot>,
    },
    ItemUpsert {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        item: AgentTimelineItem,
    },
    TurnState {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        turn_id: Option<String>,
        state: AgentTurnState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        completed_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        running_since: Option<i64>,
    },
    StatusSnapshot {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        turn_id: Option<String>,
        state: AgentTurnState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        completed_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        running_since: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pending_question: Option<AgentPendingQuestion>,
        /// The provider's background work as a whole set; only this message changes it.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        background_tasks: Vec<AgentBackgroundTask>,
        /// Present when this Root Agent Pane runs on an outdated Agent Host generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_update: Option<AgentPaneHostUpdate>,
    },
    AttentionResolved {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        request_id: String,
    },
    /// the Host decided the agent needs attention; Stoa delivers the notification.
    Attention {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        reason: AgentAttentionReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        /// The permission request a `permission` attention asks about.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        /// When the Host raised it; one attention keeps one timestamp across replays.
        timestamp: String,
        /// the Host's preview of the answer or request; absent when the Host had only fallback text.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preview: Option<String>,
    },
    /// The user saw the agent in the Host, which cleared its attention.
    AttentionCleared {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
    },
    AttachmentReady {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        attachment: AgentAttachment,
    },
    /// Messages whose sent images were stored or whose agent message ID became known.
    MessageImages {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        messages: Vec<AgentMessageImages>,
    },
    RuntimeMetadataUpdated {
        pane_id: PaneId,
        stream_epoch: Uuid,
        runtime_sequence: u64,
        metadata: Box<AgentRuntimeMetadata>,
    },
    ProjectionCreated {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        projection_pane_id: PaneId,
    },
    /// The Root Agent Pane a `forkAgent` command opened.
    ForkCreated {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        fork_pane_id: PaneId,
    },
    CommandReceipt {
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        accepted: bool,
        code: String,
        /// Contiguous bytes already stored when resuming an uploadStart.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        upload_offset: Option<u64>,
        /// Present when a page can act on the kind of refusal.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal: Option<AgentCommandRefusal>,
    },
    Error {
        pane_id: PaneId,
        attachment_id: Option<Uuid>,
        code: String,
        message: String,
        /// The Host sentence `message` is, which each reader renders in their own language. An
        /// error without an attachment reaches every device showing the Pane.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_text: Option<crate::AgentText>,
    },
    /// The title the agent's own CLI keeps for the Pane's session, its rename or the title it
    /// generated; `None` while it keeps none. `named` says whether a person set it (a rename) or
    /// the agent made it up itself; it is absent when the agent's record does not tell, as for
    /// Codex thread names. A named title shows over Stoa's generated one.
    NativeTitle {
        pane_id: PaneId,
        #[serde(default)]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        named: Option<bool>,
    },
    /// The agent's session accepted a name offered by Stoa. Stage 1 retains the manual title
    /// in the projection, independent of this relay event.
    SessionNamed {
        pane_id: PaneId,
        name: String,
        title: String,
    },
}

impl AgentDaemonMessage {
    #[must_use]
    pub const fn pane_id(&self) -> PaneId {
        match self {
            Self::Provider { pane_id, .. }
            | Self::Snapshot { pane_id, .. }
            | Self::ItemUpsert { pane_id, .. }
            | Self::TurnState { pane_id, .. }
            | Self::StatusSnapshot { pane_id, .. }
            | Self::AttentionResolved { pane_id, .. }
            | Self::Attention { pane_id, .. }
            | Self::AttentionCleared { pane_id, .. }
            | Self::RuntimeMetadataUpdated { pane_id, .. }
            | Self::MessageImages { pane_id, .. }
            | Self::AttachmentReady { pane_id, .. }
            | Self::ProjectionCreated { pane_id, .. }
            | Self::ForkCreated { pane_id, .. }
            | Self::CommandReceipt { pane_id, .. }
            | Self::Error { pane_id, .. }
            | Self::NativeTitle { pane_id, .. }
            | Self::SessionNamed { pane_id, .. } => *pane_id,
            Self::ProviderActionResult { pane_id, .. } => *pane_id,
        }
    }

    #[must_use]
    pub const fn attachment_id(&self) -> Option<Uuid> {
        match self {
            Self::Snapshot { attachment_id, .. }
            | Self::AttachmentReady { attachment_id, .. }
            | Self::ProjectionCreated { attachment_id, .. }
            | Self::ForkCreated { attachment_id, .. }
            | Self::CommandReceipt { attachment_id, .. } => Some(*attachment_id),
            Self::ProviderActionResult { attachment_id, .. } => Some(*attachment_id),
            Self::Error { attachment_id, .. } => *attachment_id,
            Self::Provider { .. }
            | Self::ItemUpsert { .. }
            | Self::TurnState { .. }
            | Self::StatusSnapshot { .. }
            | Self::AttentionResolved { .. }
            | Self::Attention { .. }
            | Self::AttentionCleared { .. }
            | Self::RuntimeMetadataUpdated { .. }
            | Self::MessageImages { .. }
            | Self::NativeTitle { .. }
            | Self::SessionNamed { .. } => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonAgentPaneCreateRequest {
    pub operation_id: Uuid,
    pub source_pane_id: PaneId,
    pub provider: String,
    pub provider_session_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonAgentPaneCreateResponse {
    pub daemon_id: DaemonId,
    pub pane_id: PaneId,
}

/// The native session a Root Agent Pane's provider allocated after the Pane was published.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonAgentSessionBindRequest {
    pub provider: String,
    pub provider_session_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonSubagentProjectionCreateRequest {
    pub operation_id: Uuid,
    pub parent_pane_id: PaneId,
    pub pane_id: PaneId,
    pub provider: String,
    pub provider_subagent_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonSubagentProjectionCreateResponse {
    pub pane_id: PaneId,
}

/// A Root Agent Pane for the native session `source_pane_id`'s session forked into.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonAgentForkCreateRequest {
    pub operation_id: Uuid,
    pub source_pane_id: PaneId,
    pub pane_id: PaneId,
    pub provider: String,
    pub provider_session_id: String,
    pub placement: AgentForkPlacement,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonAgentForkCreateResponse {
    pub pane_id: PaneId,
}

/// Where `stoa pane open` places a new Root Agent Pane on its Host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[serde(bound(deserialize = "N: Deserialize<'de>"))]
pub enum DaemonAgentPanePlacement<N = Name> {
    NewWorkspace {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<N>,
    },
    NewTab {
        workspace_id: WorkspaceId,
    },
    Beside {
        pane_id: PaneId,
    },
    Below {
        pane_id: PaneId,
    },
    InTab {
        tab_id: TabId,
    },
}

/// Every Workspace, Tab, Pane and display identity on one Daemon, in bootstrap order.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonLayoutResponse {
    pub workspaces: Vec<Workspace>,
    pub tabs: Vec<Tab>,
    pub identities: Vec<crate::IdentityView>,
    /// Root Agent Panes whose notification mode is not the default (`all`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pane_notifications: BTreeMap<PaneId, AgentNotificationMode>,
}

/// Opens a new Root Agent Pane directly at `placement`, as `stoa pane open` requests.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonRootAgentPaneOpenRequest {
    pub operation_id: Uuid,
    pub pane_id: PaneId,
    pub provider: String,
    pub provider_session_id: String,
    pub placement: DaemonAgentPanePlacement,
    /// Notification delivery mode to set on the opened (or explicitly resumed) Root Agent Pane.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<AgentNotificationMode>,
    /// How this Root Agent Pane was opened when it was not started directly by the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<stoa_domain::PaneOrigin>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonRootAgentPaneOpenResponse {
    pub daemon_id: DaemonId,
    pub workspace_id: WorkspaceId,
    pub tab_id: TabId,
    pub pane_id: PaneId,
    #[serde(default, skip_serializing_if = "AgentNotificationMode::is_default")]
    pub notifications: AgentNotificationMode,
}

/// The completed turn returned to the CLI and the Pane that opened it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonPaneReadRequest {
    pub opener: Option<PaneId>,
    pub turn_id: String,
}

/// Closes a Pane owned by this Daemon, as `stoa pane close` requests.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonPaneCloseRequest {
    pub operation_id: Uuid,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonPaneCloseResponse {
    pub pane_id: PaneId,
    pub closed: bool,
}

/// One of this Host's closed items with the Root Agent sessions it held, so the Host can search
/// their conversations in its own copies: `GET /api/daemons/{id}/closed-items`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonClosedItem {
    pub item: crate::ClosedItemSummary,
    pub sessions: Vec<crate::AgentSessionRef>,
}

/// Restores one of this Host's closed items as `closedItemRestore` does.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonClosedItemRestoreRequest {
    pub operation_id: Uuid,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonClosedItemRestoreResponse {
    /// The item's Panes as they are open now, in the item's order.
    pub pane_ids: Vec<PaneId>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_messages_are_discriminated_and_bound_to_a_pane() {
        let pane_id = PaneId::new();
        let message = AgentClientMessage::Attach {
            pane_id,
            attachment_id: Uuid::now_v7(),
            stream_epoch: None,
            after_sequence: None,
            snapshot_base: None,
        };
        assert_eq!(message.pane_id(), pane_id);
        assert_eq!(serde_json::to_value(message).unwrap()["type"], "attach");
    }

    #[test]
    fn provider_actions_keep_operation_identity() {
        let operation_id = Uuid::now_v7();
        let message = AgentClientMessage::ProviderAction {
            pane_id: PaneId::new(),
            attachment_id: Uuid::now_v7(),
            operation_id,
            sequence: 9,
            action: AgentProviderAction::Provider {
                method: "send".into(),
                args: serde_json::json!([]),
            },
        };
        let value = serde_json::to_value(message).unwrap();
        assert_eq!(value["type"], "providerAction");
        assert_eq!(value["action"]["type"], "provider");
        assert_eq!(value["operationId"], operation_id.to_string());
        assert_eq!(value["sequence"], 9);
    }

    #[test]
    fn upload_commands_remain_targeted() {
        let pane_id = PaneId::new();
        let attachment_id = Uuid::now_v7();
        let upload = AgentClientMessage::UploadComplete {
            pane_id,
            attachment_id,
            operation_id: Uuid::now_v7(),
            sequence: 3,
            upload_attempt_id: Uuid::now_v7(),
            file_id: Uuid::now_v7(),
        };
        assert_eq!(upload.pane_id(), pane_id);
        assert_eq!(upload.attachment_id(), attachment_id);
        assert_eq!(
            serde_json::to_value(upload).unwrap()["type"],
            "uploadComplete"
        );
    }
}
