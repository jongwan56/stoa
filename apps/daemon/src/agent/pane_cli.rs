//! Local CLI operations for inspecting and driving Agent Panes on this Host without injecting any
//! Stoa prompt, skill, MCP server or environment variable into agent sessions.
use super::*;
use stoa_domain::{PaneContent, TabId, WorkspaceId};
use stoa_protocol::{
    DaemonAgentPanePlacement, DaemonLayoutResponse, DaemonRootAgentPaneOpenRequest, IdentityView,
};

const DEFAULT_WAIT_TIMEOUT_SECS: u64 = 300;
const MAX_IMAGE_BYTES: u64 = 64 * 1024 * 1024;
const EXTERNAL_OPENER: &str = "external";

fn cli_opener(caller: Option<PaneId>) -> String {
    caller
        .map(|id| id.to_string())
        .unwrap_or_else(|| EXTERNAL_OPENER.to_owned())
}

fn job_origin(job_id: Uuid, job_name: &str) -> stoa_domain::PaneOrigin {
    let trimmed = job_name.trim();
    stoa_domain::PaneOrigin::Job {
        job_id: job_id.to_string(),
        job_name: (!trimmed.is_empty()).then(|| trimmed.to_owned()),
    }
}

fn is_agent_pane(layout: &DaemonLayoutResponse, pane_id: PaneId) -> bool {
    layout.tabs.iter().any(|tab| {
        matches!(
            tab.panes.get(&pane_id).map(|pane| &pane.content),
            Some(PaneContent::RootAgent { .. } | PaneContent::SubagentProjection { .. })
        )
    })
}

enum ResumeFailure {
    ReturnError,
    StartFresh,
}

impl AgentManager {
    /// Inspects one provider's capabilities, models, modes, thinking/effort options, controls and
    /// supported image MIME types for `request.cwd` without starting a persistent session.
    pub async fn cli_agent_info(
        &self,
        request: LocalAgentInfoRequest,
    ) -> DaemonResult<LocalAgentInfoResponse> {
        let provider = request.provider.trim().to_owned();
        if provider.is_empty() {
            return Err(DaemonError::configuration("provider id is required"));
        }
        let inventory = self.host_agents(None).await.ok();
        let entry = inventory
            .as_ref()
            .and_then(|inv| inv.agents.iter().find(|agent| agent.id == provider));
        let (label, enabled, available, error) = match entry {
            Some(agent) => (
                agent.label.clone(),
                agent.enabled,
                agent.available,
                agent.error.clone(),
            ),
            None => (provider.clone(), true, true, None),
        };
        let cwd_str = request.cwd.to_string_lossy().into_owned();
        let catalog = self.discover_provider_catalog(&provider, &cwd_str).await?;
        let label = catalog["label"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or(label);
        Ok(parse_agent_info(
            provider,
            label,
            enabled,
            available,
            error,
            request.cwd,
            &catalog,
        ))
    }

    async fn discover_provider_catalog(&self, provider: &str, cwd: &str) -> DaemonResult<Value> {
        #[cfg(any(test, feature = "test-support"))]
        if let Some(fixture) = self.utility_runtime.lock().await.clone() {
            return fixture
                .request("catalog", json!([{"provider": provider, "cwd": cwd}]))
                .await;
        }
        crate::agent_runtime::native::provider_catalog(&self.provider_state_dir, provider, cwd)
            .await
    }

    /// Resolves which Stoa Pane called the local control socket:
    /// 1. Walk the peer PID's OS parent chain and match against live Agent Host child PIDs.
    /// 2. Only when not inside an Agent Pane, accept `terminal_pane_id` (from `STOA_PANE_ID`)
    ///    if the layout confirms it is a Terminal Pane on this Daemon.
    async fn resolve_caller_pane(
        &self,
        peer_pid: Option<u32>,
        terminal_pane_id: Option<PaneId>,
        layout: &DaemonLayoutResponse,
    ) -> Option<PaneId> {
        if let Some(pid) = peer_pid {
            let hosted = self.hosted_panes().await;
            let pane_pids: Vec<(PaneId, Vec<u32>)> = hosted
                .into_iter()
                .filter(|(_, pane)| !pane.pids.is_empty())
                .map(|(_, pane)| (pane.pane_id, pane.pids))
                .collect();
            if !pane_pids.is_empty()
                && let Ok(ancestors) =
                    stoa_text::spawn_blocking(move || crate::caller_pid::ancestor_pids(pid)).await
                && let Some(pane_id) =
                    crate::caller_pid::match_pane_from_ancestors(&ancestors, &pane_pids)
            {
                return Some(pane_id);
            }
        }
        if let Some(candidate) = terminal_pane_id
            && layout.tabs.iter().any(|tab| {
                matches!(
                    tab.panes.get(&candidate).map(|pane| &pane.content),
                    Some(PaneContent::Terminal)
                )
            })
        {
            return Some(candidate);
        }
        None
    }

    /// Lists this Host's Workspace -> Tab -> Pane hierarchy merged with live Agent runtime state.
    pub async fn cli_pane_list(
        &self,
        peer_pid: Option<u32>,
        request: LocalPaneListRequest,
    ) -> DaemonResult<LocalPaneListResponse> {
        let layout = self.daemon_layout().await?;
        let caller_pane_id = self
            .resolve_caller_pane(peer_pid, request.terminal_pane_id, &layout)
            .await;
        let caller_location = caller_pane_id.and_then(|pane_id| pane_location(&layout, pane_id));
        let current_workspace_id = caller_location.map(|(workspace_id, _)| workspace_id);
        let current_tab_id = caller_location.map(|(_, tab_id)| tab_id);
        if request.current_workspace && current_workspace_id.is_none() {
            return Err(DaemonError::configuration(
                "--here requires running inside a Stoa Pane",
            ));
        }
        if request.current_tab && current_tab_id.is_none() {
            return Err(DaemonError::configuration(
                "--current-tab requires running inside a Stoa Pane",
            ));
        }
        let filter_workspace_id = request.workspace_id.or_else(|| {
            request
                .current_workspace
                .then_some(current_workspace_id)
                .flatten()
        });
        let filter_tab_id = request
            .tab_id
            .or_else(|| request.current_tab.then_some(current_tab_id).flatten());
        let opened_map = db::load_cli_opened_panes(&self.pool).await?;
        let identities: HashMap<Uuid, &IdentityView> = layout
            .identities
            .iter()
            .map(|identity| (identity.id, identity))
            .collect();
        let tab_map: HashMap<TabId, &stoa_domain::Tab> =
            layout.tabs.iter().map(|tab| (tab.id, tab)).collect();
        let runtime_summaries = self.snapshot_runtime_summaries().await;
        let filter_provider = request.provider.as_deref();

        let mut workspaces = Vec::new();
        for workspace in &layout.workspaces {
            if filter_workspace_id.is_some_and(|filter| filter != workspace.id) {
                continue;
            }
            let workspace_title = display_title(
                identities.get(&workspace.id.as_uuid()).copied(),
                workspace.name.as_str(),
            );
            let mut tabs = Vec::new();
            for tab_id in &workspace.tab_ids {
                if filter_tab_id.is_some_and(|filter| filter != *tab_id) {
                    continue;
                }
                let Some(tab) = tab_map.get(tab_id) else {
                    continue;
                };
                let tab_title = display_title(
                    identities.get(&tab.id.as_uuid()).copied(),
                    tab.name.as_str(),
                );
                let mut panes = Vec::new();
                for pane_id in layout_leaf_order(&tab.layout) {
                    let Some(pane) = tab.panes.get(&pane_id) else {
                        continue;
                    };
                    let summary = build_pane_summary(
                        pane,
                        identities.get(&pane.id.as_uuid()).copied(),
                        runtime_summaries.get(&pane.id),
                        caller_pane_id,
                        opened_map.get(&pane.id).cloned(),
                        layout.pane_notifications.get(&pane.id).copied(),
                        self.api.pane_url(pane.id),
                    );
                    if let Some(expected) = filter_provider
                        && summary.provider.as_deref() != Some(expected)
                    {
                        continue;
                    }
                    if let Some(expected_status) = request.status
                        && summary.status != Some(expected_status)
                    {
                        continue;
                    }
                    panes.push(summary);
                }
                let has_pane_filter = filter_provider.is_some() || request.status.is_some();
                if has_pane_filter && panes.is_empty() {
                    continue;
                }
                tabs.push(LocalTabSummary {
                    id: tab.id,
                    title: tab_title,
                    panes,
                });
            }
            let has_any_filter =
                filter_tab_id.is_some() || filter_provider.is_some() || request.status.is_some();
            if has_any_filter && tabs.is_empty() {
                continue;
            }
            workspaces.push(LocalWorkspaceSummary {
                id: workspace.id,
                title: workspace_title,
                tabs,
            });
        }
        Ok(LocalPaneListResponse {
            current_workspace_id,
            current_tab_id,
            current_pane_id: caller_pane_id,
            workspaces,
        })
    }

    /// The approvals and questions a Pane is waiting on.
    pub(super) async fn pending_requests_of(
        &self,
        pane_id: PaneId,
    ) -> Vec<LocalPanePendingRequest> {
        self.runtimes
            .lock()
            .await
            .get(&pane_id)
            .map(collect_pending_requests)
            .unwrap_or_default()
    }

    async fn snapshot_runtime_summaries(&self) -> HashMap<PaneId, RuntimeSummarySnapshot> {
        let runtimes = self.runtimes.lock().await;
        runtimes
            .iter()
            .map(|(pane_id, runtime)| (*pane_id, RuntimeSummarySnapshot::from_runtime(runtime)))
            .collect()
    }

    /// Opens a new Root Agent Pane directly, applying requested settings session-only, and
    /// optionally sending an initial prompt (with images) and waiting for its result.
    pub async fn cli_pane_open(
        self: &Arc<Self>,
        peer_pid: Option<u32>,
        request: LocalPaneOpenRequest,
    ) -> DaemonResult<LocalPaneOpenResponse> {
        self.open_root_pane(peer_pid, request, None, ResumeFailure::ReturnError)
            .await
    }

    pub(crate) async fn open_job_pane(
        self: &Arc<Self>,
        request: LocalPaneOpenRequest,
        job_id: Uuid,
        job_name: &str,
    ) -> DaemonResult<LocalPaneOpenResponse> {
        self.open_root_pane(
            None,
            request,
            Some(job_origin(job_id, job_name)),
            ResumeFailure::ReturnError,
        )
        .await
    }

    pub(crate) async fn open_job_anchor(
        self: &Arc<Self>,
        request: LocalPaneOpenRequest,
        job_id: Uuid,
        job_name: &str,
    ) -> DaemonResult<LocalPaneOpenResponse> {
        self.open_root_pane(
            None,
            request,
            Some(job_origin(job_id, job_name)),
            ResumeFailure::StartFresh,
        )
        .await
    }

    pub(crate) async fn open_assistant_pane(
        self: &Arc<Self>,
        request: LocalPaneOpenRequest,
    ) -> DaemonResult<LocalPaneOpenResponse> {
        self.open_root_pane(
            None,
            request,
            Some(stoa_domain::PaneOrigin::Assistant),
            ResumeFailure::ReturnError,
        )
        .await
    }

    async fn open_root_pane(
        self: &Arc<Self>,
        peer_pid: Option<u32>,
        request: LocalPaneOpenRequest,
        explicit_origin: Option<stoa_domain::PaneOrigin>,
        on_resume_failure: ResumeFailure,
    ) -> DaemonResult<LocalPaneOpenResponse> {
        let provider = request.provider.trim().to_owned();
        if provider.is_empty() {
            return Err(DaemonError::configuration("provider id is required"));
        }
        if !request.cwd.is_dir() {
            return Err(DaemonError::configuration(format!(
                "working directory does not exist: {}",
                request.cwd.display()
            )));
        }
        let has_initial_prompt = request
            .prompt
            .as_deref()
            .is_some_and(|p| !p.trim().is_empty())
            || !request.images.is_empty();
        if request.wait && !has_initial_prompt {
            return Err(DaemonError::configuration(
                "--wait on `stoa pane open` requires --prompt or --image",
            ));
        }

        let layout = self.daemon_layout().await?;
        let caller_pane_id = self
            .resolve_caller_pane(peer_pid, request.terminal_pane_id, &layout)
            .await;
        let opener = cli_opener(caller_pane_id);
        let origin = explicit_origin.or_else(|| {
            caller_pane_id
                .filter(|caller_id| is_agent_pane(&layout, *caller_id))
                .map(|pane_id| stoa_domain::PaneOrigin::Agent { pane_id })
        });
        let resume_session_id = request
            .resume_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);

        // Held before looking for the Pane that shows it, as a typed command holds it, until the
        // session takes prompts in a Pane.
        let reservation = self
            .reserve_session(resume_session_id.as_deref())
            .ok_or_else(|| {
                DaemonError::configuration("this session is starting in another Pane")
            })?;
        // Read apart from the `if let`: a guard taken in its condition lives through the branch,
        // which awaits work that takes `runtimes`, while event processing holding `runtimes`
        // takes `thread_panes`.
        let existing = match &resume_session_id {
            Some(resume_id) => self.thread_panes.lock().await.get(resume_id).copied(),
            None => None,
        };
        if let Some(resume_id) = &resume_session_id
            && let Some(existing_pane_id) = existing
            && let Some((workspace_id, tab_id)) = pane_location(&layout, existing_pane_id)
        {
            drop(reservation);
            let notifications = match request.notifications {
                Some(mode) => {
                    self.api
                        .set_pane_notifications(
                            self.daemon_id,
                            &self.credential,
                            existing_pane_id,
                            mode,
                        )
                        .await?
                        .notifications
                }
                None => layout
                    .pane_notifications
                    .get(&existing_pane_id)
                    .copied()
                    .unwrap_or_default(),
            };
            let mut cursor = None;
            let mut wait = None;
            if has_initial_prompt {
                let sent = self
                    .cli_pane_send(LocalPaneSendRequest {
                        operation_id: Uuid::now_v7(),
                        pane_id: existing_pane_id,
                        text: request.prompt.unwrap_or_default(),
                        images: request.images,
                        force: false,
                        wait: request.wait,
                        timeout_secs: request.timeout_secs,
                    })
                    .await?;
                cursor = Some(sent.cursor);
                wait = sent.wait;
            }
            let settings = self.live_pane_settings(existing_pane_id).await;
            return Ok(LocalPaneOpenResponse {
                workspace_id,
                tab_id,
                pane_id: existing_pane_id,
                url: self.api.pane_url(existing_pane_id),
                provider,
                session_id: resume_id.clone(),
                cwd: request.cwd,
                opened_by: opener,
                notifications,
                settings,
                cursor,
                wait,
            });
        }

        let placement = resolve_open_placement(&request.placement, caller_pane_id, &layout)?;

        let session_settings = settings_to_create_value(&request.settings);
        let pane_id = PaneId::new();
        // From the session's start until its runtime is in place, as every start does, an attach
        // or the Server's inventory waits on this lock instead of finding a published Pane this
        // Daemon does not know or a session no Pane holds yet.
        let publication = self.resume_lock.lock().await;
        // Only failure to start a saved session permits a fresh one. A reservation
        // conflict, an existing Pane's refusal or a publication failure must propagate.
        let start = async |resume| {
            self.start_hosted_session(
                pane_id,
                &provider,
                request.cwd.clone(),
                resume,
                session_settings.clone(),
                request.env.clone(),
            )
            .await
        };
        let resuming = resume_session_id.is_some();
        let session = match start(resume_session_id).await {
            Err(error) if resuming && matches!(on_resume_failure, ResumeFailure::StartFresh) => {
                tracing::warn!(target: "stoa_local::process", %error, %pane_id, "failed to resume job session; starting a fresh session");
                start(None).await?
            }
            result => result?,
        };
        let thread_id = session.session_id.clone();

        let published = match self
            .publish_opened_agent(&DaemonRootAgentPaneOpenRequest {
                operation_id: request.operation_id,
                pane_id,
                provider: provider.clone(),
                provider_session_id: thread_id.clone(),
                placement,
                notifications: request.notifications,
                origin: origin.clone(),
            })
            .await
        {
            Ok(published) => published,
            Err(error) => {
                session.close().await;
                return Err(error);
            }
        };

        if published.pane_id != pane_id {
            drop(publication);
            session.close().await;
            drop(reservation);
            let mut cursor = None;
            let mut wait = None;
            if has_initial_prompt {
                let sent = self
                    .cli_pane_send(LocalPaneSendRequest {
                        operation_id: Uuid::now_v7(),
                        pane_id: published.pane_id,
                        text: request.prompt.unwrap_or_default(),
                        images: request.images,
                        force: false,
                        wait: request.wait,
                        timeout_secs: request.timeout_secs,
                    })
                    .await?;
                cursor = Some(sent.cursor);
                wait = sent.wait;
            }
            let settings = self.live_pane_settings(published.pane_id).await;
            return Ok(LocalPaneOpenResponse {
                workspace_id: published.workspace_id,
                tab_id: published.tab_id,
                pane_id: published.pane_id,
                url: self.api.pane_url(published.pane_id),
                provider,
                session_id: thread_id,
                cwd: request.cwd,
                opened_by: opener,
                notifications: published.notifications,
                settings,
                cursor,
                wait,
            });
        }

        self.insert_runtime(pane_id, provider.clone(), thread_id.clone())
            .await;
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            runtime.cwd = Some(request.cwd.to_string_lossy().into_owned());
            runtime.settings = session_settings;
            runtime.origin = origin;
        }
        self.adopt_hosted_session(pane_id, session, "cli-open")
            .await?;
        self.note_published(pane_id);
        drop(publication);
        // The session now takes prompts in its Pane.
        drop(reservation);
        self.persist_runtime_preferences(pane_id).await?;
        db::save_cli_opened_pane(&self.pool, pane_id, &opener).await?;

