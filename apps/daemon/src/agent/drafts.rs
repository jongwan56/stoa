//! A draft's first send. Stoa allocates the Pane and session identity and retains a receipt
//! so retrying the draft never submits the initial prompt twice.
use super::*;

/// Decodes a creation request before allocating a session.
pub(super) fn normalize_draft(request: &Value) -> DaemonResult<Value> {
    let invalid = |field: &str| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.drafts.invalidField",
            field = field
        ))
    };
    if request["type"] != "create_agent_request" {
        return Err(invalid("type"));
    }
    for field in ["requestId", "workspaceId"] {
        if !request[field].is_string() {
            return Err(invalid(field));
        }
    }
    if let Some(key) = request.get("idempotencyKey") {
        let valid = key
            .as_str()
            .is_some_and(|key| !key.is_empty() && key.encode_utf16().count() <= 512);
        if !valid {
            return Err(invalid("idempotencyKey"));
        }
    }
    for field in ["initialPrompt", "clientMessageId"] {
        if request.get(field).is_some_and(|value| !value.is_string()) {
            return Err(invalid(field));
        }
    }
    let config = &request["config"];
    for field in ["provider", "cwd"] {
        if !config[field].is_string() {
            return Err(invalid(field));
        }
    }
    for field in ["model", "modeId", "thinkingOptionId"] {
        if config
            .get(field)
            .is_some_and(|value| !value.is_string() && !value.is_null())
        {
            return Err(invalid(field));
        }
    }
    for field in ["featureValues", "providerOptions"] {
        if config
            .get(field)
            .is_some_and(|value| !value.is_object() && !value.is_null())
        {
            return Err(invalid(field));
        }
    }
    if config.get("title").is_some_and(|value| {
        !value.is_null()
            && value
                .as_str()
                .map(str::trim)
                .is_none_or(|title| title.is_empty() || title.encode_utf16().count() > 200)
    }) {
        return Err(invalid("title"));
    }
    if let Some(images) = request.get("images")
        && images.as_array().is_none_or(|images| {
            images
                .iter()
                .any(|image| !image["data"].is_string() || !image["mimeType"].is_string())
        })
    {
        return Err(invalid("images"));
    }
    if ["initialPrompt", "images", "attachments"]
        .iter()
        .any(|field| request.get(field).is_some())
        && !request["clientMessageId"].is_string()
    {
        return Err(invalid("clientMessageId"));
    }

    let mut normalized = json!({"type":"create_agent_request","config":{}});
    for field in [
        "requestId",
        "workspaceId",
        "clientMessageId",
        "initialPrompt",
        "idempotencyKey",
    ] {
        if let Some(value) = request.get(field) {
            normalized[field] = value.clone();
        }
    }
    if let Some(images) = request["images"].as_array() {
        normalized["images"] = json!(
            images
                .iter()
                .map(|image| { json!({"data":image["data"],"mimeType":image["mimeType"]}) })
                .collect::<Vec<_>>()
        );
    }
    for field in [
        "provider",
        "cwd",
        "model",
        "modeId",
        "thinkingOptionId",
        "featureValues",
        "providerOptions",
    ] {
        if let Some(value) = config.get(field).filter(|value| !value.is_null()) {
            normalized["config"][field] = value.clone();
        }
    }
    if let Some(attachments) = request.get("attachments") {
        normalized["attachments"] = json!(
            attachments
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(decode_attachment)
                .collect::<Vec<_>>()
        );
    }
    Ok(normalized)
}

fn integer(value: &Value) -> Option<u64> {
    if let Some(value) = value.as_u64() {
        return (value <= 9_007_199_254_740_991).then_some(value);
    }
    let value = value.as_f64()?;
    ((0.0..=9_007_199_254_740_991.0).contains(&value) && value.fract() == 0.0)
        .then_some(value as u64)
}

