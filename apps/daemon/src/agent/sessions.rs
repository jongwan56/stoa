//! Each Agent Pane's provider session in the Agent Host: starting it, adopting and following its
//! events, recording its native identity on the Server, and closing the Pane.
use super::*;

impl AgentManager {
    /// Every provider of the Host's the Host registry starts the same way; a given native session is
    /// resumed, and one the Server already shows in another Pane is reused there.
    pub(super) async fn start_agent_with_publication(
        self: &Arc<Self>,
        request: LocalAgentStartRequest,
        publish: bool,
        // The settings the user chose for the new session; the agent's own defaults fill the rest,
        // and a provider that rejects a choice fails the start.
        settings: Option<Value>,
    ) -> DaemonResult<LocalAgentStartResponse> {
        let provider = request.provider.clone();
        let _resume_guard = self.resume_lock.lock().await;
        let resume = request
            .provider_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        if let Some(thread_id) = &resume
            && let Some(pane_id) = self.thread_panes.lock().await.get(thread_id).copied()
        {
            return Ok(LocalAgentStartResponse {
                pane_id,
                thread_id: thread_id.clone(),
                reused: true,
            });
        }
        let pane_id = request.source_pane_id;
        let cwd = request.cwd.clone();
        let env = request.env.clone();
        let settings = settings.filter(|settings| settings != &json!({}));
        let session = self
            .start_hosted_session(pane_id, &provider, cwd, resume, settings.clone(), env)
            .await?;
        let thread_id = session.session_id.clone();
        if publish {
            match self
                .publish_agent(&DaemonAgentPaneCreateRequest {
                    operation_id: request.operation_id,
                    source_pane_id: request.source_pane_id,
                    provider: provider.clone(),
                    provider_session_id: thread_id.clone(),
                })
                .await
            {
                Ok(created) if created.pane_id != pane_id => {
                    // The Server already shows this native session in another Pane.
                    session.close().await;
                    return Ok(LocalAgentStartResponse {
                        pane_id: created.pane_id,
                        thread_id,
                        reused: true,
                    });
                }
                Ok(_) => {}
                Err(error) => {
                    session.close().await;
                    return Err(error);
                }
            }
        }
        self.insert_runtime(pane_id, provider, thread_id.clone())
            .await;
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            runtime.cwd = Some(request.cwd.to_string_lossy().into_owned());
            runtime.settings = settings;
        }
        self.adopt_hosted_session(pane_id, session, "provider")
            .await?;
        self.persist_runtime_preferences(pane_id).await?;
        if publish {
            self.note_published(pane_id);
        }
        Ok(LocalAgentStartResponse {
            pane_id,
            thread_id,
            reused: false,
        })
    }

    /// Projects a running Agent Host session into the Pane's runtime and follows its events.
    pub(super) async fn adopt_hosted_session(
        self: &Arc<Self>,
        pane_id: PaneId,
        session: HostedAgentSession,
        source: &'static str,
    ) -> DaemonResult<()> {
        // A session that replaces the one this Pane showed has its own timeline; a new stream
        // epoch makes attached clients load it instead of following the old one. Record `cwd`
        // before installing the snapshot so any preferences write during projection keeps it
        // instead of persisting `cwd: null`.
        let session_cwd = session.cwd.to_string_lossy().into_owned();
        let host_generation = session.host_generation();
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            if runtime.provider_state.is_some() {
                runtime.epoch = Uuid::now_v7();
                runtime.sequence = 0;
            }
            runtime.host_generation = Some(host_generation);
            runtime.cwd = Some(session_cwd);
        }
        self.install_provider_snapshot(pane_id, session.provider_snapshot().clone())
            .await?;
        let mut persist = None;
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            runtime.host_update_required = false;
            runtime.recovery_retries = Default::default();
            runtime.metadata.set_blocked_reason(None);
            runtime.metadata.cwd.clone_from(&runtime.cwd);
            self.emit_runtime_metadata(pane_id, runtime);
            let cleared_recovery_block = runtime.recorded_recovery_block.take().is_some();
            if cleared_recovery_block || (source != "provider" && runtime.cwd.is_some()) {
                persist = Some(runtime.durable_preferences());
            }
        }
        if let Some(preferences) = persist
            && let Err(error) =
                db::save_agent_runtime_preferences(&self.pool, pane_id, &preferences).await
        {
            tracing::error!(%error, %pane_id, "Agent runtime preferences could not be persisted");
        }
        let updates = session.subscribe();
        let provider = session.provider.clone();
        if let Some(previous) = self.hosted_sessions.lock().await.insert(pane_id, session) {
            previous.detach();
        }
        self.spawn_event_consumer(pane_id, updates, provider, source);
        if source == "host" {
            self.notify_projection_recovery(pane_id).await;
        }
        Ok(())
    }

    /// Projects a provider session's events until it closes. A lagged receiver has already
    /// lost events, but ending the loop would freeze the Pane on its last state for good.
    fn spawn_event_consumer(
        self: &Arc<Self>,
        pane_id: PaneId,
        mut updates: broadcast::Receiver<AgentHostEvent>,
        provider: String,
        source: &'static str,
    ) {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                match updates.recv().await {
                    Ok(event) => manager.consume_host_event(pane_id, event).await,
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(%pane_id, skipped, provider, source, "Agent events lagged");
                        crate::telemetry::error(
                            crate::telemetry::ErrorKind::EventsLagged,
                            Some(pane_id),
                        )
                        .attr("provider", provider.clone())
                        .attr("source", source)
                        .emit();
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    pub async fn close(self: &Arc<Self>, pane_id: PaneId) {
        // Recovery, handover and close must act on the same Pane in order.
        let _held = self.pane_gate(pane_id).write_owned().await;
        self.pending_draft_panes.lock().await.remove(&pane_id);
        self.draft_creation_locks.lock().await.remove(&pane_id);
        self.session_pickers.lock().await.remove(&pane_id);
        self.launches.lock().await.remove(&pane_id);
        let _ = fs::remove_file(
            self.provider_state_dir
                .join("draft-receipts")
                .join(format!("{pane_id}.json")),
        )
        .await;
        self.work_attachments
            .lock()
            .await
            .retain(|(pane, _), _| *pane != pane_id);
        self.release_work_file_watches(pane_id, None).await;
        let paths = {
            let mut staging = self.staging.lock().await;
            let ids = staging
                .iter()
                .filter_map(|(id, upload)| (upload.pane_id == pane_id).then_some(*id))
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| staging.remove(&id).map(|upload| upload.path))
                .collect::<Vec<_>>()
        };
        for path in paths {
            let _ = fs::remove_file(path).await;
        }
        // What the Pane received since the last save is kept before the Pane goes.
        self.save_conversation_texts().await;
        let Some(runtime) = self.runtimes.lock().await.remove(&pane_id) else {
            return;
        };
        if !runtime.background_tasks.is_empty() {
            self.background_changed();
        }
        if runtime.projection_parent.is_none() {
            self.thread_panes.lock().await.remove(&runtime.thread_id);
        }
        // During startup or while waiting for Host replacement, the Host may already hold a
        // session the Daemon does not follow. Close it at the source as well.
        if let Some(session) = self.hosted_sessions.lock().await.remove(&pane_id) {
            session.close().await;
        } else if runtime.projection_parent.is_none() {
            for endpoint in self.hosts.endpoints() {
                crate::agent_host::close(endpoint, self.daemon_id, pane_id).await;
            }
        }
        if let Err(error) = db::delete_agent_runtime_state(&self.pool, pane_id).await {
            tracing::warn!(%pane_id, %error, "Agent durable runtime state cleanup failed");
        }
        self.forget_pane_gate(pane_id);
        self.notify_handover();
    }

    /// Records the provider's native session on the Server, so restoring or resuming the Pane
    /// does not depend on this Daemon's state. A failure is repaired at the next reconciliation.
    pub(super) fn report_native_session(
        &self,
        pane_id: PaneId,
        provider: String,
        provider_session_id: String,
        origin: Option<stoa_domain::PaneOrigin>,
    ) {
        let Ok((content, retiring_tags)) =
            self.seal_root_agent(&provider, &provider_session_id, origin)
        else {
            return;
        };
        let api = self.api.clone();
        let daemon_id = self.daemon_id;
        let credential = self.credential.clone();
        tokio::spawn(async move {
            let request = stoa_protocol::StoredAgentBind {
                content,
                retiring_tags,
            };
            if let Err(error) = api
                .bind_agent_session(daemon_id, &credential, pane_id, &request)
                .await
            {
                tracing::warn!(%pane_id, %error, "Agent session identity could not be recorded on the Server");
            }
        });
    }

    async fn consume_host_event(self: &Arc<Self>, pane_id: PaneId, event: AgentHostEvent) {
        match event {
            AgentHostEvent::Provider { envelope } => {
                self.consume_provider_event(pane_id, envelope).await
            }
            AgentHostEvent::Error { message } => {
                self.consume_provider_event(pane_id, json!({"disconnected":message}))
                    .await
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    // The fixture Agent Host listens on a Unix socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn new_codex_pane_registers_and_reconnects_without_private_native_calls() {
        use axum::{Json, Router, routing::post};
        use std::sync::atomic::AtomicUsize;
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let registrations = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&registrations);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/api/daemons/{daemon}/agent-panes",
            post(
                move |Json(request): Json<stoa_protocol::StoredAgentCreate>| {
                    let count = Arc::clone(&count);
                    async move {
                        assert_eq!(request.source_pane_id, pane_id);
                        let opened: Value = crate::e2e::open_value(
                            &AgentManager::FIXTURE_HOST_KEY,
                            daemon_id,
                            1,
                            "pane.content",
                            request.content.sealed.as_ref().unwrap(),
                        )
                        .unwrap();
                        assert_eq!(opened["providerSessionId"], "new-empty-thread");
                        assert_eq!(opened["provider"], "codex");
                        count.fetch_add(1, Ordering::SeqCst);
                        Json(json!({"daemonId":daemon_id,"paneId":pane_id}))
                    }
                },
            ),
        );
        let api_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let state_dir = PathBuf::from("/tmp").join(format!("stoa-new-codex-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let opens = Arc::new(AtomicUsize::new(0));
        let opened = Arc::clone(&opens);
        let snapshot = json!({"sessionId":"new-empty-thread","sequence":0,"lifecycle":"idle",
            "timeline":{"epoch":"empty-thread","rows":[]},"pendingPermissions":[],"subagents":[],
            "agent":{"model":"test-model","thinkingOptionId":"medium","currentModeId":"default"}});
        let runtime = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, args| match method {
                "setEnvironment" => Value::Null,
                "open" => {
                    // The original provider finds Codex itself and starts a new thread.
                    assert_eq!(args[0]["config"]["provider"], "codex");
                    assert!(args[0]["persistence"].is_null());
                    opened.fetch_add(1, Ordering::SeqCst);
                    snapshot.clone()
                }
                "snapshot" => snapshot.clone(),
                method => {
                    panic!("new/resumed Pane must only use the public the Host flow, got {method}")
                }
            },
        );
        let host = crate::agent_host::serve_fixture(&state_dir, runtime);
        let pool = db::test_pool().await;
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            state_dir.join("uploads"),
            state_dir.clone(),
        );
        manager.set_fixture_host_key();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            manager.start_agent(LocalAgentStartRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: pane_id,
                cwd: state_dir.clone(),
                provider: "codex".into(),
                provider_session_id: None,
                env: None,
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(result.pane_id, pane_id);
        assert_eq!(result.thread_id, "new-empty-thread");
        assert_eq!(registrations.load(Ordering::SeqCst), 1);
        // A restarted Daemon attaches to the same still-running Host session.
        for session in manager.hosted_sessions.lock().await.values() {
            session.detach();
        }
        let restarted = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool,
            state_dir.join("uploads"),
            state_dir.clone(),
        );
        restarted
            .reconcile(
                vec![AgentPaneInventory {
                    pane_id,
                    parent_pane_id: None,
                    provider: "codex".into(),
                    provider_session_id: result.thread_id.clone(),
                    cwd: None,
                    origin: None,
                }],
                &std::collections::HashSet::new(),
            )
            .await;
        assert_eq!(restarted.recovery_pending_count().await, 0);
        assert_eq!(
            restarted.runtimes.lock().await[&pane_id].thread_id,
            result.thread_id
        );
        assert_eq!(opens.load(Ordering::SeqCst), 1);
        assert_eq!(registrations.load(Ordering::SeqCst), 1);
        for session in restarted.hosted_sessions.lock().await.values() {
            session.detach();
        }
        host.abort();
        api_server.abort();
        fs::remove_dir_all(state_dir).await.unwrap();
    }

    async fn start_from_cli(
        manager: &Arc<AgentManager>,
        cwd: &Path,
    ) -> DaemonResult<LocalAgentStartResponse> {
        tokio::time::timeout(
            Duration::from_secs(5),
            manager.start_agent(LocalAgentStartRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: PaneId::new(),
                cwd: cwd.to_path_buf(),
                provider: "codex".into(),
                provider_session_id: None,
                env: None,
            }),
        )
        .await
        .unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cli_session_starts_with_the_agents_own_settings_whatever_other_panes_chose() {
        use axum::{Json, Router, routing::post};
        let daemon_id = DaemonId::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/api/daemons/{daemon}/agent-panes",
            post(
                move |Json(request): Json<stoa_protocol::StoredAgentCreate>| async move {
                    Json(json!({"daemonId":daemon_id,"paneId":request.source_pane_id}))
                },
            ),
        );
        let api_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let state_dir = PathBuf::from("/tmp").join(format!("stoa-cli-choices-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let opened = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let opens = Arc::clone(&opened);
        let snapshots = std::sync::Mutex::new(HashMap::<Value, Value>::new());
        let runtime = crate::agent_fixture::ProviderFixture::fixture_results(
            move |method, args| match method {
                "setEnvironment" => Ok(Value::Null),
                "open" => {
                    let mut settings = args[0]["config"].clone();
                    if let Some(config) = settings.as_object_mut() {
                        config.remove("provider");
                        config.remove("cwd");
                    }
                    opens.lock().unwrap().push(settings.clone());
                    let thread = format!("thread-{}", args[0]["paneId"].as_str().unwrap());
                    let snapshot = json!({"sessionId":thread,"sequence":0,"lifecycle":"idle",
                        "timeline":{"epoch":thread,"rows":[]},"pendingPermissions":[],"subagents":[]});
                    snapshots
                        .lock()
                        .unwrap()
                        .insert(args[0]["paneId"].clone(), snapshot.clone());
                    Ok(snapshot)
                }
                "snapshot" => Ok(snapshots.lock().unwrap()[&args[0]].clone()),
                method => panic!("a CLI start only opens its session, got {method}"),
            },
        );
        let host = crate::agent_host::serve_fixture(&state_dir, runtime);
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            db::test_pool().await,
            state_dir.join("uploads"),
            state_dir.clone(),
        );
        manager.set_fixture_host_key();

        start_from_cli(&manager, &state_dir).await.unwrap();
        // Choices made in another Codex Pane stay with that Pane; a change the provider rejected
        // is not one.
        let other = PaneId::new();
        manager
            .insert_runtime(other, "codex".into(), "other-thread".into())
            .await;
        let answer = |kind: &str, accepted: bool| {
            json!({"messages":[{"type":kind,"payload":{"requestId":"r","agentId":other,
                "accepted":accepted,"error":null}}],"snapshot":{"agent":{"model":"gpt-6-astra"}}})
        };
        for (request, result) in [
            (
                json!({"type":"set_agent_mode_request","agentId":other,"modeId":"full-access","requestId":"r"}),
                answer("set_agent_mode_response", true),
            ),
            (
                json!({"type":"set_agent_thinking_request","agentId":other,"thinkingOptionId":"max","requestId":"r"}),
                answer("set_agent_thinking_response", true),
            ),
            (
                json!({"type":"set_agent_model_request","agentId":other,"modelId":"gpt-5","requestId":"r"}),
                answer("set_agent_model_response", false),
            ),
        ] {
            manager.record_choice(other, &request, &result).await;
        }
        assert_eq!(
            manager.runtimes.lock().await[&other].settings,
            Some(json!({"modeId":"full-access","thinkingOptionId":"max"}))
        );
        start_from_cli(&manager, &state_dir).await.unwrap();
        assert_eq!(*opened.lock().unwrap(), [json!({}), json!({})]);
        for session in manager.hosted_sessions.lock().await.values() {
            session.detach();
        }
        host.abort();
        api_server.abort();
        fs::remove_dir_all(state_dir).await.unwrap();
    }
}