        let mut cursor = None;
        let mut wait = None;
        if has_initial_prompt {
            let sent = self
                .cli_pane_send(LocalPaneSendRequest {
                    operation_id: Uuid::now_v7(),
                    pane_id,
                    text: request.prompt.unwrap_or_default(),
                    images: request.images,
                    force: true,
                    wait: request.wait,
                    timeout_secs: request.timeout_secs,
                })
                .await?;
            cursor = Some(sent.cursor);
            wait = sent.wait;
        }
        let settings = self.live_pane_settings(pane_id).await;

        Ok(LocalPaneOpenResponse {
            workspace_id: published.workspace_id,
            tab_id: published.tab_id,
            pane_id: published.pane_id,
            url: self.api.pane_url(published.pane_id),
            provider,
            session_id: thread_id,
            cwd: request.cwd,
            opened_by: opener,
            notifications: published.notifications,
            settings,
            cursor,
            wait,
        })
    }

    async fn live_pane_settings(&self, pane_id: PaneId) -> Option<LocalPaneSettings> {
        let runtimes = self.runtimes.lock().await;
        let settings = runtimes
            .get(&pane_id)
            .and_then(AgentRuntime::reported_agent)
            .map(extract_live_settings)?;
        let empty = settings.model.is_none()
            && settings.mode.is_none()
            && settings.effort.is_none()
            && settings.options.is_empty();
        (!empty).then_some(settings)
    }

    /// Changes model, mode, effort (thinking), provider options (session-only; never calls
    /// `saveNativeSettings`), or Stoa notification delivery mode on an existing Agent Pane.
    pub async fn cli_pane_set(
        &self,
        request: LocalPaneSetRequest,
    ) -> DaemonResult<LocalPaneSetResponse> {
        let mut config = serde_json::Map::new();
        if let Some(model) = request.settings.model.as_deref() {
            config.insert("modelId".into(), json!(model));
        }
        if let Some(mode) = request.settings.mode.as_deref() {
            config.insert("modeId".into(), json!(mode));
        }
        if let Some(effort) = request.settings.effort.as_deref() {
            config.insert("thinkingOptionId".into(), json!(effort));
        }
        if !request.settings.options.is_empty() {
            let options: serde_json::Map<String, Value> = request
                .settings
                .options
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            config.insert("options".into(), Value::Object(options));
        }
        if config.is_empty() && request.notifications.is_none() {
            return Err(DaemonError::configuration(
                "specify at least one of --model, --mode, --effort, --option or --notifications",
            ));
        }
        {
            let runtimes = self.runtimes.lock().await;
            if let Some(runtime) = runtimes.get(&request.pane_id) {
                if runtime.projection_parent.is_some() {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.paneCli.subagentSettings"
                    )));
                }
            } else if !config.is_empty() {
                return Err(unknown_pane());
            }
        }
        let (reported, notice) = if !config.is_empty() {
            let protocol_request = json!({
                "type": "agent.config.apply.request",
                "requestId": Uuid::now_v7().to_string(),
                "agentId": request.pane_id,
                "config": Value::Object(config),
            });
            let result = self
                .call_hosted_session(request.pane_id, "protocol", json!([protocol_request]))
                .await?;
            let notice = check_protocol_accepted(&result, "agent.config.apply.response")?;
            self.record_choice(request.pane_id, &protocol_request, &result)
                .await;
            let reported = result
                .get("snapshot")
                .and_then(|snapshot| snapshot.get("agent"))
                .filter(|agent| !agent.is_null())
                .map(extract_live_settings)
                .unwrap_or_else(|| request.settings.clone());
            (reported, notice)
        } else {
            (LocalPaneSettings::default(), None)
        };
        let notifications = match request.notifications {
            Some(mode) => Some(
                self.api
                    .set_pane_notifications(self.daemon_id, &self.credential, request.pane_id, mode)
                    .await?
                    .notifications,
            ),
            None => None,
        };
        Ok(LocalPaneSetResponse {
            pane_id: request.pane_id,
            settings: reported,
            notifications,
            notice,
        })
    }

    /// Sends a prompt (and optional local image files) to any Agent Pane on this Host.
    /// Rejects busy (`running`) Panes unless `request.force` is set.
    pub async fn cli_pane_send(
        &self,
        request: LocalPaneSendRequest,
    ) -> DaemonResult<LocalPaneSendResponse> {
        let trimmed = request.text.trim();
        if trimmed.is_empty() && request.images.is_empty() {
            return Err(DaemonError::configuration(
                "message text or at least one --image is required",
            ));
        }
        let client_message_id = format!("cli-msg-{}", request.operation_id);
        let (provider, cursor, busy_error) = {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes.get(&request.pane_id).ok_or_else(unknown_pane)?;
            if runtime.projection_parent.is_some() {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.paneCli.subagentSend"
                )));
            }
            if runtime.host_update_required {
                return Err(DaemonError::AgentHostUpdateRequired);
            }
            if runtime.recovering() {
                return Err(DaemonError::AgentRecovering);
            }
            if runtime.history_unavailable() {
                return Err(DaemonError::HistoryUnavailable(
                    runtime
                        .blocked_reason()
                        .unwrap_or_else(|| "Agent history is unavailable".to_owned().into()),
                ));
            }
            let busy_error = if !collect_pending_requests(runtime).is_empty() && !request.force {
                Some("Pane is waiting for user approval or input; resolve it first or pass --force")
            } else if runtime.state == AgentTurnState::Running && !request.force {
                Some("Pane is currently running; wait for it to finish, stop it, or pass --force")
            } else {
                None
            };
            (runtime.provider.clone(), format_cursor(runtime), busy_error)
        };

        // Check for a durable receipt before rejecting on busy/running so a CLI retry after a
        // mid-response Daemon restart returns the original send result instead of double-sending.
        if let Some(existing) =
            db::load_agent_operation(&self.pool, request.pane_id, request.operation_id).await?
        {
            return self
                .resolve_existing_cli_send(request, &client_message_id, cursor, existing)
                .await;
        }
        if let Some(message) = busy_error {
            return Err(DaemonError::remote(message));
        }

        let images = if request.images.is_empty() {
            Vec::new()
        } else {
            let allowed_mimes = self.supported_image_mimes(request.pane_id, &provider).await;
            load_local_images(&request.images, allowed_mimes.as_deref()).await?
        };

        match db::claim_agent_operation(&self.pool, request.pane_id, request.operation_id).await? {
            db::AgentOperationClaim::Claimed => {}
            existing => {
                return self
                    .resolve_existing_cli_send(request, &client_message_id, cursor, existing)
                    .await;
            }
        }

        let mut payload = json!({ "text": request.text });
        if !images.is_empty() {
            payload["images"] = Value::Array(images);
        }
        if let Err(error) = self
            .call_hosted_session(
                request.pane_id,
                "send",
                json!([payload, client_message_id, "interrupt"]),
            )
            .await
        {
            let _ = db::finish_agent_operation(
                &self.pool,
                request.pane_id,
                request.operation_id,
                false,
                &error.to_string(),
                None,
            )
            .await;
            return Err(error);
        }
        let _ = db::finish_agent_operation(
            &self.pool,
            request.pane_id,
            request.operation_id,
            true,
            &format!("accepted:{cursor}"),
            None,
        )
        .await;

        let wait = if request.wait {
            Some(
                self.cli_pane_wait(LocalPaneWaitRequest {
                    pane_id: request.pane_id,
                    pane_ids: Vec::new(),
                    since: Some(cursor.clone()),
                    since_by_pane: BTreeMap::new(),
                    timeout_secs: request.timeout_secs,
                })
                .await?,
            )
        } else {
            None
        };
        Ok(LocalPaneSendResponse {
            pane_id: request.pane_id,
            operation_id: request.operation_id,
            cursor,
            wait,
        })
    }

    async fn resolve_existing_cli_send(
        &self,
        request: LocalPaneSendRequest,
        client_message_id: &str,
        fallback_cursor: String,
        claim: db::AgentOperationClaim,
    ) -> DaemonResult<LocalPaneSendResponse> {
        let cursor = match claim {
            db::AgentOperationClaim::Completed {
                accepted: true,
                code,
                ..
            } => code
                .strip_prefix("accepted:")
                .map(str::to_owned)
                .unwrap_or(fallback_cursor),
            db::AgentOperationClaim::Completed {
                accepted: false,
                code,
                ..
            } => return Err(DaemonError::remote(code)),
            db::AgentOperationClaim::OutcomeUnknown => {
                if self
                    .pane_has_client_message(request.pane_id, client_message_id)
                    .await
                {
                    let _ = db::finish_agent_operation(
                        &self.pool,
                        request.pane_id,
                        request.operation_id,
                        true,
                        &format!("accepted:{fallback_cursor}"),
                        None,
                    )
                    .await;
                    fallback_cursor
                } else {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.paneCli.sendUnknown"
                    )));
                }
            }
            db::AgentOperationClaim::Claimed => fallback_cursor,
        };
        let wait = if request.wait {
            Some(
                self.cli_pane_wait(LocalPaneWaitRequest {
                    pane_id: request.pane_id,
                    pane_ids: Vec::new(),
                    since: Some(cursor.clone()),
                    since_by_pane: BTreeMap::new(),
                    timeout_secs: request.timeout_secs,
                })
                .await?,
            )
        } else {
            None
        };
        Ok(LocalPaneSendResponse {
            pane_id: request.pane_id,
            operation_id: request.operation_id,
            cursor,
            wait,
        })
    }

    async fn pane_has_client_message(&self, pane_id: PaneId, client_message_id: &str) -> bool {
        {
            let runtimes = self.runtimes.lock().await;
            if let Some(runtime) = runtimes.get(&pane_id)
                && runtime.items.contains_key(client_message_id)
            {
                return true;
            }
        }
        let Ok(page) = self
            .call_hosted_session(pane_id, "history", json!([{"limit": 0}]))
            .await
        else {
            return false;
        };
        page["rows"].as_array().into_iter().flatten().any(|row| {
            row["messageId"].as_str() == Some(client_message_id)
                || row["item"]["messageId"].as_str() == Some(client_message_id)
                || row["item"]["clientMessageId"].as_str() == Some(client_message_id)
        })
    }

    async fn supported_image_mimes(&self, pane_id: PaneId, provider: &str) -> Option<Vec<String>> {
        if let Ok(catalog) = self
            .call_hosted_session(pane_id, "catalog", json!([]))
            .await
            && let Some(mimes) = catalog["imageMimeTypes"].as_array()
        {
            let list: Vec<String> = mimes
                .iter()
                .filter_map(|value| value.as_str().map(str::to_owned))
                .collect();
            return Some(list);
        }
        match provider {
            "codex" => Some(vec![
                "image/png".into(),
                "image/jpeg".into(),
                "image/gif".into(),
                "image/webp".into(),
                "image/tiff".into(),
            ]),
            "claude" => Some(vec![
                "image/png".into(),
                "image/jpeg".into(),
                "image/gif".into(),
                "image/webp".into(),
            ]),
            _ => None,
        }
    }

    /// Waits without polling until any target Pane completes its turn, requests approval/input
    /// from the user, finishes with background tasks, fails/aborts/becomes unavailable, or times
    /// out.
    pub async fn cli_pane_wait(
        &self,
        request: LocalPaneWaitRequest,
    ) -> DaemonResult<LocalPaneWaitResponse> {
        let mut targets: Vec<(PaneId, Option<WaitCursor>)> = Vec::new();
        let mut seen = HashSet::new();
        for pane_id in std::iter::once(request.pane_id).chain(request.pane_ids.iter().copied()) {
            if !seen.insert(pane_id) {
                continue;
            }
            let raw_since = request
                .since_by_pane
                .get(&pane_id)
                .map(String::as_str)
                .or_else(|| {
                    (pane_id == request.pane_id)
                        .then_some(request.since.as_deref())
                        .flatten()
                });
            let parsed_since = match raw_since {
                Some(raw) => Some(parse_cursor(raw)?),
                None => None,
            };
            targets.push((pane_id, parsed_since));
        }
        {
            let runtimes = self.runtimes.lock().await;
            for (pane_id, _) in &targets {
                if !runtimes.contains_key(pane_id) {
                    return Err(unknown_pane());
                }
            }
        }
        let timeout_secs = request.timeout_secs.unwrap_or(DEFAULT_WAIT_TIMEOUT_SECS);
        let deadline = (timeout_secs > 0)
            .then(|| tokio::time::Instant::now() + Duration::from_secs(timeout_secs));
        let mut rx = self.events.subscribe();

        loop {
            for (pane_id, since) in &targets {
                if let Some(mut ready) = self.evaluate_wait(*pane_id, *since).await? {
                    if matches!(
                        ready.status,
                        LocalPaneWaitStatus::Completed | LocalPaneWaitStatus::BackgroundTasks
                    ) && ready.last_message.is_none()
                    {
                        ready.last_message = self.latest_assistant_message(*pane_id).await;
                    }
                    self.populate_wait_location(&mut ready).await;
                    return Ok(ready);
                }
            }
            match deadline {
                Some(deadline) => {
                    tokio::select! {
                        event = rx.recv() => {
                            match event {
                                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                                Err(broadcast::error::RecvError::Closed) => {
                                    return Err(DaemonError::remote("Daemon event stream closed"));
                                }
                            }
                        }
                        () = tokio::time::sleep_until(deadline) => {
                            let (cursor, provider) = {
                                let runtimes = self.runtimes.lock().await;
                                runtimes
                                    .get(&request.pane_id)
                                    .map(|runtime| (format_cursor(runtime), Some(runtime.provider.clone())))
                                    .unwrap_or_default()
                            };
                            let mut response = LocalPaneWaitResponse {
                                pane_id: request.pane_id,
                                workspace_id: None,
                                workspace_title: None,
                                tab_id: None,
                                tab_title: None,
                                pane_title: None,
                                provider,
                                status: LocalPaneWaitStatus::Timeout,
                                cursor,
                                turn_id: None,
                                last_message: None,
                                pending_requests: Vec::new(),
                                background_tasks: Vec::new(),
                                reason: Some(format!("timed out after {timeout_secs}s")),
                            };
                            self.populate_wait_location(&mut response).await;
                            return Ok(response);
                        }
                    }
                }
                None => match rx.recv().await {
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err(DaemonError::remote("Daemon event stream closed"));
                    }
                },
            }
        }
    }

    async fn populate_wait_location(&self, response: &mut LocalPaneWaitResponse) {
        let Ok(layout) = self.daemon_layout().await else {
            return;
        };
        let Some(tab) = layout
            .tabs
            .iter()
            .find(|tab| tab.panes.contains_key(&response.pane_id))
        else {
            return;
        };
        let identities: HashMap<Uuid, &IdentityView> = layout
            .identities
            .iter()
            .map(|identity| (identity.id, identity))
            .collect();
        response.workspace_id = Some(tab.workspace_id);
        response.tab_id = Some(tab.id);
        if let Some(workspace) = layout.workspaces.iter().find(|w| w.id == tab.workspace_id) {
            response.workspace_title = Some(display_title(
                identities.get(&workspace.id.as_uuid()).copied(),
                workspace.name.as_str(),
            ));
        }
        response.tab_title = Some(display_title(
            identities.get(&tab.id.as_uuid()).copied(),
            tab.name.as_str(),
        ));
        if let Some(pane) = tab.panes.get(&response.pane_id) {
            let fallback = match &pane.content {
                PaneContent::RootAgent { provider, .. } => {
                    if response.provider.is_none() {
                        response.provider = Some(provider.clone());
                    }
                    provider.as_str()
                }
                _ => "Pane",
            };
            response.pane_title = Some(display_title(
                identities.get(&pane.id.as_uuid()).copied(),
                fallback,
            ));
        }
    }

    async fn evaluate_wait(
        &self,
        pane_id: PaneId,
        since: Option<WaitCursor>,
    ) -> DaemonResult<Option<LocalPaneWaitResponse>> {
        let runtimes = self.runtimes.lock().await;
        let runtime = runtimes.get(&pane_id).ok_or_else(unknown_pane)?;
        let cursor = format_cursor(runtime);
        let provider = Some(runtime.provider.clone());
        let pending = collect_pending_requests(runtime);
        if !pending.is_empty() {
            return Ok(Some(LocalPaneWaitResponse {
                pane_id,
                workspace_id: None,
                workspace_title: None,
                tab_id: None,
                tab_title: None,
                pane_title: None,
                provider,
                status: LocalPaneWaitStatus::WaitingApproval,
                cursor,
                turn_id: runtime.turn_id.clone(),
                last_message: None,
                pending_requests: pending,
                background_tasks: runtime.background_tasks.clone(),
                reason: None,
            }));
        }
        if runtime.history_unavailable() || runtime.state == AgentTurnState::Unavailable {
            return Ok(Some(LocalPaneWaitResponse {
                pane_id,
                workspace_id: None,
                workspace_title: None,
                tab_id: None,
                tab_title: None,
                pane_title: None,
                provider,
                status: LocalPaneWaitStatus::Unavailable,
                cursor,
                turn_id: runtime.turn_id.clone(),
                last_message: None,
                pending_requests: Vec::new(),
                background_tasks: Vec::new(),
                reason: runtime.blocked_reason().map(|reason| reason.to_string()),
            }));
        }
        if runtime.state == AgentTurnState::Running || runtime.recovering() {
            return Ok(None);
        }
        if since.is_some_and(|since| runtime.completed_turns <= since.completed_turns) {
            return Ok(None);
        }
        let status = match runtime.last_outcome {
            Some(AgentTurnState::Failed) => LocalPaneWaitStatus::Failed,
            Some(AgentTurnState::Interrupted) => LocalPaneWaitStatus::Aborted,
            _ if !runtime.background_tasks.is_empty() => LocalPaneWaitStatus::BackgroundTasks,
            _ => LocalPaneWaitStatus::Completed,
        };
        let turn_id = runtime
            .last_outcome_turn_id
            .clone()
            .or_else(|| runtime.turn_id.clone());
        let last_message = latest_runtime_answer(runtime, turn_id.as_deref());
        let reason = (status == LocalPaneWaitStatus::Failed)
            .then(|| last_error_from_runtime(runtime))
            .flatten();
        Ok(Some(LocalPaneWaitResponse {
            pane_id,
            workspace_id: None,
            workspace_title: None,
            tab_id: None,
            tab_title: None,
            pane_title: None,
            provider,
            status,
            cursor,
            turn_id,
            last_message,
            pending_requests: Vec::new(),
            background_tasks: runtime.background_tasks.clone(),
            reason,
        }))
    }

    async fn latest_assistant_message(&self, pane_id: PaneId) -> Option<String> {
        let page = self
            .call_hosted_session(pane_id, "history", json!([{"limit": 0}]))
            .await
            .ok()?;
        let rows = page["rows"].as_array()?;
        let turns = group_history_turns(rows, false);
        let last_turn = turns.last()?;
        let parts: Vec<&str> = last_turn
            .entries
            .iter()
            .filter(|entry| entry.kind == "assistant")
            .filter_map(|entry| entry.text.as_deref())
            .filter(|text| !text.trim().is_empty())
            .collect();
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    }

    /// Reads conversation turns directly from the Agent Host's authoritative timeline.
    pub async fn cli_pane_read(
        &self,
        request: LocalPaneReadRequest,
    ) -> DaemonResult<LocalPaneReadResponse> {
        let (provider, status, pending_requests) = {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes.get(&request.pane_id).ok_or_else(unknown_pane)?;
            (
                runtime.provider.clone(),
                compute_pane_status(runtime),
                collect_pending_requests(runtime),
            )
        };
        let page = self
            .call_hosted_session(request.pane_id, "history", json!([{"limit": 0}]))
            .await?;
        let rows = page["rows"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let mut all_turns = group_history_turns(rows, request.include_tools);
        let total_turns = all_turns.len();
        let mut selected = if request.all {
            all_turns
        } else {
            let count = request.turns.unwrap_or(1).max(1);
            let start = all_turns.len().saturating_sub(count);
            all_turns.split_off(start)
        };
        let truncated = match request.max_chars {
            Some(limit) if limit > 0 => truncate_turns(&mut selected, limit),
            _ => false,
        };
        Ok(LocalPaneReadResponse {
            pane_id: request.pane_id,
            provider,
            status,
            total_turns,
            turns: selected,
            pending_requests,
            truncated,
        })
    }

    pub async fn cli_pane_mark_read(
        &self,
        peer_pid: Option<u32>,
        terminal_pane_id: Option<PaneId>,
        pane_id: PaneId,
        turn_id: &str,
    ) -> DaemonResult<()> {
        let layout = self.daemon_layout().await?;
        let caller = self
            .resolve_caller_pane(peer_pid, terminal_pane_id, &layout)
            .await;
        let opener = db::load_cli_pane_opener(&self.pool, pane_id).await?;
        let expected = cli_opener(caller);
        if opener.as_deref() != Some(expected.as_str()) {
            return Err(DaemonError::configuration(
                "--mark-read requires a Pane opened by this caller",
            ));
        }
        {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes.get(&pane_id).ok_or_else(unknown_pane)?;
            if compute_pane_status(runtime) != LocalPaneStatus::Idle
                || runtime.last_outcome != Some(AgentTurnState::Completed)
                || runtime.last_outcome_turn_id.as_deref() != Some(turn_id)
            {
                return Ok(());
            }
        }
        self.api
            .mark_pane_read(
                self.daemon_id,
                &self.credential,
                pane_id,
                &stoa_protocol::DaemonPaneReadRequest {
                    opener: caller,
                    turn_id: turn_id.to_owned(),
                },
            )
            .await
    }

    /// Interrupts the active turn of an Agent Pane.
    pub async fn cli_pane_stop(
        &self,
        request: LocalPaneStopRequest,
    ) -> DaemonResult<LocalPaneStopResponse> {
        {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes.get(&request.pane_id).ok_or_else(unknown_pane)?;
            if runtime.projection_parent.is_some() {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.paneCli.subagentStop"
                )));
            }
        }
        let cancel = json!({
            "type": "cancel_agent_request",
            "requestId": Uuid::now_v7().to_string(),
            "agentId": request.pane_id,
        });
        let result = self
            .call_hosted_session(request.pane_id, "protocol", json!([cancel]))
            .await?;
        check_protocol_error(&result)?;
        Ok(LocalPaneStopResponse {
            pane_id: request.pane_id,
            stopped: true,
        })
    }

    /// Closes a Pane opened by this calling session (or by external CLI when called outside
    /// Stoa). Refuses running Panes unless `request.force` is set.
    pub async fn cli_pane_close(
        self: &Arc<Self>,
        peer_pid: Option<u32>,
        request: LocalPaneCloseRequest,
    ) -> DaemonResult<LocalPaneCloseResponse> {
        let layout = self.daemon_layout().await?;
        let caller_pane_id = self
            .resolve_caller_pane(peer_pid, request.terminal_pane_id, &layout)
            .await;
        let opener = db::load_cli_pane_opener(&self.pool, request.pane_id).await?;
        if opener.as_deref() != Some(cli_opener(caller_pane_id).as_str()) {
            return Err(DaemonError::said(if caller_pane_id.is_some() {
                stoa_protocol::agent_text!("daemonAgents.paneCli.closeOwnOnly")
            } else {
                stoa_protocol::agent_text!("daemonAgents.paneCli.closeExternalOnly")
            }));
        }
        enum CloseBlock {
            Running,
            WaitingApproval,
            BackgroundTasks,
        }
        let block = {
            let runtimes = self.runtimes.lock().await;
            runtimes.get(&request.pane_id).and_then(|runtime| {
                if !collect_pending_requests(runtime).is_empty() {
                    Some(CloseBlock::WaitingApproval)
                } else if runtime.state == AgentTurnState::Running {
                    Some(CloseBlock::Running)
                } else if !runtime.background_tasks.is_empty() {
                    Some(CloseBlock::BackgroundTasks)
                } else {
                    None
                }
            })
        };
        if let Some(block) = block {
            if !request.force {
                let message = match block {
                    CloseBlock::Running => {
                        "Pane is currently running; stop it first or pass --force"
                    }
                    CloseBlock::WaitingApproval => {
                        "Pane is waiting for user approval or input; resolve it or pass --force"
                    }
                    CloseBlock::BackgroundTasks => {
                        "Pane has active background tasks; wait for them or pass --force"
                    }
                };
                return Err(DaemonError::remote(message));
            }
            if matches!(block, CloseBlock::Running | CloseBlock::WaitingApproval) {
                let _ = self
                    .cli_pane_stop(LocalPaneStopRequest {
                        pane_id: request.pane_id,
                    })
                    .await;
            }
        }
        let stored = self
            .closed_cli_summary(&layout, request.pane_id, request.operation_id)
            .await?;
        let response = self
            .api
            .close_pane(self.daemon_id, &self.credential, request.pane_id, &stored)
            .await?;
        self.close(request.pane_id).await;
        let _ = db::delete_cli_opened_pane(&self.pool, request.pane_id).await;
        Ok(LocalPaneCloseResponse {
            pane_id: response.pane_id,
            closed: response.closed,
        })
    }

    async fn closed_cli_summary(
        &self,
        layout: &DaemonLayoutResponse,
        pane: PaneId,
        operation_id: Uuid,
    ) -> DaemonResult<stoa_protocol::StoredDaemonClose> {
        let (workspace_id, tab_id) = pane_location(layout, pane).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.paneCli.paneNotFound"
            ))
        })?;
        let workspace = layout
            .workspaces
            .iter()
            .find(|value| value.id == workspace_id)
            .ok_or_else(|| DaemonError::configuration("Pane Workspace unavailable"))?;
        let tab = layout
            .tabs
            .iter()
            .find(|value| value.id == tab_id)
            .ok_or_else(|| DaemonError::configuration("Pane Tab unavailable"))?;
        let title = |id, fallback| {
            display_title(
                layout.identities.iter().find(|identity| identity.id == id),
                fallback,
            )
        };
        let description = |id| {
            layout
                .identities
                .iter()
                .find(|identity| identity.id == id)
                .and_then(|identity| identity.description.clone())
        };
        let root_name = title(pane.as_uuid(), "Agent");
        let provider = tab.panes.get(&pane).and_then(|entry| match &entry.content {
            PaneContent::RootAgent { provider, .. } => Some(provider.clone()),
            _ => None,
        });
        let children = tab.panes.values().filter_map(|entry| {
            matches!(entry.content, PaneContent::SubagentProjection { parent_pane_id, .. } if parent_pane_id == pane).then_some(entry.id)
        }).collect::<Vec<_>>();
        let mut ids = vec![pane];
        ids.extend(children.iter().copied());
        let directories = self.recovery_contexts(&ids).await;
        let (generation, key) = self
            .relay_key()
            .active
            .ok_or_else(|| DaemonError::configuration("Host key unavailable for closed Pane"))?;
        let mut contexts = BTreeMap::new();
        for (&pane, cwd) in &directories {
            contexts.insert(
                pane,
                crate::e2e::seal_value(&key, self.daemon_id, generation, "pane.recoveryCwd", cwd)
                    .map_err(|error| DaemonError::configuration(error.to_string()))?,
            );
        }
        let summary = stoa_protocol::ClosedItemSummary {
            id: operation_id.to_string(),
            daemon_id: self.daemon_id,
            kind: stoa_protocol::ClosedItemKind::Pane,
            name: root_name,
            workspace_name: title(workspace.id.as_uuid(), workspace.name.as_str()),
            host_name: None,
            tab_name: Some(title(tab.id.as_uuid(), tab.name.as_str())),
            tab_count: 1,
            pane_count: ids.len() as i64,
            pane: Some(stoa_protocol::ClosedPaneSummary {
                kind: stoa_protocol::ClosedPaneKind::Agent,
                provider,
            }),
            description: description(pane.as_uuid()),
            parts: children
                .into_iter()
                .map(|id| stoa_protocol::ClosedPartSummary {
                    name: title(id.as_uuid(), "Subagent"),
                    description: description(id.as_uuid()),
                })
                .collect(),
            paths: directories.into_values().collect(),
            closed_at: String::new(),
        };
        let summary =
            crate::e2e::seal_value(&key, self.daemon_id, generation, "closed.summary", &summary)
                .map_err(|error| DaemonError::configuration(error.to_string()))?;
        Ok(stoa_protocol::StoredDaemonClose {
            operation_id,
            summary,
            contexts,
        })
    }

    /// Runtime snapshot helper for the Host job engine.
    pub(crate) async fn job_pane_info(&self, pane_id: PaneId) -> Option<JobPaneInfo> {
        let runtimes = self.runtimes.lock().await;
        let runtime = runtimes.get(&pane_id)?;
        Some(JobPaneInfo {
            provider: runtime.provider.clone(),
            provider_session_id: (!runtime.thread_id.is_empty()
                && !runtime
                    .thread_id
                    .starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX))
            .then(|| runtime.thread_id.clone()),
            cwd: runtime.cwd.clone(),
            status: compute_pane_status(runtime),
            last_outcome: runtime.last_outcome,
            completed_turns: runtime.completed_turns,
            waiting_approval: !collect_pending_requests(runtime).is_empty(),
        })
    }

    /// The Workspace that holds a Pane now; a Tab can move to another Workspace of the Host.
    pub(crate) async fn pane_workspace_id(
        &self,
        pane_id: PaneId,
    ) -> DaemonResult<Option<WorkspaceId>> {
        Ok(pane_workspace(&self.daemon_layout().await?, pane_id))
    }

    pub(crate) async fn daemon_layout(&self) -> DaemonResult<DaemonLayoutResponse> {
        let stored = self
            .api
            .daemon_layout(self.daemon_id, &self.credential)
            .await?;
        Ok(DaemonLayoutResponse {
            workspaces: stored
                .layout
                .workspaces
                .into_iter()
                .map(|entry| self.open_workspace(entry))
                .collect::<DaemonResult<_>>()?,
            tabs: stored
                .layout
                .tabs
                .into_iter()
                .map(|entry| self.open_tab(entry))
                .collect::<DaemonResult<_>>()?,
            identities: stored
                .identities
                .into_iter()
                .map(|entry| self.open_identity(entry))
                .collect::<DaemonResult<_>>()?,
            pane_notifications: stored.pane_notifications,
        })
    }

    pub(crate) async fn resolve_caller_pane_for_cli(
        &self,
        peer_pid: Option<u32>,
        terminal_pane_id: Option<PaneId>,
    ) -> Option<PaneId> {
        let layout = self.daemon_layout().await.ok()?;
        self.resolve_caller_pane(peer_pid, terminal_pane_id, &layout)
            .await
    }
}

