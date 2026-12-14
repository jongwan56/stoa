//! A Codex thread with its turn, permission, and replay state in the Host.
use super::{
    codex_background::{self, Foreground},
    codex_children,
    codex_commands::{self, Command as SlashCommand, Skills},
    codex_events,
    codex_fork::ForkRequest,
    codex_history,
    codex_options::{self, Options},
    codex_questions::QuestionSet,
    codex_requests::Permission,
    codex_warnings::Warnings,
    idle::{self, IdleClock},
    live_state::LiveState,
    prompt::{Format, Prompt},
};
use crate::{
    agent::ShellEnvironment,
    agent_host::{
        process_client::ThinSessionClient,
        wire::{RawEvent, SessionEnvironment, ThinSessionState},
    },
    error::{DaemonError, DaemonResult},
    provider_rpc::{Caller, Connection, RemoteLaunchSpec},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    future,
    path::PathBuf,
    time::Duration,
};
use stoa_domain::PaneId;
use stoa_protocol::AgentBackgroundTask;
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::Instant,
};

const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
const TURN_TIMEOUT: Duration = Duration::from_secs(120);

/// Why a request to a Codex session cannot run while Stoa is not connected to it.
fn not_connected() -> (String, stoa_protocol::AgentText) {
    stoa_protocol::agent_text!("daemonAgents.codex.notConnected")
}

type Reply = oneshot::Sender<DaemonResult<Value>>;

#[derive(Clone)]
pub(crate) struct CodexLive {
    mail: mpsc::Sender<Command>,
}

enum Command {
    Call {
        method: String,
        args: Value,
        reply: Reply,
    },
    Close(oneshot::Sender<()>),
}

struct ChildQuery {
    search: bool,
    args: Value,
    reply: Reply,
}

enum Completed {
    Send {
        raw: DaemonResult<Value>,
        reply: Reply,
    },
    Commands {
        raw: Option<DaemonResult<Value>>,
        prompts: Vec<Value>,
        reply: Reply,
    },
    Slash {
        notice: Option<Value>,
        turn: Option<String>,
        reply: Reply,
    },
    Catalog {
        raw: DaemonResult<Value>,
        reply: Reply,
    },
    Rename {
        title: String,
        raw: DaemonResult<Value>,
        reply: Reply,
    },
    Interrupt {
        raw: DaemonResult<Value>,
        action: InterruptAction,
    },
    Steer {
        raw: DaemonResult<Value>,
        turn: String,
        prompt: Prompt,
        reply: Reply,
    },
    Fork {
        raw: DaemonResult<String>,
        reply: Reply,
    },
    /// The thread's history read after `thread/revert`, with the rewind that asked for it.
    Reverted {
        raw: DaemonResult<(Value, codex_history::History)>,
        reply: Option<Reply>,
    },
    ChildHistory {
        root: String,
        child: String,
        raw: DaemonResult<(Value, codex_history::History)>,
    },
    Background {
        revision: u64,
        raw: DaemonResult<Vec<AgentBackgroundTask>>,
    },
}

/// Who the next `thread/reverted` of the thread belongs to. Codex sends it right after
/// answering `thread/revert`, so this Pane's own rewind may see it before or after the answer.
enum RevertNotice {
    /// Another client of the app-server reverted the thread.
    Foreign,
    /// This Pane's rewind waits for Codex's answer.
    Awaited,
    /// The notice came before the answer of this Pane's rewind.
    Arrived,
    /// This Pane's rewind was answered, and its notice is still to come.
    Due,
}

enum InterruptAction {
    Stop(Reply),
    Replace(String),
}

struct Replacement {
    turn: String,
    prompt: Prompt,
    reply: Reply,
    deadline: Instant,
}

struct Session {
    connection: Option<Connection>,
    launch: Option<Launch>,
    idle: IdleClock,
    state: LiveState,
    settings: Options,
    events: mpsc::Sender<Value>,
    projection: codex_events::CodexEvents,
    pending_prompt: Option<Prompt>,
    replacement: Option<Replacement>,
    steering: bool,
    copying: bool,
    revert_notice: RevertNotice,
    paginated: bool,
    skills: Option<Skills>,
    permissions: HashMap<String, Permission>,
    questions: HashMap<String, QuestionSet>,
    historical_children: HashSet<String>,
    child_reads: HashMap<String, Vec<ChildQuery>>,
    foreground: Foreground,
    background_due: Option<Instant>,
    background_rev: u64,
    background_pending: bool,
    warnings: Warnings,
    completed: JoinSet<Completed>,
    server_identity: Option<String>,
    replaying: bool,
    answered_rpc_ids: HashSet<Value>,
}

#[derive(Clone)]
pub(crate) struct Launch {
    pub executable: PathBuf,
    pub cwd: PathBuf,
    pub env: ShellEnvironment,
    pub arguments: Vec<String>,
    pub provider: String,
    pub thin_host: Option<ThinSessionClient>,
}

impl Launch {
    pub(super) async fn connect_ephemeral(&self) -> DaemonResult<Connection> {
        let executable = super::native::executable_for_launch(&self.executable, &self.env)?;
        let mut command = crate::process::async_command(executable.as_ref());
        command
            .args(&self.arguments)
            .arg("app-server")
            .env_clear()
            .envs(&self.env)
            .current_dir(&self.cwd);
        crate::agent::native_codex::connect_local_app_server(command).await
    }

    pub(super) async fn connect(&self) -> DaemonResult<Connection> {
        if let Some(host) = self.thin_host.clone() {
            let executable = super::native::executable_for_launch(&self.executable, &self.env)?;
            let mut args = self.arguments.clone();
            args.push("app-server".into());
            let connection = Connection::launch_remote(
                RemoteLaunchSpec {
                    host,
                    executable: executable.into_owned(),
                    args,
                    cwd: self.cwd.clone(),
                    env: SessionEnvironment(self.env.clone()),
                    frame_limit: 128 * 1024 * 1024,
                },
                false,
            )
            .await?;
            crate::agent::native_codex::initialize_app_server(connection).await
        } else {
            self.connect_ephemeral().await
        }
    }
}

impl CodexLive {
    #[cfg(all(test, unix))]
    pub(crate) async fn open(
        connection: Connection,
        pane: PaneId,
        cwd: &str,
        settings: Value,
        resume: Option<&str>,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        Self::open_with(connection, pane, cwd, settings, resume, None, false).await
    }

    pub(crate) async fn open_local(
        launch: Launch,
        pane: PaneId,
        settings: Value,
        resume: Option<&str>,
        released: bool,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        let connection = if released {
            launch.connect_ephemeral().await?
        } else {
            launch.connect().await?
        };
        let cwd = launch.cwd.to_string_lossy().into_owned();
        Self::open_with(
            connection,
            pane,
            &cwd,
            settings,
            resume,
            Some(launch),
            released,
        )
        .await
    }

