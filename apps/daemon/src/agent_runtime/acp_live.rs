//! Run ACP sessions over their native stdio JSON-RPC connection.
use super::{
    acp_copilot as copilot, acp_elicitation,
    acp_extensions::{COMMAND_WAIT, Vendor},
    acp_tools, antigravity_images, antigravity_settings, antigravity_subagents, antigravity_tools,
    antigravity_transcript,
    codex_live::reply_result,
    idle::{self, IdleClock},
    live_state::{HistoryRow, LiveState},
    prompt::{Format, Prompt},
};
use crate::agent_host::{
    acp_terminals::{self, Terminals},
    process_client::ThinSessionClient,
    wire::{RawEvent, SessionEnvironment, ThinSessionState},
};
use crate::{
    agent::ShellEnvironment,
    error::{DaemonError, DaemonResult},
    provider_rpc::{Caller, Connection, RemoteLaunchSpec},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    future,
    path::PathBuf,
    time::Duration,
};
use stoa_domain::PaneId;
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinSet,
};
use uuid::Uuid;

const OPEN_TIMEOUT: Duration = Duration::from_secs(60);
const FORK_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const ACP_IMAGE_MIME_TYPES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];
const ANTIGRAVITY_IMAGE_WAIT_ATTEMPTS: usize = 30;
const ANTIGRAVITY_IMAGE_WAIT_STEP: Duration = Duration::from_millis(100);
type Reply = oneshot::Sender<DaemonResult<Value>>;

#[derive(Clone)]
pub(crate) struct AcpLive {
    requests: mpsc::Sender<Command>,
}

enum Command {
    Request {
        method: String,
        args: Value,
        reply: Reply,
    },
    Close(oneshot::Sender<()>),
}

struct Pending {
    native_id: Value,
    kind: PendingKind,
}

enum PendingKind {
    Permission {
        options: Vec<Value>,
    },
    ElicitationForm {
        form: acp_elicitation::ElicitationForm,
    },
    Unsupported {
        method: String,
        elicitation: bool,
        tool_call_id: Option<String>,
        reason: Option<String>,
    },
}

struct Session {
    connection: Option<Connection>,
    launch: Option<Launch>,
    settings: Value,
    resumable: bool,
    fork_supported: bool,
    fork_at_turn: bool,
    close_supported: bool,
    supports_images: bool,
    idle: IdleClock,
    state: LiveState,
    events: mpsc::Sender<Value>,
    permissions: HashMap<String, Pending>,
    prompt_request: Option<u64>,
    cancel_requested: bool,
    // Only live command updates can describe work in this process. Loading history uses Projection alone.
    pending_tools: BTreeSet<String>,
    pending_ask_questions: BTreeSet<String>,
    elicited_tools: HashSet<String>,
    notified_fallbacks: HashSet<String>,
    fallback_reasons: HashMap<String, String>,
    detached_commands: BTreeMap<String, String>,
    followup_turn: Option<String>,
    followup_answered: bool,
    seen_messages: HashSet<String>,
    anonymous_response: bool,
    projection: Projection,
    terminal_env: ShellEnvironment,
    terminals: AcpTerminals,
    io: JoinSet<(Value, DaemonResult<Value>)>,
    last_antigravity_step: Option<u64>,
    bootstrap_antigravity_step: Option<u64>,
    antigravity_prompts: VecDeque<antigravity_images::PendingPrompt>,
    /// Antigravity's subagents, which only agy's records show.
    subagents: Option<antigravity_subagents::Subagents>,
    image_reads: JoinSet<()>,
    forks: JoinSet<()>,
    opened_ready: Value,
    initial_replay: Vec<Value>,
    bootstrap_completed_turns: u64,
    replaying: bool,
}

enum AcpTerminals {
    Local(Terminals),
    Remote {
        host: ThinSessionClient,
        changed: Option<mpsc::UnboundedReceiver<()>>,
        cached: Vec<stoa_protocol::AgentBackgroundTask>,
    },
}

impl AcpTerminals {
    fn local() -> Self {
        Self::Local(Terminals::new())
    }

    fn remote(
        host: ThinSessionClient,
        changed: Option<mpsc::UnboundedReceiver<()>>,
        cached: Vec<stoa_protocol::AgentBackgroundTask>,
    ) -> Self {
        Self::Remote {
            host,
            changed,
            cached,
        }
    }

    fn set_changed(&mut self, rx: Option<mpsc::UnboundedReceiver<()>>) {
        if let Self::Remote { changed, .. } = self {
            *changed = rx;
        }
    }

    async fn changed(&mut self) {
        match self {
            Self::Local(terminals) => terminals.changed().await,
            Self::Remote {
                host,
                changed,
                cached,
            } => {
                if let Some(rx) = changed.as_mut() {
                    if rx.recv().await.is_some() {
                        if let Ok(list) = host.terminal_list().await {
                            *cached = list;
                        }
                    } else {
                        *changed = None;
                        future::pending::<()>().await;
                    }
                } else {
                    future::pending::<()>().await;
                }
            }
        }
    }

    async fn refresh(&mut self) {
        if let Self::Remote { host, cached, .. } = self
            && let Ok(list) = host.terminal_list().await
        {
            *cached = list;
        }
    }

    async fn create(
        &mut self,
        request: &Value,
        cwd: &str,
        env: &ShellEnvironment,
    ) -> DaemonResult<Value> {
        match self {
            Self::Local(terminals) => terminals.create(request, cwd, env),
            Self::Remote { host, cached, .. } => {
                let result = host
                    .terminal_create(request.clone(), cwd.into(), SessionEnvironment(env.clone()))
                    .await?;
                if let Ok(list) = host.terminal_list().await {
                    *cached = list;
                }
                Ok(result)
            }
        }
    }

    async fn output(&self, id: &str) -> DaemonResult<Value> {
        match self {
            Self::Local(terminals) => terminals.get(id).map(|terminal| terminal.output()),
            Self::Remote { host, .. } => host.terminal_output(id.into()).await,
        }
    }

    fn spawn_wait_or_kill(
        &self,
        io: &mut JoinSet<(Value, DaemonResult<Value>)>,
        rpc_id: Value,
        term_id: &str,
        wait: bool,
    ) -> DaemonResult<()> {
        match self {
            Self::Local(terminals) => {
                let terminal = terminals.get(term_id)?;
                io.spawn(async move {
                    let result = if wait {
                        terminal.wait().await
                    } else {
                        terminal.stop().await.map(|()| json!({}))
                    };
                    (rpc_id, result)
                });
                Ok(())
            }
            Self::Remote { host, .. } => {
                let host = host.clone();
                let term_id = term_id.to_owned();
                io.spawn(async move {
                    let result = if wait {
                        host.terminal_wait(term_id).await
                    } else {
                        host.terminal_kill(term_id).await.map(|()| json!({}))
                    };
                    (rpc_id, result)
                });
                Ok(())
            }
        }
    }

    async fn release(&mut self, id: &str) -> DaemonResult<()> {
        match self {
            Self::Local(terminals) => terminals.release(id).await,
            Self::Remote { host, cached, .. } => {
                let res = host.terminal_release(id.into()).await;
                if let Ok(list) = host.terminal_list().await {
                    *cached = list;
                }
                res
            }
        }
    }

    fn background(&self) -> Vec<stoa_protocol::AgentBackgroundTask> {
        match self {
            Self::Local(terminals) => terminals.background(),
            Self::Remote { cached, .. } => cached.clone(),
        }
    }

    async fn shutdown(&mut self) {
        match self {
            Self::Local(terminals) => terminals.shutdown().await,
            Self::Remote { host, cached, .. } => {
                host.terminal_shutdown().await;
                cached.clear();
            }
        }
    }
}

#[derive(Default)]
struct Projection {
    tools: HashMap<String, Value>,
    question_answers: HashMap<String, String>,
    commands: Vec<Value>,
    configs: Value,
    modes: Vec<Value>,
    models: Vec<Value>,
    title: Option<String>,
    vendor: Vendor,
    commands_announced: bool,
    /// What the Pane was last told of the context window and the last turn's tokens.
    usage: serde_json::Map<String, Value>,
}

pub(crate) struct Launch {
    pub executable: PathBuf,
    pub arguments: Vec<String>,
    pub cwd: PathBuf,
    pub env: ShellEnvironment,
    pub vendor: Vendor,
    pub thin_host: Option<ThinSessionClient>,
}

impl Launch {
    fn connect(&self, probe: bool) -> DaemonResult<Connection> {
        let executable = super::native::executable_for_launch(&self.executable, &self.env)?;
        let mut cmd = crate::process::async_command(executable.as_ref());
        cmd.args(&self.arguments)
            .env_clear()
            .envs(&self.env)
            .current_dir(&self.cwd);
        if probe {
            cmd.env("NO_BROWSER", "true");
        }
        Connection::launch_versioned(cmd, 128 * 1024 * 1024)
    }

    async fn connect_persistent(&self) -> DaemonResult<Connection> {
        if let Some(host) = self.thin_host.clone() {
            let executable = super::native::executable_for_launch(&self.executable, &self.env)?;
            Connection::launch_remote(
                RemoteLaunchSpec {
                    host,
                    executable: executable.into_owned(),
                    args: self.arguments.clone(),
                    cwd: self.cwd.clone(),
                    env: SessionEnvironment(self.env.clone()),
                    frame_limit: 128 * 1024 * 1024,
                },
                true,
            )
            .await
        } else {
            self.connect(false)
        }
    }

    pub(super) async fn catalog(&self, provider: &str, commands_only: bool) -> DaemonResult<Value> {
        let mut connection = self.connect(true)?;
        let result=async {
            let init=initialize(&mut connection,false,self.vendor).await?;
            let (ready,replay)=exchange(&mut connection,"session/new",json!({
                "cwd":self.cwd,"mcpServers":[],
            })).await?;
            let mut projection=Projection::from_ready(provider,&ready,self.vendor);
            let id=ready["sessionId"].as_str().unwrap_or_default();
            for frame in replay {
                projection.project_notification(&frame,id);
            }
            if commands_only && self.vendor.waits_for_commands() && !projection.commands_announced {
                let _ = tokio::time::timeout(COMMAND_WAIT, async {
                    while !projection.commands_announced {
                        let frame=connection.next().await?;
                        projection.project_notification(&frame,id);
                    }
                    Ok::<_,DaemonError>(())
                }).await;
            }
            let catalog_result=if commands_only {Ok(())} else {
                projection.discover_models(&mut connection,provider,id).await
            };
            if !id.is_empty() && capability(&init,"close") {
                let _=tokio::time::timeout(Duration::from_secs(2),exchange(&mut connection,"session/close",json!({"sessionId":id}))).await;
            }
            catalog_result?;
            let mut default_mode = projection
                .mode(ready["modes"]["currentModeId"].as_str())
                .map(str::to_owned);
            if self.vendor == Vendor::Antigravity && !commands_only {
                let agy = antigravity_settings::Catalog::from_ready(&ready);
                if let Some(path) = antigravity_settings::settings_path(&self.env, &self.arguments) {
                    antigravity_settings::remember_catalog(&path, agy.clone());
                }
                let saved = antigravity_settings::read_saved(&self.env, &self.arguments);
                if let Some(models) = agy.build_models(provider, &ready, Some(&saved)) {
                    projection.models = models;
                }
                if let Some(saved_mode) = saved.mode_id
                    && projection.modes.iter().any(|mode| mode["id"] == saved_mode)
                {
                    default_mode = Some(saved_mode);
                }
            }
            Ok(json!({"models":projection.models,"modes":projection.modes,"controls":projection.controls(),
                "commands":projection.commands,"options":projection.option_defaults(),
                "defaultModeId":default_mode,
                "supportsNativeSettings":self.vendor == Vendor::Antigravity,
                "imageMimeTypes":if init["agentCapabilities"]["promptCapabilities"]["image"]==true {
                    json!(ACP_IMAGE_MIME_TYPES)
                } else {json!([])},
            }))
        }.await;
        connection.close().await;
        result
    }

    pub(super) async fn antigravity_catalog(&self) -> DaemonResult<antigravity_settings::Catalog> {
        let mut connection = self.connect(true)?;
        let result = async {
            let init = initialize(&mut connection, false, self.vendor).await?;
            let (ready, _) = exchange(
                &mut connection,
                "session/new",
                json!({"cwd": self.cwd, "mcpServers": []}),
            )
            .await?;
            let id = ready["sessionId"].as_str().unwrap_or_default();
            if !id.is_empty() && capability(&init, "close") {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    exchange(&mut connection, "session/close", json!({"sessionId": id})),
                )
                .await;
            }
            let catalog = antigravity_settings::Catalog::from_ready(&ready);
            if let Some(path) = antigravity_settings::settings_path(&self.env, &self.arguments) {
                antigravity_settings::remember_catalog(&path, catalog.clone());
            }
            Ok(catalog)
        }
        .await;
        connection.close().await;
        result
    }

    pub(super) async fn list_sessions(&self, include_all: bool) -> DaemonResult<Value> {
        let mut connection = self.connect(true)?;
        let result=async {
            let init=initialize(&mut connection,false,self.vendor).await?;
            let mut sessions=Vec::new();
            let mut cursor=Value::Null;
            let mut seen=std::collections::HashSet::new();
            if !capability(&init,"list") {
                return Ok(json!([]));
            }
            loop {
                let mut params=json!({});
                if !include_all { params["cwd"]=json!(self.cwd); }
                if !cursor.is_null() {params["cursor"]=cursor;}
                let (page,_)=exchange(&mut connection,"session/list",params).await?;
                let entries=page["sessions"].as_array().ok_or_else(||DaemonError::said(stoa_protocol::agent_text!("daemonAgents.acp.sessionListInvalid")))?;
                sessions.extend(entries.iter().take(500-sessions.len()).filter_map(|session| {
                    let id=session["sessionId"].as_str().filter(|id|!id.is_empty())?;
                    let cwd=session["cwd"].as_str()?;
                    let time=session["updatedAt"].as_str().and_then(|time|time.parse::<jiff::Timestamp>().ok())
                        .map_or(0,|time|time.as_millisecond());
                    Some(json!({"threadId":id,"cwd":cwd,"updatedAt":time,
                        "title":session["title"].as_str(),"preview":session["firstPromptPreview"].as_str().unwrap_or_default(),
                    }))
                }).collect::<Vec<_>>());
                let Some(next)=page["nextCursor"].as_str().filter(|next|!next.is_empty()) else{break;};
                if sessions.len()>=500 || !seen.insert(next.to_owned()) { break; }
                cursor=json!(next);
            }
            sessions.sort_by_key(|session| std::cmp::Reverse(session["updatedAt"].as_i64().unwrap_or_default()));
            Ok(json!(sessions))
        }.await;
        connection.close().await;
        result
    }
}

impl AcpLive {
    #[cfg(all(test, unix))]
    pub(crate) async fn open(
        connection: Connection,
        pane: PaneId,
        provider: &str,
        cwd: &str,
        settings: &Value,
        resume: Option<&str>,
        terminal_env: ShellEnvironment,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        Self::open_with(
            connection,
            pane,
            provider,
            cwd,
            settings,
            resume,
            terminal_env,
            None,
            false,
        )
        .await
    }

    pub(crate) async fn open_local(
        launch: Launch,
        pane: PaneId,
        provider: &str,
        settings: &Value,
        resume: Option<&str>,
        released: bool,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        let connection = if released {
            launch.connect(false)?
        } else {
            launch.connect_persistent().await?
        };
        let cwd = launch.cwd.to_string_lossy().into_owned();
        let env = launch.env.clone();
        Self::open_with(
            connection,
            pane,
            provider,
            &cwd,
            settings,
            resume,
            env,
            Some(launch),
            released,
        )
        .await
    }

