//! A Pane's calls: to its session in the Agent Host, through a subagent projection to its
//! parent, or to this Daemon for file suggestions.
use super::projection::projection_agent;
use super::*;

impl AgentManager {
    pub(super) async fn call_hosted_session(
        &self,
        pane_id: PaneId,
        method: &str,
        mut args: Value,
    ) -> DaemonResult<Value> {
        if method == "protocol" && args[0]["type"] == "directory_suggestions_request" {
            return super::directory_search::suggestions(&args[0]).await;
        }
        if method == "protocol" && args[0]["type"] == "checkout_status_request" {
            return super::checkout::protocol(&args[0]).await;
        }
        if method == "send" {
            let prompt = Box::pin(self.composer_prompt(pane_id, &args[0])).await?;
            args[0] = prompt;
        }
        let projection = self
            .runtimes
            .lock()
            .await
            .get(&pane_id)
            .and_then(|runtime| {
                runtime
                    .projection_parent
                    .map(|parent| (parent, runtime.thread_id.clone(), runtime.provider_sequence))
            });
        if let Some((parent, child, sequence)) = projection {
            // The original subagent panel reads its child through the parent's provider, which
            // answers with the parent id the request carried: this Pane.
            if method == "protocol"
                && matches!(
                    args[0]["type"].as_str(),
                    Some(
                        "agent.provider_subagents.list.request"
                            | "agent.provider_subagents.timeline.get.request"
                    )
                )
            {
                return Box::pin(self.call_hosted_session(parent, "protocol", args)).await;
            }
            if method == "protocol" && args[0]["type"] == "agent.timeline.search.request" {
                let request = &args[0];
                let mut payload = Box::pin(self.call_hosted_session(
                    pane_id,
                    "search",
                    json!([request["query"], request["cursor"]]),
                ))
                .await?;
                payload["requestId"] = request["requestId"].clone();
                return Ok(
                    json!({"messages":[{"type":"agent.timeline.search.response","payload":payload}]}),
                );
            }
            // Reading a file is reading: the conversation draws the images the subagent made.
            if method == "protocol"
                && args[0]["type"] == "file_explorer_request"
                && super::workspace_files::handles(&args[0])
            {
                return super::workspace_files::protocol(&args[0]).await;
            }
            if !matches!(method, "snapshot" | "history" | "search") {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.calls.subagentReadOnly"
                )));
            }
            if method == "search" {
                let mut result = Box::pin(self.call_hosted_session(
                    parent,
                    "search",
                    json!([args[0], args[1], child]),
                ))
                .await?;
                result["agentId"] = json!(pane_id);
                return Ok(result);
            }
            let options = if method == "history" {
                args.as_array()
                    .and_then(|args| args.first())
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            let timeline = Box::pin(self.call_hosted_session(
                parent,
                "subagentHistory",
                json!([child, options]),
            ))
            .await?;
            if method == "history" {
                return Ok(timeline);
            }
            let parent_state =
                Box::pin(self.call_hosted_session(parent, "snapshot", json!([]))).await?;
            let descriptor = parent_state["subagents"]
                .as_array()
                .and_then(|agents| agents.iter().find(|agent| agent["id"] == child));
            let running = descriptor.is_some_and(|agent| agent["status"] == "running");
            let agent = projection_agent(&parent_state["agent"], pane_id, running);
            return Ok(
                json!({"agent":agent,"provider":parent_state["provider"],"sessionId":child,"timeline":timeline,"sequence":sequence,"capabilities":{},"features":[],"workspaceFeatures":{"providerSubagents":true,"providerSubagentNesting":true,"projectedSubagentTimeline":true},"runtime":parent_state["runtime"],"pendingPermissions":[],"activeTurns":[],"subagents":parent_state["subagents"],"readOnly":true,"lifecycle":if running {"running"} else {"idle"}}),
            );
        }
        let (provider, unavailable, host_update_required) = self
            .runtimes
            .lock()
            .await
            .get(&pane_id)
            .map(|r| {
                let unavailable = r
                    .history_unavailable()
                    .then(|| r.blocked_reason())
                    .flatten();
                (r.provider.clone(), unavailable, r.host_update_required)
            })
            .ok_or_else(unknown_pane)?;
        if method == "catalog" {
            args = json!([{"provider": provider.as_str(), "cwd": args[0]}]);
        }
        // A session moving to another Agent Host is in place once the hold is granted.
        let _held = self.hold_session(pane_id).await;
        let session = self
            .hosted_sessions
            .lock()
            .await
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| match unavailable {
                // A Pane whose conversation cannot be resumed is not reconnecting.
                Some(reason) => DaemonError::HistoryUnavailable(reason),
                None if host_update_required => DaemonError::AgentHostUpdateRequired,
                None => DaemonError::AgentRecovering,
            })?;
        if method == "protocol" && super::workspace_files::handles(&args[0]) {
            return super::workspace_files::protocol(&args[0]).await;
        }
        session.call_provider(method, args).await
    }

    pub(super) async fn composer_prompt(
        &self,
        pane: PaneId,
        message: &Value,
    ) -> DaemonResult<Value> {
        let text = message["text"]
            .as_str()
            .ok_or_else(|| DaemonError::configuration("Invalid Composer message"))?;
        let mut attachments = Vec::new();
        for file in message["wireAttachments"].as_array().into_iter().flatten() {
            if file["type"] == "uploaded_file" {
                let id = file["id"]
                    .as_str()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    .ok_or_else(|| DaemonError::configuration("Invalid uploaded attachment"))?;
                let (attachment, path) = db::load_agent_attachment(&self.pool, pane, id)
                    .await?
                    .ok_or_else(|| {
                        DaemonError::AttachmentInput(stoa_text::text!(
                            "daemonAgents.calls.attachmentMissing"
                        ))
                    })?;
                // Verify Stoa-owned bytes; the original provider decides how to use the file.
                let stored = crate::agent_attachments::ProviderAttachment { attachment, path };
                stored.check().await?;
                attachments.push(json!({"type":"uploaded_file", "id":stored.attachment.id,
                    "fileName":stored.attachment.name, "mimeType":stored.attachment.mime,
                    "size":stored.attachment.size, "path":stored.path}));
            } else {
                attachments.push(file.clone());
            }
        }
        Ok(json!({"text":text, "images":message["images"], "wireAttachments":attachments}))
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[tokio::test]
    async fn a_subagent_pane_reads_files_and_changes_nothing() {
        let manager = test_manager().await;
        let cwd = std::env::temp_dir().join(format!("stoa-projection-read-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(cwd.join("made.txt"), "made by a subagent").unwrap();
        let pane = PaneId::new();
        manager
            .insert_projection(pane, PaneId::new(), "antigravity", "child")
            .await;
        let read = manager
            .call_hosted_session(
                pane,
                "protocol",
                json!([{"type":"file_explorer_request","mode":"file","cwd":cwd,
                    "path":"made.txt","requestId":"read"}]),
            )
            .await
            .unwrap();
        assert_eq!(
            read["messages"][0]["payload"]["file"]["content"],
            "made by a subagent"
        );
        let write = stoa_text::scope(
            stoa_text::Language::Ko,
            manager.call_hosted_session(
                pane,
                "protocol",
                json!([{"type":"fs.file.write.request","cwd":cwd,"path":"made.txt",
                    "content":"changed","requestId":"write"}]),
            ),
        )
        .await
        .unwrap_err();
        assert!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || write.to_string()).contains("읽기만")
        );
        assert_eq!(
            std::fs::read_to_string(cwd.join("made.txt")).unwrap(),
            "made by a subagent"
        );
        std::fs::remove_dir_all(cwd).unwrap();
    }
}
