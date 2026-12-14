//! The companion on the Host's Claude Code: one process per person that takes the conversation's
//! turns on standard input (`stream-json`). Its tools are an MCP server inside the Daemon
//! (`stoa`, an SDK server): Claude Code asks for its tools and calls them through control
//! requests, which answer with the same Daemon functions as the Codex companion's dynamic tools.
use super::*;
use crate::agent_runtime::claude_pipe::ClaudeProcess;

/// The MCP version the Daemon's tool server speaks when Claude Code names none.
const MCP_VERSION: &str = "2025-06-18";

pub(super) struct ClaudeSession {
    process: ClaudeProcess,
    /// The agent, model and effort the process runs with; another model or effort needs a new one.
    pub(super) agent: ConversationAgent,
    /// The text block Claude Code is writing: its message and block index.
    block: Option<(String, u64)>,
    /// Text blocks being written: (message, block) → entry ID and text so far.
    writing: HashMap<(String, u64), (Uuid, String)>,
    /// The person stopped the turn, so its end is no failure.
    stopped: bool,
}

impl ClaudeSession {
    /// Starts Claude Code with Stoa's instructions and the conversation so far, and opens its
    /// tool server.
    pub(super) async fn start(
        state: &std::path::Path,
        cwd: &std::path::Path,
        agent: &ConversationAgent,
        earlier: &[ConversationEntry],
    ) -> DaemonResult<Self> {
        let claude = super::super::stoa_claude::StoaClaude::find(state).await?;
        let system = format!("{INSTRUCTIONS}\n\n{}", developer_instructions(earlier));
        let process = claude.converse(
            cwd,
            &system,
            agent.model.as_deref(),
            agent.effort.as_deref(),
        )?;
        // Claude Code opens the tool server before it answers `initialize`.
        let client = process.client.clone();
        let initialize = client.control("initialize", json!({"sdkMcpServers":["stoa"]}));
        tokio::pin!(initialize);
        let mut session = Self {
            process,
            agent: agent.clone(),
            block: None,
            writing: HashMap::new(),
            stopped: false,
        };
        let started = loop {
            tokio::select! {
                reply = &mut initialize => break reply,
                message = session.process.next() => match message {
                    Ok(message) if message["type"] == "control_request" => {
                        let reply = mcp_reply(&message, |_, _| async {
                            Outcome { success: false, text: "Stoa's tools are not ready yet.".into() }
                        }).await;
                        session.process.client.send(reply).await?;
                    }
                    Ok(_) => {}
                    Err(error) => break Err(error),
                },
            }
        };
        if let Err(error) = started {
            session.close().await;
            return Err(error);
        }
        Ok(session)
    }

    pub(super) async fn next(&mut self) -> DaemonResult<Value> {
        self.process.next().await
    }

    pub(super) async fn close(self) {
        self.process.close().await;
    }

    /// Sends the person's message, with its device's language and what it showed as notes before
    /// it.
    pub(super) async fn turn(
        &mut self,
        text: &str,
        view: Option<&str>,
        language: stoa_text::Language,
    ) -> DaemonResult<()> {
        let mut content = vec![json!({"type":"text",
            "text":format!("<stoa-language>{}</stoa-language>", device_language(language))})];
        if let Some(view) = view {
            content.push(json!({"type":"text",
                "text":format!("<stoa-view>The device that sent this message shows: {view}</stoa-view>")}));
        }
        content.push(json!({"type":"text","text":text}));
        self.stopped = false;
        self.process
            .client
            .send(
                json!({"type":"user","session_id":"","parent_tool_use_id":null,
                "message":{"role":"user","content":content}}),
            )
            .await
    }

    pub(super) async fn stop(&mut self) -> DaemonResult<()> {
        self.stopped = true;
        self.process
            .client
            .control("interrupt", json!({}))
            .await
            .map(|_| ())
    }

