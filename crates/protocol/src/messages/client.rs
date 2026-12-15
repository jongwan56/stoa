//! The Web's control connection: `/ws/client` messages, and the bootstrap snapshot, mutations and
//! change batches of the shared state they keep current.
use serde::{Deserialize, Serialize};
use stoa_domain::{
    ClientId, DaemonId, GlobalSequence, LayoutNode, MutationId, Name, PaneId, Revision, SplitAxis,
    Tab, TabId, Workspace, WorkspaceId,
};
use uuid::Uuid;

use super::{TerminalCommand, TerminalDirectory, VersionRange};
use crate::agent::{AgentBackgroundTask, AgentPaneHostUpdate, AgentTurnState};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIndex {
    pub revision: Revision,
    pub workspace_ids: Vec<WorkspaceId>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonConnectionStatus {
    Online,
    Reconnecting,
    Offline,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonProjection {
    pub id: DaemonId,
    pub name: Name,
    pub revision: Revision,
    pub status: DaemonConnectionStatus,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sleeping: bool,
    pub last_seen_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
#[serde(bound(
    deserialize = "S: Deserialize<'de>, D: Deserialize<'de>, W: Deserialize<'de>, T: Deserialize<'de>"
))]
pub struct BootstrapSnapshot<S = crate::Sealed, D = DaemonProjection, W = Workspace, T = Tab> {
    pub sequence: GlobalSequence,
    pub workspace_index: WorkspaceIndex,
    pub daemons: Vec<D>,
    pub workspaces: Vec<W>,
    pub tabs: Vec<T>,
    #[serde(default)]
    pub agent_statuses: Vec<AgentPaneStatus>,
    #[serde(default)]
    pub terminal_commands: Vec<DaemonTerminalCommands>,
    #[serde(default)]
    pub terminal_directories: Vec<DaemonTerminalDirectories>,
    #[serde(default)]
    pub host_agents: Vec<crate::DaemonHostAgents>,
    #[serde(default)]
    pub host_jobs: Vec<crate::DaemonHostJobsSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sealed_runtime: Vec<SealedRuntimeProjection<S>>,
    /// Whether this Server has a preview base origin configured (`STOA_BROWSER_BASE`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_preview_enabled: bool,
    /// Whether preview sessions can be authenticated in a frame under the Stoa origin.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_preview_embed_enabled: bool,
}

/// The bootstrap projection before the receiving device opens its stored values.
pub type StoredBootstrap<R = crate::Sealed, S = crate::Sealed> =
    BootstrapSnapshot<R, StoredDaemonProjection<S>, crate::StoredWorkspace<S>, crate::StoredTab<S>>;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredDaemonProjection<S = crate::Sealed> {
    pub id: DaemonId,
    pub profile: Option<S>,
    pub revision: Revision,
    pub status: DaemonConnectionStatus,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sleeping: bool,
    pub last_seen_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SealedRuntimeProjection<S = crate::Sealed> {
    pub daemon_id: DaemonId,
    pub sealed: S,
}

/// Every Terminal command one Daemon currently reports; an empty list means none are running.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonTerminalCommands {
    pub daemon_id: DaemonId,
    pub commands: Vec<TerminalCommand>,
}

/// Every Terminal working directory one Daemon currently reports.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonTerminalDirectories {
    pub daemon_id: DaemonId,
    pub directories: Vec<TerminalDirectory>,
}

/// Which notifications a Root Agent Pane delivers to Desktop and Android devices.
/// `All` delivers every attention event; `Questions` delivers only permission and question
/// requests while keeping completion, new-response and error notifications quiet.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AgentNotificationMode {
    #[default]
    All,
    Questions,
}

