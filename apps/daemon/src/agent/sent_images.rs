//! Images a user sends with an Agent message reach the agent in its prompt unchanged, and the
//! Daemon keeps no copy: the screen reads each one from the agent's native record.
use super::*;

impl AgentManager {
    /// Opens a download of an image a user message sent (`{messageId, index}`), which the Agent
    /// Host reads from the agent's native record.
    pub(super) async fn attachment_download(
        self: &Arc<Self>,
        pane_id: PaneId,
        args: &Value,
    ) -> DaemonResult<Value> {
        let (Some(message_id), Some(index)) =
            (args[0]["messageId"].as_str(), args[0]["index"].as_u64())
        else {
            return Err(DaemonError::configuration("Invalid image"));
        };
        self.message_image_download(
            pane_id,
            message_id.to_owned(),
            index,
            args[1].as_bool() == Some(true),
        )
        .await
    }
}

impl AgentManager {
    /// Stoa: opens a download of an image a user message sent. The Agent Host reads it from the
    /// agent's native record now and again for each request; the Daemon keeps no copy (patch
    /// 0037). `index` counts the images the agent read in the message.
    async fn message_image_download(
        self: &Arc<Self>,
        pane_id: PaneId,
        message_id: String,
        index: u64,
        preview: bool,
    ) -> DaemonResult<Value> {
        let (mime_type, bytes) = self.read_message_image(pane_id, &message_id, index).await?;
        let manager = Arc::downgrade(self);
        let fetch: crate::file_download::FetchBytes = Arc::new(move || {
            let manager = manager.clone();
            let message_id = message_id.clone();
            Box::pin(async move {
                let manager = manager
                    .upgrade()
                    .ok_or_else(|| DaemonError::configuration("The Agent Pane is closed"))?;
                Ok(manager
                    .read_message_image(pane_id, &message_id, index)
                    .await?
                    .1)
            })
        });
        let file_name = format!("image-{}.{}", index + 1, image_extension(&mime_type));
        Ok(self
            .file_downloads
            .register_fetched(file_name, mime_type, &bytes, fetch, preview)
            .await)
    }

    /// The image's format and bytes as the Agent Host read them. Only an image format is served
    /// as such; anything else is plain bytes.
    async fn read_message_image(
        &self,
        pane_id: PaneId,
        message_id: &str,
        index: u64,
    ) -> DaemonResult<(String, Vec<u8>)> {
        let (declared, bytes) = match self.read_native_image(pane_id, message_id, index).await {
            Some(image) => image,
            None => {
                let image = self
                    .call_hosted_session(pane_id, "messageImage", json!([message_id, index]))
                    .await?;
                let bytes = image["data"]
                    .as_str()
                    .and_then(|data| BASE64.decode(data).ok())
                    .ok_or_else(|| DaemonError::remote("The Agent Host sent no image"))?;
                (
                    image["mimeType"].as_str().unwrap_or_default().to_owned(),
                    bytes,
                )
            }
        };
        let mime_type = if declared.starts_with("image/")
            && declared[6..]
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"+-.".contains(&byte))
        {
            declared
        } else {
            "application/octet-stream".to_owned()
        };
        Ok((mime_type, bytes))
    }

    async fn read_native_image(
        &self,
        pane_id: PaneId,
        message_id: &str,
        index: u64,
    ) -> Option<(String, Vec<u8>)> {
        let _held = self.hold_session(pane_id).await;
        let (provider, thread, cwd) = {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes.get(&pane_id)?;
            if !matches!(runtime.provider.as_str(), "codex" | "claude")
                || runtime.projection_parent.is_some()
                || runtime.history_unavailable()
                || Uuid::parse_str(&runtime.thread_id).is_err()
            {
                return None;
            }
            (
                runtime.provider.clone(),
                runtime.thread_id.clone(),
                runtime.cwd.clone(),
            )
        };
        if super::utility::has_provider_override(&self.provider_state_dir, &provider).await {
            return None;
        }
        let env = self.hosted_sessions.lock().await.get(&pane_id)?.env();
        let env = match env {
            Some(env) => env,
            None => crate::login_path::current().await.env,
        };
        match provider.as_str() {
            "codex" => {
                super::native_codex_rollout::read_image(&env, &thread, message_id, index).await
            }
            "claude" => {
                super::native_claude::read_image(&env, cwd.as_deref(), &thread, message_id, index)
                    .await
            }
            _ => None,
        }
    }
}