    pub(crate) async fn reattach_thin(
        mut launch: Launch,
        pane: PaneId,
        host: ThinSessionClient,
        thin: ThinSessionState,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        launch.thin_host = Some(host.clone());
        let custom_title = thin.vendor_meta["title"].as_str().map(str::to_owned);
        if thin.child.is_none() {
            let (live, mut snapshot, events) =
                Self::open_local(launch, pane, thin.settings, Some(&thin.session_id), true).await?;
            if let Some(title) = custom_title {
                let _ = live.call("setTitle", json!([title])).await;
                if let Ok(updated) = live.call("snapshot", json!([])).await {
                    snapshot = updated;
                }
            }
            return Ok((live, snapshot, events));
        }

        let child = thin.child.expect("checked Some");
        let after = child.checkpoint_seq.max(child.bootstrap_end_seq);
        let (mut connection, catch_up) =
            Connection::attach_remote(host, child.process_id, after, false).await?;
        let meta = &thin.vendor_meta;
        let initial_completed_turns = meta["completedTurns"].as_u64().unwrap_or(0);
        let server_identity = meta["serverIdentity"].as_str().map(str::to_owned);
        connection.server_identity = server_identity.clone();

        let mut exclude_turns = HashSet::new();
        let mut answered_rpc_ids = HashSet::new();
        for record in &catch_up {
            match &record.event {
                RawEvent::Out { frame }
                    if frame.get("method").is_none() && frame.get("id").is_some() =>
                {
                    answered_rpc_ids.insert(frame["id"].clone());
                }
                RawEvent::In { frame } => {
                    if frame["method"] == "turn/started"
                        && frame["params"]["threadId"] == thin.session_id
                        && let Some(turn) = frame["params"]["turn"]["id"].as_str()
                    {
                        exclude_turns.insert(turn.to_owned());
                    } else if frame.get("method").is_none()
                        && let Some(turn) = frame["result"]["turn"]["id"].as_str()
                    {
                        exclude_turns.insert(turn.to_owned());
                    }
                }
                _ => {}
            }
        }

        let chosen = if meta["chosen"].is_object() {
            meta["chosen"].clone()
        } else {
            thin.settings.clone()
        };
        let profile_settings = super::catalog::ModelProfile::read(&chosen);
        let mut settings = Options::new(chosen)?;
        if meta["native"].is_object() {
            settings.restore_native(meta["native"].clone());
        }

        let exited_in_catch_up = catch_up
            .iter()
            .any(|record| matches!(record.event, RawEvent::Exit(_)));
        let cwd = launch.cwd.to_string_lossy().into_owned();
        let (thread_info, history) = if !exited_in_catch_up {
            let reply = connection
                .caller
                .request(
                    "thread/read",
                    json!({"threadId": thin.session_id, "includeTurns": false}),
                    Duration::from_secs(10),
                )
                .await
                .and_then(reply_result);
            match reply {
                Ok(reply) => {
                    let thread = reply["thread"].clone();
                    let history =
                        codex_history::read_excluding(&connection.caller, &thread, &exclude_turns)
                            .await
                            .ok();
                    (Some(thread), history)
                }
                Err(error) => {
                    tracing::warn!(%pane, %error, "Codex thread/read failed during thin reattach");
                    (None, None)
                }
            }
        } else if let Ok(ephemeral) = launch.connect_ephemeral().await {
            let reply = ephemeral
                .caller
                .request(
                    "thread/read",
                    json!({"threadId": thin.session_id, "includeTurns": false}),
                    Duration::from_secs(10),
                )
                .await
                .and_then(reply_result);
            let loaded = match reply {
                Ok(reply) => {
                    let thread = reply["thread"].clone();
                    let history =
                        codex_history::read_excluding(&ephemeral.caller, &thread, &exclude_turns)
                            .await
                            .ok();
                    (Some(thread), history)
                }
                Err(_) => (None, None),
            };
            ephemeral.close().await;
            loaded
        } else {
            (None, None)
        };

        let mut state = LiveState::new(
            pane,
            &launch.provider,
            thin.session_id.clone(),
            cwd,
            &settings.reported(),
            json!({
                "supportsStreaming":true,"supportsSessionListing":true,
                "supportsSessionPersistence":true,"supportsToolInvocations":true,
                "supportsDynamicModes":false,"supportsMcpServers":false,"supportsReasoningStream":true,
                "supportsRewindConversation":true,"supportsNativeSettings":true,
            }),
            json!({"agentAttention":true,"workspaceFileEditing":true,"fsEntryOps":true,"fsEntryDuplicate":true,"nativeSessionFork":true,"providerSubagents":true,"projectedSubagentTimeline":true,"providerSubagentNesting":true}),
        );
        let (modes, controls) = settings.catalog();
        state.put_catalog_profile(profile_settings);
        state.catalog(modes, controls);
        state.put_title(custom_title);
        state.set_completed_turns(initial_completed_turns);
        let native_title = thread_info
            .as_ref()
            .and_then(|t| t["name"].as_str())
            .or_else(|| meta["nativeTitle"].as_str())
            .map(str::to_owned);
        state.put_native_title(native_title);
        if meta["persistent"].as_bool().unwrap_or(false) || history.is_some() {
            state.mark_persistent();
        }
        let mut historical_children = HashSet::new();
        if let Some(history) = history {
            state.fill_history(history.rows);
            for (child_id, patch) in history.children {
                state.remember_child(&child_id, &patch);
                historical_children.insert(child_id);
            }
        }
        let paginated = thread_info.as_ref().map_or_else(
            || meta["paginated"].as_bool().unwrap_or(true),
            |thread| thread["historyMode"] == "paginated",
        );
        let (events, receive) = mpsc::channel(2048);
        let (mail, commands) = mpsc::channel(128);
        let mut worker = Session {
            connection: Some(connection),
            launch: Some(launch),
            idle: IdleClock::default(),
            state,
            settings,
            events,
            projection: codex_events::CodexEvents::default(),
            pending_prompt: None,
            replacement: None,
            steering: false,
            copying: false,
            revert_notice: RevertNotice::Foreign,
            paginated,
            skills: None,
            permissions: HashMap::new(),
            questions: HashMap::new(),
            historical_children,
            child_reads: HashMap::new(),
            foreground: Foreground::default(),
            background_due: None,
            background_rev: 0,
            background_pending: false,
            warnings: Warnings::default(),
            completed: JoinSet::new(),
            server_identity,
            replaying: true,
            answered_rpc_ids,
        };

        let mut steers: HashMap<u64, (String, Prompt)> = HashMap::new();
        for record in catch_up {
            worker.state.set_replay_time(record.timestamp);
            match record.event {
                RawEvent::Out { frame } => match frame["method"].as_str() {
                    Some("turn/start") => {
                        let id = frame["params"]["clientUserMessageId"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                        let input = frame["params"]["input"]
                            .as_array()
                            .map(Vec::as_slice)
                            .unwrap_or_default();
                        worker.pending_prompt =
                            Some(Prompt::from_wire_input(id, input, Format::Codex));
                    }
                    Some("turn/steer") => {
                        if let Some(rpc_id) = frame["id"].as_u64()
                            && let Some(turn) = frame["params"]["expectedTurnId"].as_str()
                        {
                            let id = frame["params"]["clientUserMessageId"]
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                            let input = frame["params"]["input"]
                                .as_array()
                                .map(Vec::as_slice)
                                .unwrap_or_default();
                            steers.insert(
                                rpc_id,
                                (
                                    turn.to_owned(),
                                    Prompt::from_wire_input(id, input, Format::Codex),
                                ),
                            );
                        }
                    }
                    _ => {}
                },
                RawEvent::In { frame } => {
                    if frame.get("method").is_none() {
                        if let Some(turn) = frame["result"]["turn"]["id"].as_str() {
                            let _ = worker.turn_started(turn).await;
                        } else if let Some(rpc_id) = frame["id"].as_u64()
                            && let Some((turn, prompt)) = steers.remove(&rpc_id)
                            && frame.get("error").is_none_or(Value::is_null)
                        {
                            let _ = worker.record_steer(&turn, prompt).await;
                        }
                    } else {
                        let _ = worker.receive(frame).await;
                    }
                }
                RawEvent::Exit(exit) => {
                    worker.connection = None;
                    if let Some(turn) = worker.state.turn_id().map(str::to_owned) {
                        worker.expire_questions(&turn).await?;
                        let reason = super::exit_reason(exit, not_connected);
                        let _ = worker.state.observe(super::turn_failed(&turn, &reason));
                    }
                }
                RawEvent::Oversized { .. }
                | RawEvent::Malformed { .. }
                | RawEvent::TerminalsChanged => {}
            }
        }
        worker.state.end_replay();
        worker.replaying = false;
        worker.answered_rpc_ids.clear();
        let replayed_completions = worker
            .state
            .completed_turns()
            .saturating_sub(initial_completed_turns);
        if replayed_completions > 0 {
            worker
                .sync_thin_meta(false, worker.state.turn_id().is_none())
                .await;
        }
        if worker.connection.is_some() {
            worker.scan_background();
        }
        let mut snapshot = worker.state.snapshot();
        if replayed_completions > 0 {
            snapshot["replayedCompletedTurns"] = json!(replayed_completions);
        }
        tokio::spawn(worker.run(commands));
        Ok((Self { mail }, snapshot, receive))
    }

    async fn open_with(
        mut connection: Connection,
        pane: PaneId,
        cwd: &str,
        settings: Value,
        resume: Option<&str>,
        launch: Option<Launch>,
        released: bool,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        let profile_settings = super::catalog::ModelProfile::read(&settings);
        let mut settings = Options::new(settings)?;
        let reply = if released {
            let id = resume.ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!("daemonAgents.codex.noResumeId"))
            })?;
            initial_request(
                &mut connection,
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
            )
            .await?
        } else {
            open_thread(&mut connection, &settings, cwd, resume).await?
        };
        if released {
            settings.observe_native(&reply["thread"]);
            let reported = settings.reported();
            if let Ok(tier) =
                read_inherited_service_tier(&connection.caller, cwd, reported["model"].as_str())
                    .await
            {
                settings.set_inherited_service_tier(tier);
            }
        } else {
            settings.observe_native(&reply);
        }
        let thread = &reply["thread"];
        let id = thread["id"].as_str().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.codex.noSessionId"))
        })?;
        let mut state = LiveState::new(
            pane,
            launch
                .as_ref()
                .map_or("codex", |launch| launch.provider.as_str()),
            id.into(),
            cwd.into(),
            &settings.reported(),
            json!({
                "supportsStreaming":true,"supportsSessionListing":true,
                "supportsSessionPersistence":true,"supportsToolInvocations":true,
                "supportsDynamicModes":false,"supportsMcpServers":false,"supportsReasoningStream":true,
                "supportsRewindConversation":true,"supportsNativeSettings":true,
            }),
            json!({"agentAttention":true,"workspaceFileEditing":true,"fsEntryOps":true,"fsEntryDuplicate":true,"nativeSessionFork":true,"providerSubagents":true,"projectedSubagentTimeline":true,"providerSubagentNesting":true}),
        );
        let (modes, controls) = settings.catalog();
        state.put_catalog_profile(profile_settings);
        state.catalog(modes, controls);
        state.put_native_title(thread["name"].as_str().map(str::to_owned));
        let mut historical_children = HashSet::new();
        if resume.is_some() {
            state.mark_persistent();
            let history = codex_history::read(&connection.caller, thread).await?;
            state.fill_history(history.rows);
            for (child, patch) in history.children {
                state.remember_child(&child, &patch);
                historical_children.insert(child);
            }
        }
        let server_identity = connection
            .server_identity
            .clone()
            .or_else(|| thread["cliVersion"].as_str().map(str::to_owned));
        let paginated = thread["historyMode"] == "paginated";
        let snapshot = state.snapshot();
        let connection = if released {
            connection.close().await;
            None
        } else {
            Some(connection)
        };
        let (events, receive) = mpsc::channel(2048);
        let (mail, commands) = mpsc::channel(128);
        let worker = Session {
            connection,
            launch,
            idle: IdleClock::default(),
            state,
            settings,
            events,
            projection: codex_events::CodexEvents::default(),
            pending_prompt: None,
            replacement: None,
            steering: false,
            copying: false,
            revert_notice: RevertNotice::Foreign,
            paginated,
            skills: None,
            permissions: HashMap::new(),
            questions: HashMap::new(),
            historical_children,
            child_reads: HashMap::new(),
            foreground: Foreground::default(),
            background_due: None,
            background_rev: 0,
            background_pending: false,
            warnings: Warnings::default(),
            completed: JoinSet::new(),
            server_identity,
            replaying: false,
            answered_rpc_ids: HashSet::new(),
        };
        worker.sync_thin_meta(!released, !released).await;
        tokio::spawn(worker.run(commands));
        Ok((Self { mail }, snapshot, receive))
    }

    #[cfg(all(test, unix))]
    pub(super) fn is_alive(&self) -> bool {
        !self.mail.is_closed()
    }

    pub(super) async fn call(&self, method: &str, args: Value) -> DaemonResult<Value> {
        let (reply, result) = oneshot::channel();
        self.mail
            .send(Command::Call {
                method: method.into(),
                args,
                reply,
            })
            .await
            .map_err(|_| DaemonError::said(not_connected()))?;
        result
            .await
            .map_err(|_| DaemonError::said(not_connected()))?
    }

    pub(super) async fn close(&self) {
        let (done, reply) = oneshot::channel();
        if self.mail.send(Command::Close(done)).await.is_ok() {
            let _ = reply.await;
        }
    }
}

impl Session {
    async fn run(mut self, mut commands: mpsc::Receiver<Command>) {
        let mut closed = None;
        let failure = loop {
            let idle_at = self
                .idle
                .deadline(self.connection.is_some() && self.launch.is_some());
            let deadline = self
                .replacement
                .as_ref()
                .map(|replacement| replacement.deadline);
            tokio::select! {
                command = commands.recv() => match command {
                    Some(Command::Call { method, args, reply }) => {
                        if let Err(error) = self.call(&method, args, reply).await { break Some(error); }
                    }
                    Some(Command::Close(done)) => {
                        closed = Some(done);
                        break None;
                    }
                    None => break None,
                },
                packet = next_packet(&mut self.connection) => match packet {
                    Ok(packet) => if let Err(error) = self.receive(packet).await { break Some(error); },
                    Err(error) => break Some(error),
                },
                done = self.completed.join_next(), if !self.completed.is_empty() => {
                    if let Some(Ok(done)) = done
                        && let Err(error) = self.complete(done).await
                    {
                        break Some(error);
                    }
                }
                () = idle::wait(idle_at) => { self.release().await; }
                () = idle::wait(self.background_due), if !self.background_pending => self.scan_background(),
                () = wait_replacement(deadline) => {
                    if let Some(replacement) = self.replacement.take() {
                        let _ = replacement.reply.send(Err(DaemonError::said(
                            stoa_protocol::agent_text!("daemonAgents.codex.interruptTimeout"),
                        )));
                    }
                }
            }
        };
        drop(commands);
        if let Some(error) = failure {
            let _ = self
                .events
                .try_send(json!({"disconnected":error.user_message()}));
        }
        self.completed.abort_all();
        let is_thin = self
            .launch
            .as_ref()
            .and_then(|launch| launch.thin_host.as_ref())
            .is_some();
        if (closed.is_some() || !is_thin)
            && let Some(connection) = self.connection.take()
        {
            connection.close().await;
        }
        if let Some(closed) = closed {
            let _ = closed.send(());
        }
    }

    async fn sync_thin_meta(&self, set_bootstrap: bool, set_checkpoint: bool) {
        let Some(host) = self
            .launch
            .as_ref()
            .and_then(|launch| launch.thin_host.as_ref())
        else {
            return;
        };
        if self.replaying {
            return;
        }
        let seq = self.connection.as_ref().map(Connection::last_seq);
        let process_id = self.connection.as_ref().and_then(Connection::process_id);
        let vendor_meta = json!({
            "serverIdentity": self.server_identity,
            "paginated": self.paginated,
            "chosen": self.settings.chosen(),
            "native": self.settings.native(),
            "title": self.state.title(),
            "nativeTitle": self.state.native_title(),
            "persistent": self.state.persistent(),
            "completedTurns": self.state.completed_turns(),
        });
        let busy = !self.state.can_restart() || self.accepting_input();
        let _ = host
            .update_meta(
                Some(self.state.native_id().to_owned()),
                Some(self.settings.chosen().clone()),
                Some(vendor_meta),
                Some(busy),
                process_id,
                set_bootstrap.then_some(seq).flatten(),
                set_checkpoint.then_some(seq).flatten(),
            )
            .await;
    }