#[derive(Clone, Debug)]
pub(crate) struct JobPaneInfo {
    pub provider: String,
    pub provider_session_id: Option<String>,
    pub cwd: Option<String>,
    pub status: LocalPaneStatus,
    pub last_outcome: Option<AgentTurnState>,
    pub completed_turns: u64,
    pub waiting_approval: bool,
}

/// What `pane wait --since` compares from a cursor (`format_cursor`): the Pane's completed turns,
/// which persist across Daemon restarts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct WaitCursor {
    completed_turns: u64,
}

fn format_cursor(runtime: &AgentRuntime) -> String {
    format!(
        "v2:{}:{}:{}",
        runtime.epoch, runtime.sequence, runtime.completed_turns
    )
}

fn parse_cursor(raw: &str) -> DaemonResult<WaitCursor> {
    let parts: Vec<&str> = raw.split(':').collect();
    let ["v2", epoch_raw, seq_raw, turns_raw] = parts.as_slice() else {
        return Err(DaemonError::configuration(format!(
            "invalid wait cursor: {raw}"
        )));
    };
    Uuid::parse_str(epoch_raw)
        .map_err(|_| DaemonError::configuration(format!("invalid wait cursor epoch: {raw}")))?;
    seq_raw
        .parse::<u64>()
        .map_err(|_| DaemonError::configuration(format!("invalid wait cursor sequence: {raw}")))?;
    let completed_turns = turns_raw
        .parse()
        .map_err(|_| DaemonError::configuration(format!("invalid wait cursor turn: {raw}")))?;
    Ok(WaitCursor { completed_turns })
}