fn image_extension(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/tiff" => "tiff",
        _ => "bin",
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nimage bytes";

    #[tokio::test]
    async fn a_send_reaches_the_agent_unchanged_and_keeps_no_copy() {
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
        let state_dir = PathBuf::from("/tmp").join(format!("stoa-sent-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let sends = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let received = Arc::clone(&sends);
        let runtime = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, args| match method {
                "send" => {
                    received.lock().unwrap().push(args);
                    json!({"disposition":"turn_started","turnId":"turn-1"})
                }
                _ => json!({"sessionId":"thread","sequence":0,"lifecycle":"idle",
                    "timeline":{"epoch":"thread","rows":[]},"pendingPermissions":[],
                    "subagents":[],"agent":{}}),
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
        manager
            .start_agent(super::super::LocalAgentStartRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: pane,
                cwd: state_dir.clone(),
                provider: "codex".into(),
                provider_session_id: None,
                env: None,
            })
            .await
            .unwrap();
        let attach = |attachment_id| AgentClientMessage::Attach {
            pane_id: pane,
            attachment_id,
            stream_epoch: None,
            after_sequence: None,
            snapshot_base: None,
        };
        let first = Uuid::now_v7();
        manager.handle(attach(first)).await;
        let mut events = manager.subscribe();
        let image = json!({"data": BASE64.encode(PNG), "mimeType": "image/png"});
        manager
            .handle(AgentClientMessage::ProviderAction {
                pane_id: pane,
                attachment_id: first,
                operation_id: Uuid::now_v7(),
                sequence: 1,
                action: AgentProviderAction::Provider {
                    method: "send".into(),
                    args: json!([{"text":"look","images":[image],"wireAttachments":[]},
                        "client-1", "interrupt"]),
                },
            })
            .await;
        // The agent receives the image in its prompt as before, and the Daemon keeps no copy.
        assert_eq!(sends.lock().unwrap()[0][1]["images"], json!([image]));
        assert!(!state_dir.join("attachments/files").exists());
        let kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agent_attachments")
            .fetch_one(&manager.pool)
            .await
            .unwrap();
        assert_eq!(kept, 0);

        // Another device attaching later reads the images from the agent's record, not the
        // snapshot.
        manager.handle(attach(Uuid::now_v7())).await;
        let mut snapshot = None;
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, AgentDaemonMessage::MessageImages { .. }));
            if let AgentDaemonMessage::Snapshot {
                snapshot: value, ..
            } = event
            {
                snapshot = Some(value.message_images);
            }
        }
        assert_eq!(snapshot, Some(Vec::new()));
        for session in manager.hosted_sessions.lock().await.values() {
            session.detach();
        }
        host.abort();
        api_server.abort();
        fs::remove_dir_all(state_dir).await.unwrap();
    }
    // Stoa: a sent image comes from the agent's native record through the Agent Host, under
    // the message ID on its row and its position (patch 0037).
    #[tokio::test]
    async fn a_sent_image_downloads_from_the_agents_record_through_the_agent_host() {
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
        let state_dir = PathBuf::from("/tmp").join(format!("stoa-native-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let asked = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let recorded = Arc::clone(&asked);
        let runtime = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, args| match method {
                "messageImage" => {
                    recorded.lock().unwrap().push(args.clone());
                    if args[1] == "client-1" && args[2] == 0 {
                        json!({"mimeType":"image/png","data":BASE64.encode(PNG)})
                    } else {
                        json!(null)
                    }
                }
                _ => json!({"sessionId":"thread","sequence":0,"lifecycle":"idle",
                    "timeline":{"epoch":"thread","rows":[]},"pendingPermissions":[],
                    "subagents":[],"agent":{}}),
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
        manager
            .start_agent(super::super::LocalAgentStartRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: pane,
                cwd: state_dir.clone(),
                provider: "claude".into(),
                provider_session_id: None,
                env: None,
            })
            .await
            .unwrap();

        let download = manager
            .attachment_download(pane, &json!([{"messageId":"client-1","index":0}]))
            .await
            .unwrap();
        assert_eq!(download["fileName"], json!("image-1.png"));
        assert_eq!(download["size"], json!(PNG.len()));
        assert_eq!(asked.lock().unwrap()[0], json!([pane, "client-1", 0]));
        // An image the record does not hold opens no download.
        assert!(
            manager
                .attachment_download(pane, &json!([{"messageId":"client-1","index":1}]))
                .await
                .is_err()
        );
        for session in manager.hosted_sessions.lock().await.values() {
            session.detach();
        }
        host.abort();
        api_server.abort();
        fs::remove_dir_all(state_dir).await.unwrap();
    }
}
