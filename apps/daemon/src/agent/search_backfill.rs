//! Filling the search's kept texts for sessions closed before the Daemon kept any: their requests
//! and final answers are read once from the agent's own record. Claude Code's are in its session
//! file and Codex's come from its app-server; other agents have no record the Daemon can read
//! without running them, so their sessions are kept from the next time they are open.
use super::*;
use crate::db::ConversationText;
use stoa_protocol::AgentSessionRef;

/// How much text one session's record adds at most.
const SESSION_TEXT_BYTES: usize = 2 * 1024 * 1024;

impl AgentManager {
    /// Starts reading the closed sessions the Daemon keeps no texts of. One read runs at a time;
    /// sessions named meanwhile wait for a later search.
    pub fn keep_closed_sessions(self: Arc<Self>, sessions: Vec<AgentSessionRef>) {
        if sessions.is_empty() || self.backfilling.swap(true, Ordering::AcqRel) {
            return;
        }
        tokio::spawn(async move {
            let _running = Running(&self.backfilling);
            self.read_closed_sessions(sessions).await;
        });
    }

    pub(super) async fn read_closed_sessions(&self, sessions: Vec<AgentSessionRef>) {
        let named: Vec<(String, String)> = sessions
            .into_iter()
            // A session's ID names a file or a thread; nothing else is ever looked up.
            .filter(|session| Uuid::parse_str(&session.session_id).is_ok())
            .map(|session| (session.provider, session.session_id))
            .collect();
        let missing = match db::sessions_without_conversation_texts(&self.pool, &named).await {
            Ok(missing) => missing,
            Err(error) => {
                tracing::warn!(%error, "the kept conversation texts could not be read");
                return;
            }
        };
        // An open session is kept as its Pane receives it.
        let open = self.thread_panes.lock().await;
        let missing: Vec<(String, String)> = missing
            .into_iter()
            .filter(|(_, session)| !open.contains_key(session))
            .collect();
        drop(open);
        let (mut claude, mut codex) = (Vec::new(), Vec::new());
        for (provider, session) in missing {
            match provider.as_str() {
                "claude" => claude.push((provider, session)),
                "codex" => codex.push((provider, session)),
                _ => {}
            }
        }
        if claude.is_empty() && codex.is_empty() {
            return;
        }
        tracing::info!(
            claude = claude.len(),
            codex = codex.len(),
            "reading closed sessions for search"
        );
        let environment = crate::login_path::current().await.env;
        for (provider, session) in claude {
            // A read that ran out of time is tried again by a later search.
            if let Some(texts) = read_claude(&environment, &session).await {
                self.save_backfill(&provider, &session, texts).await;
            }
        }
        if !codex.is_empty()
            && let Some(launcher) =
                native_codex::Launcher::for_provider(&self.provider_state_dir, "codex").await
        {
            let threads: Vec<String> = codex.iter().map(|(_, session)| session.clone()).collect();
            let read = launcher.conversation_texts(&threads).await;
            for ((provider, session), texts) in codex.iter().zip(read) {
                if let Some(texts) = texts {
                    self.save_backfill(provider, session, texts).await;
                }
            }
        }
    }

    async fn save_backfill(&self, provider: &str, session: &str, mut texts: Vec<ConversationText>) {
        let mut bytes = 0;
        texts.retain(|text| {
            bytes += text.text.len();
            bytes <= SESSION_TEXT_BYTES
        });
        if let Err(error) =
            db::save_conversation_backfill(&self.pool, provider, session, &texts).await
        {
            tracing::warn!(%error, "a closed session's texts could not be kept for search");
        }
    }
}

/// Clears the running mark when the read ends, however it ends.
struct Running<'a>(&'a AtomicBool);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// The requests and final answers in a Claude Code session file: empty when the session has no
/// file, `None` when the read ran out of time.
async fn read_claude(env: &ShellEnvironment, session: &str) -> Option<Vec<ConversationText>> {
    let home = native_claude::config_dir(env);
    if !home.is_absolute() {
        return Some(Vec::new());
    }
    let filename = format!("{session}.jsonl");
    native_records::read(move |deadline| {
        let Some(file) = native_claude::find_transcript(&home, None, &filename, deadline) else {
            return (Instant::now() < deadline).then(Vec::new);
        };
        let mut texts = ClaudeTexts::default();
        native_records::scan::<()>(&file, deadline, |line| {
            texts.read(line);
            None
        });
        (Instant::now() < deadline).then(|| texts.finish())
    })
    .await
}

