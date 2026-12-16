//! Commands from a Web attachment of an Agent Pane: attach, uploads, subagents and provider
//! actions, each run once per operation ID with a durable receipt.
use super::*;

impl AgentManager {
    pub async fn handle(self: &Arc<Self>, message: AgentClientMessage) {
        if self.handle_work_message(&message).await {
            return;
        }
        match message {
            AgentClientMessage::Attach {
                pane_id,
                attachment_id,
                stream_epoch,
                after_sequence,
                snapshot_base,
            } => {
                let started = Instant::now();
                // A Pane being published, or one the first inventory brings, is waited for on
                // `resume_lock` inside: every start holds it until its runtime is in place.
                if let Err(error) = self.recover_hosted_session(pane_id).await {
                    let error = if self.runtimes.lock().await.contains_key(&pane_id)
                        || crate::agent_host::update_required(&error)
                    {
                        error
                    } else {
                        unknown_pane()
                    };
                    self.refuse_attach(pane_id, attachment_id, started, &error)
                        .await;
                    return;
                }
                let base = if let Some(id) = snapshot_base {
                    self.runtimes
                        .lock()
                        .await
                        .get(&pane_id)
                        .filter(|runtime| {
                            runtime.snapshot_transfer == Some(id)
                                && Some(runtime.epoch) == stream_epoch
                                && after_sequence.is_some_and(|seq| seq <= runtime.sequence)
                        })
                        .and_then(|runtime| runtime.provider_state.as_ref())
                        .map(|state| (id, Arc::clone(state)))
                } else {
                    None
                };
                if let Err(error) = self.refresh_provider_snapshot(pane_id).await {
                    self.refuse_attach(pane_id, attachment_id, started, &error)
                        .await;
                    return;
                }
                let runtime_wait = started.elapsed();
                let lock_started = Instant::now();
                let (lock_wait, snapshot_ms, items) = {
                    let mut runtimes = self.runtimes.lock().await;
                    let lock_wait = lock_started.elapsed();
                    let Some(runtime) = runtimes.get_mut(&pane_id) else {
                        record_unavailable_attach(pane_id, attachment_id, started);
                        return;
                    };
                    let snapshot_started = Instant::now();
                    runtime.attachments.insert(attachment_id);
                    let mut value = snapshot(runtime);
                    if Some(runtime.epoch) == stream_epoch
                        && let Some((id, prior)) = base
                        && let Some(state) = value.provider_state.as_mut()
                    {
                        super::snapshot_delta::encode(state, id, &prior);
                    }
                    let transfer_id = Uuid::now_v7();
                    runtime.snapshot_transfer = Some(transfer_id);
                    let items = value.items.len();
                    self.emit(AgentDaemonMessage::Snapshot {
                        pane_id,
                        attachment_id,
                        transfer_id,
                        chunk_index: 0,
                        chunk_count: 1,
                        snapshot: Box::new(value),
                    });
                    (lock_wait, snapshot_started.elapsed(), items)
                };
                crate::telemetry::event("daemon.agent_attach_handled")
                    .duration(started.elapsed())
                    .value("runtimeWaitMs", runtime_wait.as_secs_f64() * 1_000.0)
                    .value("lockWaitMs", lock_wait.as_secs_f64() * 1_000.0)
                    .value("snapshotMs", snapshot_ms.as_secs_f64() * 1_000.0)
                    .value("items", items as f64)
                    .attr("pane", pane_id.to_string())
                    .attr("result", "snapshot")
                    .trace(attachment_id.as_u128())
                    .emit();
                if started.elapsed() >= Duration::from_secs(3) {
                    tracing::warn!(%pane_id, trace = %attachment_id,
                        elapsed_ms = started.elapsed().as_millis(),
                        runtime_wait_ms = runtime_wait.as_millis(),
                        lock_wait_ms = lock_wait.as_millis(),
                        snapshot_ms = snapshot_ms.as_millis(),
                        "Agent attach runtime slow");
                }
            }
            AgentClientMessage::UploadStart {
                pane_id,
                attachment_id,
                operation_id,
                sequence,
                upload_attempt_id,
                attachment,
            } => {
                let mut offset = None;
                let accepted = self
                    .run_command(pane_id, attachment_id, operation_id, sequence, || async {
                        offset = Some(
                            self.upload_start(pane_id, upload_attempt_id, attachment)
                                .await
                                .map_err(uploads::unsaved)?,
                        );
                        Ok(())
                    })
                    .await;
                self.emit_upload_receipt(pane_id, attachment_id, operation_id, accepted, offset);
            }
            AgentClientMessage::UploadChunk {
                pane_id,
                attachment_id,
                operation_id,
                sequence,
                upload_attempt_id,
                file_id,
                offset,
                data,
            } => {
                let accepted = self
                    .run_command(pane_id, attachment_id, operation_id, sequence, || async {
                        self.upload_chunk(pane_id, upload_attempt_id, file_id, offset, data)
                            .await
                            .map_err(uploads::unsaved)
                    })
                    .await;
                self.emit_receipt(pane_id, attachment_id, operation_id, accepted);
            }
            AgentClientMessage::UploadComplete {
                pane_id,
                attachment_id,
                operation_id,
                sequence,
                upload_attempt_id,
                file_id,
            } => {
                let accepted = self
                    .run_command(pane_id, attachment_id, operation_id, sequence, || async {
                        self.upload_complete(
                            pane_id,
                            attachment_id,
                            operation_id,
                            upload_attempt_id,
                            file_id,
                        )
                        .await
                        .map_err(uploads::unsaved)
                    })
                    .await;
                self.emit_receipt(pane_id, attachment_id, operation_id, accepted);
            }
            AgentClientMessage::OpenSubagent {
                pane_id,
                attachment_id,
                operation_id,
                sequence,
                subagent_id,
            } => {
                let accepted = self
                    .run_command(pane_id, attachment_id, operation_id, sequence, || async {
                        self.open_subagent(pane_id, attachment_id, operation_id, subagent_id)
                            .await
                    })
                    .await;
                self.emit_receipt(pane_id, attachment_id, operation_id, accepted);
            }
            AgentClientMessage::ForkAgent {
                pane_id,
                attachment_id,
                operation_id,
                sequence,
                boundary,
                placement,
            } => {
                let accepted = self
                    .run_command(pane_id, attachment_id, operation_id, sequence, || async {
                        self.fork_agent(pane_id, attachment_id, operation_id, boundary, placement)
                            .await
                    })
                    .await;
                self.emit_receipt(pane_id, attachment_id, operation_id, accepted);
            }
            AgentClientMessage::ProviderAction {
                pane_id,
                attachment_id,
                operation_id,
                sequence,
                action,
            } => {
                let output = Arc::new(std::sync::Mutex::new(None));
                let sink = Arc::clone(&output);
                let result = self
                    .run_command(
                        pane_id,
                        attachment_id,
                        operation_id,
                        sequence,
                        || async move {
                            let value = self.provider_action(pane_id, action).await?;
                            *sink.lock().unwrap_or_else(|error| error.into_inner()) = value;
                            Ok(())
                        },
                    )
                    .await;
                if let Some(result) = output
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .take()
                {
                    self.emit(AgentDaemonMessage::ProviderActionResult {
                        pane_id,
                        attachment_id,
                        operation_id,
                        result,
                    });
                }
                self.emit_receipt(pane_id, attachment_id, operation_id, result);
            }
            AgentClientMessage::Detach {
                pane_id,
                attachment_id,
            } => {
                if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
                    runtime.attachment_sequences.remove(&attachment_id);
                    runtime.attachments.remove(&attachment_id);
                }
            }
        }
    }

    async fn provider_action(
        self: &Arc<Self>,
        pane_id: PaneId,
        action: AgentProviderAction,
    ) -> DaemonResult<Option<AgentProviderActionResult>> {
        let AgentProviderAction::Provider { method, args } = action;
        let value = match method.as_str() {
            "createDraft" => self.open_draft(pane_id, &args[0]).await?,
            // Bytes of the Pane's own attachments, such as sent images, for its clients to show.
            "attachmentDownload" => self.attachment_download(pane_id, &args).await?,
            // A Host file a link in the Pane names, which Stoa cannot show, for its client to save.
            "downloadFile" => {
                super::workspace_files::link_download(&self.file_downloads, &args[0]).await?
            }
            // A choice saved into the Pane's agent's own settings for its directory.
            "saveNativeSettings" => self.save_native_settings(pane_id, &args[0]).await?,
            // Its user is about to write a prompt: the agent's process starts meanwhile. A Pane
            // whose session cannot do that now answers no; its prompt then starts the process.
            "prepare" => {
                self.jit_handover_if_outdated(pane_id).await;
                self.call_hosted_session(pane_id, "prepare", json!([]))
                    .await
                    .unwrap_or(json!(false))
            }
            // The Web conversation only sends, reads history and exchanges original
            // the Host protocol messages; every other agent operation is a protocol message.
            "send" | "protocol" | "history" => {
                let settings_request = (method == "protocol"
                    && settings::changes_settings(&args[0]))
                .then(|| args[0].clone());
                if method == "send" || settings_request.is_some() {
                    self.jit_handover_if_outdated(pane_id).await;
                }
                let value = self.call_hosted_session(pane_id, &method, args).await?;
                if let Some(request) = settings_request {
                    self.record_choice(pane_id, &request, &value).await;
                }
                value
            }
            // A page newer than this Daemon can ask for what it does not know yet.
            method => {
                return Err(DaemonError::UnsupportedRequest {
                    method: method.to_owned(),
                });
            }
        };
        Ok(Some(AgentProviderActionResult::Provider { value }))
    }

    pub(super) async fn run_command<F, Fut>(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        sequence: u64,
        action: F,
    ) -> OperationResult
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = DaemonResult<()>>,
    {
        {
            let mut runtimes = self.runtimes.lock().await;
            let Some(runtime) = runtimes.get_mut(&pane_id) else {
                return OperationResult::new(false, "unknown_agent_pane");
            };
            if runtime.host_update_required {
                return OperationResult::new(false, "agent_host_update_required");
            }
            if runtime.recovering() {
                return OperationResult::new(false, "agent_recovering");
            }
            if runtime.history_unavailable() {
                return OperationResult::new(false, "agent_history_unavailable");
            }
            if let Some(result) = runtime.operations.get(operation_id) {
                return result;
            }
            let previous = runtime
                .attachment_sequences
                .entry(attachment_id)
                .or_insert(0);
            if sequence <= *previous {
                return OperationResult::new(false, "out_of_order_command");
            }
            *previous = sequence;
        }
        match db::claim_agent_operation(&self.pool, pane_id, operation_id).await {
            Ok(db::AgentOperationClaim::Claimed) => {}
            Ok(db::AgentOperationClaim::Completed {
                accepted,
                code,
                refusal,
            }) => {
                let result = OperationResult {
                    accepted,
                    code,
                    refusal,
                };
                if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
                    runtime.operations.insert(operation_id, result.clone());
                }
                return result;
            }
            Ok(db::AgentOperationClaim::OutcomeUnknown) => {
                return OperationResult::new(false, "operation_outcome_unknown");
            }
            Err(error) => {
                tracing::error!(%error, %pane_id, %operation_id, "Agent operation could not be claimed durably");
                return OperationResult::new(false, "operation_receipt_unavailable");
            }
        }
        let result = match action().await {
            Ok(()) => OperationResult::new(true, "accepted"),
            Err(error) => OperationResult::failed(&error),
        };
        if let Err(error) = db::finish_agent_operation(
            &self.pool,
            pane_id,
            operation_id,
            result.accepted,
            &result.code,
            result.refusal,
        )
        .await
        {
            tracing::error!(%error, %pane_id, %operation_id, "Agent operation result could not be persisted");
            return OperationResult::new(false, "operation_outcome_unknown");
        }
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
            runtime.operations.insert(operation_id, result.clone());
        }
        result
    }

    pub(super) fn emit_receipt(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        result: OperationResult,
    ) {
        self.emit_upload_receipt(pane_id, attachment_id, operation_id, result, None);
    }

    pub(super) fn emit_upload_receipt(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        operation_id: Uuid,
        result: OperationResult,
        offset: Option<u64>,
    ) {
        self.emit(AgentDaemonMessage::CommandReceipt {
            upload_offset: offset.filter(|&n| result.accepted && n > 0),
            pane_id,
            attachment_id,
            operation_id,
            accepted: result.accepted,
            code: result.code,
            refusal: result.refusal,
        });
    }

    async fn open_subagent(
        self: &Arc<Self>,
        pane_id: PaneId,
        client_attachment_id: Uuid,
        operation_id: Uuid,
        subagent_id: String,
    ) -> DaemonResult<()> {
        let _lifecycle_guard = self.resume_lock.lock().await;
        let (parent_pane_id, provider, subagent) = {
            let runtimes = self.runtimes.lock().await;
            // A subagent Pane opens its nested subagents from the parent that owns them.
            let owner = runtimes
                .get(&pane_id)
                .and_then(|runtime| runtime.projection_parent)
                .unwrap_or(pane_id);
            runtimes.get(&owner).and_then(|runtime| {
                runtime
                    .subagents
                    .get(&subagent_id)
                    .cloned()
                    .map(|subagent| (owner, runtime.provider.clone(), subagent))
            })
        }
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.commands.subagentNotFound"
            ))
        })?;
        let projection_pane_id = PaneId::new();
        let response = self
            .publish_subagent(&DaemonSubagentProjectionCreateRequest {
                operation_id,
                parent_pane_id,
                pane_id: projection_pane_id,
                provider: provider.clone(),
                provider_subagent_id: subagent.thread_id.clone(),
            })
            .await?;
        self.insert_projection(
            response.pane_id,
            parent_pane_id,
            &provider,
            &subagent.thread_id,
        )
        .await;
        self.refresh_provider_snapshot(response.pane_id).await?;
        self.emit(AgentDaemonMessage::ProjectionCreated {
            pane_id,
            attachment_id: client_attachment_id,
            operation_id,
            projection_pane_id: response.pane_id,
        });
        Ok(())
    }

    /// Copies a Root Agent's native conversation through the turn `boundary` names into a new
    /// native session and opens it as a Root Agent Pane where the original Fork menu asked. The
    /// copy starts with the source's settings; the source keeps its own session.
    async fn fork_agent(
        self: &Arc<Self>,
        pane_id: PaneId,
        client_attachment_id: Uuid,
        operation_id: Uuid,
        boundary: Value,
        placement: AgentForkPlacement,
    ) -> DaemonResult<()> {
        let _lifecycle_guard = self.resume_lock.lock().await;
        let (provider, cwd, settings) = self
            .runtimes
            .lock()
            .await
            .get(&pane_id)
            .filter(|runtime| runtime.projection_parent.is_none())
            .map(|runtime| {
                let provider = runtime.provider.clone();
                (provider, runtime.cwd.clone(), runtime.settings.clone())
            })
            .ok_or_else(|| DaemonError::configuration("Only a Root Agent forks its session"))?;
        let cwd = cwd.ok_or_else(unknown_directory)?;
        let forked = self
            .call_hosted_session(pane_id, "fork", json!([boundary]))
            .await?;
        let session_id = forked["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| DaemonError::configuration("The provider named no forked session"))?
            .to_owned();
        let fork_pane_id = PaneId::new();
        let session = self
            .start_hosted_session(
                fork_pane_id,
                &provider,
                PathBuf::from(&cwd),
                Some(session_id.clone()),
                settings.clone(),
                None,
            )
            .await?;
        let request = DaemonAgentForkCreateRequest {
            operation_id,
            source_pane_id: pane_id,
            pane_id: fork_pane_id,
            provider: provider.clone(),
            provider_session_id: session_id.clone(),
            placement,
        };
        let created = match self.publish_fork(&request).await {
            Ok(created) => created,
            Err(error) => {
                session.close().await;
                return Err(error);
            }
        };
        if created.pane_id == fork_pane_id {
            self.insert_runtime(fork_pane_id, provider, session_id)
                .await;
            if let Some(runtime) = self.runtimes.lock().await.get_mut(&fork_pane_id) {
                runtime.cwd = Some(cwd);
                runtime.settings = settings;
            }
            self.adopt_hosted_session(fork_pane_id, session, "provider")
                .await?;
            self.persist_runtime_preferences(fork_pane_id).await?;
            self.note_published(fork_pane_id);
        } else {
            // The Server already shows this native session in another Pane.
            session.close().await;
        }
        self.emit(AgentDaemonMessage::ForkCreated {
            pane_id,
            attachment_id: client_attachment_id,
            operation_id,
            fork_pane_id: created.pane_id,
        });
        Ok(())
    }

    /// Answers an attach that cannot show the Pane with why: a session coming back, an older
    /// Agent Host to replace, or a failure.
    async fn refuse_attach(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        started: Instant,
        error: &DaemonError,
    ) {
        record_unavailable_attach(pane_id, attachment_id, started);
        let (code, message) = if crate::agent_host::update_required(error) {
            ("agent_host_update_required", error.user_message())
        } else if matches!(error, DaemonError::AgentRecovering) {
            let runtimes = self.runtimes.lock().await;
            let notice = runtimes
                .get(&pane_id)
                .and_then(|runtime| runtimes.get(&runtime.projection_parent.unwrap_or(pane_id)))
                .and_then(|runtime| runtime.metadata.blocked_reason_text.as_ref())
                .filter(|reason| super::recovery::is_recovery_retry_notice(reason));
            (
                "agent_recovering",
                notice.map_or_else(|| error.user_message(), AgentText::render),
            )
        } else {
            ("agent_resume_failed", error.user_message())
        };
        self.emit(AgentDaemonMessage::Error {
            pane_id,
            attachment_id: Some(attachment_id),
            code: code.into(),
            message,
            message_text: None,
        });
    }
}

