//! An Agent Pane's session on its provider, interpreted inside the Daemon while the Agent Process
//! Host runs the provider's CLI.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
};

use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};

use crate::{
    agent_host::{
        COMPATIBLE_GENERATION, process_client::ThinSessionClient, wire::SessionEnvironment,
    },
    agent_runtime::{native::ThinOpened, session::LocalSession},
    error::{DaemonError, DaemonResult},
};

const EVENT_CAPACITY: usize = 2048;

/// One event of a Pane's provider session.
#[derive(Clone, Debug)]
pub enum AgentHostEvent {
    Provider { envelope: Value },
    Error { message: String },
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum SessionOpenError {
    #[error("Cannot reopen the attached session without its working directory: {}", .0.display())]
    MissingDirectory(PathBuf),
    #[error("{error}")]
    Held {
        session_id: String,
        error: DaemonError,
    },
    #[error(transparent)]
    Other(#[from] DaemonError),
}

#[derive(Clone)]
pub struct HostedAgentSession {
    /// The Host provider ID, which is also the Pane's provider.
    pub provider: String,
    pub session_id: String,
    pub cwd: PathBuf,
    client: ThinSessionClient,
    session: Arc<StdMutex<Option<LocalSession>>>,
    snapshot: Value,
    env: Option<BTreeMap<String, String>>,
    host_generation: u16,
    events: broadcast::Sender<AgentHostEvent>,
    detached: tokio::sync::watch::Sender<bool>,
}

impl HostedAgentSession {
    /// Opens the provider for the Pane, resuming the native session `resume` when given, using
    /// `provider_state_dir` for provider configuration and `endpoint` for the target Agent Host
    /// slot. `settings` are the original create settings (model, mode, thinking, features); `env`
    /// is the calling shell's environment when the Stoa CLI starts it.
    #[expect(clippy::too_many_arguments)]
    pub async fn start_with_state(
        provider_state_dir: PathBuf,
        endpoint: PathBuf,
        daemon_id: stoa_domain::DaemonId,
        pane_id: stoa_domain::PaneId,
        provider: String,
        cwd: PathBuf,
        resume: Option<String>,
        settings: Option<Value>,
        env: Option<BTreeMap<String, String>>,
        released: bool,
    ) -> DaemonResult<Self> {
        let host = crate::agent_host::status(&endpoint, daemon_id).await?;
        if host.generation < COMPATIBLE_GENERATION {
            return Err(DaemonError::AgentHostUpdateRequired);
        }
        let env = env.map(SessionEnvironment);
        #[cfg(all(unix, any(test, feature = "test-support")))]
        if let Some(fixture) = crate::agent_host::fixture_at(&endpoint) {
            let opened = fixture
                .open(
                    endpoint,
                    daemon_id,
                    pane_id,
                    provider,
                    cwd,
                    settings,
                    env,
                    resume,
                    released,
                    host.generation,
                )
                .await?;
            return Ok(Self::from_thin(opened));
        }
        let opened = crate::agent_runtime::native::open_thin(
            &provider_state_dir,
            endpoint,
            daemon_id,
            pane_id,
            &provider,
            &cwd,
            &settings.unwrap_or(Value::Null),
            env.as_ref(),
            resume.as_deref(),
            released,
            host.generation,
        )
        .await?;
        Ok(Self::from_thin(opened))
    }

    /// Codex names its thread when it opens.
    #[expect(clippy::too_many_arguments)]
    pub async fn start_codex(
        provider_state_dir: PathBuf,
        endpoint: PathBuf,
        daemon_id: stoa_domain::DaemonId,
        pane_id: stoa_domain::PaneId,
        cwd: PathBuf,
        resume: Option<String>,
        settings: Option<Value>,
        env: Option<BTreeMap<String, String>>,
        released: bool,
    ) -> DaemonResult<Self> {
        let session = Self::start_with_state(
            provider_state_dir,
            endpoint,
            daemon_id,
            pane_id,
            "codex".into(),
            cwd,
            resume,
            settings,
            env,
            released,
        )
        .await?;
        if session
            .session_id
            .starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX)
        {
            session.close().await;
            return Err(DaemonError::configuration("Codex opened no native thread"));
        }
        Ok(session)
    }

    /// The Agent Host's session for the Pane, if it runs one of `providers` (any when empty).
    pub(crate) async fn attach(
        provider_state_dir: PathBuf,
        endpoint: PathBuf,
        daemon_id: stoa_domain::DaemonId,
        pane_id: stoa_domain::PaneId,
        providers: &[&str],
    ) -> Result<Self, SessionOpenError> {
        let host = crate::agent_host::status(&endpoint, daemon_id).await?;
        if host.generation < COMPATIBLE_GENERATION {
            return Err(DaemonError::AgentHostUpdateRequired.into());
        }
        #[cfg(all(unix, any(test, feature = "test-support")))]
        if let Some(fixture) = crate::agent_host::fixture_at(&endpoint) {
            let opened = fixture
                .attach(endpoint, daemon_id, pane_id, providers)
                .await?;
            return Ok(Self::from_thin(opened));
        }
        let opened = crate::agent_runtime::native::reattach_thin(
            &provider_state_dir,
            endpoint,
            daemon_id,
            pane_id,
            providers,
        )
        .await?;
        Ok(Self::from_thin(opened))
    }

    fn from_thin(opened: ThinOpened) -> Self {
        let (events, _) = broadcast::channel(EVENT_CAPACITY);
        let (detached, mut detached_rx) = tokio::sync::watch::channel(false);
        let forward_events = events.clone();
        let mut rx: mpsc::Receiver<Value> = opened.events;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    next = rx.recv() => match next {
                        Some(envelope) => {
                            let event = if let Some(message) = envelope["disconnected"].as_str() {
                                AgentHostEvent::Error {
                                    message: message.to_owned(),
                                }
                            } else {
                                AgentHostEvent::Provider { envelope }
                            };
                            let _ = forward_events.send(event);
                        }
                        None => break,
                    },
                    _ = detached_rx.changed() => {
                        if *detached_rx.borrow_and_update() {
                            break;
                        }
                    }
                }
            }
        });
        Self {
            provider: opened.provider,
            session_id: opened.session_id,
            cwd: opened.cwd,
            client: opened.client,
            session: Arc::new(StdMutex::new(Some(opened.session))),
            snapshot: opened.snapshot,
            env: opened.env,
            host_generation: opened.host_generation,
            events,
            detached,
        }
    }

    /// The provider process to distinguish from ACP terminals in the live inventory.
    pub(crate) fn provider_pid(&self) -> Option<u32> {
        self.client.provider_pid()
    }

    /// Where the Agent Host that runs this session listens.
    pub fn endpoint(&self) -> &Path {
        self.client.endpoint()
    }

    /// Behavior generation reported by the Agent Host hosting this session.
    pub fn host_generation(&self) -> u16 {
        self.host_generation
    }

    /// The calling shell's environment the session started with.
    pub fn env(&self) -> Option<BTreeMap<String, String>> {
        self.env.clone()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AgentHostEvent> {
        self.events.subscribe()
    }

    pub async fn call_provider(&self, method: &str, args: Value) -> DaemonResult<Value> {
        let local = self
            .session
            .lock()
            .expect("hosted session lock")
            .clone()
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!("daemon.agent.sessionClosed"))
            })?;
        local.call(method, args).await
    }

    /// Marks whether this session runs on an outdated Host slot that is draining toward a newer one.
    pub async fn set_draining(&self, draining: bool) {
        let _ = self.call_provider("setDraining", json!([draining])).await;
    }

    pub fn provider_snapshot(&self) -> &Value {
        &self.snapshot
    }

    pub async fn close(&self) {
        self.detached.send_replace(true);
        let local = self.session.lock().expect("hosted session lock").take();
        if let Some(local) = local {
            local.close().await;
        }
        self.client.close_session().await;
    }

    /// Stops following the session; the Agent Host keeps running it (and its provider subprocess).
    pub fn detach(&self) {
        self.detached.send_replace(true);
        // Dropping the in-process interpreter closes its command channel cleanly; the Host keeps
        // its child process and ACP terminals alive.
        let _ = self.session.lock().expect("hosted session lock").take();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;
    use stoa_domain::{DaemonId, PaneId};
    use uuid::Uuid;

    fn write_provider_config(state_dir: &Path, providers: Value) {
        let home = crate::agent_runtime::native::provider_home(state_dir);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "agents": { "providers": providers }
            }))
            .unwrap(),
        )
        .unwrap();
    }

    async fn wait_provider_event(
        events: &mut broadcast::Receiver<AgentHostEvent>,
        kind: &str,
    ) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match events.recv().await.expect("event stream open") {
                    AgentHostEvent::Provider { envelope } => {
                        if envelope["event"]["type"] == kind {
                            return envelope;
                        }
                    }
                    AgentHostEvent::Error { message } => {
                        panic!("unexpected host error while waiting for {kind}: {message}");
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {kind}"))
    }

    // Claude Code refuses to resume a session that runs in the background, says why on stderr and
    // exits before it answers `initialize`; the start fails with its words, as in a terminal.
    #[tokio::test]
    async fn a_claude_that_refuses_to_start_fails_the_start_in_its_own_words() {
        let root = PathBuf::from("/tmp").join(format!("stoa-thin-refusal-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        let refusal = "Error: That session is running in the background (554c00db).";
        write_provider_config(
            &root,
            json!({
                "claude": {
                    "command": ["/bin/sh", "-c", format!("printf '%s\\n' '{refusal}' >&2; exit 1")]
                }
            }),
        );
        let host = crate::agent_host::serve_thin(&root);
        let started = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            DaemonId::new(),
            PaneId::new(),
            "claude".into(),
            cwd,
            None,
            None,
            None,
            false,
        )
        .await;
        let Err(error) = started else {
            panic!("a Claude that exited at once started");
        };
        assert_eq!(error.user_message(), refusal);
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn thin_host_preserves_running_claude_turn_and_pending_approval_across_daemon_restart() {
        let root = PathBuf::from("/tmp").join(format!("stoa-thin-claude-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        let pid_file = root.join("claude.pid");
        let script = format!(
            r#"
printf '%s\n' "$$" > "{pid}"
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{{"type":"control_response","response":{{"subtype":"success","request_id":"%s","response":{{"commands":[],"models":[],"current_permission_mode":"default"}}}}}}\n' "$id"
      ;;
    *'"subtype":"get_settings"'*|*'"subtype":"get_context_usage"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{{"type":"control_response","response":{{"subtype":"success","request_id":"%s","response":{{}}}}}}\n' "$id"
      ;;
    *'"type":"user"'*)
      printf '%s\n' '{{"type":"system","subtype":"init","session_id":"11111111-1111-1111-1111-111111111111","model":"sonnet","permissionMode":"default"}}'
      printf '%s\n' '{{"type":"control_request","request_id":"perm-1","request":{{"subtype":"can_use_tool","tool_name":"Write","tool_use_id":"tool-1","input":{{"file_path":"a.txt","content":"hi"}}}}}}'
      ;;
    *'"request_id":"perm-1"'*)
      printf '%s\n' '{{"type":"assistant","uuid":"asst-1","parent_tool_use_id":null,"message":{{"id":"msg-1","model":"sonnet","content":[{{"type":"text","text":"survived-daemon-restart"}}]}} }}'
      printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"result":"survived-daemon-restart","usage":{{"output_tokens":5}}}}'
      ;;
  esac
done
"#,
            pid = pid_file.display()
        );
        write_provider_config(
            &root,
            json!({
                "claude": {
                    "command": ["/bin/sh", "-c", script]
                }
            }),
        );
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let host = crate::agent_host::serve_thin(&root);

        let session1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            "claude".into(),
            cwd.clone(),
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(session1.host_generation(), crate::agent_host::GENERATION);

        let mut events1 = session1.subscribe();
        session1
            .call_provider("send", json!([{"text": "write a file"}, "msg-1"]))
            .await
            .unwrap();
        let perm = wait_provider_event(&mut events1, "permission_requested").await;
        assert_eq!(perm["event"]["request"]["id"], "perm-1");
        let pid_before = std::fs::read_to_string(&pid_file).unwrap();

        // Simulate Daemon restart: detach the in-process interpreter without closing the Host session.
        session1.detach();
        drop(events1);
        drop(session1);

        let session2 =
            HostedAgentSession::attach(root.clone(), root.clone(), daemon_id, pane_id, &["claude"])
                .await
                .unwrap();
        assert_eq!(session2.provider_snapshot()["lifecycle"], "running");
        assert_eq!(
            session2.provider_snapshot()["pendingPermissions"][0]["id"],
            "perm-1"
        );
        // Same OS process survived inside the Thin Agent Process Host.
        assert_eq!(std::fs::read_to_string(&pid_file).unwrap(), pid_before);

        let mut events2 = session2.subscribe();
        session2
            .call_provider("respond", json!(["perm-1", {"behavior": "allow"}]))
            .await
            .unwrap();
        let done = wait_provider_event(&mut events2, "turn_completed").await;
        assert_eq!(done["completionText"], "survived-daemon-restart");

        session2.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn thin_host_preserves_running_codex_turn_and_pending_approval_across_daemon_restart() {
        let root = PathBuf::from("/tmp").join(format!("stoa-thin-codex-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        let bin = root.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let executable = bin.join("codex-fixture");
        std::os::unix::fs::symlink("/bin/sh", &executable).unwrap();
        let path = std::env::join_paths([bin.as_path(), Path::new("/usr/bin"), Path::new("/bin")])
            .unwrap()
            .into_string()
            .unwrap();
        let pid_file = root.join("codex.pid");
        let script = format!(
            r#"
printf '%s\n' "$$" > "{pid}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"userAgent":"codex-cli/0.170.0"}}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"codex-thread-1","cliVersion":"0.170.0"}}}}}}\n' "$id"
      ;;
    *'"method":"thread/read"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"codex-thread-1","turns":[]}}}}}}\n' "$id"
      ;;
    *'"method":"thread/backgroundTerminals/list"'*)
      printf '{{"id":%s,"result":{{"terminals":[]}}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"codex-thread-1","turn":{{"id":"turn-1"}}}}}}'
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn-1"}}}}}}\n' "$id"
      printf '%s\n' '{{"id":99,"method":"item/commandExecution/requestApproval","params":{{"threadId":"codex-thread-1","turnId":"turn-1","itemId":"cmd-1","command":"echo ok"}}}}'
      ;;
    *'"id":99'*'"result"'*)
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"codex-thread-1","turnId":"turn-1","itemId":"ans-1","delta":"codex-survived"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"codex-thread-1","turn":{{"id":"turn-1","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
            pid = pid_file.display()
        );
        write_provider_config(
            &root,
            json!({
                "codex": {
                    "command": ["codex-fixture", "-c", script]
                }
            }),
        );
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let host = crate::agent_host::serve_thin(&root);

        let session1 = HostedAgentSession::start_codex(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            cwd.clone(),
            None,
            None,
            Some(BTreeMap::from([("PATH".into(), path)])),
            false,
        )
        .await
        .unwrap();
        assert_eq!(session1.session_id, "codex-thread-1");

        let mut events1 = session1.subscribe();
        session1
            .call_provider("send", json!([{"text": "run command"}, "codex-msg-1"]))
            .await
            .unwrap();
        let perm = wait_provider_event(&mut events1, "permission_requested").await;
        let request_id = perm["event"]["request"]["id"].as_str().unwrap().to_owned();
        let pid_before = std::fs::read_to_string(&pid_file).unwrap();

        // Simulate Daemon restart while turn + approval are in flight.
        session1.detach();
        drop(events1);
        drop(session1);
        std::fs::remove_file(executable).unwrap();

        let session2 =
            HostedAgentSession::attach(root.clone(), root.clone(), daemon_id, pane_id, &["codex"])
                .await
                .unwrap();
        assert_eq!(session2.provider_snapshot()["lifecycle"], "running");
        assert_eq!(
            session2.provider_snapshot()["pendingPermissions"][0]["id"],
            request_id
        );
        assert_eq!(std::fs::read_to_string(&pid_file).unwrap(), pid_before);

        let mut events2 = session2.subscribe();
        session2
            .call_provider("respond", json!([request_id, {"behavior": "allow"}]))
            .await
            .unwrap();
        let done = wait_provider_event(&mut events2, "turn_completed").await;
        assert_eq!(done["completionText"], "codex-survived");

        session2.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn thin_host_preserves_acp_session_permission_and_terminal_across_daemon_restart() {
        let root = PathBuf::from("/tmp").join(format!("stoa-thin-acp-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        let pid_file = root.join("acp.pid");
        let script = format!(
            r#"
printf '%s\n' "$$" > "{pid}"
prompt_id=""
term_id=""
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentCapabilities":{{}}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"acp-sess-1"}}}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      prompt_id="$id"
      printf '%s\n' '{{"jsonrpc":"2.0","id":10,"method":"terminal/create","params":{{"sessionId":"acp-sess-1","command":"/bin/sh","args":["-c","printf term-alive; sleep 30"]}}}}'
      ;;
    *'"id":10'*'"terminalId"'*)
      term_id=$(printf '%s' "$line" | sed -n 's/.*"terminalId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"jsonrpc":"2.0","id":11,"method":"session/request_permission","params":{{"sessionId":"acp-sess-1","toolCall":{{"toolCallId":"tc-1","title":"Check terminal"}},"options":[{{"optionId":"yes","name":"Allow","kind":"allow_once"}}]}}}}'
      ;;
    *'"id":11'*'"outcome"'*)
      printf '{{"jsonrpc":"2.0","id":12,"method":"terminal/output","params":{{"sessionId":"acp-sess-1","terminalId":"%s"}}}}\n' "$term_id"
      ;;
    *'"id":12'*'"output"'*)
      printf '%s\n' '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"acp-sess-1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"acp-terminal-survived"}}}}}}}}'
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"stopReason":"end_turn"}}}}\n' "$prompt_id"
      ;;
  esac
done
"#,
            pid = pid_file.display()
        );
        write_provider_config(
            &root,
            json!({
                "mock-acp": {
                    "extends": "acp",
                    "label": "Mock ACP",
                    "command": ["/bin/sh", "-c", script]
                }
            }),
        );
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let host = crate::agent_host::serve_thin(&root);

        let session1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            "mock-acp".into(),
            cwd.clone(),
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(session1.session_id, "acp-sess-1");

        let mut events1 = session1.subscribe();
        session1
            .call_provider("send", json!([{"text": "start terminal"}, "acp-msg-1"]))
            .await
            .unwrap();
        let _perm = wait_provider_event(&mut events1, "permission_requested").await;
        let pid_before = std::fs::read_to_string(&pid_file).unwrap();

        // Simulate Daemon restart while ACP agent, permission prompt, AND ACP terminal are live.
        session1.detach();
        drop(events1);
        drop(session1);

        let session2 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            &["mock-acp"],
        )
        .await
        .unwrap();
        assert_eq!(session2.provider_snapshot()["lifecycle"], "running");
        assert_eq!(
            session2.provider_snapshot()["backgroundTasks"]
                .as_array()
                .map(Vec::len),
            Some(1)
        );
        let pending_id = session2.provider_snapshot()["pendingPermissions"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(std::fs::read_to_string(&pid_file).unwrap(), pid_before);

        let mut events2 = session2.subscribe();
        session2
            .call_provider("respond", json!([pending_id, {"behavior": "allow"}]))
            .await
            .unwrap();
        let done = wait_provider_event(&mut events2, "turn_completed").await;
        assert_eq!(done["completionText"], "acp-terminal-survived");

        session2.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn thin_host_preserves_antigravity_settings_across_daemon_restart_live_and_released() {
        use std::os::unix::fs::PermissionsExt as _;

        let root = PathBuf::from("/tmp").join(format!("stoa-thin-agy-settings-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        let settings_dir = root.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&settings_dir).unwrap();
        std::fs::write(
            settings_dir.join("settings.json"),
            br#"{"model":"Gemini 4 Neon (XHigh)","agentMode":"auto"}"#,
        )
        .unwrap();

        let fixture_path = root.join("native-acp-fixture.sh");
        std::fs::write(
            &fixture_path,
            include_str!("test-fixtures/native-acp-process.sh"),
        )
        .unwrap();
        let wrapper_path = root.join("fake-agy");
        std::fs::write(
            &wrapper_path,
            format!(
                "#!/bin/sh\nif [ \"${{1:-}}\" = \"--version\" ]; then\n  echo \"2.0.0\"\n  exit 0\nfi\nexec /bin/sh \"{}\"\n",
                fixture_path.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        write_provider_config(
            &root,
            json!({
                "antigravity": {
                    "command": [wrapper_path.to_string_lossy()]
                }
            }),
        );

        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let host = crate::agent_host::serve_thin(&root);
        let env = crate::agent::ShellEnvironment::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), root.to_string_lossy().into_owned()),
            ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
        ]);

        // Start a brand-new Antigravity session with empty explicit settings -> picks up settings.json.
        let session1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            "antigravity".into(),
            cwd.clone(),
            None,
            None,
            Some(env.clone()),
            false,
        )
        .await
        .unwrap();
        assert_eq!(
            session1.provider_snapshot()["agent"]["currentModeId"],
            "auto"
        );
        assert_eq!(
            session1.provider_snapshot()["agent"]["model"],
            "gemini-4-neon"
        );
        assert_eq!(
            session1.provider_snapshot()["agent"]["thinkingOptionId"],
            "xhigh"
        );

        // User explicitly switches mode and model while running.
        let updated = session1
            .call_provider(
                "configure",
                json!([{"modeId": "plan", "model": "claude-opus-5-5"}]),
            )
            .await
            .unwrap();
        assert_eq!(updated["agent"]["currentModeId"], "plan");
        assert_eq!(updated["agent"]["model"], "claude-opus-5-5");
        assert_eq!(updated["agent"]["thinkingOptionId"], "medium");

        // 1. Simulate Daemon restart while agy acp is STILL running (thin.child.is_some()).
        session1.detach();
        drop(session1);

        let session2 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            &["antigravity"],
        )
        .await
        .unwrap();
        assert_eq!(
            session2.provider_snapshot()["agent"]["currentModeId"],
            "plan"
        );
        assert_eq!(
            session2.provider_snapshot()["agent"]["model"],
            "claude-opus-5-5"
        );
        assert_eq!(
            session2.provider_snapshot()["agent"]["thinkingOptionId"],
            "medium"
        );

        // Complete a turn so the session is persistent and eligible for idle release.
        let mut events2 = session2.subscribe();
        session2
            .call_provider("send", json!([{"text": "outcome-probe-max_tokens"}, "t1"]))
            .await
            .unwrap();
        let _ = wait_provider_event(&mut events2, "turn_canceled").await;
        drop(events2);

        // 2. Release idle process (thin.child becomes None), then simulate another Daemon restart.
        assert_eq!(
            session2
                .call_provider("releaseIdle", json!([]))
                .await
                .unwrap(),
            true
        );
        session2.detach();
        drop(session2);

        let session3 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            &["antigravity"],
        )
        .await
        .unwrap();
        assert_eq!(
            session3.provider_snapshot()["agent"]["currentModeId"],
            "plan"
        );
        assert_eq!(
            session3.provider_snapshot()["agent"]["model"],
            "claude-opus-5-5"
        );
        assert_eq!(
            session3.provider_snapshot()["agent"]["thinkingOptionId"],
            "medium"
        );
        assert_eq!(
            session3.call_provider("prepare", json!([])).await.unwrap(),
            true
        );
        let after_prepare = session3.call_provider("snapshot", json!([])).await.unwrap();
        assert_eq!(after_prepare["agent"]["currentModeId"], "plan");
        assert_eq!(after_prepare["agent"]["model"], "claude-opus-5-5");
        assert_eq!(after_prepare["agent"]["thinkingOptionId"], "medium");

        session3.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn thin_host_preserves_antigravity_sent_images_across_daemon_restart() {
        use base64::Engine as _;
        use std::os::unix::fs::PermissionsExt;

        let root = PathBuf::from("/tmp").join(format!("stoa-thin-agy-img-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        std::fs::create_dir_all(&cwd).unwrap();

        let fixture_path = root.join("native-acp-fixture.sh");
        std::fs::write(
            &fixture_path,
            include_str!("test-fixtures/native-acp-process.sh"),
        )
        .unwrap();
        let wrapper_path = root.join("fake-agy");
        std::fs::write(
            &wrapper_path,
            format!(
                "#!/bin/sh\nif [ \"${{1:-}}\" = \"--version\" ]; then\n  echo \"2.0.0\"\n  exit 0\nfi\nexec /bin/sh \"{}\"\n",
                fixture_path.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        write_provider_config(
            &root,
            json!({
                "antigravity": {
                    "command": [wrapper_path.to_string_lossy()]
                }
            }),
        );

        let daemon_id = DaemonId::new();
        let host = crate::agent_host::serve_thin(&root);
        let decode = |value: &Value| {
            base64::engine::general_purpose::STANDARD
                .decode(value["data"].as_str().unwrap())
                .unwrap()
        };

        // 1. Fresh session: send image prompts, then reattach across Daemon restarts.
        let fresh_pane = PaneId::new();
        let fresh_session_id = Uuid::now_v7().to_string();
        let fresh_env = crate::agent::ShellEnvironment::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), root.to_string_lossy().into_owned()),
            ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
            ("STOA_ACP_SESSION_ID".into(), fresh_session_id.clone()),
        ]);

        let session1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            fresh_pane,
            "antigravity".into(),
            cwd.clone(),
            None,
            None,
            Some(fresh_env.clone()),
            false,
        )
        .await
        .unwrap();
        let mut events1 = session1.subscribe();
        session1
            .call_provider(
                "send",
                json!([
                    {
                        "text": "image-probe",
                        "images": [{"mimeType": "image/png", "data": base64::engine::general_purpose::STANDARD.encode(b"LIVE_PNG")}]
                    },
                    "client-img-1"
                ]),
            )
            .await
            .unwrap();
        let _ = wait_provider_event(&mut events1, "turn_completed").await;
        drop(events1);
        let before = session1
            .call_provider("messageImage", json!(["client-img-1", 0]))
            .await
            .unwrap();
        assert_eq!(decode(&before), b"LIVE_PNG");

        session1.detach();
        drop(session1);

        let session2 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            fresh_pane,
            &["antigravity"],
        )
        .await
        .unwrap();
        let rows2 = session2.provider_snapshot()["timeline"]["rows"]
            .as_array()
            .unwrap()
            .clone();
        let user_row = rows2
            .iter()
            .find(|row| row["item"]["type"] == "user_message")
            .unwrap();
        assert_eq!(user_row["providerMessageId"], "step:0");
        assert_eq!(
            user_row["item"]["images"],
            json!([{"mimeType": "image/png"}])
        );
        let reattached_msg_id = user_row["item"]["messageId"].as_str().unwrap();
        let after_restart = session2
            .call_provider("messageImage", json!([reattached_msg_id, 0]))
            .await
            .unwrap();
        assert_eq!(decode(&after_restart), b"LIVE_PNG");

        // Send a second image prompt after reattach, then simulate a second Daemon restart.
        let mut events2 = session2.subscribe();
        session2
            .call_provider(
                "send",
                json!([
                    {
                        "text": "image-probe-delayed",
                        "images": [{"mimeType": "image/png", "data": base64::engine::general_purpose::STANDARD.encode(b"DELAYED_PNG")}]
                    },
                    "client-img-2"
                ]),
            )
            .await
            .unwrap();
        let _ = wait_provider_event(&mut events2, "turn_completed").await;
        drop(events2);
        session2.detach();
        drop(session2);

        let session3 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            fresh_pane,
            &["antigravity"],
        )
        .await
        .unwrap();
        let user_rows3: Vec<_> = session3.provider_snapshot()["timeline"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["item"]["type"] == "user_message")
            .cloned()
            .collect();
        assert_eq!(user_rows3.len(), 2);
        assert_eq!(user_rows3[0]["providerMessageId"], "step:0");
        assert_eq!(user_rows3[1]["providerMessageId"], "step:10");
        let first_img = session3
            .call_provider(
                "messageImage",
                json!([user_rows3[0]["item"]["messageId"].as_str().unwrap(), 0]),
            )
            .await
            .unwrap();
        assert_eq!(decode(&first_img), b"LIVE_PNG");
        let second_img = session3
            .call_provider(
                "messageImage",
                json!([user_rows3[1]["item"]["messageId"].as_str().unwrap(), 0]),
            )
            .await
            .unwrap();
        assert_eq!(decode(&second_img), b"DELAYED_PNG");
        session3.close().await;

        // 2. Resumed session: both initial_replay images and subsequent catch_up images survive
        //    reattach_thin.
        let replay_pane = PaneId::new();
        let replay_id = Uuid::now_v7().to_string();
        let brain = root.join(".gemini/antigravity-cli/brain").join(&replay_id);
        let logs = brain.join(".system_generated/logs");
        let uploads = brain.join(".user_uploaded");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::create_dir_all(&uploads).unwrap();
        let skipped_img = uploads.join("uploaded_media_skipped.png");
        let second_img_path = uploads.join("uploaded_media_second.jpg");
        std::fs::write(&skipped_img, b"SKIPPED").unwrap();
        std::fs::write(&second_img_path, b"SECOND_JPG").unwrap();
        let transcript = [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\nfirst prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n"
            }),
            json!({
                "step_index": 1,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n",
                "media": [{"mime_type": "image/png", "uri": skipped_img}]
            }),
            json!({
                "step_index": 2,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\nsecond prompt with image\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n",
                "media": [{"mime_type": "image/jpeg", "uri": second_img_path}]
            }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        std::fs::write(logs.join("transcript.jsonl"), format!("{transcript}\n")).unwrap();

        let replay_env = crate::agent::ShellEnvironment::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), root.to_string_lossy().into_owned()),
            ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
            ("STOA_ACP_SESSION_ID".into(), replay_id.clone()),
            ("STOA_ACP_IMAGE_REPLAY".into(), "1".into()),
        ]);
        let resumed1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            replay_pane,
            "antigravity".into(),
            cwd.clone(),
            Some(replay_id.clone()),
            None,
            Some(replay_env),
            false,
        )
        .await
        .unwrap();
        let mut replay_events = resumed1.subscribe();
        resumed1
            .call_provider(
                "send",
                json!([
                    {
                        "text": "image-probe-delayed",
                        "images": [{"mimeType": "image/png", "data": base64::engine::general_purpose::STANDARD.encode(b"DELAYED_PNG")}]
                    },
                    "client-img-after-resume"
                ]),
            )
            .await
            .unwrap();
        let _ = wait_provider_event(&mut replay_events, "turn_completed").await;
        drop(replay_events);
        resumed1.detach();
        drop(resumed1);

        let resumed2 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            replay_pane,
            &["antigravity"],
        )
        .await
        .unwrap();
        let resumed_users: Vec<_> = resumed2.provider_snapshot()["timeline"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["item"]["type"] == "user_message")
            .cloned()
            .collect();
        assert_eq!(resumed_users.len(), 3);
        assert_eq!(resumed_users[0]["item"]["messageId"], "step:0");
        assert_eq!(resumed_users[1]["item"]["messageId"], "step:2");
        assert_eq!(
            resumed_users[1]["item"]["images"],
            json!([{"mimeType": "image/jpeg"}])
        );
        assert_eq!(resumed_users[2]["providerMessageId"], "step:10");
        assert_eq!(
            resumed_users[2]["item"]["images"],
            json!([{"mimeType": "image/png"}])
        );

        let replayed_img = resumed2
            .call_provider("messageImage", json!(["step:2", 0]))
            .await
            .unwrap();
        assert_eq!(replayed_img["mimeType"], "image/jpeg");
        assert_eq!(decode(&replayed_img), b"SECOND_JPG");

        let catchup_img = resumed2
            .call_provider(
                "messageImage",
                json!([resumed_users[2]["item"]["messageId"].as_str().unwrap(), 0]),
            )
            .await
            .unwrap();
        assert_eq!(catchup_img["mimeType"], "image/png");
        assert_eq!(decode(&catchup_img), b"DELAYED_PNG");

        resumed2.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn thin_host_preserves_acp_turn_timestamps_across_daemon_restart_and_leaves_reloaded_history_unstamped()
     {
        let root = PathBuf::from("/tmp").join(format!("stoa-thin-acp-time-{}", Uuid::now_v7()));
        let cwd = root.join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        let script = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"acp-time-1"}}\n' "$id"
      ;;
    *'"method":"session/load"'*)
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-time-1","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"earlier"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-time-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"older answer"}}}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      sleep 0.2
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-time-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"timed answer"}}}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done
"#;
        write_provider_config(
            &root,
            json!({
                "acp-timed": {
                    "extends": "acp",
                    "label": "Timed ACP",
                    "command": ["/bin/sh", "-c", script]
                }
            }),
        );
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let host = crate::agent_host::serve_thin(&root);

        let session1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            "acp-timed".into(),
            cwd.clone(),
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap();
        let mut events1 = session1.subscribe();
        session1
            .call_provider("send", json!([{"text": "hello"}, "m1"]))
            .await
            .unwrap();
        let _ = wait_provider_event(&mut events1, "turn_completed").await;
        drop(events1);

        let before = session1.call_provider("snapshot", json!([])).await.unwrap();
        let rows_before = before["timeline"]["rows"].as_array().unwrap();
        assert_eq!(rows_before.len(), 2);
        let user_ts_before: jiff::Timestamp = rows_before[0]["timestamp"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        let answer_ts_before: jiff::Timestamp = rows_before[1]["timestamp"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(
            answer_ts_before.as_millisecond() - user_ts_before.as_millisecond() >= 150,
            "expected live turn span >= 150ms, got {} -> {}",
            user_ts_before,
            answer_ts_before
        );

        // Simulate Daemon restart while child is still alive: catch-up replay must keep original timestamps.
        session1.detach();
        drop(session1);
        tokio::time::sleep(Duration::from_millis(50)).await;

        let session2 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            &["acp-timed"],
        )
        .await
        .unwrap();
        let rows_after = session2.provider_snapshot()["timeline"]["rows"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(rows_after.len(), 2);
        let user_ts_after: jiff::Timestamp = rows_after[0]["timestamp"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        let answer_ts_after: jiff::Timestamp = rows_after[1]["timestamp"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(
            answer_ts_after.as_millisecond() - user_ts_after.as_millisecond() >= 150,
            "expected reattached turn span >= 150ms, got {} -> {}",
            user_ts_after,
            answer_ts_after
        );
        assert!(
            (user_ts_after.as_millisecond() - user_ts_before.as_millisecond()).abs() < 100,
            "reattached prompt timestamp drifted from live: {} vs {}",
            user_ts_after,
            user_ts_before
        );

        // Release idle process and reattach via session/load: replayed ACP rows must stay timestamp: null.
        assert_eq!(
            session2
                .call_provider("releaseIdle", json!([]))
                .await
                .unwrap(),
            true
        );
        session2.detach();
        drop(session2);

        let session3 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            &["acp-timed"],
        )
        .await
        .unwrap();
        let reloaded_rows = session3.provider_snapshot()["timeline"]["rows"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(reloaded_rows.len(), 2);
        assert!(reloaded_rows[0]["timestamp"].is_null());
        assert!(reloaded_rows[1]["timestamp"].is_null());
        assert!(session3.provider_snapshot()["agent"]["lastUserMessageAt"].is_null());

        session3.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn acp_thin_reattach_ignores_fork_reply_config_options() {
        let root = PathBuf::from("/tmp").join(format!("stoa-thin-acp-fork-{}", Uuid::now_v7()));
        let cwd = root.join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let script = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"fork":{},"close":{}}},"agentInfo":{"name":"fork-fixture","version":"1"}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"src-1","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"model-a","options":[{"value":"model-a","name":"Model A"},{"value":"model-b","name":"Model B"}]}]}}\n' "$id"
      ;;
    *'"method":"session/fork"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"copy-1","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"model-b","options":[{"value":"model-a","name":"Model A"},{"value":"model-b","name":"Model B"}]}]}}\n' "$id"
      ;;
    *'"method":"session/close"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      ;;
  esac
done
"#;
        write_provider_config(
            &root,
            json!({
                "acp-fork": {
                    "extends": "acp",
                    "label": "Fork ACP",
                    "command": ["/bin/sh", "-c", script]
                }
            }),
        );
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let host = crate::agent_host::serve_thin(&root);

        let session1 = HostedAgentSession::start_with_state(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            "acp-fork".into(),
            cwd.clone(),
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(session1.provider_snapshot()["agent"]["model"], "model-a");
        let forked = session1.call_provider("fork", json!([{}])).await.unwrap();
        assert_eq!(forked["sessionId"], "copy-1");

        // Detach and reattach via thin-host catch-up replay: session/fork's configOptions must NOT
        // overwrite the source session's model.
        session1.detach();
        drop(session1);
        tokio::time::sleep(Duration::from_millis(50)).await;

        let session2 = HostedAgentSession::attach(
            root.clone(),
            root.clone(),
            daemon_id,
            pane_id,
            &["acp-fork"],
        )
        .await
        .unwrap();
        assert_eq!(session2.provider_snapshot()["agent"]["model"], "model-a");
        assert_eq!(
            session2.provider_snapshot()["workspaceFeatures"]["nativeSessionFork"],
            true
        );

        session2.close().await;
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }
}
