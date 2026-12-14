//! The Daemon's control connection: `/ws/daemon/{daemonId}` messages in both directions.
use serde::{Deserialize, Serialize};
use stoa_domain::{DaemonId, GlobalSequence, PaneId};
use uuid::Uuid;

use super::VersionRange;

/// A long-lived process the Daemon supervises. Replacing one ends the work it keeps alive.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonHostKind {
    /// Claude Code and ACP agent sessions.
    Agent,
    /// Codex App Server.
    Provider,
    /// Terminal PTYs.
    Terminal,
    #[serde(other)]
    Other,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TerminalControlError {
    PtySpawnFailed,
    PtyCloseFailed,
    WebrtcFailed,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonHostUpdate {
    /// Runs the generation this Daemon ships.
    Current,
    /// The Daemon replaces it by itself once its work is idle.
    Automatic,
    /// Newer code exists, but only an explicit restart of every Host applies it.
    Deferred,
    /// The Host did not answer, or the value came from a newer Daemon.
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonHostVersion {
    pub kind: DaemonHostKind,
    /// Build version of the running Host process, when it reports one.
    pub version: Option<String>,
    /// The running Host's generation; absent while the Daemon cannot reach it.
    pub generation: Option<u16>,
    /// Generation this Daemon ships; a newer value than `generation` is an available update.
    pub target_generation: u16,
    /// For the Agent Host, the oldest generation this Daemon keeps using until it replaces the
    /// Host. The Panes of an older Host stay disconnected until then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatible_generation: Option<u16>,
    pub update: DaemonHostUpdate,
    /// What an `Automatic` update waits for before the older Agent Host it keeps beside the
    /// current one ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<DaemonHostWait>,
}

/// Why an outdated Host is still running. Until it ends, its Panes keep running on it, or stay
/// unavailable when it is older than `compatible_generation`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonHostWait {
    pub reason: DaemonHostWaitReason,
    /// The Pane whose work holds the update, when one does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
    /// How many Panes the older Agent Host still runs, for `OpenPanes`, `HostLimit` and
    /// `IncompatiblePanes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_count: Option<u32>,
    /// Unix seconds since when the update has waited for this reason.
    pub since: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonHostWaitReason {
    /// The Daemon is still learning its Panes and their sessions.
    Preparing,
    /// A turn is running.
    Turn,
    /// A subagent or other background work is running.
    Background,
    /// An approval or question waits for the user's answer.
    Request,
    /// An agent whose session cannot be resumed after a Host restart is open.
    NotResumable,
    /// A rewound conversation waits for its next prompt; a Host restart would undo the rewind.
    Rewind,
    /// New Panes run on the current Agent Host while the older one still runs `pane_count`
    /// Panes; it ends when the last of them moves to the current Host or closes.
    OpenPanes,
    /// An older Agent Host below `compatible_generation` still runs `pane_count` Panes; those
    /// Panes stay disconnected and do not move automatically until closed or replaced.
    IncompatiblePanes,
    /// Every Agent Host slot the Daemon may run holds an older Host's Panes (`pane_count` in
    /// all), so the new generation waits for one of them to empty.
    HostLimit,
    /// The Host did not tell whether a Pane is working, or the value came from a newer Daemon.
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonMaintenanceAction {
    Upgrade,
    RestartDaemon,
    RestartAllHosts,
    RestartAgentHosts,
    RestartTerminalHost,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonMaintenanceState {
    Running,
    Succeeded,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum MaintenancePhase {
    Busy,
    Building,
    Restarting,
    Applying,
    Complete,
    Failed,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum MaintenanceErrorCode {
    MaintenanceBusy,
    MaintenanceFailed,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum HostControlErrorCode {
    #[default]
    PaneDirectoryUnavailable,
    GitRepositoryMissing,
    ForceMoveFailed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostControlFailure {
    pub code: HostControlErrorCode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<crate::Sealed>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DaemonMessage {
    KeysMissing,
    PairAccept(crate::PairAccept),
    PairRejected {
        #[serde(rename = "inviteId")]
        invite_id: uuid::Uuid,
        #[serde(rename = "deviceId")]
        device_id: uuid::Uuid,
    },
    SealedRuntime {
        sealed: crate::Sealed,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bundle_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_id: Option<Uuid>,
    },
    SealedHostRpcResult(crate::HostRpcResult),
    ShareKeyEndedAck {
        key_share_id: Uuid,
    },
    HostDeliveryHandled {
        delivery_id: Uuid,
    },
    /// The Host is about to sleep.
    PowerState {
        sleeping: bool,
    },
    /// The Hosts as they are now, when they changed since `Hello`.
    HostVersions {
        hosts: Vec<DaemonHostVersion>,
    },
    AgentRouteAuthorized {
        request_id: Uuid,
        accepted: bool,
    },
    Hello {
        daemon_id: DaemonId,
        versions: VersionRange,
        /// The Daemon's loopback listeners as `<name>:<port>`. The Server ignores other names.
        capabilities: Vec<String>,
        platform: String,
        version: String,
        /// Hosts observed when the connection opened.
        hosts: Vec<DaemonHostVersion>,
    },
    Heartbeat {
        sent_at: String,
    },
    Ready {
        protocol_major: u16,
        /// Control is usable while individual Agent sessions finish recovering.
        recovery_pending: u32,
    },
    MaintenanceProgress {
        operation_id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        report_id: Option<Uuid>,
        action: DaemonMaintenanceAction,
        state: DaemonMaintenanceState,
        phase: MaintenancePhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_code: Option<MaintenanceErrorCode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sealed_detail: Option<crate::Sealed>,
    },
    TerminalReady {
        request_id: Uuid,
        pane_id: PaneId,
        generation_id: Uuid,
    },
    TerminalError {
        request_id: Option<Uuid>,
        pane_id: PaneId,
        code: TerminalControlError,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<crate::Sealed>,
    },
    /// Outcome of a `ForceMoveAgentPane` request.
    ForceMoveAgentPaneResult {
        request_id: Uuid,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        failure: Option<HostControlFailure>,
    },
    /// Outcome of a `JobHook` webhook delivery.
    JobHookResult {
        request_id: Uuid,
        status: u16,
        #[serde(default)]
        body: serde_json::Value,
    },
    /// Lightweight summary of the Host's configured jobs, sent on connect and whenever counts
    /// change.
    HostJobsSummary {
        summary: crate::HostJobsSummary,
    },
    PreviewStateResult {
        request_id: Uuid,
        response: Option<crate::PreviewStateResponse>,
    },
    /// The person's conversation sent their message to a Pane or opened one with it, so that
    /// person is the Pane's requester for notifications, as if they had sent it themselves.
    ConversationPaneRequest {
        bundle_id: Uuid,
        pane_id: PaneId,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DaemonServerMessage {
    KeyRecipients(crate::KeyRecipients),
    PairHello(crate::PendingPairHello),
    /// Releases a Server relay attachment when its browser transport is gone.
    TerminalAttachmentEnded {
        pane_id: PaneId,
        attachment_id: Uuid,
        client_salt: [u8; 16],
    },
    SealedHostRpc {
        request: crate::HostRpcRequest,
        bundle_id: Uuid,
        device_id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preview: Option<crate::PreviewAddressPolicy>,
        /// The asking device's language tag (`en`, `ko`).
        language: String,
    },
    MaintenanceProgressReceived {
        report_id: Uuid,
    },
    StartKeyReset,
    KeyResetCompleted {
        reset_id: Uuid,
    },
    ShareKeyEnded {
        key_share_id: Uuid,
    },
    HostDelivery(crate::HostDelivery),
    AuthorizeAgentRoute {
        request_id: Uuid,
        ticket_hash: String,
        expires_at: u64,
        origin: String,
    },
    Welcome {
        protocol_major: u16,
        heartbeat_interval_ms: u32,
        /// The Server features the Daemon may use.
        capabilities: Vec<String>,
    },
    StartMaintenance {
        operation_id: Uuid,
        action: DaemonMaintenanceAction,
        #[serde(default)]
        target_version: Option<String>,
    },
    /// Force-moves a single Agent Pane from an outdated Host slot to the current Agent Host slot.
    ForceMoveAgentPane {
        request_id: Uuid,
        pane_id: PaneId,
    },
    EnsureStoredTerminal {
        request_id: Uuid,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        recovery_cwd: Option<crate::Sealed>,
        rows: u16,
        cols: u16,
    },
    CloseTerminal {
        request_id: Uuid,
        pane_id: PaneId,
    },
    CloseAgent {
        request_id: Uuid,
        pane_id: PaneId,
    },
    ReconcileStoredState {
        terminals: Vec<PaneId>,
        terminal_contexts: std::collections::BTreeMap<PaneId, crate::Sealed>,
        agents: Vec<StoredAgentPaneInventory>,
        inventory_sequence: GlobalSequence,
    },
    AuthorizeTerminalRoute {
        ticket_hash: String,
        pane_id: PaneId,
        attachment_id: Uuid,
        expires_at: u64,
    },
    /// Streams a download session on a new `/ws/daemon/{id}/downloads/{request_id}` socket.
    OpenFileDownload {
        request_id: Uuid,
        session_id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        range: Option<crate::ByteRange>,
    },
    /// Delivers an HTTP webhook request to a Host job.
    JobHook {
        request_id: Uuid,
        hook_id: String,
        method: String,
        #[serde(default)]
        headers: std::collections::BTreeMap<String, String>,
        #[serde(default)]
        body_base64: String,
        url: String,
    },
    PreviewState {
        request_id: Uuid,
        bundle_id: Uuid,
        action: crate::PreviewStateAction,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredAgentPaneInventory {
    pub pane_id: PaneId,
    pub content: crate::StoredPaneContent,
    pub recovery_cwd: Option<crate::Sealed>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PROTOCOL_MAJOR;

    #[test]
    fn daemon_ready_and_host_wait_reasons_are_explicit() {
        let ready = serde_json::to_value(DaemonMessage::Ready {
            protocol_major: PROTOCOL_MAJOR,
            recovery_pending: 0,
        })
        .unwrap();
        assert_eq!(ready["type"], "ready");
        assert_eq!(ready["protocolMajor"], PROTOCOL_MAJOR);
        assert_eq!(ready["recoveryPending"], 0);
        let incompatible = serde_json::to_value(DaemonHostWaitReason::IncompatiblePanes).unwrap();
        assert_eq!(incompatible, "incompatiblePanes");
        assert_eq!(
            serde_json::from_value::<DaemonHostWaitReason>(incompatible).unwrap(),
            DaemonHostWaitReason::IncompatiblePanes
        );
    }
}
