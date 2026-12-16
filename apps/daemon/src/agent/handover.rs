//! The Agent Host slots and moving Agent Panes between them.
//!
//! The Daemon keeps up to `crate::config::AGENT_HOST_SLOTS` Agent Host slots, each a Host process
//! of its own with its own endpoint. New sessions start in the current one, which runs this
//! Daemon's generation once a slot has been refreshed to it (`crate::host_upgrade`). A Pane whose
//! session runs in an older Host moves to the current one once that Host reports that the Pane's
//! agent runs no process (`processRunning` in its `activity`), so a move never touches a running
//! agent: it is what an idle release followed by a resume already is. The Pane opens in the new
//! Host without a process, and its next use starts one. A Pane whose process runs stays until its
//! Host's idle release ends it. A Pane whose agent cannot open its session again
//! (`resumes_elsewhere`) stays until it closes; a subagent Pane reads through its parent and goes
//! with it. Moving closes the session in the old Host before the new Host opens it, so a native
//! session never runs in two Hosts, and holds the Pane's calls until the new session is in place.
//!
//! Hosts below the wire compatibility floor are left running for an explicit cutover. Their
//! inventory can still be read without attaching to their sessions.
use stoa_protocol::{DaemonHostWait, DaemonHostWaitReason};

use super::*;
use crate::{
    agent_host::{COMPATIBLE_GENERATION, HostedPane},
    files::directory_missing,
    hosted::SessionOpenError,
};

/// How long one probe of a Pane's activity in its Host may take.
const PANE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a peer-messaging Claude session stays quiet while draining before warm handover.
const PEER_WARM_HANDOVER_IDLE_SECS: u64 = 5 * 60;
/// Maximum time a force-move waits for an active turn interrupt before closing on the old Host.
const FORCE_INTERRUPT_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MoveMode {
    /// Agent process already ended; reopen in the target Host without starting a process.
    Released,
    /// Handover while quiet/on user interaction; immediately reopen warm in the target Host.
    Warm,
}

tokio::task_local! {
    /// The Pane whose write lock the task already owns; its own calls may enter.
    pub(super) static SESSION_LOCKED: PaneId;
}

/// The Agent Host slots by their endpoint directories. The first is the original Host's; the others
/// listen in directories of their own (`crate::config::agent_slot_dir_name`). A slot runs a Host
/// only while it is needed (`crate::host_upgrade`).
pub(crate) struct HostSlots {
    endpoints: Vec<PathBuf>,
    current: std::sync::atomic::AtomicUsize,
    current_generation: std::sync::atomic::AtomicU16,
    target_generation: std::sync::atomic::AtomicU16,
}

impl HostSlots {
    pub(crate) fn new(state_dir: &Path) -> Self {
        let endpoints = (0..crate::config::AGENT_HOST_SLOTS)
            .map(|slot| {
                if slot == 0 {
                    state_dir.to_path_buf()
                } else {
                    state_dir.join(crate::config::agent_slot_dir_name(slot))
                }
            })
            .collect();
        Self {
            endpoints,
            current: std::sync::atomic::AtomicUsize::new(0),
            current_generation: std::sync::atomic::AtomicU16::new(0),
            target_generation: std::sync::atomic::AtomicU16::new(crate::agent_host::GENERATION),
        }
    }

    pub(crate) fn endpoints(&self) -> &[PathBuf] {
        &self.endpoints
    }

    pub(crate) fn current_slot(&self) -> usize {
        self.current.load(Ordering::Acquire)
    }

    /// Where new sessions start.
    pub(crate) fn current(&self) -> &Path {
        &self.endpoints[self.current_slot()]
    }

    pub(crate) fn set_current(&self, slot: usize) {
        if slot < self.endpoints.len() {
            self.current.store(slot, Ordering::Release);
        }
    }

    pub(crate) fn current_generation(&self) -> u16 {
        self.current_generation.load(Ordering::Acquire)
    }

    pub(crate) fn set_current_generation(&self, generation: u16) {
        self.current_generation.store(generation, Ordering::Release);
    }

    pub(crate) fn target_generation(&self) -> u16 {
        self.target_generation.load(Ordering::Acquire)
    }

    pub(crate) fn set_target_generation(&self, generation: u16) {
        self.target_generation.store(generation, Ordering::Release);
    }

    /// The current endpoint first, so a Pane found in both Hosts keeps its current session.
    fn by_preference(&self) -> Vec<PathBuf> {
        let current = self.current_slot();
        let mut endpoints = vec![self.endpoints[current].clone()];
        endpoints.extend(
            self.endpoints
                .iter()
                .enumerate()
                .filter(|(slot, _)| *slot != current)
                .map(|(_, endpoint)| endpoint.clone()),
        );
        endpoints
    }
}

fn absent(error: &DaemonError) -> bool {
    match error.io() {
        Some(error) => matches!(
            error.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
        ),
        None => crate::agent_host::session_not_running(error),
    }
}

impl AgentManager {
    /// Where new Agent sessions start.
    pub(crate) fn current_host_endpoint(&self) -> PathBuf {
        self.hosts.current().to_path_buf()
    }

    pub(crate) fn host_slots(&self) -> &HostSlots {
        &self.hosts
    }

    /// The Pane's session in whichever Agent Host runs it, if it runs one of `providers` (any when
    /// empty). A Pane both Hosts run, which only an interrupted move could leave, keeps the
    /// current Host's session and the other one closes.
    pub(super) async fn attach_hosted(
        &self,
        pane_id: PaneId,
        providers: &[&str],
    ) -> Result<HostedAgentSession, (PathBuf, SessionOpenError)> {
        let mut found: Option<HostedAgentSession> = None;
        let mut failure: Option<(PathBuf, SessionOpenError)> = None;
        for endpoint in self.hosts.by_preference() {
            match HostedAgentSession::attach(
                self.provider_state_dir.clone(),
                endpoint.clone(),
                self.daemon_id,
                pane_id,
                providers,
            )
            .await
            {
                Ok(session) if found.is_none() => found = Some(session),
                Ok(_) => {
                    tracing::warn!(%pane_id, "Closing a second Agent Host session of the Pane");
                    crate::agent_host::close(&endpoint, self.daemon_id, pane_id).await;
                }
                // Prefer a Host that holds the Pane, then an unresolved failure, then absence.
                Err(error) => {
                    if matches!(&error, SessionOpenError::Other(error) if crate::agent_host::update_required(error))
                        && let Ok(Ok(panes)) = tokio::time::timeout(
                            PANE_PROBE_TIMEOUT,
                            crate::agent_host::inventory(&endpoint, self.daemon_id),
                        )
                        .await
                        && !panes.iter().any(|pane| pane.pane_id == pane_id)
                    {
                        continue;
                    }
                    let rank = |error: &SessionOpenError| match error {
                        SessionOpenError::MissingDirectory(_) | SessionOpenError::Held { .. } => 4,
                        SessionOpenError::Other(error)
                            if crate::agent_host::update_required(error) =>
                        {
                            3
                        }
                        SessionOpenError::Other(error) if absent(error) => {
                            // A Host's answer about this Pane is stronger than an empty slot.
                            u8::from(crate::agent_host::session_not_running(error))
                        }
                        SessionOpenError::Other(_) => 2,
                    };
                    if failure
                        .as_ref()
                        .is_none_or(|(_, kept)| rank(&error) > rank(kept))
                    {
                        failure = Some((endpoint, error));
                    }
                }
            }
        }
        found.ok_or_else(|| {
            failure.unwrap_or_else(|| {
                (
                    self.current_host_endpoint(),
                    DaemonError::configuration("no Agent Host runs this Pane").into(),
                )
            })
        })
    }

    /// The sessions every Agent Host runs, by the endpoint of the Host that runs each. A Host
    /// that does not answer runs none. Uses `inventory` so sessions held by an older incompatible
    /// Host are still visible for orphan cleanup and reconcile protection.
    pub(crate) async fn hosted_panes(&self) -> Vec<(PathBuf, HostedPane)> {
        let mut hosted = Vec::new();
        for endpoint in self.hosts.endpoints() {
            if let Ok(panes) = crate::agent_host::inventory(endpoint, self.daemon_id).await {
                hosted.extend(panes.into_iter().map(|pane| (endpoint.clone(), pane)));
            }
        }
        hosted
    }

    pub(super) fn pane_gate(&self, pane_id: PaneId) -> Arc<tokio::sync::RwLock<()>> {
        let mut gates = self.pane_gates.lock().expect("Pane gates lock");
        Arc::clone(gates.entry(pane_id).or_default())
    }