    fn caller(&self) -> Caller {
        self.connection
            .as_ref()
            .expect("provider operation has a prepared connection")
            .caller
            .clone()
    }

    async fn prepare(&mut self) -> DaemonResult<bool> {
        self.idle.used();
        if self.connection.is_some() {
            return Ok(false);
        }
        let launch = self
            .launch
            .as_ref()
            .ok_or_else(|| DaemonError::said(not_connected()))?;
        let mut connection = launch.connect().await?;
        let id = self.state.native_id();
        let ready =
            open_thread(&mut connection, &self.settings, self.state.cwd(), Some(id)).await?;
        if ready["thread"]["id"] != id {
            connection.close().await;
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.resumeIdChanged"
            )));
        }
        self.settings.observe_native(&ready);
        self.state.update_settings(&self.settings.reported());
        let (modes, controls) = self.settings.catalog();
        self.state.catalog(modes, controls);
        self.state
            .put_native_title(ready["thread"]["name"].as_str().map(str::to_owned));
        self.server_identity = connection.server_identity.clone();
        self.paginated = ready["thread"]["historyMode"] == "paginated";
        self.connection = Some(connection);
        self.sync_thin_meta(true, true).await;
        let updated = self.state.state_event();
        self.publish(updated).await?;
        Ok(true)
    }

    async fn release(&mut self) -> bool {
        self.idle.used();
        if self.launch.is_some()
            && self.state.can_release()
            && !self.accepting_input()
            && self.completed.is_empty()
            && let Some(connection) = self.connection.as_ref()
        {
            match codex_background::inventory(
                &connection.caller,
                self.state.native_id(),
                &Foreground::default(),
            )
            .await
            {
                Ok(tasks) if tasks.is_empty() => {}
                Ok(tasks) => {
                    if let Some(event) = self.state.background_changed(tasks) {
                        let _ = self.publish(event).await;
                    }
                    self.background_due = Some(Instant::now() + codex_background::RECHECK);
                    return false;
                }
                Err(error) => {
                    tracing::debug!(%error,"Could not confirm that all Codex terminals ended");
                    return false;
                }
            }
            let connection = self.connection.take().expect("connected");
            connection.close().await;
            self.background_due = None;
            self.idle = IdleClock::default();
            self.sync_thin_meta(false, false).await;
            let mut event = self.state.state_event();
            event["processReleased"] = json!(true);
            let _ = self.publish(event).await;
            return true;
        }
        false
    }

    fn scan_background(&mut self) {
        self.background_due = None;
        let Some(connection) = self.connection.as_ref() else {
            return;
        };
        let caller = connection.caller.clone();
        let root = self.state.native_id().to_owned();
        let foreground = self.foreground.clone();
        let revision = self.background_rev;
        self.background_pending = true;
        self.completed.spawn(async move {
            let raw = codex_background::inventory(&caller, &root, &foreground).await;
            Completed::Background { revision, raw }
        });
    }

    async fn call(&mut self, method: &str, args: Value, reply: Reply) -> DaemonResult<()> {
        if let Some(child) = match method {
            "search" => args[2].as_str(),
            "subagentHistory" => args[0].as_str(),
            _ => None,
        }
        .filter(|child| self.historical_children.contains(*child))
        {
            self.begin_child_history(
                child.to_owned(),
                ChildQuery {
                    search: method == "search",
                    args,
                    reply,
                },
            );
            return Ok(());
        }
        let result = match method {
            "snapshot" => Ok(self.state.snapshot()),
            "commands" => {
                self.begin_commands(reply);
                return Ok(());
            }
            "catalog" => {
                self.begin_catalog(reply);
                return Ok(());
            }
            "search" => self.state.search(&args).await,
            "subagentHistory" => self.state.subagent_history(&args),
            "messageImage" => {
                let image = async {
                    let launch = self.launch.as_ref()?;
                    let message = self.state.provider_prompt_id(args[0].as_str()?);
                    let (mime, bytes) = crate::agent::native_codex_rollout::read_image(
                        &launch.env,
                        self.state.native_id(),
                        message,
                        args[1].as_u64()?,
                    )
                    .await?;
                    use base64::Engine as _;
                    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                    Some(json!({"mimeType":mime,"data":data}))
                }
                .await;
                image.ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.codex.imageMissing"
                    ))
                })
            }
            "history" => {
                let page = if args[0].is_null() {
                    Ok(Default::default())
                } else {
                    serde_json::from_value(args[0].clone())
                };
                page.map(|page| self.state.page(&page))
                    .map_err(DaemonError::from)
            }
            "activity" => {
                let mut activity = self.state.activity(self.connection.is_some());
                if self.accepting_input() {
                    activity["running"] = json!(true);
                }
                activity["canRelease"] = json!(
                    self.launch.is_some()
                        && self.state.can_release()
                        && !self.accepting_input()
                        && self.completed.is_empty()
                );
                activity["idleSeconds"] = json!(self.idle.idle_elapsed().as_secs());
                Ok(activity)
            }
            "setDraining" => {
                self.idle.set_draining(args[0].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "prepare" => self.prepare().await.map(|started| json!(started)),
            "releaseIdle" => Ok(json!(self.release().await)),
            "clearAttention" => {
                let event = self.state.clear_attention();
                self.publish(event).await?;
                Ok(self.state.snapshot())
            }
            "restoreAttention" => {
                if let Some(event) = self.state.restore_attention(&args[0]) {
                    self.publish(event).await?;
                }
                Ok(Value::Null)
            }
            "configure" => self.configure(&args[0]).await,
            "send" => {
                if let Err(error) = self.prepare().await {
                    let _ = reply.send(Err(error));
                    return Ok(());
                }
                return self.begin_send(&args, reply).await;
            }
            "fork" | "rewind" => {
                if let Err(error) = self.prepare().await {
                    let _ = reply.send(Err(error));
                    return Ok(());
                }
                if method == "rewind" {
                    self.begin_rewind(&args, reply);
                } else {
                    self.begin_fork(&args, reply);
                }
                return Ok(());
            }
            // The name Stoa shares, or none (`null`) when the Pane has none to show.
            "setTitle" => {
                self.state
                    .put_title(args[0].as_str().map(|title| title.trim().to_owned()));
                self.sync_thin_meta(false, false).await;
                let envelope = self.state.state_event();
                self.publish(envelope).await?;
                Ok(Value::Null)
            }
            "renameSession" => {
                if let Err(error) = self.prepare().await {
                    let _ = reply.send(Err(error));
                    return Ok(());
                }
                let Some(title) = args[0].as_str() else {
                    let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.codex.noSessionName"
                    ))));
                    return Ok(());
                };
                let title = title.to_owned();
                let caller = self.caller();
                let thread = self.state.native_id().to_owned();
                self.completed.spawn(async move {
                    let raw = caller
                        .request(
                            "thread/name/set",
                            json!({"threadId":thread,"name":title}),
                            CONTROL_TIMEOUT,
                        )
                        .await;
                    Completed::Rename { title, raw, reply }
                });
                return Ok(());
            }
            "interrupt" => {
                if let Some(turn) = self.state.turn_id().map(str::to_owned) {
                    self.interrupt(&turn, InterruptAction::Stop(reply));
                    return Ok(());
                }
                Ok(json!({"cancelled":false}))
            }
            "respond" => {
                let key = args[0].as_str().unwrap_or_default();
                if self.questions.contains_key(key) {
                    self.answer_question(key, &args[1], reply).await?;
                    return Ok(());
                }
                let response = self.respond(key, args[1].clone()).await;
                response.map(|()| Value::Null)
            }
            _ => Err(DaemonError::UnsupportedRequest {
                method: method.to_owned(),
            }),
        };
        let _ = reply.send(result);
        Ok(())
    }

    fn begin_child_history(&mut self, child: String, query: ChildQuery) {
        if let Some(waiting) = self.child_reads.get_mut(&child) {
            waiting.push(query);
            return;
        }
        self.child_reads.insert(child.clone(), vec![query]);
        let root = self.state.native_id().to_owned();
        let active = self
            .connection
            .as_ref()
            .map(|connection| connection.caller.clone());
        let launch = self.launch.clone();
        self.completed.spawn(async move {
            let raw = load_child(active, launch, &child).await;
            Completed::ChildHistory { root, child, raw }
        });
    }

    fn begin_catalog(&mut self, reply: Reply) {
        let active = self
            .connection
            .as_ref()
            .map(|connection| connection.caller.clone());
        let launch = self.launch.clone();
        self.completed.spawn(async move {
            let raw = read_only(active, launch, "model/list", json!({})).await;
            Completed::Catalog { raw, reply }
        });
    }

    fn begin_commands(&mut self, reply: Reply) {
        let need_skills = self.connection.is_some() || self.skills.is_none();
        let active = self
            .connection
            .as_ref()
            .map(|connection| connection.caller.clone());
        let launch = self.launch.clone();
        let home = self.codex_home();
        let cwd = self.state.cwd().to_owned();
        self.completed.spawn(async move {
            let prompts = codex_commands::prompts(home).await;
            let raw = if need_skills {
                Some(read_only(active, launch, "skills/list", json!({"cwds":[cwd]})).await)
            } else {
                None
            };
            Completed::Commands {
                raw,
                prompts,
                reply,
            }
        });
    }

    fn codex_home(&self) -> Option<PathBuf> {
        self.launch
            .as_ref()
            .and_then(|launch| crate::agent::native_codex_rollout::codex_home(&launch.env))
    }

    fn interrupt(&mut self, turn: &str, action: InterruptAction) {
        let caller = self.caller();
        let params = json!({"threadId":self.state.native_id(),"turnId":turn});
        self.completed.spawn(async move {
            let raw = caller
                .request("turn/interrupt", params, CONTROL_TIMEOUT)
                .await;
            Completed::Interrupt { raw, action }
        });
    }

    fn accepting_input(&self) -> bool {
        self.pending_prompt.is_some() || self.replacement.is_some() || self.steering || self.copying
    }

    async fn begin_send(&mut self, args: &Value, reply: Reply) -> DaemonResult<()> {
        let mut prompt = match Prompt::read(args, Format::Codex) {
            Ok(prompt) => prompt,
            Err(error) => {
                let _ = reply.send(Err(error));
                return Ok(());
            }
        };
        if let Some((name, arguments)) = prompt.simple_slash() {
            let refusal = codex_commands::terminal_only(name, arguments).or_else(|| {
                (name == "review" && self.state.turn_id().is_some())
                    .then(|| stoa_text::text!("daemonAgents.codex.reviewWhileRunning"))
            });
            if let Some(refusal) = refusal {
                let _ = reply.send(Err(DaemonError::remote(refusal)));
                return Ok(());
            }
        }
        let command = match prompt.simple_slash() {
            Some((name, arguments)) => SlashCommand::new(name, arguments, self.state.native_id()),
            None => prompt
                .shell_command()
                .map(|command| SlashCommand::shell(command, self.state.native_id())),
        };
        if let Some(command) = command {
            return self.begin_slash(prompt, command, reply).await;
        }
        if self.accepting_input() {
            let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.accepting"
            ))));
            return Ok(());
        }
        let mut invocation = None;
        if let Some((name, args)) = prompt.simple_slash() {
            if name.starts_with("prompts:") {
                invocation = codex_commands::prompt_input(self.codex_home(), name, args).await;
            }
            if invocation.is_none() {
                if self.skills.is_none() {
                    let cwd = self.state.cwd().to_owned();
                    let reached = self
                        .caller()
                        .request("skills/list", json!({"cwds":[cwd]}), CONTROL_TIMEOUT)
                        .await
                        .and_then(reply_result);
                    if let Ok(skills) = reached {
                        self.skills = Some(Skills::from_reply(&skills));
                    }
                }
                invocation = self
                    .skills
                    .as_ref()
                    .and_then(|skills| skills.input(name, args));
            }
        }
        let is_skill = invocation.is_some();
        if let Some(input) = invocation {
            prompt.input = input;
        }
        if let Some(turn) = self.state.turn_id().map(str::to_owned) {
            if args[2] == "steer" && !is_skill {
                self.steer(turn, prompt, reply);
            } else {
                self.replace(turn, prompt, reply);
            }
        } else {
            self.start(prompt, reply);
        }
        Ok(())
    }

    async fn begin_slash(
        &mut self,
        prompt: Prompt,
        command: SlashCommand,
        reply: Reply,
    ) -> DaemonResult<()> {
        let turn = self.state.turn_id().map(str::to_owned);
        let mut event = prompt.event(turn.as_deref().unwrap_or_default(), None);
        if turn.is_none() {
            event
                .as_object_mut()
                .expect("timeline event object")
                .remove("turnId");
        }
        let envelope = self.state.observe(event);
        self.publish(envelope).await?;
        let caller = self.caller();
        self.completed.spawn(async move {
            let notice = command.run(caller).await;
            Completed::Slash {
                notice,
                turn,
                reply,
            }
        });
        Ok(())
    }

    async fn configure(&mut self, patch: &Value) -> DaemonResult<Value> {
        let restore = if Options::clears_service_tier(patch) {
            self.prepare().await?;
            let reported = self.settings.reported();
            let model = patch["model"]
                .as_str()
                .or_else(|| reported["model"].as_str());
            Some(read_inherited_service_tier(&self.caller(), self.state.cwd(), model).await?)
        } else {
            None
        };
        self.settings.configure(patch)?;
        if let Some(tier) = restore {
            self.settings.restore_service_tier(tier);
            let (modes, controls) = self.settings.catalog();
            self.state.catalog(modes, controls);
        }
        self.state.update_settings(&self.settings.reported());
        self.sync_thin_meta(false, false).await;
        let envelope = self.state.state_event();
        self.publish(envelope).await?;
        Ok(self.state.snapshot())
    }

    fn start(&mut self, mut prompt: Prompt, reply: Reply) {
        let mut params = match self.settings.turn(self.state.cwd()) {
            Ok(params) => params,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        params["threadId"] = json!(self.state.native_id());
        params["input"] = json!(std::mem::take(&mut prompt.input));
        params["clientUserMessageId"] = json!(prompt.id);
        self.pending_prompt = Some(prompt);
        let caller = self.caller();
        self.completed.spawn(async move {
            let raw = caller.request("turn/start", params, TURN_TIMEOUT).await;
            Completed::Send { raw, reply }
        });
    }

    fn steer(&mut self, turn: String, prompt: Prompt, reply: Reply) {
        self.steering = true;
        let caller = self.caller();
        let params = json!({
            "threadId":self.state.native_id(),"expectedTurnId":turn,
            "input":prompt.input,"clientUserMessageId":prompt.id,
        });
        self.completed.spawn(async move {
            let raw = caller.request("turn/steer", params, TURN_TIMEOUT).await;
            Completed::Steer {
                raw,
                turn,
                prompt,
                reply,
            }
        });
    }

    fn replace(&mut self, turn: String, prompt: Prompt, reply: Reply) {
        self.replacement = Some(Replacement {
            turn: turn.clone(),
            prompt,
            reply,
            deadline: Instant::now() + CONTROL_TIMEOUT,
        });
        self.interrupt(&turn, InterruptAction::Replace(turn.to_owned()));
    }

    fn begin_fork(&mut self, args: &Value, reply: Reply) {
        let request = (|| {
            if self.copying {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.codex.rewindWhileRunning"
                )));
            }
            let boundary = self.state.fork_boundary(&args[0]).map_err(|()| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.codex.forkEndMissing"
                ))
            })?;
            Ok(ForkRequest {
                params: self.settings.thread(self.state.cwd())?,
                source: self.state.native_id().into(),
                boundary,
            })
        })();
        match request {
            Err(error) => {
                let _ = reply.send(Err(error));
            }
            Ok(request) => {
                let caller = self.caller();
                self.copying = true;
                self.completed.spawn(async move {
                    let raw = request.send(caller).await;
                    Completed::Fork { raw, reply }
                });
            }
        }
    }

    /// Rewinds the thread itself before the turn `args[0]` started, as the Codex TUI's
    /// backtrack does with `thread/revert`. Codex keeps the thread id and changes only the
    /// conversation; files stay as they are.
    fn begin_rewind(&mut self, args: &Value, reply: Reply) {
        let turn = (|| {
            if self.copying || self.state.turn_id().is_some() || self.accepting_input() {
                return Err(stoa_text::text!("daemonAgents.codex.rewindWhileRunning"));
            }
            if args[1] != "conversation" {
                return Err(stoa_text::text!(
                    "daemonAgents.codex.rewindConversationOnly"
                ));
            }
            if !self.paginated {
                return Err(stoa_text::text!("daemonAgents.codex.rewindLegacy"));
            }
            match self
                .state
                .message_turn(args[0].as_str().unwrap_or_default())
            {
                Some(Ok(turn)) => Ok(turn.to_owned()),
                Some(Err(())) => Err(stoa_text::text!("daemonAgents.codex.rewindSteered")),
                None => Err(stoa_text::text!("daemonAgents.codex.rewindMessageMissing")),
            }
        })();
        let turn = match turn {
            Ok(turn) => turn,
            Err(refusal) => {
                let _ = reply.send(Err(DaemonError::remote(refusal)));
                return;
            }
        };
        let caller = self.caller();
        let thread = self.state.native_id().to_owned();
        self.copying = true;
        self.revert_notice = RevertNotice::Awaited;
        self.completed.spawn(async move {
            let raw = async {
                let mut reverted = reply_result(
                    caller
                        .request(
                            "thread/revert",
                            json!({"threadId":thread,"beforeTurnId":turn}),
                            CONTROL_TIMEOUT,
                        )
                        .await?,
                )?;
                let history = codex_history::read(&caller, &reverted["thread"]).await?;
                Ok((reverted["thread"].take(), history))
            }
            .await;
            Completed::Reverted {
                raw,
                reply: Some(reply),
            }
        });
    }

    /// Reads the thread again after another client reverted it.
    fn reread_reverted(&mut self) {
        let caller = self.caller();
        let thread = self.state.native_id().to_owned();
        self.completed.spawn(async move {
            let raw = async {
                let mut read = reply_result(
                    caller
                        .request(
                            "thread/read",
                            json!({"threadId":thread,"includeTurns":false}),
                            CONTROL_TIMEOUT,
                        )
                        .await?,
                )?;
                let history = codex_history::read(&caller, &read["thread"]).await?;
                Ok((read["thread"].take(), history))
            }
            .await;
            Completed::Reverted { raw, reply: None }
        });
    }

    /// The conversation becomes the thread's history as Codex now has it.
    async fn show_reverted(
        &mut self,
        thread: &Value,
        history: codex_history::History,
    ) -> DaemonResult<()> {
        self.foreground = Foreground::default();
        self.background_rev = self.background_rev.wrapping_add(1);
        if let Some(event) = self.state.background_changed(Vec::new()) {
            self.publish(event).await?;
        }
        for (_, waiting) in self.child_reads.drain() {
            for query in waiting {
                let _ = query
                    .reply
                    .send(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.codex.rewound"
                    ))));
            }
        }
        let previous = self.state.clear_children();
        self.historical_children.clear();
        for (child, patch) in history.children {
            self.state.remember_child(&child, &patch);
            self.historical_children.insert(child);
        }
        let envelope = self.state.replace_history(
            self.state.native_id().to_owned(),
            thread["name"].as_str().map(str::to_owned),
            history.rows,
            true,
        );
        self.sync_thin_meta(false, true).await;
        self.publish(envelope).await?;
        for removed in self.state.remove_obsolete_children(previous) {
            self.publish(removed).await?;
        }
        Ok(())
    }

    async fn complete(&mut self, done: Completed) -> DaemonResult<()> {
        match done {
            Completed::Commands {
                raw,
                prompts,
                reply,
            } => {
                if let Some(Ok(result)) = raw.map(|result| result.and_then(reply_result)) {
                    self.skills = Some(Skills::from_reply(&result));
                }
                let empty = Skills::default();
                let commands = self.skills.as_ref().unwrap_or(&empty).inventory(prompts);
                let _ = reply.send(Ok(json!(commands)));
            }
            Completed::Slash {
                notice,
                turn,
                reply,
            } => {
                if let Some(item) = notice {
                    let mut event = json!({"type":"timeline","item":item});
                    if let Some(turn) = &turn {
                        event["turnId"] = json!(turn);
                    }
                    let event = self.state.observe(event);
                    self.publish(event).await?;
                }
                let _ = reply.send(Ok(json!({"disposition":"out_of_band","turnId":turn})));
            }
            Completed::Catalog { raw, reply } => {
                let catalog = raw.and_then(reply_result).map(|response| {
                    self.state.catalog_payload(
                        models(&response, self.state.provider()),
                        &[
                            "image/png",
                            "image/jpeg",
                            "image/gif",
                            "image/webp",
                            "image/tiff",
                        ],
                    )
                });
                let _ = reply.send(catalog);
            }
            Completed::Fork { raw, reply } => {
                self.copying = false;
                let _ = reply.send(raw.map(|id| json!({"sessionId":id})));
            }
            Completed::Reverted { raw, reply } => {
                let read = match raw {
                    Ok((thread, history)) => {
                        self.show_reverted(&thread, history).await?;
                        Ok(())
                    }
                    Err(error) => Err(error),
                };
                if let Some(reply) = reply {
                    self.copying = false;
                    self.revert_notice = match (&self.revert_notice, &read) {
                        (RevertNotice::Awaited, Ok(())) => RevertNotice::Due,
                        _ => RevertNotice::Foreign,
                    };
                    let _ = reply.send(read.map(|()| self.state.snapshot()));
                } else if let Err(error) = read {
                    tracing::warn!(%error, "Codex could not read a thread another client reverted");
                }
            }
            Completed::ChildHistory { root, child, raw } => {
                if root != self.state.native_id() {
                    return Ok(());
                }
                let Some(waiting) = self.child_reads.remove(&child) else {
                    return Ok(());
                };
                match raw {
                    Ok((metadata, history)) => {
                        self.historical_children.remove(&child);
                        self.state.recover_child(&child, history.rows);
                        if !self.state.child_needs_history(&child)
                            || metadata.as_object().is_some_and(|value| !value.is_empty())
                        {
                            let event = self.state.upsert_child(&child, metadata);
                            self.publish(event).await?;
                        }
                        for (nested, mut patch) in history.children {
                            if nested == root || nested == child {
                                continue;
                            }
                            if !self.state.knows_child(&nested) {
                                self.historical_children.insert(nested.clone());
                            }
                            patch["parentSubagentId"] = json!(child);
                            let event = self.state.upsert_child(&nested, patch);
                            self.publish(event).await?;
                        }
                        for query in waiting {
                            let result = if query.search {
                                self.state.search(&query.args).await
                            } else {
                                self.state.subagent_history(&query.args)
                            };
                            let _ = query.reply.send(result);
                        }
                    }
                    Err(error) => {
                        let message = error.message();
                        for query in waiting {
                            let result = if self.state.child_needs_history(&child) {
                                Err(DaemonError::HistoryUnavailable(message.clone()))
                            } else if query.search {
                                self.state.search(&query.args).await
                            } else {
                                self.state.subagent_history(&query.args)
                            };
                            let _ = query.reply.send(result);
                        }
                    }
                }
            }
            Completed::Background { revision, raw } => {
                self.background_pending = false;
                if revision == self.background_rev {
                    if let Ok(tasks) = raw
                        && let Some(event) = self.state.background_changed(tasks)
                    {
                        self.publish(event).await?;
                    }
                    if self.state.has_background() {
                        self.background_due = Some(Instant::now() + codex_background::RECHECK);
                    }
                }
            }
            Completed::Interrupt { raw, action } => match action {
                InterruptAction::Stop(reply) => {
                    let result = raw.and_then(|value| {
                        let idle = value["error"]["code"] == -32600
                            && value["error"]["message"] == "no active turn to interrupt";
                        if idle {
                            Ok(json!({"cancelled":false}))
                        } else {
                            reply_result(value).map(|_| json!({"cancelled":true}))
                        }
                    });
                    let _ = reply.send(result);
                }
                InterruptAction::Replace(turn) => {
                    if self
                        .replacement
                        .as_ref()
                        .is_some_and(|waiting| waiting.turn == turn)
                        && let Err(error) = raw.and_then(reply_result)
                        && let Some(waiting) = self.replacement.take()
                    {
                        let _ = waiting.reply.send(Err(error));
                    }
                }
            },
            Completed::Steer {
                raw,
                turn,
                prompt,
                reply,
            } => {
                self.steering = false;
                let answering_question = prompt.codex_answered_question().is_some();
                if !answering_question && raw.as_ref().is_ok_and(steer_refused) {
                    if let Some(active) = self.state.turn_id().map(str::to_owned) {
                        self.replace(active, prompt, reply);
                    } else {
                        self.start(prompt, reply);
                    }
                    return Ok(());
                }
                let result = raw.and_then(reply_result).and_then(|value| {
                    if value["turnId"] == turn || value["turn"]["id"] == turn {
                        Ok(json!({"disposition":"steered","turnId":turn}))
                    } else {
                        Err(DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.codex.turnMismatch"
                        )))
                    }
                });
                if result.is_ok() {
                    self.record_steer(&turn, prompt).await?;
                    if !answering_question {
                        for key in self.permissions_for(&turn) {
                            // The steered message goes on in this turn instead of the request.
                            let _ = self
                                .respond(&key, json!({"behavior":"deny","interrupt":false}))
                                .await;
                        }
                    }
                }
                let _ = reply.send(result);
            }
            Completed::Rename { title, raw, reply } => {
                let result = raw.and_then(reply_result);
                if result.is_ok() {
                    self.state.put_native_title(Some(title.clone()));
                    self.sync_thin_meta(false, false).await;
                    let state = self.state.state_event();
                    self.publish(state).await?;
                }
                let _ = reply.send(result.map(|_| json!({"title":title})));
            }
            Completed::Send { raw, reply } => {
                let result = match raw.and_then(reply_result) {
                    Ok(value) => {
                        let turn = value["turn"]["id"].as_str();
                        if let Some(turn) = turn {
                            self.turn_started(turn).await?;
                        }
                        Ok(json!({"disposition":"turn_started","turnId":turn}))
                    }
                    Err(error) => {
                        self.pending_prompt = None;
                        Err(error)
                    }
                };
                let _ = reply.send(result);
            }
        }
        Ok(())
    }

    async fn receive(&mut self, packet: Value) -> DaemonResult<()> {
        if let Some(id) = packet.get("id") {
            self.receive_request(id.clone(), &packet).await?;
            return Ok(());
        }
        if packet["method"] == "serverRequest/resolved" {
            let request = self.permissions.iter().find_map(|(key, permission)| {
                (permission.id == packet["params"]["requestId"]).then(|| key.clone())
            });
            if let Some(request) = request {
                self.withdraw(&request).await?;
            }
            return Ok(());
        }
        if packet["method"] == "thread/reverted"
            && packet["params"]["threadId"] == self.state.native_id()
        {
            match self.revert_notice {
                RevertNotice::Awaited => self.revert_notice = RevertNotice::Arrived,
                RevertNotice::Due => self.revert_notice = RevertNotice::Foreign,
                RevertNotice::Arrived | RevertNotice::Foreign => {
                    if self.connection.is_some() {
                        self.reread_reverted();
                    }
                }
            }
            return Ok(());
        }
        if let Some(origin) = packet["params"]["threadId"]
            .as_str()
            .or_else(|| packet["params"]["thread"]["parentThreadId"].as_str())
            && (origin == self.state.native_id() || self.state.knows_child(origin))
        {
            let turn = &packet["params"]["turn"];
            if !self.replaying
                && self.launch.is_some()
                && origin == self.state.native_id()
                && packet["method"] == "turn/completed"
                && turn["status"] == "interrupted"
                && let Some(id) = turn["id"].as_str()
            {
                self.foreground
                    .stop_interrupted(&self.caller(), origin, id)
                    .await;
            }
            if !self.replaying && self.launch.is_some() && self.foreground.observe(origin, &packet)
            {
                self.background_rev = self.background_rev.wrapping_add(1);
                self.background_due = Some(Instant::now() + Duration::from_millis(100));
            }
            for (child, patch) in codex_children::updates(&packet, origin, self.state.native_id()) {
                let envelope = self.state.upsert_child(&child, patch);
                self.publish(envelope).await?;
            }
            if origin != self.state.native_id() {
                if let Some(event) = self.projection.receive(&packet, origin) {
                    let envelope = match event["type"].as_str() {
                        Some("timeline") => self.state.append_child(
                            origin,
                            event["item"].clone(),
                            event["turnId"].as_str(),
                        ),
                        Some("turn_started") => {
                            Some(self.state.upsert_child(origin, json!({"status":"running"})))
                        }
                        Some("turn_completed") => Some(
                            self.state
                                .upsert_child(origin, json!({"status":"completed"})),
                        ),
                        Some("turn_canceled") => Some(
                            self.state
                                .upsert_child(origin, json!({"status":"canceled"})),
                        ),
                        Some("turn_failed") => {
                            Some(self.state.upsert_child(origin, json!({"status":"failed"})))
                        }
                        _ => None,
                    };
                    if let Some(envelope) = envelope {
                        self.publish(envelope).await?;
                    }
                    if packet["method"] == "turn/completed" {
                        for row in codex_history::ending(turn) {
                            if let Some(envelope) = self.state.record_child(origin, row) {
                                self.publish(envelope).await?;
                            }
                        }
                    }
                }
                return Ok(());
            }
        }
        if packet["method"] == "thread/name/updated"
            && packet["params"]["threadId"] == self.state.native_id()
        {
            self.state
                .put_native_title(packet["params"]["threadName"].as_str().map(str::to_owned));
            self.sync_thin_meta(false, false).await;
            let changed = self.state.state_event();
            self.publish(changed).await?;
            return Ok(());
        }
        let root = self.state.native_id().to_owned();
        for event in self.warnings.observe(&packet, &root) {
            let envelope = self.state.observe(event);
            self.publish(envelope).await?;
        }
        if let Some(event) = codex_events::turn_status(&packet, &root, self.state.has_turn_status())
        {
            let envelope = self.state.observe(event);
            self.publish(envelope).await?;
        }
        let Some(event) = self.projection.receive(&packet, self.state.native_id()) else {
            return Ok(());
        };
        if event["type"] == "turn_started" {
            if let Some(turn) = event["turnId"].as_str() {
                self.turn_started(turn).await?;
            }
        } else if event["item"]["type"] == "user_message" {
            if let Some((turn, message)) = event["turnId"]
                .as_str()
                .zip(event["item"]["messageId"].as_str())
                && let Some(identity) = self.state.identify_prompt(turn, message)
            {
                self.publish(identity).await?;
            }
        } else {
            let ended = matches!(
                event["type"].as_str(),
                Some("turn_completed" | "turn_failed" | "turn_canceled")
            )
            .then(|| event["turnId"].as_str().map(str::to_owned))
            .flatten();
            if let Some(turn) = &ended {
                for request in self.permissions_for(turn) {
                    self.withdraw(&request).await?;
                }
                self.expire_questions(turn).await?;
            }
            let question = (packet["method"] == "item/completed")
                .then(|| event["turnId"].as_str())
                .flatten()
                .filter(|turn| self.state.turn_id() == Some(*turn))
                .and_then(|turn| QuestionSet::read(turn, &packet["params"]["item"]));
            let envelope = self.state.observe(event);
            self.publish(envelope).await?;
            if packet["method"] == "turn/completed"
                && let Some(row) = codex_history::outcome_row(&packet["params"]["turn"])
                && let Some(envelope) = self.state.observe_recorded_row(row)
            {
                self.publish(envelope).await?;
            }
            if let Some(question) = question {
                let key = question.request["id"]
                    .as_str()
                    .expect("question identifier")
                    .to_owned();
                let offer = self.state.observe(json!({
                    "type":"permission_requested","request":question.request,"turnId":question.turn,
                }));
                self.questions.insert(key, question);
                self.publish(offer).await?;
            }
            if ended.is_some() {
                let advance_checkpoint = self.state.turn_id().is_none();
                self.sync_thin_meta(false, advance_checkpoint).await;
            }
            if let Some(turn) = ended
                && self
                    .replacement
                    .as_ref()
                    .is_some_and(|waiting| waiting.turn == turn)
                && let Some(waiting) = self.replacement.take()
            {
                self.start(waiting.prompt, waiting.reply);
            }
        }
        Ok(())
    }

    async fn turn_started(&mut self, turn: &str) -> DaemonResult<()> {
        if self.state.knows_turn(turn) {
            return Ok(());
        }
        self.state.mark_persistent();
        let started = self
            .state
            .observe(json!({"type":"turn_started","turnId":turn}));
        self.publish(started).await?;
        if let Some(prompt) = self.pending_prompt.take() {
            let row = self.state.observe(prompt.event(turn, None));
            self.publish(row).await?;
        }
        self.sync_thin_meta(false, false).await;
        Ok(())
    }

    async fn receive_request(&mut self, id: Value, packet: &Value) -> DaemonResult<()> {
        if self.replaying && self.answered_rpc_ids.contains(&id) {
            return Ok(());
        }
        let method = packet["method"].as_str().unwrap_or("unknown");
        let permission = Permission::read(id, method, &packet["params"]);
        let key = permission.key().to_owned();
        if let Some(question) = permission.question_started() {
            let envelope = self.state.observe(question);
            self.publish(envelope).await?;
        }
        let mut offered = permission.offered();
        offered["request"]["provider"] = json!(self.state.provider());
        let offer = self.state.observe(offered);
        self.permissions.insert(key, permission);
        self.publish(offer).await
    }

    async fn respond(&mut self, key: &str, verdict: Value) -> DaemonResult<()> {
        let permission = self.permissions.get(key).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.approvals.alreadyHandled"
            ))
        })?;
        let (response, resolution, timeline) = permission.answer(&verdict)?;
        self.caller().send(response).await?;
        self.permissions.remove(key);
        if let Some(row) = timeline {
            let event = self.state.observe(row);
            self.publish(event).await?;
        }
        self.permission_resolved(key, resolution).await
    }

    async fn answer_question(
        &mut self,
        key: &str,
        verdict: &Value,
        reply: Reply,
    ) -> DaemonResult<()> {
        let question = &self.questions[key];
        if self.state.turn_id() != Some(&question.turn) || self.accepting_input() {
            let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.questionClosed"
            ))));
            return Ok(());
        }
        match question.reply(verdict) {
            Ok(Some((wire, text))) => {
                self.steer(
                    question.turn.clone(),
                    Prompt::codex_question_reply(wire, text),
                    reply,
                );
            }
            Ok(None) => {
                self.resolve_question(key, "deny").await?;
                let _ = reply.send(Ok(Value::Null));
            }
            Err(error) => {
                let _ = reply.send(Err(error));
            }
        }
        Ok(())
    }

    async fn record_steer(&mut self, turn: &str, prompt: Prompt) -> DaemonResult<()> {
        let question = prompt.codex_answered_question();
        let row = self.state.observe(prompt.event(turn, None));
        self.publish(row).await?;
        if let Some(key) = question {
            self.resolve_question(&key, "allow").await?;
        }
        Ok(())
    }

    async fn resolve_question(&mut self, key: &str, behavior: &str) -> DaemonResult<()> {
        if self.questions.remove(key).is_some() {
            self.permission_resolved(key, json!({"behavior":behavior}))
                .await?;
        }
        Ok(())
    }

    async fn expire_questions(&mut self, turn: &str) -> DaemonResult<()> {
        let keys: Vec<_> = self
            .questions
            .iter()
            .filter(|(_, question)| question.turn == turn)
            .map(|(key, _)| key.clone())
            .collect();
        for key in keys {
            self.resolve_question(&key, "deny").await?;
        }
        Ok(())
    }

    async fn withdraw(&mut self, key: &str) -> DaemonResult<()> {
        self.permissions.remove(key);
        self.permission_resolved(key, json!({"behavior":"deny"}))
            .await
    }

    async fn permission_resolved(&mut self, key: &str, resolution: Value) -> DaemonResult<()> {
        let envelope = self.state.observe(json!({
            "type":"permission_resolved","requestId":key,"resolution":resolution,
        }));
        self.publish(envelope).await
    }

    fn permissions_for(&self, turn: &str) -> Vec<String> {
        self.permissions
            .iter()
            .filter(|(_, permission)| permission.turn.as_deref() == Some(turn))
            .map(|(key, _)| key.clone())
            .collect()
    }

    async fn publish(&mut self, value: Value) -> DaemonResult<()> {
        if self.replaying {
            return Ok(());
        }
        self.idle.used();
        self.events
            .send(value)
            .await
            .map_err(|_| DaemonError::said(not_connected()))
    }
}