impl AgentNotificationMode {
    pub const fn is_default(&self) -> bool {
        matches!(self, Self::All)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Questions => "questions",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentPaneStatus {
    /// Newest unseen receipt of the requesting person. A look acknowledges only through this ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_cursor: Option<i64>,
    pub pane_id: PaneId,
    pub state: AgentTurnState,
    #[serde(default)]
    pub pending_question: bool,
    /// Unix milliseconds when the Server observed the start of the current running turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_since: Option<i64>,
    /// Unix milliseconds when the oldest pending question or approval was requested, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question_since: Option<i64>,
    /// The key of the finished, failed or interrupted turn the Pane shows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_turn_id: Option<String>,
    /// Unix milliseconds when the turn ended, if reported by the Host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub read: bool,
    /// The user is done with the finished turn; a read one that is not still waits on the user.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub handled: bool,
    /// Which notifications this Root Agent Pane delivers to Desktop and Android devices.
    #[serde(default, skip_serializing_if = "AgentNotificationMode::is_default")]
    pub notifications: AgentNotificationMode,
    /// Work the agent's provider keeps running after the turn and will wake the agent for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub background_tasks: Vec<AgentBackgroundTask>,
    /// Present when this Root Agent Pane runs on an outdated Agent Host generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_update: Option<AgentPaneHostUpdate>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AggregateRef {
    WorkspaceIndex,
    Daemon { id: DaemonId },
    Workspace { id: WorkspaceId },
    Tab { id: TabId },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RevisionPrecondition {
    pub aggregate: AggregateRef,
    pub expected_revision: Revision,
}

/// What a new Pane opens. For non-Terminal content the device first sends it to the source Pane's
/// Host in a sealed `preparePane` request; the Host resolves the directory and returns the sealed
/// content the mutation stores.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PaneCreateContent {
    #[default]
    Terminal,
    /// The Git screen of the repository containing the source directory.
    Git,
    /// A loopback web preview on the Workspace’s Host.
    HostPreview { url: String },
    /// An unsent draft in the source directory; its first send starts the agent.
    AgentDraft { provider: String },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MutationCommand {
    ClosedItemRestore {
        closed_item_id: Uuid,
    },
    WorkspaceCreate {
        workspace_id: WorkspaceId,
        daemon_id: DaemonId,
        name: Name,
        tab_id: TabId,
        pane_id: PaneId,
    },
    WorkspaceRename {
        workspace_id: WorkspaceId,
        name: Name,
    },
    WorkspaceReorder {
        workspace_id: WorkspaceId,
        position: u32,
    },
    WorkspaceDelete {
        workspace_id: WorkspaceId,
    },
    TabCreate {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        pane_id: PaneId,
        name: Name,
        #[serde(default)]
        source_pane_id: Option<PaneId>,
        /// What the first Pane opens; a Terminal when absent.
        #[serde(default)]
        content: PaneCreateContent,
    },
    TabRename {
        tab_id: TabId,
        name: Name,
    },
    TabReorder {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        position: u32,
    },
    TabDelete {
        tab_id: TabId,
    },
    TabSplitPane {
        tab_id: TabId,
        pane_id: PaneId,
        new_pane_id: PaneId,
        axis: SplitAxis,
        ratio: u16,
        /// What the new Pane opens; a Terminal when absent.
        #[serde(default)]
        content: PaneCreateContent,
    },
    TabOpenWorkPane {
        tab_id: TabId,
        #[serde(default)]
        new_workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        new_tab_id: Option<TabId>,
        source_pane_id: PaneId,
        beside_pane_id: PaneId,
        pane_id: PaneId,
        cwd: String,
        target: serde_json::Value,
    },
    /// Puts an unsent draft in a Root Agent's place, as the agent's `/clear` asks.
    /// The Root Agent and its projections close as `TabClosePane` closes them.
    TabReplaceRootAgentWithDraft {
        tab_id: TabId,
        pane_id: PaneId,
        new_pane_id: PaneId,
        cwd: String,
        target: serde_json::Value,
    },
    TabConvertTerminalToGit {
        tab_id: TabId,
        pane_id: PaneId,
        path: String,
    },
    TabConvertTerminalToRootAgent {
        tab_id: TabId,
        pane_id: PaneId,
        provider: String,
        provider_session_id: String,
    },
    /// The Daemon records the native session a Root Agent's provider allocated after creation.
    TabBindRootAgentSession {
        tab_id: TabId,
        pane_id: PaneId,
        provider: String,
        provider_session_id: String,
    },
    TabAddSubagentProjection {
        tab_id: TabId,
        parent_pane_id: PaneId,
        pane_id: PaneId,
        provider: String,
        provider_subagent_id: String,
    },
    /// Opens a Root Agent of the native session `source_pane_id`'s session forked into, beside
    /// the source or, with `new_workspace_id` and `new_tab_id`, in a new `Fork` Workspace.
    TabAddRootAgentFork {
        tab_id: TabId,
        #[serde(default)]
        new_workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        new_tab_id: Option<TabId>,
        source_pane_id: PaneId,
        pane_id: PaneId,
        provider: String,
        provider_session_id: String,
    },
    /// Opens a Root Agent Pane on `daemon_id` at `placement`, as `stoa pane open` requests.
    DaemonOpenRootAgentPane {
        daemon_id: DaemonId,
        workspace_id: WorkspaceId,
        tab_id: TabId,
        pane_id: PaneId,
        placement: crate::DaemonAgentPanePlacement,
        provider: String,
        provider_session_id: String,
    },
    TabClosePane {
        tab_id: TabId,
        pane_id: PaneId,
    },
    TabMovePane {
        workspace_id: WorkspaceId,
        source_tab_id: TabId,
        target_tab_id: TabId,
        pane_id: PaneId,
        target_pane_id: PaneId,
        axis: SplitAxis,
        before: bool,
    },
    TabMovePaneToNewTab {
        workspace_id: WorkspaceId,
        source_tab_id: TabId,
        tab_id: TabId,
        pane_id: PaneId,
        name: Name,
    },
    /// Moves a Tab, its Panes and their runs to `position` among the Tabs of another Workspace on
    /// the same Host. A Workspace left without Tabs is deleted.
    TabMoveToWorkspace {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        target_workspace_id: WorkspaceId,
        position: u32,
    },
    /// Moves one of several Tabs of a Workspace into a new Workspace on the same Host, placed last.
    TabMoveToNewWorkspace {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        new_workspace_id: WorkspaceId,
        name: Name,
    },
    TabResizeSplit {
        tab_id: TabId,
        layout: LayoutNode,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MutationRequest<C = MutationCommand> {
    pub client_id: ClientId,
    pub mutation_id: MutationId,
    #[serde(default)]
    pub preconditions: Vec<RevisionPrecondition>,
    pub command: C,
}

pub type StoredMutationRequest = MutationRequest<StoredNameCommand>;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum StoredNameCommand {
    WorkspaceReorder {
        workspace_id: WorkspaceId,
        position: u32,
    },
    TabReorder {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        position: u32,
    },
    TabMovePane {
        workspace_id: WorkspaceId,
        source_tab_id: TabId,
        target_tab_id: TabId,
        pane_id: PaneId,
        target_pane_id: PaneId,
        axis: SplitAxis,
        before: bool,
    },
    TabMovePaneToNewTab {
        workspace_id: WorkspaceId,
        source_tab_id: TabId,
        tab_id: TabId,
        pane_id: PaneId,
        name: Option<crate::Sealed>,
    },
    TabMoveToWorkspace {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        target_workspace_id: WorkspaceId,
        position: u32,
    },
    TabMoveToNewWorkspace {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        new_workspace_id: WorkspaceId,
        name: Option<crate::Sealed>,
    },
    TabResizeSplit {
        tab_id: TabId,
        layout: LayoutNode,
    },
    TabOpenWorkPane {
        tab_id: TabId,
        new_workspace_id: Option<WorkspaceId>,
        new_tab_id: Option<TabId>,
        source_pane_id: PaneId,
        beside_pane_id: PaneId,
        pane_id: PaneId,
        content: crate::StoredPaneContent,
    },
    TabReplaceRootAgentWithDraft {
        tab_id: TabId,
        pane_id: PaneId,
        new_pane_id: PaneId,
        content: crate::StoredPaneContent,
        summary: crate::Sealed,
        contexts: std::collections::BTreeMap<PaneId, crate::Sealed>,
    },
    TabSplitPane {
        tab_id: TabId,
        pane_id: PaneId,
        new_pane_id: PaneId,
        axis: SplitAxis,
        ratio: u16,
        content: crate::StoredPaneContent,
    },
    WorkspaceDelete {
        workspace_id: WorkspaceId,
        summary: crate::Sealed,
        contexts: std::collections::BTreeMap<PaneId, crate::Sealed>,
    },
    TabDelete {
        tab_id: TabId,
        summary: crate::Sealed,
        contexts: std::collections::BTreeMap<PaneId, crate::Sealed>,
    },
    TabClosePane {
        tab_id: TabId,
        pane_id: PaneId,
        summary: crate::Sealed,
        contexts: std::collections::BTreeMap<PaneId, crate::Sealed>,
    },
    ClosedItemRestore {
        closed_item_id: Uuid,
    },
    WorkspaceCreate {
        daemon_id: DaemonId,
        workspace_id: WorkspaceId,
        tab_id: TabId,
        pane_id: PaneId,
        name: Option<crate::Sealed>,
    },
    WorkspaceRename {
        workspace_id: WorkspaceId,
        name: Option<crate::Sealed>,
    },
    TabCreate {
        workspace_id: WorkspaceId,
        tab_id: TabId,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        name: Option<crate::Sealed>,
        content: crate::StoredPaneContent,
    },
    TabRename {
        tab_id: TabId,
        name: Option<crate::Sealed>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MutationReceipt {
    Applied {
        sequence: GlobalSequence,
        revisions: Vec<AggregateRevision>,
    },
    Duplicate {
        sequence: GlobalSequence,
        revisions: Vec<AggregateRevision>,
    },
    Conflict {
        conflicts: Vec<RevisionConflict>,
    },
    Rejected {
        code: String,
        message: String,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AggregateRevision {
    pub aggregate: AggregateRef,
    pub revision: Revision,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RevisionConflict {
    pub aggregate: AggregateRef,
    pub expected: Revision,
    pub actual: Revision,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AggregateValue {
    WorkspaceIndex { value: WorkspaceIndex },
    Daemon { value: DaemonProjection },
    Workspace { value: Workspace },
    Tab { value: Tab },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AggregateChange {
    Replace {
        aggregate: AggregateRef,
        revision: Revision,
        value: AggregateValue,
    },
    Delete {
        aggregate: AggregateRef,
        revision: Revision,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ChangeBatch {
    pub sequence: GlobalSequence,
    pub mutation_id: Option<MutationId>,
    pub changes: Vec<AggregateChange>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ClientMessage {
    Hello {
        client_id: ClientId,
        versions: VersionRange,
        #[serde(default)]
        capabilities: Vec<String>,
        resume_after: GlobalSequence,
    },
    Ping {
        nonce: String,
        /// On foreground return, check grants and replay changes after this cursor.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_sequence: Option<GlobalSequence>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ServerMessage {
    Welcome {
        protocol_major: u16,
        sequence: GlobalSequence,
        oldest_replay_sequence: GlobalSequence,
    },
    ChangeBatch {
        batch: ChangeBatch,
    },
    SnapshotRequired {
        sequence: GlobalSequence,
    },
    DaemonStatus {
        daemon_id: DaemonId,
        status: DaemonConnectionStatus,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        sleeping: bool,
        last_seen_at: Option<String>,
    },
    AgentStatuses {
        statuses: Vec<AgentPaneStatus>,
    },
    AgentStatus {
        status: AgentPaneStatus,
    },
    /// A sealed report of a Host's runtime: Terminal commands and directories, its agents,
    /// background tasks or a person's conversation. A report for one person or device goes only
    /// there.
    SealedRuntime {
        daemon_id: DaemonId,
        sealed: crate::Sealed,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bundle_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_id: Option<Uuid>,
    },
    /// Lightweight summary of a Host's configured jobs. Sent only to clients that asked for
    /// `hostJobs`.
    HostJobsSummary {
        daemon_id: DaemonId,
        summary: crate::HostJobsSummary,
    },
    /// A Workspace, Tab or Pane title or description changed; read `/api/identities` again. Sent
    /// only to clients that asked for `identityChanges`.
    IdentitiesChanged,
    HostKeysChanged {
        daemon_id: DaemonId,
    },
    /// The approval list changed: a relink, for devices with access to that Host, or a new Host
    /// (`daemonId` null), for every remembered device on this Server.
    PendingInstallsChanged {
        daemon_id: Option<DaemonId>,
    },
    /// What `/api/versions` reports changed: a Host's entry (its connection, Stoa version,
    /// processes, maintenance or running Agents), or with `daemonId` null the latest releases.
    /// Sent only to clients that asked for `versionsChangedV1`.
    VersionsChanged {
        daemon_id: Option<DaemonId>,
    },
    Pong {
        nonce: String,
    },
    Error {
        code: String,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_additive_fields_are_accepted() {
        let json = r#"{
            "type":"hello",
            "clientId":"018f292e-1e7c-7a90-bf44-123456789abc",
            "versions":{"minimum":1,"maximum":1,"future":true},
            "capabilities":[],
            "resumeAfter":0,
            "futureField":"ignored"
        }"#;
        let message: ClientMessage = serde_json::from_str(json).unwrap();
        assert!(matches!(message, ClientMessage::Hello { .. }));
    }

    #[test]
    fn tab_create_defaults_to_terminal_and_accepts_an_agent_draft() {
        let mut command = serde_json::json!({
            "type": "tabCreate",
            "workspaceId": WorkspaceId::new(),
            "tabId": TabId::new(),
            "paneId": PaneId::new(),
            "name": "New Tab",
        });
        assert!(matches!(
            serde_json::from_value::<MutationCommand>(command.clone()).unwrap(),
            MutationCommand::TabCreate {
                content: PaneCreateContent::Terminal,
                ..
            }
        ));
        command["content"] = serde_json::json!({"type": "agentDraft", "provider": "codex"});
        assert!(matches!(
            serde_json::from_value::<MutationCommand>(command).unwrap(),
            MutationCommand::TabCreate { content: PaneCreateContent::AgentDraft { provider }, .. }
                if provider == "codex"
        ));
    }

    #[test]
    fn command_is_a_discriminated_union() {
        let command = MutationCommand::TabSplitPane {
            tab_id: TabId::new(),
            pane_id: PaneId::new(),
            new_pane_id: PaneId::new(),
            axis: SplitAxis::Horizontal,
            ratio: 5_000,
            content: PaneCreateContent::Terminal,
        };
        let json = serde_json::to_value(command).unwrap();
        assert_eq!(json["type"], "tabSplitPane");
    }
}