fn decode_attachment(raw: &Value) -> Option<Value> {
    let kind = raw["type"].as_str()?;
    let mut result = json!({"type":kind});
    match kind {
        "uploaded_file" => {
            for key in ["id", "fileName", "mimeType", "path"] {
                result[key] = json!(raw[key].as_str()?);
            }
            result["size"] = json!(integer(&raw["size"])?);
        }
        "text" => {
            if raw["mimeType"] != "text/plain" {
                return None;
            }
            result["mimeType"] = json!("text/plain");
            result["text"] = json!(raw["text"].as_str()?);
            copy_optional_string(raw, &mut result, "title", true)?;
            if let Some(external) = raw.get("externalResource") {
                let mut metadata = json!({});
                for key in [
                    "provider",
                    "providerLabel",
                    "resourceType",
                    "id",
                    "identifier",
                    "title",
                    "url",
                ] {
                    metadata[key] = json!(external[key].as_str()?);
                }
                result["externalResource"] = metadata;
            }
        }
        "forge_change_request" | "forge_issue" => {
            let mime = match kind {
                "forge_change_request" => "application/stoa-forge-change-request",
                _ => "application/stoa-forge-issue",
            };
            if raw["mimeType"] != mime {
                return None;
            }
            result["mimeType"] = json!(mime);
            result["number"] = json!(integer(&raw["number"]).filter(|number| *number > 0)?);
            result["title"] = json!(raw["title"].as_str()?);
            result["url"] = json!(raw["url"].as_str()?);
            copy_optional_string(raw, &mut result, "body", true)?;
            copy_optional_string(raw, &mut result, "forge", false)?;
            copy_optional_string(raw, &mut result, "projectPath", false)?;
            if result["forge"].is_null() {
                result["forge"] = json!("github");
            }
            if kind == "forge_change_request" {
                copy_optional_string(raw, &mut result, "baseRefName", true)?;
                copy_optional_string(raw, &mut result, "headRefName", true)?;
            }
        }
        "review" => {
            if raw["mimeType"] != "application/stoa-review" {
                return None;
            }
            result["mimeType"] = json!("application/stoa-review");
            result["cwd"] = json!(raw["cwd"].as_str()?);
            result["mode"] = json!(
                raw["mode"]
                    .as_str()
                    .filter(|mode| matches!(*mode, "uncommitted" | "base" | "all"))?
            );
            copy_optional_string(raw, &mut result, "baseRef", true)?;
            result["comments"] = json!(
                raw["comments"]
                    .as_array()?
                    .iter()
                    .map(review_comment)
                    .collect::<Option<Vec<_>>>()?
            );
        }
        _ => return None,
    }
    Some(result)
}

fn copy_optional_string(raw: &Value, result: &mut Value, key: &str, nullable: bool) -> Option<()> {
    if let Some(value) = raw.get(key) {
        if !value.is_string() && !(nullable && value.is_null()) {
            return None;
        }
        result[key] = value.clone();
    }
    Some(())
}

fn review_comment(comment: &Value) -> Option<Value> {
    let context = &comment["context"];
    Some(json!({
        "filePath":comment["filePath"].as_str()?,
        "side":comment["side"].as_str().filter(|side| matches!(*side,"old"|"new"))?,
        "lineNumber":comment["lineNumber"].as_u64().filter(|line| *line>0)?,
        "body":comment["body"].as_str()?,
        "context":{
            "hunkHeader":context["hunkHeader"].as_str()?,
            "targetLine":review_line(&context["targetLine"])?,
            "lines":context["lines"].as_array()?.iter().map(review_line).collect::<Option<Vec<_>>>()?,
        }
    }))
}

fn review_line(line: &Value) -> Option<Value> {
    let number = |key| {
        let value = line.get(key)?;
        if value.is_null() {
            Some(Value::Null)
        } else {
            integer(value)
                .filter(|number| *number > 0)
                .map(|number| json!(number))
        }
    };
    Some(json!({
        "oldLineNumber":number("oldLineNumber")?,"newLineNumber":number("newLineNumber")?,
        "type":line["type"].as_str().filter(|kind| matches!(*kind,"add"|"remove"|"context"))?,
        "content":line["content"].as_str()?,
    }))
}

