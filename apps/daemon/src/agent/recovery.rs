//! Recovering Agent Panes: applying the Server's inventory, attaching to or resuming each Pane's
//! session, and the bookkeeping of what still recovers.
use super::{handover::SESSION_LOCKED, *};
use crate::{
    db::AgentRecoveryBlock, error::Message, files::directory_missing, hosted::SessionOpenError,
};

/// How long a Pane this Daemon published is safe from an inventory older than it.
const PUBLICATION_GRACE: Duration = Duration::from_secs(60);
impl AgentManager {
    pub async fn recovery_pending_count(&self) -> usize {
        self.runtimes
            .lock()
            .await
            .values()
            .filter(|runtime| runtime.recovering())
            .count()
    }

    /// Recovers the Panes an incompatible Agent Host held, once a Host let go of Panes: the Pane
    /// resumes in the current Host, or keeps waiting if the incompatible one still holds it.
    pub(crate) async fn recover_released_panes(self: &Arc<Self>) {
        for pane_id in self
            .recovery_panes(|runtime| runtime.host_update_required)
            .await
        {
            self.recover_pane(pane_id, true).await;
        }
    }

    async fn recovery_panes(&self, select: impl Fn(&AgentRuntime) -> bool) -> Vec<PaneId> {
        self.runtimes
            .lock()
            .await
            .iter()
            .filter(|(_, runtime)| runtime.projection_parent.is_none() && select(runtime))
            .map(|(pane_id, _)| *pane_id)
            .collect()
    }

    pub(crate) async fn record_recovery_state(&self, phase: &str) {
        let panes = self
            .runtimes
            .lock()
            .await
            .iter()
            .map(|(pane, runtime)| {
                json!({"paneId":pane,"provider":runtime.provider,"state":runtime.navigation_state(),
                "pending":runtime.recovery_pending,"updateRequired":runtime.host_update_required,
                "items":runtime.items.len()})
            })
            .collect::<Vec<_>>();
        let value = json!({"updatedAt":crate::runtime::unix_time(),"phase":phase,"panes":panes});
        if let Err(error) = crate::files::atomic_write(
            &self.provider_state_dir.join("agent-recovery.json"),
            &serde_json::to_vec_pretty(&value).expect("recovery diagnostics are serializable"),
            true,
        ) {
            tracing::warn!(%error, "Agent recovery diagnostics could not be written");
        }
    }

    /// Reconnects a client to the Host's existing session without starting a provider.
    pub(super) async fn recover_hosted_session(
        self: &Arc<Self>,
        pane_id: PaneId,
    ) -> DaemonResult<()> {
        let target = {
            let runtimes = self.runtimes.lock().await;
            runtimes
                .get(&pane_id)
                .map(|runtime| runtime.projection_parent.unwrap_or(pane_id))
        };
        if let Some(owner) = target {
            if !self
                .runtimes
                .lock()
                .await
                .get(&owner)
                .is_some_and(AgentRuntime::recovering)
            {
                return Ok(());
            }
            // Let the in-flight recovery publish its outcome instead of holding a relay worker.
            let Ok(_gate) = self.pane_gate(owner).try_write_owned() else {
                let recovering = self
                    .runtimes
                    .lock()
                    .await
                    .get(&owner)
                    .is_some_and(AgentRuntime::recovering);
                return if recovering {
                    Err(DaemonError::AgentRecovering)
                } else {
                    Ok(())
                };
            };
            let provider = self.runtimes.lock().await.get(&owner).and_then(|runtime| {
                runtime
                    .recovering()
                    .then(|| runtime.metadata.provider.clone())
            });
            if let Some(provider) = provider
                && let Ok(session) = self.attach_hosted(owner, &[provider.as_str()]).await
            {
                SESSION_LOCKED
                    .scope(owner, self.adopt_hosted_session(owner, session, "host"))
                    .await?;
            }
            return Ok(());
        }

        // An early attach may precede the first inventory. Synchronize with that inventory and
        // never adopt an unknown Pane once the Server's inventory has been applied.
        let _inventory = self.resume_lock.lock().await;
        if self.runtimes.lock().await.contains_key(&pane_id) {
            return Ok(());
        }
        if self.inventory_reconciled() {
            return Err(unknown_pane());
        }
        let _gate = self.pane_gate(pane_id).write_owned().await;
        let session = self
            .attach_hosted(pane_id, &[])
            .await
            .map_err(|(_, error)| match error {
                SessionOpenError::MissingDirectory(cwd) => DaemonError::HistoryUnavailable(
                    AgentRecoveryBlock::MissingDirectory(cwd).reason().into(),
                ),
                SessionOpenError::Held { error, .. } | SessionOpenError::Other(error) => error,
            })?;
        self.insert_runtime(
            pane_id,
            session.provider.clone(),
            session.session_id.clone(),
        )
        .await;
        SESSION_LOCKED
            .scope(pane_id, self.adopt_hosted_session(pane_id, session, "host"))
            .await
    }

    /// Follows the Pane's session the Host still holds, or resumes its conversation.
    async fn attach_or_resume_session(
        &self,
        provider: &str,
        pane_id: PaneId,
        session_id: &str,
        inventory_cwd: Option<&str>,
    ) -> Result<HostedAgentSession, RecoveryFailure> {
        match self.attach_hosted(pane_id, &[provider]).await {
            Ok(session) => return Ok(session),
            // Only the attach request itself can prove absence. An error reopening a held
            // session must not authorize replacing it.
            Err((_, SessionOpenError::Other(error)))
                if crate::agent_host::session_not_running(&error) => {}
            Err((endpoint, error)) => {
                return Err(classify_open_failure(error, provider, session_id, endpoint).await);
            }
        }
        let preferences = db::load_agent_runtime_preferences(&self.pool, pane_id).await?;
        let saved_cwd = preferences
            .as_ref()
            .and_then(|preferences| preferences.cwd.as_deref());
        let recorded_cwd = saved_cwd
            .or(valid_recovery_cwd(inventory_cwd))
            .map(Path::new);
        let session_id = preferences
            .as_ref()
            .and_then(|p| p.native_session_id.as_deref())
            .unwrap_or(session_id);
        let pending = session_id.starts_with(PENDING_PROVIDER_SESSION_PREFIX);
        let had_history = preferences
            .as_ref()
            .is_none_or(|p| p.completed_turns > 0 || p.last_outcome.is_some());
        // Without this Daemon's record, a pending identity names no conversation, e.g. a
        // restored Pane whose provider had not reported its session to the Server.
        if pending && saved_cwd.is_none() {
            return Err(RecoveryFailure::history(
                pending_session_reason(provider).into(),
            ));
        }
        if let Some(cwd) = recorded_cwd {
            require_recovery_directory(cwd).await?;
        }
        // Claude Code and Codex list their sessions with the directory each ran in, which the
        // resume uses. Every other agent resumes in the directory its Pane ran in, the one its
        // CLI would be started from. A pending identity is in no provider's list.
        let native_cwd = if !pending && matches!(provider, "claude" | "codex") {
            self.native_session_cwd(provider, session_id, None).await?
        } else {
            None
        };
        // Claude writes no transcript before the first prompt. Keep the original ID for
        // conversations with recorded turns even if Claude's recent list omitted them.
        let unused_claude = provider == "claude" && native_cwd.is_none() && !had_history;
        let Some(cwd) = native_cwd.or_else(|| recorded_cwd.map(Path::to_path_buf)) else {
            return Err(RecoveryFailure::history(
                missing_cwd_reason(provider).into(),
            ));
        };
        // Older inventories may only have a session ID. Validate the directory from the provider
        // list as well, and check again in case it disappeared while we were locating the session.
        require_recovery_directory(&cwd).await?;
        let resume = (!pending && !unused_claude).then(|| session_id.to_owned());
        let settings = preferences.as_ref().and_then(|p| p.settings.clone());
        let endpoint = self.current_host_endpoint();
        match self
            .start_hosted_session_in(
                endpoint.clone(),
                pane_id,
                provider,
                cwd.clone(),
                resume,
                settings,
                None,
            )
            .await
        {
            Ok(session) => Ok(session),
            Err(error) => {
                // A worktree can disappear between checking it and asking the Host to open.
                require_recovery_directory(&cwd).await?;
                Err(classify_open_failure(error.into(), provider, session_id, endpoint).await)
            }
        }
    }

    /// Agents this Daemon knows: running ones and Agent Host sessions, which outlive a Daemon
    /// restart. Saved runtime state is not counted: a Pane closed before its Agent ran again keeps
    /// it, and a list that leaves such a Pane out ends nothing. Drafts and Panes published in the
    /// last minute are left out too, since a list may rightly predate them.
    pub async fn known_panes(&self) -> HashSet<PaneId> {
        let mut known = self
            .runtimes
            .lock()
            .await
            .keys()
            .copied()
            .collect::<HashSet<_>>();
        known.extend(
            self.hosted_panes()
                .await
                .iter()
                .map(|(_, pane)| pane.pane_id),
        );
        let pending_drafts = self.pending_draft_panes.lock().await.clone();
        let published = self.recently_published();
        known.retain(|pane_id| !pending_drafts.contains(pane_id) && !published.contains(pane_id));
        known
    }

    /// Applies the Server's inventory without waiting for provider calls to resume a Pane.
    /// The connection can report Ready as soon as its inventories are applied.
    pub async fn apply_inventory(
        self: &Arc<Self>,
        inventory: Vec<AgentPaneInventory>,
        keep: &HashSet<PaneId>,
    ) {
        let _lifecycle_guard = self.resume_lock.lock().await;
        let mut wanted = inventory
            .iter()
            .map(|agent| agent.pane_id)
            .collect::<std::collections::HashSet<_>>();
        wanted.extend(keep.iter().copied());
        let pending_drafts = self.pending_draft_panes.lock().await.clone();
        let published = self.recently_published();
        let stale = self
            .runtimes
            .lock()
            .await
            .keys()
            .filter(|pane_id| {
                !wanted.contains(pane_id)
                    && !pending_drafts.contains(pane_id)
                    && !published.contains(pane_id)
            })
            .copied()
            .collect::<Vec<_>>();
        for pane_id in stale {
            self.close(pane_id).await;
        }
        let pending = inventory
            .iter()
            .filter(|agent| {
                agent.parent_pane_id.is_none()
                    && agent
                        .provider_session_id
                        .starts_with(PENDING_PROVIDER_SESSION_PREFIX)
            })
            .map(|agent| (agent.pane_id, agent.provider.clone()))
            .collect::<Vec<_>>();
        for agent in &inventory {
            if self.runtimes.lock().await.contains_key(&agent.pane_id) {
                continue;
            }
            let _gate = self.pane_gate(agent.pane_id).write_owned().await;
            if let Some(parent) = agent.parent_pane_id {
                self.insert_projection(
                    agent.pane_id,
                    parent,
                    &agent.provider,
                    &agent.provider_session_id,
                )
                .await;
            } else if !self.runtimes.lock().await.contains_key(&agent.pane_id) {
                self.begin_recovery(agent).await;
            }
        }
        for status in self.replay_statuses().await {
            self.emit(status);
        }
        // Panes published before their provider named its session; restoring them needs it.
        for (pane_id, provider) in pending {
            let native = self
                .runtimes
                .lock()
                .await
                .get(&pane_id)
                .filter(|runtime| {
                    !runtime
                        .thread_id
                        .starts_with(PENDING_PROVIDER_SESSION_PREFIX)
                })
                .map(|runtime| (runtime.thread_id.clone(), runtime.origin.clone()));
            if let Some((session_id, origin)) = native {
                self.report_native_session(pane_id, provider, session_id, origin);
            }
        }
        self.close_orphaned_host_sessions(wanted).await;
        self.inventory_reconciled.store(true, Ordering::Release);
        let _ = self.reconciled_tx.send(true);
    }

    #[cfg(test)]
    pub async fn reconcile(
        self: &Arc<Self>,
        inventory: Vec<AgentPaneInventory>,
        keep: &HashSet<PaneId>,
    ) {
        self.apply_inventory(inventory, keep).await;
        self.retry_recovery().await;
    }

    /// Sessions of Panes the Server no longer shows only hold provider processes. Only the
    /// Server's inventory can prove a Pane is gone.
    async fn close_orphaned_host_sessions(&self, mut wanted: HashSet<PaneId>) {
        wanted.extend(self.pending_draft_panes.lock().await.iter().copied());
        wanted.extend(self.recently_published());
        for (endpoint, pane) in self.hosted_panes().await {
            if !wanted.contains(&pane.pane_id) {
                tracing::info!(pane_id = %pane.pane_id, provider = pane.provider, "Closing an orphaned Agent Host session");
                crate::agent_host::close(&endpoint, self.daemon_id, pane.pane_id).await;
            }
        }
    }