    async fn reply(&self, frame: Value) {
        if let Err(error) = self.process.client.send(frame).await {
            tracing::debug!(%error, "Conversation reply was not sent");
        }
    }
}

impl AgentManager {
    /// One message from the person's Claude Code: a tool call, the answer as it is written, or the
    /// end of the turn.
    pub(super) async fn on_claude(
        self: &Arc<Self>,
        bundle: Uuid,
        session: &mut ClaudeSession,
        running: &AtomicBool,
        message: Value,
    ) {
        match message["type"].as_str().unwrap_or_default() {
            "control_request" => {
                let reply = mcp_reply(&message, |tool, arguments| {
                    let manager = Arc::clone(self);
                    async move { manager.conversation_tool(bundle, &tool, &arguments).await }
                })
                .await;
                session.reply(reply).await;
            }
            "stream_event" => {
                let event = &message["event"];
                match event["type"].as_str() {
                    Some("message_start") => {
                        let id = event["message"]["id"].as_str().unwrap_or_default();
                        session.block = Some((id.to_owned(), u64::MAX));
                    }
                    Some("content_block_start") => {
                        if let Some((_, index)) = session.block.as_mut() {
                            *index = event["index"].as_u64().unwrap_or_default();
                        }
                    }
                    Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                        let (Some(block), Some(delta)) =
                            (session.block.clone(), event["delta"]["text"].as_str())
                        else {
                            return;
                        };
                        let (id, text) = session
                            .writing
                            .entry(block)
                            .or_insert_with(|| (Uuid::now_v7(), String::new()));
                        text.push_str(delta);
                        let id = *id;
                        self.conversation_event(
                            bundle,
                            ConversationEvent::Delta {
                                id,
                                text: delta.to_owned(),
                            },
                        );
                    }
                    _ => {}
                }
            }
            // Claude Code sends each block of a message as it finishes.
            "assistant" => {
                let content = &message["message"]["content"];
                let Some(text) = content
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .reduce(|_, last| last)
                else {
                    return;
                };
                let written = session
                    .block
                    .as_ref()
                    .filter(|(message_id, _)| message["message"]["id"] == message_id.as_str())
                    .and_then(|block| session.writing.remove(block));
                if text.trim().is_empty() {
                    return;
                }
                let mut entry = entry(ConversationRole::Assistant, text.to_owned(), None);
                if let Some((id, _)) = written {
                    entry.id = id;
                }
                self.conversation_entry(bundle, entry).await;
            }
            "result" => {
                session.block = None;
                session.writing.clear();
                let error = (message["is_error"] != false && !session.stopped).then(|| {
                    message["result"]
                        .as_str()
                        .filter(|text| !text.trim().is_empty())
                        .map_or_else(
                            || stoa_protocol::agent_text!("daemonAgents.assistant.noAnswer").into(),
                            |error| crate::error::Message::Words(error.to_owned()),
                        )
                });
                session.stopped = false;
                self.turn_ended(bundle, running, error);
            }
            _ => {}
        }
    }
}