async fn load_child(
    active: Option<Caller>,
    launch: Option<Launch>,
    child: &str,
) -> DaemonResult<(Value, codex_history::History)> {
    if let Some(caller) = active {
        return codex_history::read_child(&caller, child).await;
    }
    let launch = launch.ok_or_else(|| DaemonError::said(not_connected()))?;
    let connection = launch.connect_ephemeral().await?;
    let result = codex_history::read_child(&connection.caller, child).await;
    connection.close().await;
    result
}

async fn read_only(
    active: Option<Caller>,
    launch: Option<Launch>,
    method: &str,
    params: Value,
) -> DaemonResult<Value> {
    if let Some(active) = active {
        return active.request(method, params, CONTROL_TIMEOUT).await;
    }
    let launch = launch.ok_or_else(|| DaemonError::said(not_connected()))?;
    let connection = launch.connect_ephemeral().await?;
    let response = connection
        .caller
        .request(method, params, CONTROL_TIMEOUT)
        .await;
    connection.close().await;
    response
}

pub(super) fn models(response: &Value, provider: &str) -> Vec<Value> {
    response["data"].as_array().into_iter().flatten()
        .filter(|model| model["hidden"] != true)
        .filter_map(|model| {
            let id = model["id"].as_str().or_else(|| model["model"].as_str())?;
            let label = model["displayName"].as_str().unwrap_or(id);
            let mut projected = json!({"provider":provider,"id":id,"label":label,"isDefault":model["isDefault"] == true});
            for (native,field) in [("description","description"),("defaultReasoningEffort","defaultThinkingOptionId")] {
                if let Some(value) = model.get(native).filter(|value| value.is_string()) {
                    projected[field] = value.clone();
                }
            }
            let thinking = model["supportedReasoningEfforts"].as_array().into_iter().flatten().filter_map(|row| {
                let id = row["reasoningEffort"].as_str()?;
                let mut option = json!({"id":id,"label":id});
                if let Some(description) = row["description"].as_str() { option["description"] = json!(description); }
                Some(option)
            }).collect::<Vec<_>>();
            if !thinking.is_empty() { projected["thinkingOptions"] = json!(thinking); }
            Some(projected)
        }).collect()
}