    /// Notes a Pane this Daemon published, after its runtime is in place.
    pub(super) fn note_published(&self, pane_id: PaneId) {
        self.published
            .lock()
            .expect("published Panes lock")
            .insert(pane_id, Instant::now());
    }

    /// Panes published within the last minute, which an inventory sent before their
    /// publication does not name.
    fn recently_published(&self) -> HashSet<PaneId> {
        let mut published = self.published.lock().expect("published Panes lock");
        published.retain(|_, at| at.elapsed() < PUBLICATION_GRACE);
        published.keys().copied().collect()
    }

    pub(crate) async fn retry_recovery(self: &Arc<Self>) {
        // Keep one background resume in flight. Client attaches can recover other Panes in parallel.
        for pane_id in self.recovery_panes(recovery_tick_work).await {
            self.recover_pane(pane_id, false).await;
        }
    }

    pub(crate) async fn has_recovery_tick_work(&self) -> bool {
        self.runtimes
            .lock()
            .await
            .values()
            .any(|runtime| runtime.projection_parent.is_none() && recovery_tick_work(runtime))
    }

    async fn recover_pane(self: &Arc<Self>, pane_id: PaneId, host_update: bool) {
        let _gate = self.pane_gate(pane_id).write_owned().await;
        SESSION_LOCKED
            .scope(pane_id, self.recover_pane_held(pane_id, host_update))
            .await;
    }

    /// Re-checks after taking the Pane's gate. An attach may have recovered it in the meantime,
    /// or a close may have removed it. Only the Server's inventory may create its runtime.
    pub(super) async fn recover_pane_held(self: &Arc<Self>, pane_id: PaneId, host_update: bool) {
        let (agent, prior, block) = {
            let runtimes = self.runtimes.lock().await;
            let Some(runtime) = runtimes.get(&pane_id).filter(|runtime| {
                recovery_tick_work(runtime) || (host_update && runtime.host_update_required)
            }) else {
                return;
            };
            (
                AgentPaneInventory {
                    pane_id,
                    parent_pane_id: None,
                    provider: runtime.metadata.provider.clone(),
                    provider_session_id: runtime.thread_id.clone(),
                    cwd: runtime.cwd.clone(),
                    origin: runtime.origin.clone(),
                },
                runtime.recovery_status(),
                runtime.recovery_block.clone(),
            )
        };
        if let Some(block) = &block
            && !block.can_recheck().await
        {
            return;
        }
        self.begin_recovery(&agent).await;
        let session = self
            .attach_or_resume_session(
                &agent.provider,
                agent.pane_id,
                &agent.provider_session_id,
                agent.cwd.as_deref(),
            )
            .await;
        let adopted = match session {
            Ok(session) => {
                if block.is_some()
                    && let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id)
                {
                    runtime.recovery_block = None;
                    runtime.metadata.set_blocked_reason(None);
                }
                self.adopt_hosted_session(agent.pane_id, session, "host")
                    .await
                    .map_err(RecoveryFailure::from)
            }
            Err(failure) => Err(failure),
        };
        let came_back = adopted.is_ok();
        match adopted {
            Ok(()) => {}
            Err(RecoveryFailure::Settle(RecoverySettlement::HostReplacement)) => {
                tracing::debug!(pane_id = %agent.pane_id, "Agent Pane waits for the Agent Host replacement");
                let host_generation = self.pane_host_generation(agent.pane_id).await.unwrap_or(0);
                if let Some(runtime) = self.runtimes.lock().await.get_mut(&agent.pane_id) {
                    // `DaemonError::AgentHostUpdateRequired`'s sentence.
                    let (reason, said) =
                        stoa_protocol::agent_text!("daemon.agentHost.updateRequired");
                    let reason = (reason, Some(said));
                    let metadata_changed = !runtime.host_update_required
                        || runtime.metadata.blocked_reason.as_deref() != Some(reason.0.as_str());
                    runtime.recovery_block = None;
                    runtime.recovery_retries = RecoveryRetries::default();
                    runtime.recovery_pending = false;
                    runtime.host_update_required = true;
                    runtime.host_generation = Some(host_generation);
                    self.refresh_runtime_host_update(runtime);
                    runtime.state = AgentTurnState::Unavailable;
                    runtime.metadata.set_blocked_reason(Some(reason));
                    if metadata_changed {
                        self.emit_runtime_metadata(agent.pane_id, runtime);
                    }
                }
            }
            Err(RecoveryFailure::Settle(RecoverySettlement::Block(block))) => {
                if let Some(runtime) = self.runtimes.lock().await.get_mut(&agent.pane_id) {
                    let durable = block.durable();
                    let report = if let Some(saved) = durable
                        .filter(|saved| runtime.recorded_recovery_block.as_ref() != Some(*saved))
                    {
                        let mut preferences = runtime.durable_preferences();
                        preferences.recovery_block = Some(saved.clone());
                        match db::save_agent_runtime_preferences(
                            &self.pool,
                            agent.pane_id,
                            &preferences,
                        )
                        .await
                        {
                            Ok(()) => {
                                runtime.recorded_recovery_block = preferences.recovery_block;
                                crate::telemetry::event(saved.event_name())
                                    .attr("pane", agent.pane_id.to_string())
                                    .attr("provider", agent.provider.clone())
                                    .emit();
                                true
                            }
                            Err(error) => {
                                tracing::error!(pane_id = %agent.pane_id, %error, "Agent recovery block could not be persisted");
                                false
                            }
                        }
                    } else {
                        durable.is_none()
                    };
                    if report {
                        tracing::info!(target: "stoa_local::process", pane_id = %agent.pane_id, provider = agent.provider, reason = %block.reason(), "Agent Pane cannot be recovered");
                    }
                    self.leave_host_update_wait(runtime);
                    runtime.block_recovery(block);
                    self.emit_runtime_metadata(agent.pane_id, runtime);
                }
            }
            Err(RecoveryFailure::Retry { error, endpoint }) => {
                let endpoint = endpoint.unwrap_or_else(|| self.current_host_endpoint());
                let probe_host =
                    if let Some(runtime) = self.runtimes.lock().await.get_mut(&agent.pane_id) {
                        if block.is_some() || runtime.host_update_required {
                            self.leave_host_update_wait(runtime);
                            runtime.recovery_block = None;
                            runtime.recovery_pending = true;
                            runtime.state = AgentTurnState::Recovering;
                            runtime.history_complete = false;
                            self.emit_runtime_metadata(agent.pane_id, runtime);
                        }
                        runtime.recovery_retries.record(&endpoint, &error)
                    } else {
                        false
                    };
                if probe_host {
                    let responsive = tokio::time::timeout(
                        Duration::from_secs(5),
                        crate::agent_host::status(&endpoint, self.daemon_id),
                    )
                    .await
                    .is_ok_and(|status| status.is_ok());
                    if let Some(runtime) = self.runtimes.lock().await.get_mut(&agent.pane_id)
                        && runtime.recovery_retries.signal(responsive)
                    {
                        let (notice, said) = recovery_retry_notice();
                        runtime
                            .metadata
                            .set_blocked_reason(Some((notice, Some(said))));
                        self.emit_runtime_metadata(agent.pane_id, runtime);
                        crate::telemetry::event("daemon.recovery_retry_stalled")
                            .attr("pane", agent.pane_id.to_string())
                            .attr("provider", agent.provider.clone())
                            .emit();
                    }
                }
                tracing::debug!(target: "stoa_local::process", pane_id = %agent.pane_id, provider = agent.provider, %error, "Agent Host session recovery failed; retrying");
            }
        }
        // A Pane that came back was replayed as its snapshot ended the wait; one still
        // waiting is replayed when what it waits for changed.
        let after = self
            .runtimes
            .lock()
            .await
            .get(&agent.pane_id)
            .map(AgentRuntime::recovery_status);
        if !came_back && Some(&prior) != after.as_ref() {
            for status in self.replay_statuses_for(&[agent.pane_id]).await {
                self.emit(status);
            }
            if !self
                .runtimes
                .lock()
                .await
                .get(&agent.pane_id)
                .is_some_and(AgentRuntime::recovering)
            {
                self.notify_projection_recovery(agent.pane_id).await;
            }
        }
    }

    fn leave_host_update_wait(&self, runtime: &mut AgentRuntime) {
        runtime.host_update_required = false;
        runtime.host_generation = None;
        runtime.metadata.set_blocked_reason(None);
        self.refresh_runtime_host_update(runtime);
    }

    /// Projection clients that attached while their parent was recovering need a status of their
    /// own to attach again. Their provider history remains the parent's.
    pub(super) async fn notify_projection_recovery(&self, parent: PaneId) {
        let mut runtimes = self.runtimes.lock().await;
        for (pane_id, projection) in runtimes
            .iter_mut()
            .filter(|(_, runtime)| runtime.projection_parent == Some(parent))
        {
            self.emit(projection.status_snapshot(*pane_id));
        }
    }

    /// Marks the Pane as recovering, keeping the history it already shows. A Pane already waiting
    /// for an incompatible Agent Host replacement stays in that state until the Host changes.
    async fn begin_recovery(&self, agent: &AgentPaneInventory) {
        let inventory_cwd = valid_recovery_cwd(agent.cwd.as_deref()).map(str::to_owned);
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&agent.pane_id) {
            if runtime.cwd.is_none() {
                runtime.cwd = inventory_cwd;
            }
            if runtime.origin.is_none() && agent.origin.is_some() {
                runtime.origin = agent.origin.clone();
            }
            if !runtime.host_update_required && !runtime.history_unavailable() {
                runtime.state = AgentTurnState::Recovering;
                runtime.recovery_pending = true;
                runtime.history_complete = false;
            }
            return;
        }
        self.insert_runtime_with_recovery(
            agent.pane_id,
            agent.provider.clone(),
            agent.provider_session_id.clone(),
            true,
        )
        .await;
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&agent.pane_id) {
            if let Some(cwd) = inventory_cwd
                && runtime.cwd.is_none()
            {
                runtime.cwd = Some(cwd);
            }
            if runtime.origin.is_none() && agent.origin.is_some() {
                runtime.origin = agent.origin.clone();
            }
        }
    }
}

fn valid_recovery_cwd(cwd: Option<&str>) -> Option<&str> {
    cwd.filter(|path| !path.is_empty() && path.len() <= 4096 && !path.contains('\0'))
}

fn missing_cwd_reason(provider: &str) -> (String, AgentText) {
    if matches!(provider, "claude" | "codex") {
        stoa_protocol::agent_text!("daemonAgents.recovery.missingCwdListed")
    } else {
        stoa_protocol::agent_text!("daemonAgents.recovery.missingCwdStored")
    }
}

fn pending_session_reason(provider: &str) -> (String, AgentText) {
    if provider == "claude" {
        stoa_protocol::agent_text!("daemonAgents.recovery.noSessionIdClaude")
    } else {
        stoa_protocol::agent_text!("daemonAgents.recovery.noSessionId")
    }
}

fn recovery_tick_work(runtime: &AgentRuntime) -> bool {
    runtime.recovering()
        || runtime
            .recovery_block
            .as_ref()
            .is_some_and(RecoveryBlock::has_recheck)
}

#[derive(Debug)]
enum RecoveryFailure {
    Settle(RecoverySettlement),
    Retry {
        error: DaemonError,
        endpoint: Option<PathBuf>,
    },
}

#[derive(Debug)]
enum RecoverySettlement {
    HostReplacement,
    Block(RecoveryBlock),
}

impl From<DaemonError> for RecoveryFailure {
    fn from(error: DaemonError) -> Self {
        Self::classify(error.into(), "", "", None, None)
    }
}

impl RecoveryFailure {
    fn verified(block: AgentRecoveryBlock) -> Self {
        Self::Settle(RecoverySettlement::Block(RecoveryBlock::Verified(block)))
    }

    fn history(reason: Message) -> Self {
        Self::Settle(RecoverySettlement::Block(RecoveryBlock::UntilRestart(
            reason,
        )))
    }

