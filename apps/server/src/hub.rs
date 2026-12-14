use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Instant,
};

use sqlx::{Row, SqlitePool};
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{
    AgentDaemonHeader, AgentDaemonMessage, AgentNotificationMode, AgentPaneStatus, AgentTurnState,
    DaemonConnectionStatus, DaemonHostVersion, DaemonMaintenanceAction, DaemonMaintenanceState,
    DaemonServerMessage, ServerMessage, TerminalFrame,
};
use tokio::sync::{
    Mutex, OwnedMutexGuard, RwLock, RwLockReadGuard, broadcast, mpsc, oneshot, watch,
};
use uuid::Uuid;

mod agent_direct;
mod agent_relay;
mod agent_status;
mod capabilities;
mod host_jobs;
mod job_hooks;
mod maintenance;
mod preview_state;
mod terminal_relay;

use agent_relay::AgentClientMap;
pub use agent_relay::{AgentFrame, AgentFrameKind, AgentRouteOutcome};
use agent_status::AgentStatusRecord;
pub use capabilities::DaemonCapabilities;
pub use job_hooks::{JobHookDelivery, JobHookFailure};
pub use maintenance::{
    DaemonMaintenanceRecord, ForceMoveAgentPaneError, StartDaemonMaintenanceError,
};
pub use terminal_relay::TerminalClientHandle;
use terminal_relay::TerminalClientMap;

type RegisteredSender<T> = (Uuid, mpsc::Sender<T>);

/// Requests waiting for a Daemon's answer, keyed by the Daemon asked and the request ID so no
/// other Daemon can answer them.
type Pending<T> = Arc<RwLock<HashMap<(DaemonId, Uuid), PendingRequest<T>>>>;

struct PendingRequest<T> {
    /// The control connection that carried the request. The Daemon answers only on it, so the
    /// request fails as soon as that connection closes.
    registration: Uuid,
    dispatch: Uuid,
    /// `None` when the connection closed first; dropped when the time limit passed.
    answer: oneshot::Sender<Option<T>>,
}

/// Why a Daemon request has no answer. Each caller keeps its own message for each.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RequestFailure {
    /// The caller's limit on waiting requests is reached.
    Busy,
    /// The Daemon is not connected, or its connection closed before answering.
    Disconnected,
    /// No answer arrived in the caller's time limit.
    TimedOut,
}

async fn answer_request<T>(pending: &Pending<T>, daemon: DaemonId, request_id: Uuid, answer: T) {
    if let Some(request) = pending.write().await.remove(&(daemon, request_id)) {
        let _ = request.answer.send(Some(answer));
    }
}

async fn fail_requests_sent_over<T>(pending: &Pending<T>, daemon: DaemonId, registration: Uuid) {
    for (_, request) in pending
        .write()
        .await
        .extract_if(|(asked, _), request| *asked == daemon && request.registration == registration)
    {
        let _ = request.answer.send(None);
    }
}

struct DaemonControl {
    registration: Uuid,
    runtime_id: Uuid,
    sender: mpsc::Sender<DaemonServerMessage>,
    status: DaemonConnectionStatus,
    ready: bool,
    keys_missing: bool,
    sleeping: bool,
    version: Option<String>,
    /// Supervised Host processes as the Daemon observed them when it connected.
    hosts: Vec<DaemonHostVersion>,
    /// What this connection's Hello advertised.
    capabilities: DaemonCapabilities,
}

/// Keeps the selected control connection current through readiness checks and dispatch.
struct ReadyDaemon<'a> {
    daemon: DaemonId,
    control: RwLockReadGuard<'a, DaemonControl>,
}