fn record_unavailable_attach(pane_id: PaneId, attachment_id: Uuid, started: Instant) {
    crate::telemetry::event("daemon.agent_attach_handled")
        .duration(started.elapsed())
        .attr("pane", pane_id.to_string())
        .attr("result", "unavailable")
        .trace(attachment_id.as_u128())
        .emit();
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[tokio::test]
    async fn a_command_for_an_unknown_pane_is_refused_without_running() {
        let manager = test_manager().await;
        let result = manager
            .run_command(PaneId::new(), Uuid::now_v7(), Uuid::now_v7(), 1, || async {
                panic!("a command for an unknown Pane must not run")
            })
            .await;
        assert!(!result.accepted);
        assert_eq!(result.code, "unknown_agent_pane");
    }

    // The fixture Agent Host listens on a Unix socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_fork_opens_the_copied_session_in_its_own_pane_with_the_source_settings() {
        use axum::{Json, Router, routing::post};
        let daemon_id = DaemonId::new();
        let source = PaneId::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let published = Arc::new(std::sync::Mutex::new(Vec::new()));
        let publications = Arc::clone(&published);
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/agent-panes",
                post(
                    move |Json(request): Json<stoa_protocol::StoredAgentCreate>| async move {
                        Json(json!({"daemonId":daemon_id,"paneId":request.source_pane_id}))
                    },
                ),
            )
            .route(
                "/api/daemons/{daemon}/agent-forks",
                post(move |Json(request): Json<stoa_protocol::StoredAgentFork>| {
                    let publications = Arc::clone(&publications);
                    async move {
                        let pane_id = request.pane_id;
                        publications.lock().unwrap().push(request);
                        Json(json!({"paneId":pane_id}))
                    }
                }),
            );
        let api_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let state_dir = PathBuf::from("/tmp").join(format!("stoa-fork-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let opened = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let opens = Arc::clone(&opened);
        let runtime =
            crate::agent_fixture::ProviderFixture::fixture_handler(move |method, args| {
                let thread = match method {
                    "setEnvironment" => return Value::Null,
                    "open" => {
                        opens.lock().unwrap().push(args[0].clone());
                        args[0]["persistence"]["sessionId"]
                            .as_str()
                            .unwrap_or("source-thread")
                            .to_owned()
                    }
                    "snapshot" => "source-thread".to_owned(),
                    "fork" => {
                        assert_eq!(args, json!([source, {"boundaryMessageId":"answer-1"}]));
                        return json!({"sessionId":"forked-thread"});
                    }
                    method => panic!("a fork only copies and opens sessions, got {method}"),
                };
                json!({"sessionId":thread,"sequence":0,"lifecycle":"idle",
                "timeline":{"epoch":thread,"rows":[]},"pendingPermissions":[],"subagents":[],
                "agent":{"model":"gpt-x","thinkingOptionId":"high","currentModeId":"auto"}})
            });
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
        manager
            .start_agent(LocalAgentStartRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: source,
                cwd: state_dir.clone(),
                provider: "codex".into(),
                provider_session_id: None,
                env: None,
            })
            .await
            .unwrap();
        // The source's user chose its model, thinking and mode.
        settings::keep_chosen(
            manager.runtimes.lock().await.get_mut(&source).unwrap(),
            &json!({"model":"gpt-x","thinkingOptionId":"high","modeId":"auto"}),
        );
        let mut events = manager.subscribe();
        let (attachment_id, operation_id) = (Uuid::now_v7(), Uuid::now_v7());
        tokio::time::timeout(
            Duration::from_secs(5),
            manager.handle(AgentClientMessage::ForkAgent {
                pane_id: source,
                attachment_id,
                operation_id,
                sequence: 1,
                boundary: json!({"boundaryMessageId":"answer-1"}),
                placement: AgentForkPlacement::Workspace,
            }),
        )
        .await
        .unwrap();

        let publication = published.lock().unwrap().pop().unwrap();
        let content: Value = crate::e2e::open_value(
            &AgentManager::FIXTURE_HOST_KEY,
            daemon_id,
            1,
            "pane.content",
            publication.content.sealed.as_ref().unwrap(),
        )
        .unwrap();
        assert_eq!(publication.operation_id, operation_id);
        assert_eq!(publication.source_pane_id, source);
        assert_eq!(content["provider"], "codex");
        assert_eq!(content["providerSessionId"], "forked-thread");
        assert_eq!(publication.placement, AgentForkPlacement::Workspace);
        // The copy resumes in its own Pane with the source's settings.
        let open = opened.lock().unwrap().pop().unwrap();
        assert_eq!(open["paneId"], json!(publication.pane_id));
        assert_eq!(open["persistence"]["sessionId"], "forked-thread");
        assert_eq!(
            (
                &open["config"]["model"],
                &open["config"]["thinkingOptionId"],
                &open["config"]["modeId"]
            ),
            (&json!("gpt-x"), &json!("high"), &json!("auto"))
        );
        assert_eq!(
            manager.runtimes.lock().await[&publication.pane_id].thread_id,
            "forked-thread"
        );
        assert_eq!(
            manager.runtimes.lock().await[&source].thread_id,
            "source-thread"
        );
        let mut created = None;
        let mut accepted = None;
        while let Ok(event) = events.try_recv() {
            match event {
                AgentDaemonMessage::ForkCreated { fork_pane_id, .. } => {
                    created = Some(fork_pane_id)
                }
                AgentDaemonMessage::CommandReceipt {
                    operation_id: receipt,
                    accepted: value,
                    ..
                } if receipt == operation_id => accepted = Some(value),
                _ => {}
            }
        }
        assert_eq!(created, Some(publication.pane_id));
        assert_eq!(accepted, Some(true));
        for session in manager.hosted_sessions.lock().await.values() {
            session.detach();
        }
        host.abort();
        api_server.abort();
        fs::remove_dir_all(state_dir).await.unwrap();
    }

    #[tokio::test]
    async fn commands_out_of_order_on_an_attachment_are_refused() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "thread".into())
            .await;
        let (attachment, first) = (Uuid::now_v7(), Uuid::now_v7());
        let accepted = manager
            .run_command(pane, attachment, first, 2, || async { Ok(()) })
            .await;
        assert!(accepted.accepted);
        for sequence in [2, 1] {
            let refused = manager
                .run_command(pane, attachment, Uuid::now_v7(), sequence, || async {
                    panic!("an out-of-order command must not run")
                })
                .await;
            assert!(!refused.accepted);
            assert_eq!(refused.code, "out_of_order_command");
        }
        // A repeated operation is answered from its receipt before its order is checked.
        let repeated = manager
            .run_command(pane, attachment, first, 1, || async {
                panic!("a repeated operation must not run again")
            })
            .await;
        assert!(repeated.accepted);
        // Each attachment keeps its own order.
        let other = manager
            .run_command(pane, Uuid::now_v7(), Uuid::now_v7(), 1, || async { Ok(()) })
            .await;
        assert!(other.accepted);
        let next = manager
            .run_command(pane, attachment, Uuid::now_v7(), 3, || async { Ok(()) })
            .await;
        assert!(next.accepted);
    }

    #[tokio::test]
    async fn a_command_whose_receipt_cannot_be_recorded_does_not_run() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "thread".into())
            .await;
        let attachment = Uuid::now_v7();
        // The receipt store fails, as after losing the database.
        manager.pool.close().await;
        let refused = manager
            .run_command(pane, attachment, Uuid::now_v7(), 1, || async {
                panic!("a command without a durable receipt must not run")
            })
            .await;
        assert!(!refused.accepted);
        assert_eq!(refused.code, "operation_receipt_unavailable");
        // The attachment's order advanced before the receipt was claimed.
        let retried = manager
            .run_command(pane, attachment, Uuid::now_v7(), 1, || async {
                panic!("an out-of-order command must not run")
            })
            .await;
        assert_eq!(retried.code, "out_of_order_command");
    }

    /// What a page is told while the Daemon takes a Pane's session back, in this computer's
    /// language as these requests come from outside any device's scope.
    #[cfg(unix)]
    fn reconnecting() -> String {
        DaemonError::AgentRecovering.to_string()
    }

    /// A Pane this Daemon opens in an Agent Host when exercising request refusals.
    #[cfg(unix)]
    struct HostedAgent {
        manager: Arc<AgentManager>,
        daemon_id: DaemonId,
        pane: PaneId,
        state_dir: PathBuf,
        host: tokio::task::JoinHandle<()>,
        api_server: tokio::task::JoinHandle<()>,
    }

    #[cfg(unix)]
    impl HostedAgent {
        async fn start() -> Self {
            use axum::{Json, Router, routing::post};
            let daemon_id = DaemonId::new();
            let pane = PaneId::new();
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
            let state_dir = PathBuf::from("/tmp").join(format!("stoa-refusal-{}", Uuid::now_v7()));
            std::fs::create_dir_all(&state_dir).unwrap();
            // A Codex that opens one thread and leaves every other request unanswered.
            let script = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"userAgent":"codex-cli/0.170.0"}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{"id":%s,"result":{"thread":{"id":"thread","cliVersion":"0.170.0"}}}\n' "$id"
      ;;
    *'"method":"thread/backgroundTerminals/list"'*)
      printf '{"id":%s,"result":{"terminals":[]}}\n' "$id"
      ;;
  esac