    fn classify(
        problem: SessionOpenError,
        provider: &str,
        thread_id: &str,
        login_error: Option<String>,
        endpoint: Option<PathBuf>,
    ) -> Self {
        let (error, session_id) = match problem {
            SessionOpenError::MissingDirectory(cwd) => {
                return Self::verified(AgentRecoveryBlock::MissingDirectory(cwd));
            }
            SessionOpenError::Other(error) if crate::agent_host::update_required(&error) => {
                return Self::Settle(RecoverySettlement::HostReplacement);
            }
            SessionOpenError::Held { session_id, error } => (error, Some(session_id)),
            SessionOpenError::Other(error) => (error, None),
        };
        if let Some(block) =
            missing_history(&error, provider, session_id.as_deref().unwrap_or(thread_id))
        {
            return match login_error {
                Some(error) => Self::Retry {
                    error: DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.recovery.loginShell",
                        error = error
                    )),
                    endpoint,
                },
                None => Self::verified(block),
            };
        }
        match error {
            DaemonError::HistoryUnavailable(reason) => Self::history(reason),
            DaemonError::AttachmentInput(reason) => Self::history(Message::Words(reason)),
            DaemonError::Configuration(_)
            | DaemonError::Said(_)
            | DaemonError::AgentRecovering
            | DaemonError::AgentHost(_)
            | DaemonError::AgentHostUpdateRequired
            | DaemonError::ResponseTooLarge
            | DaemonError::UnsupportedRequest { .. }
            | DaemonError::Remote(_)
            | DaemonError::ServerResponse(_)
            | DaemonError::ReadinessPending
            | DaemonError::Installation(_)
            | DaemonError::Request(_)
            | DaemonError::WebSocket(_)
            | DaemonError::Io(_)
            | DaemonError::LocalIo { .. }
            | DaemonError::Json(_)
            | DaemonError::Url(_)
            | DaemonError::Database(_)
            | DaemonError::Migration(_) => Self::Retry { error, endpoint },
        }
    }
}

async fn classify_open_failure(
    problem: SessionOpenError,
    provider: &str,
    thread_id: &str,
    endpoint: PathBuf,
) -> RecoveryFailure {
    let needs_login_check = match &problem {
        SessionOpenError::MissingDirectory(_) => false,
        SessionOpenError::Held { session_id, error } => {
            missing_history(error, provider, session_id).is_some()
        }
        SessionOpenError::Other(error) => missing_history(error, provider, thread_id).is_some(),
    };
    let login_error = if needs_login_check {
        crate::login_path::current().await.error
    } else {
        None
    };
    RecoveryFailure::classify(problem, provider, thread_id, login_error, Some(endpoint))
}

/// The number of identical failed attempts before showing a problem on a responsive Host.
const RECOVERY_RETRY_LIMIT: u8 = 3;

/// What a Pane shows while recovery keeps failing on a responsive Host.
pub(super) fn recovery_retry_notice() -> (String, AgentText) {
    stoa_protocol::agent_text!("daemonAgents.recovery.retrying")
}

/// Whether a Pane's blocked reason is the [`recovery_retry_notice`].
pub(super) fn is_recovery_retry_notice(reason: &AgentText) -> bool {
    reason.kind == recovery_retry_notice().1.kind
}

#[derive(Debug, Default)]
pub(super) struct RecoveryRetries {
    signature: Option<(PathBuf, String)>,
    attempts: u8,
}

impl RecoveryRetries {
    fn record(&mut self, endpoint: &Path, error: &DaemonError) -> bool {
        // The same failure can differ on every attempt by a time or a process ID, as an agent's
        // stderr on exit does, so numbers do not count; different words still do.
        let mut words = error.to_string();
        words.retain(|c| !c.is_ascii_digit());
        let signature = (endpoint.to_path_buf(), words);
        if self.signature.as_ref() != Some(&signature) {
            self.signature = Some(signature);
            self.attempts = 0;
        }
        if self.attempts < RECOVERY_RETRY_LIMIT {
            self.attempts += 1;
        }
        self.attempts == RECOVERY_RETRY_LIMIT
    }

    fn signal(&mut self, responsive: bool) -> bool {
        if responsive && self.attempts == RECOVERY_RETRY_LIMIT {
            self.attempts += 1;
            return true;
        }
        false
    }
}

/// A recorded absence can be checked again. A provider refusal or missing session information
/// stays visible for this Daemon process, then recovery can consult the provider again.
#[derive(Clone, Debug)]
pub(super) enum RecoveryBlock {
    Verified(AgentRecoveryBlock),
    RecheckHistory(AgentRecoveryBlock),
    UntilRestart(Message),
}

impl RecoveryBlock {
    pub(super) fn from_preferences(block: AgentRecoveryBlock) -> Self {
        match block {
            AgentRecoveryBlock::MissingDirectory(_) => Self::Verified(block),
            AgentRecoveryBlock::ClaudeTranscriptAbsent | AgentRecoveryBlock::CodexRolloutAbsent => {
                Self::RecheckHistory(block)
            }
        }
    }

    pub(super) fn durable(&self) -> Option<&AgentRecoveryBlock> {
        match self {
            Self::Verified(block) | Self::RecheckHistory(block) => Some(block),
            Self::UntilRestart(_) => None,
        }
    }

    fn has_recheck(&self) -> bool {
        matches!(
            self,
            Self::Verified(AgentRecoveryBlock::MissingDirectory(_)) | Self::RecheckHistory(_)
        )
    }

    async fn can_recheck(&self) -> bool {
        match self {
            Self::Verified(AgentRecoveryBlock::MissingDirectory(path)) => {
                matches!(directory_missing(path).await, Ok(false))
            }
            Self::RecheckHistory(_) => true,
            _ => false,
        }
    }

    /// Why the Pane's conversation cannot open, with the sentence it is when it is one.
    pub(super) fn reason(&self) -> Message {
        match self {
            Self::Verified(block) | Self::RecheckHistory(block) => block.reason().into(),
            Self::UntilRestart(reason) => reason.clone(),
        }
    }
}

impl AgentRecoveryBlock {
    fn reason(&self) -> (String, AgentText) {
        match self {
            Self::MissingDirectory(directory) => stoa_protocol::agent_text!(
                "daemonAgents.recovery.missingDirectory",
                directory = directory.display()
            ),
            Self::ClaudeTranscriptAbsent => {
                crate::agent_runtime::claude_history::missing_transcript()
            }
            Self::CodexRolloutAbsent => {
                stoa_protocol::agent_text!("daemonAgents.recovery.codexHistoryMissing")
            }
        }
    }

    fn event_name(&self) -> &'static str {
        match self {
            Self::MissingDirectory(_) => "daemon.recovery_block.missing_directory",
            Self::ClaudeTranscriptAbsent => "daemon.recovery_block.missing_claude_transcript",
            Self::CodexRolloutAbsent => "daemon.recovery_block.missing_codex_rollout",
        }
    }
}

fn missing_history(
    error: &DaemonError,
    provider: &str,
    thread_id: &str,
) -> Option<AgentRecoveryBlock> {
    if provider == "claude"
        && matches!(error, DaemonError::HistoryUnavailable(Message::Said(said))
        if crate::agent_runtime::claude_history::is_missing_transcript(said))
    {
        Some(AgentRecoveryBlock::ClaudeTranscriptAbsent)
    } else if provider == "codex" && missing_rollout_error(error, thread_id) {
        Some(AgentRecoveryBlock::CodexRolloutAbsent)
    } else {
        None
    }
}

async fn require_recovery_directory(cwd: &Path) -> Result<(), RecoveryFailure> {
    if directory_missing(cwd).await? {
        return Err(RecoveryFailure::verified(
            AgentRecoveryBlock::MissingDirectory(cwd.to_path_buf()),
        ));
    }
    Ok(())
}

/// A Codex resume relays the app server's text for a thread it has no rollout of.
fn missing_rollout_error(error: &DaemonError, thread_id: &str) -> bool {
    let (DaemonError::Configuration(message)
    | DaemonError::Remote(message)
    | DaemonError::HistoryUnavailable(Message::Words(message))) = error
    else {
        return false;
    };
    if thread_id.is_empty() {
        return false;
    }
    *message == format!("no rollout found for thread id {thread_id}")
}