impl ReadyDaemon<'_> {
    /// Sends on this registration, then releases the connection lock and waits up to `limit` for
    /// its answer. `admit` sees the waiting requests and says whether this one may join them.
    /// The limit also clears the request when the caller stops waiting.
    async fn request<T: Send + Sync + 'static>(
        self,
        pending: &Pending<T>,
        request_id: Uuid,
        admit: impl FnOnce(&HashMap<(DaemonId, Uuid), PendingRequest<T>>) -> bool,
        limit: std::time::Duration,
        message: DaemonServerMessage,
    ) -> Result<T, RequestFailure> {
        let receiver = self
            .enqueue(pending, request_id, admit, limit, message)
            .await?;
        match receiver.await {
            Ok(Some(answer)) => Ok(answer),
            Ok(None) => Err(RequestFailure::Disconnected),
            Err(_) => Err(RequestFailure::TimedOut),
        }
    }

    async fn enqueue<T: Send + Sync + 'static>(
        self,
        pending: &Pending<T>,
        request_id: Uuid,
        admit: impl FnOnce(&HashMap<(DaemonId, Uuid), PendingRequest<T>>) -> bool,
        limit: std::time::Duration,
        message: DaemonServerMessage,
    ) -> Result<oneshot::Receiver<Option<T>>, RequestFailure> {
        let key = (self.daemon, request_id);
        let (answer, receiver) = oneshot::channel();
        let dispatch = Uuid::now_v7();
        {
            let mut waiting = pending.write().await;
            if waiting.contains_key(&key) || !admit(&waiting) {
                return Err(RequestFailure::Busy);
            }
            waiting.insert(
                key,
                PendingRequest {
                    registration: self.control.registration,
                    dispatch,
                    answer,
                },
            );
            if self.control.sender.try_send(message).is_err() {
                waiting.remove(&key);
                return Err(RequestFailure::Disconnected);
            }
        }
        drop(self);
        let waiting = pending.clone();
        tokio::spawn(async move {
            tokio::time::sleep(limit).await;
            let mut waiting = waiting.write().await;
            if waiting
                .get(&key)
                .is_some_and(|request| request.dispatch == dispatch)
            {
                waiting.remove(&key);
            }
        });
        Ok(receiver)
    }
}

#[derive(Clone, Debug)]
pub struct DaemonRuntimeInfo {
    pub version: Option<String>,
    pub hosts: Vec<DaemonHostVersion>,
    pub status: DaemonConnectionStatus,
}

/// Resolves once the credential that authenticated a Daemon socket or stream stops being valid:
/// revoked, replaced by a relink, or deleted with its Host.
pub struct DaemonCredential {
    revocations: watch::Receiver<u64>,
}

impl DaemonCredential {
    pub async fn revoked(&mut self) {
        // A dropped sender means the same: nothing can vouch for the credential any more.
        let _ = self.revocations.changed().await;
    }
}

#[derive(Clone)]
pub struct Hub {
    pub(crate) key_delivery: Arc<crate::key_delivery::KeyDelivery>,
    /// Agent outcomes, notification records and maintenance operations outlive the process here.
    pool: SqlitePool,
    messages: broadcast::Sender<ServerMessage>,
    /// Bumped per Daemon when its credential stops being valid; entries live while watched.
    credential_revocations: Arc<std::sync::Mutex<HashMap<DaemonId, watch::Sender<u64>>>>,
    /// Bumped after a commit that can end a device's session or change what it may use.
    sessions: watch::Sender<u64>,
    /// Bumped whenever clients are told that `/api/versions` changed.
    versions: watch::Sender<u64>,
    sealed_runtime: Arc<RwLock<HashMap<(DaemonId, String), stoa_protocol::Sealed>>>,
    sealed_rpcs: Pending<stoa_protocol::HostRpcResult>,
    daemon_controls: Arc<RwLock<HashMap<DaemonId, DaemonControl>>>,
    daemon_maintenance: Arc<RwLock<HashMap<DaemonId, DaemonMaintenanceRecord>>>,
    daemon_terminal_relays:
        Arc<stoa_transport::Routes<DaemonId, crate::key_delivery::Queued<Vec<u8>>>>,
    daemon_terminal_runtime_ids: Arc<RwLock<HashMap<DaemonId, Uuid>>>,
    daemon_agent_relays:
        Arc<RwLock<HashMap<DaemonId, RegisteredSender<crate::key_delivery::Queued<String>>>>>,
    daemon_agent_lifecycle: Arc<Mutex<HashMap<DaemonId, Arc<Mutex<()>>>>>,
    daemon_agent_runtime_ids: Arc<RwLock<HashMap<DaemonId, Uuid>>>,
    terminal_clients: Arc<RwLock<TerminalClientMap>>,
    agent_clients: Arc<RwLock<AgentClientMap>>,
    agent_statuses: Arc<RwLock<HashMap<PaneId, AgentStatusRecord>>>,
    /// Bumped when a notification event is created or becomes read.
    completions: tokio::sync::watch::Sender<u64>,
    terminal_ensures: Pending<bool>,
    agent_route_answers: Pending<bool>,
    /// Lightweight job summary each Host last reported; kept while offline (`running` cleared).
    host_jobs_summaries: Arc<RwLock<HashMap<DaemonId, stoa_protocol::HostJobsSummary>>>,
    preview_state_results: Pending<Option<stoa_protocol::PreviewStateResponse>>,
    force_move_agent_pane_results: Pending<Result<(), stoa_protocol::HostControlFailure>>,
    job_hook_results: Pending<JobHookDelivery>,
}