    /// Holds the Pane's session in place for a provider call. Recovery and handover may call
    /// the provider while holding the write lock themselves.
    pub(super) async fn hold_session(
        &self,
        pane_id: PaneId,
    ) -> Option<tokio::sync::OwnedRwLockReadGuard<()>> {
        if SESSION_LOCKED
            .try_with(|moving| *moving == pane_id)
            .unwrap_or(false)
        {
            return None;
        }
        Some(self.pane_gate(pane_id).read_owned().await)
    }

    pub(super) fn forget_pane_gate(&self, pane_id: PaneId) {
        let mut gates = self.pane_gates.lock().expect("Pane gates lock");
        // Keep the same gate for tasks that queued while the closing task held it.
        if gates
            .get(&pane_id)
            .is_some_and(|gate| Arc::strong_count(gate) == 2)
        {
            gates.remove(&pane_id);
        }
    }

    /// Marks all followed sessions running on `endpoint` as draining so their idle timers shorten.
    pub(crate) async fn mark_slot_draining(&self, endpoint: &Path) {
        let sessions: Vec<HostedAgentSession> = self
            .hosted_sessions
            .lock()
            .await
            .values()
            .filter(|session| session.endpoint() == endpoint)
            .cloned()
            .collect();
        for session in sessions {
            session.set_draining(true).await;
        }
    }

    pub(super) fn refresh_runtime_host_update(&self, runtime: &mut AgentRuntime) -> bool {
        runtime.refresh_host_update(
            self.hosts.current_generation(),
            self.hosts.target_generation(),
        )
    }

    /// Recomputes per-Pane outdated Host metadata (e.g. `canMove`) when the current Agent Host
    /// slot changes and broadcasts updated `StatusSnapshot`s for Panes whose status changed.
    pub(crate) async fn sync_pane_host_updates(&self) {
        let current_generation = self.hosts.current_generation();
        let target_generation = self.hosts.target_generation();
        let mut updates = Vec::new();
        {
            let mut runtimes = self.runtimes.lock().await;
            for (pane_id, runtime) in runtimes.iter_mut() {
                if runtime.refresh_host_update(current_generation, target_generation)
                    && !runtime.recovering()
                {
                    updates.push(runtime.status_snapshot(*pane_id));
                }
            }
        }
        for message in updates {
            self.emit(message);
        }
    }

    /// Probes which Agent Host slot holds `pane_id` and returns its reported generation.
    pub(super) async fn pane_host_generation(&self, pane_id: PaneId) -> Option<u16> {
        for endpoint in self.hosts.endpoints() {
            if let Ok(Ok(panes)) = tokio::time::timeout(
                PANE_PROBE_TIMEOUT,
                crate::agent_host::inventory(endpoint, self.daemon_id),
            )
            .await
                && panes.iter().any(|pane| pane.pane_id == pane_id)
                && let Ok(Ok(status)) = tokio::time::timeout(
                    PANE_PROBE_TIMEOUT,
                    crate::agent_host::status(endpoint, self.daemon_id),
                )
                .await
            {
                return Some(status.generation);
            }
        }
        None
    }

    /// Opportunistically moves an idle Pane on an older compatible Agent Host onto the newer
    /// current Host right before a user `send`, `prepare`, or settings update (JIT handover).
    pub(super) async fn jit_handover_if_outdated(self: &Arc<Self>, pane_id: PaneId) {
        let Some(session) = self.hosted_sessions.lock().await.get(&pane_id).cloned() else {
            return;
        };
        let from = session.endpoint().to_path_buf();
        let target = self.current_host_endpoint();
        let from_gen = session.host_generation();
        let target_gen = self.hosts.current_generation();
        if from == target || from_gen < COMPATIBLE_GENERATION || target_gen <= from_gen {
            return;
        }
        match self
            .move_pane_with_mode(pane_id, &from, from_gen, &target, MoveMode::Warm)
            .await
        {
            Ok(true) => {
                tracing::info!(%pane_id, from_gen, target_gen, "JIT handover moved Agent Pane to current Host");
                self.notify_handover();
            }
            Ok(false) => {}
            Err(error) => {
                tracing::debug!(%pane_id, %error, "JIT handover skipped");
            }
        }
    }

    /// Explicitly force-moves a single Agent Pane from an outdated Host slot onto the current
    /// newer Host slot, interrupting any active turn on this Pane alone while leaving every other
    /// Agent Pane and Terminal untouched.
    pub async fn force_move_pane(self: &Arc<Self>, pane_id: PaneId) -> DaemonResult<()> {
        let _lifecycle = self.resume_lock.lock().await;
        let _moving = self.pane_gate(pane_id).write_owned().await;
        let manager = Arc::clone(self);
        SESSION_LOCKED
            .scope(pane_id, async move {
                manager.force_move_pane_held(pane_id).await
            })
            .await
    }