/// Collects a Claude Code record's requests and, for each, the last reply before the next one.
#[derive(Default)]
struct ClaudeTexts {
    texts: Vec<ConversationText>,
    /// The latest reply since the last request; the final answer once the next request comes.
    reply: Option<(String, String)>,
}

impl ClaudeTexts {
    fn read(&mut self, line: &str) {
        // Most lines are tool calls and results; only these two kinds hold conversation.
        if !line.contains("\"type\":\"user\"") && !line.contains("\"type\":\"assistant\"") {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if entry["isSidechain"] == true {
            return;
        }
        let id = entry["uuid"].as_str().unwrap_or_default();
        let content = &entry["message"]["content"];
        let text = match content {
            Value::String(text) => text.clone(),
            Value::Array(blocks) => blocks
                .iter()
                .filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => return,
        };
        let text = text.trim();
        if text.is_empty() || id.is_empty() {
            return;
        }
        match entry["type"].as_str() {
            Some("assistant") => self.reply = Some((id.into(), text.into())),
            // What Claude Code or a command wrote into the conversation is not a request.
            Some("user")
                if entry["isMeta"] != true
                    && entry["isCompactSummary"] != true
                    && !text.starts_with('<')
                    && !text.starts_with("[Request interrupted") =>
            {
                self.answer();
                self.texts.push(ConversationText {
                    item_id: id.into(),
                    answer: false,
                    text: text.into(),
                });
            }
            _ => {}
        }
    }

    fn answer(&mut self) {
        if let Some((id, text)) = self.reply.take() {
            self.texts.push(ConversationText {
                item_id: id,
                answer: true,
                text,
            });
        }
    }

    fn finish(mut self) -> Vec<ConversationText> {
        self.answer();
        self.texts
    }
}

/// Collects a Codex thread's requests and each turn's final answer from its items in order.
#[derive(Default)]
pub(super) struct CodexTexts {
    texts: Vec<ConversationText>,
    turn: String,
    /// The turn's reply marked final, or else its last one.
    reply: Option<(String, String, bool)>,
}

impl CodexTexts {
    pub(super) fn read(&mut self, turn: &str, item: &Value) {
        if turn != self.turn {
            self.answer();
            self.turn = turn.into();
        }
        let id = item["id"].as_str().unwrap_or_default();
        if id.is_empty() {
            return;
        }
        match item["type"].as_str() {
            Some("userMessage") => {
                let text = item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| part["type"] == "text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                if !text.trim().is_empty() {
                    self.texts.push(ConversationText {
                        item_id: id.into(),
                        answer: false,
                        text: text.trim().into(),
                    });
                }
            }
            Some("agentMessage") => {
                let Some(text) = item["text"].as_str().filter(|text| !text.trim().is_empty())
                else {
                    return;
                };
                let last = item["phase"] == "final_answer";
                if last || !self.reply.as_ref().is_some_and(|(_, _, last)| *last) {
                    self.reply = Some((id.into(), text.trim().into(), last));
                }
            }
            _ => {}
        }
    }

    fn answer(&mut self) {
        if let Some((id, text, _)) = self.reply.take() {
            self.texts.push(ConversationText {
                item_id: id,
                answer: true,
                text,
            });
        }
    }