impl Hub {
    pub fn new(pool: SqlitePool) -> Self {
        let (messages, _) = broadcast::channel(512);
        Self {
            key_delivery: Arc::default(),
            pool,
            messages,
            credential_revocations: Arc::default(),
            sessions: watch::channel(0).0,
            versions: watch::channel(0).0,
            sealed_runtime: Default::default(),
            sealed_rpcs: Default::default(),
            daemon_controls: Arc::new(RwLock::new(HashMap::new())),
            daemon_maintenance: Arc::new(RwLock::new(HashMap::new())),
            daemon_terminal_relays: Arc::default(),
            daemon_terminal_runtime_ids: Arc::new(RwLock::new(HashMap::new())),
            daemon_agent_relays: Arc::new(RwLock::new(HashMap::new())),
            daemon_agent_lifecycle: Arc::default(),
            daemon_agent_runtime_ids: Arc::new(RwLock::new(HashMap::new())),
            terminal_clients: Arc::new(RwLock::new(HashMap::new())),
            agent_clients: Arc::new(RwLock::new(HashMap::new())),
            agent_statuses: Arc::new(RwLock::new(HashMap::new())),
            completions: tokio::sync::watch::channel(0).0,
            terminal_ensures: Arc::default(),
            agent_route_answers: Arc::default(),
            host_jobs_summaries: Arc::default(),
            preview_state_results: Arc::default(),
            force_move_agent_pane_results: Arc::default(),
            job_hook_results: Arc::default(),
        }
    }