pub(crate) fn parse_cursor_completed_turns(raw: &str) -> Option<u64> {
    parse_cursor(raw).ok().map(|cursor| cursor.completed_turns)
}

fn parse_agent_info(
    id: String,
    label: String,
    enabled: bool,
    available: bool,
    error: Option<String>,
    cwd: PathBuf,
    catalog: &Value,
) -> LocalAgentInfoResponse {
    let default_mode_id = catalog["defaultModeId"].as_str().map(str::to_owned);
    let models = catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let model_id = model["id"].as_str()?.to_owned();
            let model_label = model["label"].as_str().unwrap_or(&model_id).to_owned();
            let thinking_options = model["thinkingOptions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|opt| {
                    let id = opt["id"].as_str()?.to_owned();
                    let label = opt["label"].as_str().unwrap_or(&id).to_owned();
                    let description = opt["description"].as_str().map(str::to_owned);
                    Some(LocalAgentChoiceOption {
                        id,
                        label,
                        description,
                    })
                })
                .collect();
            Some(LocalAgentModelInfo {
                id: model_id,
                label: model_label,
                is_default: model["isDefault"].as_bool().unwrap_or(false),
                thinking_options,
                default_thinking_option_id: model["defaultThinkingOptionId"]
                    .as_str()
                    .map(str::to_owned),
            })
        })
        .collect();
    let modes = catalog["modes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|mode| {
            let id = mode["id"].as_str()?.to_owned();
            let label = mode["label"].as_str().unwrap_or(&id).to_owned();
            let description = mode["description"].as_str().map(str::to_owned);
            Some(LocalAgentChoiceOption {
                id,
                label,
                description,
            })
        })
        .collect();
    let current_options = catalog["options"].as_object();
    let options = catalog["controls"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|control| {
            let id = control["id"].as_str()?.to_owned();
            let label = control["label"].as_str().unwrap_or(&id).to_owned();
            let kind = control["kind"]
                .as_str()
                .or_else(|| control["type"].as_str())
                .unwrap_or("string")
                .to_owned();
            let choices = control["options"]
                .as_array()
                .or_else(|| control["choices"].as_array())
                .into_iter()
                .flatten()
                .filter_map(|choice| {
                    let cid = choice["id"]
                        .as_str()
                        .or_else(|| choice["value"].as_str())?
                        .to_owned();
                    let clabel = choice["label"].as_str().unwrap_or(&cid).to_owned();
                    let description = choice["description"].as_str().map(str::to_owned);
                    Some(LocalAgentChoiceOption {
                        id: cid,
                        label: clabel,
                        description,
                    })
                })
                .collect();
            let default_value = control
                .get("defaultValue")
                .or_else(|| control.get("default"))
                .filter(|v| !v.is_null())
                .cloned();
            let current_value = current_options
                .and_then(|map| map.get(&id))
                .or_else(|| control.get("value"))
                .filter(|v| !v.is_null())
                .cloned();
            Some(LocalAgentOptionInfo {
                id,
                label,
                kind,
                choices,
                default_value,
                current_value,
            })
        })
        .collect();
    let image_mime_types = catalog["imageMimeTypes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| value.as_str().map(str::to_owned))
        .collect();
    LocalAgentInfoResponse {
        id,
        label,
        enabled,
        available,
        error,
        cwd,
        default_mode_id,
        models,
        modes,
        options,
        image_mime_types,
    }
}

fn resolve_open_placement(
    placement: &LocalPaneOpenPlacement,
    caller_pane_id: Option<PaneId>,
    layout: &DaemonLayoutResponse,
) -> DaemonResult<DaemonAgentPanePlacement> {
    match placement {
        LocalPaneOpenPlacement::Auto => match caller_pane_id {
            Some(caller) => {
                let workspace_id = pane_workspace(layout, caller).ok_or_else(|| {
                    DaemonError::configuration("could not find caller Pane's Workspace")
                })?;
                Ok(DaemonAgentPanePlacement::NewTab { workspace_id })
            }
            None => Ok(DaemonAgentPanePlacement::NewWorkspace { name: None }),
        },
        LocalPaneOpenPlacement::NewWorkspace { name } => {
            let name = name
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| {
                    stoa_domain::Name::new(value).map_err(|error| {
                        DaemonError::configuration(format!("invalid workspace name: {error}"))
                    })
                })
                .transpose()?;
            Ok(DaemonAgentPanePlacement::NewWorkspace { name })
        }
        LocalPaneOpenPlacement::NewTab {
            workspace_id: Some(workspace_id),
            ..
        } => Ok(DaemonAgentPanePlacement::NewTab {
            workspace_id: *workspace_id,
        }),
        LocalPaneOpenPlacement::NewTab {
            workspace_id: None,
            workspace_name: Some(target_name),
        } => {
            let trimmed = target_name.trim();
            if trimmed.is_empty() {
                return Err(DaemonError::configuration("workspace name cannot be empty"));
            }
            if let Some(workspace_id) = find_workspace_by_name(layout, trimmed) {
                Ok(DaemonAgentPanePlacement::NewTab { workspace_id })
            } else {
                let name = stoa_domain::Name::new(trimmed).map_err(|error| {
                    DaemonError::configuration(format!("invalid workspace name: {error}"))
                })?;
                Ok(DaemonAgentPanePlacement::NewWorkspace { name: Some(name) })
            }
        }
        LocalPaneOpenPlacement::NewTab {
            workspace_id: None,
            workspace_name: None,
        } => {
            let caller = caller_pane_id.ok_or_else(|| {
                DaemonError::configuration(
                    "--new-tab outside Stoa requires --workspace <workspace-id> or --workspace-name <name>",
                )
            })?;
            let workspace_id = pane_workspace(layout, caller).ok_or_else(|| {
                DaemonError::configuration("could not find caller Pane's Workspace")
            })?;
            Ok(DaemonAgentPanePlacement::NewTab { workspace_id })
        }
        LocalPaneOpenPlacement::Beside { pane_id } => {
            Ok(DaemonAgentPanePlacement::Beside { pane_id: *pane_id })
        }
        LocalPaneOpenPlacement::Below { pane_id } => {
            Ok(DaemonAgentPanePlacement::Below { pane_id: *pane_id })
        }
        LocalPaneOpenPlacement::BesideSelf => {
            let caller = caller_pane_id.ok_or_else(|| {
                DaemonError::configuration("--beside self requires running inside a Stoa Pane")
            })?;
            Ok(DaemonAgentPanePlacement::Beside { pane_id: caller })
        }
        LocalPaneOpenPlacement::BelowSelf => {
            let caller = caller_pane_id.ok_or_else(|| {
                DaemonError::configuration("--below self requires running inside a Stoa Pane")
            })?;
            Ok(DaemonAgentPanePlacement::Below { pane_id: caller })
        }
        LocalPaneOpenPlacement::InTab { tab_id } => {
            Ok(DaemonAgentPanePlacement::InTab { tab_id: *tab_id })
        }
    }
}

fn find_workspace_by_name(layout: &DaemonLayoutResponse, target: &str) -> Option<WorkspaceId> {
    let identities: HashMap<Uuid, &IdentityView> = layout
        .identities
        .iter()
        .map(|identity| (identity.id, identity))
        .collect();
    layout.workspaces.iter().find_map(|workspace| {
        let title = display_title(
            identities.get(&workspace.id.as_uuid()).copied(),
            workspace.name.as_str(),
        );
        (title.eq_ignore_ascii_case(target) || workspace.name.as_str().eq_ignore_ascii_case(target))
            .then_some(workspace.id)
    })
}

fn pane_location(layout: &DaemonLayoutResponse, pane_id: PaneId) -> Option<(WorkspaceId, TabId)> {
    layout
        .tabs
        .iter()
        .find(|tab| tab.panes.contains_key(&pane_id))
        .map(|tab| (tab.workspace_id, tab.id))
}

fn pane_workspace(layout: &DaemonLayoutResponse, pane_id: PaneId) -> Option<WorkspaceId> {
    pane_location(layout, pane_id).map(|(workspace_id, _)| workspace_id)
}

fn layout_leaf_order(node: &stoa_domain::LayoutNode) -> Vec<PaneId> {
    let mut leaves = Vec::new();
    collect_leaves(node, &mut leaves);
    leaves
}

fn collect_leaves(node: &stoa_domain::LayoutNode, out: &mut Vec<PaneId>) {
    match node {
        stoa_domain::LayoutNode::Leaf { pane_id } => out.push(*pane_id),
        stoa_domain::LayoutNode::Split { first, second, .. } => {
            collect_leaves(first, out);
            collect_leaves(second, out);
        }
    }
}