    pub(crate) async fn reattach_thin(
        mut launch: Launch,
        pane: PaneId,
        provider: &str,
        host: ThinSessionClient,
        thin: ThinSessionState,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        launch.thin_host = Some(host.clone());
        let custom_title = thin.vendor_meta["title"].as_str().map(str::to_owned);
        if thin.child.is_none() {
            return Self::open_local(
                launch,
                pane,
                provider,
                &thin.settings,
                Some(&thin.session_id),
                true,
            )
            .await;
        }
        let child = thin.child.expect("checked Some");
        let (mut connection, catch_up) = Connection::attach_remote(
            host.clone(),
            child.process_id,
            child.bootstrap_end_seq,
            true,
        )
        .await?;
        let terminals_changed = connection.take_terminals_changed();
        let meta = &thin.vendor_meta;
        let opened = meta["opened"].clone();
        let initial_replay: Vec<Value> = meta["initialReplay"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let resumable = meta["resumable"].as_bool().unwrap_or(false);
        let fork_supported = meta["forkSupported"].as_bool().unwrap_or(false);
        let fork_at_turn = meta["forkAtTurn"].as_bool().unwrap_or(false);
        let close_supported = meta["closeSupported"].as_bool().unwrap_or(false);
        let supports_images = meta["supportsImages"].as_bool().unwrap_or(false);
        let saved_last_antigravity_step = meta["lastAntigravityStep"].as_u64();
        let prev_completed_turns = meta["completedTurns"].as_u64().unwrap_or(0);
        let bootstrap_completed_turns = meta["bootstrapCompletedTurns"].as_u64().unwrap_or(0);
        let vendor = launch.vendor;
        let cwd = launch.cwd.to_string_lossy().into_owned();
        let id = thin.session_id.as_str();
        let mut settings = thin.settings.clone();
        for (key, value) in [
            ("modeId", &opened["modes"]["currentModeId"]),
            ("model", &opened["models"]["currentModelId"]),
        ] {
            if settings[key].is_null() && value.is_string() {
                settings[key] = value.clone();
            }
        }
        let mut state = LiveState::new(
            pane,
            provider,
            thin.session_id.clone(),
            cwd,
            &settings,
            json!({
                "supportsStreaming":true,"supportsSessionPersistence":resumable,"supportsToolInvocations":true,
                "supportsDynamicModes":true,"supportsMcpServers":true,"supportsReasoningStream":true,
                "supportsNativeSettings":vendor == Vendor::Antigravity,
            }),
            workspace_features(vendor, fork_supported, fork_at_turn),
        );
        let mut projection = Projection::from_ready(provider, &opened, vendor);
        let mut reported = state.settings();
        apply_opened_defaults(&mut reported, &opened, &projection);
        overlay_settings(&mut reported, &thin.settings);
        if vendor == Vendor::Antigravity {
            let agy = resolve_antigravity_catalog(&opened, &launch.env, &launch.arguments);
            let explicit_thinking = has_non_empty_str(&thin.settings, "thinkingOptionId");
            reconcile_antigravity_thinking(&mut reported, &agy, explicit_thinking);
        }
        state.update_settings(&reported);
        state.catalog(projection.modes.clone(), projection.controls());
        state.put_title(custom_title);
        state.set_completed_turns(bootstrap_completed_turns);

        let mut turn = None;
        let mut rows = Vec::new();
        for frame in &initial_replay {
            if let Some(item) = update(frame, id).and_then(|u| projection.item(u)) {
                if item["type"] == "user_message" {
                    turn = Some(Uuid::new_v4().to_string());
                }
                rows.push(HistoryRow {
                    item,
                    turn: turn.clone(),
                    message: None,
                    time: None,
                });
            }
        }
        acp_elicitation::annotate_replayed_fallbacks(&mut rows);
        let reattach_prompts = if vendor == Vendor::Antigravity {
            antigravity_images::list_prompts(&launch.env, &launch.arguments, id).await
        } else {
            Vec::new()
        };
        let matched_initial_step = if vendor == Vendor::Antigravity {
            attach_antigravity_history_images(&mut rows, &reattach_prompts)
        } else {
            None
        };
        if vendor == Vendor::Antigravity {
            let steps = antigravity_transcript::read(&launch.env, &launch.arguments, id).await;
            rows = antigravity_transcript::enrich(rows, &steps, &projection.tools);
        }
        let bootstrap_antigravity_step = if vendor == Vendor::Antigravity {
            meta.get("bootstrapAntigravityStep")
                .and_then(Value::as_u64)
                .max(matched_initial_step)
        } else {
            None
        };
        if meta["persistent"].as_bool().unwrap_or(false) || !rows.is_empty() {
            state.mark_persistent();
        }
        state.fill_history(rows);
        state.put_native_title(projection.title.clone());
        state.put_native_title_named(Some(false));

        let answered_ids = catch_up
            .iter()
            .filter_map(|record| match &record.event {
                RawEvent::Out { frame }
                    if frame.get("method").is_none() && frame.get("id").is_some() =>
                {
                    Some(frame["id"].clone())
                }
                _ => None,
            })
            .collect::<HashSet<_>>();

        let (events, receive) = mpsc::channel(1024);
        let (requests, control) = mpsc::channel(64);
        let terminal_env = launch.env.clone();
        let terminals = AcpTerminals::remote(host, terminals_changed, thin.terminals);
        let subagents = (vendor == Vendor::Antigravity)
            .then(|| antigravity_subagents::Subagents::new(&launch.env, &launch.arguments, id))
            .flatten();
        let mut worker = Session {
            connection: Some(connection),
            launch: Some(launch),
            settings: thin.settings,
            resumable,
            fork_supported,
            fork_at_turn,
            close_supported,
            supports_images,
            idle: IdleClock::default(),
            state,
            events,
            permissions: HashMap::new(),
            prompt_request: None,
            cancel_requested: false,
            pending_tools: BTreeSet::new(),
            pending_ask_questions: BTreeSet::new(),
            elicited_tools: HashSet::new(),
            notified_fallbacks: HashSet::new(),
            fallback_reasons: HashMap::new(),
            detached_commands: BTreeMap::new(),
            followup_turn: None,
            followup_answered: false,
            seen_messages: HashSet::new(),
            anonymous_response: false,
            projection,
            terminal_env,
            terminals,
            io: JoinSet::new(),
            last_antigravity_step: bootstrap_antigravity_step,
            bootstrap_antigravity_step,
            antigravity_prompts: VecDeque::new(),
            subagents,
            image_reads: JoinSet::new(),
            forks: JoinSet::new(),
            opened_ready: opened,
            initial_replay,
            bootstrap_completed_turns,
            replaying: true,
        };

        let mut deferred_client_requests = Vec::new();
        let mut pending_config: HashMap<u64, (&'static str, String)> = HashMap::new();
        let mut pending_config_options: HashSet<u64> = HashSet::new();
        for record in catch_up {
            worker.state.set_replay_time(record.timestamp);
            match record.event {
                RawEvent::Out { frame } => match frame["method"].as_str() {
                    Some("session/prompt") => {
                        if let Some(req_id) = frame["id"].as_u64() {
                            worker.prompt_request = Some(req_id);
                            let turn = if let Some(turn) = worker.state.turn_id() {
                                turn.to_owned()
                            } else {
                                let turn = prompt_turn_id(Some(child.process_id), req_id);
                                worker.cancel_requested = false;
                                worker.anonymous_response = false;
                                worker.followup_turn = None;
                                worker.followup_answered = false;
                                let _ = worker
                                    .emit(json!({"type":"turn_started","turnId":turn}))
                                    .await;
                                turn
                            };
                            let blocks = frame["params"]["prompt"]
                                .as_array()
                                .map(Vec::as_slice)
                                .unwrap_or_default();
                            let mut prompt = Prompt::from_wire_input(
                                Uuid::new_v4().to_string(),
                                blocks,
                                Format::Acp,
                            );
                            if worker.projection.vendor == Vendor::Antigravity {
                                worker.antigravity_prompts.push_back(
                                    antigravity_images::PendingPrompt {
                                        turn_id: turn.clone(),
                                        client_message_id: prompt.id.clone(),
                                        text: prompt.text().to_owned(),
                                        image_count: prompt.image_count(),
                                        has_details: prompt.has_details(),
                                    },
                                );
                            } else {
                                prompt.clear_recorded_images();
                            }
                            let _ = worker.emit(prompt.event(&turn, None)).await;
                        }
                    }
                    Some("session/cancel") => {
                        worker.cancel_requested = true;
                        let _ = worker.cancel_permissions().await;
                        for tool_id in std::mem::take(&mut worker.pending_tools) {
                            let _ = worker
                                .add_tool(&json!({"toolCallId":tool_id,"status":"cancelled"}))
                                .await;
                        }
                    }
                    Some("session/set_mode")
                        if session_matches(&frame["params"], worker.state.native_id()) =>
                    {
                        if let (Some(req_id), Some(mode)) = (
                            frame["id"].as_u64(),
                            frame["params"]["modeId"]
                                .as_str()
                                .filter(|value| !value.is_empty()),
                        ) {
                            pending_config.insert(req_id, ("modeId", mode.to_owned()));
                        }
                    }
                    Some("session/set_model")
                        if session_matches(&frame["params"], worker.state.native_id()) =>
                    {
                        if let (Some(req_id), Some(model)) = (
                            frame["id"].as_u64(),
                            frame["params"]["modelId"]
                                .as_str()
                                .filter(|value| !value.is_empty()),
                        ) {
                            pending_config.insert(req_id, ("model", model.to_owned()));
                        }
                    }
                    Some("session/set_config_option")
                        if session_matches(&frame["params"], worker.state.native_id()) =>
                    {
                        if let Some(req_id) = frame["id"].as_u64() {
                            pending_config_options.insert(req_id);
                        }
                    }
                    None => {
                        if let Some(reply_id) = frame.get("id") {
                            let matched = worker
                                .permissions
                                .iter()
                                .find(|(_, pending)| pending.native_id == *reply_id)
                                .map(|(k, _)| k.clone());
                            if let Some(key) = matched {
                                worker.permissions.remove(&key);
                                let outcome = &frame["result"]["outcome"];
                                let action = frame["result"]["action"].as_str();
                                let behavior = if outcome["outcome"] == "selected"
                                    || action == Some("accept")
                                {
                                    "allow"
                                } else {
                                    "deny"
                                };
                                let _ = worker
                                    .emit(json!({
                                        "type":"permission_resolved",
                                        "requestId":key,
                                        "resolution":{"behavior":behavior},
                                    }))
                                    .await;
                            }
                        }
                    }
                    _ => {}
                },
                RawEvent::In { frame } => {
                    if frame.get("method").is_none() {
                        if let Some(req_id) = worker.prompt_request
                            && frame["id"].as_u64() == Some(req_id)
                        {
                            if worker.projection.vendor == Vendor::Antigravity
                                && let Some(turn) = worker.state.turn_id().map(str::to_owned)
                            {
                                let _ = worker
                                    .bind_antigravity_prompts_from(&reattach_prompts)
                                    .await;
                                worker
                                    .antigravity_prompts
                                    .retain(|item| item.turn_id != turn);
                            }
                            let _ = worker.finish_prompt(reply_result(frame)).await;
                        } else if frame.get("error").is_none() {
                            let req_id = frame["id"].as_u64();
                            let is_config_option =
                                req_id.is_some_and(|id| pending_config_options.remove(&id));
                            let mut is_config_reply = is_config_option;
                            if let Some(req_id) = req_id
                                && let Some((field, value)) = pending_config.remove(&req_id)
                            {
                                is_config_reply = true;
                                let mut settings = worker.state.settings();
                                let applied = if field == "modeId"
                                    && worker.projection.vendor == Vendor::Copilot
                                {
                                    if copilot::allow_all(&worker.projection.configs) {
                                        copilot::ALLOW_ALL.to_owned()
                                    } else {
                                        copilot::normalize(&value).to_owned()
                                    }
                                } else {
                                    value
                                };
                                settings[field] = json!(applied);
                                worker.state.update_settings(&settings);
                            }
                            if is_config_reply
                                && let Some(options) = frame["result"].get("configOptions")
                            {
                                worker.apply_config_options(options.clone());
                            }
                        } else if let Some(req_id) = frame["id"].as_u64() {
                            pending_config.remove(&req_id);
                            pending_config_options.remove(&req_id);
                        }
                    } else if let Some(req_id) = frame.get("id") {
                        if frame["method"] == "session/request_permission"
                            && frame["params"]["sessionId"] == worker.state.native_id()
                        {
                            if answered_ids.contains(req_id) {
                                let _ = worker.add_tool(&frame["params"]["toolCall"]).await;
                            } else {
                                let _ = worker.permission(req_id.clone(), &frame["params"]).await;
                            }
                        } else if frame["method"] == "elicitation/create"
                            && session_matches(&frame["params"], worker.state.native_id())
                        {
                            if answered_ids.contains(req_id) {
                                if let Some(call_id) = frame["params"]["toolCallId"].as_str() {
                                    worker.elicited_tools.insert(call_id.to_owned());
                                }
                            } else {
                                let _ = worker.elicitation(req_id.clone(), &frame["params"]).await;
                            }
                        } else if !answered_ids.contains(req_id) {
                            deferred_client_requests.push((req_id.clone(), frame));
                        }
                    } else {
                        let _ = worker.receive(frame).await;
                    }
                }
                RawEvent::Exit(exit) => {
                    worker.connection = None;
                    if let Some(turn) = worker.state.turn_id().map(str::to_owned) {
                        if worker.projection.vendor == Vendor::Antigravity {
                            let _ = worker
                                .bind_antigravity_prompts_from(&reattach_prompts)
                                .await;
                            worker
                                .antigravity_prompts
                                .retain(|item| item.turn_id != turn);
                        }
                        let reason = super::exit_reason(exit, || {
                            stoa_protocol::agent_text!("daemonAgents.acp.closedBeforeAnswer")
                        });
                        let _ = worker.emit(super::turn_failed(&turn, &reason)).await;
                    }
                }
                RawEvent::Oversized { .. }
                | RawEvent::Malformed { .. }
                | RawEvent::TerminalsChanged => {}
            }
        }
        worker.state.end_replay();
        if worker.projection.vendor == Vendor::Antigravity {
            let _ = worker
                .bind_antigravity_prompts_from(&reattach_prompts)
                .await;
            if worker.antigravity_prompts.is_empty() {
                worker.last_antigravity_step = worker
                    .last_antigravity_step
                    .max(saved_last_antigravity_step);
            }
        }
        worker.replaying = false;
        // The process this Pane reattached to is the one that runs its subagents.
        let _ = worker.follow_subagents(true, false).await;
        let replayed_completions = worker
            .state
            .completed_turns()
            .saturating_sub(prev_completed_turns);
        let antigravity_meta_updated = vendor == Vendor::Antigravity
            && worker.last_antigravity_step != saved_last_antigravity_step;
        if replayed_completions > 0 || antigravity_meta_updated {
            worker.sync_thin_meta(false, false).await;
        }
        worker.terminals.refresh().await;
        let _ = worker.background_changed().await;
        for (req_id, packet) in deferred_client_requests {
            let _ = worker.client_request(&req_id, &packet).await;
        }
        let mut snapshot = worker.state.snapshot();
        if replayed_completions > 0 {
            snapshot["replayedCompletedTurns"] = json!(replayed_completions);
        }
        tokio::spawn(worker.run(control));
        Ok((Self { requests }, snapshot, receive))
    }

    #[expect(clippy::too_many_arguments)]
    async fn open_with(
        mut connection: Connection,
        pane: PaneId,
        provider: &str,
        cwd: &str,
        settings: &Value,
        resume: Option<&str>,
        terminal_env: ShellEnvironment,
        launch: Option<Launch>,
        released: bool,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        if released && resume.is_none() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.acp.noResumeId"
            )));
        }
        let vendor = launch
            .as_ref()
            .map_or_else(|| Vendor::of(provider, provider), |launch| launch.vendor);
        let OpenedSession {
            ready: opened,
            replay,
            pending_requests,
            resumable,
            fork_supported,
            fork_at_turn,
            close_supported,
            supports_images,
        } = open_session(&mut connection, cwd, settings, resume, vendor).await?;
        let (settings_env, settings_args) =
            launch.as_ref().map_or((&terminal_env, &[][..]), |launch| {
                (&launch.env, launch.arguments.as_slice())
            });
        let agy_catalog = (vendor == Vendor::Antigravity)
            .then(|| resolve_antigravity_catalog(&opened, settings_env, settings_args));
        let settings = &agy_catalog
            .as_ref()
            .map_or_else(|| settings.clone(), |agy| agy.split_cli_model(settings));
        let launch_settings = settings.clone();
        let initial_configuration = (!released
            && [
                "model",
                "modeId",
                "thinkingOptionId",
                "providerOptions",
                "featureValues",
            ]
            .into_iter()
            .any(|field| settings.get(field).is_some_and(|value| !value.is_null())))
        .then(|| launch_settings.clone());
        let id = opened["sessionId"].as_str().or(resume).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.acp.noSessionId"))
        })?;
        let mut settings = settings.clone();
        for (key, value) in [
            ("modeId", &opened["modes"]["currentModeId"]),
            ("model", &opened["models"]["currentModelId"]),
        ] {
            if value.is_string() {
                settings[key] = value.clone();
            }
        }
        let mut state = LiveState::new(
            pane,
            provider,
            id.into(),
            cwd.into(),
            &settings,
            json!({
                "supportsStreaming":true,"supportsSessionPersistence":resumable,"supportsToolInvocations":true,
                "supportsDynamicModes":true,"supportsMcpServers":true,"supportsReasoningStream":true,
                "supportsNativeSettings":vendor == Vendor::Antigravity,
            }),
            workspace_features(vendor, fork_supported, fork_at_turn),
        );
        let mut projection = Projection::from_ready(provider, &opened, vendor);
        let saved_defaults = agy_catalog.as_ref().and_then(|agy| {
            compute_antigravity_defaults(
                agy,
                &projection,
                &opened,
                settings_env,
                settings_args,
                &launch_settings,
            )
        });
        let mut reported = state.settings();
        apply_opened_defaults(&mut reported, &opened, &projection);
        if released {
            if let Some(defaults) = saved_defaults.as_ref() {
                overlay_settings(&mut reported, defaults);
            }
            overlay_settings(&mut reported, &launch_settings);
            if let Some(agy) = agy_catalog.as_ref() {
                let explicit_thinking = has_non_empty_str(&launch_settings, "thinkingOptionId")
                    || saved_defaults
                        .as_ref()
                        .is_some_and(|defaults| has_non_empty_str(defaults, "thinkingOptionId"));
                reconcile_antigravity_thinking(&mut reported, agy, explicit_thinking);
            }
        }
        state.update_settings(&reported);
        state.catalog(projection.modes.clone(), projection.controls());

        let mut turn = None;
        let mut rows = Vec::new();
        for frame in &replay {
            if let Some(item) = update(frame, id).and_then(|update| projection.item(update)) {
                if item["type"] == "user_message" {
                    turn = Some(Uuid::new_v4().to_string());
                }
                rows.push(HistoryRow {
                    item,
                    turn: turn.clone(),
                    message: None,
                    time: None,
                });
            }
        }
        acp_elicitation::annotate_replayed_fallbacks(&mut rows);
        let last_antigravity_step = if vendor == Vendor::Antigravity && resume.is_some() {
            let prompts = antigravity_images::list_prompts(settings_env, settings_args, id).await;
            attach_antigravity_history_images(&mut rows, &prompts);
            let steps = antigravity_transcript::read(settings_env, settings_args, id).await;
            rows = antigravity_transcript::enrich(rows, &steps, &projection.tools);
            prompts.last().map(|entry| entry.step_index)
        } else {
            None
        };
        if resume.is_some() {
            state.mark_persistent();
        }
        state.fill_history(rows);
        state.put_native_title(projection.title.clone());
        state.put_native_title_named(Some(false));
        let terminals_changed = if released {
            None
        } else {
            connection.take_terminals_changed()
        };
        let connection = if released {
            connection.close().await;
            None
        } else {
            Some(connection)
        };
        let terminals = match launch.as_ref().and_then(|launch| launch.thin_host.clone()) {
            Some(host) => AcpTerminals::remote(host, terminals_changed, Vec::new()),
            None => AcpTerminals::local(),
        };
        let subagents = (vendor == Vendor::Antigravity)
            .then(|| antigravity_subagents::Subagents::new(settings_env, settings_args, id))
            .flatten();
        let (events, receive) = mpsc::channel(1024);
        let (requests, control) = mpsc::channel(64);
        let mut worker = Session {
            connection,
            launch,
            settings: launch_settings,
            resumable,
            fork_supported,
            fork_at_turn,
            close_supported,
            supports_images,
            idle: IdleClock::default(),
            state,
            events,
            permissions: HashMap::new(),
            prompt_request: None,
            cancel_requested: false,
            pending_tools: BTreeSet::new(),
            pending_ask_questions: BTreeSet::new(),
            elicited_tools: HashSet::new(),
            notified_fallbacks: HashSet::new(),
            fallback_reasons: HashMap::new(),
            detached_commands: BTreeMap::new(),
            followup_turn: None,
            followup_answered: false,
            seen_messages: HashSet::new(),
            anonymous_response: false,
            projection,
            terminal_env,
            terminals,
            io: JoinSet::new(),
            last_antigravity_step,
            bootstrap_antigravity_step: last_antigravity_step,
            antigravity_prompts: VecDeque::new(),
            subagents,
            image_reads: JoinSet::new(),
            forks: JoinSet::new(),
            opened_ready: opened,
            initial_replay: replay,
            bootstrap_completed_turns: 0,
            replaying: false,
        };
        // A subagent its records leave unfinished was run by a process that is gone.
        let _ = worker.follow_subagents(false, false).await;
        if !released {
            for frame in pending_requests {
                let _ = worker.receive(frame).await;
            }
        }
        let snapshot = worker.state.snapshot();
        worker.sync_thin_meta(!released, !released).await;
        tokio::spawn(worker.run(control));
        let session = Self { requests };
        let mut snapshot = snapshot;
        if !released && let Some(defaults) = saved_defaults {
            match session.call("configureDefaults", json!([defaults])).await {
                Ok(value) => snapshot = value,
                Err(error) => {
                    tracing::warn!(%error, "Could not apply saved Antigravity defaults");
                }
            }
        }
        let snapshot = if let Some(configuration) = initial_configuration {
            match session.call("configure", json!([configuration])).await {
                Ok(value) => value,
                Err(error) => {
                    session.close().await;
                    return Err(error);
                }
            }
        } else {
            snapshot
        };
        Ok((session, snapshot, receive))
    }

    pub(super) async fn call(&self, method: &str, args: Value) -> DaemonResult<Value> {
        let (reply, wait) = oneshot::channel();
        self.requests
            .send(Command::Request {
                method: method.into(),
                args,
                reply,
            })
            .await
            .map_err(|_| closed())?;
        wait.await.map_err(|_| closed())?
    }

    pub(super) async fn close(&self) {
        let (done, wait) = oneshot::channel();
        if self.requests.send(Command::Close(done)).await.is_ok() {
            let _ = wait.await;
        }
    }
}

impl Session {
    async fn run(mut self, mut control: mpsc::Receiver<Command>) {
        let mut acknowledgement = None;
        let error = loop {
            let idle_at = self.idle.deadline(
                self.connection.is_some()
                    && self.launch.is_some()
                    && self.resumable
                    && self.forks.is_empty(),
            );
            let result = tokio::select! {
                command = control.recv() => match command {
                    Some(Command::Request { method, args, reply }) => {
                        self.handle_request(method, args, reply).await
                    }
                    Some(Command::Close(done)) => { acknowledgement = Some(done); break None; }
                    None => break None,
                },
                packet = next_packet(&mut self.connection) => match packet {
                    Ok(packet) => self.receive(packet).await,
                    Err(error) => Err(error),
                },
                () = idle::wait(idle_at) => {self.release().await;Ok(())}
                () = self.terminals.changed() => self.background_changed().await,
                () = subagents_changed(&mut self.subagents) => self.follow_subagents(true, true).await,
                done = self.io.join_next(), if !self.io.is_empty() => {
                    match done {
                        Some(Ok((id,result))) => self.client_reply(&id,result).await,
                        Some(Err(error)) => Err(DaemonError::remote(error.to_string())),
                        None => Ok(()),
                    }
                }
                _ = self.image_reads.join_next(), if !self.image_reads.is_empty() => Ok(()),
                _ = self.forks.join_next(), if !self.forks.is_empty() => Ok(()),
            };
            if let Err(error) = result {
                break Some(error);
            }
        };
        drop(control);
        if let Some(error) = error {
            let _ = self
                .events
                .try_send(json!({"disconnected":error.user_message()}));
        }
        self.io.abort_all();
        self.image_reads.abort_all();
        self.forks.abort_all();
        let is_thin = self
            .launch
            .as_ref()
            .and_then(|launch| launch.thin_host.as_ref())
            .is_some();
        if acknowledgement.is_some() || !is_thin {
            self.terminals.shutdown().await;
            if let Some(connection) = self.connection.take() {
                connection.close().await;
            }
        }
        if let Some(done) = acknowledgement {
            let _ = done.send(());
        }
    }