async fn open_thread(
    connection: &mut Connection,
    settings: &Options,
    cwd: &str,
    resume: Option<&str>,
) -> DaemonResult<Value> {
    let mut options = settings.thread(cwd)?;
    // Observe the native tier at attach. A Pane's own selection is sent with its next turn.
    if let Some(options) = options.as_object_mut() {
        options.remove("serviceTier");
    }
    let method = if let Some(id) = resume {
        options["threadId"] = json!(id);
        options["excludeTurns"] = json!(true);
        "thread/resume"
    } else {
        "thread/start"
    };
    initial_request(connection, method, options).await
}

async fn read_inherited_service_tier(
    caller: &Caller,
    cwd: &str,
    model: Option<&str>,
) -> DaemonResult<Option<String>> {
    let reply = reply_result(
        caller
            .request(
                "config/read",
                json!({"cwd":cwd,"includeLayers":false}),
                CONTROL_TIMEOUT,
            )
            .await?,
    )?;
    let config = &reply["config"];
    let models = if config["service_tier"].is_null() {
        reply_result(
            caller
                .request("model/list", json!({}), CONTROL_TIMEOUT)
                .await?,
        )?
    } else {
        Value::Null
    };
    Ok(codex_options::inherited_service_tier(config, model, &models).map(str::to_owned))
}