fn display_title(identity: Option<&IdentityView>, fallback: &str) -> String {
    identity
        .and_then(|id| {
            id.manual_title
                .as_deref()
                .or(id.native_title.as_deref())
                .or(id.title.as_deref())
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .to_owned()
}

struct RuntimeSummarySnapshot {
    provider: String,
    thread_id: String,
    cwd: Option<String>,
    status: LocalPaneStatus,
    last_outcome: Option<String>,
    last_preview: Option<String>,
    pending_requests: usize,
    background_tasks: usize,
    settings: Option<LocalPaneSettings>,
}

impl RuntimeSummarySnapshot {
    fn from_runtime(runtime: &AgentRuntime) -> Self {
        let status = compute_pane_status(runtime);
        let last_outcome = runtime.last_outcome.map(|state| match state {
            AgentTurnState::Completed => "completed".into(),
            AgentTurnState::Failed => "failed".into(),
            AgentTurnState::Interrupted => "aborted".into(),
            AgentTurnState::Running => "running".into(),
            AgentTurnState::Recovering => "recovering".into(),
            AgentTurnState::Unavailable => "unavailable".into(),
            AgentTurnState::Idle => "idle".into(),
        });
        let last_preview = latest_runtime_answer(
            runtime,
            runtime
                .last_outcome_turn_id
                .as_deref()
                .or(runtime.turn_id.as_deref()),
        )
        .or_else(|| {
            runtime
                .attention
                .as_ref()
                .and_then(|attention| attention.preview.clone())
        })
        .map(|text| truncate_preview(&text, 160));
        let settings = runtime.reported_agent().map(extract_live_settings);
        Self {
            provider: runtime.provider.clone(),
            thread_id: runtime.thread_id.clone(),
            cwd: runtime.cwd.clone(),
            status,
            last_outcome,
            last_preview,
            pending_requests: runtime.pending.len(),
            background_tasks: runtime.background_tasks.len(),
            settings,
        }
    }
}

fn compute_pane_status(runtime: &AgentRuntime) -> LocalPaneStatus {
    if !runtime.pending.is_empty() {
        LocalPaneStatus::WaitingApproval
    } else if runtime.recovering() {
        LocalPaneStatus::Recovering
    } else if runtime.history_unavailable() || runtime.state == AgentTurnState::Unavailable {
        LocalPaneStatus::Unavailable
    } else if runtime.state == AgentTurnState::Running {
        LocalPaneStatus::Running
    } else if !runtime.background_tasks.is_empty() {
        LocalPaneStatus::BackgroundTasks
    } else if runtime.last_outcome == Some(AgentTurnState::Failed) {
        LocalPaneStatus::Error
    } else {
        LocalPaneStatus::Idle
    }
}

fn build_pane_summary(
    pane: &stoa_domain::Pane,
    identity: Option<&IdentityView>,
    runtime: Option<&RuntimeSummarySnapshot>,
    caller_pane_id: Option<PaneId>,
    opened_by: Option<String>,
    notification_mode: Option<stoa_protocol::AgentNotificationMode>,
    url: Option<String>,
) -> LocalPaneSummary {
    let (kind, default_title, content_provider, content_session, content_cwd) = match &pane.content
    {
        PaneContent::Terminal => ("terminal", "Terminal".to_owned(), None, None, None),
        PaneContent::Git { path } => ("git", "Git".to_owned(), None, None, Some(path.clone())),
        PaneContent::Browser { .. } => ("browser", "Browser".to_owned(), None, None, None),
        PaneContent::RootAgent {
            provider,
            provider_session_id,
            ..
        } => (
            "agent",
            provider.clone(),
            Some(provider.clone()),
            provider_session_id.clone(),
            None,
        ),
        PaneContent::SubagentProjection {
            provider,
            provider_subagent_id,
            ..
        } => (
            "subagent",
            format!("{provider} subagent"),
            Some(provider.clone()),
            Some(provider_subagent_id.clone()),
            None,
        ),
        PaneContent::Work { provider, cwd, .. } => (
            "work",
            provider.clone(),
            Some(provider.clone()),
            None,
            Some(cwd.clone()),
        ),
    };
    let title = display_title(identity, &default_title);
    let provider = runtime.map(|rt| rt.provider.clone()).or(content_provider);
    let provider_session_id = runtime
        .map(|rt| rt.thread_id.clone())
        .filter(|id| !id.is_empty())
        .or(content_session);
    let cwd = runtime.and_then(|rt| rt.cwd.clone()).or(content_cwd);
    let notifications = matches!(pane.content, PaneContent::RootAgent { .. })
        .then(|| notification_mode.unwrap_or_default());
    LocalPaneSummary {
        id: pane.id,
        kind: kind.into(),
        title,
        provider,
        provider_session_id,
        cwd,
        status: runtime.map(|rt| rt.status),
        last_outcome: runtime.and_then(|rt| rt.last_outcome.clone()),
        last_preview: runtime.and_then(|rt| rt.last_preview.clone()),
        pending_requests: runtime.map_or(0, |rt| rt.pending_requests),
        background_tasks: runtime.map_or(0, |rt| rt.background_tasks),
        current: caller_pane_id == Some(pane.id),
        opened_by,
        notifications,
        settings: runtime.and_then(|rt| rt.settings.clone()),
        url,
    }
}

fn settings_to_create_value(settings: &LocalPaneSettings) -> Option<Value> {
    let mut map = serde_json::Map::new();
    if let Some(model) = settings.model.as_deref().filter(|s| !s.trim().is_empty()) {
        map.insert("model".into(), json!(model));
    }
    if let Some(mode) = settings.mode.as_deref().filter(|s| !s.trim().is_empty()) {
        map.insert("modeId".into(), json!(mode));
    }
    if let Some(effort) = settings.effort.as_deref().filter(|s| !s.trim().is_empty()) {
        map.insert("thinkingOptionId".into(), json!(effort));
    }
    if !settings.options.is_empty() {
        let features: serde_json::Map<String, Value> = settings
            .options
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        map.insert("featureValues".into(), Value::Object(features));
    }
    (!map.is_empty()).then_some(Value::Object(map))
}

fn extract_live_settings(agent: &Value) -> LocalPaneSettings {
    let mut options = BTreeMap::new();
    if let Some(map) = agent["options"].as_object() {
        for (key, value) in map {
            if !value.is_null() {
                options.insert(key.clone(), value.clone());
            }
        }
    }
    LocalPaneSettings {
        model: agent["model"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        mode: agent["currentModeId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        effort: agent["thinkingOptionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        options,
    }
}

pub(super) fn check_protocol_error(result: &Value) -> DaemonResult<()> {
    for message in result["messages"].as_array().into_iter().flatten() {
        if message["type"] == "rpc_error" {
            let error = message["payload"]["error"]
                .as_str()
                .unwrap_or("Agent rejected the request");
            return Err(DaemonError::remote(error));
        }
    }
    Ok(())
}

fn check_protocol_accepted(
    result: &Value,
    expected_response: &str,
) -> DaemonResult<Option<String>> {
    check_protocol_error(result)?;
    for message in result["messages"].as_array().into_iter().flatten() {
        if message["type"] == expected_response {
            if message["payload"]["accepted"] == false {
                let error = message["payload"]["error"]
                    .as_str()
                    .unwrap_or("Agent rejected the configuration change");
                return Err(DaemonError::remote(error));
            }
            let notice = message["payload"]["notice"]
                .as_str()
                .or_else(|| message["payload"]["notice"]["message"].as_str())
                .map(str::to_owned);
            return Ok(notice);
        }
    }
    Ok(None)
}

async fn load_local_images(
    paths: &[PathBuf],
    allowed_mimes: Option<&[String]>,
) -> DaemonResult<Vec<Value>> {
    let mut images = Vec::with_capacity(paths.len());
    for path in paths {
        let meta = fs::metadata(path).await.map_err(|error| {
            DaemonError::configuration(format!("cannot read image {}: {error}", path.display()))
        })?;
        if !meta.is_file() {
            return Err(DaemonError::configuration(format!(
                "image path is not a regular file: {}",
                path.display()
            )));
        }
        if meta.len() == 0 {
            return Err(DaemonError::configuration(format!(
                "image file is empty: {}",
                path.display()
            )));
        }
        if meta.len() > MAX_IMAGE_BYTES {
            return Err(DaemonError::configuration(format!(
                "image file exceeds {} MiB limit: {}",
                MAX_IMAGE_BYTES / (1024 * 1024),
                path.display()
            )));
        }
        let bytes = fs::read(path).await?;
        let mime = sniff_image_mime(&bytes).ok_or_else(|| {
            DaemonError::configuration(format!(
                "unsupported or unrecognized image format: {} (expected PNG, JPEG, GIF, WebP or TIFF)",
                path.display()
            ))
        })?;
        if let Some(allowed) = allowed_mimes
            && !allowed.iter().any(|candidate| candidate == mime)
        {
            return Err(DaemonError::configuration(format!(
                "provider does not accept {mime} images (supported: {})",
                if allowed.is_empty() {
                    "none".to_owned()
                } else {
                    allowed.join(", ")
                }
            )));
        }
        images.push(json!({
            "mimeType": mime,
            "data": BASE64.encode(&bytes),
        }));
    }
    Ok(images)
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"II*\x00") || bytes.starts_with(b"MM\x00*") {
        Some("image/tiff")
    } else {
        None
    }
}

fn collect_pending_requests(runtime: &AgentRuntime) -> Vec<LocalPanePendingRequest> {
    let mut requests = Vec::new();
    let raw_pending = runtime
        .provider_state
        .as_ref()
        .and_then(|state| state["pendingPermissions"].as_array());
    let mut seen = HashSet::new();
    for id in &runtime.pending {
        seen.insert(id.clone());
        let raw = raw_pending.and_then(|list| list.iter().find(|entry| entry["id"] == *id));
        let item = runtime.items.get(id);
        let kind = raw
            .and_then(|entry| entry["kind"].as_str())
            .or_else(|| {
                item.map(|item| match item.kind {
                    AgentItemKind::Question => "question",
                    _ => "approval",
                })
            })
            .unwrap_or("approval")
            .to_owned();
        let title = raw
            .and_then(|entry| entry["title"].as_str().or(entry["name"].as_str()))
            .or_else(|| item.and_then(|item| item.title.as_deref()))
            .map(str::to_owned);
        let description = raw
            .and_then(|entry| entry["description"].as_str())
            .or_else(|| item.and_then(|item| item.text.as_deref()))
            .or_else(|| {
                runtime
                    .permission_attentions
                    .get(id)
                    .and_then(|att| att.preview.as_deref())
            })
            .map(str::to_owned);
        let detail = raw.and_then(|entry| {
            entry
                .get("input")
                .or_else(|| entry.get("questions"))
                .filter(|v| !v.is_null())
                .cloned()
        });
        requests.push(LocalPanePendingRequest {
            id: id.clone(),
            kind,
            title,
            description,
            detail,
        });
    }
    if let Some(list) = raw_pending {
        for entry in list {
            if let Some(id) = entry["id"].as_str()
                && seen.insert(id.to_owned())
            {
                requests.push(LocalPanePendingRequest {
                    id: id.to_owned(),
                    kind: entry["kind"].as_str().unwrap_or("approval").to_owned(),
                    title: entry["title"]
                        .as_str()
                        .or(entry["name"].as_str())
                        .map(str::to_owned),
                    description: entry["description"].as_str().map(str::to_owned),
                    detail: entry
                        .get("input")
                        .or_else(|| entry.get("questions"))
                        .filter(|v| !v.is_null())
                        .cloned(),
                });
            }
        }
    }
    requests
}

fn latest_runtime_answer(runtime: &AgentRuntime, turn_id: Option<&str>) -> Option<String> {
    if let Some(turn_id) = turn_id
        && let Some(item) = runtime.items.get(&format!("stoa-answer:{turn_id}"))
        && let Some(text) = item.text.as_deref().filter(|t| !t.trim().is_empty())
    {
        return Some(text.to_owned());
    }
    runtime
        .order
        .iter()
        .rev()
        .filter_map(|id| runtime.items.get(id))
        .find(|item| item.kind == AgentItemKind::FinalAnswer)
        .and_then(|item| item.text.clone())
        .filter(|text| !text.trim().is_empty())
}

fn last_error_from_runtime(runtime: &AgentRuntime) -> Option<String> {
    runtime
        .reported_agent()
        .and_then(|agent| agent["lastError"].as_str())
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            runtime
                .provider_events
                .iter()
                .rev()
                .find_map(|envelope| {
                    envelope["event"]["error"]
                        .as_str()
                        .or_else(|| envelope["row"]["item"]["message"].as_str())
                })
                .map(str::to_owned)
        })
}

fn group_history_turns(rows: &[Value], include_tools: bool) -> Vec<LocalPaneReadTurn> {
    let mut turns: Vec<LocalPaneReadTurn> = Vec::new();
    for row in rows {
        let item = &row["item"];
        let Some(kind) = item["type"].as_str() else {
            continue;
        };
        let row_turn_id = row["turnId"].as_str().map(str::to_owned);
        let entry = match kind {
            "user_message" => {
                let mut images = Vec::new();
                for list_key in ["images", "nativeImages"] {
                    for img in item[list_key].as_array().into_iter().flatten() {
                        let mime = img["mimeType"]
                            .as_str()
                            .or_else(|| img["mime"].as_str())
                            .unwrap_or("image");
                        images.push(mime.to_owned());
                    }
                }
                let sender = item["sender"]["name"]
                    .as_str()
                    .filter(|_| item["sender"]["kind"] == "agent")
                    .map(str::to_owned);
                Some((
                    true,
                    false,
                    LocalPaneReadEntry {
                        kind: "user".into(),
                        text: item["text"].as_str().map(str::to_owned),
                        name: sender,
                        status: None,
                        summary: None,
                        error: None,
                        images,
                        detail: None,
                    },
                ))
            }
            "assistant_message" => {
                let text = item["text"].as_str().unwrap_or_default();
                if text.trim().is_empty() {
                    None
                } else {
                    Some((
                        false,
                        false,
                        LocalPaneReadEntry {
                            kind: "assistant".into(),
                            text: Some(text.to_owned()),
                            name: None,
                            status: None,
                            summary: None,
                            error: None,
                            images: Vec::new(),
                            detail: None,
                        },
                    ))
                }
            }
            "tool_call" => {
                if !include_tools {
                    let new_turn = turns.is_empty()
                        || (row_turn_id.is_some()
                            && turns
                                .last()
                                .and_then(|t| t.turn_id.as_deref())
                                .is_some_and(|existing| Some(existing) != row_turn_id.as_deref()));
                    if new_turn {
                        turns.push(LocalPaneReadTurn {
                            turn_id: row_turn_id,
                            tool_calls: 1,
                            entries: Vec::new(),
                        });
                    } else if let Some(current) = turns.last_mut() {
                        if current.turn_id.is_none() {
                            current.turn_id = row_turn_id;
                        }
                        current.tool_calls += 1;
                    }
                    continue;
                }
                let name = item["name"]
                    .as_str()
                    .or_else(|| item["detail"]["type"].as_str())
                    .unwrap_or("tool")
                    .to_owned();
                let status = item["status"].as_str().map(str::to_owned);
                let error = item["error"]
                    .as_str()
                    .or_else(|| item["error"]["message"].as_str())
                    .map(str::to_owned);
                let summary = summarize_tool_call(item);
                let detail = Some(item["detail"].clone()).filter(|v| !v.is_null());
                Some((
                    false,
                    true,
                    LocalPaneReadEntry {
                        kind: "tool".into(),
                        text: None,
                        name: Some(name),
                        status,
                        summary,
                        error,
                        images: Vec::new(),
                        detail,
                    },
                ))
            }
            "error" => Some((
                false,
                false,
                LocalPaneReadEntry {
                    kind: "error".into(),
                    text: item["message"]
                        .as_str()
                        .or_else(|| item["text"].as_str())
                        .map(str::to_owned),
                    name: None,
                    status: None,
                    summary: None,
                    error: None,
                    images: Vec::new(),
                    detail: None,
                },
            )),
            "turn_outcome" => item["outcome"].as_str().and_then(|outcome| {
                let label = match outcome {
                    "failed" => "Failed",
                    "interrupted" => "Interrupted",
                    _ => return None,
                };
                Some((
                    false,
                    false,
                    LocalPaneReadEntry {
                        kind: "turn_outcome".into(),
                        text: Some(label.into()),
                        status: Some(outcome.into()),
                        name: None,
                        summary: None,
                        error: None,
                        images: Vec::new(),
                        detail: None,
                    },
                ))
            }),
            "notice" => item["message"]
                .as_str()
                .or_else(|| item["text"].as_str())
                .map(|msg| {
                    (
                        false,
                        false,
                        LocalPaneReadEntry {
                            kind: "notice".into(),
                            text: Some(msg.to_owned()),
                            name: None,
                            status: None,
                            summary: None,
                            error: None,
                            images: Vec::new(),
                            detail: None,
                        },
                    )
                }),
            _ => None,
        };
        let Some((starts_turn, is_tool, entry)) = entry else {
            continue;
        };
        let new_turn = turns.is_empty()
            || starts_turn
            || (row_turn_id.is_some()
                && turns
                    .last()
                    .and_then(|t| t.turn_id.as_deref())
                    .is_some_and(|existing| Some(existing) != row_turn_id.as_deref()));
        if new_turn {
            turns.push(LocalPaneReadTurn {
                turn_id: row_turn_id,
                tool_calls: usize::from(is_tool),
                entries: vec![entry],
            });
        } else if let Some(current) = turns.last_mut() {
            if current.turn_id.is_none() {
                current.turn_id = row_turn_id;
            }
            if is_tool {
                current.tool_calls += 1;
            }
            current.entries.push(entry);
        }
    }
    turns
}

fn summarize_tool_call(item: &Value) -> Option<String> {
    let detail = &item["detail"];
    let raw = detail["command"]
        .as_str()
        .or_else(|| detail["path"].as_str())
        .or_else(|| detail["filePath"].as_str())
        .or_else(|| detail["query"].as_str())
        .or_else(|| detail["url"].as_str())
        .or_else(|| detail["title"].as_str())
        .or_else(|| detail["description"].as_str())
        .or_else(|| item["title"].as_str())
        .or_else(|| detail["input"]["command"].as_str())
        .or_else(|| detail["input"]["file_path"].as_str())
        .or_else(|| detail["input"]["path"].as_str())
        .or_else(|| detail["input"]["pattern"].as_str())?;
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| truncate_preview(trimmed, 140))
}

fn truncate_preview(text: &str, max_chars: usize) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = collapsed.chars().count();
    if count <= max_chars {
        collapsed
    } else {
        let head: String = collapsed
            .chars()
            .take(max_chars.saturating_sub(1))
            .collect();
        format!("{head}…")
    }
}