impl AgentManager {
    /// Original draft UI submits its original create request. Stoa allocates the
    /// durable Pane/session identity; provider creation, configuration and prompt
    /// interpretation still use the Host's public APIs.
    pub(super) async fn create_agent_draft(
        self: &Arc<Self>,
        source: PaneId,
        request: &Value,
    ) -> DaemonResult<Value> {
        let destination: PaneId = request["workspaceId"]
            .as_str()
            .ok_or_else(|| DaemonError::configuration("Draft Pane identity is required"))?
            .parse()
            .map_err(|_| DaemonError::configuration("Invalid draft Pane identity"))?;
        if destination != source {
            return Err(DaemonError::configuration(
                "Draft submission belongs to a different Pane",
            ));
        }
        // The draft of a command typed in a Terminal starts that command's agent; only once that
        // failed may its composer start another.
        let launch = self.launches.lock().await.get(&destination).cloned();
        if let Some(launch) = launch
            && launch.failure()?.is_none()
        {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.drafts.terminalLaunching"
            )));
        }
        let lock = self
            .draft_creation_locks
            .lock()
            .await
            .entry(destination)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone();
        let _creation_guard = lock.lock().await;
        // The receipt contains only creation identity/agent metadata, never a second
        // transcript. Persist before sending: an ambiguous disconnect must not
        // cause another initial prompt when either device retries the draft.
        let receipt_path = self
            .provider_state_dir
            .join("draft-receipts")
            .join(format!("{destination}.json"));
        let receipt = match fs::read(&receipt_path).await {
            Ok(bytes) => Some(
                serde_json::from_slice::<Value>(&bytes)
                    .map_err(|error| DaemonError::configuration(error.to_string()))?,
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let content = if receipt.is_none() {
            Some(
                self.api
                    .pane_content(self.daemon_id, &self.credential, destination)
                    .await
                    .and_then(|stored| self.open_pane(stored))?,
            )
        } else {
            None
        };
        // The draft composer leaves idempotencyKey out: the draft ID of the authenticated
        // destination Pane, from its receipt or its content, is the creation identity.
        let mut normalized_request = request.clone();
        if normalized_request["idempotencyKey"].is_null() {
            normalized_request["idempotencyKey"] = if let Some(receipt) = &receipt {
                receipt["draftId"].clone()
            } else if let Some(stoa_domain::PaneContent::Work { target, .. }) = &content {
                target["draftId"].clone()
            } else {
                Value::Null
            };
        }
        let request = &normalized_request;
        if let Some(receipt) = receipt {
            if receipt["draftId"] != request["idempotencyKey"] {
                return Err(DaemonError::configuration(
                    "Draft creation identity changed",
                ));
            }
            if receipt["accepted"] != true {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.drafts.deliveryUnknown"
                )));
            }
            return self
                .publish_agent_draft(destination, request, &receipt)
                .await;
        }
        if !matches!(&content, Some(stoa_domain::PaneContent::Work {target,..}) if target["kind"] == "draft" && target["draftId"] == request["idempotencyKey"])
        {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.drafts.expired"
            )));
        }

        let cwd = request["config"]["cwd"]
            .as_str()
            .ok_or_else(|| DaemonError::configuration("Draft directory is required"))?;
        let provider = request["config"]["provider"]
            .as_str()
            .ok_or_else(|| DaemonError::configuration("Draft provider is required"))?;
        let provider = provider.to_owned();
        // The original create settings; the Host applies them when it opens the session.
        let mut settings = json!({});
        for key in [
            "model",
            "modeId",
            "thinkingOptionId",
            "featureValues",
            "providerOptions",
        ] {
            if let Some(value) = request["config"].get(key).filter(|value| !value.is_null()) {
                settings[key] = value.clone();
            }
        }
        let exists = self.runtimes.lock().await.contains_key(&destination);
        if !exists {
            self.pending_draft_panes.lock().await.insert(destination);
            self.start_agent_with_publication(
                LocalAgentStartRequest {
                    operation_id: destination.as_uuid(),
                    source_pane_id: destination,
                    cwd: PathBuf::from(cwd),
                    provider: provider.clone(),
                    provider_session_id: None,
                    env: None,
                },
                false,
                Some(settings.clone()),
            )
            .await?;
        }
        if self
            .runtimes
            .lock()
            .await
            .get(&destination)
            .is_some_and(|runtime| {
                runtime.provider != provider || runtime.cwd.as_deref() != Some(cwd)
            })
        {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.drafts.alreadyOpened"
            )));
        }
        if exists {
            // A session an earlier attempt opened takes the draft's current settings.
            self.call_hosted_session(destination, "configure", json!([settings]))
                .await?;
        }
        let marker = json!({"draftId":request["idempotencyKey"],"accepted":false});
        crate::files::atomic_write(&receipt_path, &serde_json::to_vec(&marker).unwrap(), true)?;
        if request.get("initialPrompt").is_some()
            || request.get("attachments").is_some()
            || request.get("images").is_some()
        {
            let message = request["clientMessageId"]
                .as_str()
                .ok_or_else(|| DaemonError::configuration("Draft message identity is required"))?;
            let sent = self.call_hosted_session(destination,"send",json!([{"text":request["initialPrompt"].as_str().unwrap_or(""),"images":request["images"],"wireAttachments":request["attachments"]},message,"interrupt"])).await;
            if let Err(error) = sent {
                // Upstream keeps a created agent whose first prompt was rejected: the Host records
                // the prompt and its error in history (#6379). Only a prompt the Host recorded has a
                // known outcome; anything else must not be sent again.
                let recorded = self
                    .call_hosted_session(destination, "snapshot", json!([]))
                    .await
                    .is_ok_and(|snapshot| {
                        snapshot["timeline"]["rows"].as_array().is_some_and(|rows| {
                            rows.iter()
                                .any(|row| row["item"]["clientMessageId"] == message)
                        })
                    });
                if !recorded {
                    return Err(error);
                }
                tracing::warn!(target: "stoa_local::process", %destination, %error, "A draft's first prompt was rejected; its agent keeps the error");
            }
        }
        let mut snapshot = self
            .call_hosted_session(destination, "snapshot", json!([]))
            .await?;
        let (provider, session_id) = self
            .runtimes
            .lock()
            .await
            .get(&destination)
            .map(|runtime| (runtime.provider.clone(), runtime.thread_id.clone()))
            .ok_or_else(|| DaemonError::configuration("Draft session disappeared"))?;
        snapshot["agent"]["id"] = json!(destination);
        let receipt = json!({"draftId":request["idempotencyKey"],"accepted":true,"provider":provider,"sessionId":session_id,"agent":snapshot["agent"]});
        crate::files::atomic_write(&receipt_path, &serde_json::to_vec(&receipt).unwrap(), true)?;
        self.publish_agent_draft(destination, request, &receipt)
            .await
    }

    async fn publish_agent_draft(
        &self,
        destination: PaneId,
        request: &Value,
        receipt: &Value,
    ) -> DaemonResult<Value> {
        self.publish_agent(&DaemonAgentPaneCreateRequest {
            operation_id: destination.as_uuid(),
            source_pane_id: destination,
            provider: receipt["provider"]
                .as_str()
                .ok_or_else(|| DaemonError::configuration("Invalid draft receipt"))?
                .to_owned(),
            provider_session_id: receipt["sessionId"]
                .as_str()
                .ok_or_else(|| DaemonError::configuration("Invalid draft receipt"))?
                .to_owned(),
        })
        .await?;
        self.note_published(destination);
        self.pending_draft_panes.lock().await.remove(&destination);
        Ok(
            json!({"messages":[{"type":"status","payload":{"status":"agent_created","agentId":destination,"requestId":request["requestId"],"agent":receipt["agent"]}}]}),
        )
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn composer_draft_strips_malformed_attachments_and_keeps_provider_options() {
        let request = json!({
            "type":"create_agent_request","workspaceId":"pane","requestId":"create",
            "config":{"cwd":"/workspace","provider":"codex","modeId":null,"providerOptions":{"plan_mode":true}},
            "initialPrompt":"Please review this issue","clientMessageId":"message",
            "attachments":[
                {"type":"forge_issue","mimeType":"application/stoa-forge-issue","number":5,"title":"Issue","url":"https://example.test"},
                {"type":"uploaded_file","id":"file","fileName":"report.txt","mimeType":"text/plain","size":-1,"path":"/temp/file"},
            ],
        });
        let normalized = normalize_draft(&request).unwrap();
        assert_eq!(normalized["attachments"].as_array().unwrap().len(), 1);
        assert_eq!(normalized["attachments"][0]["forge"], "github");
        assert_eq!(normalized["config"]["providerOptions"]["plan_mode"], true);
        assert!(normalized["config"].get("modeId").is_none());
    }

    #[test]
    fn draft_with_a_prompt_requires_the_message_identity_before_opening() {
        let request = json!({"type":"create_agent_request","workspaceId":"pane","requestId":"create",
            "config":{"cwd":"/workspace","provider":"claude"},"initialPrompt":"hello"});
        assert!(normalize_draft(&request).is_err());
    }

    // The fixture Agent Host listens on a Unix socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn accepted_draft_retries_publish_without_resending_even_after_runtime_restart() {
        use axum::{
            Json, Router,
            http::StatusCode,
            routing::{get, post},
        };
        use std::sync::atomic::AtomicUsize;
        let daemon_id = DaemonId::new();
        let pane = PaneId::new();
        let sends = Arc::new(AtomicUsize::new(0));
        let publishes = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&publishes);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/panes/{pane}/content",
                get(move || async move {
                    let content = stoa_domain::PaneContent::Work {
                        source_pane_id: pane,
                        provider: "codex".into(),
                        cwd: "/fixture".into(),
                        target: json!({"kind":"draft","draftId":format!("draft_msg_{pane}"),"attachments":[]}),
                    };
                    Json(crate::e2e::stored_pane::seal_pane(&AgentManager::FIXTURE_HOST_KEY, daemon_id, 1, &content).unwrap())
                }),
            )
            .route("/api/daemons/{daemon}/agent-panes",post(move |Json(request):Json<stoa_protocol::StoredAgentCreate>| {
                let count=Arc::clone(&count);
                async move {
                    assert_eq!(request.source_pane_id,pane);
                    let opened: Value = crate::e2e::open_value(&AgentManager::FIXTURE_HOST_KEY, daemon_id, 1,
                        "pane.content", request.content.sealed.as_ref().unwrap()).unwrap();
                    assert_eq!(opened["providerSessionId"], "draft-native");
                    if count.fetch_add(1,Ordering::SeqCst)==0 {return (StatusCode::SERVICE_UNAVAILABLE,Json(json!({"error":"temporary publication failure"})));}
                    (StatusCode::OK,Json(json!({"daemonId":daemon_id,"paneId":pane})))
                }
            }));
        let api_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let directory = PathBuf::from("/tmp").join(format!("stoa-draft-test-{}", Uuid::now_v7()));
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            db::test_pool().await,
            directory.join("uploads"),
            directory.clone(),
        );
        manager.set_fixture_host_key();
        let send_count = Arc::clone(&sends);
        let runtime = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, args| match method {
                "setEnvironment" => Value::Null,
                "open" => {
                    // the Host applies the draft's settings when it opens the session.
                    assert_eq!(
                        args[0]["config"],
                        json!({"provider":"codex","cwd":"/fixture","model":"gpt-x","thinkingOptionId":"low"})
                    );
                    json!({"sessionId":"draft-native","sequence":0,"lifecycle":"idle",
                    "timeline":{"epoch":"draft","rows":[]},"pendingPermissions":[],"subagents":[]})
                }
                "send" => {
                    send_count.fetch_add(1, Ordering::SeqCst);
                    json!({"accepted":true})
                }
                "snapshot" => json!({"agent":{"id":"draft-native","title":"Fork"}}),
                method => panic!("Unexpected native request: {method}"),
            },
        );
        std::fs::create_dir_all(&directory).unwrap();
        let host = crate::agent_host::serve_fixture(&directory, runtime);
        let mut request = json!({"type":"create_agent_request","workspaceId":pane,"requestId":"attempt-1","clientMessageId":Uuid::now_v7(),"config":{"provider":"codex","cwd":"/fixture","model":"gpt-x","modeId":null,"thinkingOptionId":"low"},"initialPrompt":"continue"});
        assert!(manager.open_draft(pane, &request).await.is_err());
        assert_eq!(sends.load(Ordering::SeqCst), 1);
        // Only the persisted receipt remains, as after a Daemon restart.
        manager.runtimes.lock().await.clear();
        for session in manager
            .hosted_sessions
            .lock()
            .await
            .drain()
            .map(|(_, session)| session)
        {
            session.detach();
        }
        request["requestId"] = json!("attempt-2");
        let result = manager.open_draft(pane, &request).await.unwrap();
        assert_eq!(result["messages"][0]["payload"]["requestId"], "attempt-2");
        assert_eq!(result["messages"][0]["payload"]["agentId"], json!(pane));
        assert_eq!(sends.load(Ordering::SeqCst), 1);
        assert_eq!(publishes.load(Ordering::SeqCst), 2);
        request["idempotencyKey"] = json!(Uuid::now_v7());
        assert!(manager.open_draft(pane, &request).await.is_err());
        api_server.abort();
        host.abort();
        fs::remove_dir_all(directory).await.unwrap();
    }

    // The fixture Agent Host listens on a Unix socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_draft_keeps_its_agent_only_when_the_provider_recorded_the_rejected_first_prompt() {
        use axum::{
            Json, Router,
            routing::{get, post},
        };
        use std::sync::atomic::{AtomicBool, AtomicUsize};
        let daemon_id = DaemonId::new();
        let pane = PaneId::new();
        let message = Uuid::now_v7();
        let publishes = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&publishes);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/panes/{pane}/content",
                get(move || async move {
                    let content = stoa_domain::PaneContent::Work {
                        source_pane_id: pane,
                        provider: "codex".into(),
                        cwd: "/fixture".into(),
                        target: json!({"kind":"draft","draftId":format!("draft_msg_{pane}"),"attachments":[]}),
                    };
                    Json(crate::e2e::stored_pane::seal_pane(&AgentManager::FIXTURE_HOST_KEY, daemon_id, 1, &content).unwrap())
                }),
            )
            .route("/api/daemons/{daemon}/agent-panes",post(move |Json(_):Json<stoa_protocol::StoredAgentCreate>| {
                count.fetch_add(1,Ordering::SeqCst);
                async move { Json(json!({"daemonId":daemon_id,"paneId":pane})) }
            }));
        let api_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let directory = PathBuf::from("/tmp").join(format!("stoa-draft-test-{}", Uuid::now_v7()));
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            db::test_pool().await,
            directory.join("uploads"),
            directory.clone(),
        );
        manager.set_fixture_host_key();
        let recorded = Arc::new(AtomicBool::new(false));
        let history = Arc::clone(&recorded);
        let runtime = crate::agent_fixture::ProviderFixture::fixture_results(move |method, _| {
            match method {
                "setEnvironment" => Ok(Value::Null),
                "open" => Ok(
                    json!({"sessionId":"draft-native","sequence":0,"lifecycle":"idle",
                "timeline":{"epoch":"draft","rows":[]},"pendingPermissions":[],"subagents":[]}),
                ),
                "send" => Err(DaemonError::configuration(
                    "the provider rejected the prompt",
                )),
                // The second attempt finds the session the first one opened.
                "configure" => Ok(json!({})),
                "snapshot" => Ok(json!({"agent":{"id":"draft-native"},"timeline":{"rows":
                if history.load(Ordering::SeqCst) {
                    json!([{"item":{"type":"user_message","clientMessageId":message,"messageId":message}}])
                } else {
                    json!([])
                }}})),
                method => panic!("Unexpected native request: {method}"),
            }
        });
        std::fs::create_dir_all(&directory).unwrap();
        let host = crate::agent_host::serve_fixture(&directory, runtime);
        let request = json!({"type":"create_agent_request","workspaceId":pane,"requestId":"attempt-1","clientMessageId":message,"config":{"provider":"codex","cwd":"/fixture"},"initialPrompt":"continue"});
        // A failure the Host did not record has an unknown outcome: no agent, no second send.
        assert!(manager.create_agent_draft(pane, &request).await.is_err());
        assert_eq!(publishes.load(Ordering::SeqCst), 0);
        // the Host recorded the rejected prompt and its error: the agent is created with them.
        std::fs::remove_file(
            directory
                .join("draft-receipts")
                .join(format!("{pane}.json")),
        )
        .unwrap();
        recorded.store(true, Ordering::SeqCst);
        let result = manager.create_agent_draft(pane, &request).await.unwrap();
        assert_eq!(result["messages"][0]["payload"]["status"], "agent_created");
        assert_eq!(publishes.load(Ordering::SeqCst), 1);
        api_server.abort();
        host.abort();
        fs::remove_dir_all(directory).await.unwrap();
    }

    /// A draft whose first message may have reached the agent is not sent again, and the person
    /// retrying it is told why and what to do; the page shows this as the request's refusal.
    #[tokio::test]
    async fn a_draft_whose_first_message_is_unknown_says_so_in_a_sentence() {
        let manager = super::super::tests::test_manager().await;
        let pane = PaneId::new();
        let receipts = manager.provider_state_dir.join("draft-receipts");
        std::fs::create_dir_all(&receipts).unwrap();
        std::fs::write(
            receipts.join(format!("{pane}.json")),
            json!({"draftId":"draft-1","accepted":false}).to_string(),
        )
        .unwrap();
        let request = json!({"type":"create_agent_request","workspaceId":pane,
            "idempotencyKey":"draft-1","config":{"provider":"codex","cwd":"/fixture"}});
        let error = stoa_text::scope(
            stoa_text::Language::Ko,
            manager.create_agent_draft(pane, &request),
        )
        .await
        .unwrap_err();
        assert_eq!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || error.to_string()),
            "첫 메시지가 에이전트에게 전달됐는지 알 수 없어 다시 보내지 않았습니다. 에이전트의 세션을 확인한 뒤 새 초안을 여세요."
        );
        fs::remove_dir_all(&manager.provider_state_dir)
            .await
            .unwrap();
    }
}