async fn next_packet(connection: &mut Option<Connection>) -> DaemonResult<Value> {
    if let Some(connection) = connection {
        connection.next().await
    } else {
        future::pending().await
    }
}

async fn wait_replacement(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => future::pending().await,
    }
}

fn steer_refused(frame: &Value) -> bool {
    let error = &frame["error"];
    if error["code"] == -32601 {
        return true;
    }
    if error["code"] != -32600 {
        return false;
    }
    if error["data"]["codexErrorInfo"]["activeTurnNotSteerable"].is_object() {
        return true;
    }
    let message = error["message"].as_str().unwrap_or_default();
    matches!(
        message,
        "no active turn to steer" | "active turn uses a different output schema"
    ) || message
        .strip_prefix("expected active turn id `")
        .and_then(|text| text.split_once("` but found `"))
        .is_some_and(|(expected, found)| {
            !expected.is_empty()
                && found
                    .strip_suffix('`')
                    .is_some_and(|found| !found.is_empty() && !found.contains('`'))
        })
}

async fn initial_request(
    connection: &mut Connection,
    method: &str,
    params: Value,
) -> DaemonResult<Value> {
    let caller = connection.caller.clone();
    let read = caller.request(method, params, CONTROL_TIMEOUT);
    tokio::pin!(read);
    loop {
        tokio::select! {
            biased;
            result = &mut read => {
                let reply = result?;
                let refused = method != "thread/start" && !reply["error"].is_null();
                return reply_result(reply).map_err(|error| match error {
                    DaemonError::Remote(reason) if refused => {
                        DaemonError::HistoryUnavailable(reason.into())
                    }
                    DaemonError::Said(said) if refused => {
                        DaemonError::HistoryUnavailable(crate::error::Message::Said(said))
                    }
                    error => error,
                });
            }
            message = connection.next() => {
                if let Some(id) = message?.get("id") {
                    caller.send(json!({"id":id,"error":{
                        "code":-32601,"message":"Agent has not attached to the thread yet.",
                    }})).await?;
                }
            }
        }
    }
}