/// The Daemon's tool server's answer to one of Claude Code's control requests. Claude Code asks
/// only this server (`stoa`); every other request is refused.
async fn mcp_reply<F, Call>(request: &Value, call: F) -> Value
where
    F: FnOnce(String, Value) -> Call,
    Call: std::future::Future<Output = Outcome>,
{
    let request_id = &request["request_id"];
    let asked = &request["request"];
    if asked["subtype"] != "mcp_message" || asked["server_name"] != "stoa" {
        return json!({"type":"control_response","response":{"subtype":"error",
            "request_id":request_id,"error":"Stoa's conversation answers only its own tools."}});
    }
    let message = &asked["message"];
    let result = match message["method"].as_str().unwrap_or_default() {
        "initialize" => Ok(json!({
            "protocolVersion":message["params"]["protocolVersion"].as_str().unwrap_or(MCP_VERSION),
            "capabilities":{"tools":{}},"serverInfo":{"name":"stoa","version":"1"},
        })),
        "tools/list" => Ok(json!({"tools":mcp_tools()})),
        "tools/call" => {
            let params = &message["params"];
            let outcome = call(
                params["name"].as_str().unwrap_or_default().to_owned(),
                params["arguments"].clone(),
            )
            .await;
            Ok(json!({"content":[{"type":"text","text":outcome.text}],"isError":!outcome.success}))
        }
        method if method.starts_with("notifications/") => Ok(json!({})),
        method => Err(format!("Stoa's tools do not answer {method}.")),
    };
    let mcp = match result {
        Ok(result) => json!({"jsonrpc":"2.0","id":message.get("id").cloned().unwrap_or(json!(0)),
            "result":result}),
        Err(error) => json!({"jsonrpc":"2.0","id":message.get("id").cloned().unwrap_or(json!(0)),
            "error":{"code":-32601,"message":error}}),
    };
    json!({"type":"control_response","response":{"subtype":"success","request_id":request_id,
        "response":{"mcp_response":mcp}}})
}

/// The companion's tools as MCP lists them.
fn mcp_tools() -> Vec<Value> {
    tools::specs()
        .as_array()
        .into_iter()
        .flatten()
        .map(|tool| {
            json!({"name":tool["name"],"description":tool["description"],
                "inputSchema":tool["inputSchema"]})
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mcp(id: Option<u64>, method: &str, params: Value) -> Value {
        let mut message = json!({"jsonrpc":"2.0","method":method,"params":params});
        if let Some(id) = id {
            message["id"] = json!(id);
        }
        json!({"type":"control_request","request_id":"r1",
            "request":{"subtype":"mcp_message","server_name":"stoa","message":message}})
    }

    async fn unused(_: String, _: Value) -> Outcome {
        unreachable!("no tool is called")
    }

    #[tokio::test]
    async fn the_tool_server_lists_the_companions_tools_and_calls_them() {
        let initialized = mcp_reply(
            &mcp(
                Some(0),
                "initialize",
                json!({"protocolVersion":"2025-03-26"}),
            ),
            unused,
        )
        .await;
        assert_eq!(initialized["response"]["request_id"], "r1");
        let result = &initialized["response"]["response"]["mcp_response"];
        assert_eq!(result["id"], 0);
        assert_eq!(result["result"]["protocolVersion"], "2025-03-26");

        let listed = mcp_reply(&mcp(Some(1), "tools/list", json!({})), unused).await;
        let tools = &listed["response"]["response"]["mcp_response"]["result"]["tools"];
        let names: Vec<_> = tools
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"send_to_pane") && names.contains(&"current_view"));
        assert!(
            tools.as_array().unwrap().iter().all(|tool| {
                tool["inputSchema"]["type"] == "object" && tool.get("type").is_none()
            })
        );

        let called = mcp_reply(
            &mcp(
                Some(2),
                "tools/call",
                json!({"name":"stop_pane","arguments":{"paneId":"p"}}),
            ),
            |tool, arguments| async move {
                assert_eq!(
                    (tool.as_str(), &arguments),
                    ("stop_pane", &json!({"paneId":"p"}))
                );
                Outcome {
                    success: false,
                    text: "없는 패널".into(),
                }
            },
        )
        .await;
        let result = &called["response"]["response"]["mcp_response"]["result"];
        assert_eq!(result["isError"], true);
        assert_eq!(result["content"][0]["text"], "없는 패널");

        // A notification still gets the answer Claude Code waits for; other requests are refused.
        let notified = mcp_reply(&mcp(None, "notifications/initialized", json!({})), unused).await;
        assert_eq!(notified["response"]["subtype"], "success");
        let other = json!({"type":"control_request","request_id":"r2",
            "request":{"subtype":"can_use_tool","tool_name":"Bash"}});
        assert_eq!(
            mcp_reply(&other, unused).await["response"]["subtype"],
            "error"
        );
    }
}