    async fn send_event(&self, envelope: Value) -> DaemonResult<()> {
        if self.replaying {
            return Ok(());
        }
        self.events.send(envelope).await.map_err(|_| closed())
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
            "opened": self.opened_ready,
            "initialReplay": self.initial_replay,
            "resumable": self.resumable,
            "forkSupported": self.fork_supported,
            "forkAtTurn": self.fork_at_turn,
            "closeSupported": self.close_supported,
            "supportsImages": self.supports_images,
            "lastAntigravityStep": self.last_antigravity_step,
            "bootstrapAntigravityStep": self.bootstrap_antigravity_step,
            "title": self.state.title(),
            "persistent": self.state.persistent(),
            "completedTurns": self.state.completed_turns(),
            "bootstrapCompletedTurns": self.bootstrap_completed_turns,
        });
        let busy = !self.state.can_restart() || self.prompt_request.is_some();
        let _ = host
            .update_meta(
                Some(self.state.native_id().to_owned()),
                Some(self.settings.clone()),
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
            .expect("ACP operation has a prepared connection")
            .caller
            .clone()
    }

    fn refresh_projection_from_opened(&mut self) {
        let fresh = Projection::from_ready(
            self.state.provider(),
            &self.opened_ready,
            self.projection.vendor,
        );
        if self.opened_ready["configOptions"].is_array() {
            self.projection.configs = fresh.configs;
        }
        if !fresh.modes.is_empty() {
            self.projection.modes = fresh.modes;
        }
        if !fresh.models.is_empty() {
            self.projection.models = fresh.models;
        }
    }

    fn antigravity_saved_defaults(&self, explicit: &Value) -> Option<Value> {
        if self.projection.vendor != Vendor::Antigravity {
            return None;
        }
        let (env, arguments) = self.antigravity_env_args();
        let agy = resolve_antigravity_catalog(&self.opened_ready, env, arguments);
        compute_antigravity_defaults(
            &agy,
            &self.projection,
            &self.opened_ready,
            env,
            arguments,
            explicit,
        )
    }

    async fn prepare(&mut self) -> DaemonResult<bool> {
        self.idle.used();
        if self.connection.is_some() {
            return Ok(false);
        }
        let launch = self.launch.as_ref().ok_or_else(closed)?;
        let mut connection = launch.connect_persistent().await?;
        let opened = open_session(
            &mut connection,
            self.state.cwd(),
            &self.settings,
            Some(self.state.native_id()),
            self.projection.vendor,
        )
        .await?;
        self.resumable = opened.resumable;
        self.fork_supported = opened.fork_supported;
        self.fork_at_turn = opened.fork_at_turn;
        self.close_supported = opened.close_supported;
        self.supports_images = opened.supports_images;
        let features_changed = self.state.set_workspace_features(workspace_features(
            self.projection.vendor,
            self.fork_supported,
            self.fork_at_turn,
        ));
        self.opened_ready = opened.ready;
        self.initial_replay = opened.replay;
        self.refresh_projection_from_opened();
        self.terminals
            .set_changed(connection.take_terminals_changed());
        self.connection = Some(connection);
        self.bootstrap_completed_turns = self.state.completed_turns();
        if self.projection.vendor == Vendor::Antigravity {
            let (env, arguments) = self.antigravity_env_args();
            let latest = antigravity_images::list_prompts(env, arguments, self.state.native_id())
                .await
                .last()
                .map(|entry| entry.step_index);
            self.last_antigravity_step = self.last_antigravity_step.max(latest);
            self.bootstrap_antigravity_step = self.last_antigravity_step;
        }
        self.sync_thin_meta(true, true).await;
        let prior_state = self.state.settings();
        let previous = self.settings.clone();
        let mut baseline = prior_state.clone();
        apply_opened_defaults(&mut baseline, &self.opened_ready, &self.projection);
        self.state.update_settings(&baseline);
        if let Some(defaults) = self.antigravity_saved_defaults(&previous)
            && let Err(error) = self.apply_patch(&defaults, true).await
        {
            tracing::warn!(%error, "Could not apply saved Antigravity defaults");
        }
        if let Err(error) = self.apply_patch(&previous, false).await {
            self.settings = previous;
            self.state.update_settings(&prior_state);
            if let Some(connection) = self.connection.take() {
                connection.close().await;
            }
            return Err(error);
        }
        self.state
            .catalog(self.projection.modes.clone(), self.projection.controls());
        for frame in opened.pending_requests {
            let _ = self.receive(frame).await;
        }
        self.sync_thin_meta(false, false).await;
        let mut event = self.state.state_event();
        if features_changed {
            event["workspaceFeatures"] = self.state.workspace_features().clone();
        }
        self.send_event(event).await?;
        Ok(true)
    }

    async fn release(&mut self) -> bool {
        self.idle.used();
        if self.launch.is_some()
            && self.resumable
            && self.state.can_release()
            && self.io.is_empty()
            && self.forks.is_empty()
            && self.prompt_request.is_none()
            && let Some(connection) = self.connection.take()
        {
            self.terminals.shutdown().await;
            connection.close().await;
            self.idle = IdleClock::default();
            self.sync_thin_meta(false, false).await;
            let mut event = self.state.state_event();
            event["processReleased"] = json!(true);
            let _ = self.send_event(event).await;
            return true;
        }
        false
    }

    fn antigravity_env_args(&self) -> (&ShellEnvironment, &[String]) {
        self.launch
            .as_ref()
            .map_or((&self.terminal_env, &[][..]), |launch| {
                (&launch.env, launch.arguments.as_slice())
            })
    }

    async fn handle_request(
        &mut self,
        method: String,
        args: Value,
        reply: Reply,
    ) -> DaemonResult<()> {
        if method == "messageImage" {
            return self.begin_message_image(&args, reply).await;
        }
        if method == "fork" {
            return self.begin_fork(&args, reply).await;
        }
        let result = self.call(&method, &args).await;
        let _ = reply.send(result);
        Ok(())
    }

    async fn bind_antigravity_prompts(&mut self) -> DaemonResult<()> {
        if self.projection.vendor != Vendor::Antigravity || self.antigravity_prompts.is_empty() {
            return Ok(());
        }
        let (env, arguments) = self.antigravity_env_args();
        let prompts =
            antigravity_images::list_prompts(env, arguments, self.state.native_id()).await;
        self.bind_antigravity_prompts_from(&prompts).await
    }

    async fn bind_antigravity_prompts_from(
        &mut self,
        prompts: &[antigravity_images::PromptRecord],
    ) -> DaemonResult<()> {
        if self.projection.vendor != Vendor::Antigravity || self.antigravity_prompts.is_empty() {
            return Ok(());
        }
        let resolved = antigravity_images::resolve_pending(
            prompts,
            self.last_antigravity_step,
            &self.antigravity_prompts,
        );
        for (_, step_index) in resolved {
            let Some(pending) = self.antigravity_prompts.pop_front() else {
                break;
            };
            self.last_antigravity_step = Some(step_index);
            if let Some(event) = self
                .state
                .identify_prompt(&pending.turn_id, &antigravity_images::prompt_id(step_index))
            {
                self.send_event(event).await?;
            }
        }
        Ok(())
    }

    async fn begin_message_image(&mut self, args: &Value, reply: Reply) -> DaemonResult<()> {
        if self.projection.vendor != Vendor::Antigravity {
            let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.acp.imagesUnavailable"
            ))));
            return Ok(());
        }
        let (Some(message_id), Some(index)) = (args[0].as_str(), args[1].as_u64()) else {
            let _ = reply.send(Err(antigravity_image_missing()));
            return Ok(());
        };
        let mut step =
            antigravity_images::parse_prompt_id(self.state.provider_prompt_id(message_id));
        if step.is_none() && !self.antigravity_prompts.is_empty() {
            self.bind_antigravity_prompts().await?;
            step = antigravity_images::parse_prompt_id(self.state.provider_prompt_id(message_id));
        }
        let (env, arguments) = self.antigravity_env_args();
        let env = env.clone();
        let arguments = arguments.to_vec();
        let session_id = self.state.native_id().to_owned();
        if let Some(step_index) = step {
            self.image_reads.spawn(async move {
                let result = read_encoded_antigravity_image(
                    &env,
                    &arguments,
                    &session_id,
                    step_index,
                    index,
                )
                .await;
                let _ = reply.send(result);
            });
            return Ok(());
        }
        if self.prompt_request.is_some()
            && self
                .antigravity_prompts
                .iter()
                .any(|item| item.client_message_id == message_id)
        {
            let after_step = self.last_antigravity_step;
            let pending = self.antigravity_prompts.clone();
            let target = message_id.to_owned();
            self.image_reads.spawn(async move {
                let mut found_step = None;
                for _ in 0..ANTIGRAVITY_IMAGE_WAIT_ATTEMPTS {
                    tokio::time::sleep(ANTIGRAVITY_IMAGE_WAIT_STEP).await;
                    let prompts =
                        antigravity_images::list_prompts(&env, &arguments, &session_id).await;
                    let resolved =
                        antigravity_images::resolve_pending(&prompts, after_step, &pending);
                    if let Some((_, step_index)) = resolved.into_iter().find(|(pos, _)| {
                        pending
                            .get(*pos)
                            .is_some_and(|item| item.client_message_id == target)
                    }) {
                        found_step = Some(step_index);
                        break;
                    }
                }
                let result = match found_step {
                    Some(step_index) => {
                        read_encoded_antigravity_image(
                            &env,
                            &arguments,
                            &session_id,
                            step_index,
                            index,
                        )
                        .await
                    }
                    None => Err(antigravity_image_missing()),
                };
                let _ = reply.send(result);
            });
            return Ok(());
        }
        let _ = reply.send(Err(antigravity_image_missing()));
        Ok(())
    }

    async fn begin_fork(&mut self, args: &Value, reply: Reply) -> DaemonResult<()> {
        let prepared = (async {
            if self.connection.is_some() && !self.fork_supported {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.acp.forkUnsupported"
                )));
            }
            self.prepare().await?;
            if !self.fork_supported {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.acp.forkUnsupported"
                )));
            }
            let target = self.state.fork_target(&args[0]).map_err(|()| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.acp.forkEndMissing"
                ))
            })?;
            let turn_active = self.state.turn_id().is_some() || self.prompt_request.is_some();
            let fork_meta = match target {
                None => None,
                Some(target) if self.fork_at_turn => match target.message_id {
                    Some(id) => self.projection.vendor.fork_point_meta(&id),
                    None if target.has_later_turn || turn_active => {
                        return Err(DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.acp.forkAtTurnUnsupported"
                        )));
                    }
                    None => None,
                },
                Some(target) if target.has_later_turn || turn_active => {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.acp.forkAtTurnUnsupported"
                    )));
                }
                Some(_) => None,
            };
            let source = self.state.native_id().to_owned();
            let mut params = json!({
                "sessionId": source,
                "cwd": self.state.cwd(),
                "mcpServers": super::mcp_servers::acp(&self.settings)?,
            });
            if let Some(meta) = fork_meta {
                params["_meta"] = meta;
            }
            Ok((self.caller(), source, params, self.close_supported))
        })
        .await;
        let (caller, source, params, close_supported) = match prepared {
            Ok(request) => request,
            Err(error) => {
                let _ = reply.send(Err(error));
                return Ok(());
            }
        };
        self.forks.spawn(async move {
            let result = send_fork(caller, &source, params, close_supported).await;
            let _ = reply.send(result);
        });
        Ok(())
    }

    async fn call(&mut self, method: &str, args: &Value) -> DaemonResult<Value> {
        match method {
            "snapshot" => Ok(self.state.snapshot()),
            "catalog" => Ok(self.state.catalog_payload(
                self.projection.models.clone(),
                if self.supports_images {
                    ACP_IMAGE_MIME_TYPES
                } else {
                    &[]
                },
            )),
            "search" => self.state.search(args).await,
            "configure" => {
                self.prepare().await?;
                self.configure(&args[0]).await
            }
            "configureDefaults" => {
                self.prepare().await?;
                self.configure_with(&args[0], true).await
            }
            "activity" => {
                let mut activity = self.state.activity(self.connection.is_some());
                activity["canRelease"] = json!(
                    self.launch.is_some()
                        && self.resumable
                        && self.state.can_release()
                        && self.io.is_empty()
                        && self.forks.is_empty()
                        && self.prompt_request.is_none()
                );
                activity["idleSeconds"] = json!(self.idle.idle_elapsed().as_secs());
                Ok(activity)
            }
            "setDraining" => {
                self.idle.set_draining(args[0].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "commands" => self.commands().await,
            "history" => {
                let query = if args[0].is_null() {
                    Default::default()
                } else {
                    serde_json::from_value(args[0].clone())?
                };
                Ok(self.state.page(&query))
            }
            "subagentHistory" => self.state.subagent_history(args),
            "send" => {
                self.prepare().await?;
                self.prompt(args).await
            }
            "respond" => {
                self.respond(args[0].as_str().unwrap_or_default(), &args[1])
                    .await?;
                Ok(Value::Null)
            }
            "interrupt" => {
                let running = self.state.turn_id().is_some();
                if running {
                    self.caller()
                        .send(json!({
                            "method":"session/cancel","params":{"sessionId":self.state.native_id()},
                        }))
                        .await?;
                    self.cancel_requested = true;
                    self.cancel_permissions().await?;
                    for id in std::mem::take(&mut self.pending_tools) {
                        self.add_tool(&json!({"toolCallId":id,"status":"cancelled"}))
                            .await?;
                    }
                }
                Ok(json!({"cancelled":running}))
            }
            "prepare" => self.prepare().await.map(|prepared| json!(prepared)),
            "releaseIdle" => Ok(json!(self.release().await)),
            "clearAttention" => {
                let event = self.state.clear_attention();
                self.send_event(event).await?;
                Ok(self.state.snapshot())
            }
            "restoreAttention" => {
                if let Some(event) = self.state.restore_attention(&args[0]) {
                    self.send_event(event).await?;
                }
                Ok(Value::Null)
            }
            _ => Err(DaemonError::UnsupportedRequest {
                method: method.to_owned(),
            }),
        }
    }

    async fn configure(&mut self, patch: &Value) -> DaemonResult<Value> {
        self.configure_with(patch, false).await
    }

    async fn configure_with(&mut self, patch: &Value, best_effort: bool) -> DaemonResult<Value> {
        self.apply_patch(patch, best_effort).await?;
        self.state
            .catalog(self.projection.modes.clone(), self.projection.controls());
        self.sync_thin_meta(false, false).await;
        let event = self.state.state_event();
        self.send_event(event).await?;
        Ok(self.state.snapshot())
    }

    async fn apply_patch(&mut self, patch: &Value, best_effort: bool) -> DaemonResult<()> {
        let mut effective = self.state.settings();
        for (field, category, legacy, legacy_key) in [
            ("modeId", "mode", "session/set_mode", "modeId"),
            ("model", "model", "session/set_model", "modelId"),
            ("thinkingOptionId", "thought_level", "", ""),
        ] {
            let Some(value) = patch.get(field).filter(|value| !value.is_null()) else {
                continue;
            };
            let value = value
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!("daemonAgents.acp.noOptionValue"))
                })?;
            if field == "modeId" && self.projection.vendor == Vendor::Copilot {
                if copilot::requests_allow_all(value) {
                    self.set_option("session/set_mode", json!({"modeId":copilot::AGENT}))
                        .await?;
                    self.set_copilot_permission("on").await?;
                    effective[field] = json!(copilot::ALLOW_ALL);
                    self.settings[field] = json!(copilot::ALLOW_ALL);
                    self.state.update_settings(&effective);
                    continue;
                }
                if effective[field] == copilot::ALLOW_ALL {
                    self.set_copilot_permission("off").await?;
                }
            }
            let configured = self
                .projection
                .configs
                .as_array()
                .into_iter()
                .flatten()
                .find(|option| option["category"] == category)
                .and_then(|option| option["id"].as_str());
            let (method, args) = if let Some(config) = configured {
                (
                    "session/set_config_option",
                    json!({"configId":config,"value":value}),
                )
            } else if !legacy.is_empty() {
                (legacy, json!({(legacy_key):value}))
            } else if best_effort {
                tracing::warn!(
                    field,
                    value,
                    "Skipping saved ACP default not supported by model"
                );
                continue;
            } else {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.acp.noThinking"
                )));
            };
            let updated = match self.set_option(method, args).await {
                Ok(updated) => updated,
                Err(error) if best_effort => {
                    tracing::warn!(%error, field, value, "Could not apply saved ACP default");
                    continue;
                }
                Err(error) => return Err(error),
            };
            if let Some(options) = updated.get("configOptions") {
                self.projection.configs = options.clone();
                if field == "model" {
                    let level = self.projection.choice("thought_level");
                    effective["thinkingOptionId"] = json!(level);
                    if patch.get("thinkingOptionId").is_none_or(Value::is_null)
                        && self.settings.get("thinkingOptionId").is_some()
                    {
                        match level {
                            Some(level) => self.settings["thinkingOptionId"] = json!(level),
                            None => {
                                if let Some(settings) = self.settings.as_object_mut() {
                                    settings.remove("thinkingOptionId");
                                }
                            }
                        }
                    }
                }
            }
            effective[field] = json!(value);
            self.settings[field] = json!(value);
            self.state.update_settings(&effective);
        }
        let mut options = patch["featureValues"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        if let Some(values) = patch["providerOptions"].as_object() {
            options.extend(values.clone());
        }
        for (key, value) in options {
            if key == "auto_accept" {
                if !value.is_boolean() && !value.is_null() {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.acp.approvalSettingUnreadable"
                    )));
                }
            } else {
                if !self
                    .projection
                    .configs
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| item["id"] == key)
                {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.acp.settingUnannounced",
                        key = key
                    )));
                }
                let updated = self
                    .set_option(
                        "session/set_config_option",
                        json!({"configId":key,"value":value}),
                    )
                    .await?;
                if let Some(options) = updated.get("configOptions") {
                    self.projection.configs = options.clone();
                }
            }
            self.settings["providerOptions"][&key] = value.clone();
            effective["providerOptions"][key] = value;
        }
        self.state.update_settings(&effective);
        Ok(())
    }

    fn apply_config_options(&mut self, options: Value) {
        self.projection.configs = options;
        let mut settings = self.state.settings();
        let known = settings["modeId"]
            .as_str()
            .filter(|id| *id != copilot::ALLOW_ALL);
        if let Some(mode) = self.projection.mode(known) {
            settings["modeId"] = json!(mode);
        }
        if let Some(model) = self.projection.choice("model") {
            settings["model"] = json!(model);
        }
        if self.projection.option("thought_level").is_some()
            || self.projection.vendor == Vendor::Antigravity
        {
            settings["thinkingOptionId"] = json!(self.projection.choice("thought_level"));
        }
        if let Some(provider_options) = settings["providerOptions"].as_object_mut() {
            for (key, value) in self.projection.option_defaults() {
                provider_options.insert(key, value);
            }
        }
        self.state.update_settings(&settings);
        self.state
            .catalog(self.projection.modes.clone(), self.projection.controls());
    }

    async fn commands(&mut self) -> DaemonResult<Value> {
        if self.connection.is_some()
            && self.projection.vendor.waits_for_commands()
            && !self.projection.commands_announced
        {
            let _ = tokio::time::timeout(COMMAND_WAIT, async {
                while !self.projection.commands_announced {
                    let event = next_packet(&mut self.connection).await?;
                    self.receive(event).await?;
                }
                Ok::<_, DaemonError>(())
            })
            .await;
        }
        Ok(json!(self.projection.commands))
    }

    async fn set_copilot_permission(&mut self, value: &str) -> DaemonResult<()> {
        let result = self
            .set_option(
                "session/set_config_option",
                json!({
                    "configId":copilot::CONFIG,"value":value,
                }),
            )
            .await?;
        if let Some(configs) = result.get("configOptions") {
            self.projection.configs = configs.clone();
        }
        Ok(())
    }

    async fn set_option(&mut self, method: &str, mut args: Value) -> DaemonResult<Value> {
        args["sessionId"] = json!(self.state.native_id());
        let raw = self.caller().request(method, args, OPEN_TIMEOUT).await?;
        reply_result(raw)
    }

    async fn prompt(&mut self, args: &Value) -> DaemonResult<Value> {
        // A prompt sent while one runs goes to the agent as it is; the turn then waits for the
        // newest one, as agy ends the earlier prompt when another steers its work.
        let running = self.state.turn_id().map(str::to_owned);
        if running.is_some() && args[2] != "steer" {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.acp.busy"
            )));
        }
        let mut prompt = Prompt::read(args, Format::Acp)?;
        if let Some(name) = prompt.slash_name()
            && self.projection.vendor.terminal_only(name)
            && !self.projection.commands.iter().any(|command| {
                command["name"]
                    .as_str()
                    .map(|known| known.trim_start_matches('/'))
                    == Some(name)
            })
        {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.acp.antigravityTerminalOnly",
                name = name
            )));
        }
        let params =
            json!({"sessionId":self.state.native_id(),"prompt":std::mem::take(&mut prompt.input)});
        let request = self
            .caller()
            .request_on_stream("session/prompt", params)
            .await?;
        self.prompt_request = Some(request);
        let steered = running.is_some();
        let turn = match running {
            Some(turn) => turn,
            None => {
                let turn = prompt_turn_id(
                    self.connection.as_ref().and_then(Connection::process_id),
                    request,
                );
                self.anonymous_response = false;
                self.followup_turn = None;
                self.followup_answered = false;
                self.emit(json!({"type":"turn_started","turnId":turn}))
                    .await?;
                turn
            }
        };
        if self.projection.vendor == Vendor::Antigravity {
            self.antigravity_prompts
                .push_back(antigravity_images::PendingPrompt {
                    turn_id: turn.clone(),
                    client_message_id: prompt.id.clone(),
                    text: prompt.text().to_owned(),
                    image_count: prompt.image_count(),
                    has_details: prompt.has_details(),
                });
        } else {
            prompt.clear_recorded_images();
        }
        self.emit(prompt.event(&turn, None)).await?;
        self.sync_thin_meta(false, false).await;
        Ok(json!({"disposition":if steered { "steered" } else { "turn_started" },"turnId":turn}))
    }

    async fn receive(&mut self, packet: Value) -> DaemonResult<()> {
        if packet.get("method").is_none() {
            if let Some(id) = self.prompt_request
                && packet["id"].as_u64() == Some(id)
            {
                self.finish_prompt(reply_result(packet)).await?;
            }
            return Ok(());
        }
        if let Some(id) = packet.get("id") {
            if packet["method"] == "session/request_permission"
                && packet["params"]["sessionId"] == self.state.native_id()
            {
                return self.permission(id.clone(), &packet["params"]).await;
            }
            if packet["method"] == "elicitation/create"
                && session_matches(&packet["params"], self.state.native_id())
            {
                return self.elicitation(id.clone(), &packet["params"]).await;
            }
            return self.client_request(id, &packet).await;
        }
        if let Some(commands) = self.projection.vendor.commands(&packet) {
            self.projection.commands = commands;
            self.projection.commands_announced = true;
            return Ok(());
        }
        if let Some(update) = update(&packet, self.state.native_id()) {
            match update["sessionUpdate"].as_str() {
                Some("session_info_update") => {
                    self.projection.item(update);
                    self.state.put_native_title(self.projection.title.clone());
                    let envelope = self.state.state_event();
                    self.send_event(envelope).await?;
                }
                Some("config_option_update") => {
                    self.apply_config_options(update["configOptions"].clone());
                    let envelope = self.state.state_event();
                    self.send_event(envelope).await?;
                }
                Some("current_mode_update") => {
                    let mut settings = self.state.settings();
                    let native = update["currentModeId"].as_str();
                    settings["modeId"] = json!(if self.projection.vendor == Vendor::Copilot {
                        if copilot::allow_all(&self.projection.configs) {
                            Some(copilot::ALLOW_ALL)
                        } else {
                            native.map(copilot::normalize)
                        }
                    } else {
                        native
                    });
                    self.state.update_settings(&settings);
                    let envelope = self.state.state_event();
                    self.send_event(envelope).await?;
                }
                Some("usage_update") => {
                    self.projection.item(update);
                    let usage = Value::Object(self.projection.usage.clone());
                    self.emit(json!({"type":"usage_updated","usage":usage}))
                        .await?;
                }
                Some("user_message_chunk") if self.state.turn_id().is_some() => {}
                Some("tool_call" | "tool_call_update") => self.add_tool(update).await?,
                _ => {
                    if let Some(item) = self.projection.item(update) {
                        self.add_update(item, update).await?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn client_request(&mut self, id: &Value, packet: &Value) -> DaemonResult<()> {
        let method = packet["method"].as_str().unwrap_or_default();
        let request = &packet["params"];
        if !session_matches(request, self.state.native_id()) {
            return self
                .client_reply(
                    id,
                    Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.acp.foreignRequest"
                    ))),
                )
                .await;
        }
        let terminal = || request["terminalId"].as_str().unwrap_or_default();
        let result = match method {
            "fs/read_text_file" | "fs/write_text_file" => {
                let id = id.clone();
                let request = request.clone();
                let read = method == "fs/read_text_file";
                self.io.spawn(async move {
                    let result = if read {
                        acp_terminals::read_text(&request).await
                    } else {
                        acp_terminals::write_text(&request).await
                    };
                    (id, result)
                });
                return Ok(());
            }
            "terminal/create" => {
                let result = self
                    .terminals
                    .create(request, self.state.cwd(), &self.terminal_env)
                    .await;
                if result.is_ok() {
                    self.background_changed().await?;
                }
                result
            }
            "terminal/output" => self.terminals.output(terminal()).await,
            "terminal/wait_for_exit" | "terminal/kill" => {
                match self.terminals.spawn_wait_or_kill(
                    &mut self.io,
                    id.clone(),
                    terminal(),
                    method == "terminal/wait_for_exit",
                ) {
                    Ok(()) => return Ok(()),
                    Err(error) => Err(error),
                }
            }
            "terminal/release" => {
                let result = self.terminals.release(terminal()).await;
                self.background_changed().await?;
                result.map(|()| json!({}))
            }
            _ => {
                return self
                    .unsupported_client_request(id.clone(), method, request, false, None, None)
                    .await;
            }
        };
        self.client_reply(id, result).await
    }

    async fn client_reply(&self, id: &Value, result: DaemonResult<Value>) -> DaemonResult<()> {
        let frame = match result {
            Ok(result) => json!({"id":id,"result":result}),
            Err(error) => json!({"id":id,"error":{"code":-32000,"message":error.user_message()}}),
        };
        self.caller().send(frame).await
    }

    fn followup_turn_id(&mut self) -> String {
        self.followup_turn
            .get_or_insert_with(|| Uuid::new_v4().to_string())
            .clone()
    }

    async fn add_update(&mut self, item: Value, update: &Value) -> DaemonResult<()> {
        let active_turn = self.state.turn_id().map(str::to_owned);
        let message_id = update["messageId"].as_str().filter(|id| !id.is_empty());
        let is_chunk = update["sessionUpdate"] == "agent_message_chunk";
        let has_text = is_chunk && item["text"].as_str().is_some_and(|s| !s.trim().is_empty());
        let fresh = if has_text {
            match message_id {
                Some(id) => self.seen_messages.insert(id.into()),
                None if active_turn.is_none() => {
                    !std::mem::replace(&mut self.anonymous_response, true)
                }
                None => false,
            }
        } else {
            false
        };
        let turn = match active_turn {
            Some(id) => id,
            None => {
                if item["type"] == "user_message" || (!is_chunk && self.followup_answered) {
                    self.anonymous_response = false;
                    self.followup_turn = None;
                    self.followup_answered = false;
                } else if is_chunk && self.followup_answered {
                    let starts_next = match message_id {
                        Some(id) => fresh || !self.seen_messages.contains(id),
                        None => fresh || !self.anonymous_response,
                    };
                    if starts_next {
                        if message_id.is_some() {
                            self.anonymous_response = false;
                        }
                        self.followup_turn = None;
                        self.followup_answered = false;
                    }
                }
                if has_text {
                    self.followup_answered = true;
                }
                self.followup_turn_id()
            }
        };
        if has_text {
            let fallback_ids: Vec<String> = self
                .pending_ask_questions
                .iter()
                .filter(|id| {
                    !self.elicited_tools.contains(*id) && !self.notified_fallbacks.contains(*id)
                })
                .cloned()
                .collect();
            for call_id in fallback_ids {
                self.notified_fallbacks.insert(call_id.clone());
                let reason = self.fallback_reasons.get(&call_id).map(String::as_str);
                self.add_in_turn(acp_elicitation::question_fallback_notice(reason), &turn)
                    .await?;
            }
        }
        let mut event = json!({"type":"timeline","turnId":turn,"item":item});
        if fresh && self.state.turn_id().is_none() {
            event["newResponse"] = json!(true);
        }
        self.emit(event).await
    }

    async fn add_tool(&mut self, update: &Value) -> DaemonResult<()> {
        let Some(item) = self.projection.tool_item(update) else {
            return Ok(());
        };
        let id = update["toolCallId"]
            .as_str()
            .expect("a tool item has an ID");
        let tool = &self.projection.tools[id];
        let starts_subagent = tool["name"] == "invoke_subagent";
        let pending = item["status"] == "running";
        if acp_elicitation::is_ask_question_tool(tool) {
            if pending {
                self.pending_ask_questions.insert(id.into());
            } else {
                self.pending_ask_questions.remove(id);
            }
        }
        let detached_turn = if pending {
            self.detached_commands.get(id).cloned()
        } else {
            self.detached_commands.remove(id)
        };
        let stopped_background = !pending && detached_turn.is_some();
        let mut item = item;
        if pending && self.state.turn_id().is_some() && detached_turn.is_none() {
            if self.cancel_requested {
                item["status"] = json!("canceled");
            } else {
                self.pending_tools.insert(id.into());
            }
        } else if !pending {
            self.pending_tools.remove(id);
        }
        let background_update = stopped_background
            || (self.detached_commands.contains_key(id) && tool.get("content").is_some());
        let turn = detached_turn
            .or_else(|| self.state.turn_id().map(str::to_owned))
            .unwrap_or_else(|| {
                if self.followup_answered && update["sessionUpdate"] == "tool_call" {
                    self.anonymous_response = false;
                    self.followup_turn = None;
                    self.followup_answered = false;
                }
                self.followup_turn_id()
            });
        self.add_in_turn(item, &turn).await?;
        if starts_subagent && !self.replaying {
            if let Some(subagents) = self.subagents.as_mut() {
                subagents.expect();
            }
            self.follow_subagents(true, true).await?;
        }
        if background_update {
            if stopped_background {
                self.anonymous_response = false;
                self.followup_turn = None;
                self.followup_answered = false;
            }
            self.background_changed().await?;
        }
        Ok(())
    }

    /// Shows what agy's records say of the session's subagents since they were last read. `live`
    /// says this Session's agy process runs what the records show now.
    async fn follow_subagents(&mut self, live: bool, emit: bool) -> DaemonResult<()> {
        let Some(subagents) = self.subagents.as_mut() else {
            return Ok(());
        };
        for change in subagents.read(live).await {
            if let Some(descriptor) = change.descriptor {
                let event = self.state.upsert_child(&change.id, descriptor);
                if emit {
                    self.send_event(event).await?;
                }
            }
            for row in change.rows {
                if let Some(event) = self.state.record_child(&change.id, row)
                    && emit
                {
                    self.send_event(event).await?;
                }
            }
        }
        Ok(())
    }

    async fn background_changed(&mut self) -> DaemonResult<()> {
        let mut tasks = self.terminals.background();
        for id in self.detached_commands.keys() {
            let tool = &self.projection.tools[id];
            // A client-owned terminal has its own entry and exit notification.
            if tool["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(|part| part["type"] == "terminal"))
            {
                continue;
            }
            tasks.push(stoa_protocol::AgentBackgroundTask {
                id: format!("tool:{id}"),
                kind: "command".into(),
                description: tool["title"].as_str().unwrap_or("Command").into(),
            });
        }
        tasks.sort_by(|a, b| a.id.cmp(&b.id));
        if let Some(event) = self.state.background_changed(tasks) {
            self.send_event(event).await?;
        }
        Ok(())
    }

    async fn finish_prompt(&mut self, result: DaemonResult<Value>) -> DaemonResult<()> {
        self.prompt_request = None;
        self.cancel_requested = false;
        self.anonymous_response = false;
        self.followup_turn = None;
        self.followup_answered = false;
        let Some(turn) = self.state.turn_id().map(str::to_owned) else {
            return Ok(());
        };
        if !self.replaying && self.projection.vendor == Vendor::Antigravity {
            self.bind_antigravity_prompts().await?;
            self.antigravity_prompts.retain(|item| item.turn_id != turn);
            // agy says nothing over ACP when it compacts; its transcript records a checkpoint.
            if let Some(prompt) = self.last_antigravity_step {
                let (env, arguments) = self.antigravity_env_args();
                let steps =
                    antigravity_transcript::read(env, arguments, self.state.native_id()).await;
                for item in antigravity_transcript::checkpoints_after(&steps, prompt) {
                    self.add_in_turn(item, &turn).await?;
                }
            }
            self.follow_subagents(true, true).await?;
        }
        if result
            .as_ref()
            .is_ok_and(|response| response["stopReason"] == "end_turn")
        {
            self.detached_commands.extend(
                self.pending_tools
                    .iter()
                    .filter(|id| {
                        let tool = &self.projection.tools[*id];
                        tool["status"] == "in_progress"
                            && tool_kind(self.projection.vendor, tool) == "execute"
                    })
                    .map(|id| (id.clone(), turn.clone())),
            );
            self.background_changed().await?;
        }
        self.pending_tools.clear();
        self.pending_ask_questions.clear();
        self.elicited_tools.clear();
        self.notified_fallbacks.clear();
        self.fallback_reasons.clear();
        self.cancel_permissions().await?;
        if let Ok(result) = &result {
            let tokens = &result["usage"];
            for (field, wire) in [
                ("inputTokens", "inputTokens"),
                ("outputTokens", "outputTokens"),
                ("cachedInputTokens", "cachedReadTokens"),
            ] {
                if let Some(count) = tokens[wire].as_u64() {
                    self.projection.usage.insert(field.into(), json!(count));
                }
            }
        }
        let event = match result {
            Ok(result) => match result["stopReason"].as_str() {
                Some("end_turn") => {
                    self.state.mark_persistent();
                    let mut event = json!({"type":"turn_completed","turnId":turn});
                    if !self.projection.usage.is_empty() {
                        event["usage"] = Value::Object(self.projection.usage.clone());
                    }
                    event
                }
                Some("cancelled") => {
                    json!({"type":"turn_canceled","turnId":turn,"reason":"user"})
                }
                Some(reason @ ("max_tokens" | "max_turn_requests" | "refusal")) => {
                    self.state.mark_persistent();
                    let message = match reason {
                        "max_tokens" => "The agent stopped at its token limit.",
                        "max_turn_requests" => {
                            "The agent reached its model request limit for this turn."
                        }
                        _ => "The agent refused to continue.",
                    };
                    json!({"type":"turn_canceled","turnId":turn,"reason":reason,
                        "notice":{"type":"notification","level":"warning","message":message,
                            "messageText":{"kind":format!("acp.stop.{reason}")}}})
                }
                reason => {
                    let reason = reason.unwrap_or("missing stopReason");
                    json!({"type":"turn_failed","turnId":turn,
                        "error":format!("Unexpected ACP stop reason: {reason}")})
                }
            },
            Err(error) => super::turn_failed(&turn, &error.message()),
        };
        self.emit(event).await?;
        self.sync_thin_meta(false, false).await;
        Ok(())
    }

    async fn cancel_permissions(&mut self) -> DaemonResult<()> {
        let pending = std::mem::take(&mut self.permissions);
        for (key, request) in pending {
            if !self.replaying {
                let frame = match request.kind {
                    PendingKind::Permission { .. } => {
                        json!({"id":request.native_id,"result":{"outcome":{"outcome":"cancelled"}}})
                    }
                    PendingKind::ElicitationForm { .. }
                    | PendingKind::Unsupported {
                        elicitation: true, ..
                    } => json!({"id":request.native_id,"result":{"action":"cancel"}}),
                    PendingKind::Unsupported { method, .. } => json!({
                        "id":request.native_id,
                        "error":{"code":-32601,"message":format!("The turn was canceled before {method} could be answered.")},
                    }),
                };
                self.caller().send(frame).await?;
            }
            self.emit(json!({"type":"permission_resolved","requestId":key,"resolution":{"behavior":"deny","interrupt":true}})).await?;
        }
        Ok(())
    }

    async fn permission(&mut self, native_id: Value, params: &Value) -> DaemonResult<()> {
        if self.cancel_requested {
            return self
                .caller()
                .send(json!({"id":native_id,"result":{"outcome":{"outcome":"cancelled"}}}))
                .await;
        }
        let key = Uuid::new_v4().to_string();
        let tool = &params["toolCall"];
        let options = params["options"].as_array().cloned().unwrap_or_default();
        if self.state.settings()["providerOptions"]["auto_accept"] == true
            && let Some(option) = automatic_approval(&options)
        {
            return self
                .caller()
                .send(json!({"id":native_id,"result":{
                    "outcome":{"outcome":"selected","optionId":option},
                }}))
                .await;
        }
        let actions = options
            .iter()
            .filter_map(|option| {
                Some(
                    json!({"id":option["optionId"].as_str()?, "label":option["name"].as_str()?,
                        "behavior":option_behavior(option),
                    }),
                )
            })
            .collect::<Vec<_>>();
        let name = tool["title"].as_str().unwrap_or("Agent tool");
        let mut offered = json!({"id":key,"provider":self.state.provider(),"name":name,
            "kind":"tool","title":name,"actions":actions,"metadata":{"toolCallId":tool["toolCallId"]},
        });
        self.add_tool(tool).await?;
        // The card shows what is asked: the diff or command the request's tool call carries.
        if let Some(call) = tool["toolCallId"]
            .as_str()
            .and_then(|id| self.projection.tools.get(id))
        {
            let kind = tool_kind(self.projection.vendor, call);
            offered["detail"] = acp_tools::detail(self.projection.vendor, kind, call);
        }
        self.permissions.insert(
            key,
            Pending {
                native_id,
                kind: PendingKind::Permission { options },
            },
        );
        self.emit(json!({"type":"permission_requested","request":offered}))
            .await
    }

    async fn elicitation(&mut self, native_id: Value, params: &Value) -> DaemonResult<()> {
        if self.cancel_requested {
            return self
                .caller()
                .send(json!({"id":native_id,"result":{"action":"cancel"}}))
                .await;
        }
        let key = Uuid::new_v4().to_string();
        match acp_elicitation::ElicitationForm::parse(params) {
            acp_elicitation::Elicitation::Form(form) => {
                let tool_is_ask_question = form
                    .tool_call_id()
                    .and_then(|id| self.projection.tools.get(id))
                    .is_some_and(acp_elicitation::is_ask_question_tool);
                if let Some(call_id) = form.tool_call_id() {
                    self.elicited_tools.insert(call_id.to_owned());
                }
                let offered =
                    form.permission_request(&key, self.state.provider(), tool_is_ask_question);
                self.permissions.insert(
                    key,
                    Pending {
                        native_id,
                        kind: PendingKind::ElicitationForm { form },
                    },
                );
                self.emit(json!({"type":"permission_requested","request":offered}))
                    .await
            }
            acp_elicitation::Elicitation::Unsupported {
                reason,
                description,
                raw,
                truncated,
            } => {
                let tool_call_id = params["toolCallId"].as_str().map(str::to_owned);
                if let Some(call_id) = &tool_call_id {
                    self.fallback_reasons
                        .insert(call_id.clone(), reason.clone());
                }
                let combined = match description {
                    Some(desc) => format!("{desc} ({reason})"),
                    None => reason.clone(),
                };
                let offered = acp_elicitation::unsupported_request_payload(
                    &key,
                    self.state.provider(),
                    "elicitation/create",
                    Some(&combined),
                    &raw,
                    truncated,
                );
                self.permissions.insert(
                    key,
                    Pending {
                        native_id,
                        kind: PendingKind::Unsupported {
                            method: "elicitation/create".into(),
                            elicitation: true,
                            tool_call_id,
                            reason: Some(reason),
                        },
                    },
                );
                self.emit(json!({"type":"permission_requested","request":offered}))
                    .await
            }
        }
    }

    async fn unsupported_client_request(
        &mut self,
        native_id: Value,
        method: &str,
        params: &Value,
        elicitation: bool,
        tool_call_id: Option<String>,
        reason: Option<String>,
    ) -> DaemonResult<()> {
        if self.cancel_requested {
            let frame = if elicitation {
                json!({"id":native_id,"result":{"action":"cancel"}})
            } else {
                json!({"id":native_id,"error":{"code":-32601,"message":"This Stoa session cannot handle the ACP request."}})
            };
            return self.caller().send(frame).await;
        }
        let key = Uuid::new_v4().to_string();
        let (raw, truncated) = acp_elicitation::raw_copy(params);
        let description = reason
            .as_deref()
            .or_else(|| params["message"].as_str())
            .filter(|text| !text.trim().is_empty());
        let offered = acp_elicitation::unsupported_request_payload(
            &key,
            self.state.provider(),
            method,
            description,
            &raw,
            truncated,
        );
        self.permissions.insert(
            key,
            Pending {
                native_id,
                kind: PendingKind::Unsupported {
                    method: method.to_owned(),
                    elicitation,
                    tool_call_id,
                    reason,
                },
            },
        );
        self.emit(json!({"type":"permission_requested","request":offered}))
            .await
    }

    async fn respond(&mut self, key: &str, decision: &Value) -> DaemonResult<()> {
        let pending = self.permissions.get(key).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.approvals.alreadyHandled"
            ))
        })?;
        let mut resolution = decision.clone();
        let mut answer_row: Option<(String, String)> = None;
        let mut fallback_notice: Option<(Value, Option<String>)> = None;
        let frame = match &pending.kind {
            PendingKind::Permission { options } => {
                let behavior = decision["behavior"]
                    .as_str()
                    .filter(|value| matches!(*value, "allow" | "deny"))
                    .ok_or_else(|| {
                        DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.approvals.invalidResponse"
                        ))
                    })?;
                let selected = if let Some(selected) = decision["selectedActionId"].as_str() {
                    Some(
                        options
                            .iter()
                            .find(|option| {
                                option["optionId"] == selected
                                    && option_behavior(option) == behavior
                            })
                            .ok_or_else(|| {
                                DaemonError::said(stoa_protocol::agent_text!(
                                    "daemonAgents.approvals.optionUnavailable"
                                ))
                            })?,
                    )
                } else {
                    options
                        .iter()
                        .filter(|option| option_behavior(option) == behavior)
                        .min_by_key(|option| {
                            !option["kind"]
                                .as_str()
                                .is_some_and(|kind| kind.ends_with("_once"))
                        })
                };
                let outcome = selected.map_or_else(
                    || json!({"outcome":"cancelled"}),
                    |option| json!({"outcome":"selected","optionId":option["optionId"]}),
                );
                json!({"id":pending.native_id,"result":{"outcome":outcome}})
            }
            PendingKind::ElicitationForm { form } => {
                let (result, summary) = form.encode_answer(decision)?;
                if let (Some(call_id), Some(summary)) = (form.tool_call_id(), summary) {
                    answer_row = Some((call_id.to_owned(), summary));
                }
                json!({"id":pending.native_id,"result":result})
            }
            PendingKind::Unsupported {
                method,
                elicitation,
                tool_call_id,
                reason,
            } => {
                resolution = json!({"behavior":"deny","selectedActionId":"decline"});
                let notice = acp_elicitation::unsupported_request_notice(method, reason.as_deref());
                fallback_notice = Some((notice, tool_call_id.clone()));
                if *elicitation {
                    let action = if decision["interrupt"] == true {
                        "cancel"
                    } else {
                        "decline"
                    };
                    json!({"id":pending.native_id,"result":{"action":action}})
                } else {
                    json!({
                        "id":pending.native_id,
                        "error":{"code":-32601,"message":format!("The user declined {method}, which this client cannot answer.")},
                    })
                }
            }
        };
        self.caller().send(frame).await?;
        self.permissions.remove(key);
        if let Some((call_id, summary)) = answer_row {
            self.projection
                .question_answers
                .insert(call_id.clone(), summary);
            if let Some(item) = self.projection.tool_item(&json!({"toolCallId": call_id})) {
                let turn = self
                    .state
                    .turn_id()
                    .map(str::to_owned)
                    .unwrap_or_else(|| self.followup_turn_id());
                self.add_in_turn(item, &turn).await?;
            }
        }
        if let Some((notice, tool_call_id)) = fallback_notice {
            if let Some(call_id) = tool_call_id {
                self.notified_fallbacks.insert(call_id);
            }
            let turn = self
                .state
                .turn_id()
                .map(str::to_owned)
                .unwrap_or_else(|| self.followup_turn_id());
            self.add_in_turn(notice, &turn).await?;
        }
        self.emit(json!({"type":"permission_resolved","requestId":key,"resolution":resolution}))
            .await
    }

    async fn add_in_turn(&mut self, item: Value, turn: &str) -> DaemonResult<()> {
        self.emit(json!({"type":"timeline","turnId":turn,"item":item}))
            .await
    }

    async fn emit(&mut self, mut value: Value) -> DaemonResult<()> {
        self.idle.used();
        if self.replaying
            && matches!(
                value["type"].as_str(),
                Some("turn_completed" | "turn_failed" | "turn_canceled")
            )
        {
            value["replayed"] = json!(true);
        }
        let value = self.state.observe(value);
        self.send_event(value).await
    }
}