    async fn ready_daemon(&self, daemon: DaemonId) -> Option<ReadyDaemon<'_>> {
        let control = RwLockReadGuard::try_map(self.daemon_controls.read().await, |controls| {
            controls.get(&daemon).filter(|control| control.ready)
        })
        .ok()?;
        Some(ReadyDaemon { daemon, control })
    }

    fn credential_revocations(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<DaemonId, watch::Sender<u64>>> {
        self.credential_revocations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Watch before checking a Daemon's credential, so a revocation committed after the check
    /// still closes whatever that credential opens.
    pub fn watch_daemon_credential(&self, daemon_id: DaemonId) -> DaemonCredential {
        let mut revocations = self.credential_revocations();
        revocations.retain(|_, sender| sender.receiver_count() > 0);
        DaemonCredential {
            revocations: revocations
                .entry(daemon_id)
                .or_insert_with(|| watch::channel(0).0)
                .subscribe(),
        }
    }

    /// Closes every socket and stream the Daemon's credential opened: control, Terminal and Agent
    /// relays, port tunnel and downloads. Call after its credential stops being valid.
    pub fn disconnect_daemon(&self, daemon_id: DaemonId) {
        if let Some(sender) = self.credential_revocations().get(&daemon_id) {
            sender.send_modify(|revocation| *revocation += 1);
        }
    }

    /// Watch before authenticating a long-lived socket or stream, so a change committed after the
    /// check still reaches it.
    pub(crate) fn watch_sessions(&self) -> crate::access::SessionWatch {
        crate::access::SessionWatch::new(self.sessions.subscribe())
    }

    /// Wakes every open session to read its access again. Call after committing a change that can
    /// end a session or change the Hosts it may use.
    pub(crate) fn sessions_changed(&self) {
        self.sessions.send_modify(|change| *change += 1);
    }

    pub async fn forget_daemon(&self, daemon_id: DaemonId) {
        self.disconnect_daemon(daemon_id);
        let _agent_guard = self.agent_lifecycle(daemon_id).await.lock_owned().await;
        self.daemon_controls.write().await.remove(&daemon_id);
        self.daemon_maintenance.write().await.remove(&daemon_id);
        self.daemon_terminal_relays.remove(&daemon_id).await;
        self.daemon_terminal_runtime_ids
            .write()
            .await
            .remove(&daemon_id);
        self.daemon_agent_relays.write().await.remove(&daemon_id);
        self.daemon_agent_runtime_ids
            .write()
            .await
            .remove(&daemon_id);
        self.host_jobs_summaries.write().await.remove(&daemon_id);
        self.versions_changed(Some(daemon_id));
    }

    pub async fn is_current_runtime(&self, daemon_id: DaemonId, runtime_id: Uuid) -> bool {
        self.daemon_controls
            .read()
            .await
            .get(&daemon_id)
            .is_some_and(|entry| entry.runtime_id == runtime_id)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ServerMessage> {
        self.messages.subscribe()
    }

    pub fn send(&self, message: ServerMessage) {
        let _ = self.messages.send(message);
    }

    /// Tells clients that what `/api/versions` reports for `daemon_id`, or with `None` the latest
    /// releases, changed. Automatic upgrades follow the same news.
    pub(crate) fn versions_changed(&self, daemon_id: Option<DaemonId>) {
        self.versions.send_modify(|change| *change += 1);
        self.send(ServerMessage::VersionsChanged { daemon_id });
    }

    /// Wakes whenever `versions_changed` tells clients something.
    pub(crate) fn watch_versions(&self) -> watch::Receiver<u64> {
        self.versions.subscribe()
    }

    pub async fn online_daemons(&self) -> HashSet<DaemonId> {
        self.daemon_controls
            .read()
            .await
            .iter()
            .filter_map(|(id, control)| control.ready.then_some(*id))
            .collect()
    }

    pub async fn daemon_sleeping(&self, id: DaemonId) -> bool {
        self.daemon_controls
            .read()
            .await
            .get(&id)
            .is_some_and(|c| c.sleeping)
    }
    pub async fn mark_daemon_sleeping(&self, id: DaemonId, registration: Uuid) -> bool {
        let mut controls = self.daemon_controls.write().await;
        let Some(control) = controls
            .get_mut(&id)
            .filter(|c| c.registration == registration)
        else {
            return false;
        };
        control.sleeping = true;
        control.ready = false;
        control.status = DaemonConnectionStatus::Offline;
        drop(controls);
        self.versions_changed(Some(id));
        true
    }

    pub async fn daemon_statuses(&self) -> HashMap<DaemonId, DaemonConnectionStatus> {
        self.daemon_controls
            .read()
            .await
            .iter()
            .map(|(id, control)| (*id, control.status))
            .collect()
    }

    /// Registers a control connection whose Hello advertised at most a Terminal loopback port.
    pub async fn register_daemon_control(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
        loopback_port: Option<u16>,
        status: DaemonConnectionStatus,
    ) -> (Uuid, mpsc::Receiver<DaemonServerMessage>, bool) {
        self.register_daemon_control_with(
            daemon_id,
            runtime_id,
            status,
            DaemonCapabilities {
                terminal_loopback: loopback_port,
                ..DaemonCapabilities::default()
            },
        )
        .await
    }

    /// Registers a control connection with the capabilities its Hello advertised, replacing the
    /// Daemon's previous one. Also says whether the same runtime was still ready on that one, so
    /// the handover keeps the Daemon online.
    pub async fn register_daemon_control_with(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
        status: DaemonConnectionStatus,
        capabilities: DaemonCapabilities,
    ) -> (Uuid, mpsc::Receiver<DaemonServerMessage>, bool) {
        let _agent_guard = self.agent_lifecycle(daemon_id).await.lock_owned().await;
        let registration = Uuid::now_v7();
        let (sender, receiver) = mpsc::channel(64);
        let mut controls = self.daemon_controls.write().await;
        let seamless_handover = controls.get(&daemon_id).is_some_and(|control| {
            control.runtime_id == runtime_id
                && control.ready
                && control.status == DaemonConnectionStatus::Online
        });
        controls.insert(
            daemon_id,
            DaemonControl {
                registration,
                runtime_id,
                sender,
                status: if seamless_handover {
                    DaemonConnectionStatus::Online
                } else {
                    status
                },
                ready: status == DaemonConnectionStatus::Online,
                keys_missing: false,
                sleeping: false,
                version: None,
                hosts: Vec::new(),
                capabilities,
            },
        );
        drop(controls);
        self.versions_changed(Some(daemon_id));
        if self
            .daemon_agent_runtime_ids
            .read()
            .await
            .get(&daemon_id)
            .is_some_and(|id| *id != runtime_id)
        {
            self.daemon_agent_relays.write().await.remove(&daemon_id);
        }
        (registration, receiver, seamless_handover)
    }

    pub async fn mark_daemon_ready(
        &self,
        daemon_id: DaemonId,
        registration: Uuid,
        recovery_pending: u32,
    ) -> bool {
        let mut controls = self.daemon_controls.write().await;
        let Some(control) = controls.get_mut(&daemon_id) else {
            return false;
        };
        if control.registration != registration {
            return false;
        }
        let newly_ready = !control.ready;
        control.ready = true;
        control.status = DaemonConnectionStatus::Online;
        let version = control.version.clone();
        let runtime_id = control.runtime_id;
        drop(controls);
        self.versions_changed(Some(daemon_id));
        if recovery_pending > 0 {
            return newly_ready;
        }
        self.refresh_durable_maintenance().await;
        self.finish_maintenance(daemon_id, runtime_id, version.as_deref())
            .await;
        newly_ready
    }

    pub async fn set_daemon_version(&self, id: DaemonId, registration: Uuid, version: String) {
        if let Some(control) = self.daemon_controls.write().await.get_mut(&id)
            && control.registration == registration
        {
            control.version = Some(version);
        } else {
            return;
        }
        self.versions_changed(Some(id));
    }

    pub async fn set_daemon_hosts(
        &self,
        id: DaemonId,
        registration: Uuid,
        hosts: Vec<DaemonHostVersion>,
    ) {
        if let Some(control) = self.daemon_controls.write().await.get_mut(&id)
            && control.registration == registration
        {
            control.hosts = hosts;
        } else {
            return;
        }
        self.versions_changed(Some(id));
    }

    pub async fn daemon_runtime_info(&self) -> HashMap<DaemonId, DaemonRuntimeInfo> {
        self.daemon_controls
            .read()
            .await
            .iter()
            .map(|(id, control)| {
                (
                    *id,
                    DaemonRuntimeInfo {
                        version: control.version.clone(),
                        hosts: control.hosts.clone(),
                        status: control.status,
                    },
                )
            })
            .collect()
    }

    /// Ends a control connection. Requests sent over it fail at once: the Daemon answers only on
    /// the connection that carried a request.
    pub async fn unregister_daemon_control(&self, daemon_id: DaemonId, registration: Uuid) -> bool {
        let current = self
            .unregister_current_control(daemon_id, registration)
            .await;
        fail_requests_sent_over(&self.sealed_rpcs, daemon_id, registration).await;
        fail_requests_sent_over(&self.terminal_ensures, daemon_id, registration).await;
        fail_requests_sent_over(&self.agent_route_answers, daemon_id, registration).await;
        fail_requests_sent_over(&self.force_move_agent_pane_results, daemon_id, registration).await;
        fail_requests_sent_over(&self.job_hook_results, daemon_id, registration).await;
        fail_requests_sent_over(&self.preview_state_results, daemon_id, registration).await;
        current
    }

    async fn unregister_current_control(&self, daemon_id: DaemonId, registration: Uuid) -> bool {
        self.refresh_durable_maintenance().await;
        let mut controls = self.daemon_controls.write().await;
        if let Some(control) = controls
            .get_mut(&daemon_id)
            .filter(|entry| entry.registration == registration)
        {
            let runtime_id = control.runtime_id;
            control.ready = false;
            control.status = if control.sleeping {
                DaemonConnectionStatus::Offline
            } else {
                DaemonConnectionStatus::Reconnecting
            };
            control.capabilities.terminal_loopback = None;
            drop(controls);
            self.versions_changed(Some(daemon_id));
            self.clear_host_jobs_running(daemon_id).await;
            self.await_maintenance_reconnect(daemon_id, runtime_id)
                .await;
            true
        } else {
            false
        }
    }

    pub async fn mark_daemon_offline_if_current(
        &self,
        daemon_id: DaemonId,
        registration: Uuid,
    ) -> bool {
        let mut controls = self.daemon_controls.write().await;
        let Some(control) = controls
            .get_mut(&daemon_id)
            .filter(|entry| entry.registration == registration && !entry.ready)
        else {
            return false;
        };
        if control.status == DaemonConnectionStatus::Offline {
            return false;
        }
        control.status = DaemonConnectionStatus::Offline;
        drop(controls);
        self.versions_changed(Some(daemon_id));
        true
    }

    pub async fn daemon_loopback_port(&self, daemon_id: DaemonId) -> Option<u16> {
        self.daemon_controls
            .read()
            .await
            .get(&daemon_id)
            .filter(|entry| entry.ready)
            .and_then(|entry| entry.capabilities.terminal_loopback)
    }

    pub(crate) async fn invalidate_runtime_keys(&self, hosts: &[DaemonId]) {
        self.sealed_runtime
            .write()
            .await
            .retain(|(host, _), _| !hosts.contains(host));
    }

    pub(crate) async fn set_sealed_runtime(
        &self,
        daemon_id: DaemonId,
        sealed: stoa_protocol::Sealed,
        bundle_id: Option<Uuid>,
        device_id: Option<Uuid>,
    ) {
        let (_, purpose, _) = sealed.parts();
        if bundle_id.is_none() {
            self.sealed_runtime
                .write()
                .await
                .insert((daemon_id, purpose.to_owned()), sealed.clone());
        }
        self.send(ServerMessage::SealedRuntime {
            daemon_id,
            sealed,
            bundle_id,
            device_id,
        });
    }

    pub async fn sealed_runtime(
        &self,
        scope: &crate::access::Scope,
    ) -> Vec<stoa_protocol::SealedRuntimeProjection> {
        self.sealed_runtime
            .read()
            .await
            .iter()
            .filter(|((daemon, _), _)| scope.allows(*daemon))
            .map(
                |((daemon_id, _), sealed)| stoa_protocol::SealedRuntimeProjection {
                    daemon_id: *daemon_id,
                    sealed: sealed.clone(),
                },
            )
            .collect()
    }

    pub(crate) async fn enqueue_sealed_rpc(
        &self,
        daemon: DaemonId,
        request: stoa_protocol::HostRpcRequest,
        device: &crate::access::DeviceAccess,
        timeout: std::time::Duration,
        preview: Option<stoa_protocol::PreviewAddressPolicy>,
        language: stoa_text::Language,
    ) -> Option<oneshot::Receiver<Option<stoa_protocol::HostRpcResult>>> {
        let ready = self.ready_daemon(daemon).await?;
        ready
            .enqueue(
                &self.sealed_rpcs,
                request.request_id,
                |waiting| waiting.len() < 256,
                timeout,
                DaemonServerMessage::SealedHostRpc {
                    request,
                    bundle_id: device.bundle_id,
                    device_id: device.id,
                    preview,
                    language: language.tag().to_owned(),
                },
            )
            .await
            .ok()
    }

    pub(crate) async fn answer_sealed_rpc(
        &self,
        daemon: DaemonId,
        registration: Uuid,
        response: stoa_protocol::HostRpcResult,
    ) {
        let mut waiting = self.sealed_rpcs.write().await;
        let key = (daemon, response.request_id);
        if waiting
            .get(&key)
            .is_some_and(|request| request.registration == registration)
            && let Some(request) = waiting.remove(&key)
        {
            let _ = request.answer.send(Some(response));
        }
    }

    /// Whether the Daemon has a control connection, ready or not, that takes its stored layout.
    pub(crate) async fn daemon_connected(&self, id: DaemonId) -> bool {
        self.daemon_controls.read().await.contains_key(&id)
    }

    /// Whether the Daemon's control connection comes from the runtime opening a data relay.
    pub(crate) async fn runtime_connected(&self, id: DaemonId, runtime_id: Uuid) -> bool {
        self.daemon_controls
            .read()
            .await
            .get(&id)
            .is_some_and(|control| control.runtime_id == runtime_id)
    }

    pub(crate) fn host_keys_changed(&self, daemon_id: DaemonId) {
        self.send(ServerMessage::HostKeysChanged { daemon_id });
    }

    pub(crate) async fn daemon_keys_missing(&self, id: DaemonId) -> bool {
        self.daemon_controls
            .read()
            .await
            .get(&id)
            .is_some_and(|entry| entry.keys_missing)
    }

    pub(crate) async fn mark_daemon_keys_missing(&self, id: DaemonId, registration: Uuid) {
        if let Some(entry) = self.daemon_controls.write().await.get_mut(&id)
            && entry.registration == registration
            && !entry.keys_missing
        {
            entry.keys_missing = true;
            self.host_keys_changed(id);
        }
    }

    pub(crate) async fn clear_daemon_keys_missing(&self, id: DaemonId) {
        if let Some(entry) = self.daemon_controls.write().await.get_mut(&id) {
            entry.keys_missing = false;
        }
    }

    pub async fn send_daemon_control(
        &self,
        daemon_id: DaemonId,
        message: DaemonServerMessage,
    ) -> bool {
        let sender = self
            .daemon_controls
            .read()
            .await
            .get(&daemon_id)
            .filter(|entry| {
                if matches!(
                    &message,
                    DaemonServerMessage::KeyRecipients(_)
                        | DaemonServerMessage::PairHello(_)
                        | DaemonServerMessage::StartKeyReset
                        | DaemonServerMessage::KeyResetCompleted { .. }
                        | DaemonServerMessage::HostDelivery(_)
                ) {
                    return !entry.keys_missing
                        || matches!(
                            message,
                            DaemonServerMessage::StartKeyReset
                                | DaemonServerMessage::KeyResetCompleted { .. }
                        );
                }
                entry.ready
                    || (entry.status == DaemonConnectionStatus::Reconnecting
                        && matches!(
                            message,
                            DaemonServerMessage::CloseAgent { .. }
                                | DaemonServerMessage::CloseTerminal { .. }
                                | DaemonServerMessage::ReconcileStoredState { .. }
                        ))
            })
            .map(|entry| entry.sender.clone());
        sender.is_some_and(|sender| sender.try_send(message).is_ok())
    }
}

pub(crate) fn unix_time() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn superseded_control_cannot_mark_new_daemon_connection_offline() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = DaemonId::new();
        let (first, _first_receiver, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                Some(57_324),
                DaemonConnectionStatus::Online,
            )
            .await;
        let (second, _second_receiver, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        assert_eq!(hub.daemon_loopback_port(daemon_id).await, None);
        assert!(hub.online_daemons().await.contains(&daemon_id));
        assert!(!hub.unregister_daemon_control(daemon_id, first).await);
        assert!(hub.online_daemons().await.contains(&daemon_id));
        assert!(hub.unregister_daemon_control(daemon_id, second).await);
        assert!(!hub.online_daemons().await.contains(&daemon_id));
        assert_eq!(
            hub.daemon_statuses().await[&daemon_id],
            DaemonConnectionStatus::Reconnecting
        );
        assert!(hub.mark_daemon_offline_if_current(daemon_id, second).await);
        assert_eq!(
            hub.daemon_statuses().await[&daemon_id],
            DaemonConnectionStatus::Offline
        );
    }

    #[tokio::test]
    async fn sleep_survives_disconnect_and_grace_but_not_a_new_registration() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon = DaemonId::new();
        let runtime = Uuid::now_v7();
        let (registration, _, _) = hub
            .register_daemon_control(daemon, runtime, None, DaemonConnectionStatus::Online)
            .await;
        assert!(!hub.mark_daemon_sleeping(daemon, Uuid::now_v7()).await);
        assert!(hub.mark_daemon_sleeping(daemon, registration).await);
        assert!(hub.unregister_daemon_control(daemon, registration).await);
        assert!(hub.daemon_sleeping(daemon).await);
        assert!(!hub.online_daemons().await.contains(&daemon));
        assert!(
            !hub.mark_daemon_offline_if_current(daemon, registration)
                .await
        );
        hub.register_daemon_control(daemon, runtime, None, DaemonConnectionStatus::Online)
            .await;
        assert!(!hub.daemon_sleeping(daemon).await);
        assert!(!hub.mark_daemon_sleeping(daemon, registration).await);
        assert!(hub.online_daemons().await.contains(&daemon));
    }

    #[tokio::test]
    async fn recovering_daemon_receives_lifecycle_commands_but_not_new_work() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon = DaemonId::new();
        let (_, mut commands, _) = hub
            .register_daemon_control(
                daemon,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        let pane = PaneId::new();
        assert!(
            hub.send_daemon_control(
                daemon,
                DaemonServerMessage::CloseAgent {
                    request_id: Uuid::now_v7(),
                    pane_id: pane
                }
            )
            .await
        );
        assert!(
            matches!(commands.recv().await, Some(DaemonServerMessage::CloseAgent { pane_id, .. }) if pane_id == pane)
        );
        assert!(
            hub.send_daemon_control(
                daemon,
                DaemonServerMessage::CloseTerminal {
                    request_id: Uuid::now_v7(),
                    pane_id: pane
                }
            )
            .await
        );
        assert!(matches!(
            commands.recv().await,
            Some(DaemonServerMessage::CloseTerminal { .. })
        ));
        assert!(
            hub.send_daemon_control(
                daemon,
                DaemonServerMessage::ReconcileStoredState {
                    terminals: vec![],
                    terminal_contexts: Default::default(),
                    agents: vec![],
                    inventory_sequence: Default::default(),
                }
            )
            .await
        );
        assert!(matches!(
            commands.recv().await,
            Some(DaemonServerMessage::ReconcileStoredState { .. })
        ));
        assert!(
            !hub.send_daemon_control(
                daemon,
                DaemonServerMessage::StartMaintenance {
                    operation_id: Uuid::now_v7(),
                    action: DaemonMaintenanceAction::RestartDaemon,
                    target_version: None
                }
            )
            .await
        );
        assert!(!hub.online_daemons().await.contains(&daemon));
    }

    #[tokio::test]
    async fn daemon_is_online_only_after_current_registration_is_ready() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = DaemonId::new();
        let (registration, _receiver, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        assert!(!hub.online_daemons().await.contains(&daemon_id));
        assert_eq!(
            hub.daemon_statuses().await[&daemon_id],
            DaemonConnectionStatus::Reconnecting
        );
        assert!(!hub.mark_daemon_ready(daemon_id, Uuid::now_v7(), 0).await);
        assert!(hub.mark_daemon_ready(daemon_id, registration, 0).await);
        assert!(hub.online_daemons().await.contains(&daemon_id));
    }

    #[tokio::test]
    async fn same_runtime_control_handover_does_not_publish_a_false_status_flap() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = DaemonId::new();
        let runtime_id = Uuid::now_v7();
        hub.register_daemon_control(daemon_id, runtime_id, None, DaemonConnectionStatus::Online)
            .await;

        let (registration, _commands, seamless_handover) = hub
            .register_daemon_control(
                daemon_id,
                runtime_id,
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;

        assert!(seamless_handover);
        assert_eq!(
            hub.daemon_statuses().await[&daemon_id],
            DaemonConnectionStatus::Online
        );
        assert!(!hub.online_daemons().await.contains(&daemon_id));
        assert!(hub.mark_daemon_ready(daemon_id, registration, 0).await);
        assert!(hub.online_daemons().await.contains(&daemon_id));
    }
}

#[cfg(test)]
mod restart_tests;

#[cfg(test)]
mod pending_tests;