fn truncate_turns(turns: &mut [LocalPaneReadTurn], max_chars: usize) -> bool {
    #[derive(Clone, Copy)]
    enum FieldSlot {
        Text,
        Summary,
        Error,
        Detail,
    }
    struct Item {
        turn_idx: usize,
        entry_idx: usize,
        slot: FieldSlot,
        priority: u8,
        len: usize,
        serialized_detail: Option<String>,
    }

    let last_assistant = turns.last().and_then(|turn| {
        turn.entries
            .iter()
            .rposition(|entry| {
                entry.kind == "assistant" && entry.text.as_deref().is_some_and(|t| !t.is_empty())
            })
            .map(|entry_idx| (turns.len() - 1, entry_idx))
    });

    let mut items = Vec::new();
    let mut total = 0usize;
    for (turn_idx, turn) in turns.iter().enumerate() {
        for (entry_idx, entry) in turn.entries.iter().enumerate() {
            let is_final_assistant = last_assistant == Some((turn_idx, entry_idx));
            if let Some(text) = entry.text.as_deref() {
                let len = text.chars().count();
                total += len;
                items.push(Item {
                    turn_idx,
                    entry_idx,
                    slot: FieldSlot::Text,
                    priority: if is_final_assistant { 0 } else { 1 },
                    len,
                    serialized_detail: None,
                });
            }
            if let Some(summary) = entry.summary.as_deref() {
                let len = summary.chars().count();
                total += len;
                items.push(Item {
                    turn_idx,
                    entry_idx,
                    slot: FieldSlot::Summary,
                    priority: 2,
                    len,
                    serialized_detail: None,
                });
            }
            if let Some(error) = entry.error.as_deref() {
                let len = error.chars().count();
                total += len;
                items.push(Item {
                    turn_idx,
                    entry_idx,
                    slot: FieldSlot::Error,
                    priority: 1,
                    len,
                    serialized_detail: None,
                });
            }
            if let Some(detail) = entry.detail.as_ref() {
                let serialized = detail.to_string();
                let len = serialized.chars().count();
                total += len;
                items.push(Item {
                    turn_idx,
                    entry_idx,
                    slot: FieldSlot::Detail,
                    priority: 3,
                    len,
                    serialized_detail: Some(serialized),
                });
            }
        }
    }
    if total <= max_chars {
        return false;
    }

    // Preserve the final assistant reply first, then message/error texts (newest-first), then
    // tool summaries, trimming bulky tool details before dropping conclusions.
    items.sort_by(|a, b| {
        a.priority
            .cmp(&b.priority)
            .then_with(|| b.turn_idx.cmp(&a.turn_idx))
            .then_with(|| b.entry_idx.cmp(&a.entry_idx))
    });

    let mut remaining = max_chars;
    for item in items {
        let entry = &mut turns[item.turn_idx].entries[item.entry_idx];
        if item.len <= remaining {
            remaining -= item.len;
            continue;
        }
        let keep = remaining;
        remaining = 0;
        match item.slot {
            FieldSlot::Text => {
                if keep == 0 {
                    entry.text = None;
                } else if let Some(text) = entry.text.as_mut() {
                    *text = text.chars().take(keep).collect();
                }
            }
            FieldSlot::Summary => {
                if keep == 0 {
                    entry.summary = None;
                } else if let Some(summary) = entry.summary.as_mut() {
                    *summary = summary.chars().take(keep).collect();
                }
            }
            FieldSlot::Error => {
                if keep == 0 {
                    entry.error = None;
                } else if let Some(error) = entry.error.as_mut() {
                    *error = error.chars().take(keep).collect();
                }
            }
            FieldSlot::Detail => {
                if keep == 0 {
                    entry.detail = None;
                } else if let Some(serialized) = item.serialized_detail {
                    entry.detail = Some(Value::String(serialized.chars().take(keep).collect()));
                }
            }
        }
    }
    true
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::tests::test_manager;
    use super::*;
    use axum::{Json, Router, routing::get, routing::post};
    use stoa_domain::{LayoutNode, Name, Pane, Tab, Workspace};

    #[test]
    fn image_mime_sniffing_detects_raster_formats_and_rejects_text() {
        assert_eq!(
            sniff_image_mime(b"\x89PNG\r\n\x1a\nrest"),
            Some("image/png")
        );
        assert_eq!(sniff_image_mime(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
        assert_eq!(sniff_image_mime(b"GIF89a..."), Some("image/gif"));
        assert_eq!(
            sniff_image_mime(b"RIFF\x00\x00\x00\x00WEBP"),
            Some("image/webp")
        );
        assert_eq!(sniff_image_mime(b"II*\x00rest"), Some("image/tiff"));
        assert_eq!(sniff_image_mime(b"plain text"), None);
    }

    #[test]
    fn history_grouping_and_truncation_preserve_turn_structure() {
        let rows = vec![
            json!({"turnId":"t1","item":{"type":"user_message","text":"first prompt"}}),
            json!({"turnId":"t1","item":{"type":"tool_call","name":"Bash","status":"completed","detail":{"command":"cargo test"}}}),
            json!({"turnId":"t1","item":{"type":"assistant_message","text":"first answer"}}),
            json!({"turnId":"t2","item":{"type":"user_message","text":"second prompt","images":[{"mimeType":"image/png"}]}}),
            json!({"turnId":"t2","item":{"type":"assistant_message","text":"second answer with details"}}),
        ];
        let mut turns = group_history_turns(&rows, false);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].entries.len(), 2);
        assert_eq!(turns[0].tool_calls, 1);
        assert_eq!(turns[0].entries[0].kind, "user");
        assert_eq!(turns[0].entries[1].kind, "assistant");
        assert_eq!(turns[1].entries[0].images, vec!["image/png"]);

        let with_tools = group_history_turns(&rows, true);
        assert_eq!(with_tools[0].entries.len(), 3);
        assert_eq!(with_tools[0].tool_calls, 1);
        assert_eq!(
            with_tools[0].entries[1].summary.as_deref(),
            Some("cargo test")
        );
        assert!(with_tools[0].entries[1].detail.is_some());

        let truncated = truncate_turns(&mut turns, 20);
        assert!(truncated);

        // Bulky early tool details must be trimmed before the final assistant conclusion.
        let bulky_rows = vec![
            json!({"turnId":"t1","item":{"type":"user_message","text":"inspect repo"}}),
            json!({"turnId":"t1","item":{"type":"tool_call","name":"Bash","status":"completed","detail":{"command":"ls","output":"x".repeat(5000)}}}),
            json!({"turnId":"t1","item":{"type":"assistant_message","text":"FINAL CONCLUSION HERE"}}),
        ];
        let mut bulky_turns = group_history_turns(&bulky_rows, true);
        assert!(truncate_turns(&mut bulky_turns, 60));
        assert_eq!(
            bulky_turns[0].entries[2].text.as_deref(),
            Some("FINAL CONCLUSION HERE")
        );
        assert!(
            bulky_turns[0].entries[1]
                .detail
                .as_ref()
                .is_none_or(|detail| detail.to_string().chars().count() < 60)
        );
        let mut tighter_turns = group_history_turns(&bulky_rows, true);
        assert!(truncate_turns(&mut tighter_turns, 30));
        assert_eq!(
            tighter_turns[0].entries[2].text.as_deref(),
            Some("FINAL CONCLUSION HERE")
        );
        assert!(tighter_turns[0].entries[1].detail.is_none());
    }

    #[test]
    fn pane_read_includes_recorded_outcomes_without_tools() {
        let rows = [
            json!({"turnId":"a","item":{"type":"user_message","text":"first"}}),
            json!({"turnId":"a","item":{"type":"turn_outcome","outcome":"interrupted"}}),
            json!({"turnId":"b","item":{"type":"user_message","text":"second"}}),
            json!({"turnId":"b","item":{"type":"error","message":"API error"}}),
            json!({"turnId":"b","item":{"type":"turn_outcome","outcome":"failed"}}),
            json!({"turnId":"c","item":{"type":"user_message","text":"third"}}),
            json!({"turnId":"c","item":{"type":"assistant_message","text":"done"}}),
        ];
        let turns = group_history_turns(&rows, false);
        let outcomes = turns
            .iter()
            .flat_map(|turn| {
                turn.entries
                    .iter()
                    .filter(|entry| entry.kind == "turn_outcome")
                    .map(|entry| {
                        (
                            turn.turn_id.as_deref(),
                            entry.status.as_deref(),
                            entry.text.as_deref(),
                        )
                    })
            })
            .collect::<Vec<_>>();
        assert_eq!(
            outcomes,
            [
                (Some("a"), Some("interrupted"), Some("Interrupted")),
                (Some("b"), Some("failed"), Some("Failed")),
            ]
        );
    }

    #[tokio::test]
    async fn wait_handles_fast_completed_turn_and_approval_request_without_race() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "thread-wait".into())
            .await;
        let initial_cursor = {
            let runtimes = manager.runtimes.lock().await;
            format_cursor(&runtimes[&pane])
        };

        // Fast turn completes BEFORE cli_pane_wait is even invoked.
        manager
            .consume_provider_event(
                pane,
                json!({
                    "sessionId": "thread-wait",
                    "epoch": "e1",
                    "sequence": 1,
                    "lifecycle": "running",
                    "activeTurns": ["turn-1"],
                    "event": {"type": "turn_started", "turnId": "turn-1"}
                }),
            )
            .await;
        manager
            .consume_provider_event(
                pane,
                json!({
                    "sessionId": "thread-wait",
                    "epoch": "e1",
                    "sequence": 2,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "completionText": "All done!",
                    "event": {"type": "turn_completed", "turnId": "turn-1"}
                }),
            )
            .await;

        let waited = manager
            .cli_pane_wait(LocalPaneWaitRequest {
                pane_id: pane,
                pane_ids: Vec::new(),
                since: Some(initial_cursor),
                since_by_pane: BTreeMap::new(),
                timeout_secs: Some(2),
            })
            .await
            .unwrap();
        assert_eq!(waited.status, LocalPaneWaitStatus::Completed);
        assert_eq!(waited.last_message.as_deref(), Some("All done!"));
        assert_eq!(waited.turn_id.as_deref(), Some("turn-1"));

        // Now start a second turn that asks for permission; wait must wake immediately with WaitingApproval.
        let cursor_before_t2 = waited.cursor.clone();
        let manager_bg = Arc::clone(&manager);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            manager_bg
                .consume_provider_event(
                    pane,
                    json!({
                        "sessionId": "thread-wait",
                        "epoch": "e1",
                        "sequence": 3,
                        "lifecycle": "running",
                        "activeTurns": ["turn-2"],
                        "event": {"type": "turn_started", "turnId": "turn-2"}
                    }),
                )
                .await;
            manager_bg
                .consume_provider_event(
                    pane,
                    json!({
                        "sessionId": "thread-wait",
                        "epoch": "e1",
                        "sequence": 4,
                        "lifecycle": "running",
                        "activeTurns": ["turn-2"],
                        "event": {
                            "type": "permission_requested",
                            "request": {
                                "id": "perm-1",
                                "kind": "approval",
                                "title": "Run shell command",
                                "description": "rm -rf build"
                            }
                        }
                    }),
                )
                .await;
        });

        let waited = manager
            .cli_pane_wait(LocalPaneWaitRequest {
                pane_id: pane,
                pane_ids: Vec::new(),
                since: Some(cursor_before_t2),
                since_by_pane: BTreeMap::new(),
                timeout_secs: Some(5),
            })
            .await
            .unwrap();
        assert_eq!(waited.status, LocalPaneWaitStatus::WaitingApproval);
        assert_eq!(waited.status.exit_code(), 2);
        assert_eq!(waited.pending_requests.len(), 1);
        assert_eq!(
            waited.pending_requests[0].description.as_deref(),
            Some("rm -rf build")
        );
    }

    #[tokio::test]
    async fn wait_multi_pane_returns_on_first_settling_pane_with_location() {
        let daemon_id = DaemonId::new();
        let ws_id = WorkspaceId::new();
        let tab_id = TabId::new();
        let pane_a = PaneId::new();
        let pane_b = PaneId::new();
        let layout = DaemonLayoutResponse {
            workspaces: vec![Workspace {
                forked: false,
                id: ws_id,
                daemon_id,
                name: Name::new("Dev Workspace").unwrap(),
                revision: stoa_domain::Revision::default(),
                tab_ids: vec![tab_id],
            }],
            tabs: vec![Tab {
                forked: false,
                id: tab_id,
                workspace_id: ws_id,
                name: Name::new("Parallel Tab").unwrap(),
                revision: stoa_domain::Revision::default(),
                panes: BTreeMap::from([
                    (pane_a, Pane::root_agent(pane_a, "codex", "thread-a".into())),
                    (
                        pane_b,
                        Pane::root_agent(pane_b, "claude", "thread-b".into()),
                    ),
                ]),
                layout: LayoutNode::Split {
                    axis: stoa_domain::SplitAxis::Vertical,
                    ratio: 5000,
                    first: Box::new(LayoutNode::Leaf { pane_id: pane_a }),
                    second: Box::new(LayoutNode::Leaf { pane_id: pane_b }),
                },
            }],
            identities: Vec::new(),
            pane_notifications: BTreeMap::new(),
        };
        let layout_clone = AgentManager::fixture_stored_layout(daemon_id, layout.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/api/daemons/{daemon}/layout",
            get(move || {
                let layout = layout_clone.clone();
                async move { Json(layout) }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let root = std::env::temp_dir().join(format!("stoa-cli-mwait-{}", Uuid::now_v7()));
        let pool = db::test_pool().await;
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool,
            root.join("uploads"),
            root.clone(),
        );
        manager.set_fixture_host_key();
        manager
            .insert_runtime(pane_a, "codex".into(), "thread-a".into())
            .await;
        manager
            .insert_runtime(pane_b, "claude".into(), "thread-b".into())
            .await;
        let (cursor_a, cursor_b) = {
            let runtimes = manager.runtimes.lock().await;
            (
                format_cursor(&runtimes[&pane_a]),
                format_cursor(&runtimes[&pane_b]),
            )
        };
        // Both panes start running; pane_b finishes first.
        for (pane, sid) in [(pane_a, "thread-a"), (pane_b, "thread-b")] {
            manager
                .consume_provider_event(
                    pane,
                    json!({
                        "sessionId": sid,
                        "epoch": "e1",
                        "sequence": 1,
                        "lifecycle": "running",
                        "activeTurns": ["t1"],
                        "event": {"type": "turn_started", "turnId": "t1"}
                    }),
                )
                .await;
        }
        let manager_bg = Arc::clone(&manager);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            manager_bg
                .consume_provider_event(
                    pane_b,
                    json!({
                        "sessionId": "thread-b",
                        "epoch": "e1",
                        "sequence": 2,
                        "lifecycle": "idle",
                        "activeTurns": [],
                        "completionText": "Pane B finished first",
                        "event": {"type": "turn_completed", "turnId": "t1"}
                    }),
                )
                .await;
        });

        let waited = manager
            .cli_pane_wait(LocalPaneWaitRequest {
                pane_id: pane_a,
                pane_ids: vec![pane_b],
                since: None,
                since_by_pane: BTreeMap::from([(pane_a, cursor_a), (pane_b, cursor_b)]),
                timeout_secs: Some(5),
            })
            .await
            .unwrap();
        assert_eq!(waited.pane_id, pane_b);
        assert_eq!(waited.status, LocalPaneWaitStatus::Completed);
        assert_eq!(
            waited.last_message.as_deref(),
            Some("Pane B finished first")
        );
        assert_eq!(waited.workspace_id, Some(ws_id));
        assert_eq!(waited.workspace_title.as_deref(), Some("Dev Workspace"));
        assert_eq!(waited.tab_id, Some(tab_id));
        assert_eq!(waited.tab_title.as_deref(), Some("Parallel Tab"));
        assert_eq!(waited.provider.as_deref(), Some("claude"));

        let listed = manager
            .cli_pane_list(None, LocalPaneListRequest::default())
            .await
            .unwrap();
        let listed_urls: BTreeMap<PaneId, Option<String>> = listed
            .workspaces
            .into_iter()
            .flat_map(|workspace| workspace.tabs)
            .flat_map(|tab| tab.panes)
            .map(|pane| (pane.id, pane.url))
            .collect();
        assert_eq!(
            listed_urls.get(&pane_a).and_then(|value| value.as_deref()),
            Some(format!("{url}/open?paneId={pane_a}").as_str())
        );
        assert_eq!(
            listed_urls.get(&pane_b).and_then(|value| value.as_deref()),
            Some(format!("{url}/open?paneId={pane_b}").as_str())
        );

        // Verify --here/--current-tab reject calls outside Stoa, and resolve_open_placement handles Below.
        let outside_err = manager
            .cli_pane_list(
                None,
                LocalPaneListRequest {
                    current_workspace: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(outside_err.to_string().contains("--here"), "{outside_err}");
        assert_eq!(
            resolve_open_placement(
                &LocalPaneOpenPlacement::Below { pane_id: pane_a },
                None,
                &layout
            )
            .unwrap(),
            DaemonAgentPanePlacement::Below { pane_id: pane_a }
        );
        assert_eq!(
            resolve_open_placement(&LocalPaneOpenPlacement::BelowSelf, Some(pane_a), &layout)
                .unwrap(),
            DaemonAgentPanePlacement::Below { pane_id: pane_a }
        );
        assert_eq!(
            resolve_open_placement(&LocalPaneOpenPlacement::BesideSelf, Some(pane_b), &layout)
                .unwrap(),
            DaemonAgentPanePlacement::Beside { pane_id: pane_b }
        );
        assert!(resolve_open_placement(&LocalPaneOpenPlacement::BelowSelf, None, &layout).is_err());
        assert_eq!(
            resolve_open_placement(
                &LocalPaneOpenPlacement::NewTab {
                    workspace_id: None,
                    workspace_name: Some("dev workspace".into()),
                },
                None,
                &layout,
            )
            .unwrap(),
            DaemonAgentPanePlacement::NewTab {
                workspace_id: ws_id
            }
        );
        assert_eq!(
            resolve_open_placement(
                &LocalPaneOpenPlacement::NewTab {
                    workspace_id: None,
                    workspace_name: Some("Daily Jobs".into()),
                },
                None,
                &layout,
            )
            .unwrap(),
            DaemonAgentPanePlacement::NewWorkspace {
                name: Some(Name::new("Daily Jobs").unwrap())
            }
        );

        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn send_rejects_running_pane_unless_forced() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "thread-busy".into())
            .await;
        manager
            .consume_provider_event(
                pane,
                json!({
                    "sessionId": "thread-busy",
                    "epoch": "e1",
                    "sequence": 1,
                    "lifecycle": "running",
                    "activeTurns": ["turn-1"],
                    "event": {"type": "turn_started", "turnId": "turn-1"}
                }),
            )
            .await;
        let err = manager
            .cli_pane_send(LocalPaneSendRequest {
                operation_id: Uuid::now_v7(),
                pane_id: pane,
                text: "hello".into(),
                images: Vec::new(),
                force: false,
                wait: false,
                timeout_secs: None,
            })
            .await
            .unwrap_err();
        assert!(err.to_string().contains("currently running"), "{err}");

        // Pending approval also blocks send unless --force is passed.
        manager
            .consume_provider_event(
                pane,
                json!({
                    "sessionId": "thread-busy",
                    "epoch": "e1",
                    "sequence": 2,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "event": {
                        "type": "permission_requested",
                        "request": {
                            "id": "perm-1",
                            "kind": "approval",
                            "title": "Run command",
                            "description": "rm -rf"
                        }
                    }
                }),
            )
            .await;
        let approval_err = manager
            .cli_pane_send(LocalPaneSendRequest {
                operation_id: Uuid::now_v7(),
                pane_id: pane,
                text: "next".into(),
                images: Vec::new(),
                force: false,
                wait: false,
                timeout_secs: None,
            })
            .await
            .unwrap_err();
        assert!(
            approval_err
                .to_string()
                .contains("waiting for user approval"),
            "{approval_err}"
        );
    }

    #[tokio::test]
    async fn close_enforces_cli_opener_ownership() {
        let daemon_id = DaemonId::new();
        let ws_id = WorkspaceId::new();
        let tab_id = TabId::new();
        let ui_pane = PaneId::new();
        let external_pane = PaneId::new();
        let layout = DaemonLayoutResponse {
            workspaces: vec![Workspace {
                forked: false,
                id: ws_id,
                daemon_id,
                name: Name::new("Main").unwrap(),
                revision: stoa_domain::Revision::default(),
                tab_ids: vec![tab_id],
            }],
            tabs: vec![Tab {
                forked: false,
                id: tab_id,
                workspace_id: ws_id,
                name: Name::new("Agent").unwrap(),
                revision: stoa_domain::Revision::default(),
                panes: BTreeMap::from([
                    (
                        ui_pane,
                        Pane::root_agent(ui_pane, "codex", "ui-thread".into()),
                    ),
                    (
                        external_pane,
                        Pane::root_agent(external_pane, "codex", "cli-thread".into()),
                    ),
                ]),
                layout: LayoutNode::Split {
                    axis: stoa_domain::SplitAxis::Horizontal,
                    ratio: 5000,
                    first: Box::new(LayoutNode::Leaf { pane_id: ui_pane }),
                    second: Box::new(LayoutNode::Leaf {
                        pane_id: external_pane,
                    }),
                },
            }],
            identities: Vec::new(),
            pane_notifications: BTreeMap::new(),
        };
        let layout_clone = AgentManager::fixture_stored_layout(daemon_id, layout);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (read_tx, mut reads) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/panes/{pane}/read",
                post(
                    move |Json(request): Json<stoa_protocol::DaemonPaneReadRequest>| async move {
                        read_tx.send(request).unwrap();
                        Json(())
                    },
                ),
            )
            .route(
                "/api/daemons/{daemon}/layout",
                get(move || {
                    let layout = layout_clone.clone();
                    async move { Json(layout) }
                }),
            )
            .route(
                "/api/daemons/{daemon}/panes/{pane}/close",
                post(
                    move |axum::extract::Path((_, pane_id)): axum::extract::Path<(
                        DaemonId,
                        PaneId,
                    )>| async move {
                        Json(stoa_protocol::DaemonPaneCloseResponse {
                            pane_id,
                            closed: true,
                        })
                    },
                ),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let root = std::env::temp_dir().join(format!("stoa-cli-close-{}", Uuid::now_v7()));
        let pool = db::test_pool().await;
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            root.clone(),
        );
        manager.set_fixture_host_key();
        db::save_cli_opened_pane(&pool, external_pane, EXTERNAL_OPENER)
            .await
            .unwrap();

        // External caller cannot close a UI-opened pane.
        let denied = stoa_text::scope(
            stoa_text::Language::Ko,
            manager.cli_pane_close(
                None,
                LocalPaneCloseRequest {
                    operation_id: Uuid::now_v7(),
                    pane_id: ui_pane,
                    terminal_pane_id: None,
                    force: false,
                },
            ),
        )
        .await
        .unwrap_err();
        assert!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || denied.to_string())
                .contains("외부 CLI로 연 패널만"),
            "{denied}"
        );

        assert!(
            manager
                .cli_pane_mark_read(None, None, ui_pane, "t1")
                .await
                .unwrap_err()
                .to_string()
                .contains("--mark-read")
        );
        // Background tasks and pending approvals block close unless --force is passed.
        manager
            .insert_runtime(external_pane, "codex".into(), "cli-thread".into())
            .await;
        {
            let mut runtimes = manager.runtimes.lock().await;
            let runtime = runtimes.get_mut(&external_pane).unwrap();
            runtime.last_outcome = Some(AgentTurnState::Completed);
            runtime.last_outcome_turn_id = Some("t1".into());
        }
        manager
            .cli_pane_mark_read(None, None, external_pane, "old")
            .await
            .unwrap();
        manager
            .cli_pane_mark_read(None, None, external_pane, "t1")
            .await
            .unwrap();
        assert_eq!(reads.try_recv().unwrap().turn_id, "t1");
        {
            let mut runtimes = manager.runtimes.lock().await;
            runtimes
                .get_mut(&external_pane)
                .unwrap()
                .background_tasks
                .push(stoa_protocol::AgentBackgroundTask {
                    id: "bg-1".into(),
                    kind: "local_bash".into(),
                    description: "cargo test".into(),
                });
        }
        manager
            .cli_pane_mark_read(None, None, external_pane, "t1")
            .await
            .unwrap();
        assert!(reads.try_recv().is_err());
        let bg_err = manager
            .cli_pane_close(
                None,
                LocalPaneCloseRequest {
                    operation_id: Uuid::now_v7(),
                    pane_id: external_pane,
                    terminal_pane_id: None,
                    force: false,
                },
            )
            .await
            .unwrap_err();
        assert!(bg_err.to_string().contains("background tasks"), "{bg_err}");

        {
            let mut runtimes = manager.runtimes.lock().await;
            runtimes
                .get_mut(&external_pane)
                .unwrap()
                .background_tasks
                .clear();
        }
        manager
            .consume_provider_event(
                external_pane,
                json!({
                    "sessionId": "cli-thread",
                    "epoch": "e1",
                    "sequence": 1,
                    "lifecycle": "running",
                    "activeTurns": ["t1"],
                    "event": {
                        "type": "permission_requested",
                        "request": {
                            "id": "q1",
                            "kind": "approval",
                            "title": "Approve command",
                            "description": "deploy"
                        }
                    }
                }),
            )
            .await;
        let approval_err = manager
            .cli_pane_close(
                None,
                LocalPaneCloseRequest {
                    operation_id: Uuid::now_v7(),
                    pane_id: external_pane,
                    terminal_pane_id: None,
                    force: false,
                },
            )
            .await
            .unwrap_err();
        assert!(
            approval_err
                .to_string()
                .contains("waiting for user approval"),
            "{approval_err}"
        );
        manager
            .consume_provider_event(
                external_pane,
                json!({
                    "sessionId": "cli-thread",
                    "epoch": "e1",
                    "sequence": 2,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "event": {
                        "type": "permission_resolved",
                        "requestId": "q1",
                        "resolution": "approved"
                    }
                }),
            )
            .await;

        // External caller can close an idle pane opened externally via CLI.
        let closed = manager
            .cli_pane_close(
                None,
                LocalPaneCloseRequest {
                    operation_id: Uuid::now_v7(),
                    pane_id: external_pane,
                    terminal_pane_id: None,
                    force: false,
                },
            )
            .await
            .unwrap();
        assert!(closed.closed);
        assert_eq!(
            db::load_cli_pane_opener(&pool, external_pane)
                .await
                .unwrap(),
            None
        );

        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn open_set_send_with_image_and_read_work_end_to_end_session_only() {
        let daemon_id = DaemonId::new();
        let ws_id = WorkspaceId::new();
        let tab_id = TabId::new();
        let recorded_open = Arc::new(Mutex::new(None::<stoa_protocol::StoredAgentOpen>));
        let recorded_open_route = Arc::clone(&recorded_open);
        let recorded_notifications = Arc::new(Mutex::new(Vec::<(
            PaneId,
            stoa_protocol::AgentNotificationMode,
        )>::new()));
        let recorded_notifications_route = Arc::clone(&recorded_notifications);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/layout",
                get(move || async move {
                    Json(AgentManager::fixture_stored_layout(daemon_id, DaemonLayoutResponse {
                        workspaces: Vec::new(),
                        tabs: Vec::new(),
                        identities: Vec::new(),
                        pane_notifications: BTreeMap::new(),
                    }))
                }),
            )
            .route(
                "/api/daemons/{daemon}/agent-panes/open",
                post(move |Json(req): Json<stoa_protocol::StoredAgentOpen>| {
                    let recorded = Arc::clone(&recorded_open_route);
                    async move {
                        let pane_id = req.pane_id;
                        let notifications = req.notifications.unwrap_or_default();
                        *recorded.lock().await = Some(req);
                        Json(stoa_protocol::DaemonRootAgentPaneOpenResponse {
                            daemon_id,
                            workspace_id: ws_id,
                            tab_id,
                            pane_id,
                            notifications,
                        })
                    }
                }),
            )
            .route(
                "/api/daemons/{daemon}/agent-panes/{pane}/notifications",
                post(
                    move |axum::extract::Path((_, pane_id)): axum::extract::Path<(DaemonId, PaneId)>,
                          Json(req): Json<stoa_protocol::AgentPaneNotificationsUpdate>| {
                        let recorded = Arc::clone(&recorded_notifications_route);
                        async move {
                            recorded.lock().await.push((pane_id, req.notifications));
                            Json(req)
                        }
                    },
                ),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let root = PathBuf::from("/tmp").join(format!("stoa-cli-e2e-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let image_path = root.join("shot.png");
        std::fs::write(&image_path, b"\x89PNG\r\n\x1a\nfake-png-bytes").unwrap();

        let sent_payload = Arc::new(std::sync::Mutex::new(None::<Value>));
        let sent_payload_clone = Arc::clone(&sent_payload);
        let open_config = Arc::new(std::sync::Mutex::new(None::<Value>));
        let open_config_clone = Arc::clone(&open_config);

        let snapshot = json!({
            "sessionId": "cli-thread-1",
            "sequence": 0,
            "lifecycle": "idle",
            "timeline": {"epoch": "ep1", "rows": []},
            "pendingPermissions": [],
            "subagents": [],
            "agent": {
                "model": "gpt-5.4",
                "thinkingOptionId": "high",
                "currentModeId": "auto",
                "options": {"service_tier": "fast"}
            }
        });
        let fixture = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, args| match method {
                "setEnvironment" => Value::Null,
                "open" => {
                    *open_config_clone.lock().unwrap() = Some(args[0]["config"].clone());
                    snapshot.clone()
                }
                "snapshot" => snapshot.clone(),
                "catalog" => json!({"imageMimeTypes": ["image/png", "image/jpeg"]}),
                "send" => {
                    *sent_payload_clone.lock().unwrap() = Some(args[1].clone());
                    json!({"accepted": true})
                }
                "protocol" => {
                    let req = &args[1];
                    assert_eq!(req["type"], "agent.config.apply.request");
                    assert_eq!(req["config"]["modelId"], "gpt-5.4-mini");
                    json!({
                        "messages": [{
                            "type": "agent.config.apply.response",
                            "payload": {"requestId": req["requestId"], "accepted": true, "error": null}
                        }],
                        "snapshot": {
                            "agent": {
                                "model": "gpt-5.4-mini",
                                "thinkingOptionId": "low",
                                "currentModeId": "read-only"
                            }
                        }
                    })
                }
                "history" => json!({
                    "rows": [
                        {"turnId": "t1", "item": {"type": "user_message", "text": "check screenshot", "images": [{"mimeType": "image/png"}]}},
                        {"turnId": "t1", "item": {"type": "assistant_message", "text": "looks clean"}}
                    ]
                }),
                other => panic!("unexpected provider method {other}"),
            },
        );
        let host = crate::agent_host::serve_fixture(&root, fixture);
        let pool = db::test_pool().await;
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            root.clone(),
        );

        manager.set_fixture_host_key();
        let opened = manager
            .cli_pane_open(
                None,
                LocalPaneOpenRequest {
                    operation_id: Uuid::now_v7(),
                    terminal_pane_id: None,
                    provider: "codex".into(),
                    cwd: root.clone(),
                    resume_session_id: None,
                    placement: LocalPaneOpenPlacement::Auto,
                    settings: LocalPaneSettings {
                        model: Some("gpt-5.4".into()),
                        mode: Some("auto".into()),
                        effort: Some("high".into()),
                        options: BTreeMap::from([("service_tier".into(), json!("fast"))]),
                    },
                    notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
                    prompt: Some("check screenshot".into()),
                    images: vec![image_path.clone()],
                    wait: false,
                    timeout_secs: None,
                    env: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(opened.workspace_id, ws_id);
        assert_eq!(opened.opened_by, EXTERNAL_OPENER);
        assert_eq!(
            opened.url.as_deref(),
            Some(format!("{url}/open?paneId={}", opened.pane_id).as_str())
        );
        let normalized_api = ServerApi::new(
            "https://stoa.example.com:443/prefix/?x=1#frag"
                .parse()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            normalized_api.pane_url(opened.pane_id).as_deref(),
            Some(format!("https://stoa.example.com/open?paneId={}", opened.pane_id).as_str())
        );
        // A session another Pane is starting is not opened again here.
        let starting = manager.reserve_session(Some("starting-session")).unwrap();
        let refused = manager
            .cli_pane_open(
                None,
                LocalPaneOpenRequest {
                    operation_id: Uuid::now_v7(),
                    terminal_pane_id: None,
                    provider: "codex".into(),
                    cwd: root.clone(),
                    resume_session_id: Some("starting-session".into()),
                    placement: LocalPaneOpenPlacement::Auto,
                    settings: LocalPaneSettings::default(),
                    notifications: None,
                    prompt: None,
                    images: Vec::new(),
                    wait: false,
                    timeout_secs: None,
                    env: None,
                },
            )
            .await;
        assert!(refused.is_err_and(|error| error.user_message().contains("starting in another")));
        drop(starting);
        assert!(opened.cursor.is_some());
        let applied = opened
            .settings
            .as_ref()
            .expect("applied settings returned on open");
        assert_eq!(applied.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(applied.mode.as_deref(), Some("auto"));
        assert_eq!(applied.effort.as_deref(), Some("high"));
        assert_eq!(applied.options.get("service_tier"), Some(&json!("fast")));
        let open_req = recorded_open.lock().await.clone().unwrap();
        assert_eq!(
            open_req.placement,
            DaemonAgentPanePlacement::NewWorkspace { name: None }
        );
        assert_eq!(
            open_req.notifications,
            Some(stoa_protocol::AgentNotificationMode::Questions)
        );
        assert_eq!(
            opened.notifications,
            stoa_protocol::AgentNotificationMode::Questions
        );
        let cfg = open_config.lock().unwrap().clone().unwrap();
        assert_eq!(cfg["model"], "gpt-5.4");
        assert_eq!(cfg["modeId"], "auto");
        assert_eq!(cfg["thinkingOptionId"], "high");
        assert_eq!(cfg["featureValues"]["service_tier"], "fast");

        let sent = sent_payload.lock().unwrap().clone().unwrap();
        assert_eq!(sent["text"], "check screenshot");
        assert_eq!(sent["images"][0]["mimeType"], "image/png");
        assert_eq!(
            sent["images"][0]["data"],
            BASE64.encode(b"\x89PNG\r\n\x1a\nfake-png-bytes")
        );

        let updated = manager
            .cli_pane_set(LocalPaneSetRequest {
                pane_id: opened.pane_id,
                settings: LocalPaneSettings {
                    model: Some("gpt-5.4-mini".into()),
                    mode: Some("read-only".into()),
                    effort: Some("low".into()),
                    options: BTreeMap::new(),
                },
                notifications: None,
            })
            .await
            .unwrap();
        assert_eq!(updated.settings.model.as_deref(), Some("gpt-5.4-mini"));
        assert_eq!(updated.settings.mode.as_deref(), Some("read-only"));
        assert_eq!(updated.notifications, None);

        // Changing only `--notifications` updates the Server without calling provider RPC, even
        // when the Pane has no live local runtime loaded yet.
        let muted_toggle = manager
            .cli_pane_set(LocalPaneSetRequest {
                pane_id: opened.pane_id,
                settings: LocalPaneSettings::default(),
                notifications: Some(stoa_protocol::AgentNotificationMode::All),
            })
            .await
            .unwrap();
        assert_eq!(
            muted_toggle.notifications,
            Some(stoa_protocol::AgentNotificationMode::All)
        );
        let unmounted_pane = PaneId::new();
        let unmounted_toggle = manager
            .cli_pane_set(LocalPaneSetRequest {
                pane_id: unmounted_pane,
                settings: LocalPaneSettings::default(),
                notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
            })
            .await
            .unwrap();
        assert_eq!(
            unmounted_toggle.notifications,
            Some(stoa_protocol::AgentNotificationMode::Questions)
        );
        assert!(
            manager
                .cli_pane_set(LocalPaneSetRequest {
                    pane_id: unmounted_pane,
                    settings: LocalPaneSettings {
                        model: Some("gpt-5.4".into()),
                        ..Default::default()
                    },
                    notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
                })
                .await
                .is_err(),
            "provider setting updates still require a live local runtime"
        );
        assert_eq!(
            *recorded_notifications.lock().await,
            vec![
                (opened.pane_id, stoa_protocol::AgentNotificationMode::All),
                (
                    unmounted_pane,
                    stoa_protocol::AgentNotificationMode::Questions
                ),
            ]
        );

        let read = manager
            .cli_pane_read(LocalPaneReadRequest {
                pane_id: opened.pane_id,
                turns: Some(1),
                all: false,
                include_tools: false,
                max_chars: None,
            })
            .await
            .unwrap();
        assert_eq!(read.total_turns, 1);
        assert_eq!(read.turns[0].entries[0].images, vec!["image/png"]);
        assert_eq!(
            read.turns[0].entries[1].text.as_deref(),
            Some("looks clean")
        );

        host.abort();
        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn wait_cursor_v2_survives_daemon_restart_without_missing_or_duplicating_turns() {
        let root = std::env::temp_dir().join(format!("stoa-cli-cur-{}", Uuid::now_v7()));
        let pool = db::test_pool().await;
        let daemon_id = DaemonId::new();
        let pane = PaneId::new();

        let make_manager = || {
            AgentManager::new(
                ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
                daemon_id,
                String::new(),
                pool.clone(),
                root.join("uploads"),
                root.clone(),
            )
        };

        // Daemon #1: complete turn-1 and persist durable completed_turns = 1.
        let manager1 = make_manager();
        manager1
            .insert_runtime(pane, "codex".into(), "thread-cur".into())
            .await;
        manager1
            .consume_provider_event(
                pane,
                json!({
                    "sessionId": "thread-cur",
                    "epoch": "e1",
                    "sequence": 1,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "completionText": "First reply",
                    "completedTurns": 1,
                    "event": {"type": "turn_completed", "turnId": "turn-1"}
                }),
            )
            .await;
        let cursor_after_t1 = {
            let runtimes = manager1.runtimes.lock().await;
            format_cursor(&runtimes[&pane])
        };
        assert!(cursor_after_t1.starts_with("v2:"));

        // Subcase A: Daemon #2 restarts while the Pane stays idle (no new turn during restart).
        // `pane wait --since <v2 cursor>` must NOT fire a false duplicate completion.
        let manager2 = make_manager();
        manager2
            .insert_runtime_with_recovery(pane, "codex".into(), "thread-cur".into(), true)
            .await;
        manager2
            .install_provider_snapshot(
                pane,
                json!({
                    "sessionId": "thread-cur",
                    "sequence": 1,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e2", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                    "turnId": "turn-1",
                    "lastOutcome": {"type": "turn_completed", "turnId": "turn-1"},
                    "completedTurns": 1
                }),
            )
            .await
            .unwrap();
        let idle_wait = manager2
            .cli_pane_wait(LocalPaneWaitRequest {
                pane_id: pane,
                pane_ids: Vec::new(),
                since: Some(cursor_after_t1.clone()),
                since_by_pane: BTreeMap::new(),
                timeout_secs: Some(1),
            })
            .await
            .unwrap();
        assert_eq!(idle_wait.status, LocalPaneWaitStatus::Timeout);

        // Subcase B: Daemon #3 restarts and turn-2 completed during the restart window
        // (`replayedCompletedTurns: 1`). `pane wait --since` must wake immediately.
        let manager3 = make_manager();
        manager3
            .insert_runtime_with_recovery(pane, "codex".into(), "thread-cur".into(), true)
            .await;
        manager3
            .install_provider_snapshot(
                pane,
                json!({
                    "sessionId": "thread-cur",
                    "sequence": 2,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e3", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                    "turnId": "turn-2",
                    "lastOutcome": {"type": "turn_completed", "turnId": "turn-2"},
                    "completionText": "Finished during restart",
                    "completedTurns": 2,
                    "replayedCompletedTurns": 1
                }),
            )
            .await
            .unwrap();
        let completed_wait = manager3
            .cli_pane_wait(LocalPaneWaitRequest {
                pane_id: pane,
                pane_ids: Vec::new(),
                since: Some(cursor_after_t1),
                since_by_pane: BTreeMap::new(),
                timeout_secs: Some(1),
            })
            .await
            .unwrap();
        assert_eq!(completed_wait.status, LocalPaneWaitStatus::Completed);
        assert_eq!(completed_wait.turn_id.as_deref(), Some("turn-2"));
        assert_eq!(
            completed_wait.last_message.as_deref(),
            Some("Finished during restart")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn send_operation_id_deduplicates_across_daemon_restart_while_pane_is_running() {
        let short = Uuid::now_v7().simple().to_string();
        let root = PathBuf::from("/tmp").join(format!("stoa-dedup-{}", &short[..12]));
        std::fs::create_dir_all(&root).unwrap();
        let daemon_id = DaemonId::new();
        let pane = PaneId::new();
        let pool = db::test_pool().await;
        let send_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let send_count_ref = Arc::clone(&send_count);

        let fixture = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, _args| match method {
                "open" => json!({
                    "sessionId": "thread-dedup",
                    "sequence": 1,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e1", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                }),
                "send" => {
                    send_count_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    json!({"accepted": true})
                }
                "catalog" => json!({"models": [], "imageMimeTypes": []}),
                _ => json!({}),
            },
        );
        let host = crate::agent_host::serve_fixture(&root, fixture);
        let make_manager = || {
            AgentManager::new(
                ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
                daemon_id,
                String::new(),
                pool.clone(),
                root.join("uploads"),
                root.clone(),
            )
        };

        let manager1 = make_manager();
        let session1 = manager1
            .start_hosted_session(pane, "codex", root.clone(), None, None, None)
            .await
            .unwrap();
        manager1
            .insert_runtime(pane, "codex".into(), "thread-dedup".into())
            .await;
        manager1
            .adopt_hosted_session(pane, session1, "test")
            .await
            .unwrap();

        let op_id = Uuid::now_v7();
        let first = manager1
            .cli_pane_send(LocalPaneSendRequest {
                operation_id: op_id,
                pane_id: pane,
                text: "run check".into(),
                images: Vec::new(),
                force: false,
                wait: false,
                timeout_secs: None,
            })
            .await
            .unwrap();
        assert_eq!(send_count.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Simulate Daemon restart while the sent prompt turned the Pane into `Running`.
        let manager2 = make_manager();
        manager2
            .insert_runtime(pane, "codex".into(), "thread-dedup".into())
            .await;
        manager2
            .consume_provider_event(
                pane,
                json!({
                    "sessionId": "thread-dedup",
                    "epoch": "e2",
                    "sequence": 2,
                    "lifecycle": "running",
                    "activeTurns": ["turn-1"],
                    "event": {"type": "turn_started", "turnId": "turn-1"}
                }),
            )
            .await;

        let retried = manager2
            .cli_pane_send(LocalPaneSendRequest {
                operation_id: op_id,
                pane_id: pane,
                text: "run check".into(),
                images: Vec::new(),
                force: false,
                wait: false,
                timeout_secs: None,
            })
            .await
            .unwrap();
        assert_eq!(retried.cursor, first.cursor);
        assert_eq!(
            send_count.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "duplicate retry must not resend prompt to Agent Host"
        );

        host.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn opened_panes_seal_origin_for_jobs_agents_and_assistant_and_preserve_on_session_bind() {
        let daemon_id = DaemonId::new();
        let ws_id = WorkspaceId::new();
        let tab_id = TabId::new();
        let caller_agent_pane = PaneId::new();
        let caller_terminal_pane = PaneId::new();
        let recorded_opens = Arc::new(Mutex::new(Vec::<stoa_protocol::StoredAgentOpen>::new()));
        let recorded_opens_route = Arc::clone(&recorded_opens);
        let recorded_binds = Arc::new(Mutex::new(Vec::<stoa_protocol::StoredAgentBind>::new()));
        let recorded_binds_route = Arc::clone(&recorded_binds);

        let mut layout_tab = stoa_domain::Tab::new_terminal(
            tab_id,
            ws_id,
            caller_terminal_pane,
            stoa_domain::Name::new("Work").unwrap(),
        );
        layout_tab
            .split_pane(
                caller_terminal_pane,
                stoa_domain::Pane::root_agent(caller_agent_pane, "codex", "caller-thread".into()),
                stoa_domain::SplitAxis::Horizontal,
                5000,
            )
            .unwrap();
        let layout_response = DaemonLayoutResponse {
            workspaces: vec![stoa_domain::Workspace {
                id: ws_id,
                daemon_id,
                name: stoa_domain::Name::new("Stoa").unwrap(),
                forked: false,
                revision: stoa_domain::Revision::default(),
                tab_ids: vec![tab_id],
            }],
            tabs: vec![layout_tab],
            identities: Vec::new(),
            pane_notifications: BTreeMap::new(),
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let layout_for_route = layout_response.clone();
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/layout",
                get(move || {
                    let layout_response = layout_for_route.clone();
                    async move {
                        Json(AgentManager::fixture_stored_layout(
                            daemon_id,
                            layout_response,
                        ))
                    }
                }),
            )
            .route(
                "/api/daemons/{daemon}/agent-panes/open",
                post(move |Json(req): Json<stoa_protocol::StoredAgentOpen>| {
                    let recorded = Arc::clone(&recorded_opens_route);
                    async move {
                        let pane_id = req.pane_id;
                        let notifications = req.notifications.unwrap_or_default();
                        recorded.lock().await.push(req);
                        Json(stoa_protocol::DaemonRootAgentPaneOpenResponse {
                            daemon_id,
                            workspace_id: ws_id,
                            tab_id,
                            pane_id,
                            notifications,
                        })
                    }
                }),
            )
            .route(
                "/api/daemons/{daemon}/agent-panes/{pane}/session",
                post(move |Json(req): Json<stoa_protocol::StoredAgentBind>| {
                    let recorded = Arc::clone(&recorded_binds_route);
                    async move {
                        recorded.lock().await.push(req);
                        axum::http::StatusCode::NO_CONTENT
                    }
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let root = PathBuf::from("/tmp").join(format!("stoa-origin-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();

        let open_counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let open_counter_clone = Arc::clone(&open_counter);
        let fixture =
            crate::agent_fixture::ProviderFixture::fixture_handler(move |method, _| match method {
                "setEnvironment" => Value::Null,
                "open" => {
                    let n = open_counter_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let session_id = if n == 0 {
                        format!("{PENDING_PROVIDER_SESSION_PREFIX}job-pane")
                    } else {
                        format!("thread-origin-{n}")
                    };
                    json!({
                        "sessionId": session_id,
                        "sequence": 0,
                        "lifecycle": "idle",
                        "timeline": {"epoch": "ep1", "rows": []},
                        "pendingPermissions": [],
                        "subagents": [],
                        "agent": {}
                    })
                }
                "snapshot" => json!({
                    "sessionId": "thread-origin",
                    "sequence": 0,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "ep1", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "agent": {}
                }),
                other => panic!("unexpected provider method {other}"),
            });
        let host = crate::agent_host::serve_fixture(&root, fixture);
        let pool = db::test_pool().await;
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            "cred".into(),
            pool,
            root.join("uploads"),
            root.clone(),
        );
        manager.set_fixture_host_key();

        let base_request = || LocalPaneOpenRequest {
            operation_id: Uuid::now_v7(),
            terminal_pane_id: None,
            provider: "claude".into(),
            cwd: root.clone(),
            resume_session_id: None,
            placement: LocalPaneOpenPlacement::Auto,
            settings: LocalPaneSettings::default(),
            notifications: None,
            prompt: None,
            images: Vec::new(),
            wait: false,
            timeout_secs: None,
            env: None,
        };

        // 1. Job-opened Pane (starts with pending session, then binds native session)
        let job_id = Uuid::now_v7();
        let job_opened = manager
            .open_job_pane(base_request(), job_id, "Daily Report")
            .await
            .unwrap();
        let expected_job_origin = stoa_domain::PaneOrigin::Job {
            job_id: job_id.to_string(),
            job_name: Some("Daily Report".into()),
        };

        // 2. Assistant-opened Pane
        manager.open_assistant_pane(base_request()).await.unwrap();

        // 3. Agent-opened Pane (explicitly resolved via Agent caller in layout)
        manager
            .open_root_pane(
                None,
                base_request(),
                Some(stoa_domain::PaneOrigin::Agent {
                    pane_id: caller_agent_pane,
                }),
                ResumeFailure::ReturnError,
            )
            .await
            .unwrap();

        // 4. Terminal-opened Pane (not an agent -> no origin badge)
        let mut terminal_req = base_request();
        terminal_req.terminal_pane_id = Some(caller_terminal_pane);
        manager.cli_pane_open(None, terminal_req).await.unwrap();

        assert!(is_agent_pane(&layout_response, caller_agent_pane));
        assert!(!is_agent_pane(&layout_response, caller_terminal_pane));

        let opens = recorded_opens.lock().await;
        assert_eq!(opens.len(), 4);
        let decoded_origins: Vec<Option<stoa_domain::PaneOrigin>> = opens
            .iter()
            .map(
                |req| match manager.open_pane(req.content.clone()).unwrap() {
                    PaneContent::RootAgent { origin, .. } => origin,
                    other => panic!("expected RootAgent, got {other:?}"),
                },
            )
            .collect();
        assert_eq!(
            decoded_origins,
            vec![
                Some(expected_job_origin.clone()),
                Some(stoa_domain::PaneOrigin::Assistant),
                Some(stoa_domain::PaneOrigin::Agent {
                    pane_id: caller_agent_pane,
                }),
                None,
            ]
        );
        drop(opens);

        // Verify binding a pending session preserves the Pane's origin in StoredAgentBind.
        let runtime_origin = manager
            .runtimes
            .lock()
            .await
            .get(&job_opened.pane_id)
            .and_then(|rt| rt.origin.clone());
        assert_eq!(runtime_origin, Some(expected_job_origin.clone()));
        manager.report_native_session(
            job_opened.pane_id,
            "claude".into(),
            "native-job-session".into(),
            runtime_origin,
        );
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !recorded_binds.lock().await.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let bind = recorded_binds.lock().await.pop().unwrap();
        match manager.open_pane(bind.content).unwrap() {
            PaneContent::RootAgent {
                provider,
                provider_session_id,
                origin,
            } => {
                assert_eq!(provider, "claude");
                assert_eq!(provider_session_id.as_deref(), Some("native-job-session"));
                assert_eq!(origin, Some(expected_job_origin));
            }
            other => panic!("expected RootAgent, got {other:?}"),
        }

        host.abort();
        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }
}