    async fn force_move_pane_held(self: &Arc<Self>, pane_id: PaneId) -> DaemonResult<()> {
        let target = self.current_host_endpoint();
        let target_gen = self.hosts.current_generation();
        let (provider, thread_id, cwd, settings, resumable, host_update_required, is_projection) = {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes.get(&pane_id).ok_or_else(unknown_pane)?;
            let resumable = matches!(runtime.provider.as_str(), "claude" | "codex")
                || runtime.reports_resumable();
            (
                runtime.provider.clone(),
                runtime.thread_id.clone(),
                runtime.cwd.clone(),
                runtime.settings.clone(),
                resumable,
                runtime.host_update_required,
                runtime.projection_parent.is_some(),
            )
        };
        if is_projection {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.handover.subagentPane"
            )));
        }

        let followed = self.hosted_sessions.lock().await.get(&pane_id).cloned();
        if let Some(session) = followed {
            let from = session.endpoint().to_path_buf();
            let from_gen = session.host_generation();
            if from == target {
                if target_gen >= crate::agent_host::GENERATION {
                    return Ok(());
                }
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.handover.slotNotReady"
                )));
            }
            if target_gen <= from_gen {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.handover.notNewer"
                )));
            }
            let cwd = session.cwd.clone();
            if directory_missing(&cwd).await? {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.handover.noDirectory"
                )));
            }
            // Best-effort interrupt if a turn is running before closing on the old Host.
            let _ = tokio::time::timeout(
                FORCE_INTERRUPT_TIMEOUT,
                session.call_provider("interrupt", json!([])),
            )
            .await;
            let env = session.env();
            session.detach();
            self.hosted_sessions.lock().await.remove(&pane_id);
            crate::agent_host::close(&from, self.daemon_id, pane_id).await;

            let resume = (resumable && !thread_id.starts_with(PENDING_PROVIDER_SESSION_PREFIX))
                .then_some(thread_id);
            let started = self
                .start_hosted_session_with(
                    target,
                    pane_id,
                    provider.as_str(),
                    cwd,
                    resume,
                    settings,
                    env,
                    false,
                )
                .await;
            if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
                runtime.title_moved = true;
            }
            let adopted = match started {
                Ok(session) => {
                    self.adopt_hosted_session(pane_id, session, "forceMove")
                        .await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = adopted {
                tracing::debug!(target: "stoa_local::process", %pane_id, %error, "Forced Agent Pane move failed; recovering it");
                self.recover_moved_pane(pane_id).await;
                self.notify_handover();
                return Err(error);
            }
            self.notify_handover();
            tracing::info!(%pane_id, provider, "Agent Pane force-moved to the current Agent Host");
            return Ok(());
        }

        // Unattached Pane waiting on an incompatible Host: close it in whichever older slot holds
        // it, then recover onto the current Host slot.
        if host_update_required {
            if target_gen < crate::agent_host::COMPATIBLE_GENERATION {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.handover.slotNotReady"
                )));
            }
            if let Some(cwd) = cwd.as_deref()
                && directory_missing(Path::new(cwd)).await?
            {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.handover.noDirectory"
                )));
            }
            let mut closed_any = false;
            for endpoint in self.hosts.endpoints() {
                if endpoint == &target {
                    continue;
                }
                if let Ok(panes) = crate::agent_host::inventory(endpoint, self.daemon_id).await
                    && panes.iter().any(|pane| pane.pane_id == pane_id)
                {
                    crate::agent_host::close(endpoint, self.daemon_id, pane_id).await;
                    closed_any = true;
                }
            }
            if !closed_any {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.handover.paneNotFound"
                )));
            }
            self.recover_moved_pane(pane_id).await;
            self.notify_handover();
            return Ok(());
        }

        Err(DaemonError::AgentRecovering)
    }

    /// Moves to the current Agent Host the Panes of the Host at `from`, of `generation`, whose agent
    /// runs no process (or is a quiet peer-messaging Claude ready for warm handover), and returns
    /// how many Panes that Host still runs.
    pub(crate) async fn move_quiet_panes(self: &Arc<Self>, from: &Path, generation: u16) -> usize {
        let Ok(Ok(hosted)) = tokio::time::timeout(
            PANE_PROBE_TIMEOUT,
            crate::agent_host::inventory(from, self.daemon_id),
        )
        .await
        else {
            return 0;
        };
        let target = self.current_host_endpoint();
        if generation < COMPATIBLE_GENERATION || from == target || !self.inventory_reconciled() {
            return hosted.len();
        }
        let mut remaining = hosted.len();
        for pane in hosted {
            // The move checks again after it acquires the Pane's gate.
            let Some(mode) = self.quiet_move_mode(from, pane.pane_id).await else {
                continue;
            };
            match self
                .move_pane_with_mode(pane.pane_id, from, generation, &target, mode)
                .await
            {
                Ok(true) => remaining -= 1,
                Ok(false) => {}
                Err(error) => {
                    tracing::warn!(target: "stoa_local::process", pane_id = %pane.pane_id, %error, "Agent Pane could not move to the current Agent Host");
                    crate::telemetry::error(
                        crate::telemetry::ErrorKind::SessionRecovery,
                        Some(pane.pane_id),
                    )
                    .attr("source", "agentHostMove")
                    .emit();
                }
            }
        }
        remaining
    }

    /// Moves one Pane's session from the Host at `from` to the one at `to`, or leaves it when
    /// anything uses it now. `Ok(true)` when the Pane no longer runs in `from`.
    #[cfg_attr(not(all(test, unix)), expect(dead_code))]
    pub(super) async fn move_pane(
        self: &Arc<Self>,
        pane_id: PaneId,
        from: &Path,
        generation: u16,
        to: &Path,
    ) -> DaemonResult<bool> {
        self.move_pane_with_mode(pane_id, from, generation, to, MoveMode::Released)
            .await
    }

    async fn move_pane_with_mode(
        self: &Arc<Self>,
        pane_id: PaneId,
        from: &Path,
        generation: u16,
        to: &Path,
        mode: MoveMode,
    ) -> DaemonResult<bool> {
        // Lock order: the lifecycle lock, which closing a Pane during reconciliation holds while it
        // waits for the Pane's gate, then the gate, which is never waited for here: a call in
        // progress keeps the Pane where it is, and it moves at a later check.
        let _lifecycle = self.resume_lock.lock().await;
        let Ok(_moving) = self.pane_gate(pane_id).try_write_owned() else {
            return Ok(false);
        };
        let manager = Arc::clone(self);
        let (from, to) = (from.to_path_buf(), to.to_path_buf());
        SESSION_LOCKED
            .scope(pane_id, async move {
                manager
                    .move_pane_held(pane_id, &from, generation, &to, mode)
                    .await
            })
            .await
    }

    async fn move_pane_held(
        self: &Arc<Self>,
        pane_id: PaneId,
        from: &Path,
        generation: u16,
        to: &Path,
        mode: MoveMode,
    ) -> DaemonResult<bool> {
        if generation < COMPATIBLE_GENERATION {
            return Ok(false);
        }
        let followed = self
            .hosted_sessions
            .lock()
            .await
            .get(&pane_id)
            .filter(|session| session.endpoint() == from)
            .cloned();
        let (runtime_cwd, plan) = {
            let runtimes = self.runtimes.lock().await;
            match runtimes.get(&pane_id) {
                // A Pane this Daemon follows moves only when nothing runs or waits in it.
                Some(runtime) if !runtime.recovery_pending => {
                    if move_blocker(runtime).is_some() {
                        return Ok(false);
                    }
                    (
                        runtime.cwd.clone(),
                        Some((
                            runtime.provider.clone(),
                            runtime.thread_id.clone(),
                            runtime.settings.clone(),
                        )),
                    )
                }
                // One it cannot follow, such as on an outdated Host, resumes through recovery.
                Some(runtime) => (runtime.cwd.clone(), None),
                // One the Server no longer shows is closed by the next reconciliation.
                None => return Ok(false),
            }
        };
        let cwd = followed
            .as_ref()
            .map(|session| session.cwd.clone())
            .or_else(|| runtime_cwd.map(PathBuf::from));
        if let Some(cwd) = &cwd
            && !matches!(directory_missing(cwd).await, Ok(false))
        {
            return Ok(false);
        }
        // The Pane's gate keeps the process state the Host reports stable through the move.
        let ready = match mode {
            MoveMode::Released => self.idle_in_host(from, pane_id).await,
            MoveMode::Warm => self.releasable_in_host(from, pane_id).await,
        };
        if !ready {
            return Ok(false);
        }
        let Some((provider, thread_id, settings)) = plan else {
            crate::agent_host::close(from, self.daemon_id, pane_id).await;
            self.recover_moved_pane(pane_id).await;
            return Ok(true);
        };
        let Some(session) = followed else {
            return Ok(false);
        };
        let cwd = cwd
            .ok_or_else(|| DaemonError::configuration("the Agent Pane has no working directory"))?;
        let env = session.env();
        // The old Host lets go of the native session before the new one opens it.
        session.detach();
        self.hosted_sessions.lock().await.remove(&pane_id);
        crate::agent_host::close(from, self.daemon_id, pane_id).await;
        // Claude writes no transcript before the first prompt; such a Pane starts afresh.
        let resume = (!thread_id.starts_with(PENDING_PROVIDER_SESSION_PREFIX)).then_some(thread_id);
        let released = mode == MoveMode::Released;
        let started = self
            .start_hosted_session_with(
                to.to_path_buf(),
                pane_id,
                provider.as_str(),
                cwd,
                resume,
                settings,
                env,
                released,
            )
            .await;
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            runtime.title_moved = true;
        }
        let adopted = match started {
            Ok(session) => self.adopt_hosted_session(pane_id, session, "move").await,
            Err(error) => Err(error),
        };
        if let Err(error) = adopted {
            tracing::debug!(target: "stoa_local::process", %pane_id, %error, "Agent Pane move failed; recovering it");
            self.recover_moved_pane(pane_id).await;
            if self
                .runtimes
                .lock()
                .await
                .get(&pane_id)
                .is_some_and(AgentRuntime::history_unavailable)
            {
                // The old Host released the Pane and recovery recorded why it cannot return.
                return Ok(true);
            }
            return Err(error);
        }
        tracing::info!(%pane_id, provider, ?mode, "Agent Pane moved to the current Agent Host");
        Ok(true)
    }

    /// Recovers a Pane whose session left its Host, as a Daemon restart would.
    async fn recover_moved_pane(self: &Arc<Self>, pane_id: PaneId) {
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            runtime.recovery_pending = true;
        }
        self.recover_pane_held(pane_id, true).await;
    }

    /// Queries the Pane's activity from its followed session, falling back to what the Host keeps
    /// of the session when this Daemon does not follow the Pane.
    pub(super) async fn pane_activity(&self, endpoint: &Path, pane_id: PaneId) -> Option<Value> {
        let followed = self
            .hosted_sessions
            .lock()
            .await
            .get(&pane_id)
            .filter(|session| session.endpoint() == endpoint)
            .cloned();
        if let Some(session) = followed {
            return tokio::time::timeout(
                PANE_PROBE_TIMEOUT,
                session.call_provider("activity", json!([])),
            )
            .await
            .ok()
            .and_then(Result::ok);
        }
        let attached = tokio::time::timeout(
            PANE_PROBE_TIMEOUT,
            crate::agent_host::process_client::ThinSessionClient::attach(
                endpoint.to_path_buf(),
                self.daemon_id,
                pane_id,
            ),
        )
        .await
        .ok()
        .and_then(Result::ok)?;
        let process_running = attached
            .state
            .child
            .as_ref()
            .is_some_and(|child| child.running);
        Some(json!({
            "running": attached.state.busy,
            "pendingPermissions": 0,
            "runningSubagents": 0,
            "processRunning": process_running,
            "canRelease": !attached.state.busy,
        }))
    }

    /// Whether the Host reports that there is no process, active work, or outstanding approval.
    async fn idle_in_host(&self, endpoint: &Path, pane_id: PaneId) -> bool {
        let Some(activity) = self.pane_activity(endpoint, pane_id).await else {
            return false;
        };
        activity_quiet(&activity) && activity["processRunning"] == false
    }

    /// Whether the Pane is idle and can safely hand over (either process already ended or the
    /// interpreter reports `canRelease == true`, e.g. no active turns, approvals, background work,
    /// pending rewind, or Claude scheduled crons).
    async fn releasable_in_host(&self, endpoint: &Path, pane_id: PaneId) -> bool {
        let Some(activity) = self.pane_activity(endpoint, pane_id).await else {
            return false;
        };
        activity_quiet(&activity)
            && (activity["processRunning"] == false || activity["canRelease"] == true)
    }

    /// Determines whether a quiet background handover should move this Pane now:
    /// - `Released`: its agent process has already exited (normal idle handover).
    /// - `Warm`: a peer-messaging Claude session that has been quiet for at least 5 minutes
    ///   while draining, so it restarts immediately on the current Host with minimal offline time.
    async fn quiet_move_mode(&self, endpoint: &Path, pane_id: PaneId) -> Option<MoveMode> {
        let activity = self.pane_activity(endpoint, pane_id).await?;
        if !activity_quiet(&activity) {
            return None;
        }
        if activity["processRunning"] == false {
            return Some(MoveMode::Released);
        }
        if activity["canRelease"] == true
            && activity["sawPeer"] == true
            && activity["idleSeconds"].as_u64().unwrap_or(0) >= PEER_WARM_HANDOVER_IDLE_SECS
        {
            return Some(MoveMode::Warm);
        }
        None
    }

    /// Records how many Panes keep an older Agent Host running, reported to the Server.
    /// `incompatible_panes` counts Panes held by a Host below `COMPATIBLE_GENERATION`, which do
    /// not move automatically; `at_limit` says no slot is left for this Daemon's generation.
    pub(crate) fn report_host_handover(
        &self,
        compatible_panes: usize,
        incompatible_panes: usize,
        at_limit: bool,
    ) {
        let total = compatible_panes.saturating_add(incompatible_panes);
        let to_count = |n: usize| Some(u32::try_from(n).unwrap_or(u32::MAX));
        let next = if at_limit {
            Some((DaemonHostWaitReason::HostLimit, to_count(total)))
        } else if total == 0 {
            None
        } else if !self.inventory_reconciled() {
            Some((DaemonHostWaitReason::Preparing, None))
        } else if incompatible_panes > 0 {
            Some((
                DaemonHostWaitReason::IncompatiblePanes,
                to_count(incompatible_panes),
            ))
        } else {
            Some((DaemonHostWaitReason::OpenPanes, to_count(compatible_panes)))
        };
        self.host_update_wait.send_if_modified(|current| {
            let next = next.map(|(reason, pane_count)| DaemonHostWait {
                reason,
                pane_id: None,
                pane_count,
                since: current
                    .as_ref()
                    .filter(|wait| wait.reason == reason)
                    .map_or_else(unix_seconds, |wait| wait.since),
            });
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
    }

    /// Reports the Hosts again, such as after new sessions switched to another Agent Host.
    pub(crate) fn report_host_change(&self) {
        self.host_update_wait.send_modify(|_| {});
    }

    pub(crate) fn host_update_wait(&self) -> Option<DaemonHostWait> {
        self.host_update_wait.borrow().clone()
    }

    pub(crate) fn watch_host_update_wait(
        &self,
    ) -> tokio::sync::watch::Receiver<Option<DaemonHostWait>> {
        self.host_update_wait.subscribe()
    }
}

fn activity_quiet(activity: &Value) -> bool {
    activity["running"] != true
        && activity["pendingPermissions"].as_u64().unwrap_or_default() == 0
        && activity["runningSubagents"].as_u64().unwrap_or_default() == 0
}

fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// Why the Pane cannot resume on another Host now.
fn move_blocker(runtime: &AgentRuntime) -> Option<&'static str> {
    // A subagent projection reads through its parent and moves with it.
    if runtime.projection_parent.is_some() {
        return Some("a subagent follows its parent");
    }
    if !matches!(runtime.provider.as_str(), "claude" | "codex") && !runtime.reports_resumable() {
        return Some("this agent cannot open its session on another Agent Host");
    }
    if runtime.history_unavailable()
        || matches!(
            runtime.state,
            AgentTurnState::Running | AgentTurnState::Recovering | AgentTurnState::Unavailable
        )
    {
        return Some("the Pane is not idle");
    }
    // A rewind holds only in the agent's process until the next prompt, as CLI /rewind does.
    if runtime.rewind_pending {
        return Some("a rewound conversation waits for its next prompt");
    }
    if !runtime.background_tasks.is_empty()
        || runtime
            .subagents
            .values()
            .any(|subagent| matches!(subagent.status, AgentSubagentStatus::Running))
    {
        return Some("background work is still running");
    }
    if !runtime.pending.is_empty() {
        return Some("a request waits for its user");
    }
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    const REPORTS: u16 = COMPATIBLE_GENERATION;
    const GEN: u16 = REPORTS + 2;

    fn workdir() -> PathBuf {
        std::env::temp_dir()
    }

    /// What one fixture Agent Host's runtime was asked, by method.
    pub(super) type Calls = Arc<std::sync::Mutex<Vec<(String, Value)>>>;

    fn serve_slot(
        tasks: &std::sync::Mutex<HashMap<usize, tokio::task::JoinHandle<()>>>,
        endpoint: &Path,
        slot: usize,
        record: Calls,
        activity: Arc<std::sync::Mutex<Value>>,
        generation: u16,
    ) {
        if let Some(task) = tasks.lock().unwrap().remove(&slot) {
            task.abort();
        }
        let _ = std::fs::remove_file(endpoint.join("agent-host.sock"));
        let runtime = fixture_runtime(slot, record, activity);
        let reported = Some(generation);
        let task = crate::agent_host::serve_fixture_at(endpoint, runtime, reported);
        tasks.lock().unwrap().insert(slot, task);
    }

    pub(super) struct Hosts {
        pub(super) manager: Arc<AgentManager>,
        pub(super) endpoints: Vec<PathBuf>,
        pub(super) calls: Vec<Calls>,
        /// What each Host reports a Pane does, by Host.
        pub(super) activity: Arc<std::sync::Mutex<Value>>,
        /// The fixture Host serving each slot.
        tasks: Arc<std::sync::Mutex<HashMap<usize, tokio::task::JoinHandle<()>>>>,
    }

    fn fixture_runtime(
        slot: usize,
        record: Calls,
        activity: Arc<std::sync::Mutex<Value>>,
    ) -> crate::agent_fixture::ProviderFixture {
        crate::agent_fixture::ProviderFixture::fixture_handler(move |method, args| {
            record.lock().unwrap().push((method.into(), args.clone()));
            match method {
                // A Host reads the session's title anew after it opens.
                "open" => json!({"sessionId":"thread","sequence":0,
                    "agent":{"nativeTitle":null},
                    "timeline":{"epoch":format!("e{slot}"),"rows":[]}}),
                "activity" => activity.lock().unwrap().clone(),
                "send" => panic!("moving a Pane must not prompt its agent"),
                _ => Value::Null,
            }
        })
    }

    impl Hosts {
        /// The first two Agent Host slots, the first reporting `first_generation`.
        pub(super) async fn start(first_generation: Option<u16>) -> Self {
            Self::start_slots(&[Some(first_generation.unwrap_or(GEN)), Some(GEN)]).await
        }

        /// A Host in each slot that names a generation, reporting it.
        pub(super) async fn start_slots(generations: &[Option<u16>]) -> Self {
            let manager = crate::agent::tests::test_manager().await;
            let endpoints = manager.hosts.endpoints().to_vec();
            let hosts = Self {
                manager,
                calls: endpoints.iter().map(|_| Calls::default()).collect(),
                endpoints,
                activity: Arc::new(std::sync::Mutex::new(json!({"running":false,
                    "pendingPermissions":0,"runningSubagents":0,"processRunning":false}))),
                tasks: Arc::default(),
            };
            for (slot, generation) in generations.iter().enumerate() {
                if let Some(generation) = generation {
                    hosts.serve(slot, *generation);
                }
            }
            hosts
        }

        /// Runs a fixture Host of `generation` in the slot, in place of the one there.
        fn serve(&self, slot: usize, generation: u16) {
            serve_slot(
                &self.tasks,
                &self.endpoints[slot],
                slot,
                Arc::clone(&self.calls[slot]),
                Arc::clone(&self.activity),
                generation,
            );
        }

        /// Starts this generation's fixture Host in a refreshed slot and ends a retired one,
        /// recording both.
        pub(super) fn control(
            &self,
        ) -> (
            crate::host_upgrade::SlotControl,
            Arc<std::sync::Mutex<Vec<String>>>,
        ) {
            let log = Arc::new(std::sync::Mutex::new(Vec::new()));
            let (tasks, endpoints, calls, activity) = (
                Arc::clone(&self.tasks),
                self.endpoints.clone(),
                self.calls.clone(),
                Arc::clone(&self.activity),
            );
            let refreshed = Arc::clone(&log);
            let retired = Arc::clone(&log);
            let retire_tasks = Arc::clone(&self.tasks);
            let control = crate::host_upgrade::SlotControl {
                refresh: Arc::new(move |slot| {
                    refreshed.lock().unwrap().push(format!("refresh {slot}"));
                    serve_slot(
                        &tasks,
                        &endpoints[slot],
                        slot,
                        Arc::clone(&calls[slot]),
                        Arc::clone(&activity),
                        GEN,
                    );
                    Box::pin(async { Ok(()) })
                }),
                retire: Arc::new(move |slot| {
                    retired.lock().unwrap().push(format!("retire {slot}"));
                    if let Some(task) = retire_tasks.lock().unwrap().remove(&slot) {
                        task.abort();
                    }
                    Box::pin(async { Ok(()) })
                }),
            };
            (control, log)
        }

        /// A Claude Pane whose session `session_id` runs in the slot's Host.
        pub(super) async fn pane_in(&self, slot: usize, session_id: &str) -> PaneId {
            self.pane_with(slot, "claude", session_id).await
        }

        /// A Pane of `provider` whose session `session_id` runs in the slot's Host.
        pub(super) async fn pane_with(
            &self,
            slot: usize,
            provider: &str,
            session_id: &str,
        ) -> PaneId {
            self.pane_at(slot, provider, session_id, &workdir()).await
        }

        /// A Pane of `provider` whose session `session_id` runs in `cwd` in the slot's Host.
        async fn pane_at(
            &self,
            slot: usize,
            provider: &str,
            session_id: &str,
            cwd: &Path,
        ) -> PaneId {
            let pane = PaneId::new();
            let session = self
                .manager
                .start_hosted_session_in(
                    self.endpoints[slot].clone(),
                    pane,
                    provider,
                    cwd.to_path_buf(),
                    Some(session_id.into()),
                    None,
                    None,
                )
                .await
                .unwrap();
            self.manager
                .insert_runtime(pane, provider.into(), session_id.into())
                .await;
            self.manager
                .adopt_hosted_session(pane, session, "test")
                .await
                .unwrap();
            pane
        }

        /// A Claude Pane whose session runs in the first Host, started from a shell with `env`.
        pub(super) async fn pane(&self, env: Option<ShellEnvironment>) -> PaneId {
            let pane = PaneId::new();
            let session = self
                .manager
                .start_hosted_session_in(
                    self.endpoints[0].clone(),
                    pane,
                    "claude",
                    workdir(),
                    Some("thread".into()),
                    Some(json!({"model":"claude-opus-5-5","modeId":"plan"})),
                    env,
                )
                .await
                .unwrap();
            self.manager
                .insert_runtime(pane, "claude".into(), "thread".into())
                .await;
            if let Some(runtime) = self.manager.runtimes.lock().await.get_mut(&pane) {
                runtime.settings = Some(json!({"model":"claude-opus-5-5","modeId":"plan"}));
            }
            self.manager
                .adopt_hosted_session(pane, session, "test")
                .await
                .unwrap();
            pane
        }

        pub(super) fn opened(&self, slot: usize) -> Vec<Value> {
            self.calls[slot]
                .lock()
                .unwrap()
                .iter()
                .filter(|(method, _)| method == "open")
                .map(|(_, args)| args[0].clone())
                .collect()
        }

        pub(super) async fn hosted(&self, slot: usize) -> Vec<PaneId> {
            crate::agent_host::list(&self.endpoints[slot], self.manager.daemon_id)
                .await
                .unwrap()
                .into_iter()
                .map(|pane| pane.pane_id)
                .collect()
        }

        pub(super) async fn stop(self) {
            for session in self.manager.hosted_sessions.lock().await.values() {
                session.detach();
            }
            for (_, task) in self.tasks.lock().unwrap().drain() {
                task.abort();
            }
            std::fs::remove_dir_all(&self.endpoints[0]).ok();
        }
    }

    fn files_containing(root: &Path, needle: &[u8]) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut pending = vec![root.to_path_buf()];
        while let Some(directory) = pending.pop() {
            for entry in std::fs::read_dir(directory).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    pending.push(path);
                } else if std::fs::read(&path)
                    .is_ok_and(|bytes| bytes.windows(needle.len()).any(|window| window == needle))
                {
                    found.push(path);
                }
            }
        }
        found
    }

    #[tokio::test]
    async fn an_unusable_worktree_keeps_the_session_in_its_source_host() {
        let hosts = Hosts::start(Some(GEN - 1)).await;
        let cwd = hosts.endpoints[0].join("worktree");
        fs::create_dir(&cwd).await.unwrap();
        let pane = hosts.pane_at(0, "claude", "thread", &cwd).await;
        hosts.manager.hosts.set_current(1);
        hosts.manager.hosts.set_current_generation(GEN);
        fs::remove_dir(&cwd).await.unwrap();
        assert!(
            !hosts
                .manager
                .move_pane(pane, &hosts.endpoints[0], GEN - 1, &hosts.endpoints[1])
                .await
                .unwrap()
        );
        assert!(hosts.manager.force_move_pane(pane).await.is_err());
        // A symlink loop makes metadata fail for a reason other than a missing path.
        {
            std::os::unix::fs::symlink(&cwd, &cwd).unwrap();
            assert!(directory_missing(&cwd).await.is_err());
            assert!(
                !hosts
                    .manager
                    .move_pane(pane, &hosts.endpoints[0], GEN - 1, &hosts.endpoints[1])
                    .await
                    .unwrap()
            );
        }
        assert_eq!(hosts.hosted(0).await, [pane]);
        assert!(hosts.opened(1).is_empty());
        assert!(
            !hosts.calls[0]
                .lock()
                .unwrap()
                .iter()
                .any(|(method, _)| matches!(method.as_str(), "activity" | "interrupt" | "close"))
        );
        hosts.stop().await;
    }

    #[tokio::test]
    async fn a_moved_pane_resumes_in_the_current_host_with_its_settings_and_shell() {
        let hosts = Hosts::start(None).await;
        let secret = "moved-secret-value";
        let env = ShellEnvironment::from([("SHELL_TOKEN".to_owned(), secret.to_owned())]);
        let pane = hosts.pane(Some(env.clone())).await;
        if let Some(runtime) = hosts.manager.runtimes.lock().await.get_mut(&pane) {
            runtime.native_title = Some(Some("Fix the login".into()));
        }
        let mut events = hosts.manager.subscribe();
        hosts.manager.hosts.set_current(1);
        let moved = hosts
            .manager
            .move_pane(pane, &hosts.endpoints[0], GEN, &hosts.endpoints[1])
            .await
            .unwrap();
        assert!(moved);
        // The old Host let go of the native session; the new one resumed it as it ran.
        assert!(hosts.hosted(0).await.is_empty());
        assert_eq!(hosts.hosted(1).await, vec![pane]);
        let opened = hosts.opened(1);
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0]["persistence"]["sessionId"], "thread");
        assert_eq!(opened[0]["config"]["provider"], "claude");
        assert_eq!(opened[0]["config"]["cwd"], json!(workdir()));
        assert_eq!(opened[0]["config"]["model"], "claude-opus-5-5");
        assert_eq!(opened[0]["config"]["modeId"], "plan");
        assert_eq!(opened[0]["env"]["SHELL_TOKEN"], secret);
        // The Pane keeps its title until the new Host reads one.
        assert_eq!(
            hosts.manager.runtimes.lock().await[&pane].native_title,
            Some(Some("Fix the login".into()))
        );
        while let Ok(event) = events.try_recv() {
            assert!(
                !matches!(event, AgentDaemonMessage::NativeTitle { .. }),
                "a move must not clear the Pane's title"
            );
        }
        let session = hosts
            .manager
            .hosted_sessions
            .lock()
            .await
            .get(&pane)
            .cloned()
            .unwrap();
        assert_eq!(session.endpoint(), hosts.endpoints[1]);
        // The shell's variables pass from Host to Host in memory only, never in a trace.
        assert_eq!(session.env(), Some(env));
        let metadata = crate::agent_host::SessionEnvironment(session.env().unwrap());
        assert!(!format!("{metadata:?}").contains(secret));
        assert!(files_containing(&hosts.endpoints[0], secret.as_bytes()).is_empty());
        // A Pane in the current Host stays there.
        assert!(
            !hosts
                .manager
                .move_pane(pane, &hosts.endpoints[0], GEN, &hosts.endpoints[1])
                .await
                .unwrap()
        );
        hosts.stop().await;
    }

    #[tokio::test]
    async fn calls_wait_while_the_pane_moves_and_then_reach_the_new_host() {
        let hosts = Hosts::start(None).await;
        let pane = hosts.pane(None).await;
        hosts.manager.hosts.set_current(1);
        // The move holds the Pane's gate, as `move_pane` takes it.
        let gate = hosts.manager.pane_gate(pane).write_owned().await;
        let manager = Arc::clone(&hosts.manager);
        let call = tokio::spawn(async move {
            manager
                .call_hosted_session(pane, "snapshot", json!([]))
                .await
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!call.is_finished());
        // The move's own calls pass its gate.
        let manager = Arc::clone(&hosts.manager);
        let (from, to) = (hosts.endpoints[0].clone(), hosts.endpoints[1].clone());
        let moved = SESSION_LOCKED
            .scope(pane, async move {
                manager
                    .move_pane_held(pane, &from, GEN, &to, MoveMode::Released)
                    .await
            })
            .await
            .unwrap();
        assert!(moved);
        assert!(!call.is_finished());
        drop(gate);
        call.await.unwrap().unwrap();
        let snapshots = |slot: usize| {
            hosts.calls[slot]
                .lock()
                .unwrap()
                .iter()
                .filter(|(method, _)| method == "snapshot")
                .count()
        };
        assert_eq!((snapshots(0), snapshots(1)), (0, 1));
        hosts.stop().await;
    }

    #[tokio::test]
    async fn recovery_finds_a_pane_in_either_host_and_keeps_only_the_current_session() {
        let hosts = Hosts::start(None).await;
        let pane = hosts.pane(None).await;
        hosts.manager.hosts.set_current(1);
        // Sessions start in the current Host.
        assert_eq!(hosts.manager.current_host_endpoint(), hosts.endpoints[1]);
        let found = hosts
            .manager
            .attach_hosted(pane, &["claude"])
            .await
            .unwrap();
        assert_eq!(found.endpoint(), hosts.endpoints[0]);
        found.detach();
        // An interrupted move left the session in both Hosts: the current one keeps it.
        let second = hosts
            .manager
            .start_hosted_session_in(
                hosts.endpoints[1].clone(),
                pane,
                "claude",
                workdir(),
                Some("thread".into()),
                None,
                None,
            )
            .await
            .unwrap();
        second.detach();
        let kept = hosts
            .manager
            .attach_hosted(pane, &["claude"])
            .await
            .unwrap();
        assert_eq!(kept.endpoint(), hosts.endpoints[1]);
        kept.detach();
        assert!(hosts.hosted(0).await.is_empty());
        let listed = hosts.manager.hosted_panes().await;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0, hosts.endpoints[1]);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn the_handover_refreshes_an_empty_slot_moves_the_panes_and_ends_the_older_host() {
        let hosts = Hosts::start(Some(GEN - 1)).await;
        let pane = hosts.pane(None).await;
        busy(&hosts.manager, pane, true).await;
        hosts
            .manager
            .inventory_reconciled
            .store(true, Ordering::Release);
        let (control, refreshed) = hosts.control();
        let mut handover = crate::host_upgrade::Handover::for_generation(
            hosts.manager.daemon_id,
            Arc::clone(&hosts.manager),
            control,
            GEN,
        );
        // The second slot already runs this generation, so it takes new sessions; the Pane
        // keeps the older Host running until it moves.
        handover.step().await;
        assert_eq!(hosts.manager.hosts.current_slot(), 1);
        let wait = hosts.manager.host_update_wait().unwrap();
        assert_eq!(wait.reason, DaemonHostWaitReason::OpenPanes);
        assert_eq!(wait.pane_count, Some(1));
        assert!(refreshed.lock().unwrap().is_empty());
        free(&hosts.manager, pane, &mut handover).await;
        assert_eq!(hosts.hosted(1).await, vec![pane]);
        // The emptied older Host is refreshed, which ends its process.
        assert_eq!(*refreshed.lock().unwrap(), vec!["refresh 0"]);
        assert_eq!(hosts.manager.host_update_wait(), None);
        hosts.stop().await;
    }

    /// Keeps a Pane on its Host with a running turn.
    async fn busy(manager: &AgentManager, pane: PaneId, busy: bool) {
        if let Some(runtime) = manager.runtimes.lock().await.get_mut(&pane) {
            runtime.state = if busy {
                AgentTurnState::Running
            } else {
                AgentTurnState::Completed
            };
        }
    }

    /// Ends the Pane's turn and runs one handover check.
    async fn free(
        manager: &AgentManager,
        pane: PaneId,
        handover: &mut crate::host_upgrade::Handover,
    ) {
        busy(manager, pane, false).await;
        handover.step().await;
    }

    pub(super) async fn watch(manager: &AgentManager, pane: PaneId, watched: bool) {
        if let Some(runtime) = manager.runtimes.lock().await.get_mut(&pane) {
            runtime.attachments.clear();
            if watched {
                runtime.attachments.insert(Uuid::now_v7());
            }
        }
    }

    #[tokio::test]
    async fn overlapping_generations_take_one_more_slot_and_the_kept_slots_come_back() {
        // A Pane at work keeps the oldest Host; the Host after it runs another Pane at work.
        let hosts = Hosts::start_slots(&[Some(GEN - 2), Some(GEN - 1)]).await;
        let stuck = hosts.pane_in(0, "stuck").await;
        let movable = hosts.pane_in(1, "movable").await;
        busy(&hosts.manager, stuck, true).await;
        busy(&hosts.manager, movable, true).await;
        hosts.manager.hosts.set_current(1);
        hosts
            .manager
            .inventory_reconciled
            .store(true, Ordering::Release);
        let (control, log) = hosts.control();
        let mut handover = crate::host_upgrade::Handover::for_generation(
            hosts.manager.daemon_id,
            Arc::clone(&hosts.manager),
            control,
            GEN,
        );
        // No slot is empty, so this generation starts in a third one and takes new sessions.
        handover.step().await;
        assert_eq!(*log.lock().unwrap(), vec!["refresh 2"]);
        assert_eq!(hosts.manager.hosts.current_slot(), 2);
        free(&hosts.manager, movable, &mut handover).await;
        // The middle Host's Pane moved and its kept slot runs this generation again.
        assert_eq!(hosts.hosted(2).await, vec![movable]);
        assert_eq!(*log.lock().unwrap(), vec!["refresh 2", "refresh 1"]);
        let wait = hosts.manager.host_update_wait().unwrap();
        assert_eq!(wait.reason, DaemonHostWaitReason::OpenPanes);
        assert_eq!(wait.pane_count, Some(1));
        // Once the oldest Host's Pane is done, it moves too.
        free(&hosts.manager, stuck, &mut handover).await;
        assert_eq!(hosts.hosted(0).await, Vec::<PaneId>::new());
        assert_eq!(
            *log.lock().unwrap(),
            vec!["refresh 2", "refresh 1", "refresh 0"]
        );
        assert_eq!(hosts.manager.host_update_wait(), None);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn an_extra_slot_ends_once_it_runs_nothing() {
        let hosts = Hosts::start_slots(&[Some(GEN), None, Some(GEN)]).await;
        let (control, log) = hosts.control();
        let mut handover = crate::host_upgrade::Handover::for_generation(
            hosts.manager.daemon_id,
            Arc::clone(&hosts.manager),
            control,
            GEN,
        );
        handover.step().await;
        // The kept slots stay; the extra one, empty and not taking new sessions, goes.
        assert_eq!(*log.lock().unwrap(), vec!["retire 2"]);
        hosts.stop().await;
    }

    /// A Host that is there but does not answer may be running agents: its slot is not taken for
    /// the new generation, which starts where nothing listens.
    #[tokio::test]
    async fn a_host_that_does_not_answer_keeps_its_slot() {
        let hosts = Hosts::start_slots(&[None, None]).await;
        std::fs::create_dir_all(&hosts.endpoints[0]).unwrap();
        let silent =
            tokio::net::UnixListener::bind(hosts.endpoints[0].join("agent-host.sock")).unwrap();
        hosts
            .manager
            .inventory_reconciled
            .store(true, Ordering::Release);
        let (control, log) = hosts.control();
        let mut handover = crate::host_upgrade::Handover::for_generation(
            hosts.manager.daemon_id,
            Arc::clone(&hosts.manager),
            control,
            GEN,
        );
        handover.step().await;
        assert_eq!(*log.lock().unwrap(), ["refresh 1"]);
        drop(silent);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn every_slot_holding_older_panes_reports_the_limit() {
        let older = Some(GEN - 1);
        let hosts = Hosts::start_slots(&[older; crate::config::AGENT_HOST_SLOTS]).await;
        for slot in 0..crate::config::AGENT_HOST_SLOTS {
            let pane = hosts.pane_in(slot, &format!("held-{slot}")).await;
            busy(&hosts.manager, pane, true).await;
        }
        hosts
            .manager
            .inventory_reconciled
            .store(true, Ordering::Release);
        let (control, log) = hosts.control();
        let mut handover = crate::host_upgrade::Handover::for_generation(
            hosts.manager.daemon_id,
            Arc::clone(&hosts.manager),
            control,
            GEN,
        );
        handover.step().await;
        assert!(log.lock().unwrap().is_empty());
        let wait = hosts.manager.host_update_wait().unwrap();
        assert_eq!(wait.reason, DaemonHostWaitReason::HostLimit);
        assert_eq!(
            wait.pane_count,
            Some(u32::try_from(crate::config::AGENT_HOST_SLOTS - 1).unwrap())
        );
        hosts.stop().await;
    }

    /// What the Hosts report of a Pane's agent process.
    fn process_running(hosts: &Hosts, running: bool) {
        hosts.activity.lock().unwrap()["processRunning"] = json!(running);
    }

    /// Whether the slot's Host was asked to close a session.
    fn closed(hosts: &Hosts, slot: usize) -> bool {
        hosts.calls[slot]
            .lock()
            .unwrap()
            .iter()
            .any(|(method, _)| method == "close")
    }

    async fn reconciled(hosts: &Hosts) {
        hosts.manager.hosts.set_current(1);
        hosts
            .manager
            .inventory_reconciled
            .store(true, Ordering::Release);
    }

    #[tokio::test]
    async fn a_pane_whose_agent_runs_a_process_stays_however_long_it_is_quiet_watched_or_not() {
        let hosts = Hosts::start(None).await;
        let pane = hosts.pane(None).await;
        reconciled(&hosts).await;
        process_running(&hosts, true);
        let (from, to) = (hosts.endpoints[0].clone(), hosts.endpoints[1].clone());
        for watched in [false, true] {
            watch(&hosts.manager, pane, watched).await;
            // Nothing runs or waits in it, but its process runs: no time spent quiet moves it.
            for _ in 0..3 {
                assert_eq!(hosts.manager.move_quiet_panes(&from, REPORTS).await, 1);
            }
            assert!(
                !hosts
                    .manager
                    .move_pane(pane, &from, REPORTS, &to)
                    .await
                    .unwrap()
            );
        }
        // Its session and process were left alone.
        assert_eq!(hosts.hosted(0).await, vec![pane]);
        assert!(!closed(&hosts, 0));
        assert!(hosts.opened(1).is_empty());
        // A Host that does not answer counts as running one.
        *hosts.activity.lock().unwrap() =
            json!({"running":false,"pendingPermissions":0,"runningSubagents":0});
        assert_eq!(hosts.manager.move_quiet_panes(&from, REPORTS).await, 1);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn a_pane_whose_process_ended_moves_at_once_watched_or_not_and_opens_without_one() {
        let hosts = Hosts::start(None).await;
        let watched = hosts.pane_in(0, "watched").await;
        let unwatched = hosts.pane_in(0, "unwatched").await;
        watch(&hosts.manager, watched, true).await;
        reconciled(&hosts).await;
        process_running(&hosts, false);
        let epoch = hosts.manager.runtimes.lock().await[&watched].epoch;
        // The first check moves both, however briefly they were quiet.
        assert_eq!(
            hosts
                .manager
                .move_quiet_panes(&hosts.endpoints[0], REPORTS)
                .await,
            0
        );
        let mut moved = hosts.hosted(1).await;
        moved.sort();
        let mut expected = vec![watched, unwatched];
        expected.sort();
        assert_eq!(moved, expected);
        assert!(hosts.hosted(0).await.is_empty());
        assert!(closed(&hosts, 0));
        // Each opens without starting its process, which its next use starts; the fixture's
        // runtime fails the test if a move prompts the agent.
        let opened = hosts.opened(1);
        assert_eq!(opened.len(), 2);
        assert!(opened.iter().all(|open| open["released"] == true));
        // The client that follows the watched Pane draws its session again from the new Host: the
        // stream starts a new epoch, and the client stays attached.
        let session = hosts.manager.hosted_sessions.lock().await[&watched].clone();
        assert_eq!(session.endpoint(), hosts.endpoints[1]);
        let (moved_epoch, attached) = {
            let runtimes = hosts.manager.runtimes.lock().await;
            (
                runtimes[&watched].epoch,
                !runtimes[&watched].attachments.is_empty(),
            )
        };
        assert_ne!(moved_epoch, epoch);
        assert!(attached);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn codex_and_acp_panes_follow_the_same_rule() {
        let hosts = Hosts::start(None).await;
        let codex = hosts.pane_with(0, "codex", "codex-thread").await;
        let acp = hosts.pane_with(0, "my-acp", "acp-session").await;
        // The ACP agent says it can open its session again.
        if let Some(runtime) = hosts.manager.runtimes.lock().await.get_mut(&acp) {
            runtime.provider_state = Some(Arc::new(
                json!({"agent":{"capabilities":{"supportsSessionPersistence":true}}}),
            ));
        }
        reconciled(&hosts).await;
        let (from, to) = (hosts.endpoints[0].clone(), hosts.endpoints[1].clone());
        process_running(&hosts, true);
        for pane in [codex, acp] {
            assert!(
                !hosts
                    .manager
                    .move_pane(pane, &from, REPORTS, &to)
                    .await
                    .unwrap()
            );
        }
        assert!(hosts.opened(1).is_empty());
        process_running(&hosts, false);
        for pane in [codex, acp] {
            assert!(
                hosts
                    .manager
                    .move_pane(pane, &from, REPORTS, &to)
                    .await
                    .unwrap()
            );
        }
        let opened = hosts.opened(1);
        let providers = opened
            .iter()
            .map(|open| open["config"]["provider"].clone())
            .collect::<Vec<_>>();
        assert_eq!(providers, vec![json!("codex"), json!("my-acp")]);
        assert!(opened.iter().all(|open| open["released"] == true));
        hosts.stop().await;
    }

    #[tokio::test]
    async fn subagent_side_and_unresumable_panes_stay_and_work_keeps_any_pane() {
        let hosts = Hosts::start(None).await;
        let pane = hosts.pane(None).await;
        reconciled(&hosts).await;
        process_running(&hosts, false);
        let stays = |pane| {
            let manager = Arc::clone(&hosts.manager);
            let (from, to) = (hosts.endpoints[0].clone(), hosts.endpoints[1].clone());
            async move { !manager.move_pane(pane, &from, REPORTS, &to).await.unwrap() }
        };
        let change = |update: fn(&mut AgentRuntime)| {
            let manager = Arc::clone(&hosts.manager);
            async move {
                if let Some(runtime) = manager.runtimes.lock().await.get_mut(&pane) {
                    update(runtime);
                }
            }
        };
        // A subagent reads through its parent and does not move by itself.
        let subagent = PaneId::new();
        hosts
            .manager
            .insert_projection(subagent, pane, "claude", "child")
            .await;
        assert!(stays(subagent).await);
        // An agent that cannot open its session again.
        change(|runtime| runtime.provider = "antigravity".into()).await;
        assert!(stays(pane).await);
        change(|runtime| runtime.provider = "claude".into()).await;
        // Work that runs or waits keeps a Pane whatever its Host says of the process.
        change(|runtime| runtime.state = AgentTurnState::Running).await;
        assert!(stays(pane).await);
        change(|runtime| runtime.state = AgentTurnState::Completed).await;
        change(|runtime| {
            runtime.pending.insert("request".into());
        })
        .await;
        assert!(stays(pane).await);
        change(|runtime| runtime.pending.clear()).await;
        change(|runtime| runtime.rewind_pending = true).await;
        assert!(stays(pane).await);
        change(|runtime| runtime.rewind_pending = false).await;
        hosts.activity.lock().unwrap()["runningSubagents"] = json!(1);
        assert!(stays(pane).await);
        hosts.activity.lock().unwrap()["runningSubagents"] = json!(0);
        // A call in progress keeps it where it is.
        let held = hosts.manager.hold_session(pane).await;
        assert!(stays(pane).await);
        drop(held);
        assert!(hosts.opened(1).is_empty());
        assert!(!closed(&hosts, 0));
        // Once nothing keeps it, it moves, and its subagent goes with it: it reads through its
        // parent, now in the new Host.
        assert!(!stays(pane).await);
        assert_eq!(hosts.hosted(1).await, vec![pane]);
        hosts
            .manager
            .call_hosted_session(subagent, "snapshot", json!([]))
            .await
            .unwrap();
        assert!(
            hosts.calls[1]
                .lock()
                .unwrap()
                .iter()
                .any(|(method, _)| method == "subagentHistory")
        );
        hosts.stop().await;
    }

    #[tokio::test]
    async fn a_pane_whose_directory_is_gone_stays_in_its_host() {
        let hosts = Hosts::start(None).await;
        let directory = std::env::temp_dir().join(format!("stoa-moved-cwd-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&directory).unwrap();
        let pane = hosts.pane_at(0, "claude", "thread", &directory).await;
        reconciled(&hosts).await;
        process_running(&hosts, false);
        let (from, to) = (hosts.endpoints[0].clone(), hosts.endpoints[1].clone());
        std::fs::remove_dir(&directory).unwrap();
        // The new Host would refuse it once the old one had let it go: it stays, open.
        assert!(
            !hosts
                .manager
                .move_pane(pane, &from, REPORTS, &to)
                .await
                .unwrap()
        );
        assert_eq!(hosts.hosted(0).await, vec![pane]);
        assert!(!closed(&hosts, 0));
        // Once its directory is back, it moves.
        std::fs::create_dir_all(&directory).unwrap();
        assert!(
            hosts
                .manager
                .move_pane(pane, &from, REPORTS, &to)
                .await
                .unwrap()
        );
        std::fs::remove_dir_all(&directory).ok();
        hosts.stop().await;
    }

    /// An older Agent Host below `COMPATIBLE_GENERATION` keeps its Panes disconnected without
    /// moving them automatically, reports `IncompatiblePanes` to Host settings, and refreshes once
    /// its last Pane is closed.
    #[tokio::test]
    async fn an_incompatible_older_host_reports_incompatible_panes_and_refreshes_once_closed() {
        let hosts = Hosts::start_slots(&[None, Some(GEN)]).await;
        let pane = PaneId::new();
        let hosted = Arc::new(std::sync::Mutex::new(vec![json!({
            "paneId": pane,
            "provider": "codex",
            "sessionId": "thread-old",
            "pids": []
        })]));
        let hosted_server = Arc::clone(&hosted);
        std::fs::create_dir_all(&hosts.endpoints[0]).unwrap();
        let listener =
            tokio::net::UnixListener::bind(hosts.endpoints[0].join("agent-host.sock")).unwrap();
        let old_host = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let hosted = Arc::clone(&hosted_server);
                tokio::spawn(async move {
                    let _: Value = crate::local_wire::read(&mut stream).await.unwrap();
                    crate::local_wire::write(
                        &mut stream,
                        &json!({
                            "type": "welcome",
                            "protocol": 1,
                            "version": "0.2.320",
                            "generation": COMPATIBLE_GENERATION - 1
                        }),
                    )
                    .await
                    .unwrap();
                    if let Ok(req) = crate::local_wire::read::<Value, _>(&mut stream).await {
                        let reply = match req["type"].as_str() {
                            Some("list") => {
                                json!({"type":"value","value": hosted.lock().unwrap().clone()})
                            }
                            Some("close") => {
                                hosted
                                    .lock()
                                    .unwrap()
                                    .retain(|entry| entry["paneId"] != req["paneId"]);
                                json!({"type":"ok"})
                            }
                            _ => json!({"type":"error","message":"unexpected"}),
                        };
                        let _ = crate::local_wire::write(&mut stream, &reply).await;
                    }
                });
            }
        });
        hosts.manager.hosts.set_current(1);
        hosts
            .manager
            .reconcile(
                vec![AgentPaneInventory {
                    pane_id: pane,
                    parent_pane_id: None,
                    provider: "codex".into(),
                    provider_session_id: "thread-old".into(),
                    cwd: None,
                    origin: None,
                }],
                &HashSet::new(),
            )
            .await;

        let (control, log) = hosts.control();
        let mut handover = crate::host_upgrade::Handover::for_generation(
            hosts.manager.daemon_id,
            Arc::clone(&hosts.manager),
            control,
            GEN,
        );
        handover.step().await;
        let wait = hosts.manager.host_update_wait().unwrap();
        assert_eq!(wait.reason, DaemonHostWaitReason::IncompatiblePanes);
        assert_eq!(wait.pane_count, Some(1));
        assert!(log.lock().unwrap().is_empty());
        assert_eq!(hosted.lock().unwrap().len(), 1);

        // Closing the Pane empties slot 0 so handover refreshes it cleanly.
        hosts.manager.close(pane).await;
        assert!(hosted.lock().unwrap().is_empty());
        handover.step().await;
        assert_eq!(*log.lock().unwrap(), vec!["refresh 0"]);
        assert_eq!(hosts.manager.host_update_wait(), None);
        old_host.abort();
        hosts.stop().await;
    }

    #[tokio::test]
    async fn jit_handover_moves_idle_releasable_pane_warm_before_user_action() {
        let hosts = Hosts::start(Some(REPORTS)).await;
        let pane = hosts.pane_in(0, "thread-jit").await;
        hosts.manager.hosts.set_current(1);
        hosts.manager.hosts.set_current_generation(GEN);
        *hosts.activity.lock().unwrap() = json!({
            "running": false,
            "pendingPermissions": 0,
            "runningSubagents": 0,
            "processRunning": true,
            "canRelease": true
        });

        hosts.manager.jit_handover_if_outdated(pane).await;
        assert!(hosts.hosted(0).await.is_empty());
        assert_eq!(hosts.hosted(1).await, vec![pane]);
        let opened = hosts.opened(1);
        assert_eq!(opened.len(), 1);
        // Warm handover opens with released = false so the process is immediately ready.
        assert_ne!(opened[0]["released"], true);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn peer_claude_pane_uses_warm_handover_after_quiet_period() {
        let hosts = Hosts::start(Some(REPORTS)).await;
        let pane = hosts.pane_in(0, "thread-peer").await;
        hosts
            .manager
            .inventory_reconciled
            .store(true, Ordering::Release);
        hosts.manager.hosts.set_current(1);
        hosts.manager.hosts.set_current_generation(GEN);

        // Before 5 minutes of quiet, peer Claude stays on slot 0.
        *hosts.activity.lock().unwrap() = json!({
            "running": false,
            "pendingPermissions": 0,
            "runningSubagents": 0,
            "processRunning": true,
            "canRelease": true,
            "sawPeer": true,
            "idleSeconds": 120
        });
        assert_eq!(
            hosts
                .manager
                .move_quiet_panes(&hosts.endpoints[0], REPORTS)
                .await,
            1
        );
        assert_eq!(hosts.hosted(0).await, vec![pane]);

        // After 5 minutes of quiet, peer Claude warm-hands over (released = false).
        *hosts.activity.lock().unwrap() = json!({
            "running": false,
            "pendingPermissions": 0,
            "runningSubagents": 0,
            "processRunning": true,
            "canRelease": true,
            "sawPeer": true,
            "idleSeconds": PEER_WARM_HANDOVER_IDLE_SECS
        });
        assert_eq!(
            hosts
                .manager
                .move_quiet_panes(&hosts.endpoints[0], REPORTS)
                .await,
            0
        );
        assert!(hosts.hosted(0).await.is_empty());
        assert_eq!(hosts.hosted(1).await, vec![pane]);
        assert_ne!(hosts.opened(1)[0]["released"], true);
        hosts.stop().await;
    }

    #[tokio::test]
    async fn force_move_pane_replaces_only_that_pane_even_while_running() {
        let hosts = Hosts::start(Some(REPORTS)).await;
        let target_pane = hosts.pane_in(0, "thread-a").await;
        let sibling_pane = hosts.pane_in(0, "thread-b").await;
        hosts.manager.hosts.set_current(1);
        hosts.manager.hosts.set_current_generation(GEN);
        *hosts.activity.lock().unwrap() = json!({
            "running": true,
            "pendingPermissions": 0,
            "runningSubagents": 0,
            "processRunning": true,
            "canRelease": false
        });
        if let Some(runtime) = hosts.manager.runtimes.lock().await.get_mut(&target_pane) {
            runtime.state = AgentTurnState::Running;
        }

        hosts.manager.force_move_pane(target_pane).await.unwrap();
        assert_eq!(hosts.hosted(0).await, vec![sibling_pane]);
        assert_eq!(hosts.hosted(1).await, vec![target_pane]);
        assert_ne!(hosts.opened(1)[0]["released"], true);
        hosts.stop().await;
    }
}