    pub(super) fn finish(mut self) -> Vec<ConversationText> {
        self.answer();
        self.texts
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    fn shown(texts: &[ConversationText]) -> Vec<String> {
        texts
            .iter()
            .map(|text| {
                format!(
                    "{} {}",
                    if text.answer { "answer" } else { "request" },
                    text.text
                )
            })
            .collect()
    }

    #[test]
    fn a_claude_record_gives_its_requests_and_the_last_reply_before_each_next_one() {
        let mut texts = ClaudeTexts::default();
        for entry in [
            json!({"type":"user","uuid":"u1","message":{"role":"user","content":"무선 게임패드 추천해줘"}}),
            json!({"type":"assistant","uuid":"a1","message":{"content":[{"type":"text","text":"찾아볼게요."},{"type":"tool_use","id":"t","name":"WebSearch","input":{}}]}}),
            // A tool result is a user entry without text, and a subagent's lines are not this
            // conversation.
            json!({"type":"user","uuid":"r1","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"8BitDo"}]}}),
            json!({"type":"assistant","uuid":"s1","isSidechain":true,"message":{"content":[{"type":"text","text":"하위 답변"}]}}),
            json!({"type":"assistant","uuid":"a2","message":{"content":[{"type":"text","text":"8BitDo Ultimate 2를 권합니다."}]}}),
            json!({"type":"user","uuid":"m1","isMeta":true,"message":{"content":"Caveat: local command"}}),
            json!({"type":"user","uuid":"c1","message":{"content":"<command-name>/model</command-name>"}}),
            json!({"type":"user","uuid":"u2","message":{"content":[{"type":"text","text":"화이트로 찾아줘"}]}}),
            json!({"type":"assistant","uuid":"a3","message":{"content":[{"type":"text","text":"G마켓에 있어요."}]}}),
        ] {
            texts.read(&entry.to_string());
        }
        texts.read("not json");
        assert_eq!(
            shown(&texts.finish()),
            [
                "request 무선 게임패드 추천해줘",
                "answer 8BitDo Ultimate 2를 권합니다.",
                "request 화이트로 찾아줘",
                "answer G마켓에 있어요.",
            ]
        );
    }

    #[test]
    fn a_codex_thread_gives_its_requests_and_each_turns_final_answer() {
        let mut texts = CodexTexts::default();
        for (turn, item) in [
            (
                "t1",
                json!({"type":"userMessage","id":"u1","content":[{"type":"text","text":"컨트롤러 추천"},{"type":"image","url":"data:"}]}),
            ),
            (
                "t1",
                json!({"type":"agentMessage","id":"a1","phase":"commentary","text":"찾아볼게요."}),
            ),
            (
                "t1",
                json!({"type":"commandExecution","id":"c1","command":"ls"}),
            ),
            (
                "t1",
                json!({"type":"agentMessage","id":"a2","phase":"final_answer","text":"8BitDo를 권합니다."}),
            ),
            (
                "t1",
                json!({"type":"agentMessage","id":"a3","phase":"commentary","text":"덧붙임"}),
            ),
            // A turn without a reply marked final keeps its last one.
            (
                "t2",
                json!({"type":"userMessage","id":"u2","content":[{"type":"text","text":"화이트는?"}]}),
            ),
            (
                "t2",
                json!({"type":"agentMessage","id":"a4","text":"확인 중"}),
            ),
            (
                "t2",
                json!({"type":"agentMessage","id":"a5","text":"G마켓에 있어요."}),
            ),
        ] {
            texts.read(turn, &item);
        }
        assert_eq!(
            shown(&texts.finish()),
            [
                "request 컨트롤러 추천",
                "answer 8BitDo를 권합니다.",
                "request 화이트는?",
                "answer G마켓에 있어요.",
            ]
        );
    }

    #[tokio::test]
    async fn a_closed_claude_session_is_read_once_from_its_record_and_then_found() {
        let manager = test_manager().await;
        let home = std::env::temp_dir().join(format!("stoa-claude-search-{}", Uuid::now_v7()));
        let project = home.join("projects").join("-repo");
        std::fs::create_dir_all(&project).unwrap();
        let (session, absent) = (Uuid::now_v7().to_string(), Uuid::now_v7().to_string());
        std::fs::write(
            project.join(format!("{session}.jsonl")),
            [
                json!({"type":"user","uuid":"u1","message":{"content":"무선 게임 컨트롤러 추천"}}),
                json!({"type":"assistant","uuid":"a1","message":{"content":[{"type":"text","text":"8BitDo를 권합니다."}]}}),
            ]
            .map(|entry| entry.to_string())
            .join("\n"),
        )
        .unwrap();
        let env = ShellEnvironment::from([(
            "CLAUDE_CONFIG_DIR".into(),
            home.to_string_lossy().into_owned(),
        )]);
        for id in [&session, &absent] {
            let texts = read_claude(&env, id).await.unwrap();
            manager.save_backfill("claude", id, texts).await;
        }
        let found = manager.search_conversations("컨트롤러 8bitdo".into()).await;
        assert_eq!(found.sessions.len(), 1);
        assert_eq!(found.sessions[0].session_id, session);
        assert_eq!(
            found.sessions[0].excerpts,
            ["8BitDo를 권합니다.", "무선 게임 컨트롤러 추천"]
        );
        // Both are settled: the one with a record and the one without are not read again, and an
        // ID that is no UUID is never looked up.
        let named = [
            ("claude".to_owned(), session),
            ("claude".to_owned(), absent),
            ("claude".to_owned(), "new".to_owned()),
        ];
        assert_eq!(
            db::sessions_without_conversation_texts(&manager.pool, &named)
                .await
                .unwrap(),
            [("claude".to_owned(), "new".to_owned())]
        );
        manager
            .read_closed_sessions(vec![AgentSessionRef {
                provider: "claude".into(),
                session_id: "../outside".into(),
            }])
            .await;
        std::fs::remove_dir_all(home).unwrap();
    }
}
