//! A person's Stoa conversation on one Host: Stoa's own companion that talks across the
//! Host's Agent Panes. It is not an agent session. The Daemon runs it and keeps its log, and the
//! Server routes it to the devices of the person (access bundle) it belongs to.
use serde::{Deserialize, Serialize};
use stoa_domain::{PaneId, TabId, WorkspaceId};
use uuid::Uuid;

/// Who wrote a conversation entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ConversationRole {
    /// What the person typed or said.
    User,
    /// The companion's reply.
    Assistant,
    /// Something the companion did on the person's behalf, such as sending a message to a Pane.
    Activity,
}

/// One entry of the conversation.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationEntry {
    pub id: Uuid,
    pub role: ConversationRole,
    /// The entry's words; for an activity, in the language of the device whose message led to it.
    pub text: String,
    /// The Host sentence an activity's `text` is, which each of the person's devices renders in
    /// its own language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_text: Option<crate::AgentText>,
    /// Unix time in milliseconds.
    pub at_ms: i64,
    /// The Pane an activity concerns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
    /// Said aloud in a voice session rather than typed or written.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub spoken: bool,
}

/// What a device asks of the person's conversation on a Host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ConversationAction {
    /// The conversation as it is now.
    Read,
    /// A message from the person. Refused while the companion is still answering.
    Send {
        text: String,
        /// What the sending device shows, so "this" and "here" have a meaning.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        view: Option<ConversationView>,
        /// The agent, model and effort for a conversation that has not begun; its first entry
        /// fixes them. Refused for a begun conversation unless it is the one it runs on.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<ConversationAgent>,
    },
    /// Stops the companion's current answer.
    Stop,
    /// Starts a new conversation, keeping the previous one in the history.
    Clear,
    /// The person's earlier conversations, in the state's `history`.
    History,
    /// Makes an earlier conversation the current one, to read and continue.
    Open { conversation_id: Uuid },
    /// Talks in the same conversation by voice. The device's WebRTC offer goes to the voice
    /// service through the Host's Codex; the answer comes back in the state's `voice`. A voice
    /// session on another of the person's devices ends first.
    VoiceStart {
        session_id: Uuid,
        sdp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        view: Option<ConversationView>,
        /// As in `send`; voice needs Codex.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<ConversationAgent>,
    },
    /// The voice device now shows something else. Only the live session's device sends it.
    View {
        session_id: Uuid,
        view: ConversationView,
    },
    /// Ends this device's voice session.
    VoiceStop { session_id: Uuid },
    /// The agents a conversation can run on this Host, in the state's `agents`.
    Agents,
}

/// The agent a conversation runs on, and the model and effort the person chose for it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationAgent {
    /// The Host provider ID: `codex` or `claude`.
    pub provider: String,
    /// The agent's model ID; `None` runs the agent's default model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The model's reasoning effort ID; `None` runs the model's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// What a device shows: its Workspace, Tab and focused Pane on the conversation's Host.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<TabId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
}

/// The person's live voice session in the conversation.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationVoice {
    /// The device-chosen session ID; only the device that started it owns its media.
    pub session_id: Uuid,
    /// The voice service's WebRTC answer, only in the reply to `voiceStart`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

/// One of the person's conversations in the history.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: Uuid,
    /// The beginning of the person's first message.
    pub title: String,
    /// Unix time in milliseconds of its latest entry.
    pub last_at_ms: i64,
}

/// The conversation after an action: its latest entries, oldest first.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationState {
    /// The current conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<Uuid>,
    pub entries: Vec<ConversationEntry>,
    /// Whether the companion is answering.
    pub running: bool,
    /// The live voice session, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<ConversationVoice>,
    /// The person's conversations, newest first, only in the reply to `history`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<Vec<ConversationSummary>>,
    /// The current conversation's agent: the one it began on, or for one not begun yet the one it
    /// inherited; none for a person's first conversation until its first message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<ConversationAgent>,
    /// Only in the reply to `agents`: each agent a conversation can run on this Host as an Agent
    /// Pane's provider catalog lists it (`ProviderSnapshotEntry`), in the Host's order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<serde_json::Value>>,
}

/// A change in the conversation, sent to every device of the person.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ConversationEvent {
    /// An entry was added, or replaced the entry with the same ID. The first entry of a
    /// conversation carries the agent it fixed the conversation on.
    Entry {
        entry: ConversationEntry,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<ConversationAgent>,
    },
    /// More text of an assistant entry that is still being written.
    Delta { id: Uuid, text: String },
    /// The companion started or stopped answering.
    Running { running: bool },
    /// The companion asks the person's current device (the voice device, or the one that sent
    /// the latest message) to show a Pane.
    ShowPane { pane_id: PaneId },
    /// The answer failed; the text is for the person.
    Error {
        message: String,
        /// The Host sentence `message` is, which each device renders in its own language.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_text: Option<crate::AgentText>,
    },
    /// A new, empty conversation became the current one.
    Cleared,
    /// An earlier conversation became the current one; devices read it again.
    Opened { conversation_id: Uuid },
    /// A voice session started or ended (`None`). Never carries the WebRTC answer.
    Voice { voice: Option<ConversationVoice> },
}