/// Request IDs are unique within a Thin Host child, and both live and replay see the same pair.
fn prompt_turn_id(process: Option<Uuid>, request: u64) -> String {
    process.map_or_else(
        || Uuid::new_v4().to_string(),
        |process| format!("acp:{process}:{request}"),
    )
}

impl Projection {
    fn project_notification(&mut self, frame: &Value, session: &str) {
        if let Some(commands) = self.vendor.commands(frame) {
            self.commands = commands;
            self.commands_announced = true;
        } else if let Some(update) = update(frame, session) {
            self.item(update);
        }
    }

    async fn discover_models(
        &mut self,
        connection: &mut Connection,
        provider: &str,
        session: &str,
    ) -> DaemonResult<()> {
        if self.vendor == Vendor::Cursor {
            let result = exchange(connection, "cursor/list_available_models", json!({}))
                .await
                .map_err(|error| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.acp.cursorModelsFailed",
                        error = error
                    ))
                })?
                .0;
            let variants = result["models"].as_array().ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.acp.cursorNoModels"
                ))
            })?;
            let chosen = self
                .models
                .iter()
                .find(|model| model["isDefault"] == true)
                .and_then(|model| model["id"].as_str());
            self.models=variants.iter().filter_map(|model| {
                let id=model["value"].as_str()?;
                let mut value=json!({"provider":provider,"id":id,"label":model["name"].as_str()?,
                    "isDefault":chosen==Some(id),
                });
                append_thinking(&mut value,&model["configOptions"]);
                Some(value)
            }).collect();
        } else if self.vendor == Vendor::Kimi
            && self.models.len() > 1
            && let Some(config) = self
                .option("model")
                .and_then(|option| option["id"].as_str())
                .map(str::to_owned)
        {
            for model in &mut self.models {
                let params = json!({"sessionId":session,"configId":config,"value":model["id"]});
                match exchange(connection, "session/set_config_option", params).await {
                    Ok((updated, _)) => append_thinking(model, &updated["configOptions"]),
                    Err(error) if model["isDefault"] == true => {
                        tracing::debug!(%error,"Could not refresh the selected Kimi model")
                    }
                    Err(error) => {
                        tracing::debug!(%error,"Could not refresh a Kimi model");
                        if let Some(fields) = model.as_object_mut() {
                            fields.remove("thinkingOptions");
                            fields.remove("defaultThinkingOptionId");
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn from_ready(provider: &str, ready: &Value, vendor: Vendor) -> Self {
        let mut projection = Self {
            configs: ready["configOptions"].clone(),
            vendor,
            ..Self::default()
        };
        projection.modes = if let Some(config) = projection.option("mode") {
            choices(config)
                .filter_map(|option| {
                    let mut mode =
                        json!({"id":option["value"].as_str()?,"label":option["name"].as_str()?});
                    if let Some(description) = option["description"].as_str() {
                        mode["description"] = json!(description);
                    }
                    Some(mode)
                })
                .collect()
        } else {
            ready["modes"]["availableModes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|mode| {
                    Some(json!({
                        "id":mode["id"].as_str()?,"label":mode["name"].as_str()?,
                    }))
                })
                .collect()
        };
        if vendor == Vendor::Copilot {
            projection.modes = copilot::modes(projection.modes);
        }
        let thinking = projection
            .option("thought_level")
            .into_iter()
            .flat_map(choices)
            .filter_map(|option| {
                Some(json!({"id":option["value"].as_str()?,"label":option["name"].as_str()?}))
            })
            .collect::<Vec<_>>();
        let declared = ready["models"]["availableModels"]
            .as_array()
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        let configs = projection
            .option("model")
            .into_iter()
            .flat_map(choices)
            .collect::<Vec<_>>();
        let options = if configs.is_empty() {
            declared
        } else {
            configs
        };
        projection.models = if vendor == Vendor::Antigravity
            && let Some(models) =
                antigravity_settings::Catalog::from_ready(ready).build_models(provider, ready, None)
        {
            models
        } else {
            options
                .into_iter()
                .filter_map(|model| {
                    let id = model["value"]
                        .as_str()
                        .or_else(|| model["modelId"].as_str())?;
                    let label = model["name"].as_str()?;
                    let mut entry = json!({"provider":provider,"id":id,"label":label});
                    if let Some(description) = model["description"].as_str() {
                        entry["description"] = json!(description);
                    }
                    if !thinking.is_empty() {
                        entry["thinkingOptions"] = json!(thinking);
                        if let Some(current) = projection.choice("thought_level") {
                            entry["defaultThinkingOptionId"] = json!(current);
                        }
                    }
                    if projection
                        .choice("model")
                        .or(ready["models"]["currentModelId"].as_str())
                        == Some(id)
                    {
                        entry["isDefault"] = json!(true);
                    }
                    Some(entry)
                })
                .collect()
        };
        projection.title = ready["title"].as_str().map(str::to_owned);
        projection
    }

    fn option(&self, category: &str) -> Option<&Value> {
        self.configs
            .as_array()?
            .iter()
            .find(|option| option["category"] == category)
    }

    fn choice(&self, category: &str) -> Option<&str> {
        self.option(category)?["currentValue"].as_str()
    }

    fn mode<'a>(&'a self, fallback: Option<&'a str>) -> Option<&'a str> {
        if self.vendor == Vendor::Copilot {
            if copilot::allow_all(&self.configs) {
                return Some(copilot::ALLOW_ALL);
            }
            return Some(
                self.choice("mode")
                    .or(fallback)
                    .map_or(copilot::AGENT, copilot::normalize),
            );
        }
        self.choice("mode").or(fallback)
    }

    fn option_defaults(&self) -> serde_json::Map<String, Value> {
        self.configs
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|option| {
                if !self.vendor.feature(option)
                    || matches!(
                        option["category"].as_str(),
                        Some("model" | "mode" | "thought_level")
                    )
                {
                    return None;
                }
                let value = option
                    .get("currentValue")
                    .filter(|value| !value.is_null())?;
                Some((option["id"].as_str()?.into(), value.clone()))
            })
            .collect()
    }

    fn controls(&self) -> Vec<Value> {
        let mut controls = vec![json!({"type":"toggle","key":"auto_accept","label":"Auto Accept"})];
        for option in self.configs.as_array().into_iter().flatten() {
            if !self.vendor.feature(option)
                || matches!(
                    option["category"].as_str(),
                    Some("model" | "mode" | "thought_level")
                )
            {
                continue;
            }
            if let (Some(id), Some(label), Some(options)) = (
                option["id"].as_str(),
                option["name"].as_str(),
                option["options"].as_array(),
            ) {
                let options = flattened(options)
                    .filter_map(|choice| {
                        Some(json!({
                            "value":choice["value"].as_str()?, "label":choice["name"].as_str()?,
                        }))
                    })
                    .collect::<Vec<_>>();
                controls.push(json!({"type":"select","key":id,"label":label,"choices":options}));
            }
        }
        controls
    }

    fn item(&mut self, update: &Value) -> Option<Value> {
        let kind = update["sessionUpdate"].as_str()?;
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" => {
                let text = update["content"]["text"].as_str()?;
                let ty = match kind {
                    "agent_message_chunk" => "assistant_message",
                    "agent_thought_chunk" => "reasoning",
                    _ => "user_message",
                };
                let mut item = json!({"type":ty,"text":text});
                if kind == "agent_message_chunk"
                    && let Some(id) = update["messageId"].as_str().filter(|id| !id.is_empty())
                {
                    item["messageId"] = json!(id);
                }
                Some(item)
            }
            "tool_call" | "tool_call_update" => self.tool_item(update),
            "available_commands_update" => {
                self.commands_announced = true;
                self.commands = update["availableCommands"].as_array().into_iter().flatten()
                    .filter_map(|command| Some(json!({
                        "kind":"command","name":command["name"].as_str()?,
                        "description":command["description"],"argumentHint":command["input"]["hint"].as_str().unwrap_or_default(),
                    }))).collect();
                None
            }
            "session_info_update" => {
                self.title = update["title"].as_str().map(str::to_owned);
                None
            }
            "plan" => Some(
                json!({"type":"todo","items":update["entries"].as_array().into_iter().flatten()
                .filter_map(|item| Some(json!({"text":item["content"].as_str()?,"completed":item["status"]=="completed","status":item["status"]})))
                .collect::<Vec<_>>()}),
            ),
            "config_option_update" => {
                self.configs = update["configOptions"].clone();
                None
            }
            "usage_update" => {
                // The window as the agent counts it; an empty count is not yet known.
                for (field, value) in [
                    (
                        "contextWindowUsedTokens",
                        update["used"].as_u64().filter(|used| *used > 0),
                    ),
                    (
                        "contextWindowMaxTokens",
                        update["size"].as_u64().filter(|size| *size > 0),
                    ),
                ] {
                    if let Some(value) = value {
                        self.usage.insert(field.into(), json!(value));
                    }
                }
                if update["cost"]["currency"] == "USD"
                    && let Some(amount) = update["cost"]["amount"].as_f64()
                {
                    self.usage.insert("totalCostUsd".into(), json!(amount));
                }
                None
            }
            "current_mode_update" => None,
            _ => {
                let raw = serde_json::to_string(update).ok()?;
                let end = raw.floor_char_boundary(raw.len().min(8192));
                Some(
                    json!({"type":"unsupported","kind":kind,"raw":&raw[..end],"truncated":end < raw.len()}),
                )
            }
        }
    }

    fn tool_item(&mut self, update: &Value) -> Option<Value> {
        let id = update["toolCallId"].as_str()?;
        let data = self.tools.entry(id.into()).or_insert_with(|| json!({}));
        if let Some(fields) = update.as_object() {
            let slot = data.as_object_mut().expect("tool snapshot object");
            for (key, value) in fields {
                if !value.is_null() {
                    slot.insert(key.clone(), value.clone());
                }
            }
        }
        tool_row(
            self.vendor,
            id,
            data,
            self.question_answers.get(id).map(String::as_str),
        )
    }
}

