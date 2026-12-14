//! Draft, file and explorer requests scoped to a Pane attachment.
use super::*;

impl AgentManager {
    pub(super) async fn open_draft(
        self: &Arc<Self>,
        pane: PaneId,
        request: &Value,
    ) -> DaemonResult<Value> {
        let request = super::drafts::normalize_draft(request)?;
        self.create_agent_draft(pane, &request).await
    }

    async fn work_protocol(
        self: &Arc<Self>,
        provider: &str,
        cwd: &str,
        request: &Value,
    ) -> DaemonResult<Value> {
        if let Some(result) = crate::agent_runtime::native::draft_catalog_request(
            &self.provider_state_dir,
            provider,
            cwd,
            request,
        )
        .await
        {
            return result;
        }
        Ok(crate::agent_runtime::native::inactive_draft_reply(
            &self.provider_state_dir,
            provider,
            cwd,
            request,
        )
        .await)
    }

    fn work_receipt(
        &self,
        pane: PaneId,
        attachment: Uuid,
        operation: Uuid,
        result: DaemonResult<()>,
    ) {
        self.emit_receipt(
            pane,
            attachment,
            operation,
            match result {
                Ok(()) => OperationResult::new(true, ""),
                Err(error) => OperationResult::failed(&error),
            },
        );
    }

    pub(super) async fn handle_work_message(
        self: &Arc<Self>,
        message: &AgentClientMessage,
    ) -> bool {
        let pane_id = message.pane_id();
        let attachment_id = message.attachment_id();
        let key = (pane_id, attachment_id);
        if matches!(message, AgentClientMessage::Attach { .. })
            && (!self.runtimes.lock().await.contains_key(&pane_id)
                || self.pending_draft_panes.lock().await.contains(&pane_id))
            && let Ok(content @ stoa_domain::PaneContent::Work { .. }) = self
                .api
                .pane_content(self.daemon_id, &self.credential, pane_id)
                .await
                .and_then(|stored| self.open_pane(stored))
        {
            self.work_attachments.lock().await.insert(key, content);
            self.emit(AgentDaemonMessage::Provider {
                pane_id,
                stream_epoch: attachment_id,
                runtime_sequence: 0,
                envelope: json!({"attachmentId":attachment_id,"workspaceReady":true}),
            });
            return true;
        }
        let content = self.work_attachments.lock().await.get(&key).cloned();
        let Some(stoa_domain::PaneContent::Work { provider, cwd, .. }) = content else {
            return false;
        };
        match message {
            AgentClientMessage::Detach { .. } => {
                self.work_attachments.lock().await.remove(&key);
                self.release_work_file_watches(pane_id, Some(attachment_id))
                    .await;
            }
            AgentClientMessage::UploadStart {
                operation_id,
                upload_attempt_id,
                attachment,
                ..
            } => {
                let result = self
                    .upload_start(pane_id, *upload_attempt_id, attachment.clone())
                    .await
                    .map_err(uploads::unsaved);
                match result {
                    Ok(offset) => self.emit_upload_receipt(
                        pane_id,
                        attachment_id,
                        *operation_id,
                        OperationResult::new(true, ""),
                        Some(offset),
                    ),
                    Err(error) => {
                        self.work_receipt(pane_id, attachment_id, *operation_id, Err(error))
                    }
                }
            }
            AgentClientMessage::UploadChunk {
                operation_id,
                upload_attempt_id,
                file_id,
                offset,
                data,
                ..
            } => {
                let result = self
                    .upload_chunk(pane_id, *upload_attempt_id, *file_id, *offset, data.clone())
                    .await
                    .map_err(uploads::unsaved);
                self.work_receipt(pane_id, attachment_id, *operation_id, result);
            }
            AgentClientMessage::UploadComplete {
                operation_id,
                upload_attempt_id,
                file_id,
                ..
            } => {
                let result = self
                    .upload_complete(
                        pane_id,
                        attachment_id,
                        *operation_id,
                        *upload_attempt_id,
                        *file_id,
                    )
                    .await
                    .map_err(uploads::unsaved);
                self.work_receipt(pane_id, attachment_id, *operation_id, result);
            }
            AgentClientMessage::ProviderAction {
                operation_id,
                action: AgentProviderAction::Provider { method, args },
                ..
            } => {
                let mut start_watch = None;
                let result = if method == "createDraft" {
                    self.open_draft(pane_id, &args[0]).await
                } else if method == "listSessions" {
                    self.picker_sessions(pane_id, provider.as_str(), Path::new(&cwd), &args[0])
                        .await
                } else if method == "resumeSession" {
                    self.resume_picked(pane_id, Path::new(&cwd), &args[0]).await
                } else if method == "launchStatus" {
                    self.launch_status(pane_id).await
                } else if method == "searchFiles" {
                    super::directory_search::composer(PathBuf::from(&cwd), &args[0]).await
                } else if method == "fileDownload" {
                    self.file_downloads.consume(pane_id, &args[0]).await
                } else if method == "saveNativeSettings" {
                    // A draft's choice saved into its agent's own settings for this directory.
                    let provider = args[0]["provider"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| provider.clone());
                    self.save_directory_settings(
                        Path::new(&cwd),
                        provider.as_str(),
                        &args[0]["choices"],
                    )
                    .await
                } else if method == "protocol" && args[0]["type"] == "directory_suggestions_request"
                {
                    super::directory_search::suggestions(&args[0]).await
                } else if method == "protocol" && args[0]["type"] == "checkout_status_request" {
                    super::checkout::protocol(&args[0]).await
                } else if method == "protocol" && super::workspace_files::handles(&args[0]) {
                    super::workspace_files::protocol(&args[0]).await
                } else if method == "protocol" && args[0]["type"] == "file_download_token_request" {
                    super::workspace_files::download(&self.file_downloads, pane_id, &args[0]).await
                } else if method == "protocol" && super::workspace_watch::handles(&args[0]) {
                    self.work_file_subscription(pane_id, attachment_id, &args[0], &mut start_watch)
                        .await
                } else if method == "protocol" {
                    self.work_protocol(provider.as_str(), &cwd, &args[0]).await
                } else {
                    // A page newer than this Daemon can ask for what it does not know yet.
                    Err(DaemonError::UnsupportedRequest {
                        method: method.clone(),
                    })
                };
                match result {
                    Ok(value) => {
                        self.emit(AgentDaemonMessage::ProviderActionResult {
                            pane_id,
                            attachment_id,
                            operation_id: *operation_id,
                            result: AgentProviderActionResult::Provider { value },
                        });
                        self.emit_receipt(
                            pane_id,
                            attachment_id,
                            *operation_id,
                            OperationResult::new(true, ""),
                        );
                    }
                    Err(error) => {
                        self.emit_receipt(
                            pane_id,
                            attachment_id,
                            *operation_id,
                            OperationResult::failed(&error),
                        );
                    }
                }
                if let Some(start) = start_watch {
                    let _ = start.send(());
                }
            }
            _ => self.emit(AgentDaemonMessage::Error {
                pane_id,
                attachment_id: Some(attachment_id),
                code: "unsupported_workspace_request".into(),
                message: stoa_text::text!("daemonAgents.workPanes.unsupported"),
                message_text: None,
            }),
        }
        true
    }
}