// `test-support` builds the fixture without the tests that use the rest of this module.
#[cfg(all(unix, any(test, feature = "test-support")))]
#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod tests {
    #[cfg(test)]
    use super::super::state::OperationDedupe;
    #[cfg(test)]
    use super::super::tests::test_manager;
    use super::*;
    use crate::agent_fixture::ProviderFixture;
    use std::sync::atomic::{AtomicBool, AtomicUsize};

    /// What the scripted Codex provider behind the fixture Agent Host does.
    #[derive(Default)]
    pub(crate) struct Script {
        pub(crate) failures: AtomicUsize,
        pub(crate) missing_rollout: AtomicBool,
        pub(crate) opens: AtomicUsize,
        refuse_resume: AtomicBool,
        /// The create settings each open carried.
        pub(crate) settings: std::sync::Mutex<Vec<Value>>,
    }

    /// The session's the Host state; its agent reports the mode the session opened with.
    fn provider_snapshot(thread: &str, mode: &Value) -> Value {
        json!({"sessionId":thread,"sequence":10,"lifecycle":"running","activeTurns":["turn"],"turnId":"turn",
            "timeline":{"epoch":"fixture-epoch","rows":[
                {"seq":1,"turnId":"turn","item":{"type":"user_message","messageId":"original-user","text":"original request"}},
                {"seq":2,"turnId":"turn","item":{"type":"assistant_message","messageId":"progress","text":"still working"}}
            ]},"subagents":[],"pendingPermissions":[{"id":"approval:99","kind":"tool","title":"echo fixture"}],
            "agent":{"currentModeId":mode,"activeTurn":{"turnId":"turn","startedAt":"2026-01-01T00:00:00.123Z"}}})
    }

    fn provider(script: Arc<Script>, cwd: PathBuf) -> ProviderFixture {
        let sessions = std::sync::Mutex::new(HashMap::<Value, (String, Value)>::new());
        ProviderFixture::fixture_results(move |method, args| match method {
            "setEnvironment" => Ok(Value::Null),
            "open" => {
                let input = &args[0];
                assert!(matches!(
                    input["config"]["provider"].as_str(),
                    Some("codex" | "claude" | "antigravity")
                ));
                assert_eq!(input["config"]["cwd"], cwd.to_string_lossy().as_ref());
                let thread = input["persistence"]["sessionId"]
                    .as_str()
                    .expect("recovery resumes the native thread")
                    .to_owned();
                script.opens.fetch_add(1, Ordering::SeqCst);
                // As an ACP agent that refuses to load the session says.
                if script.refuse_resume.load(Ordering::SeqCst) {
                    return Err(DaemonError::HistoryUnavailable(
                        "이 에이전트가 이전 대화를 다시 열지 못했습니다: auth_required. 문제를 해결한 뒤 Host가 다시 시작되면 다시 연결을 시도합니다.".into(),
                    ));
                }
                let mut settings = input["config"].clone();
                if let Some(config) = settings.as_object_mut() {
                    config.remove("provider");
                    config.remove("cwd");
                }
                script.settings.lock().unwrap().push(settings.clone());
                let mode = match &settings["modeId"] {
                    Value::Null => json!("auto"),
                    mode => mode.clone(),
                };
                if script.missing_rollout.load(Ordering::SeqCst) {
                    return Err(DaemonError::configuration(format!(
                        "no rollout found for thread id {thread}"
                    )));
                }
                if thread.starts_with("failing-thread")
                    || script
                        .failures
                        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                        .is_ok()
                {
                    return Err(DaemonError::configuration(
                        "history temporarily unavailable",
                    ));
                }
                sessions
                    .lock()
                    .unwrap()
                    .insert(input["paneId"].clone(), (thread.clone(), mode.clone()));
                Ok(provider_snapshot(&thread, &mode))
            }
            "snapshot" => {
                let (thread, mode) = sessions.lock().unwrap()[&args[0]].clone();
                Ok(provider_snapshot(&thread, &mode))
            }
            "close" => Ok(json!({})),
            // A connected Daemon lists the Host's agents for the Server; listing changes nothing.
            "agents" => Ok(json!([])),
            // Recovery must never start a model turn or answer an approval.
            other => panic!("unexpected recovery side effect: {other}"),
        })
    }

    pub(crate) struct Fixture {
        pub(crate) root: PathBuf,
        pub(crate) manager: Arc<AgentManager>,
        pub(crate) script: Arc<Script>,
        pub(crate) runtime: ProviderFixture,
        host: tokio::task::JoinHandle<()>,
    }

    impl Fixture {
        pub(crate) async fn new() -> Self {
            Self::new_with_api(
                ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
                String::new(),
            )
            .await
        }

        pub(crate) async fn new_with_api(api: ServerApi, credential: String) -> Self {
            let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
            let cwd = root.join("project");
            std::fs::create_dir_all(&cwd).unwrap();
            let script = Arc::new(Script::default());
            let runtime = provider(Arc::clone(&script), cwd);
            let host = crate::agent_host::serve_fixture(&root, runtime.clone());
            let pool = db::connect(&root.join("stoa.db")).await.unwrap();
            let manager = Self::manager_at(&root, DaemonId::new(), pool, api, credential).await;
            Self {
                root,
                manager,
                script,
                runtime,
                host,
            }
        }

        #[cfg(test)]
        async fn manager(root: &Path, daemon_id: DaemonId, pool: SqlitePool) -> Arc<AgentManager> {
            Self::manager_at(
                root,
                daemon_id,
                pool,
                ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
                String::new(),
            )
            .await
        }

        async fn manager_at(
            root: &Path,
            daemon_id: DaemonId,
            pool: SqlitePool,
            api: ServerApi,
            credential: String,
        ) -> Arc<AgentManager> {
            let manager = AgentManager::new(
                api,
                daemon_id,
                credential,
                pool,
                root.join("uploads"),
                root.to_path_buf(),
            );
            // Codex's own session list, read for each thread's directory.
            let cwd = root.join("project");
            super::super::utility::install_utility_fixture(
                &manager,
                ProviderFixture::fixture_handler(move |method, _| {
                    assert_eq!(method, "listSessions");
                    json!([
                        {"threadId":"thread","cwd":cwd,"title":null,"preview":"","updatedAt":0},
                        {"threadId":"side-thread","cwd":cwd,"title":null,"preview":"","updatedAt":0},
                        {"threadId":"failing-thread-new","cwd":cwd,"title":null,"preview":"","updatedAt":0},
                        {"threadId":"failing-thread-a","cwd":cwd,"title":null,"preview":"","updatedAt":0},
                        {"threadId":"failing-thread-b","cwd":cwd,"title":null,"preview":"","updatedAt":0}
                    ])
                }),
            )
            .await;
            manager
        }

        #[cfg(test)]
        pub(crate) async fn reconcile(&self, pane_id: PaneId) {
            tokio::time::timeout(
                Duration::from_secs(5),
                self.manager.reconcile(
                    vec![AgentPaneInventory {
                        pane_id,
                        parent_pane_id: None,
                        provider: "codex".into(),
                        provider_session_id: "thread".into(),
                        cwd: None,
                        origin: None,
                    }],
                    &HashSet::new(),
                ),
            )
            .await
            .unwrap();
        }

        /// A new Daemon process on the same Agent Host and database.
        pub(crate) async fn restart_manager(&mut self) {
            for session in self.manager.hosted_sessions.lock().await.values() {
                session.detach();
            }
            self.manager = Self::manager_at(
                &self.root,
                self.manager.daemon_id,
                self.manager.pool.clone(),
                self.manager.api.clone(),
                self.manager.credential.clone(),
            )
            .await;
        }

        pub(crate) async fn stop(self) {
            for session in self.manager.hosted_sessions.lock().await.values() {
                session.detach();
            }
            self.host.abort();
            self.manager.pool.close().await;
            std::fs::remove_dir_all(self.root).unwrap();
        }
    }

    #[tokio::test]
    async fn resumed_codex_recovers_history_running_state_and_pending_approval() {
        let fixture = Fixture::new().await;
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        {
            let runtimes = fixture.manager.runtimes.lock().await;
            let runtime = &runtimes[&pane];
            assert_eq!(snapshot_view(runtime).state, AgentTurnState::Running);
            assert!(runtime.items.contains_key("original-user"));
            assert_eq!(
                runtime.provider_state.as_ref().unwrap()["timeline"]["rows"][1]["item"]["messageId"],
                "progress"
            );
            assert!(runtime.pending.contains("approval:99"));
            assert_eq!(
                runtime.cwd.as_deref(),
                fixture.root.join("project").to_str()
            );
        }
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 1);
        assert!(matches!(
            fixture
                .manager
                .runtimes
                .lock()
                .await
                .get_mut(&pane)
                .unwrap()
                .status_snapshot(pane),
            AgentDaemonMessage::StatusSnapshot {
                running_since: Some(1_767_225_600_123),
                ..
            }
        ));
        // A Server-only restart uses the same live runtimes; no destructive rehydration.
        fixture.reconcile(pane).await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 1);
        fixture.stop().await;
    }

    #[tokio::test]
    async fn a_restarted_host_resumes_the_session_with_its_last_settings() {
        let fixture = Fixture::new().await;
        let pane = PaneId::new();
        let settings = json!({"modeId":"full-access","model":"gpt-6-astra",
            "thinkingOptionId":"max","featureValues":{"goals":true}});
        db::save_agent_runtime_preferences(
            &fixture.manager.pool,
            pane,
            &db::AgentRuntimePreferences {
                settings: Some(settings.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        // A resume that fails keeps the settings for the next attempt.
        fixture.script.failures.store(1, Ordering::SeqCst);
        fixture.reconcile(pane).await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 1);
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        assert_eq!(
            *fixture.script.settings.lock().unwrap(),
            [settings.clone(), settings]
        );
        fixture.stop().await;
    }

    #[tokio::test]
    async fn the_agent_host_keeps_codex_running_across_a_daemon_restart() {
        let mut fixture = Fixture::new().await;
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        fixture.restart_manager().await;
        // The turn finishes while no Daemon follows it; the Host keeps it for the next attach.
        fixture
            .runtime
            .fixture_emit(
                json!({"paneId":pane,"sessionId":"thread","sequence":11,"epoch":"fixture-epoch",
                "lifecycle":"idle","activeTurns":[],"completionText":"finished during restart",
                "event":{"type":"turn_completed","turnId":"turn"}}),
            )
            .await;
        let mut events = fixture.manager.subscribe();
        fixture.reconcile(pane).await;
        assert_eq!(
            fixture.script.opens.load(Ordering::SeqCst),
            1,
            "a running Host session is attached, not resumed"
        );
        let mut answer_seen = false;
        let mut completed_seen = false;
        tokio::time::timeout(Duration::from_secs(5), async {
            while !completed_seen {
                match events.recv().await.unwrap() {
                    AgentDaemonMessage::ItemUpsert { item, .. }
                        if item.id == "stoa-answer:turn" =>
                    {
                        answer_seen = true
                    }
                    AgentDaemonMessage::TurnState {
                        state: AgentTurnState::Completed,
                        ..
                    } => {
                        assert!(answer_seen, "completion must follow the final answer");
                        completed_seen = true;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            fixture.manager.runtimes.lock().await[&pane].items["stoa-answer:turn"]
                .text
                .as_deref(),
            Some("finished during restart")
        );
        fixture.stop().await;
    }

    #[tokio::test]
    async fn a_running_session_reattaches_after_restart_with_a_deleted_worktree() {
        let mut fixture = Fixture::new().await;
        let pane = PaneId::new();
        let cwd = fixture.root.join("project");
        fixture.reconcile(pane).await;
        fs::remove_dir(&cwd).await.unwrap();
        let inventory = AgentPaneInventory {
            pane_id: pane,
            parent_pane_id: None,
            provider: "codex".into(),
            provider_session_id: "thread".into(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            origin: None,
        };

        for path in ["before inventory", "client attach", "background"] {
            fixture.restart_manager().await;
            let manager = &fixture.manager;
            *manager.utility_runtime.lock().await =
                Some(ProviderFixture::fixture_handler(|method, _| {
                    panic!("reattaching a live session must not call {method}");
                }));
            if path == "before inventory" {
                manager.recover_hosted_session(pane).await.unwrap();
            }
            manager
                .apply_inventory(vec![inventory.clone()], &HashSet::new())
                .await;
            if path == "client attach" {
                manager.recover_hosted_session(pane).await.unwrap();
            } else if path == "background" {
                manager.retry_recovery().await;
            }
            assert_eq!(manager.recovery_pending_count().await, 0, "{path}");
            assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 1, "{path}");
            {
                let runtimes = manager.runtimes.lock().await;
                let runtime = &runtimes[&pane];
                assert_eq!(
                    runtime.navigation_state(),
                    AgentTurnState::Running,
                    "{path}"
                );
                assert_eq!(runtime.cwd.as_deref(), cwd.to_str(), "{path}");
                assert!(!runtime.history_unavailable(), "{path}");
            }
            assert!(
                manager.hosted_sessions.lock().await.contains_key(&pane),
                "{path}"
            );
        }
        fixture.stop().await;
    }

    #[tokio::test]
    async fn missing_rollout_keeps_the_pane_visible_without_blocking_daemon_readiness() {
        let mut fixture = Fixture::new().await;
        fixture.script.missing_rollout.store(true, Ordering::SeqCst);
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        {
            let runtimes = fixture.manager.runtimes.lock().await;
            let runtime = &runtimes[&pane];
            assert!(runtime.history_unavailable());
            assert_eq!(runtime.navigation_state(), AgentTurnState::Unavailable);
            assert_eq!(snapshot_view(runtime).state, AgentTurnState::Unavailable);
            assert!(runtime.metadata.blocked_reason.is_some());
        }
        let result = fixture
            .manager
            .run_command(pane, Uuid::now_v7(), Uuid::now_v7(), 1, || async {
                panic!("unrecoverable history must not accept new commands")
            })
            .await;
        assert_eq!(result.code, "agent_history_unavailable");
        // Use a fixed timestamp to detect a second write even if attempts share the same clock tick.
        let pane_key = pane.to_string();
        sqlx::query("UPDATE agent_runtime_preferences SET updated_at = 'first' WHERE pane_id = ?")
            .bind(&pane_key)
            .execute(&fixture.manager.pool)
            .await
            .unwrap();
        fixture.restart_manager().await;
        fixture
            .manager
            .apply_inventory(
                vec![AgentPaneInventory {
                    pane_id: pane,
                    parent_pane_id: None,
                    provider: "codex".into(),
                    provider_session_id: "thread".into(),
                    cwd: None,
                    origin: None,
                }],
                &HashSet::new(),
            )
            .await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        fixture
            .script
            .missing_rollout
            .store(false, Ordering::SeqCst);
        fixture.script.failures.store(1, Ordering::SeqCst);
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 2);
        assert_eq!(fixture.manager.recovery_pending_count().await, 1);
        let preferences = db::load_agent_runtime_preferences(&fixture.manager.pool, pane)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            preferences.recovery_block,
            Some(AgentRecoveryBlock::CodexRolloutAbsent)
        );

        fixture.script.missing_rollout.store(true, Ordering::SeqCst);
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 3);
        assert!(fixture.manager.runtimes.lock().await[&pane].history_unavailable());
        assert!(!fixture.manager.has_recovery_tick_work().await);
        let updated_at: String = sqlx::query_scalar(
            "SELECT updated_at FROM agent_runtime_preferences WHERE pane_id = ?",
        )
        .bind(&pane_key)
        .fetch_one(&fixture.manager.pool)
        .await
        .unwrap();
        assert_eq!(
            updated_at, "first",
            "the same absence must not be recorded twice"
        );

        fixture.restart_manager().await;
        fixture
            .script
            .missing_rollout
            .store(false, Ordering::SeqCst);
        fixture.reconcile(pane).await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 4);
        assert!(!fixture.manager.runtimes.lock().await[&pane].history_unavailable());
        assert!(
            db::load_agent_runtime_preferences(&fixture.manager.pool, pane)
                .await
                .unwrap()
                .unwrap()
                .recovery_block
                .is_none()
        );
        fixture.stop().await;
    }

    #[tokio::test]
    async fn a_provider_refusal_can_recover_on_next_start() {
        let mut fixture = Fixture::new().await;
        fixture.script.refuse_resume.store(true, Ordering::SeqCst);
        let pane = PaneId::new();
        let inventory = [AgentPaneInventory {
            pane_id: pane,
            parent_pane_id: None,
            provider: "antigravity".into(),
            provider_session_id: "thread".into(),
            cwd: Some(fixture.root.join("project").to_string_lossy().into_owned()),
            origin: None,
        }];
        fixture
            .manager
            .reconcile(inventory.to_vec(), &HashSet::new())
            .await;
        {
            let runtimes = fixture.manager.runtimes.lock().await;
            let runtime = &runtimes[&pane];
            assert_eq!(runtime.navigation_state(), AgentTurnState::Unavailable);
            assert!(
                runtime
                    .metadata
                    .blocked_reason
                    .as_deref()
                    .unwrap()
                    .contains("auth_required")
            );
            assert!(runtime.durable_preferences().recovery_block.is_none());
        }
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 1);

        fixture.restart_manager().await;
        fixture.script.refuse_resume.store(false, Ordering::SeqCst);
        fixture
            .manager
            .reconcile(inventory.to_vec(), &HashSet::new())
            .await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 2);
        assert!(!fixture.manager.runtimes.lock().await[&pane].history_unavailable());
        fixture.stop().await;
    }

    #[tokio::test]
    async fn a_pending_identity_without_a_record_can_settle_when_the_host_confirms_absence() {
        let fixture = Fixture::new().await;
        let pane = PaneId::new();
        let error = fixture
            .manager
            .attach_or_resume_session(
                "claude",
                pane,
                &format!("{PENDING_PROVIDER_SESSION_PREFIX}{pane}"),
                None,
            )
            .await
            .err()
            .unwrap();
        assert!(matches!(
            error,
            RecoveryFailure::Settle(RecoverySettlement::Block(RecoveryBlock::UntilRestart(reason)))
                if reason.to_string().contains("claude --resume")
        ));
        fixture.stop().await;
    }

    #[tokio::test]
    async fn recovery_retry_preserves_panes_created_after_registration() {
        let fixture = Fixture::new().await;
        let original = PaneId::new();
        fixture.reconcile(original).await;
        let added = PaneId::new();
        fixture
            .manager
            .insert_runtime_with_recovery(added, "codex".into(), "failing-thread-new".into(), true)
            .await;
        fixture.manager.retry_recovery().await;
        let runtimes = fixture.manager.runtimes.lock().await;
        assert!(runtimes.contains_key(&original));
        assert!(runtimes[&added].recovery_pending);
        drop(runtimes);
        fixture.stop().await;
    }

    /// The Server may send an inventory just before a Pane's publication commits; applied
    /// after it, that inventory must not close the new Pane.
    #[tokio::test]
    async fn an_inventory_older_than_a_publication_keeps_the_new_pane() {
        let fixture = Fixture::new().await;
        let original = PaneId::new();
        fixture.reconcile(original).await;
        let published = PaneId::new();
        fixture
            .manager
            .insert_runtime(published, "codex".into(), "thread-published".into())
            .await;
        fixture.manager.note_published(published);
        let unpublished = PaneId::new();
        fixture
            .manager
            .insert_runtime(unpublished, "codex".into(), "thread-unpublished".into())
            .await;
        fixture.reconcile(original).await;
        let runtimes = fixture.manager.runtimes.lock().await;
        assert!(runtimes.contains_key(&published));
        assert!(!runtimes.contains_key(&unpublished));
        drop(runtimes);
        fixture.stop().await;
    }

    #[test]
    fn only_the_exact_codex_missing_rollout_error_is_terminal() {
        let missing = DaemonError::configuration("no rollout found for thread id thread-a");
        assert!(missing_rollout_error(&missing, "thread-a"));
        assert!(!missing_rollout_error(&missing, "thread"));
        assert!(!missing_rollout_error(&missing, "thread-b"));
        assert!(!missing_rollout_error(
            &DaemonError::configuration("Codex response channel closed"),
            "thread-a"
        ));
    }

    #[tokio::test]
    async fn a_claude_session_with_a_deleted_worktree_stays_unavailable_across_restart() {
        let mut fixture = Fixture::new().await;
        let cwd = fixture.root.join("project");
        fs::remove_dir(&cwd).await.unwrap();
        let pane = PaneId::new();
        let session_id = Uuid::now_v7().to_string();
        let inventory = [AgentPaneInventory {
            pane_id: pane,
            parent_pane_id: None,
            provider: "claude".into(),
            provider_session_id: session_id.clone(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            origin: None,
        }];
        db::save_agent_runtime_preferences(
            &fixture.manager.pool,
            pane,
            &db::AgentRuntimePreferences {
                cwd: inventory[0].cwd.clone(),
                native_session_id: Some(session_id.clone()),
                last_outcome: Some(AgentTurnState::Completed),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let listings = Arc::new(AtomicUsize::new(0));
        let install_claude_listing = async |manager: &AgentManager| {
            let home = crate::agent_runtime::native::provider_home(&manager.provider_state_dir);
            fs::write(
                home.join("config.json"),
                br#"{"agents":{"providers":{"claude":{"command":["stoa-utility-fixture"]}}}}"#,
            )
            .await
            .unwrap();
            let records = json!([{"threadId":session_id,"cwd":cwd}]);
            let listings = listings.clone();
            *manager.utility_runtime.lock().await =
                Some(ProviderFixture::fixture_handler(move |method, _| {
                    assert_eq!(method, "listSessions");
                    listings.fetch_add(1, Ordering::SeqCst);
                    records.clone()
                }));
        };

        for expected_pending in [1, 0] {
            install_claude_listing(&fixture.manager).await;
            fixture
                .manager
                .apply_inventory(inventory.to_vec(), &HashSet::new())
                .await;
            assert_eq!(
                fixture.manager.recovery_pending_count().await,
                expected_pending
            );
            fixture.manager.retry_recovery().await;
            assert_eq!(fixture.manager.recovery_pending_count().await, 0);
            assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 0);
            assert_eq!(listings.load(Ordering::SeqCst), 0);
            assert_eq!(
                fixture.manager.runtimes.lock().await[&pane].navigation_state(),
                AgentTurnState::Unavailable
            );
            let error = fixture
                .manager
                .call_hosted_session(pane, "snapshot", json!([]))
                .await
                .unwrap_err();
            assert!(
                matches!(&error, DaemonError::HistoryUnavailable(reason) if reason.to_string().contains(cwd.to_str().unwrap())),
                "{error}"
            );
            if expected_pending == 1 {
                fixture.restart_manager().await;
            }
        }

        // Keep the same Daemon alive and let its next tick notice the restored worktree.
        assert!(fixture.manager.has_recovery_tick_work().await);
        fs::create_dir(&cwd).await.unwrap();
        fixture.manager.retry_recovery().await;
        assert_eq!(listings.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        assert!(!fixture.manager.runtimes.lock().await[&pane].history_unavailable());
        assert!(
            db::load_agent_runtime_preferences(&fixture.manager.pool, pane)
                .await
                .unwrap()
                .unwrap()
                .recovery_block
                .is_none()
        );
        fixture.stop().await;
    }

    /// A Host that runs no session and drops its reply to every open, or ends at the first one.
    /// Every request is recorded so the test can distinguish checking from reopening.
    fn host_dropping_open_replies(
        root: &Path,
        requests: Arc<std::sync::Mutex<Vec<String>>>,
        crash_on_open: bool,
    ) -> tokio::task::JoinHandle<()> {
        let listener = tokio::net::UnixListener::bind(root.join("agent-host.sock")).unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                use crate::local_wire::{read, write};
                let Ok(hello) = read::<Value, _>(&mut stream).await else {
                    continue;
                };
                assert_eq!(hello, json!({"type":"hello","protocol":1}));
                write(
                    &mut stream,
                    &json!({"type":"welcome","protocol":1,"version":"0.2.320",
                        "generation":crate::agent_host::GENERATION}),
                )
                .await
                .unwrap();
                let Ok(request) = read::<Value, _>(&mut stream).await else {
                    continue;
                };
                let kind = request["type"].as_str().unwrap();
                requests.lock().unwrap().push(kind.to_owned());
                match kind {
                    "list" => write(&mut stream, &json!({"type":"value","value":[]}))
                        .await
                        .unwrap(),
                    "attachThinSession" => write(
                        &mut stream,
                        &json!({"type":"error","message":"no session","code":"sessionNotRunning"}),
                    )
                    .await
                    .unwrap(),
                    "openThinSession" if crash_on_open => return,
                    "openThinSession" => {}
                    other => panic!("unexpected recovery request: {other}"),
                }
            }
        })
    }

    #[tokio::test]
    async fn missing_cwd_settles_after_confirmed_absence() {
        let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
        fs::create_dir_all(&root).await.unwrap();
        let cwd = root.join("deleted-worktree");
        let pool = db::connect(&root.join("stoa.db")).await.unwrap();
        let manager = Fixture::manager(&root, DaemonId::new(), pool).await;
        fs::write(
            crate::agent_runtime::native::provider_home(&root).join("config.json"),
            br#"{"agents":{"providers":{"claude":{"command":["stoa-utility-fixture"]}}}}"#,
        )
        .await
        .unwrap();
        let pane = PaneId::new();
        let inventory = AgentPaneInventory {
            pane_id: pane,
            parent_pane_id: None,
            provider: "claude".into(),
            provider_session_id: Uuid::now_v7().to_string(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            origin: None,
        };
        let native_only = AgentPaneInventory {
            pane_id: PaneId::new(),
            provider_session_id: Uuid::now_v7().to_string(),
            cwd: None,
            ..inventory.clone()
        };
        let records = json!([{"threadId":native_only.provider_session_id,"cwd":cwd}]);
        *manager.utility_runtime.lock().await =
            Some(ProviderFixture::fixture_handler(move |method, _| {
                assert_eq!(method, "listSessions");
                records.clone()
            }));
        let host = crate::agent_host::serve_thin(&root);
        manager
            .apply_inventory(vec![inventory, native_only.clone()], &HashSet::new())
            .await;
        for _ in 0..3 {
            manager.retry_recovery().await;
        }
        assert_eq!(manager.recovery_pending_count().await, 0);
        for pane in [pane, native_only.pane_id] {
            assert_eq!(
                manager.runtimes.lock().await[&pane].navigation_state(),
                AgentTurnState::Unavailable
            );
            assert_eq!(
                db::load_agent_runtime_preferences(&manager.pool, pane)
                    .await
                    .unwrap()
                    .unwrap()
                    .recovery_block,
                Some(AgentRecoveryBlock::MissingDirectory(cwd.clone())),
            );
        }
        host.abort();
        manager.pool.close().await;
        fs::remove_dir_all(root).await.unwrap();
    }

    const CHILDLESS_CODEX: &str = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"initialize"'*) result='{"userAgent":"codex-cli/0.170.0"}' ;;
    *'"method":"thread/read"'*)
      if [ "${STOA_TEST_CODEX_NO_ROLLOUT:-}" = 1 ]; then
        printf '{"id":%s,"error":{"message":"no rollout found for thread id saved-codex"}}\n' "$id"
        continue
      fi
      result='{"thread":{"id":"saved-codex","turns":[]}}'
      ;;
    *'"method":"turn/start"'*) exit 1 ;;
    *) result='{}' ;;
  esac
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
"#;

    #[tokio::test]
    async fn a_childless_host_session_reattaches_when_its_working_directory_returns() {
        use crate::agent_host::{SessionEnvironment, process_client::ThinSessionClient};

        let acp = include_str!("../test-fixtures/native-acp-process.sh");
        for (provider, native_id, script) in [
            ("claude", "11111111-1111-1111-1111-111111111111", "exit 1"),
            ("codex", "saved-codex", CHILDLESS_CODEX),
            ("mock-acp", "saved-acp", acp),
        ] {
            let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
            let cwd = root.join("worktree");
            fs::create_dir_all(&cwd).await.unwrap();
            let pool = db::connect(&root.join("stoa.db")).await.unwrap();
            let daemon = DaemonId::new();
            let manager = Fixture::manager(&root, daemon, pool).await;
            let mut config = json!({"command":["/bin/sh","-c",script]});
            if provider == "mock-acp" {
                config["extends"] = json!("acp");
            }
            fs::write(
                crate::agent_runtime::native::provider_home(&root).join("config.json"),
                serde_json::to_vec(&json!({"agents":{"providers":{(provider):config}}})).unwrap(),
            )
            .await
            .unwrap();
            let host = crate::agent_host::serve_thin(&root);
            let pane = PaneId::new();
            let env = SessionEnvironment(BTreeMap::from([
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]));
            ThinSessionClient::open(
                root.clone(),
                daemon,
                pane,
                provider.into(),
                native_id.into(),
                cwd.clone(),
                json!({}),
                Some(env),
                json!({"title":"Retained session"}),
            )
            .await
            .unwrap();
            let host_state = async || {
                ThinSessionClient::attach(root.clone(), daemon, pane)
                    .await
                    .unwrap()
                    .state
            };
            let before = host_state().await;
            assert!(before.child.is_none(), "{provider}");
            fs::remove_dir(&cwd).await.unwrap();

            manager
                .reconcile(
                    vec![AgentPaneInventory {
                        pane_id: pane,
                        parent_pane_id: None,
                        provider: provider.into(),
                        provider_session_id: native_id.into(),
                        cwd: None,
                        origin: None,
                    }],
                    &HashSet::new(),
                )
                .await;
            let stored_block = async || {
                db::load_agent_runtime_preferences(&manager.pool, pane)
                    .await
                    .unwrap()
                    .and_then(|preferences| preferences.recovery_block)
            };
            for _ in 0..2 {
                assert_eq!(manager.recovery_pending_count().await, 0, "{provider}");
                assert_eq!(
                    manager.runtimes.lock().await[&pane].navigation_state(),
                    AgentTurnState::Unavailable,
                    "{provider}"
                );
                assert_eq!(
                    stored_block().await,
                    Some(AgentRecoveryBlock::MissingDirectory(cwd.clone())),
                    "{provider}"
                );
                manager.retry_recovery().await;
            }
            assert_eq!(
                serde_json::to_value(host_state().await).unwrap(),
                serde_json::to_value(before).unwrap(),
                "{provider}: the Host must keep the childless session while blocked"
            );

            fs::create_dir(&cwd).await.unwrap();
            manager.retry_recovery().await;
            assert_eq!(manager.recovery_pending_count().await, 0, "{provider}");
            assert!(stored_block().await.is_none(), "{provider}");
            {
                let runtimes = manager.runtimes.lock().await;
                let runtime = &runtimes[&pane];
                assert!(runtime.provider_state.is_some(), "{provider}");
                assert_eq!(runtime.thread_id, native_id, "{provider}");
                assert_eq!(runtime.cwd.as_deref(), cwd.to_str(), "{provider}");
                assert!(!runtime.history_unavailable(), "{provider}");
            }
            assert!(
                manager.hosted_sessions.lock().await.contains_key(&pane),
                "{provider}"
            );
            manager.close(pane).await;
            host.abort();
            manager.pool.close().await;
            fs::remove_dir_all(root).await.unwrap();
        }
    }

    #[tokio::test]
    async fn held_sessions_settle_for_missing_history_and_disabled_providers() {
        use crate::agent_host::{SessionEnvironment, process_client::ThinSessionClient};

        let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
        fs::create_dir_all(root.join("claude-config/projects"))
            .await
            .unwrap();
        let pool = db::connect(&root.join("stoa.db")).await.unwrap();
        let daemon = DaemonId::new();
        let manager = Fixture::manager(&root, daemon, pool).await;
        fs::write(
            crate::agent_runtime::native::provider_home(&root).join("config.json"),
            serde_json::to_vec(&json!({"agents":{"providers":{
                "claude":{"command":["/usr/bin/false"]},
                "codex":{"command":["/bin/sh","-c",CHILDLESS_CODEX]},
                "mock-acp":{"extends":"acp","enabled":false}
            }}}))
            .unwrap(),
        )
        .await
        .unwrap();
        let host = crate::agent_host::serve_thin(&root);
        let mut inventory = Vec::new();
        let mut outcomes = Vec::new();
        for (provider, session_id, block) in [
            (
                "claude",
                "11111111-1111-1111-1111-111111111111",
                Some(AgentRecoveryBlock::ClaudeTranscriptAbsent),
            ),
            (
                "codex",
                "saved-codex",
                Some(AgentRecoveryBlock::CodexRolloutAbsent),
            ),
            ("mock-acp", "saved-acp", None),
        ] {
            let pane = PaneId::new();
            let env = SessionEnvironment(BTreeMap::from([
                ("HOME".into(), root.to_string_lossy().into_owned()),
                (
                    "CLAUDE_CONFIG_DIR".into(),
                    root.join("claude-config").to_string_lossy().into_owned(),
                ),
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("STOA_TEST_CODEX_NO_ROLLOUT".into(), "1".into()),
            ]));
            ThinSessionClient::open(
                root.clone(),
                daemon,
                pane,
                provider.into(),
                session_id.into(),
                root.clone(),
                json!({}),
                Some(env),
                json!({"hasHistory":true}),
            )
            .await
            .unwrap();
            inventory.push(AgentPaneInventory {
                pane_id: pane,
                parent_pane_id: None,
                provider: provider.into(),
                provider_session_id: "outdated-inventory-id".into(),
                cwd: None,
                origin: None,
            });
            outcomes.push((pane, session_id, block));
        }
        stoa_text::scope(
            stoa_text::Language::Ko,
            manager.reconcile(inventory, &HashSet::new()),
        )
        .await;
        assert_eq!(manager.recovery_pending_count().await, 0);
        for (pane, session_id, block) in outcomes {
            let retained = ThinSessionClient::attach(root.clone(), daemon, pane)
                .await
                .unwrap()
                .state;
            assert_eq!(retained.session_id, session_id);
            assert!(retained.child.is_none());
            let runtimes = manager.runtimes.lock().await;
            let runtime = &runtimes[&pane];
            assert_eq!(
                runtime.navigation_state(),
                AgentTurnState::Unavailable,
                "{session_id}"
            );
            assert_eq!(runtime.recorded_recovery_block, block, "{session_id}");
            if block.is_none() {
                assert!(
                    matches!(&runtime.recovery_block, Some(RecoveryBlock::UntilRestart(reason)) if stoa_text::sync_scope(stoa_text::Language::Ko, || reason.to_string()).contains("사용을 껐습니다"))
                );
            }
        }
        host.abort();
        manager.pool.close().await;
        fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn repeated_resume_eof_signals_once_while_the_host_answers() {
        for crash_on_open in [false, true] {
            let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
            fs::create_dir_all(&root).await.unwrap();
            let pool = db::connect(&root.join("stoa.db")).await.unwrap();
            let manager = Fixture::manager(&root, DaemonId::new(), pool).await;
            fs::write(
                crate::agent_runtime::native::provider_home(&root).join("config.json"),
                br#"{"agents":{"providers":{"copilot":{"command":["/usr/bin/false"]}}}}"#,
            )
            .await
            .unwrap();
            let pane = PaneId::new();
            let inventory = AgentPaneInventory {
                pane_id: pane,
                parent_pane_id: None,
                provider: "copilot".into(),
                provider_session_id: "saved-session".into(),
                cwd: Some(root.to_string_lossy().into_owned()),
                origin: None,
            };
            let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
            let host = host_dropping_open_replies(&root, requests.clone(), crash_on_open);
            let mut events = manager.subscribe();
            manager.reconcile(vec![inventory], &HashSet::new()).await;
            assert_eq!(manager.recovery_pending_count().await, 1);
            for _ in 0..RECOVERY_RETRY_LIMIT + 1 {
                manager.retry_recovery().await;
            }
            assert_eq!(manager.recovery_pending_count().await, 1);
            assert_eq!(
                requests
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|req| *req == "openThinSession")
                    .count(),
                if crash_on_open {
                    1
                } else {
                    usize::from(RECOVERY_RETRY_LIMIT) + 2
                },
            );
            let mut notices = 0;
            while let Ok(event) = events.try_recv() {
                if matches!(
                    event,
                    AgentDaemonMessage::RuntimeMetadataUpdated { metadata, .. }
                        if metadata.blocked_reason.as_deref() == Some(recovery_retry_notice().0.as_str())
                            // Every device showing the Pane reads it in its own language.
                            && metadata.blocked_reason_text == Some(recovery_retry_notice().1)
                ) {
                    notices += 1;
                }
            }
            assert_eq!(notices, usize::from(!crash_on_open));
            {
                let runtimes = manager.runtimes.lock().await;
                let runtime = &runtimes[&pane];
                assert_eq!(runtime.navigation_state(), AgentTurnState::Recovering);
                assert_eq!(
                    runtime.metadata.blocked_reason.as_deref(),
                    (!crash_on_open)
                        .then(|| recovery_retry_notice().0)
                        .as_deref()
                );
            }
            host.abort();
            manager.pool.close().await;
            fs::remove_dir_all(root).await.unwrap();
        }
    }

    #[tokio::test]
    async fn failed_history_stays_recovering_and_retry_rehydrates_before_commands() {
        let fixture = Fixture::new().await;
        fixture.script.failures.store(1, Ordering::SeqCst);
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        assert!(fixture.manager.recovery_pending_count().await > 0);
        assert_eq!(
            snapshot_view(&fixture.manager.runtimes.lock().await[&pane]).state,
            AgentTurnState::Recovering
        );
        let denied = fixture
            .manager
            .run_command(pane, Uuid::now_v7(), Uuid::now_v7(), 1, || async {
                panic!("a recovering session cannot execute user commands");
            })
            .await;
        assert_eq!(denied.code, "agent_recovering");
        // The runtime's recovery check retries every pending Pane.
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        assert_eq!(
            snapshot_view(&fixture.manager.runtimes.lock().await[&pane]).state,
            AgentTurnState::Running
        );
        fixture.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn live_attachments_do_not_wait_for_another_panes_resume() {
        let mut fixture = Fixture::new().await;
        let inventory = |name: &str| AgentPaneInventory {
            pane_id: PaneId::new(),
            parent_pane_id: None,
            provider: "codex".into(),
            provider_session_id: name.into(),
            cwd: Some(fixture.root.join("project").to_string_lossy().into_owned()),
            origin: None,
        };
        let live = (0..4)
            .map(|idx| inventory(&format!("live-{idx}")))
            .collect::<Vec<_>>();
        let slow = inventory("slow");
        fixture
            .manager
            .reconcile(live.clone(), &HashSet::new())
            .await;
        fixture.restart_manager().await;
        let manager = Arc::clone(&fixture.manager);

        // A provider session lookup for the missing Pane stays blocked while the original
        // Agent Host still answers independently for the four sessions it kept running.
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let started = std::sync::Mutex::new(Some(started));
        let (release, blocked) = std::sync::mpsc::channel();
        super::super::utility::install_utility_fixture(
            &manager,
            ProviderFixture::fixture_results(move |method, _| {
                assert_eq!(method, "listSessions");
                started.lock().unwrap().take().unwrap().send(()).unwrap();
                blocked.recv_timeout(Duration::from_secs(45)).unwrap();
                Ok(json!([]))
            }),
        )
        .await;
        let mut desired = live.clone();
        desired.push(slow.clone());
        let restarted = tokio::time::Instant::now();
        manager
            .apply_inventory(desired.clone(), &HashSet::new())
            .await;
        assert_eq!(manager.recovery_pending_count().await, 5);

        let slow_id = slow.pane_id;
        let recover = Arc::clone(&manager);
        let resume = tokio::spawn(async move { recover.recover_pane(slow_id, false).await });
        tokio::time::timeout(Duration::from_secs(2), started_rx)
            .await
            .unwrap()
            .unwrap();
        let mut events = manager.subscribe();
        let (relay, dispatch) = crate::agent_queue::AgentQueue::new(Arc::clone(&manager), "test");
        let relay_task = stoa_transport::AbortTask(tokio::spawn(dispatch));
        let mut awaiting = live
            .iter()
            .map(|agent| (agent.pane_id, Uuid::now_v7()))
            .collect::<HashMap<_, _>>();
        for (&pane_id, &attachment_id) in &awaiting {
            relay
                .submit(
                    AgentClientMessage::Attach {
                        pane_id,
                        attachment_id,
                        stream_epoch: None,
                        after_sequence: None,
                        snapshot_base: None,
                    },
                    None,
                )
                .unwrap();
        }
        tokio::time::timeout_at(restarted + Duration::from_secs(5), async {
            // A fresh inventory, such as one sent for an unrelated restore, also stays responsive.
            manager.apply_inventory(desired, &HashSet::new()).await;
            while !awaiting.is_empty() {
                if let AgentDaemonMessage::Snapshot {
                    pane_id,
                    attachment_id,
                    snapshot,
                    ..
                } = events.recv().await.unwrap()
                {
                    assert_eq!(awaiting.remove(&pane_id), Some(attachment_id));
                    assert_eq!(snapshot.state, AgentTurnState::Running);
                    let input = manager
                        .run_command(pane_id, attachment_id, Uuid::now_v7(), 1, || async {
                            Ok(())
                        })
                        .await;
                    assert!(input.accepted, "{}", input.code);
                }
            }
        })
        .await
        .expect("all four original sessions accept input within five seconds");

        println!(
            "Four Pane attachments accepted input after {:?}",
            restarted.elapsed()
        );
        assert_eq!(manager.recovery_pending_count().await, 1);
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 4);
        assert!(!resume.is_finished());
        // A close racing that Pane's recovery wins in the final state.
        let close = Arc::clone(&manager);
        let close = tokio::spawn(async move { close.close(slow_id).await });
        release.send(()).unwrap();
        resume.await.unwrap();
        close.await.unwrap();
        manager.retry_recovery().await;
        assert!(!manager.runtimes.lock().await.contains_key(&slow_id));
        assert!(!manager.hosted_sessions.lock().await.contains_key(&slow_id));
        assert_eq!(manager.recovery_pending_count().await, 0);
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 5);
        drop(relay_task);
        fixture.stop().await;
    }

    /// A recovering Pane that comes back outside a recovery pass, as an attach's snapshot does,
    /// still tells the Server its status; retries afterwards no longer include it.
    #[tokio::test]
    async fn a_pane_recovered_by_its_snapshot_replays_its_status() {
        let fixture = Fixture::new().await;
        fixture.script.failures.store(1, Ordering::SeqCst);
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        assert_eq!(fixture.manager.recovery_pending_count().await, 1);
        let mut events = fixture.manager.subscribe();
        fixture
            .manager
            .install_provider_snapshot(
                pane,
                json!({"sequence":1,"lifecycle":"idle","timeline":{"epoch":"attach","rows":[]},
                    "pendingPermissions":[],"subagents":[],"activeTurns":[]}),
            )
            .await
            .unwrap();
        let mut states = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let AgentDaemonMessage::StatusSnapshot { state, .. } = event {
                states.push(state);
            }
        }
        assert_eq!(states, vec![AgentTurnState::Idle]);
        assert_eq!(fixture.manager.recovery_pending_count().await, 0);
        fixture.stop().await;
    }

    /// Retrying recovery leaves a Pane that is not recovering as it is, including what it has
    /// not stored yet.
    #[tokio::test]
    async fn recovery_retry_leaves_a_live_pane_alone() {
        let fixture = Fixture::new().await;
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        fixture
            .manager
            .persist_runtime_preferences(pane)
            .await
            .unwrap();
        fixture
            .manager
            .runtimes
            .lock()
            .await
            .get_mut(&pane)
            .unwrap()
            .last_outcome = Some(AgentTurnState::Completed);
        let opens = fixture.script.opens.load(Ordering::SeqCst);
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), opens);
        assert_eq!(
            fixture.manager.runtimes.lock().await[&pane].last_outcome,
            Some(AgentTurnState::Completed)
        );
        fixture.stop().await;
    }

    #[tokio::test]
    async fn a_lost_runtime_keeps_visible_history_while_its_pane_recovers() {
        let fixture = Fixture::new().await;
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        let epoch = fixture.manager.runtimes.lock().await[&pane].epoch;
        fixture.runtime.fixture_exit().await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while fixture.manager.recovery_pending_count().await == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            fixture.manager.runtimes.lock().await[&pane]
                .metadata
                .blocked_reason
                .is_some()
        );
        // The Host starts a new runtime without the old session.
        fixture.runtime.fixture_revive();
        crate::agent_host::close(&fixture.root, fixture.manager.daemon_id, pane).await;
        fixture.script.failures.store(1, Ordering::SeqCst);
        fixture.manager.retry_recovery().await;
        {
            let runtimes = fixture.manager.runtimes.lock().await;
            let view = snapshot_view(&runtimes[&pane]);
            assert_eq!(view.state, AgentTurnState::Recovering);
            assert!(!view.history_complete);
            assert!(view.items.iter().any(|item| item.id == "original-user"));
        }
        fixture.manager.retry_recovery().await;
        assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 3);
        let runtimes = fixture.manager.runtimes.lock().await;
        assert_eq!(runtimes[&pane].navigation_state(), AgentTurnState::Running);
        assert_eq!(runtimes[&pane].metadata.blocked_reason, None);
        // The resumed session replaces the timeline that attached clients follow.
        assert_ne!(runtimes[&pane].epoch, epoch);
        drop(runtimes);
        fixture.stop().await;
    }

    #[tokio::test]
    async fn durable_operation_receipts_prevent_duplicate_execution_after_daemon_restart() {
        let fixture = Fixture::new().await;
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        let operation = Uuid::now_v7();
        let first = fixture
            .manager
            .run_command(pane, Uuid::now_v7(), operation, 1, || async { Ok(()) })
            .await;
        assert!(first.accepted);
        // Lose all in-memory operation receipts, as after a killed Daemon.
        fixture
            .manager
            .runtimes
            .lock()
            .await
            .get_mut(&pane)
            .unwrap()
            .operations = OperationDedupe::default();
        let repeated = fixture
            .manager
            .run_command(pane, Uuid::now_v7(), operation, 1, || async {
                panic!("accepted operation must not be executed a second time");
            })
            .await;
        assert!(repeated.accepted);
        let ambiguous = Uuid::now_v7();
        db::claim_agent_operation(&fixture.manager.pool, pane, ambiguous)
            .await
            .unwrap();
        let repeated = fixture
            .manager
            .run_command(pane, Uuid::now_v7(), ambiguous, 2, || async {
                panic!("unknown pre-crash result must not be automatically retried");
            })
            .await;
        assert_eq!(repeated.code, "operation_outcome_unknown");
        fixture.stop().await;
    }

    /// While an older Agent Host waits for its replacement, recovery neither resumes nor lists
    /// the provider's sessions: the Host refuses every session until then.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_outdated_agent_host_is_waited_for_without_resuming() {
        let manager = test_manager().await;
        std::fs::create_dir_all(&manager.provider_state_dir).unwrap();
        let listener =
            tokio::net::UnixListener::bind(manager.provider_state_dir.join("agent-host.sock"))
                .unwrap();
        let host = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let _: serde_json::Value = crate::local_wire::read(&mut stream).await.unwrap();
                crate::local_wire::write(
                    &mut stream,
                    &json!({"type":"welcome","protocol":1,"version":"0.2.320",
                        "generation":crate::agent_host::COMPATIBLE_GENERATION - 1}),
                )
                .await
                .unwrap();
            }
        });
        let error = manager
            .attach_or_resume_session(
                "codex",
                PaneId::new(),
                "thread",
                manager.provider_state_dir.to_str(),
            )
            .await
            .err()
            .unwrap();
        assert!(matches!(
            error,
            RecoveryFailure::Settle(RecoverySettlement::HostReplacement)
        ));
        assert!(manager.utility_runtime.lock().await.is_none());
        host.abort();
        let _ = std::fs::remove_dir_all(&manager.provider_state_dir);
    }

    /// A Pane held by an older Agent Host below `COMPATIBLE_GENERATION` reports
    /// `agent_host_update_required` directly, does not block Daemon readiness, does not spam
    /// `StatusSnapshot` broadcasts on each retry, and still closes its session in the older Host
    /// when the Pane is closed.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_incompatible_agent_host_pane_reports_update_required_without_blocking_readiness_or_spamming_status()
     {
        let manager = test_manager().await;
        std::fs::create_dir_all(&manager.provider_state_dir).unwrap();
        let pane = PaneId::new();
        let hosted = Arc::new(std::sync::Mutex::new(vec![json!({
            "paneId": pane,
            "provider": "codex",
            "sessionId": "thread-old",
            "pids": []
        })]));
        let hosted_server = Arc::clone(&hosted);
        let listener =
            tokio::net::UnixListener::bind(manager.provider_state_dir.join("agent-host.sock"))
                .unwrap();
        let host = tokio::spawn(async move {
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
                            "generation": crate::agent_host::COMPATIBLE_GENERATION - 1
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

        let inventory = vec![AgentPaneInventory {
            pane_id: pane,
            parent_pane_id: None,
            provider: "codex".into(),
            provider_session_id: "thread-old".into(),
            cwd: None,
            origin: None,
        }];
        manager.reconcile(inventory, &HashSet::new()).await;

        assert_eq!(manager.recovery_pending_count().await, 0);
        let seq_after_reconcile = {
            let runtimes = manager.runtimes.lock().await;
            let runtime = &runtimes[&pane];
            assert!(runtime.host_update_required);
            assert!(!runtime.recovery_pending);
            assert_eq!(runtime.navigation_state(), AgentTurnState::Unavailable);
            assert_eq!(snapshot_view(runtime).state, AgentTurnState::Unavailable);
            assert_eq!(
                runtime.metadata.blocked_reason,
                Some(DaemonError::AgentHostUpdateRequired.to_string())
            );
            runtime.sequence
        };

        // Retrying recovery while the incompatible Host still holds the Pane emits no redundant
        // status broadcasts and does not advance the stream sequence.
        let mut events = manager.subscribe();
        manager.retry_recovery().await;
        manager.recover_released_panes().await;
        manager.recover_released_panes().await;
        assert!(events.try_recv().is_err());
        assert_eq!(
            manager.runtimes.lock().await[&pane].sequence,
            seq_after_reconcile
        );

        // Attaching explains that Agent Host replacement is needed instead of claiming reconnect.
        manager
            .handle(AgentClientMessage::Attach {
                pane_id: pane,
                attachment_id: Uuid::now_v7(),
                stream_epoch: None,
                after_sequence: None,
                snapshot_base: None,
            })
            .await;
        let mut attach_error = None;
        while let Ok(event) = events.try_recv() {
            if let AgentDaemonMessage::Error {
                pane_id,
                code,
                message,
                ..
            } = event
                && pane_id == pane
            {
                attach_error = Some((code, message));
            }
        }
        assert_eq!(
            attach_error,
            Some((
                "agent_host_update_required".into(),
                DaemonError::AgentHostUpdateRequired.to_string(),
            ))
        );

        let command = manager
            .run_command(pane, Uuid::now_v7(), Uuid::now_v7(), 1, || async {
                panic!("an incompatible Agent Host Pane must not execute commands")
            })
            .await;
        assert!(!command.accepted);
        assert_eq!(command.code, "agent_host_update_required");

        // Closing the Pane closes the session in the incompatible Host so its slot can empty.
        manager.close(pane).await;
        assert!(hosted.lock().unwrap().is_empty());

        host.abort();
        let _ = std::fs::remove_dir_all(&manager.provider_state_dir);
    }

    fn snapshot_view(runtime: &AgentRuntime) -> AgentRuntimeSnapshot {
        super::super::snapshot(runtime)
    }

    #[cfg(test)]
    #[tokio::test]
    async fn a_restarted_host_resumes_an_antigravity_pane_where_it_ran() {
        let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let opened = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let recorded = Arc::clone(&opened);
        let runtime = ProviderFixture::fixture_results(move |method, args| match method {
            "setEnvironment" => Ok(Value::Null),
            "open" => {
                recorded.lock().unwrap().push(args[0].clone());
                Ok(provider_snapshot("agy-conversation", &json!("default")))
            }
            "snapshot" => Ok(provider_snapshot("agy-conversation", &json!("default"))),
            "close" => Ok(json!({})),
            "agents" => Ok(json!([])),
            other => panic!("unexpected recovery side effect: {other}"),
        });
        let host = crate::agent_host::serve_fixture(&root, runtime.clone());
        let pool = db::connect(&root.join("stoa.db")).await.unwrap();
        let manager = Fixture::manager(&root, DaemonId::new(), pool).await;
        let pane = PaneId::new();
        db::save_agent_runtime_preferences(
            &manager.pool,
            pane,
            &db::AgentRuntimePreferences {
                cwd: Some(root.to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let session = manager
            .attach_or_resume_session("antigravity", pane, "agy-conversation", None)
            .await
            .unwrap();
        session.detach();
        let input = opened.lock().unwrap()[0].clone();
        assert_eq!(input["config"]["provider"], "antigravity");
        assert_eq!(input["config"]["cwd"], root.to_string_lossy().as_ref());
        assert_eq!(input["persistence"]["sessionId"], "agy-conversation");
        host.abort();
        manager.pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A restored Antigravity Pane has a fresh PaneId with no local preferences row; the Server's
    /// inventory `cwd` resumes it and adoption persists `cwd` instead of overwriting it with null.
    #[cfg(test)]
    #[tokio::test]
    async fn a_restored_antigravity_pane_resumes_from_inventory_cwd_and_persists_it() {
        let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
        let cwd = root.join("예비군");
        std::fs::create_dir_all(&cwd).unwrap();
        let opened = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let recorded = Arc::clone(&opened);
        let runtime = ProviderFixture::fixture_results(move |method, args| match method {
            "setEnvironment" => Ok(Value::Null),
            "open" => {
                recorded.lock().unwrap().push(args[0].clone());
                Ok(provider_snapshot("agy-conversation", &json!("auto")))
            }
            "snapshot" => Ok(provider_snapshot("agy-conversation", &json!("auto"))),
            "close" => Ok(json!({})),
            "agents" => Ok(json!([])),
            other => panic!("unexpected recovery side effect: {other}"),
        });
        let host = crate::agent_host::serve_fixture(&root, runtime);
        let pool = db::connect(&root.join("stoa.db")).await.unwrap();
        let manager = Fixture::manager(&root, DaemonId::new(), pool).await;
        let pane = PaneId::new();

        manager
            .reconcile(
                vec![AgentPaneInventory {
                    pane_id: pane,
                    parent_pane_id: None,
                    provider: "antigravity".into(),
                    provider_session_id: "agy-conversation".into(),
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    origin: None,
                }],
                &HashSet::new(),
            )
            .await;

        assert_eq!(manager.recovery_pending_count().await, 0);
        let input = opened.lock().unwrap()[0].clone();
        assert_eq!(input["config"]["provider"], "antigravity");
        assert_eq!(input["config"]["cwd"], cwd.to_string_lossy().as_ref());
        assert_eq!(input["persistence"]["sessionId"], "agy-conversation");
        // Adoption must have persisted `cwd` into stoa.db before/after snapshot settings writes.
        let stored = db::load_agent_runtime_preferences(&manager.pool, pane)
            .await
            .unwrap()
            .expect("recovered Pane preferences persisted");
        assert_eq!(stored.cwd.as_deref(), Some(cwd.to_string_lossy().as_ref()));
        assert_eq!(
            stored.native_session_id.as_deref(),
            Some("agy-conversation")
        );
        // Closing later can read the recovered Pane's cwd for closed-item capture.
        let captured = manager.recovery_contexts(&[pane]).await;
        assert_eq!(
            captured.get(&pane).map(String::as_str),
            Some(cwd.to_string_lossy().as_ref())
        );
        for session in manager.hosted_sessions.lock().await.values() {
            session.detach();
        }
        host.abort();
        manager.pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A Pane whose Agent Host session is gone and whose working directory is missing from both
    /// local state and inventory cannot be resumed by retrying; it ends in `unavailable` at once.
    #[cfg(test)]
    #[tokio::test]
    async fn recovery_without_any_cwd_stops_as_unavailable_instead_of_looping() {
        let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let runtime = ProviderFixture::fixture_results(|method, _| match method {
            "setEnvironment" => Ok(Value::Null),
            "agents" => Ok(json!([])),
            other => panic!("unexpected recovery side effect: {other}"),
        });
        let host = crate::agent_host::serve_fixture(&root, runtime);
        let pool = db::connect(&root.join("stoa.db")).await.unwrap();
        let manager = Fixture::manager(&root, DaemonId::new(), pool).await;
        let pane = PaneId::new();

        stoa_text::scope(
            stoa_text::Language::Ko,
            manager.reconcile(
                vec![AgentPaneInventory {
                    pane_id: pane,
                    parent_pane_id: None,
                    provider: "antigravity".into(),
                    provider_session_id: "agy-without-cwd".into(),
                    cwd: None,
                    origin: None,
                }],
                &HashSet::new(),
            ),
        )
        .await;

        assert_eq!(manager.recovery_pending_count().await, 0);
        {
            let runtimes = manager.runtimes.lock().await;
            let state = &runtimes[&pane];
            assert!(state.history_unavailable());
            assert_eq!(snapshot_view(state).state, AgentTurnState::Unavailable);
            assert!(
                state
                    .metadata
                    .blocked_reason
                    .as_deref()
                    .unwrap()
                    .contains("작업 디렉터리")
            );
            // The error kept its sentence, so every device showing the Pane reads it in its own
            // language.
            assert_eq!(
                state.metadata.blocked_reason_text.as_ref().unwrap().kind,
                "daemonAgents.recovery.missingCwdStored"
            );
        }
        // A request's error says it in the language it is shown in, its device's.
        let error = manager
            .call_hosted_session(pane, "snapshot", json!([]))
            .await
            .unwrap_err();
        for (language, words) in [
            (stoa_text::Language::Ko, "작업 디렉터리"),
            (stoa_text::Language::En, "working directory"),
        ] {
            assert!(
                matches!(&error, DaemonError::HistoryUnavailable(reason)
                    if stoa_text::sync_scope(language, || reason.to_string()).contains(words)),
                "{error}"
            );
        }
        host.abort();
        manager.pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A temporarily unreachable Host may still hold the session, regardless of whether its
    /// working directory can be resolved on disk.
    #[cfg(test)]
    #[tokio::test]
    async fn recovery_without_cwd_keeps_retrying_when_agent_host_is_unreachable() {
        let root = PathBuf::from("/tmp").join(format!("stoa-recovery-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let pool = db::connect(&root.join("stoa.db")).await.unwrap();
        let manager = Fixture::manager(&root, DaemonId::new(), pool).await;
        let inventory = [
            None,
            Some(root.join("deleted").to_string_lossy().into_owned()),
        ]
        .into_iter()
        .map(|cwd| AgentPaneInventory {
            pane_id: PaneId::new(),
            parent_pane_id: None,
            provider: "antigravity".into(),
            provider_session_id: Uuid::now_v7().to_string(),
            cwd,
            origin: None,
        })
        .collect::<Vec<_>>();
        manager.reconcile(inventory.clone(), &HashSet::new()).await;

        assert_eq!(manager.recovery_pending_count().await, inventory.len());
        {
            let runtimes = manager.runtimes.lock().await;
            for pane in inventory {
                let runtime = &runtimes[&pane.pane_id];
                assert!(!runtime.history_unavailable());
                assert_eq!(snapshot_view(runtime).state, AgentTurnState::Recovering);
            }
        }
        manager.pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(all(unix, any(test, feature = "test-support")))]
impl AgentManager {
    pub(crate) fn daemon_id_for_test(&self) -> DaemonId {
        self.daemon_id
    }
}

/// Recovery tests that need no Agent Host socket.
#[cfg(test)]
mod any_platform {
    use super::super::tests::test_manager;
    use super::*;

    #[test]
    fn attach_and_resume_failures_settle_or_signal_after_bounded_silent_retries() {
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        enum Outcome {
            Directory,
            Transcript,
            Rollout,
            Refused,
            HostReplacement,
            Retry,
        }
        use Outcome::*;
        type Case = (&'static str, fn() -> DaemonError, [Outcome; 3]);
        let cases: &[Case] = &[
            (
                "provider executable missing from saved PATH",
                || {
                    DaemonError::remote(
                        "이 Host에서 codex의 실행 경로와 에이전트 설정을 확인하세요.",
                    )
                },
                [Retry; 3],
            ),
            (
                "input",
                || DaemonError::AttachmentInput("invalid input".into()),
                [Refused; 3],
            ),
            (
                "configuration",
                || DaemonError::configuration("temporarily unavailable"),
                [Retry; 3],
            ),
            (
                "provider disabled",
                || DaemonError::HistoryUnavailable("provider disabled".into()),
                [Refused; 3],
            ),
            (
                "provider refusal",
                || DaemonError::HistoryUnavailable("auth_required".into()),
                [Refused; 3],
            ),
            (
                "transcript",
                || {
                    DaemonError::HistoryUnavailable(
                        crate::agent_runtime::claude_history::missing_transcript().into(),
                    )
                },
                [Transcript, Refused, Refused],
            ),
            (
                "rollout",
                || DaemonError::remote("no rollout found for thread id held-id"),
                [Retry, Rollout, Retry],
            ),
            ("recovering", || DaemonError::AgentRecovering, [Retry; 3]),
            (
                "remote timeout",
                || DaemonError::remote("ACP session load timed out"),
                [Retry; 3],
            ),
            (
                "transcript timeout",
                || DaemonError::remote("Claude Code 대화 기록을 읽는 시간이 초과됐습니다."),
                [Retry; 3],
            ),
            (
                "server response",
                || {
                    DaemonError::ServerResponse(stoa_protocol::ErrorResponse {
                        code: "timeout".into(),
                        message: "Server timed out".into(),
                    })
                },
                [Retry; 3],
            ),
            ("pending", || DaemonError::ReadinessPending, [Retry; 3]),
            (
                "installation",
                || DaemonError::installation("Host not ready"),
                [Retry; 3],
            ),
            (
                "request",
                || {
                    DaemonError::Request(
                        reqwest::Client::new().get("not a URL").build().unwrap_err(),
                    )
                },
                [Retry; 3],
            ),
            (
                "websocket",
                || DaemonError::WebSocket(tokio_tungstenite::tungstenite::Error::ConnectionClosed),
                [Retry; 3],
            ),
            (
                "EOF",
                || std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into(),
                [Retry; 3],
            ),
            (
                "Host unavailable",
                || std::io::Error::from(std::io::ErrorKind::ConnectionRefused).into(),
                [Retry; 3],
            ),
            (
                "I/O timeout",
                || std::io::Error::from(std::io::ErrorKind::TimedOut).into(),
                [Retry; 3],
            ),
            (
                "cwd inaccessible",
                || {
                    DaemonError::from(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                        .during("cwd")
                },
                [Retry; 3],
            ),
            (
                "JSON",
                || serde_json::from_str::<Value>("!").unwrap_err().into(),
                [Retry; 3],
            ),
            (
                "URL",
                || url::Url::parse("").unwrap_err().into(),
                [Retry; 3],
            ),
            ("database", || sqlx::Error::PoolClosed.into(), [Retry; 3]),
            (
                "migration",
                || sqlx::migrate::MigrateError::VersionMissing(1).into(),
                [Retry; 3],
            ),
            (
                "outdated",
                || DaemonError::AgentHostUpdateRequired,
                [HostReplacement; 3],
            ),
        ];
        let endpoint = Path::new("host");
        let assert_retry_signal = |error: &DaemonError| {
            let mut retries = RecoveryRetries::default();
            for attempt in 1..=RECOVERY_RETRY_LIMIT + 3 {
                let probe = retries.record(endpoint, error);
                assert_eq!(
                    probe && retries.signal(true),
                    attempt == RECOVERY_RETRY_LIMIT
                );
            }
            let mut retries = RecoveryRetries::default();
            for _ in 0..RECOVERY_RETRY_LIMIT + 3 {
                if retries.record(endpoint, error) {
                    assert!(!retries.signal(false));
                }
            }
            assert!(retries.record(endpoint, error) && retries.signal(true));
            assert!(!retries.record(endpoint, error));
        };
        // An agent that refuses each start with a different time or process ID in its words
        // still signals after the same number of attempts; different words start over.
        let mut retries = RecoveryRetries::default();
        let signalled = (1..=RECOVERY_RETRY_LIMIT)
            .map(|attempt| {
                let words = DaemonError::remote(format!("[pid {attempt}] Error: busy"));
                retries.record(endpoint, &words) && retries.signal(true)
            })
            .collect::<Vec<_>>();
        assert_eq!(signalled.last(), Some(&true));
        let mut retries = RecoveryRetries::default();
        for words in ["Error: busy", "Error: not signed in", "Error: overloaded"] {
            assert!(!retries.record(endpoint, &DaemonError::remote(words)));
        }
        for (index, provider) in ["claude", "codex", "mock-acp"].into_iter().enumerate() {
            assert!(matches!(
                RecoveryFailure::classify(
                    SessionOpenError::MissingDirectory("worktree".into()),
                    provider,
                    "held-id",
                    None,
                    None
                ),
                RecoveryFailure::Settle(RecoverySettlement::Block(RecoveryBlock::Verified(
                    AgentRecoveryBlock::MissingDirectory(_)
                )))
            ));
            for &(name, error, outcomes) in cases {
                for held in [false, true] {
                    let problem = if held {
                        SessionOpenError::Held {
                            session_id: "held-id".into(),
                            error: error(),
                        }
                    } else {
                        SessionOpenError::Other(error())
                    };
                    let thread_id = if held {
                        "stale-inventory-id"
                    } else {
                        "held-id"
                    };
                    let expected = if held && outcomes[index] == HostReplacement {
                        Retry
                    } else {
                        outcomes[index]
                    };
                    let actual = match RecoveryFailure::classify(
                        problem,
                        provider,
                        thread_id,
                        None,
                        Some(endpoint.into()),
                    ) {
                        RecoveryFailure::Settle(RecoverySettlement::HostReplacement) => {
                            HostReplacement
                        }
                        RecoveryFailure::Settle(RecoverySettlement::Block(
                            RecoveryBlock::UntilRestart(_),
                        )) => Refused,
                        RecoveryFailure::Settle(RecoverySettlement::Block(
                            RecoveryBlock::Verified(block) | RecoveryBlock::RecheckHistory(block),
                        )) => match block {
                            AgentRecoveryBlock::MissingDirectory(_) => Directory,
                            AgentRecoveryBlock::ClaudeTranscriptAbsent => Transcript,
                            AgentRecoveryBlock::CodexRolloutAbsent => Rollout,
                        },
                        RecoveryFailure::Retry {
                            error,
                            endpoint: slot,
                        } => {
                            assert_eq!(slot.as_deref(), Some(endpoint));
                            assert_retry_signal(&error);
                            Retry
                        }
                    };
                    assert_eq!(actual, expected, "{provider}, {name}, held: {held}");
                }
            }
        }
    }

    #[tokio::test]
    async fn a_pending_identity_without_a_record_retries_when_the_host_cannot_answer() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        let error = manager
            .attach_or_resume_session(
                "claude",
                pane,
                &format!("{PENDING_PROVIDER_SESSION_PREFIX}{pane}"),
                None,
            )
            .await
            .err()
            .unwrap();
        assert!(matches!(&error, RecoveryFailure::Retry { .. }), "{error:?}");
        assert!(manager.utility_runtime.lock().await.is_none());
    }

    #[test]
    fn missing_history_is_retryable_after_a_login_environment_failure() {
        for (provider, error) in [
            (
                "claude",
                DaemonError::HistoryUnavailable(
                    crate::agent_runtime::claude_history::missing_transcript().into(),
                ),
            ),
            (
                "codex",
                DaemonError::remote("no rollout found for thread id thread"),
            ),
        ] {
            for problem in [
                SessionOpenError::Held {
                    session_id: "thread".into(),
                    error: DaemonError::HistoryUnavailable(error.message()),
                },
                error.into(),
            ] {
                assert!(matches!(
                    RecoveryFailure::classify(
                        problem,
                        provider,
                        "thread",
                        Some("login shell failed".into()),
                        None
                    ),
                    RecoveryFailure::Retry { .. }
                ));
            }
        }
    }
}