/// The row a tool call's snapshot (its ACP fields merged) draws, given the answer a question got.
pub(super) fn tool_row(
    vendor: Vendor,
    id: &str,
    data: &Value,
    answer: Option<&str>,
) -> Option<Value> {
    if vendor == Vendor::Antigravity
        && let Some(todo) = antigravity_tools::steps_todo(data)
    {
        return Some(todo);
    }
    let status = match data["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled") => "canceled",
        _ => "running",
    };
    let is_ask_question = acp_elicitation::is_ask_question_tool(data);
    let name = if is_ask_question {
        "ask_question"
    } else {
        data["title"].as_str().unwrap_or("Agent tool")
    };
    let output = acp_tools::output(data);
    let error = if status == "failed" {
        json!({"message":"Agent tool failed","output":output})
    } else {
        Value::Null
    };
    let kind = tool_kind(vendor, data);
    let detail = if is_ask_question {
        acp_elicitation::format_ask_question_detail(data, answer)
            .unwrap_or_else(|| json!({"type":"unknown","input":data["rawInput"],"output":output}))
    } else {
        acp_tools::detail(vendor, kind, data)
    };
    let mut item = json!({"type":"tool_call","name":name,"callId":id,"status":status,"error":error,
        "detail":detail,
    });
    if !kind.is_empty() {
        let mut paths: Vec<_> = data["locations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|location| location["path"].as_str())
            .collect();
        if paths.is_empty() && matches!(kind, "read" | "edit") {
            let input = &data["rawInput"];
            paths.extend(
                ["path", "filePath", "file_path", "Path"]
                    .iter()
                    .find_map(|key| input[*key].as_str()),
            );
        }
        item["metadata"] = json!({"acpKind":kind,"acpPaths":paths});
    }
    if is_ask_question && data["rawInput"]["questions"].is_array() {
        if !item["metadata"].is_object() {
            item["metadata"] = json!({});
        }
        item["metadata"]["acpAskQuestion"] =
            json!({"name":"ask_question","rawInput":data["rawInput"]});
    }
    Some(item)
}

fn workspace_features(vendor: Vendor, fork_supported: bool, fork_at_turn: bool) -> Value {
    let mut features = json!({"agentAttention":true,"workspaceFileEditing":true,"fsEntryOps":true,"fsEntryDuplicate":true});
    if fork_supported {
        features["nativeSessionFork"] = json!(true);
        if !fork_at_turn {
            features["nativeSessionForkTailOnly"] = json!(true);
        }
    }
    if vendor == Vendor::Antigravity {
        for feature in [
            "providerSubagents",
            "providerSubagentNesting",
            "projectedSubagentTimeline",
        ] {
            features[feature] = json!(true);
        }
    }
    features
}

fn tool_kind(vendor: Vendor, tool: &Value) -> &str {
    let kind = tool["kind"].as_str().unwrap_or_default();
    if vendor != Vendor::Antigravity || !matches!(kind, "" | "other") {
        return kind;
    }
    match tool["name"].as_str() {
        Some("read_file") => "read",
        Some("edit_file" | "write_file") => "edit",
        Some("run_command") => "execute",
        Some("search_web") => "search",
        _ => kind,
    }
}

fn choices(option: &Value) -> impl Iterator<Item = &Value> {
    flattened(
        option["options"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default(),
    )
}

fn append_thinking(model: &mut Value, configs: &Value) {
    let Some(option) = configs
        .as_array()
        .into_iter()
        .flatten()
        .find(|option| option["category"] == "thought_level")
    else {
        return;
    };
    let values=choices(option).filter_map(|item| {
        let id=item["value"].as_str()?;
        let mut choice=json!({"id":id,"label":item["name"].as_str()?,"isDefault":option["currentValue"]==id});
        if let Some(description)=item["description"].as_str() {
            choice["description"]=json!(description);
        }
        Some(choice)
    }).collect::<Vec<_>>();
    if !values.is_empty() {
        model["thinkingOptions"] = json!(values);
    }
    if let Some(current) = option["currentValue"].as_str() {
        model["defaultThinkingOptionId"] = json!(current);
    }
}

fn flattened(options: &[Value]) -> impl Iterator<Item = &Value> {
    options.iter().flat_map(|option| {
        option["options"]
            .as_array()
            .map_or_else(|| std::slice::from_ref(option), Vec::as_slice)
    })
}

fn automatic_approval(options: &[Value]) -> Option<&str> {
    let mut once = None;
    let mut always = None;
    for option in options {
        let selected = match option["kind"].as_str() {
            Some("allow_once") => &mut once,
            Some("allow_always") => &mut always,
            _ => continue,
        };
        if selected.is_some() {
            return None;
        }
        *selected = option["optionId"].as_str();
    }
    once.or(always)
}

fn option_behavior(option: &Value) -> &'static str {
    if option["kind"]
        .as_str()
        .is_some_and(|kind| kind.starts_with("allow_"))
    {
        "allow"
    } else {
        "deny"
    }
}

fn update<'a>(packet: &'a Value, thread: &str) -> Option<&'a Value> {
    if packet["method"] == "session/update" && packet["params"]["sessionId"] == thread {
        packet["params"].get("update")
    } else {
        None
    }
}

async fn subagents_changed(subagents: &mut Option<antigravity_subagents::Subagents>) {
    match subagents {
        Some(subagents) => subagents.changed().await,
        None => future::pending().await,
    }
}

async fn next_packet(connection: &mut Option<Connection>) -> DaemonResult<Value> {
    if let Some(connection) = connection {
        connection.next().await
    } else {
        future::pending().await
    }
}

struct OpenedSession {
    ready: Value,
    replay: Vec<Value>,
    pending_requests: Vec<Value>,
    resumable: bool,
    fork_supported: bool,
    fork_at_turn: bool,
    close_supported: bool,
    supports_images: bool,
}

async fn open_session(
    connection: &mut Connection,
    cwd: &str,
    settings: &Value,
    resume: Option<&str>,
    vendor: Vendor,
) -> DaemonResult<OpenedSession> {
    let init = initialize(connection, true, vendor).await?;
    let capabilities = &init["agentCapabilities"];
    let load = capabilities["loadSession"] == true;
    let resume_supported = capability(&init, "resume");
    let resumable = load || resume_supported;
    let fork_supported = resumable && capability(&init, "fork");
    let fork_at_turn = fork_supported && vendor.supports_fork_at_turn(&init);
    let close_supported = capability(&init, "close");
    let supports_images = capabilities["promptCapabilities"]["image"] == true;
    let mut params = json!({"cwd":cwd,"mcpServers":super::mcp_servers::acp(settings)?});
    let method = if let Some(id) = resume {
        params["sessionId"] = json!(id);
        if load {
            "session/load"
        } else if resume_supported {
            "session/resume"
        } else {
            return Err(DaemonError::HistoryUnavailable(
                stoa_protocol::agent_text!("daemonAgents.acp.resumeUnsupported").into(),
            ));
        }
    } else {
        "session/new"
    };
    // Replayed history precedes the load response. A live reply or active request immediately
    // arriving while opening belongs to the session once it finishes loading.
    let (opened, replay, pending_requests) = if resume.is_some() {
        tokio::time::timeout(OPEN_TIMEOUT, async {
            let id = connection.caller.request_on_stream(method, params).await?;
            let mut history = Vec::new();
            let mut pending = Vec::new();
            loop {
                let frame = connection.next().await?;
                if frame.get("method").is_none() && frame["id"] == id {
                    if let Some(message) = frame["error"]["message"].as_str() {
                        return Err(DaemonError::HistoryUnavailable(
                            stoa_protocol::agent_text!(
                                "daemonAgents.acp.resumeFailed",
                                message = message
                            )
                            .into(),
                        ));
                    }
                    return Ok::<_, DaemonError>((reply_result(frame)?, history, pending));
                }
                if frame.get("id").is_some() && frame.get("method").is_some() {
                    pending.push(frame);
                } else {
                    history.push(frame);
                }
            }
        })
        .await
        .map_err(|_| DaemonError::remote("ACP session load timed out"))??
    } else {
        let (ready, replay) = exchange(connection, method, params).await?;
        (ready, replay, Vec::new())
    };
    Ok(OpenedSession {
        ready: opened,
        replay,
        pending_requests,
        resumable,
        fork_supported,
        fork_at_turn,
        close_supported,
        supports_images,
    })
}

async fn send_fork(
    caller: Caller,
    source: &str,
    params: Value,
    close_supported: bool,
) -> DaemonResult<Value> {
    let raw = caller.request("session/fork", params, OPEN_TIMEOUT).await?;
    let forked = reply_result(raw)?;
    let session_id = forked["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty() && *id != source)
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.acp.forkSameSession"
            ))
        })?
        .to_owned();
    if close_supported {
        let closed = caller
            .request(
                "session/close",
                json!({"sessionId": session_id}),
                FORK_CLOSE_TIMEOUT,
            )
            .await?;
        reply_result(closed)?;
    }
    Ok(json!({"sessionId": session_id}))
}

fn attach_antigravity_history_images(
    rows: &mut [HistoryRow],
    prompts: &[antigravity_images::PromptRecord],
) -> Option<u64> {
    let mut cursor = 0usize;
    let mut last_step = None;
    for row in rows {
        if row.item["type"] != "user_message" {
            continue;
        }
        let text = row.item["text"].as_str().unwrap_or_default();
        let Some(offset) = prompts[cursor..]
            .iter()
            .position(|entry| entry.matches_text(text, false))
        else {
            continue;
        };
        let entry = &prompts[cursor + offset];
        cursor += offset + 1;
        last_step = Some(entry.step_index);
        let step_id = antigravity_images::prompt_id(entry.step_index);
        row.message = Some(step_id.clone());
        row.item["messageId"] = json!(step_id);
        if !entry.media.is_empty() {
            let images: Vec<_> = entry
                .media
                .iter()
                .map(|media| json!({"mimeType": media.mime_type}))
                .collect();
            row.item["images"] = json!(images);
        }
    }
    last_step
}

async fn read_encoded_antigravity_image(
    env: &ShellEnvironment,
    arguments: &[String],
    session_id: &str,
    step_index: u64,
    index: u64,
) -> DaemonResult<Value> {
    let Some((mime, bytes)) =
        antigravity_images::read_image(env, arguments, session_id, step_index, index).await
    else {
        return Err(antigravity_image_missing());
    };
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(json!({"mimeType": mime, "data": data}))
}

fn antigravity_image_missing() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.acp.antigravityImageMissing"
    ))
}

fn session_matches(params: &Value, session_id: &str) -> bool {
    params["sessionId"]
        .as_str()
        .is_none_or(|id| id == session_id)
}

async fn initialize(connection: &mut Connection, io: bool, vendor: Vendor) -> DaemonResult<Value> {
    let mut capabilities = json!({
        "fs":{"readTextFile":io,"writeTextFile":io},
        "terminal":io,
    });
    if io {
        capabilities["elicitation"] = json!({"form":{}});
    }
    if vendor == Vendor::Cursor {
        capabilities["_meta"] = json!({"parameterizedModelPicker":true});
    }
    let params = json!({
        "protocolVersion":1,
        "clientCapabilities":capabilities,
        "clientInfo":{"name":"stoa","version":crate::DAEMON_VERSION},
    });
    exchange(connection, "initialize", params)
        .await
        .map(|(init, _)| init)
}

fn capability(init: &Value, name: &str) -> bool {
    let value = &init["agentCapabilities"]["sessionCapabilities"][name];
    !value.is_null() && *value != false
}

async fn exchange(
    connection: &mut Connection,
    method: &str,
    input: Value,
) -> DaemonResult<(Value, Vec<Value>)> {
    let caller = connection.caller.clone();
    let result = caller.request(method, input, OPEN_TIMEOUT);
    tokio::pin!(result);
    let mut replay = Vec::new();
    let response = loop {
        tokio::select! {
            value = &mut result => break value.and_then(reply_result)?,
            item = connection.next() => {
                let frame = item?;
                if let Some(id) = frame.get("id") {
                    caller.send(json!({"id":id,"error":{"code":-32601,"message":"The session is opening."}})).await?;
                } else {
                    replay.push(frame);
                }
            }
        }
    };
    while let Some(item) = connection.try_next() {
        let item = item?;
        if let Some(id) = item.get("id") {
            caller
                .send(json!({"id":id,"error":{"code":-32601,"message":"The session is opening."}}))
                .await?;
        } else {
            replay.push(item);
        }
    }
    Ok((response, replay))
}

fn resolve_antigravity_catalog(
    ready: &Value,
    env: &ShellEnvironment,
    arguments: &[String],
) -> antigravity_settings::Catalog {
    let agy = antigravity_settings::Catalog::from_ready(ready);
    if let Some(path) = antigravity_settings::settings_path(env, arguments) {
        if !agy.variants.is_empty() {
            antigravity_settings::remember_catalog(&path, agy.clone());
            return agy;
        }
        if let Some(cached) = antigravity_settings::cached_catalog(&path) {
            return cached;
        }
    }
    agy
}

fn compute_antigravity_defaults(
    agy: &antigravity_settings::Catalog,
    projection: &Projection,
    opened: &Value,
    env: &ShellEnvironment,
    arguments: &[String],
    explicit: &Value,
) -> Option<Value> {
    let saved = antigravity_settings::read_saved(env, arguments);
    let patch = agy.initial_defaults(
        &saved,
        &projection.modes,
        projection.mode(opened["modes"]["currentModeId"].as_str()),
        explicit,
    );
    patch
        .as_object()
        .is_some_and(|fields| !fields.is_empty())
        .then_some(patch)
}

fn apply_opened_defaults(reported: &mut Value, opened: &Value, projection: &Projection) {
    if let Some(model) = projection
        .choice("model")
        .or_else(|| opened["models"]["currentModelId"].as_str())
    {
        reported["model"] = json!(model);
    }
    let has_mode = projection.option("mode").is_some()
        || opened["modes"]["currentModeId"].is_string()
        || (projection.vendor == Vendor::Copilot && copilot::allow_all(&projection.configs));
    if has_mode
        && let Some(mode) = projection.mode(
            opened["modes"]["currentModeId"]
                .as_str()
                .or_else(|| reported["modeId"].as_str()),
        )
    {
        reported["modeId"] = json!(mode);
    }
    if projection.option("thought_level").is_some()
        || (projection.vendor == Vendor::Antigravity && opened["configOptions"].is_array())
    {
        reported["thinkingOptionId"] = json!(projection.choice("thought_level"));
    }
    if let Some(options) = reported["providerOptions"].as_object_mut() {
        for (key, value) in projection.option_defaults() {
            options.entry(key).or_insert(value);
        }
    }
}