done
"#;
            let home = crate::agent_runtime::native::provider_home(&state_dir);
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(
                home.join("config.json"),
                serde_json::to_vec(&json!({"version":1,"agents":{"providers":{
                    "codex":{"command":["/bin/sh","-c",script]}
                }}}))
                .unwrap(),
            )
            .unwrap();
            let host = crate::agent_host::serve_thin(&state_dir);
            let manager = AgentManager::new(
                ServerApi::new(url.parse().unwrap()).unwrap(),
                daemon_id,
                String::new(),
                db::test_pool().await,
                state_dir.join("uploads"),
                state_dir.clone(),
            );
            manager.set_fixture_host_key();
            manager
                .start_agent(LocalAgentStartRequest {
                    operation_id: Uuid::now_v7(),
                    source_pane_id: pane,
                    cwd: state_dir.clone(),
                    provider: "codex".into(),
                    provider_session_id: None,
                    env: None,
                })
                .await
                .unwrap();
            Self {
                manager,
                daemon_id,
                pane,
                state_dir,
                host,
                api_server,
            }
        }

        /// What a page is told when the Pane refuses `method`: the receipt's code, which it shows.
        async fn refusal(&self, method: &str, args: Value) -> Option<String> {
            self.refused(method, args).await.map(|(code, _)| code)
        }

        /// The receipt's code and kind of refusal when the Pane refuses `method`.
        async fn refused(
            &self,
            method: &str,
            args: Value,
        ) -> Option<(String, Option<stoa_protocol::AgentCommandRefusal>)> {
            let mut events = self.manager.subscribe();
            let operation_id = Uuid::now_v7();
            self.manager
                .handle(AgentClientMessage::ProviderAction {
                    pane_id: self.pane,
                    attachment_id: Uuid::now_v7(),
                    operation_id,
                    sequence: 1,
                    action: AgentProviderAction::Provider {
                        method: method.into(),
                        args,
                    },
                })
                .await;
            let mut code = None;
            while let Ok(event) = events.try_recv() {
                if let AgentDaemonMessage::CommandReceipt {
                    operation_id: receipt,
                    accepted: false,
                    code: words,
                    refusal,
                    ..
                } = event
                    && receipt == operation_id
                {
                    code = Some((words, refusal));
                }
            }
            code
        }

        /// What a page that opens `pane` is told when it cannot show the conversation.
        /// The code and text an attach to the Pane is refused with.
        async fn attach_error(&self, pane: PaneId) -> Option<(String, String)> {
            let mut events = self.manager.subscribe();
            self.manager
                .handle(AgentClientMessage::Attach {
                    pane_id: pane,
                    attachment_id: Uuid::now_v7(),
                    stream_epoch: None,
                    after_sequence: None,
                    snapshot_base: None,
                })
                .await;
            let mut error = None;
            while let Ok(event) = events.try_recv() {
                if let AgentDaemonMessage::Error {
                    pane_id,
                    code,
                    message,
                    ..
                } = event
                    && pane_id == pane
                {
                    error = Some((code, message));
                }
            }
            error
        }

        async fn stop(self) {
            for session in self.manager.hosted_sessions.lock().await.values() {
                session.detach();
            }
            self.host.abort();
            self.api_server.abort();
            let _ = fs::remove_dir_all(self.state_dir).await;
        }
    }

    /// A request the Agent Host refuses reaches the page as the refusal its runtime wrote, and
    /// one this Daemon does not know as this Daemon's own sentence; both say that the request is
    /// unsupported, which the page acts on.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_the_agent_host_refuses_reaches_the_page_as_the_host_wrote_it() {
        let agent = HostedAgent::start().await;
        let unsupported = |method: &str| {
            Some((
                stoa_text::text_in(
                    stoa_text::Language::Ko,
                    "daemon.agent.unsupportedRequest",
                    &[("method", &method)],
                ),
                Some(stoa_protocol::AgentCommandRefusal::UnsupportedRequest),
            ))
        };
        // A page loaded before a request type was removed still sends it.
        let refusal = stoa_text::scope(
            stoa_text::Language::Ko,
            agent.refused(
                "protocol",
                json!([{"type":"agent.fork_context.request","agentId":agent.pane,
                    "requestId":"fork","boundaryMessageId":"msg-5"}]),
            ),
        )
        .await;
        assert_eq!(refusal, unsupported("agent.fork_context.request"));
        assert_eq!(
            refusal.unwrap().0,
            "이 Host는 agent.fork_context.request 요청을 지원하지 않습니다"
        );
        // A page newer than this Daemon asks for a method it does not know.
        assert_eq!(
            stoa_text::scope(stoa_text::Language::Ko, agent.refused("rename", json!([]))).await,
            unsupported("rename")
        );
        agent.stop().await;
    }

    /// While the Daemon no longer follows the Pane's session and is taking it back, the page is
    /// told so in a sentence, both on a request and when it opens the Pane; a Pane this Daemon
    /// does not hold at all is named as such. The Host's word for a Pane it runs no session of
    /// reads as a sentence too.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_pane_whose_session_is_away_is_explained_to_the_page() {
        let agent = HostedAgent::start().await;
        let read = json!([{"type":"list_commands_request","agentId":agent.pane,
            "requestId":"commands"}]);
        let Err(lost) = crate::agent_host::process_client::ThinSessionClient::attach(
            agent.state_dir.clone(),
            agent.daemon_id,
            PaneId::new(),
        )
        .await
        else {
            panic!("the Host runs no session of an unknown Pane");
        };
        assert_eq!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || lost.user_message()),
            "에이전트 Host에서 이 패널의 세션이 실행되고 있지 않습니다. 다시 연결될 때까지 기다리세요."
        );
        assert!(crate::agent_host::session_not_running(&lost));

        if let Some(session) = agent
            .manager
            .hosted_sessions
            .lock()
            .await
            .remove(&agent.pane)
        {
            session.detach();
        }
        assert_eq!(agent.refusal("protocol", read).await, Some(reconnecting()));
        assert_eq!(
            agent.attach_error(agent.pane).await,
            Some(("agent_recovering".into(), reconnecting()))
        );
        assert_eq!(
            stoa_text::scope(stoa_text::Language::Ko, agent.attach_error(PaneId::new())).await,
            Some((
                "agent_resume_failed".into(),
                "이 Host에서 이 패널의 에이전트를 찾지 못했습니다.".into()
            ))
        );
        agent.stop().await;
    }

    /// When the Agent Host drops the session of a Pane the Daemon follows, the agent's process
    /// ends with it: the Pane says its conversation is being reconnected, a request is refused
    /// as recovering, and opening the Pane names the agent's lost connection.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_the_agent_host_drops_is_explained_to_the_page() {
        let agent = HostedAgent::start().await;
        crate::agent_host::close(&agent.state_dir, agent.daemon_id, agent.pane).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while !agent.manager.runtimes.lock().await[&agent.pane].recovering() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the Daemon notices the dropped session");
        assert_eq!(
            agent.manager.runtimes.lock().await[&agent.pane]
                .metadata
                .blocked_reason
                .as_deref(),
            // Noticed outside any request, in this computer's language.
            Some(
                stoa_text::text_in(
                    stoa_text::Language::system(),
                    "daemonAgents.recovery.reconnecting",
                    &[]
                )
                .as_str()
            )
        );
        let read = json!([{"type":"list_commands_request","agentId":agent.pane,
            "requestId":"commands"}]);
        assert_eq!(
            agent.refusal("protocol", read).await.as_deref(),
            Some("agent_recovering")
        );
        assert_eq!(
            agent.attach_error(agent.pane).await,
            Some((
                "agent_resume_failed".into(),
                // The Agent Host's session says it, in this computer's language.
                stoa_text::text_in(
                    stoa_text::Language::system(),
                    "daemonAgents.codex.notConnected",
                    &[]
                )
            ))
        );
        agent.stop().await;
    }

    /// When the Agent Host does not answer at all, opening a Pane in it and Host settings say
    /// that Stoa could not reach it, followed by the system's own text. A Pane the Daemon has to
    /// take back from it waits as reconnecting until the Host answers.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_agent_host_that_cannot_be_reached_is_named_with_the_system_text() {
        let agent = HostedAgent::start().await;
        // As after a Daemon restart, the Daemon follows no session of the Pane yet.
        if let Some(session) = agent
            .manager
            .hosted_sessions
            .lock()
            .await
            .remove(&agent.pane)
        {
            session.detach();
        }
        agent.manager.runtimes.lock().await.remove(&agent.pane);
        agent.host.abort();
        let _ = std::fs::remove_file(agent.state_dir.join("agent-host.sock"));
        let action = format!("{}: ", stoa_text::text!("daemon.agentHost.unreachable"));
        let unreachable = |text: &str| text.starts_with(&action) && text.contains("(os error ");

        let opened = agent
            .manager
            .start_agent(LocalAgentStartRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: PaneId::new(),
                cwd: agent.state_dir.clone(),
                provider: "codex".into(),
                provider_session_id: None,
                env: None,
            })
            .await
            .unwrap_err()
            .user_message();
        assert!(unreachable(&opened), "{opened}");

        agent
            .manager
            .reconcile(
                vec![AgentPaneInventory {
                    pane_id: agent.pane,
                    parent_pane_id: None,
                    provider: "codex".into(),
                    provider_session_id: "thread".into(),
                    cwd: Some(agent.state_dir.to_string_lossy().into_owned()),
                    origin: None,
                }],
                &HashSet::new(),
            )
            .await;
        agent.manager.retry_recovery().await;
        assert!(agent.manager.runtimes.lock().await[&agent.pane].recovering());
        assert_eq!(
            agent.attach_error(agent.pane).await,
            Some(("agent_recovering".into(), reconnecting()))
        );

        let probe = crate::agent_host::status(&agent.state_dir, agent.manager.daemon_id)
            .await
            .unwrap_err()
            .to_string();
        assert!(unreachable(&probe), "{probe}");
        agent.stop().await;
    }

    /// A message whose uploaded file was removed before it was sent is refused with the reason
    /// written for the person who attached it.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_whose_attachment_is_gone_says_to_attach_it_again() {
        let agent = HostedAgent::start().await;
        let id = Uuid::now_v7();
        let attempt = Uuid::now_v7();
        let bytes = b"notes";
        agent
            .manager
            .upload_start(
                agent.pane,
                attempt,
                AgentAttachment {
                    id,
                    name: "notes.txt".into(),
                    mime: "text/plain".into(),
                    size: bytes.len() as u64,
                    sha256: sha2::Sha256::digest(bytes)
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect(),
                },
            )
            .await
            .unwrap();
        agent
            .manager
            .upload_chunk(agent.pane, attempt, id, 0, BASE64.encode(bytes))
            .await
            .unwrap();
        agent
            .manager
            .upload_complete(agent.pane, Uuid::now_v7(), Uuid::now_v7(), attempt, id)
            .await
            .unwrap();
        let (_, path) = db::load_agent_attachment(&agent.manager.pool, agent.pane, id)
            .await
            .unwrap()
            .unwrap();
        fs::remove_file(path).await.unwrap();
        let message = json!({"text":"read this","images":[],
            "wireAttachments":[{"type":"uploaded_file","id":id}]});
        assert_eq!(
            stoa_text::scope(
                stoa_text::Language::Ko,
                agent.refusal("send", json!([message, "message-1", "interrupt"]))
            )
            .await
            .as_deref(),
            Some("첨부 파일이 없거나 변경되었습니다. 다시 첨부하세요.")
        );
        agent.stop().await;
    }
}