pub(super) fn reply_result(mut raw: Value) -> DaemonResult<Value> {
    if let Some(error) = raw.get("error").filter(|error| !error.is_null()) {
        return Err(error["message"].as_str().map_or_else(
            || DaemonError::said(stoa_protocol::agent_text!("daemonAgents.codex.refused")),
            DaemonError::remote,
        ));
    }
    raw.get_mut("result")
        .map(Value::take)
        .ok_or_else(|| DaemonError::said(stoa_protocol::agent_text!("daemonAgents.codex.noResult")))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn codex_sends_the_recorded_outcome_live_and_in_history() {
        // The app-server's Turn projection of recorded turn_aborted, task_complete.error, and
        // a successful task_complete. Only the identifiers, text, and clock were replaced.
        let turns = [
            json!({"id":"a","status":"interrupted","startedAt":1_700_000_000,"completedAt":1_700_000_002}),
            json!({"id":"b","status":"failed","startedAt":1_700_000_003,"completedAt":1_700_000_005,
                "error":{"message":"Quota exhausted","codexErrorInfo":"usageLimitExceeded"}}),
            json!({"id":"c","status":"completed","startedAt":1_700_000_006,"completedAt":1_700_000_008}),
        ];
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread"}}}'
            request_id=1
            for turn do
                IFS= read -r request
                request_id=$((request_id + 1))
                printf '{"method":"turn/started","params":{"threadId":"thread","turn":%s}}\n' "$turn"
                printf '{"id":%s,"result":{"turn":%s}}\n' "$request_id" "$turn"
                printf '{"method":"turn/completed","params":{"threadId":"thread","turn":%s}}\n' "$turn"
            done
            cat >/dev/null
        "#, "recorded-turns"]);
        command.args(turns.iter().map(Value::to_string));
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (live, _, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        let mut observed = Vec::new();
        for (turn, status) in turns.iter().zip(["interrupted", "failed", "completed"]) {
            live.call("send", json!([{"text":"A prompt"}, turn["id"]]))
                .await
                .unwrap();
            let replay = codex_history::ending(turn).find(|row| row.item["type"] == "turn_outcome");
            let row = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let event = events.recv().await.unwrap();
                    assert!(event["disconnected"].is_null(), "{event}");
                    if event["row"]["item"]["type"] == "turn_outcome" {
                        break Some(event["row"].clone());
                    }
                    if status == "completed" && event["event"]["type"] == "turn_completed" {
                        break None;
                    }
                }
            })
            .await
            .unwrap();
            if let Some(record) = replay {
                let row = row.expect("live outcome row");
                assert_eq!(row["turnId"], json!(record.turn));
                assert_eq!(row["timestamp"], json!(record.time));
                assert_eq!(row["item"], json!({"type":"turn_outcome","outcome":status}));
                assert_eq!(row["item"], record.item);
                observed.push(row["item"].clone());
            } else {
                assert_eq!(status, "completed");
                assert!(row.is_none());
            }
        }
        let snapshot = live.call("snapshot", json!([])).await.unwrap();
        let retained = snapshot["timeline"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["item"]["type"] == "turn_outcome")
            .map(|row| row["item"].clone())
            .collect::<Vec<_>>();
        assert_eq!(observed, retained);
        live.close().await;
    }

    #[tokio::test]
    async fn speed_reset_restores_the_native_tier_on_the_same_thread() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            case "$request" in *'"method":"thread/start"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread"},"serviceTier":"fast"}}'
            reply_turn() {
                printf '{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"%s"}}}\n' "$2"
                printf '{"id":%s,"result":{"turn":{"id":"%s"}}}\n' "$1" "$2"
                printf '{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"%s","status":"completed"}}}\n' "$2"
            }
            IFS= read -r request
            case "$request" in *'"serviceTier"'*) exit 3;; *'"method":"turn/start"'*) ;; *) exit 4;; esac
            reply_turn 2 first
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*'"serviceTier":"default"'*'"threadId":"thread"'*) ;; *) exit 5;; esac
            reply_turn 3 second
            IFS= read -r request
            case "$request" in *'"method":"config/read"'*) ;; *) exit 6;; esac
            printf '%s\n' '{"id":4,"result":{"config":{"service_tier":"fast"}}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*'"serviceTier":"fast"'*'"threadId":"thread"'*) ;; *) exit 7;; esac
            reply_turn 5 third
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (live, snapshot, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        assert_eq!(snapshot["agent"]["controls"][0]["defaultValue"], "fast");
        for (id, selection) in [
            ("first", None),
            ("second", Some(json!("default"))),
            ("third", Some(Value::Null)),
        ] {
            tokio::time::timeout(Duration::from_secs(5), async {
                if let Some(selection) = selection {
                    let reply = live
                        .call(
                            "configure",
                            json!([{"providerOptions":{"service_tier":selection}}]),
                        )
                        .await
                        .unwrap();
                    assert_eq!(reply["agent"]["options"]["service_tier"], selection);
                    assert_eq!(reply["agent"]["controls"][0]["defaultValue"], "fast");
                }
                live.call("send", json!([{"text":id}, id])).await.unwrap();
                loop {
                    let event = events.recv().await.unwrap();
                    assert!(event["disconnected"].is_null(), "{event}");
                    if event["event"]["type"] == "turn_completed" {
                        break;
                    }
                }
            })
            .await
            .unwrap();
        }
        live.close().await;
    }

    #[tokio::test]
    async fn compact_uses_its_native_operation_without_interrupting_the_current_turn() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args([
            "-c",
            r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread","cliVersion":"0.170.0"}}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":2,"result":{"turn":{"id":"turn"}}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/compact/start"'*) ;; *) exit 3;; esac
            printf '%s\n' '{"id":3,"result":{}}'
            cat >/dev/null
        "#,
        ]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (live, _, _events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        live.call("send", json!(["ordinary request", "input"]))
            .await
            .unwrap();
        let requested = live
            .call("send", json!(["/compact", "compact-input", "interrupt"]))
            .await
            .unwrap();
        assert_eq!(
            requested,
            json!({"disposition":"out_of_band","turnId":"turn"})
        );
        let state = live.call("snapshot", json!([])).await.unwrap();
        assert_eq!(state["activeTurns"], json!(["turn"]));
        assert_eq!(state["timeline"]["rows"][1]["item"]["text"], "/compact");
        live.close().await;
    }

    #[tokio::test]
    async fn terminal_commands_are_refused_and_review_and_shell_lines_run_natively() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args([
            "-c",
            r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread","cliVersion":"0.172.0"}}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/shellCommand"'*'"command":"ls -1"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":2,"result":{}}'
            IFS= read -r request
            case "$request" in *'"method":"review/start"'*'"type":"uncommittedChanges"'*) ;; *) exit 3;; esac
            printf '%s\n' '{"id":3,"result":{"turn":{"id":"review"},"reviewThreadId":"thread"}}'
            cat >/dev/null
        "#,
        ]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (live, _, _events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        let refused = live
            .call("send", json!(["/status", "status-input"]))
            .await
            .unwrap_err();
        // The session answers outside any request, in this computer's language.
        assert_eq!(
            refused.to_string(),
            stoa_text::text_in(
                stoa_text::Language::system(),
                "daemonAgents.codex.terminalOnly",
                &[("command", &"/status")]
            )
        );
        assert_eq!(
            live.call("send", json!(["!ls -1", "shell-input"]))
                .await
                .unwrap()["disposition"],
            "out_of_band"
        );
        assert_eq!(
            live.call("send", json!(["/review", "review-input"]))
                .await
                .unwrap()["disposition"],
            "out_of_band"
        );
        live.close().await;
    }

    #[tokio::test]
    async fn child_turns_are_projected_into_their_own_paged_conversation() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"root"}}}'
            IFS= read -r request
            printf '%s\n' '{"id":2,"result":{"turn":{"id":"root-turn"}}}'
            printf '%s\n' '{"method":"item/started","params":{"threadId":"root","turnId":"root-turn","item":{"type":"collabAgentToolCall","tool":"spawnAgent","id":"spawn","receiverThreadIds":["child"],"agentsStates":{"child":{"status":"running"}}}}}'
            printf '%s\n' '{"method":"thread/started","params":{"thread":{"id":"child","parentThreadId":"root","agentNickname":"Helper"}}}'
            printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"child","turnId":"child-turn","itemId":"child-answer","delta":"child-only reply"}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"child","turn":{"id":"child-turn","status":"completed"}}}'
            printf '%s\n' '{"method":"turn/started","params":{"threadId":"child","turn":{"id":"child-stopped"}}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"child","turn":{"id":"child-stopped","status":"interrupted","completedAt":1700000001}}}'
            printf '%s\n' '{"method":"turn/started","params":{"threadId":"child","turn":{"id":"child-failed"}}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"child","turn":{"id":"child-failed","status":"failed","completedAt":1700000002,"error":{"message":"Quota exhausted"}}}}'
            printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"root","turnId":"root-turn","itemId":"root-answer","delta":"parent reply"}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"root","turn":{"id":"root-turn","status":"completed"}}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (session, _, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        session
            .call("send", json!(["use a helper", "root-input"]))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let event = events.recv().await.unwrap();
                assert!(event["disconnected"].is_null(), "{event}");
                if event["event"]["type"] == "turn_completed" {
                    assert_eq!(event["completionText"], "parent reply");
                    break;
                }
            }
        })
        .await
        .unwrap();
        let root = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(root["subagents"][0]["title"], "Helper");
        assert_eq!(root["subagents"][0]["status"], "failed");
        assert!(
            !root["timeline"]["rows"]
                .to_string()
                .contains("child-only reply")
        );
        let child = session
            .call("subagentHistory", json!(["child",{"limit":0}]))
            .await
            .unwrap();
        assert_eq!(child["rows"][0]["item"]["text"], "child-only reply");
        let rows = child["rows"].as_array().unwrap();
        let ends = rows[1..]
            .iter()
            .map(|row| {
                (
                    row["turnId"].as_str(),
                    row["item"].clone(),
                    row["timestamp"].as_str(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            ends,
            [
                (
                    Some("child-stopped"),
                    json!({"type":"turn_outcome","outcome":"interrupted"}),
                    Some("2023-11-14T22:13:21.000Z")
                ),
                (
                    Some("child-failed"),
                    json!({"type":"error","message":"Quota exhausted"}),
                    Some("2023-11-14T22:13:22.000Z")
                ),
                (
                    Some("child-failed"),
                    json!({"type":"turn_outcome","outcome":"failed"}),
                    Some("2023-11-14T22:13:22.000Z")
                ),
            ]
        );
        assert!(
            root["timeline"]["rows"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["item"]["type"] != "turn_outcome")
        );
        session.close().await;
    }

    #[tokio::test]
    async fn a_rewind_reverts_the_same_thread_as_the_codex_tui_does() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            case "$request" in *'"method":"thread/resume"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"root","historyMode":"paginated"}}}'
            IFS= read -r request
            printf '%s\n' '{"id":2,"result":{"data":[{"id":"one","status":"completed"},{"id":"two","status":"completed"}]}}'
            IFS= read -r request
            printf '%s\n' '{"id":3,"result":{"data":[{"turnId":"one","item":{"id":"m1","type":"userMessage","content":[{"type":"text","text":"first prompt"}]}},{"turnId":"one","item":{"id":"a1","type":"agentMessage","text":"first answer"}},{"turnId":"two","item":{"id":"m2","type":"userMessage","content":[{"type":"text","text":"second prompt"}]}},{"turnId":"two","item":{"id":"m3","type":"userMessage","content":[{"type":"text","text":"steered words"}]}},{"turnId":"two","item":{"id":"a2","type":"agentMessage","text":"second answer"}}]}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/revert"'*) ;; *) exit 3;; esac
            case "$request" in *'"threadId":"root"'*) ;; *) exit 4;; esac
            case "$request" in *'"beforeTurnId":"two"'*) ;; *) exit 5;; esac
            printf '%s\n' '{"method":"thread/status/changed","params":{"threadId":"root","status":{"type":"notLoaded"}}}'
            printf '%s\n' '{"method":"thread/status/changed","params":{"threadId":"root","status":{"type":"idle"}}}'
            printf '%s\n' '{"id":4,"result":{"thread":{"id":"root","historyMode":"paginated","name":"Kept","turns":[]}}}'
            printf '%s\n' '{"method":"thread/reverted","params":{"threadId":"root"}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/turns/list"'*) ;; *) exit 6;; esac
            printf '%s\n' '{"id":5,"result":{"data":[{"id":"one","status":"completed"}]}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/items/list"'*) ;; *) exit 7;; esac
            printf '%s\n' '{"id":6,"result":{"data":[{"turnId":"one","item":{"id":"m1","type":"userMessage","content":[{"type":"text","text":"first prompt"}]}},{"turnId":"one","item":{"id":"a1","type":"agentMessage","text":"first answer"}}]}}'
            sleep 1
            printf '%s\n' '{"method":"thread/reverted","params":{"threadId":"root"}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/read"'*) ;; *) exit 8;; esac
            printf '%s\n' '{"id":7,"result":{"thread":{"id":"root","historyMode":"paginated","name":"Kept"}}}'
            IFS= read -r request
            printf '%s\n' '{"id":8,"result":{"data":[]}}'
            IFS= read -r request
            printf '%s\n' '{"id":9,"result":{"data":[]}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (session, _, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), Some("root"))
                .await
                .unwrap();
        let steer = session
            .call("rewind", json!(["m3", "conversation"]))
            .await
            .unwrap_err();
        assert_eq!(
            steer.to_string(),
            stoa_text::text_in(
                stoa_text::Language::system(),
                "daemonAgents.codex.rewindSteered",
                &[]
            )
        );
        let rewound = session
            .call("rewind", json!(["m2", "conversation"]))
            .await
            .unwrap();
        assert_eq!(rewound["sessionId"], "root");
        let rows = rewound["timeline"]["rows"].to_string();
        assert!(rows.contains("first answer"), "{rows}");
        assert!(!rows.contains("second prompt"), "{rows}");
        assert_eq!(rewound["agent"]["nativeTitle"], "Kept");
        // Another client of the app-server reverts the thread to before its first prompt.
        let replaced = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let envelope = events.recv().await.unwrap();
                assert!(envelope["disconnected"].is_null(), "{envelope}");
                if envelope["event"]["type"] == "timeline_replacement"
                    && envelope["event"]["timeline"]["rows"] == json!([])
                {
                    break;
                }
            }
        })
        .await;
        assert!(replaced.is_ok());
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(snapshot["sessionId"], "root");
        session.close().await;
    }

    #[tokio::test]
    async fn a_thread_without_paginated_history_is_not_rewound() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"root","historyMode":"legacy"}}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/read"'*'"includeTurns":true'*|*'"includeTurns":true'*'"method":"thread/read"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":2,"result":{"thread":{"id":"root","turns":[{"id":"one","items":[{"id":"m1","type":"userMessage","content":[{"type":"text","text":"old prompt"}]}]}]}}}'
            IFS= read -r request
            exit 3
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (session, _, _events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), Some("root"))
                .await
                .unwrap();
        let refusal = session
            .call("rewind", json!(["m1", "conversation"]))
            .await
            .unwrap_err();
        assert_eq!(
            refusal.to_string(),
            stoa_text::text_in(
                stoa_text::Language::system(),
                "daemonAgents.codex.rewindLegacy",
                &[]
            )
        );
        session.close().await;
    }

    #[tokio::test]
    async fn reopened_threads_load_only_their_known_subagent_histories() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            case "$request" in *'"method":"thread/resume"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"root"}}}'
            IFS= read -r request
            case "$request" in *'"threadId":"root"'*) ;; *) exit 3;; esac
            printf '%s\n' '{"id":2,"result":{"thread":{"id":"root","turns":[{"id":"one","items":[{"id":"spawn","type":"collabAgentToolCall","tool":"spawnAgent","receiverThreadIds":["child","sibling"],"agentsStates":{"child":{"status":"completed"},"sibling":{"status":"completed"}}}]}]}}}'
            IFS= read -r request
            case "$request" in *'"threadId":"child"'*'"method":"thread/read"'*|*'"method":"thread/read"'*'"threadId":"child"'*) ;; *) exit 4;; esac
            printf '%s\n' '{"id":3,"result":{"thread":{"id":"child","agentNickname":"Helper"}}}'
            IFS= read -r request
            case "$request" in *'"includeTurns":true'*) ;; *) exit 5;; esac
            printf '%s\n' '{"id":4,"result":{"thread":{"id":"child","turns":[{"id":"two","items":[{"id":"two-answer","type":"agentMessage","text":"remembered reply"},{"id":"subspawn","type":"collabAgentToolCall","tool":"spawnAgent","receiverThreadIds":["grandchild"]}]}]}}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (session, state, _events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), Some("root"))
                .await
                .unwrap();
        assert_eq!(state["subagents"].as_array().unwrap().len(), 2);
        assert_eq!(state["subagents"][0]["toolCallId"], "spawn");
        assert!(
            session
                .call("subagentHistory", json!(["other"]))
                .await
                .is_err()
        );
        let (page, search) = tokio::join!(
            session.call("subagentHistory", json!(["child",{"limit":0}])),
            session.call("search", json!(["remembered reply", 0, "child"])),
        );
        let page = page.unwrap();
        assert_eq!(page["rows"][0]["item"]["text"], "remembered reply");
        let search = search.unwrap();
        assert_eq!(search["locations"].as_array().unwrap().len(), 1);
        assert_eq!(search["epoch"], page["epoch"]);
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(snapshot["subagents"][0]["title"], "Helper");
        assert_eq!(snapshot["subagents"][2]["parentSubagentId"], "child");
        session.close().await;
    }

    #[tokio::test]
    async fn an_async_question_steers_the_same_turn_and_expires_unanswered_questions() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread"}}}'
            IFS= read -r request
            printf '%s\n' '{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"turn"}}}'
            printf '%s\n' '{"id":2,"result":{"turn":{"id":"turn"}}}'
            printf '%s\n' '{"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"type":"agentMessage","id":"ask","text":"Which option?\n- First\n- Second","phase":"final_answer","delivery":"async","questions":[{"title":"Which option?","options":["First","Second"]}]}}}'
            printf '%s\n' '{"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"type":"agentMessage","id":"late","text":"Any notes?","delivery":"async","questions":[{"title":"Any notes?"}]}}}'
            printf '%s\n' '{"id":90,"method":"item/commandExecution/requestApproval","params":{"itemId":"command","threadId":"thread","turnId":"turn","command":"test"}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/steer"'*'"expectedTurnId":"turn"'*'<send_user_message_question_reply>'*'Second'*) ;; *) exit 3;; esac
            printf '%s\n' '{"id":3,"result":{"turnId":"turn"}}'
            IFS= read -r response
            case "$response" in *'"id":90'*'"decision":"accept"'*) ;; *) exit 4;; esac
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (session, _, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        session
            .call("send", json!(["initial", "first"]))
            .await
            .unwrap();
        let request = tokio::time::timeout(Duration::from_secs(3), async {
            let mut question = Value::Null;
            loop {
                let envelope = events.recv().await.unwrap();
                let event = &envelope["event"];
                if event["request"]["id"] == "ask" {
                    question = event["request"].clone();
                    assert_eq!(envelope["lifecycle"], "running");
                }
                if event["request"]["id"] == "permission-command" {
                    break question;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            request["input"]["questions"][0]["options"][1]["label"],
            "Second"
        );
        assert!(session.call("respond", json!(["ask",{"behavior":"allow","updatedInput":{"answers":{"unknown":"Second"}}}])).await.is_err());

        let reply = json!(["ask",{"behavior":"allow","updatedInput":{"answers":{"1":"Second"}}}]);
        assert_eq!(
            session.call("respond", reply.clone()).await.unwrap()["turnId"],
            "turn"
        );
        assert!(session.call("respond", reply).await.is_err());
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(snapshot["pendingPermissions"].as_array().unwrap().len(), 2);
        assert!(
            snapshot["timeline"]["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["item"]["type"] == "user_message"
                    && row["item"]["text"] == "Which option?\nSecond")
        );
        session
            .call(
                "respond",
                json!(["permission-command",{"behavior":"allow"}]),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while events.recv().await.unwrap()["event"]["type"] != "turn_completed" {}
        })
        .await
        .unwrap();
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(snapshot["pendingPermissions"], json!([]));
        assert!(
            session
                .call("respond", json!(["late",{"behavior":"deny"}]))
                .await
                .is_err()
        );
        session.close().await;
    }

    #[tokio::test]
    async fn steering_keeps_the_active_turn_and_releases_its_permission() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread"}}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":2,"result":{"turn":{"id":"turn"}}}'
            printf '%s\n' '{"id":90,"method":"item/commandExecution/requestApproval","params":{"itemId":"command","threadId":"thread","turnId":"turn","command":"test"}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/steer"'*'"expectedTurnId":"turn"'*) ;; *) exit 3;; esac
            printf '%s\n' '{"id":3,"result":{"turnId":"turn"}}'
            IFS= read -r reply
            case "$reply" in *'"id":90'*'"decision":"decline"'*) ;; *) exit 4;; esac
            printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"answer","delta":"Steered"}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (session, _, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        session
            .call("send", json!(["initial", "first"]))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while events.recv().await.unwrap()["event"]["type"] != "permission_requested" {}
        })
        .await
        .unwrap();
        assert_eq!(
            session
                .call("send", json!(["change course", "second", "steer"]))
                .await
                .unwrap(),
            json!({"disposition":"steered","turnId":"turn"}),
        );
        let end = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let envelope = events.recv().await.unwrap();
                assert!(envelope["disconnected"].is_null(), "{envelope}");
                if envelope["event"]["type"] == "turn_completed" {
                    break envelope;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(end["completionText"], "Steered");
        let page = session.call("history", json!([{"limit":0}])).await.unwrap();
        assert_eq!(page["rows"][1]["item"]["clientMessageId"], "second");
        assert_eq!(page["rows"][1]["turnId"], "turn");
        session.close().await;
    }

    #[tokio::test]
    #[ignore = "requires a local Codex Responses fixture and its executable"]
    async fn actual_codex_resumes_a_session_created_by_the_native_host() {
        use std::path::PathBuf;
        let root = PathBuf::from(std::env::var_os("STOA_CODEX_PROBE_ROOT").unwrap());
        let cwd = root.join("project");
        #[cfg(feature = "test-support")]
        if crate::agent_runtime::native::selected("codex") {
            let catalog = crate::agent_runtime::native::draft_catalog_request(
                &root.join("draft-host"),
                "codex",
                cwd.to_str().unwrap(),
                &json!({"type":"get_providers_snapshot_request","requestId":"draft-catalog"}),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(
                catalog["messages"][0]["payload"]["entries"][0]["models"]
                    .as_array()
                    .is_some_and(|models| !models.is_empty()),
                "{catalog}"
            );
        }
        let pane = PaneId::new();
        let mut thread = None;
        for prompt in ["codex-probe-first", "codex-probe-second"] {
            let launch = Launch {
                executable: root.join("bin/codex"),
                cwd: cwd.clone(),
                env: std::env::vars().collect(),
                arguments: Vec::new(),
                provider: "codex".into(),
                thin_host: None,
            };
            let released = thread.is_some();
            let (live, snapshot, mut events) =
                CodexLive::open_local(launch, pane, json!({}), thread.as_deref(), released)
                    .await
                    .unwrap();
            assert_eq!(
                live.call("activity", json!([])).await.unwrap()["processRunning"],
                !released
            );
            if released {
                assert_eq!(live.call("prepare", json!([])).await.unwrap(), true);
            }
            if let Some(thread) = &thread {
                assert_eq!(snapshot["sessionId"], *thread);
                assert!(
                    snapshot["timeline"]["rows"]
                        .to_string()
                        .contains("codex-probe-first"),
                    "{snapshot}"
                );
            }
            live.call("send", json!([{"text":prompt},prompt]))
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(18), async {
                loop {
                    let event = events.recv().await.expect("connection still running");
                    assert!(event["disconnected"].is_null(), "{event}");
                    assert_ne!(event["event"]["type"], "turn_failed", "{event}");
                    if event["event"]["type"] == "turn_completed" {
                        assert_eq!(event["completionText"], "Codex answered the local probe");
                        break;
                    }
                }
            })
            .await
            .unwrap();
            let current = live.call("snapshot", json!([])).await.unwrap();
            assert_eq!(current["lifecycle"], "idle");
            if prompt == "codex-probe-second" {
                let clone = live.call("fork", json!([{}])).await.unwrap();
                assert_ne!(clone["sessionId"], current["sessionId"]);
                let rewound = live
                    .call("rewind", json!(["codex-probe-second", "conversation"]))
                    .await
                    .unwrap();
                assert_eq!(rewound["sessionId"], current["sessionId"]);
                let history = rewound["timeline"]["rows"].to_string();
                assert!(history.contains("codex-probe-first"));
                assert!(!history.contains("codex-probe-second"));
                assert_eq!(
                    live.call("snapshot", json!([])).await.unwrap()["sessionId"],
                    rewound["sessionId"]
                );
            }
            assert_eq!(live.call("releaseIdle", json!([])).await.unwrap(), true);
            assert_eq!(
                live.call("activity", json!([])).await.unwrap()["processRunning"],
                false
            );
            assert!(
                !live.call("history", json!([{"limit":0}])).await.unwrap()["rows"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
            thread = Some(current["sessionId"].as_str().unwrap().to_owned());
            live.close().await;
        }
    }

    #[tokio::test]
    async fn live_thread_starts_renders_and_resolves_a_provider_permission() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            case "$request" in *'"method":"thread/start"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":1,"result":{"thread":{"id":"thread","name":"Live"}}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*'"text":"do it"'*) ;; *) exit 3;; esac
            printf '%s\n' '{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"turn"}}}'
            printf '%s\n' '{"id":2,"result":{"turn":{"id":"turn"}}}'
            printf '%s\n' '{"id":41,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":"turn","command":"test"}}'
            IFS= read -r response
            case "$response" in *'"id":41'*'"decision":"accept"'*) ;; *) exit 4;; esac
            printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"answer","delta":"Done"}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(command, 1024 * 1024).unwrap();
        let (live, snapshot, mut events) =
            CodexLive::open(connection, PaneId::new(), "/tmp", json!({}), None)
                .await
                .unwrap();
        assert_eq!(snapshot["agent"]["nativeTitle"], "Live");
        assert!(live.is_alive());
        assert_eq!(
            live.call("send", json!([{"text":"do it"},"prompt"]))
                .await
                .unwrap()["turnId"],
            "turn"
        );
        let waiting = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["event"]["type"] == "permission_requested" {
                    break event;
                }
                assert!(event["disconnected"].is_null());
            }
        })
        .await
        .unwrap();
        assert_eq!(
            live.call("activity", json!([])).await.unwrap()["pendingPermissions"],
            1
        );
        live.call(
            "respond",
            json!([waiting["event"]["request"]["id"],{"behavior":"allow"}]),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let event = events.recv().await.unwrap();
                assert!(event["disconnected"].is_null());
                if event["event"]["type"] == "turn_completed" {
                    assert_eq!(event["completionText"], "Done");
                    break;
                }
            }
        })
        .await
        .unwrap();
        let history = live.call("history", json!([{"limit":0}])).await.unwrap();
        assert_eq!(history["rows"][0]["item"]["clientMessageId"], "prompt");
        assert_eq!(history["rows"][1]["item"]["text"], "Done");
        assert_eq!(
            live.call("snapshot", json!([])).await.unwrap()["lifecycle"],
            "idle"
        );
        live.close().await;
    }
}