fn overlay_settings(reported: &mut Value, patch: &Value) {
    for field in ["modeId", "model", "thinkingOptionId"] {
        if let Some(value) = patch
            .get(field)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            reported[field] = json!(value);
        }
    }
    for key in ["featureValues", "providerOptions"] {
        if let Some(values) = patch.get(key).and_then(Value::as_object) {
            if !reported["providerOptions"].is_object() {
                reported["providerOptions"] = json!({});
            }
            if let Some(options) = reported["providerOptions"].as_object_mut() {
                for (k, v) in values {
                    options.insert(k.clone(), v.clone());
                }
            }
        }
    }
}

fn has_non_empty_str(value: &Value, field: &str) -> bool {
    value
        .get(field)
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty())
}

fn reconcile_antigravity_thinking(
    reported: &mut Value,
    catalog: &antigravity_settings::Catalog,
    explicit_thinking: bool,
) {
    if catalog.variants.is_empty() || explicit_thinking {
        return;
    }
    if let Some(model) = reported["model"].as_str()
        && Some(model) != catalog.default_base_model.as_deref()
    {
        let efforts = catalog.efforts_for(model);
        if efforts.is_empty() {
            reported["thinkingOptionId"] = Value::Null;
        } else if reported["thinkingOptionId"]
            .as_str()
            .is_none_or(|current| !efforts.iter().any(|(level, _)| *level == current))
        {
            reported["thinkingOptionId"] = json!(catalog.default_effort_for(model));
        }
    }
}

fn closed() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!("daemonAgents.acp.notConnected"))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    use std::path::Path;

    fn launch(root: &Path) -> DaemonResult<Connection> {
        let mut child = crate::process::async_command("/bin/sh");
        child
            .args(["-c", include_str!("../test-fixtures/native-acp-process.sh")])
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", root)
            .current_dir(root);
        Connection::launch_versioned(child, 1024 * 1024)
    }

    #[tokio::test]
    async fn acp_recovery_reports_the_providers_refusal() {
        let root = std::env::temp_dir().join(format!("stoa-acp-recovery-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        for (code, message) in [(-32000, "auth_required"), (-32603, "internal error")] {
            let mut child = crate::process::async_command("/bin/sh");
            child
                .args(["-c", include_str!("../test-fixtures/native-acp-process.sh")])
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("HOME", &root)
                .env(
                    "STOA_ACP_LOAD_ERROR",
                    json!({ "code": code, "message": message }).to_string(),
                )
                .current_dir(&root);
            let mut connection = Connection::launch_versioned(child, 1024 * 1024).unwrap();
            let result = open_session(
                &mut connection,
                root.to_str().unwrap(),
                &json!({}),
                Some("fixture-acp"),
                Vendor::Generic,
            )
            .await;
            assert!(
                matches!(result, Err(DaemonError::HistoryUnavailable(reason)) if reason.to_string().contains(message))
            );
            connection.close().await;
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn acp_catalog_uses_cursor_models_and_kiro_commands() {
        let root = std::env::temp_dir().join(format!("stoa-acp-vendors-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        for (kind, id) in [(Vendor::Cursor, "cursor"), (Vendor::Kiro, "kiro")] {
            let launch = Launch {
                executable: "/bin/sh".into(),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                cwd: root.clone(),
                vendor: kind,
                env: ShellEnvironment::from([
                    ("PATH".into(), "/usr/bin:/bin".into()),
                    ("HOME".into(), root.to_string_lossy().into_owned()),
                    ("STOA_ACP_VENDOR_FIXTURE".into(), id.into()),
                ]),
                thin_host: None,
            };
            let catalog = launch.catalog(id, kind == Vendor::Kiro).await.unwrap();
            if kind == Vendor::Cursor {
                assert_eq!(catalog["models"][0]["id"], "example");
                assert_eq!(catalog["models"][0]["defaultThinkingOptionId"], "high");
            } else {
                assert_eq!(catalog["commands"][0]["name"], "clear");
                assert_eq!(catalog["commands"][1]["kind"], "skill");
                assert_eq!(catalog["commands"][1]["argumentHint"], "a subject");
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn copilot_allow_all_preserves_native_mode_and_option_transitions() {
        let root = std::env::temp_dir().join(format!("stoa-copilot-mode-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let launch = Launch {
            executable: "/bin/sh".into(),
            arguments: vec![
                "-c".into(),
                include_str!("../test-fixtures/native-acp-process.sh").into(),
            ],
            cwd: root.clone(),
            vendor: Vendor::Copilot,
            env: ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("STOA_COPILOT_FIXTURE".into(), "1".into()),
            ]),
            thin_host: None,
        };
        let (session, state, _events) =
            AcpLive::open_local(launch, PaneId::new(), "copilot", &json!({}), None, false)
                .await
                .unwrap();
        assert_eq!(state["availableModes"][2]["id"], copilot::ALLOW_ALL);
        let allowed = session
            .call("configure", json!([{"modeId":copilot::ALLOW_ALL}]))
            .await
            .unwrap();
        assert_eq!(allowed["agent"]["currentModeId"], copilot::ALLOW_ALL);
        let plan = "https://agentclientprotocol.com/protocol/session-modes#plan";
        let planned = session
            .call("configure", json!([{"modeId":plan}]))
            .await
            .unwrap();
        assert_eq!(planned["agent"]["currentModeId"], plan);
        assert_eq!(
            std::fs::read_to_string(root.join("mode-changes")).unwrap(),
            "agent\non\noff\nplan\n"
        );
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn draft_catalog_closes_its_probe_and_session_list_reads_each_page() {
        let root = std::env::temp_dir().join(format!("stoa-acp-catalog-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let command = Launch {
            vendor: Vendor::Generic,
            executable: "/bin/sh".into(),
            arguments: vec![
                "-c".into(),
                include_str!("../test-fixtures/native-acp-process.sh").into(),
            ],
            cwd: root.clone(),
            env: ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
            ]),
            thin_host: None,
        };
        let catalog = command.catalog("fixture", false).await.unwrap();
        assert_eq!(catalog["defaultModeId"], "agent");
        assert_eq!(catalog["modes"][1]["id"], "review");
        assert!(
            std::fs::read_to_string(root.join("acp-probe-closed"))
                .unwrap()
                .contains("fixture-acp")
        );
        let sessions = command.list_sessions(false).await.unwrap();
        assert_eq!(sessions[0]["threadId"], "first");
        assert_eq!(sessions[1]["threadId"], "second");
        assert!(sessions[0]["updatedAt"].as_i64() > sessions[1]["updatedAt"].as_i64());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn prompt_and_approval_use_only_the_acp_child_and_the_daemon() {
        let root =
            std::path::PathBuf::from("/tmp").join(format!("stoa-acp-direct-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let pane = PaneId::new();
        let (session, opened, mut events) = AcpLive::open(
            launch(&root).unwrap(),
            pane,
            "fixture",
            root.to_str().unwrap(),
            &json!({}),
            None,
            ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_str().unwrap().into()),
            ]),
        )
        .await
        .unwrap();
        assert_eq!(opened["sessionId"], "fixture-acp");
        // As the Daemon calls it, with its protocol requests.
        let session = crate::agent_runtime::session::LocalSession::Native(
            crate::agent_runtime::session::NativeSession::Acp(session),
        );
        let updated = session.call("protocol", json!([{
            "type":"set_agent_mode_request","agentId":pane,"requestId":"choose-mode","modeId":"review",
        }])).await.unwrap();
        assert_eq!(updated["snapshot"]["agent"]["currentModeId"], "review");
        assert_eq!(
            std::fs::read_to_string(root.join("acp-parent")).unwrap(),
            std::process::id().to_string()
        );
        session
            .call("send", json!([{"text":"local prompt"},"prompt"]))
            .await
            .unwrap();
        let approval = wait_for(&mut events, "permission_requested").await;
        assert_eq!(approval["event"]["request"]["provider"], "fixture");
        assert_eq!(
            approval["event"]["request"]["detail"],
            json!({"type":"shell","command":"printf ok"})
        );
        // A quiet turn can wait for the user beyond the process idle interval.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(2 * 60 * 60)).await;
        tokio::time::resume();
        assert_eq!(
            session.call("activity", json!([])).await.unwrap()["pendingPermissions"],
            1
        );
        let confirmed = session
            .call(
                "protocol",
                json!([{
                    "type":"agent_permission_response","agentId":pane,
                    "requestId":approval["event"]["request"]["id"],
                    "response":{"behavior":"allow","selectedActionId":"allow"},
                }]),
            )
            .await
            .unwrap();
        assert_eq!(
            confirmed["messages"][0]["type"],
            "agent_permission_resolved"
        );
        let finished = wait_for(&mut events, "turn_completed").await;
        assert_eq!(finished["completionText"], "Native ACP answer");
        assert_eq!(
            finished["usage"],
            json!({"contextWindowUsedTokens":1200,"contextWindowMaxTokens":200000,
                "inputTokens":900,"outputTokens":30,"cachedInputTokens":200})
        );
        let cleared = session
            .call(
                "protocol",
                json!([{
                    "type":"clear_agent_attention","agentId":pane,"requestId":"clear",
                }]),
            )
            .await
            .unwrap();
        assert_eq!(cleared["snapshot"]["agent"]["requiresAttention"], false);
        session
            .call("send", json!([{"text":"terminal-probe"},"io"]))
            .await
            .unwrap();
        let outcome = wait_for(&mut events, "turn_completed").await;
        assert_eq!(
            outcome["completionText"],
            "Native ACP file and terminal answer"
        );
        assert_eq!(
            std::fs::read(root.join("acp-test.txt")).unwrap(),
            b"one\r\ntwo\r\nthree"
        );
        assert_eq!(
            session.call("snapshot", json!([])).await.unwrap()["backgroundTasks"],
            json!([])
        );
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn stopping_releases_pending_approvals_and_displays_native_end_reasons() {
        let root = std::env::temp_dir().join(format!("stoa-acp-outcomes-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let (session, _, mut events) = AcpLive::open(
            launch(&root).unwrap(),
            PaneId::new(),
            "fixture",
            root.to_str().unwrap(),
            &json!({}),
            None,
            ShellEnvironment::new(),
        )
        .await
        .unwrap();
        session
            .call(
                "send",
                json!([{"text":"permission-probe"}, "permission-probe"]),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "permission_requested" {
                    return;
                }
            }
            panic!("missing permission request");
        })
        .await
        .unwrap();
        session.call("interrupt", json!([])).await.unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            let mut canceled_tool = false;
            while let Some(packet) = events.recv().await {
                let event = &packet["event"];
                assert_ne!(
                    event["type"], "permission_requested",
                    "unexpected late permission"
                );
                canceled_tool |= event["item"]["callId"] == "allow-test"
                    && event["item"]["status"] == "canceled";
                if event["type"] == "turn_canceled" {
                    assert_eq!(event["reason"], "user");
                    assert!(canceled_tool);
                    return;
                }
            }
            panic!("agent did not acknowledge cancellation");
        })
        .await
        .unwrap();
        let activity = session.call("activity", json!([])).await.unwrap();
        assert_eq!(activity["pendingPermissions"], 0);
        assert_eq!(activity["running"], false);

        for reason in ["max_tokens", "max_turn_requests", "refusal", "error"] {
            session
                .call(
                    "send",
                    json!([{"text":format!("outcome-probe-{reason}")}, reason]),
                )
                .await
                .unwrap();
            let end = tokio::time::timeout(Duration::from_secs(4), async {
                loop {
                    let packet = events.recv().await.unwrap();
                    if matches!(
                        packet["event"]["type"].as_str(),
                        Some("turn_completed" | "turn_failed" | "turn_canceled")
                    ) {
                        break packet;
                    }
                }
            })
            .await
            .unwrap();
            if reason == "error" {
                assert_eq!(end["event"]["type"], "turn_failed");
                assert_eq!(end["row"]["item"]["message"], "Native ACP turn error");
            } else {
                assert_eq!(end["event"]["type"], "turn_canceled");
                assert_eq!(end["event"]["reason"], reason);
                assert_eq!(
                    end["row"]["item"]["messageText"]["kind"],
                    format!("acp.stop.{reason}")
                );
            }
        }
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        let rows = snapshot["timeline"]["rows"].as_array().unwrap();
        assert!(rows.iter().all(|row| row["item"]["type"] != "turn_outcome"));
        assert_eq!(
            rows.last().unwrap()["item"]["message"],
            "Native ACP turn error"
        );
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn tool_updates_keep_kind_locations_and_take_the_tool_views() {
        let mut projection = Projection::from_ready("antigravity", &json!({}), Vendor::Antigravity);
        let read = projection.tool_item(&json!({
            "toolCallId":"read","name":"read_file","kind":"other","rawInput":{"Path":"src/main.rs"}
        })).unwrap();
        assert_eq!(
            read["metadata"],
            json!({"acpKind":"read","acpPaths":["src/main.rs"]})
        );
        let updated = projection.tool_item(&json!({
            "toolCallId":"read", "locations":[{"path":"src/lib.rs"}], "rawOutput":"source","status":"completed"
        })).unwrap();
        assert_eq!(
            updated["metadata"],
            json!({"acpKind":"read","acpPaths":["src/lib.rs"]})
        );
        assert_eq!(
            updated["detail"],
            json!({"type":"read","filePath":"src/lib.rs","content":"source"})
        );
        let run = projection
            .tool_item(&json!({"toolCallId":"run","kind":"execute","status":"in_progress"}))
            .unwrap();
        assert_eq!(run["metadata"]["acpKind"], "execute");
        assert_eq!(run["detail"]["type"], "unknown");
        // agy's completed edit carries an empty raw output beside the diff it made.
        projection.tool_item(&json!({"toolCallId":"edit","name":"edit_file","kind":"edit",
            "status":"in_progress","rawInput":{"Path":"/w/calc.py","Target":"a","Replacement":"b"}}));
        let edited = projection
            .tool_item(
                &json!({"toolCallId":"edit","status":"completed","rawOutput":{},
            "content":[{"type":"diff","path":"/w/calc.py","oldText":"a\n","newText":"b\n"}]}),
            )
            .unwrap();
        assert_eq!(
            edited["detail"],
            json!({"type":"edit","filePath":"/w/calc.py","oldString":"a\n","newString":"b\n"})
        );
        let steps = projection.tool_item(&json!({"toolCallId":"steps","name":"update_steps",
            "kind":"other","status":"completed","title":"Run update_steps",
            "rawInput":{"steps":[{"status":"done","title":"Read"},{"status":"pending","title":"Edit"}]}})).unwrap();
        assert_eq!(
            steps,
            json!({"type":"todo","items":[
                {"text":"Read","completed":true,"status":"completed"},
                {"text":"Edit","completed":false,"status":"pending"},
            ]})
        );
    }

    #[tokio::test]
    async fn a_prompt_sent_while_one_runs_steers_the_running_turn() {
        let root = std::env::temp_dir().join(format!("stoa-acp-steer-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let (session, _, mut events) = AcpLive::open(
            launch(&root).unwrap(),
            PaneId::new(),
            "fixture",
            root.to_str().unwrap(),
            &json!({}),
            None,
            ShellEnvironment::new(),
        )
        .await
        .unwrap();
        let started = session
            .call("send", json!([{"text":"steer-first"},"first"]))
            .await
            .unwrap();
        let interrupted = session
            .call("send", json!([{"text":"other"},"other","interrupt"]))
            .await;
        assert!(interrupted.is_err());
        let steered = session
            .call("send", json!([{"text":"steer-second"},"second","steer"]))
            .await
            .unwrap();
        assert_eq!(steered["disposition"], "steered");
        assert_eq!(steered["turnId"], started["turnId"]);
        let mut ends = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(envelope) = events.recv().await {
                let event = &envelope["event"];
                if event["type"] == "turn_completed" {
                    ends.push(event["turnId"].clone());
                    assert_eq!(envelope["completionText"], "STEERED");
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(ends, vec![started["turnId"].clone()]);
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        let prompts = snapshot["timeline"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["item"]["type"] == "user_message")
            .map(|row| (row["turnId"].clone(), row["item"]["text"].clone()))
            .collect::<Vec<_>>();
        assert_eq!(
            prompts,
            vec![
                (started["turnId"].clone(), json!("steer-first")),
                (started["turnId"].clone(), json!("steer-second")),
            ]
        );
        session.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn a_live_reply_after_a_background_command_has_attention_without_a_turn() {
        let root = std::env::temp_dir().join(format!("stoa-acp-followup-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let (session, _, mut events) = AcpLive::open(
            launch(&root).unwrap(),
            PaneId::new(),
            "fixture",
            root.to_str().unwrap(),
            &json!({}),
            None,
            ShellEnvironment::new(),
        )
        .await
        .unwrap();
        session
            .call("send", json!([{"text":"background-probe"},"test"]))
            .await
            .unwrap();
        let mut replies = Vec::new();
        let mut prompt_turn = None;
        let mut followup_turns = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(envelope) = events.recv().await {
                let event = &envelope["event"];
                if event["type"] == "turn_completed" {
                    assert!(prompt_turn.is_none());
                    prompt_turn = event["turnId"].as_str().map(str::to_owned);
                    assert_eq!(envelope["completionText"], "STARTED");
                    assert_eq!(envelope["backgroundTasks"][0]["description"], "sleep 12");
                } else if let Some(prompt_turn) = prompt_turn.as_deref() {
                    assert_ne!(event["type"], "turn_started");
                    assert_eq!(envelope["activeTurns"], json!([]));
                    assert_eq!(envelope["lifecycle"], "idle");
                    if envelope["attention"].is_object() {
                        assert_eq!(envelope["attention"]["reason"], "response");
                        assert!(envelope["attention"]["turnId"].is_null());
                        let turn = event["turnId"]
                            .as_str()
                            .expect("follow-up reply carries its own timeline turn ID");
                        assert_ne!(turn, prompt_turn);
                        followup_turns.push(turn.to_owned());
                        assert_eq!(envelope["backgroundTasks"], json!([]));
                        replies.push(envelope["attention"]["notification"]["body"].clone());
                    }
                    if event["item"]["text"] == "." {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(replies, vec![json!("FINISHED"), json!("second")]);
        assert_eq!(followup_turns.len(), 2);
        assert_ne!(followup_turns[0], followup_turns[1]);

        let prompt_turn = prompt_turn.expect("completed prompt turn");
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        let rows = snapshot["timeline"]["rows"].as_array().unwrap();
        let bg_calls: Vec<_> = rows
            .iter()
            .filter(|row| row["item"]["type"] == "tool_call" && row["item"]["callId"] == "bg")
            .collect();
        assert_eq!(bg_calls.len(), 1);
        assert_eq!(bg_calls[0]["turnId"], prompt_turn);
        assert_eq!(bg_calls[0]["item"]["status"], "completed");

        let summary: Vec<_> = rows
            .iter()
            .map(|row| {
                (
                    row["turnId"].as_str().unwrap_or_default().to_owned(),
                    row["item"]["type"].as_str().unwrap_or_default().to_owned(),
                    row["item"]["text"].as_str().unwrap_or_default().to_owned(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    prompt_turn.clone(),
                    "user_message".into(),
                    "background-probe".into()
                ),
                (prompt_turn.clone(), "tool_call".into(), "".into()),
                (
                    prompt_turn.clone(),
                    "assistant_message".into(),
                    "STARTED".into()
                ),
                (
                    followup_turns[0].clone(),
                    "reasoning".into(),
                    "thinking".into()
                ),
                (
                    followup_turns[0].clone(),
                    "assistant_message".into(),
                    "FINISHED!".into()
                ),
                (
                    followup_turns[1].clone(),
                    "assistant_message".into(),
                    "second.".into()
                ),
            ]
        );
        assert_eq!(rows[5]["item"]["messageId"], "two");
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn detached_background_command_updates_its_origin_turn_during_a_later_prompt() {
        let root = std::env::temp_dir().join(format!("stoa-acp-overlap-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let (session, _, mut events) = AcpLive::open(
            launch(&root).unwrap(),
            PaneId::new(),
            "fixture",
            root.to_str().unwrap(),
            &json!({}),
            None,
            ShellEnvironment::new(),
        )
        .await
        .unwrap();
        session
            .call("send", json!([{"text":"background-overlap-start"},"t1"]))
            .await
            .unwrap();
        let first_turn = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(envelope) = events.recv().await {
                if envelope["event"]["type"] == "turn_completed" {
                    assert_eq!(envelope["backgroundTasks"][0]["description"], "sleep 30");
                    return envelope["event"]["turnId"].as_str().unwrap().to_owned();
                }
            }
            panic!("missing first turn_completed");
        })
        .await
        .unwrap();

        session
            .call("send", json!([{"text":"background-overlap-next"},"t2"]))
            .await
            .unwrap();
        let mut second_turn = None;
        let mut late_turns = Vec::new();
        let mut late_bodies = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(envelope) = events.recv().await {
                let event = &envelope["event"];
                if event["type"] == "turn_completed" {
                    second_turn = event["turnId"].as_str().map(str::to_owned);
                    assert_eq!(envelope["backgroundTasks"], json!([]));
                } else if second_turn.is_some() && envelope["attention"].is_object() {
                    assert_eq!(envelope["attention"]["reason"], "response");
                    late_turns.push(event["turnId"].as_str().unwrap().to_owned());
                    late_bodies.push(envelope["attention"]["notification"]["body"].clone());
                    if late_bodies.len() == 2 {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();

        let second_turn = second_turn.expect("second prompt turn");
        assert_ne!(first_turn, second_turn);
        assert_eq!(late_bodies, vec![json!("LATE 1"), json!("LATE 2")]);
        assert_ne!(late_turns[0], second_turn);
        assert_ne!(late_turns[1], second_turn);
        assert_ne!(late_turns[0], late_turns[1]);

        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        let rows = snapshot["timeline"]["rows"].as_array().unwrap();
        let bg_calls: Vec<_> = rows
            .iter()
            .filter(|row| {
                row["item"]["type"] == "tool_call" && row["item"]["callId"] == "bg-overlap"
            })
            .collect();
        assert_eq!(bg_calls.len(), 1);
        assert_eq!(bg_calls[0]["turnId"], first_turn);
        assert_eq!(bg_calls[0]["item"]["status"], "completed");

        let summary: Vec<_> = rows
            .iter()
            .map(|row| {
                (
                    row["turnId"].as_str().unwrap_or_default().to_owned(),
                    row["item"]["type"].as_str().unwrap_or_default().to_owned(),
                    row["item"]["text"].as_str().unwrap_or_default().to_owned(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    first_turn.clone(),
                    "user_message".into(),
                    "background-overlap-start".into()
                ),
                (first_turn.clone(), "tool_call".into(), "".into()),
                (
                    first_turn.clone(),
                    "assistant_message".into(),
                    "FIRST".into()
                ),
                (
                    second_turn.clone(),
                    "user_message".into(),
                    "background-overlap-next".into()
                ),
                (
                    second_turn.clone(),
                    "assistant_message".into(),
                    "SECOND".into()
                ),
                (
                    late_turns[0].clone(),
                    "reasoning".into(),
                    "late thought 1".into()
                ),
                (
                    late_turns[0].clone(),
                    "assistant_message".into(),
                    "LATE 1".into()
                ),
                (
                    late_turns[1].clone(),
                    "reasoning".into(),
                    "late thought 2".into()
                ),
                (
                    late_turns[1].clone(),
                    "assistant_message".into(),
                    "LATE 2".into()
                ),
            ]
        );
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    async fn wait_for(events: &mut mpsc::Receiver<Value>, kind: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let envelope = events.recv().await.unwrap();
                assert!(envelope["disconnected"].is_null(), "{envelope}");
                if envelope["event"]["type"] == kind {
                    return envelope;
                }
            }
        })
        .await
        .unwrap()
    }

    #[test]
    fn configured_auto_approval_keeps_the_agent_chooser_open() {
        let once = json!({"kind":"allow_once","optionId":"once"});
        let always = json!({"kind":"allow_always","optionId":"always"});
        assert_eq!(
            automatic_approval(&[always.clone(), once.clone()]),
            Some("once")
        );
        assert_eq!(
            automatic_approval(&[once, json!({"kind":"allow_once","optionId":"another"})]),
            None
        );
    }

    #[tokio::test]
    async fn released_acp_sessions_read_history_and_prepare_without_repeating_it() {
        let root =
            std::path::PathBuf::from("/tmp").join(format!("stoa-acp-release-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let launch = Launch {
            vendor: Vendor::Generic,
            executable: "/bin/sh".into(),
            arguments: vec![
                "-c".into(),
                include_str!("../test-fixtures/native-acp-process.sh").into(),
            ],
            cwd: root.clone(),
            env: ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_str().unwrap().into()),
            ]),
            thin_host: None,
        };
        let (session, initial, _events) = AcpLive::open_local(
            launch,
            PaneId::new(),
            "fixture",
            &json!({}),
            Some("fixture-acp"),
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            initial["timeline"]["rows"][1]["item"]["text"],
            "previous reply"
        );
        assert_eq!(
            session.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        assert_eq!(session.call("prepare", json!([])).await.unwrap(), true);
        let current = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(current["timeline"], initial["timeline"]);
        assert_eq!(session.call("releaseIdle", json!([])).await.unwrap(), true);
        assert_eq!(
            session.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn antigravity_reads_and_applies_saved_settings_and_reports_save_capability() {
        let root = std::env::temp_dir().join(format!("stoa-agy-acp-{}", Uuid::new_v4()));
        let settings_dir = root.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&settings_dir).unwrap();
        std::fs::write(
            settings_dir.join("settings.json"),
            br#"{"model":"Claude Opus 5.5 (High)","agentMode":"auto"}"#,
        )
        .unwrap();

        let make_launch = |extra_env: &[(&str, &str)]| {
            let mut env = ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
            ]);
            for (k, v) in extra_env {
                env.insert((*k).into(), (*v).into());
            }
            Launch {
                vendor: Vendor::Antigravity,
                executable: "/bin/sh".into(),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                cwd: root.clone(),
                env,
                thin_host: None,
            }
        };

        // Draft catalog reflects saved model, effort, mode and supportsNativeSettings.
        let catalog = make_launch(&[])
            .catalog("antigravity", false)
            .await
            .unwrap();
        assert_eq!(catalog["supportsNativeSettings"], true);
        assert_eq!(catalog["defaultModeId"], "auto");
        assert_eq!(catalog["models"][1]["id"], "claude-opus-5-5");
        assert_eq!(catalog["models"][1]["isDefault"], true);
        assert_eq!(catalog["models"][1]["defaultThinkingOptionId"], "high");
        assert!(catalog["models"][2].get("thinkingOptions").is_none());

        // Generic ACP catalog advertises supportsNativeSettings = false.
        let generic = Launch {
            vendor: Vendor::Generic,
            executable: "/bin/sh".into(),
            arguments: vec![
                "-c".into(),
                include_str!("../test-fixtures/native-acp-process.sh").into(),
            ],
            cwd: root.clone(),
            env: ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
            ]),
            thin_host: None,
        }
        .catalog("fixture", false)
        .await
        .unwrap();
        assert_eq!(generic["supportsNativeSettings"], false);

        // Brand-new Antigravity session applies saved settings automatically.
        let (session, state, _events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(
            state["agent"]["capabilities"]["supportsNativeSettings"],
            true
        );
        assert_eq!(state["agent"]["currentModeId"], "auto");
        assert_eq!(state["agent"]["model"], "claude-opus-5-5");
        assert_eq!(state["agent"]["thinkingOptionId"], "high");

        // Switching to Orchestrator clears thinkingOptionId in live state.
        let switched = session
            .call(
                "configure",
                json!([{"model": "gemini-pro-orchestrator-neon"}]),
            )
            .await
            .unwrap();
        assert_eq!(switched["agent"]["model"], "gemini-pro-orchestrator-neon");
        assert!(switched["agent"]["thinkingOptionId"].is_null());
        session.close().await;

        // Resumed session without explicit choices applies saved settings.json defaults,
        // matching terminal `agy --resume` since `agy acp` returns hardcoded defaults on load.
        let _ = std::fs::remove_file(root.join("agy-config-changes"));
        let (resumed, resumed_state, _events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            Some("fixture-acp"),
            false,
        )
        .await
        .unwrap();
        assert_eq!(resumed_state["agent"]["currentModeId"], "auto");
        assert_eq!(resumed_state["agent"]["model"], "claude-opus-5-5");
        assert_eq!(resumed_state["agent"]["thinkingOptionId"], "high");
        assert!(root.join("agy-config-changes").exists());
        resumed.close().await;

        // Resumed session with explicit per-Pane settings keeps them over settings.json.
        let _ = std::fs::remove_file(root.join("agy-config-changes"));
        let (explicit, explicit_state, _events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({"modeId": "plan", "model": "gemini-4-neon", "thinkingOptionId": "xhigh"}),
            Some("fixture-acp"),
            false,
        )
        .await
        .unwrap();
        assert_eq!(explicit_state["agent"]["currentModeId"], "plan");
        assert_eq!(explicit_state["agent"]["model"], "gemini-4-neon");
        assert_eq!(explicit_state["agent"]["thinkingOptionId"], "xhigh");
        explicit.close().await;

        // Unavailable saved mode falls back gracefully instead of failing open.
        let (fallback, fallback_state, _events) = AcpLive::open_local(
            make_launch(&[("STOA_AGY_REJECT_MODE", "auto")]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(fallback_state["agent"]["currentModeId"], "default");
        assert_eq!(fallback_state["agent"]["model"], "claude-opus-5-5");
        assert_eq!(fallback_state["agent"]["thinkingOptionId"], "high");
        fallback.close().await;

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn antigravity_released_resume_preserves_explicit_and_saved_settings_and_applies_on_prepare()
     {
        let root = std::env::temp_dir().join(format!("stoa-agy-released-{}", Uuid::new_v4()));
        let settings_dir = root.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&settings_dir).unwrap();
        std::fs::write(
            settings_dir.join("settings.json"),
            br#"{"model":"Claude Opus 5.5 (High)","agentMode":"auto"}"#,
        )
        .unwrap();

        let make_launch = |extra_env: &[(&str, &str)]| {
            let mut env = ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
            ]);
            for (k, v) in extra_env {
                env.insert((*k).into(), (*v).into());
            }
            Launch {
                vendor: Vendor::Antigravity,
                executable: "/bin/sh".into(),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                cwd: root.clone(),
                env,
                thin_host: None,
            }
        };

        // 1. Released reopen with explicit settings must NOT revert snapshot to session/load
        //    defaults (high/default) and must apply them when prepare() spawns agy acp.
        let _ = std::fs::remove_file(root.join("agy-config-changes"));
        let (session, initial, _events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({"modeId": "plan", "model": "gemini-4-neon", "thinkingOptionId": "xhigh"}),
            Some("fixture-acp"),
            true,
        )
        .await
        .unwrap();
        assert_eq!(initial["agent"]["currentModeId"], "plan");
        assert_eq!(initial["agent"]["model"], "gemini-4-neon");
        assert_eq!(initial["agent"]["thinkingOptionId"], "xhigh");
        assert_eq!(
            session.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        assert!(!root.join("agy-config-changes").exists());

        assert_eq!(session.call("prepare", json!([])).await.unwrap(), true);
        let prepared = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(prepared["agent"]["currentModeId"], "plan");
        assert_eq!(prepared["agent"]["model"], "gemini-4-neon");
        assert_eq!(prepared["agent"]["thinkingOptionId"], "xhigh");
        let applied = std::fs::read_to_string(root.join("agy-config-changes")).unwrap();
        assert!(applied.contains("mode=plan\n"), "{applied}");
        assert!(applied.contains("thought_level=xhigh\n"), "{applied}");
        session.close().await;

        // 2. Released reopen with fixed-effort explicit model clears thinkingOptionId instead of
        //    leaving session/load's default "high".
        let (orchestrator, orch_initial, _events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({"model": "gemini-pro-orchestrator-neon", "modeId": "plan"}),
            Some("fixture-acp"),
            true,
        )
        .await
        .unwrap();
        assert_eq!(orch_initial["agent"]["currentModeId"], "plan");
        assert_eq!(
            orch_initial["agent"]["model"],
            "gemini-pro-orchestrator-neon"
        );
        assert!(orch_initial["agent"]["thinkingOptionId"].is_null());
        assert_eq!(orchestrator.call("prepare", json!([])).await.unwrap(), true);
        let orch_prepared = orchestrator.call("snapshot", json!([])).await.unwrap();
        assert_eq!(
            orch_prepared["agent"]["model"],
            "gemini-pro-orchestrator-neon"
        );
        assert!(orch_prepared["agent"]["thinkingOptionId"].is_null());
        orchestrator.close().await;

        // 3. Released reopen with empty launch settings reflects settings.json in snapshot and
        //    applies settings.json when prepare() spawns agy acp.
        let _ = std::fs::remove_file(root.join("agy-config-changes"));
        let (saved_only, saved_initial, _events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            Some("fixture-acp"),
            true,
        )
        .await
        .unwrap();
        assert_eq!(saved_initial["agent"]["currentModeId"], "auto");
        assert_eq!(saved_initial["agent"]["model"], "claude-opus-5-5");
        assert_eq!(saved_initial["agent"]["thinkingOptionId"], "high");
        assert_eq!(
            saved_only.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        assert!(!root.join("agy-config-changes").exists());

        assert_eq!(saved_only.call("prepare", json!([])).await.unwrap(), true);
        let saved_prepared = saved_only.call("snapshot", json!([])).await.unwrap();
        assert_eq!(saved_prepared["agent"]["currentModeId"], "auto");
        assert_eq!(saved_prepared["agent"]["model"], "claude-opus-5-5");
        assert_eq!(saved_prepared["agent"]["thinkingOptionId"], "high");
        let applied = std::fs::read_to_string(root.join("agy-config-changes")).unwrap();
        assert!(applied.contains("mode=auto\n"), "{applied}");
        assert!(applied.contains("model=claude-opus-5-5\n"), "{applied}");
        assert!(applied.contains("thought_level=high\n"), "{applied}");
        saved_only.close().await;

        // 4. Released reopen with unavailable saved mode falls back cleanly on prepare() and
        //    reports the actual mode agy acp settled on.
        let (fallback, fallback_initial, _events) = AcpLive::open_local(
            make_launch(&[("STOA_AGY_REJECT_MODE", "auto")]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            Some("fixture-acp"),
            true,
        )
        .await
        .unwrap();
        assert_eq!(fallback_initial["agent"]["currentModeId"], "auto");
        assert_eq!(fallback.call("prepare", json!([])).await.unwrap(), true);
        let fallback_prepared = fallback.call("snapshot", json!([])).await.unwrap();
        assert_eq!(fallback_prepared["agent"]["currentModeId"], "default");
        assert_eq!(fallback_prepared["agent"]["model"], "claude-opus-5-5");
        assert_eq!(fallback_prepared["agent"]["thinkingOptionId"], "high");
        fallback.close().await;

        // 5. Partial explicit settings merge with settings.json and emit a single converged state
        //    event on prepare() without flashing the saved model's default effort.
        let (partial, partial_initial, mut partial_events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({"thinkingOptionId": "low"}),
            Some("fixture-acp"),
            true,
        )
        .await
        .unwrap();
        assert_eq!(partial_initial["agent"]["currentModeId"], "auto");
        assert_eq!(partial_initial["agent"]["model"], "claude-opus-5-5");
        assert_eq!(partial_initial["agent"]["thinkingOptionId"], "low");
        assert_eq!(partial.call("prepare", json!([])).await.unwrap(), true);
        let mut emitted = Vec::new();
        while let Ok(envelope) = partial_events.try_recv() {
            emitted.push(envelope);
        }
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["agent"]["currentModeId"], "auto");
        assert_eq!(emitted[0]["agent"]["model"], "claude-opus-5-5");
        assert_eq!(emitted[0]["agent"]["thinkingOptionId"], "low");
        partial.close().await;

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn antigravity_reads_live_and_replayed_sent_images_from_native_transcript() {
        use base64::Engine as _;
        let root = std::env::temp_dir().join(format!("stoa-agy-img-live-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let session_id = Uuid::now_v7().to_string();

        let make_launch = |extra_env: &[(&str, &str)]| {
            let mut env = ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
                ("STOA_ACP_SESSION_ID".into(), session_id.clone()),
            ]);
            for (k, v) in extra_env {
                env.insert((*k).into(), (*v).into());
            }
            Launch {
                vendor: Vendor::Antigravity,
                executable: "/bin/sh".into(),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                cwd: root.clone(),
                env,
                thin_host: None,
            }
        };

        let (session, _state, mut events) = AcpLive::open_local(
            make_launch(&[]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();

        let catalog = session.call("catalog", json!([])).await.unwrap();
        assert_eq!(catalog["imageMimeTypes"], json!(ACP_IMAGE_MIME_TYPES));

        // agy's terminal-only commands are not handed to its model as words.
        let refused = session
            .call("send", json!([{"text":"/rewind 3"},"client-rewind"]))
            .await
            .unwrap_err();
        assert!(refused.to_string().contains("/rewind"));
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(snapshot["timeline"]["rows"], json!([]));

        // 1. Live prompt with image records images on user_message and resolves messageImage.
        session
            .call(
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
        tokio::time::timeout(Duration::from_secs(4), async {
            let mut saw_user_image = false;
            while let Some(envelope) = events.recv().await {
                if envelope["event"]["item"]["type"] == "user_message" {
                    assert_eq!(
                        envelope["event"]["item"]["images"],
                        json!([{"mimeType": "image/png"}])
                    );
                    saw_user_image = true;
                }
                if envelope["event"]["type"] == "turn_completed" {
                    assert!(saw_user_image);
                    return;
                }
            }
            panic!("missing turn_completed for first image prompt");
        })
        .await
        .unwrap();

        let live_image = session
            .call("messageImage", json!(["client-img-1", 0]))
            .await
            .unwrap();
        assert_eq!(live_image["mimeType"], "image/png");
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(live_image["data"].as_str().unwrap())
                .unwrap(),
            b"LIVE_PNG"
        );

        // 2. Requesting messageImage while the turn is still writing transcript.jsonl waits
        //    without blocking the session loop.
        session
            .call(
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
        let delayed_image = session
            .call("messageImage", json!(["client-img-2", 0]))
            .await
            .unwrap();
        assert_eq!(delayed_image["mimeType"], "image/png");
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(delayed_image["data"].as_str().unwrap())
                .unwrap(),
            b"DELAYED_PNG"
        );
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(envelope) = events.recv().await {
                if envelope["event"]["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed for delayed image prompt");
        })
        .await
        .unwrap();
        // agy compacts without a word over ACP; the checkpoint its transcript records is a line.
        session
            .call("send", json!([{"text":"compact-probe"},"client-compact"]))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            let mut compacted = false;
            while let Some(envelope) = events.recv().await {
                if envelope["event"]["item"]["type"] == "compaction" {
                    assert_eq!(
                        envelope["event"]["item"],
                        json!({"type":"compaction","status":"completed","trigger":"auto","preTokens":1000})
                    );
                    compacted = true;
                }
                if envelope["event"]["type"] == "turn_completed" {
                    assert!(compacted);
                    return;
                }
            }
            panic!("missing turn_completed for compaction prompt");
        })
        .await
        .unwrap();
        session.close().await;

        // 3. Replaying via session/load aligns transcript media across skipped image-only turns
        //    and reads images even when the session is idle-released.
        let replay_id = Uuid::now_v7().to_string();
        let brain = root.join(".gemini/antigravity-cli/brain").join(&replay_id);
        let logs = brain.join(".system_generated/logs");
        let uploads = brain.join(".user_uploaded");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::create_dir_all(&uploads).unwrap();
        let skipped_img = uploads.join("uploaded_media_skipped.png");
        let second_img = uploads.join("uploaded_media_second.jpg");
        std::fs::write(&skipped_img, b"SKIPPED").unwrap();
        std::fs::write(&second_img, b"SECOND_JPG").unwrap();
        let transcript = [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "created_at": "2026-12-01T14:31:12Z",
                "content": "<USER_REQUEST>\nfirst prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n"
            }),
            json!({
                "step_index": 5,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n",
                "media": [{"mime_type": "image/png", "uri": skipped_img}]
            }),
            json!({
                "step_index": 12,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "created_at": "2026-12-01T14:35:00Z",
                "content": "<USER_REQUEST>\nsecond prompt with image\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n",
                "media": [{"mime_type": "image/jpeg", "uri": second_img}]
            }),
            json!({"step_index": 13, "type": "PLANNER_RESPONSE", "created_at": "2026-12-01T14:35:04Z",
                "content": "second reply"}),
            json!({"step_index": 14, "type": "CHECKPOINT", "created_at": "2026-12-01T14:36:00Z",
                "input_tokens": 500, "cache_read_tokens": 1500}),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        std::fs::write(logs.join("transcript.jsonl"), format!("{transcript}\n")).unwrap();

        let (replayed, snapshot, _events) = AcpLive::open_local(
            make_launch(&[
                ("STOA_ACP_SESSION_ID", &replay_id),
                ("STOA_ACP_IMAGE_REPLAY", "1"),
            ]),
            PaneId::new(),
            "antigravity",
            &json!({}),
            Some(&replay_id),
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            replayed.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        let rows = snapshot["timeline"]["rows"].as_array().unwrap();
        // Restored rows take the times the transcript's steps record, and its checkpoint a line.
        let restored = rows
            .iter()
            .map(|row| (row["item"]["type"].clone(), row["timestamp"].clone()))
            .collect::<Vec<_>>();
        assert_eq!(
            restored,
            vec![
                (json!("user_message"), json!("2026-12-01T14:31:12.000Z")),
                (
                    json!("assistant_message"),
                    json!("2026-12-01T14:31:12.000Z")
                ),
                (json!("user_message"), json!("2026-12-01T14:35:00.000Z")),
                (
                    json!("assistant_message"),
                    json!("2026-12-01T14:35:04.000Z")
                ),
                (json!("compaction"), json!("2026-12-01T14:36:00.000Z")),
            ]
        );
        assert_eq!(rows[4]["item"]["preTokens"], 2000);
        let user_rows: Vec<_> = rows
            .iter()
            .filter(|row| row["item"]["type"] == "user_message")
            .collect();
        assert_eq!(user_rows.len(), 2);
        assert_eq!(user_rows[0]["item"]["messageId"], "step:0");
        assert!(user_rows[0]["item"].get("images").is_none());
        assert_eq!(user_rows[1]["item"]["messageId"], "step:12");
        assert_eq!(
            user_rows[1]["item"]["images"],
            json!([{"mimeType": "image/jpeg"}])
        );

        let replayed_image = replayed
            .call("messageImage", json!(["step:12", 0]))
            .await
            .unwrap();
        assert_eq!(replayed_image["mimeType"], "image/jpeg");
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(replayed_image["data"].as_str().unwrap())
                .unwrap(),
            b"SECOND_JPG"
        );
        // Reading an image from the native record keeps the idle process released.
        assert_eq!(
            replayed.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        replayed.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn antigravity_subagents_follow_their_records_live_and_on_reopen() {
        let root = std::env::temp_dir().join(format!("stoa-agy-subagent-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let session_id = Uuid::now_v7().to_string();
        let launch = || Launch {
            vendor: Vendor::Antigravity,
            executable: "/bin/sh".into(),
            arguments: vec![
                "-c".into(),
                include_str!("../test-fixtures/native-acp-process.sh").into(),
            ],
            cwd: root.clone(),
            env: ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
                ("STOA_ACP_SESSION_ID".into(), session_id.clone()),
            ]),
            thin_host: None,
        };
        let child = "497bab18-6a9e-4885-9a44-14678bebdb3d";
        let (session, state, mut events) = AcpLive::open_local(
            launch(),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(state["workspaceFeatures"]["providerSubagents"], true);
        session
            .call("send", json!([{"text":"subagent-probe"},"client-subagent"]))
            .await
            .unwrap();
        let mut statuses = Vec::new();
        tokio::time::timeout(Duration::from_secs(8), async {
            while let Some(envelope) = events.recv().await {
                if envelope["event"]["item"]["callId"] == "call_sub" {
                    assert_eq!(
                        envelope["event"]["item"]["detail"],
                        json!({"type":"sub_agent","subAgentType":"File Reader",
                            "description":"Read README.md."})
                    );
                }
                if envelope["subagent"]["type"] == "upsert" {
                    let subagent = &envelope["subagent"]["subagent"];
                    assert_eq!(subagent["id"], child);
                    assert_eq!(subagent["toolCallId"], "call_sub");
                    statuses.push(subagent["status"].as_str().unwrap().to_owned());
                }
                // Its transcript is followed as agy writes it, not only when the turn ends.
                if envelope["event"]["item"]["text"] == "Done." {
                    assert_eq!(statuses.last().map(String::as_str), Some("completed"));
                }
                if envelope["event"]["type"] == "turn_completed" {
                    return;
                }
            }
        })
        .await
        .unwrap();
        // The subagent ran while agy kept the turn open and finished before agy answered.
        assert_eq!(statuses, ["running", "completed"]);
        let history = session
            .call("subagentHistory", json!([child, {"limit":0}]))
            .await
            .unwrap();
        let items = history["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["item"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            items[0],
            json!({"type":"user_message","text":"Read README.md."})
        );
        assert_eq!(items[1]["status"], "completed");
        assert_eq!(items[1]["detail"]["content"], "# probe");
        assert_eq!(items[2]["text"], "It says # probe.");
        session.close().await;

        // Reopened, the same subagent comes from its records.
        let (session, state, _events) = AcpLive::open_local(
            launch(),
            PaneId::new(),
            "antigravity",
            &json!({}),
            Some(&session_id),
            false,
        )
        .await
        .unwrap();
        assert_eq!(state["subagents"][0]["status"], "completed");
        assert_eq!(state["subagents"][0]["title"], "File Reader");
        let history = session
            .call("subagentHistory", json!([child, {"limit":0}]))
            .await
            .unwrap();
        assert_eq!(history["rows"].as_array().unwrap().len(), 3);
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn generic_acp_sends_images_to_agent_without_advertising_unreadable_record_images() {
        use base64::Engine as _;
        let root = std::env::temp_dir().join(format!("stoa-acp-img-generic-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let launch = Launch {
            vendor: Vendor::Generic,
            executable: "/bin/sh".into(),
            arguments: vec![
                "-c".into(),
                include_str!("../test-fixtures/native-acp-process.sh").into(),
            ],
            cwd: root.clone(),
            env: ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
            ]),
            thin_host: None,
        };
        let (session, _state, mut events) =
            AcpLive::open_local(launch, PaneId::new(), "fixture", &json!({}), None, false)
                .await
                .unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"GENERIC_PNG");
        session
            .call(
                "send",
                json!([
                    {
                        "text": "image-probe",
                        "images": [{"mimeType": "image/png", "data": encoded}]
                    },
                    "client-generic-1"
                ]),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            let mut saw_user = false;
            while let Some(envelope) = events.recv().await {
                if envelope["event"]["item"]["type"] == "user_message" {
                    assert!(envelope["event"]["item"].get("images").is_none());
                    saw_user = true;
                }
                if envelope["event"]["type"] == "turn_completed" {
                    assert!(saw_user);
                    return;
                }
            }
            panic!("missing turn_completed for generic ACP image prompt");
        })
        .await
        .unwrap();

        // The ACP agent itself still received the image content block in session/prompt.
        let sent_prompt = std::fs::read_to_string(root.join("acp-image-prompts")).unwrap();
        assert!(sent_prompt.contains("\"type\":\"image\""));
        assert!(sent_prompt.contains(&encoded));

        let err = session
            .call("messageImage", json!(["client-generic-1", 0]))
            .await
            .unwrap_err();
        assert!(
            !matches!(err, DaemonError::UnsupportedRequest { .. }),
            "{err}"
        );

        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn acp_elicitation_answers_questions_declines_unsupported_and_marks_chat_fallbacks() {
        let root = std::env::temp_dir().join(format!("stoa-acp-elicit-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let make_launch = |replay_fallback: bool| {
            let mut env = ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("STOA_ACP_VENDOR_FIXTURE".into(), "antigravity".into()),
                ("STOA_ACP_REQUIRE_ELICITATION".into(), "1".into()),
                ("STOA_ACP_SESSION_ID".into(), "agy-elicit-1".into()),
            ]);
            if replay_fallback {
                env.insert("STOA_ACP_FALLBACK_REPLAY".into(), "1".into());
            }
            Launch {
                vendor: Vendor::Antigravity,
                executable: "/bin/sh".into(),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                cwd: root.clone(),
                env,
                thin_host: None,
            }
        };
        let (session, _state, mut events) = AcpLive::open_local(
            make_launch(false),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();

        // 1. Structured ask_question via elicitation/create
        session
            .call(
                "send",
                json!([{"text": "elicitation-question-probe"}, "q-1"]),
            )
            .await
            .unwrap();
        let asked = tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "permission_requested" {
                    return packet["event"]["request"].clone();
                }
            }
            panic!("missing elicitation question request");
        })
        .await
        .unwrap();
        assert_eq!(asked["kind"], "question");
        assert_eq!(asked["name"], "ask_question");
        assert_eq!(asked["input"]["structured"], true);
        let questions = asked["input"]["questions"].as_array().unwrap();
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0]["question"], "Pick scope?");
        assert_eq!(questions[0]["allowOther"], true);
        assert_eq!(questions[1]["multiSelect"], true);

        session
            .call(
                "respond",
                json!([
                    asked["id"],
                    {
                        "behavior": "allow",
                        "updatedInput": {
                            "answers": {
                                "1": "(Recommended) Blackout, gamma 0",
                                "2": "Menu bar, custom note"
                            },
                            "responses": {
                                "q1": {"selected": ["1"]},
                                "q2": {"selected": ["1"], "written": "custom note"}
                            }
                        }
                    }
                ]),
            )
            .await
            .unwrap();

        let mut saw_answered_tool = false;
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                let event = &packet["event"];
                if event["type"] == "timeline"
                    && event["item"]["type"] == "tool_call"
                    && event["item"]["name"] == "ask_question"
                    && event["item"]["detail"]["text"]
                        .as_str()
                        .is_some_and(|text| {
                            text.contains("Answers:") && text.contains("custom note")
                        })
                {
                    saw_answered_tool = true;
                }
                if event["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed after elicitation accept");
        })
        .await
        .unwrap();
        assert!(saw_answered_tool);
        let reply: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("acp-elicitation-answer")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            reply["result"],
            json!({
                "action": "accept",
                "content": {"q1": "1", "q2": ["1"], "q2_other": "custom note"}
            })
        );

        // 2. Dismissing an elicitation question sends action=decline
        session
            .call(
                "send",
                json!([{"text": "elicitation-decline-probe"}, "q-2"]),
            )
            .await
            .unwrap();
        let asked_decline = tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "permission_requested" {
                    return packet["event"]["request"].clone();
                }
            }
            panic!("missing decline elicitation request");
        })
        .await
        .unwrap();
        session
            .call(
                "respond",
                json!([asked_decline["id"], {"behavior": "deny", "message": "Dismissed by user"}]),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed after elicitation decline");
        })
        .await
        .unwrap();
        let decline_reply: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("acp-elicitation-decline")).unwrap(),
        )
        .unwrap();
        assert_eq!(decline_reply["result"], json!({"action": "decline"}));

        // 3. Unsupported elicitation/create (URL mode) surfaces as unsupported request + warning fallback notice
        session
            .call(
                "send",
                json!([{"text": "elicitation-unsupported-probe"}, "q-3"]),
            )
            .await
            .unwrap();
        let unsupported = tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "permission_requested" {
                    return packet["event"]["request"].clone();
                }
            }
            panic!("missing unsupported elicitation card");
        })
        .await
        .unwrap();
        assert_eq!(unsupported["kind"], "unsupported");
        assert_eq!(unsupported["name"], "elicitation/create");
        session
            .call(
                "respond",
                json!([unsupported["id"], {"behavior": "deny", "selectedActionId": "decline"}]),
            )
            .await
            .unwrap();
        let mut saw_unsupported_notice = false;
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                let event = &packet["event"];
                if event["type"] == "timeline"
                    && event["item"]["type"] == "notification"
                    && event["item"]["level"] == "warning"
                    && event["item"]["messageText"]["kind"] == "acp.unsupportedRequestWithReason"
                {
                    saw_unsupported_notice = true;
                }
                if event["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed after unsupported elicitation");
        })
        .await
        .unwrap();
        assert!(saw_unsupported_notice);
        let unsupported_reply: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("acp-elicitation-unsupported")).unwrap(),
        )
        .unwrap();
        assert_eq!(unsupported_reply["result"], json!({"action": "decline"}));

        // 4. Unknown ACP client request surfaces as unsupported card and returns -32601 on decline
        session
            .call("send", json!([{"text": "unknown-request-probe"}, "q-4"]))
            .await
            .unwrap();
        let unknown = tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "permission_requested" {
                    return packet["event"]["request"].clone();
                }
            }
            panic!("missing unknown request card");
        })
        .await
        .unwrap();
        assert_eq!(unknown["kind"], "unsupported");
        assert_eq!(unknown["name"], "custom/dialog");
        session
            .call(
                "respond",
                json!([unknown["id"], {"behavior": "deny", "selectedActionId": "decline"}]),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed after unknown request decline");
        })
        .await
        .unwrap();
        let unknown_reply: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("acp-unknown-request-reply")).unwrap(),
        )
        .unwrap();
        assert_eq!(unknown_reply["error"]["code"], -32601);

        // 5. Live ask_question chat fallback emits a warning notice right before fallback text
        session
            .call("send", json!([{"text": "chat-fallback-probe"}, "q-5"]))
            .await
            .unwrap();
        let mut saw_fallback_notice = false;
        let mut saw_fallback_text_after_notice = false;
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                let event = &packet["event"];
                if event["type"] == "timeline"
                    && event["item"]["type"] == "notification"
                    && event["item"]["level"] == "warning"
                    && event["item"]["messageText"]["kind"] == "acp.questionFallback"
                {
                    saw_fallback_notice = true;
                }
                if event["type"] == "timeline"
                    && event["item"]["type"] == "assistant_message"
                    && event["item"]["text"]
                        .as_str()
                        .is_some_and(|t| t.contains("- [1] Red"))
                {
                    saw_fallback_text_after_notice = saw_fallback_notice;
                }
                if event["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed after chat fallback");
        })
        .await
        .unwrap();
        assert!(saw_fallback_notice);
        assert!(saw_fallback_text_after_notice);
        session.close().await;

        // 6. Replayed ask_question chat fallback on session/load also inserts a fallback warning notice
        let (replayed, replay_snapshot, _events) = AcpLive::open_local(
            make_launch(true),
            PaneId::new(),
            "antigravity",
            &json!({}),
            Some("agy-elicit-1"),
            true,
        )
        .await
        .unwrap();
        let rows = replay_snapshot["timeline"]["rows"].as_array().unwrap();
        let notice_pos = rows.iter().position(|row| {
            row["item"]["type"] == "notification"
                && row["item"]["level"] == "warning"
                && row["item"]["messageText"]["kind"] == "acp.questionFallback"
        });
        let text_pos = rows.iter().position(|row| {
            row["item"]["type"] == "assistant_message"
                && row["item"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("- [1] (Recommended) Blackout only"))
        });
        assert!(notice_pos.is_some());
        assert!(text_pos.is_some());
        assert!(notice_pos.unwrap() < text_pos.unwrap());
        replayed.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    async fn wait_for_turn_complete(events: &mut mpsc::Receiver<Value>) {
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = events.recv().await {
                if packet["event"]["type"] == "turn_completed" {
                    return;
                }
            }
            panic!("missing turn_completed");
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn acp_session_fork_supports_generic_tail_and_antigravity_per_turn() {
        let root = std::env::temp_dir().join(format!("stoa-acp-fork-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let make_launch = |vendor: Vendor, extra_env: &[(&str, &str)]| {
            let mut env = ShellEnvironment::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
            ]);
            for (k, v) in extra_env {
                env.insert((*k).into(), (*v).into());
            }
            Launch {
                executable: "/bin/sh".into(),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                cwd: root.clone(),
                vendor,
                env,
                thin_host: None,
            }
        };

        // 1. ACP agent without sessionCapabilities.fork advertises no nativeSessionFork and refuses fork.
        let (no_fork, no_fork_snap, _events) = AcpLive::open_local(
            make_launch(Vendor::Generic, &[]),
            PaneId::new(),
            "generic-acp",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert!(no_fork_snap["workspaceFeatures"]["nativeSessionFork"].is_null());
        let err = no_fork.call("fork", json!([{}])).await.unwrap_err();
        assert_eq!(
            err.user_message(),
            stoa_protocol::agent_text!("daemonAgents.acp.forkUnsupported").0
        );
        no_fork.close().await;

        // 2. ACP agent with sessionCapabilities.fork but loadSession=false (not resumable) advertises no fork.
        let (non_resumable, nr_snap, _events) = AcpLive::open_local(
            make_launch(
                Vendor::Generic,
                &[("STOA_ACP_FORK", "1"), ("STOA_ACP_LOAD_SESSION", "false")],
            ),
            PaneId::new(),
            "generic-acp",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert!(nr_snap["workspaceFeatures"]["nativeSessionFork"].is_null());
        non_resumable.close().await;

        // 3. Generic ACP agent with sessionCapabilities.fork advertises tail-only fork, forks from the end,
        //    closes the forked copy on the source process, and refuses earlier-turn boundaries.
        let (generic, generic_snap, mut generic_events) = AcpLive::open_local(
            make_launch(
                Vendor::Generic,
                &[("STOA_ACP_FORK", "1"), ("STOA_ACP_MESSAGE_IDS", "1")],
            ),
            PaneId::new(),
            "generic-acp",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(generic_snap["workspaceFeatures"]["nativeSessionFork"], true);
        assert_eq!(
            generic_snap["workspaceFeatures"]["nativeSessionForkTailOnly"],
            true
        );
        generic
            .call("send", json!([{"text": "fork-turn-1"}, "m-1"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut generic_events).await;
        generic
            .call("send", json!([{"text": "fork-turn-2"}, "m-2"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut generic_events).await;

        // Earlier-turn boundary is rejected loudly.
        let earlier_err = generic
            .call("fork", json!([{"boundaryMessageId": "step-1"}]))
            .await
            .unwrap_err();
        assert_eq!(
            earlier_err.user_message(),
            stoa_protocol::agent_text!("daemonAgents.acp.forkAtTurnUnsupported").0
        );

        // Unknown boundary is rejected loudly.
        let missing_err = generic
            .call("fork", json!([{"boundaryMessageId": "missing"}]))
            .await
            .unwrap_err();
        assert_eq!(
            missing_err.user_message(),
            stoa_protocol::agent_text!("daemonAgents.acp.forkEndMissing").0
        );

        // Idle-released session reconnects via prepare() before forking from the end.
        assert_eq!(generic.call("releaseIdle", json!([])).await.unwrap(), true);
        let tail_fork = generic.call("fork", json!([{}])).await.unwrap();
        assert_eq!(tail_fork["sessionId"], "forked-acp-1");
        let fork_reqs = std::fs::read_to_string(root.join("acp-fork-requests")).unwrap();
        let last_req: Value = serde_json::from_str(fork_reqs.lines().last().unwrap()).unwrap();
        assert_eq!(last_req["params"]["sessionId"], "fixture-acp");
        assert!(last_req["params"].get("_meta").is_none());
        let closed = std::fs::read_to_string(root.join("acp-probe-closed")).unwrap();
        assert!(closed.contains("\"sessionId\":\"forked-acp-1\""));
        generic.close().await;

        // 4. Older Antigravity (1.5.27) advertises tail-only fork and refuses earlier-turn boundaries.
        let (agy_old, agy_old_snap, mut agy_old_events) = AcpLive::open_local(
            make_launch(
                Vendor::Antigravity,
                &[
                    ("STOA_ACP_VENDOR_FIXTURE", "antigravity"),
                    ("STOA_ACP_FORK", "1"),
                    ("STOA_ACP_AGENT_VERSION", "1.5.27"),
                    ("STOA_ACP_MESSAGE_IDS", "1"),
                ],
            ),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(agy_old_snap["workspaceFeatures"]["nativeSessionFork"], true);
        assert_eq!(
            agy_old_snap["workspaceFeatures"]["nativeSessionForkTailOnly"],
            true
        );
        agy_old
            .call("send", json!([{"text": "fork-turn-1"}, "o-1"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut agy_old_events).await;
        agy_old
            .call("send", json!([{"text": "fork-turn-2"}, "o-2"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut agy_old_events).await;
        let old_err = agy_old
            .call("fork", json!([{"boundaryMessageId": "step-1"}]))
            .await
            .unwrap_err();
        assert_eq!(
            old_err.user_message(),
            stoa_protocol::agent_text!("daemonAgents.acp.forkAtTurnUnsupported").0
        );
        agy_old.close().await;

        // 5. Antigravity 1.5.28+ advertises full per-turn fork, sends _meta.jetbrains.air.fork for earlier turns,
        //    and forks concurrently while a turn is running.
        let _ = std::fs::remove_file(root.join("acp-fork-requests"));
        let (agy, agy_snap, mut agy_events) = AcpLive::open_local(
            make_launch(
                Vendor::Antigravity,
                &[
                    ("STOA_ACP_VENDOR_FIXTURE", "antigravity"),
                    ("STOA_ACP_FORK", "1"),
                    ("STOA_ACP_AGENT_VERSION", "1.5.28"),
                    ("STOA_ACP_MESSAGE_IDS", "1"),
                ],
            ),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(agy_snap["workspaceFeatures"]["nativeSessionFork"], true);
        assert!(agy_snap["workspaceFeatures"]["nativeSessionForkTailOnly"].is_null());
        agy.call("send", json!([{"text": "fork-turn-1"}, "a-1"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut agy_events).await;
        agy.call("send", json!([{"text": "fork-turn-2"}, "a-2"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut agy_events).await;

        // Per-turn fork at step-1 passes _meta.jetbrains.air.fork.messageId.
        let per_turn = agy
            .call("fork", json!([{"boundaryMessageId": "step-1"}]))
            .await
            .unwrap();
        assert_eq!(per_turn["sessionId"], "forked-acp-1");
        let fork_reqs = std::fs::read_to_string(root.join("acp-fork-requests")).unwrap();
        let req1: Value = serde_json::from_str(fork_reqs.lines().last().unwrap()).unwrap();
        assert_eq!(
            req1["params"]["_meta"],
            json!({"jetbrains": {"air": {"fork": {"messageId": "step-1"}}}})
        );

        // In-flight fork succeeds without _meta while a prompt is still streaming.
        agy.call("send", json!([{"text": "fork-inflight-start"}, "a-3"]))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = agy_events.recv().await {
                if packet["event"]["type"] == "timeline"
                    && packet["event"]["item"]["text"] == "STREAMING"
                {
                    return;
                }
            }
            panic!("missing streaming chunk");
        })
        .await
        .unwrap();
        let inflight = agy.call("fork", json!([{}])).await.unwrap();
        assert_eq!(inflight["sessionId"], "forked-acp-2");
        let after_snap = agy.call("snapshot", json!([])).await.unwrap();
        assert_eq!(after_snap["lifecycle"], "running");
        assert_eq!(after_snap["activeTurns"].as_array().unwrap().len(), 1);
        let fork_reqs = std::fs::read_to_string(root.join("acp-fork-requests")).unwrap();
        let req2: Value = serde_json::from_str(fork_reqs.lines().last().unwrap()).unwrap();
        assert!(req2["params"].get("_meta").is_none());
        agy.close().await;

        // 6. ACP server returning the source sessionId is rejected loudly.
        let (same, _, _) = AcpLive::open_local(
            make_launch(
                Vendor::Generic,
                &[("STOA_ACP_FORK", "1"), ("STOA_ACP_FORK_SAME", "1")],
            ),
            PaneId::new(),
            "generic-acp",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        let same_err = same.call("fork", json!([{}])).await.unwrap_err();
        assert_eq!(
            same_err.user_message(),
            stoa_protocol::agent_text!("daemonAgents.acp.forkSameSession").0
        );
        same.close().await;

        // 7. A refused session/close fails the fork loudly instead of handing off an unclosed copy.
        let (bad_close, _, _) = AcpLive::open_local(
            make_launch(
                Vendor::Generic,
                &[("STOA_ACP_FORK", "1"), ("STOA_ACP_CLOSE_ERROR", "1")],
            ),
            PaneId::new(),
            "generic-acp",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        let close_err = bad_close.call("fork", json!([{}])).await.unwrap_err();
        assert!(close_err.user_message().contains("close refused"));
        bad_close.close().await;

        // 8. Reconnecting an idle-released session after an agy upgrade emits updated workspaceFeatures.
        std::fs::write(root.join("acp-agent-version"), "1.5.27").unwrap();
        let (upgrading, upg_snap, mut upg_events) = AcpLive::open_local(
            make_launch(
                Vendor::Antigravity,
                &[
                    ("STOA_ACP_VENDOR_FIXTURE", "antigravity"),
                    ("STOA_ACP_FORK", "1"),
                    ("STOA_ACP_MESSAGE_IDS", "1"),
                ],
            ),
            PaneId::new(),
            "antigravity",
            &json!({}),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(upg_snap["workspaceFeatures"]["nativeSessionFork"], true);
        assert_eq!(
            upg_snap["workspaceFeatures"]["nativeSessionForkTailOnly"],
            true
        );
        upgrading
            .call("send", json!([{"text": "fork-turn-1"}, "u-1"]))
            .await
            .unwrap();
        wait_for_turn_complete(&mut upg_events).await;
        assert_eq!(
            upgrading.call("releaseIdle", json!([])).await.unwrap(),
            true
        );
        std::fs::write(root.join("acp-agent-version"), "1.5.28").unwrap();
        assert_eq!(upgrading.call("prepare", json!([])).await.unwrap(), true);
        let updated_features = tokio::time::timeout(Duration::from_secs(4), async {
            while let Some(packet) = upg_events.recv().await {
                if let Some(features) = packet.get("workspaceFeatures") {
                    return features.clone();
                }
            }
            panic!("missing workspaceFeatures update after prepare");
        })
        .await
        .unwrap();
        assert_eq!(updated_features["nativeSessionFork"], true);
        assert!(updated_features["nativeSessionForkTailOnly"].is_null());
        upgrading.close().await;

        std::fs::remove_dir_all(root).unwrap();
    }
}
