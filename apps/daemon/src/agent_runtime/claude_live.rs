//! A Claude Code conversation driven by the Host through its native JSON stream.
use super::{
    claude_approvals,
    claude_children::{ClaudeChildren, Stream},
    claude_history,
    claude_messages::{
        TaskNotice, assistant_outcome, command_prompt, compacted_tokens, compaction, interrupted,
        local_output, mcp_warnings, outcome_row, peer_hold, peer_message, prompt_text, turn_retry,
    },
    claude_pipe::{ClaudeClient, ClaudeProcess, Configuration, ProcessEvent},
    claude_tools::is_result,
    claude_unstreamed::{Row, Unstreamed},
    claude_unsupported,
    claude_usage::ClaudeUsage,
    idle::{self, IdleClock},
    live_state::{HistoryRow, LiveState},
    prompt::{Format, Prompt},
    timeline::RecordedOutcome,
};
use crate::{
    agent::ShellEnvironment,
    agent_host::{
        process_client::ThinSessionClient,
        wire::{RawEvent, TempFileSpec, ThinSessionState},
    },
    error::{DaemonError, DaemonResult},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    future,
    path::{Path, PathBuf},
    time::Duration,
};
use stoa_domain::PaneId;
use tokio::{
    sync::{mpsc, oneshot},
    time::Instant,
};
use uuid::Uuid;

type Reply = oneshot::Sender<DaemonResult<Value>>;
/// Claude Code's account of its context window, and the usage revision it was asked at.
type WindowAnswer = (u64, Value);

#[derive(Clone)]
pub(crate) struct ClaudeLive {
    requests: mpsc::Sender<Command>,
}

enum Command {
    Call {
        method: String,
        args: Value,
        reply: Reply,
    },
    Close(oneshot::Sender<()>),
}

struct ToolRequest {
    id: String,
    name: String,
    input: Value,
    tool_call: Option<String>,
    unsupported: Option<UnsupportedRequest>,
    /// The request is a subagent's, whose refusal never stops the turn.
    subagent: bool,
    /// The permission updates "don't ask again" saves, when the request offers it.
    always: Option<Vec<Value>>,
}

#[derive(Clone, Copy)]
enum UnsupportedRequest {
    Elicitation,
    Dialog,
    Unknown,
}

struct Session {
    process: Option<ClaudeProcess>,
    launch: Launch,
    idle: IdleClock,
    state: LiveState,
    events: mpsc::Sender<Value>,
    commands: Value,
    models: Vec<Value>,
    permissions: HashMap<String, ToolRequest>,
    stream: Stream,
    children: ClaudeChildren,
    plan_resume: Option<String>,
    compacting: bool,
    /// Messages a compaction kept, which Claude Code sends again after it though they were shown.
    kept: HashSet<String>,
    seen_prompts: HashSet<String>,
    /// Commands sent while a turn ran, as their events, which Claude Code runs after it.
    queued_commands: HashMap<String, Value>,
    /// The MCP servers that did not connect, as the last `init` reported them.
    mcp: Vec<Value>,
    /// The last prompt sent, as its event, which a `/clear` draws again in the cleared conversation.
    last_prompt: Option<(String, Value)>,
    replacement: Option<Replacement>,
    restart_for_settings: bool,
    title_poll: Option<Instant>,
    manually_named: bool,
    /// The name Claude Code gave the session when it was forked; see `History::fork_title`.
    fork_title: Option<String>,
    /// The model of the conversation's last reply, which Claude Code resumes it with.
    resumed_model: Option<String>,
    usage: ClaudeUsage,
    /// Answers to what the session asked Claude Code about its context window.
    windows: (mpsc::Sender<WindowAnswer>, mpsc::Receiver<WindowAnswer>),
    unstreamed: Unstreamed,
    crons: SessionCrons,
    /// Claude Code began the running turn itself, and nothing says yet what woke it.
    woken: bool,
    began_itself: bool,
    /// Claude Code discarded the conversation and has not named its new session yet.
    cleared: bool,
    /// The running turn showed an answer: words of the assistant's or a command's output.
    replied: bool,
    /// The running turn shows a failed request waiting to be sent again.
    retrying: bool,
    /// The words of a failed request, which the failed turn's error repeats.
    withheld: Vec<Value>,
    withheld_failure: Option<HistoryRow>,
    /// Last `initialize` + `get_settings` reply, persisted in thin Host metadata for reattach.
    ready: Value,
    /// Whether the session had persisted transcript history at the last checkpoint.
    has_history: bool,
    /// Transcript entry UUID corresponding to the last checkpoint.
    history_uuid: Option<String>,
    /// Most recent root-level transcript entry UUID observed live.
    last_transcript_uuid: Option<String>,
    /// Suppresses live event emissions and background window probes while replaying raw logs.
    replaying: bool,
    /// Control request IDs already answered in the raw log during replay.
    answered_controls: HashSet<String>,
}

/// The prompts Claude Code scheduled for itself, which live in its process and end with it. Only
/// its Stop hook lists them; a tool that changes them leaves the count unknown until the next one.
#[derive(Default)]
struct SessionCrons {
    count: usize,
    unknown: bool,
}

impl SessionCrons {
    fn observe(&mut self, frame: &Value) {
        let blocks = frame["message"]["content"].as_array().into_iter().flatten();
        self.unknown |= frame["type"] == "assistant"
            && blocks.into_iter().any(|block| {
                matches!(
                    block["name"].as_str(),
                    Some("CronCreate" | "CronDelete" | "ScheduleWakeup")
                )
            });
    }

    fn stopped(&mut self, input: &Value) {
        self.unknown = false;
        if let Some(crons) = input["session_crons"].as_array() {
            self.count = crons.len();
        }
    }

    fn none(&self) -> bool {
        self.count == 0 && !self.unknown
    }
}

struct Replacement {
    prompt: Prompt,
    reply: Reply,
    deadline: Instant,
}

/// The name Stoa runs Claude Code under (`CLAUDE_CODE_ENTRYPOINT`), as the VS Code extension runs it
/// as `claude-vscode`. Claude Code records it in the session and sends it with its requests, and its
/// `/resume` list leaves out sessions whose name starts with `sdk-`, so a Stoa session is listed there
/// as one started in the terminal is.
pub(crate) const ENTRYPOINT: &str = "stoa";

pub(crate) struct Launch {
    pub executable: PathBuf,
    pub cwd: PathBuf,
    pub env: ShellEnvironment,
    pub settings: Value,
    pub arguments: Vec<String>,
    pub provider: String,
    pub thin_host: Option<ThinSessionClient>,
}

impl Launch {
    async fn copy(
        &self,
        from: &str,
        path: &Path,
        up_to: Option<&str>,
        title: Option<Option<&str>>,
    ) -> DaemonResult<String> {
        let (from, path) = (from.to_owned(), path.to_owned());
        let up_to = up_to.map(str::to_owned);
        let title = title.map(|title| title.map(str::to_owned));
        stoa_text::spawn_blocking(move || {
            let title = match title {
                Some(title) => title,
                None => Some(super::claude_fork::branch_title(&path)?),
            };
            super::claude_fork::fork(&path, &from, up_to.as_deref(), title.as_deref())
        })
        .await
        .map_err(|error| DaemonError::remote(error.to_string()))?
    }

    async fn open(
        &self,
        id: &str,
        resume: bool,
        at: Option<&str>,
    ) -> DaemonResult<(ClaudeProcess, Value)> {
        let mut args = self.arguments.clone();
        let (profile_flags, profile_settings) =
            super::claude_options::arguments(&self.settings, &self.cwd).await?;
        args.extend(profile_flags);
        args.extend(
            [
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--replay-user-messages",
                "--permission-prompt-tool=stdio",
            ]
            .into_iter()
            .map(str::to_owned),
        );
        // Lets a running session switch to Bypass; it does not start one in it.
        if may_bypass(&self.env, &self.arguments) {
            args.push("--allow-dangerously-skip-permissions".into());
        }
        let session_flag = if resume { "resume" } else { "session-id" };
        args.push(format!("--{session_flag}={id}"));
        if let Some(at) = at {
            args.push(format!("--resume-session-at={at}"));
        }
        if let Some(instructions) = self.settings["systemPrompt"]
            .as_str()
            .filter(|value| !value.trim().is_empty())
        {
            args.push(format!("--append-system-prompt={instructions}"));
        }
        // A name is the new session's; Claude Code keeps it in its record, where a later rename
        // replaces it, so a resume does not name the session again.
        let named = (!resume).then_some(("title", "name"));
        for (key, flag) in [
            ("model", "model"),
            ("modeId", "permission-mode"),
            ("thinkingOptionId", "effort"),
        ]
        .into_iter()
        .chain(named)
        {
            if let Some(value) = self.settings[key].as_str().filter(|value| {
                !value.trim().is_empty()
                    && (flag != "effort" || !matches!(*value, "default" | "off"))
            }) {
                let value = if flag == "effort" && value == "ultracode" {
                    "xhigh"
                } else {
                    value
                };
                args.push(format!("--{flag}={value}"));
            }
        }

        let temporary = self
            .env
            .get("TMPDIR")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(std::env::temp_dir);
        let mut configuration = Vec::new();
        let mut temp_files = Vec::new();
        for (kind, argument, settings) in [
            (
                "mcp",
                "mcp-config",
                super::mcp_servers::claude(&self.settings)?,
            ),
            ("settings", "settings", profile_settings),
        ] {
            if let Some(settings) = settings {
                if self.thin_host.is_some() {
                    let path = Configuration::path(&temporary, kind);
                    args.push(format!("--{argument}={}", path.display()));
                    temp_files.push(TempFileSpec {
                        path,
                        content: settings,
                    });
                } else {
                    let options = Configuration::write(&temporary, kind, &settings)?;
                    args.push(format!("--{argument}={}", options.path.display()));
                    configuration.push(options);
                }
            }
        }
        let mut environment = self.env.clone();
        environment.remove("CLAUDECODE");
        environment.insert(
            "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING".into(),
            "true".into(),
        );
        environment.insert("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS".into(), "1".into());
        environment.insert("CLAUDE_CODE_ENTRYPOINT".into(), ENTRYPOINT.into());
        if self.settings["thinkingOptionId"] == "off" {
            environment.insert("MAX_THINKING_TOKENS".into(), "0".into());
        }
        let executable = super::native::executable_for_launch(&self.executable, &environment)?;
        let process = if let Some(host) = self.thin_host.clone() {
            ClaudeProcess::launch_remote(
                host,
                executable.as_ref(),
                &args,
                &self.cwd,
                &environment,
                temp_files,
            )
            .await?
        } else {
            ClaudeProcess::launch(executable.as_ref(), &args, &self.cwd, &environment)?
                .keep_configuration(configuration)
        };
        let mut ready = process
            .client
            .control(
                "initialize",
                json!({"hooks":observing_hooks(),"forwardSubagentText":true,
                    "perTaskStopAffordance":true}),
            )
            .await?;
        read_applied_settings(&process.client, &mut ready).await;
        ready["inheritedFastMode"] = json!(configured_fast_mode(&ready));
        if let Some(fast) = self.settings["providerOptions"]["fast_mode"].as_bool() {
            process
                .client
                .control("apply_flag_settings", json!({"settings":{"fastMode":fast}}))
                .await?;
            read_applied_settings(&process.client, &mut ready).await;
        }
        Ok((process, ready))
    }
}

impl ClaudeLive {
    #[cfg(all(test, unix))]
    pub(super) async fn open(
        executable: &Path,
        pane: PaneId,
        cwd: &Path,
        settings: Value,
        env: &ShellEnvironment,
        resume: Option<&str>,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        Self::open_with(
            Launch {
                executable: executable.into(),
                cwd: cwd.into(),
                settings,
                env: env.clone(),
                arguments: Vec::new(),
                provider: "claude".into(),
                thin_host: None,
            },
            pane,
            resume,
            false,
        )
        .await
    }

    pub(crate) async fn open_with(
        launch: Launch,
        pane: PaneId,
        resume: Option<&str>,
        released: bool,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        if released && resume.is_none() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.noResumeId"
            )));
        }
        let id = resume.map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
        let history = if let Some(session) = resume {
            Some(claude_history::read(&launch.env, &launch.cwd, session).await?)
        } else {
            None
        };
        let (process, ready) = if released {
            (None, Value::Null)
        } else {
            let (process, ready) = launch.open(&id, resume.is_some(), None).await?;
            (Some(process), ready)
        };
        let mut settings = launch.settings.clone();
        if settings["modeId"].is_null()
            && let Some(mode) = native_mode(&ready)
        {
            settings["modeId"] = json!(mode);
        }
        let resumed_model = history.as_ref().and_then(|history| history.model.clone());
        let has_history = history.is_some();
        let history_uuid = history
            .as_ref()
            .and_then(|history| history.last_uuid.clone());
        let plan_resume = settings["modeId"]
            .as_str()
            .filter(|mode| *mode != "plan")
            .map(str::to_owned);
        let mut state = LiveState::new(
            pane,
            &launch.provider,
            id,
            launch.cwd.to_string_lossy().into_owned(),
            &settings,
            json!({
                "supportsStreaming":true,"supportsSessionPersistence":true,"supportsSessionListing":true,
                "supportsReasoningStream":true,"supportsToolInvocations":true,"supportsMcpServers":true,
                "supportsDynamicModes":false,"supportsRewindConversation":true,
                "supportsRewindFiles":true,"supportsRewindBoth":true,"supportsNativeSettings":true,
            }),
            json!({"agentAttention":true,"workspaceFileEditing":true,"fsEntryOps":true,"fsEntryDuplicate":true,
                "providerSubagents":true,"providerSubagentNesting":true,"projectedSubagentTimeline":true,
                "taskStop":true,
                "nativeSessionFork":true}),
        );
        state.catalog(
            claude_modes(),
            vec![fast_mode_control(ready["inheritedFastMode"].as_bool())],
        );
        let mut children = ClaudeChildren::default();
        // A new session started with a name shows it at once.
        let started_named = resume
            .is_none()
            .then(|| launch.settings["title"].as_str())
            .flatten()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_owned);
        let manually_named = started_named.is_some()
            || history
                .as_ref()
                .is_some_and(|history| history.has_custom_title);
        let fork_title = history
            .as_ref()
            .and_then(|history| history.fork_title.clone());
        if let Some(history) = history {
            state.mark_persistent();
            state.put_native_title(history.title);
            state.fill_history(history.rows);
            restore_children(&mut state, &mut children, history.children);
        }
        if let Some(title) = started_named {
            state.put_native_title(Some(title));
        }
        state.put_native_title_named(Some(manually_named));
        let snapshot = state.snapshot();
        let (requests, control) = mpsc::channel(128);
        let (events, receive) = mpsc::channel(1024);
        let models = native_models(&ready, &launch.provider, resumed_model.as_deref());
        let unstreamed = if resume.is_some() {
            Unstreamed::follow(&launch.env, &launch.cwd, state.native_id()).await
        } else {
            Unstreamed::default()
        };
        let worker = Session {
            process,
            launch,
            idle: IdleClock::default(),
            state,
            events,
            commands: ready["response"]["commands"].clone(),
            models,
            permissions: HashMap::new(),
            stream: Stream::default(),
            children,
            plan_resume,
            compacting: false,
            kept: HashSet::new(),
            seen_prompts: HashSet::new(),
            queued_commands: HashMap::new(),
            mcp: Vec::new(),
            last_prompt: None,
            replacement: None,
            restart_for_settings: false,
            title_poll: resume
                .is_some()
                .then(|| Instant::now() + Duration::from_secs(60)),
            manually_named,
            fork_title,
            resumed_model,
            usage: ClaudeUsage::default(),
            windows: mpsc::channel(8),
            unstreamed,
            crons: SessionCrons::default(),
            woken: false,
            began_itself: false,
            cleared: false,
            replied: false,
            retrying: false,
            withheld: Vec::new(),
            withheld_failure: None,
            ready,
            has_history,
            last_transcript_uuid: history_uuid.clone(),
            history_uuid,
            replaying: false,
            answered_controls: HashSet::new(),
        };
        worker.sync_thin_meta(true, true).await;
        worker.ask_window();
        tokio::spawn(worker.run(control));
        Ok((Self { requests }, snapshot, receive))
    }

    pub(crate) async fn reattach_thin(
        mut launch: Launch,
        pane: PaneId,
        host: ThinSessionClient,
        thin: ThinSessionState,
    ) -> DaemonResult<(Self, Value, mpsc::Receiver<Value>)> {
        launch.thin_host = Some(host.clone());
        let meta = &thin.vendor_meta;
        let ready = meta["ready"].clone();
        let mut resumed_model = meta["resumedModel"].as_str().map(str::to_owned);
        let plan_resume = meta["planResume"].as_str().map(str::to_owned);
        let restart_for_settings = meta["restartForSettings"].as_bool().unwrap_or(false);
        let mut manually_named = meta["manuallyNamed"].as_bool().unwrap_or(false);
        let custom_title = meta["title"].as_str().map(str::to_owned);
        let stored_native_title = meta["nativeTitle"].as_str().map(str::to_owned);
        let persistent = meta["persistent"].as_bool().unwrap_or(false);
        let has_history = meta["hasHistory"].as_bool().unwrap_or(persistent);
        let history_uuid = meta["historyUuid"].as_str().map(str::to_owned);
        let saw_peer = meta["sawPeer"].as_bool().unwrap_or(false);
        let rewind_pending = meta["rewindPending"].as_bool().unwrap_or(false);
        let initial_completed_turns = meta["completedTurns"].as_u64().unwrap_or(0);
        let crons = SessionCrons {
            count: meta["crons"]["count"].as_u64().unwrap_or(0) as usize,
            unknown: meta["crons"]["unknown"].as_bool().unwrap_or(false),
        };

        let history = if has_history {
            match claude_history::read_up_to(
                &launch.env,
                &launch.cwd,
                &thin.session_id,
                history_uuid.as_deref(),
            )
            .await
            {
                Ok(history) => Some(history),
                Err(error) if thin.child.is_none() => return Err(error),
                Err(error) => {
                    tracing::warn!(%pane, %error, "Claude transcript checkpoint unreadable during reattach; replaying live log");
                    None
                }
            }
        } else {
            None
        };
        if resumed_model.is_none() {
            resumed_model = history.as_ref().and_then(|h| h.model.clone());
        }
        let mut settings = launch.settings.clone();
        if settings["modeId"].is_null()
            && let Some(mode) = native_mode(&ready)
        {
            settings["modeId"] = json!(mode);
        }
        let mut state = LiveState::new(
            pane,
            &launch.provider,
            thin.session_id.clone(),
            launch.cwd.to_string_lossy().into_owned(),
            &settings,
            json!({
                "supportsStreaming":true,"supportsSessionPersistence":true,"supportsSessionListing":true,
                "supportsReasoningStream":true,"supportsToolInvocations":true,"supportsMcpServers":true,
                "supportsDynamicModes":false,"supportsRewindConversation":true,
                "supportsRewindFiles":true,"supportsRewindBoth":true,"supportsNativeSettings":true,
            }),
            json!({"agentAttention":true,"workspaceFileEditing":true,"fsEntryOps":true,"fsEntryDuplicate":true,
                "providerSubagents":true,"providerSubagentNesting":true,"projectedSubagentTimeline":true,
                "taskStop":true,
                "nativeSessionFork":true}),
        );
        state.catalog(
            claude_modes(),
            vec![fast_mode_control(ready["inheritedFastMode"].as_bool())],
        );
        state.put_title(custom_title);
        state.set_rewind_pending(rewind_pending);
        state.set_completed_turns(initial_completed_turns);
        let mut children = ClaudeChildren::default();
        if persistent || history.is_some() {
            state.mark_persistent();
        }
        let mut fork_title = None;
        if let Some(history) = history {
            // The record says who named the session; it outranks the stored session metadata.
            manually_named = history.has_custom_title;
            fork_title = history.fork_title;
            state.put_native_title(stored_native_title.or(history.title));
            state.fill_history(history.rows);
            restore_children(&mut state, &mut children, history.children);
        } else if stored_native_title.is_some() {
            state.put_native_title(stored_native_title);
        }
        state.put_native_title_named(Some(manually_named));
        let models = native_models(&ready, &launch.provider, resumed_model.as_deref());
        let unstreamed = if persistent || has_history {
            Unstreamed::follow(&launch.env, &launch.cwd, state.native_id()).await
        } else {
            Unstreamed::default()
        };
        let (process, catch_up) = if let Some(child) = thin.child {
            let after = child.checkpoint_seq.max(child.bootstrap_end_seq);
            let (process, catch_up) =
                ClaudeProcess::attach_remote(host, child.process_id, after).await?;
            (Some(process), catch_up)
        } else {
            (None, Vec::new())
        };
        let answered_controls = catch_up
            .iter()
            .filter_map(|record| match &record.event {
                RawEvent::Out { frame } if frame["type"] == "control_response" => {
                    frame["response"]["request_id"].as_str().map(str::to_owned)
                }
                _ => None,
            })
            .collect::<HashSet<_>>();
        let (requests, control) = mpsc::channel(128);
        let (events, receive) = mpsc::channel(1024);
        let mut idle = IdleClock::default();
        idle.set_saw_peer(saw_peer);
        let mut worker = Session {
            process,
            launch,
            idle,
            state,
            events,
            commands: ready["response"]["commands"].clone(),
            models,
            permissions: HashMap::new(),
            stream: Stream::default(),
            children,
            plan_resume,
            compacting: false,
            kept: HashSet::new(),
            seen_prompts: HashSet::new(),
            queued_commands: HashMap::new(),
            mcp: Vec::new(),
            last_prompt: None,
            replacement: None,
            restart_for_settings,
            title_poll: (persistent || has_history)
                .then(|| Instant::now() + Duration::from_secs(60)),
            manually_named,
            fork_title,
            resumed_model,
            usage: ClaudeUsage::default(),
            windows: mpsc::channel(8),
            unstreamed,
            crons,
            woken: false,
            began_itself: false,
            cleared: false,
            replied: false,
            retrying: false,
            withheld: Vec::new(),
            withheld_failure: None,
            ready,
            has_history,
            last_transcript_uuid: history_uuid.clone(),
            history_uuid,
            replaying: true,
            answered_controls,
        };
        for record in catch_up {
            worker.state.set_replay_time(record.timestamp);
            match record.event {
                RawEvent::Out { frame } => {
                    let _ = worker.replay_out(&frame).await;
                }
                RawEvent::In { frame } => {
                    if frame["type"] == "control_response" {
                        continue;
                    }
                    let _ = worker.receive(frame).await;
                }
                RawEvent::Exit(exit) => {
                    let reason = super::exit_reason(exit, super::claude_pipe::ended);
                    let _ = worker.finish_exited_turn(reason).await;
                }
                RawEvent::Oversized { .. }
                | RawEvent::Malformed { .. }
                | RawEvent::TerminalsChanged => {}
            }
        }
        worker.state.end_replay();
        worker.replaying = false;
        worker.answered_controls.clear();
        let replayed_completions = worker
            .state
            .completed_turns()
            .saturating_sub(initial_completed_turns);
        if replayed_completions > 0 {
            worker
                .sync_thin_meta(false, worker.state.turn_id().is_none())
                .await;
        }
        let mut snapshot = worker.state.snapshot();
        if replayed_completions > 0 {
            snapshot["replayedCompletedTurns"] = json!(replayed_completions);
        }
        worker.ask_window();
        tokio::spawn(worker.run(control));
        Ok((Self { requests }, snapshot, receive))
    }

    #[cfg(all(test, unix))]
    pub(super) fn is_alive(&self) -> bool {
        !self.requests.is_closed()
    }

    pub(super) async fn call(&self, method: &str, args: Value) -> DaemonResult<Value> {
        let (reply, wait) = oneshot::channel();
        self.requests
            .send(Command::Call {
                method: method.into(),
                args,
                reply,
            })
            .await
            .map_err(|_| closed())?;
        wait.await.map_err(|_| closed())?
    }

    pub(super) async fn close(&self) {
        let (done, result) = oneshot::channel();
        if self.requests.send(Command::Close(done)).await.is_ok() {
            let _ = result.await;
        }
    }
}

impl Session {
    async fn run(mut self, mut control: mpsc::Receiver<Command>) {
        let reason = loop {
            let deadline = self.idle.deadline(self.process.is_some());
            let replacement = self.replacement.as_ref().map(|prompt| prompt.deadline);
            tokio::select! {
                next = control.recv() => match next {
                    Some(Command::Call { method, args, reply }) => {
                        if method == "send" {
                            self.begin_prompt(&args, reply).await;
                        } else {
                            let result = self.call(&method, &args).await;
                            let _ = reply.send(result);
                        }
                    }
                    Some(Command::Close(done)) => {
                        drop(control);
                        if let Some(process) = self.process.take() { process.close().await; }
                        let _ = done.send(());
                        return;
                    }
                    None => break None,
                },
                next = receive(&mut self.process) => {
                    if let Err(error) = match next {
                        Ok(ProcessEvent::Frame(frame)) => self.receive(frame).await,
                        Ok(ProcessEvent::Exit(reason)) => {
                            if self.withheld_failure.is_some() {
                                let _ = self.finish_exited_turn(reason.clone()).await;
                            }
                            Err(DaemonError::from_message(reason))
                        }
                        Err(error) => Err(error),
                    } { break Some(error); }
                }
                Some(answer) = self.windows.1.recv() => {
                    let (revision, answer) = answer;
                    if self.usage.window(&answer, revision)
                        && let Err(error) = self.report_usage().await
                    {
                        break Some(error);
                    }
                }
                () = idle::wait(replacement) => {
                    if let Some(waiting) = self.replacement.take() {
                        let _ = waiting.reply.send(Err(DaemonError::said(
                            stoa_protocol::agent_text!("daemonAgents.claude.interruptTimeout"),
                        )));
                    }
                }
                () = idle::wait(self.title_poll) => {
                    self.title_poll=Some(Instant::now()+Duration::from_secs(60));
                    if let Some((custom,title))=crate::agent::native_claude::last_title(
                        &self.launch.env,&self.launch.cwd,self.state.native_id(),
                    ).await
                        && let Err(error)=self.native_title(custom,&title).await
                    {
                        break Some(error);
                    }
                }
                () = idle::wait(deadline) => {
                    self.release().await;
                }
            }
        };
        drop(control);
        if let Some(error) = reason {
            let _ = self
                .events
                .try_send(json!({"disconnected":error.user_message()}));
        }
        // On Daemon shutdown (channel closed without explicit Close), keep thin-hosted child alive.
        if self.launch.thin_host.is_none()
            && let Some(process) = self.process.take()
        {
            process.close().await;
        }
    }

    async fn send_event(&self, envelope: Value) -> DaemonResult<()> {
        if self.replaying {
            return Ok(());
        }
        self.events.send(envelope).await.map_err(|_| closed())
    }

    async fn sync_thin_meta(&self, set_bootstrap: bool, set_checkpoint: bool) {
        let Some(host) = self.launch.thin_host.as_ref() else {
            return;
        };
        if self.replaying {
            return;
        }
        let seq = self.process.as_ref().map(ClaudeProcess::last_seq);
        let process_id = self.process.as_ref().and_then(ClaudeProcess::process_id);
        let vendor_meta = json!({
            "ready": self.ready,
            "resumedModel": self.resumed_model,
            "planResume": self.plan_resume,
            "restartForSettings": self.restart_for_settings,
            "manuallyNamed": self.manually_named,
            "title": self.state.title(),
            "nativeTitle": self.state.native_title(),
            "persistent": self.state.persistent(),
            "hasHistory": self.has_history,
            "historyUuid": self.history_uuid,
            "sawPeer": self.idle.saw_peer(),
            "crons": { "count": self.crons.count, "unknown": self.crons.unknown },
            "rewindPending": self.state.rewind_pending(),
            "completedTurns": self.state.completed_turns(),
        });
        let busy = !self.state.can_restart() || self.replacement.is_some();
        let _ = host
            .update_meta(
                Some(self.state.native_id().to_owned()),
                Some(self.launch.settings.clone()),
                Some(vendor_meta),
                Some(busy),
                process_id,
                set_bootstrap.then_some(seq).flatten(),
                set_checkpoint.then_some(seq).flatten(),
            )
            .await;
    }

    async fn replay_out(&mut self, frame: &Value) -> DaemonResult<()> {
        match frame["type"].as_str() {
            Some("user") => {
                let uuid = frame["uuid"].as_str().map(str::to_owned);
                let steer = frame["priority"] == "next";
                if let Some(id) = &uuid {
                    self.seen_prompts.insert(id.clone());
                }
                self.state.set_rewind_pending(false);
                // Only a command goes in while a turn runs without steering it; it waits its turn.
                let queued = !steer && self.state.turn_id().is_some();
                let turn = if queued {
                    String::new()
                } else if !steer || self.state.turn_id().is_none() {
                    let turn = Uuid::new_v4().to_string();
                    self.emit(json!({"type":"turn_started","turnId":turn}))
                        .await?;
                    turn
                } else {
                    self.state.turn_id().unwrap().to_owned()
                };
                let content = &frame["message"]["content"];
                let text = prompt_text(content);
                let text = command_prompt(&text).unwrap_or(text);
                let images = content
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "image")
                    .map(|block| {
                        json!({"mimeType": block["source"]["media_type"].as_str().unwrap_or("image/png")})
                    })
                    .collect::<Vec<_>>();
                let mut item = json!({"type":"user_message","text":text});
                if let Some(id) = &uuid {
                    item["messageId"] = json!(id);
                }
                if !images.is_empty() {
                    item["images"] = json!(images);
                }
                let mut event = json!({"type":"timeline","turnId":turn,"item":item});
                if let Some(id) = &uuid {
                    event["providerMessageId"] = json!(id);
                    if queued {
                        self.queued_commands.insert(id.clone(), event);
                        return Ok(());
                    }
                    self.last_prompt = Some((id.clone(), event.clone()));
                }
                self.emit(event).await?;
            }
            Some("control_response") => {
                let response = &frame["response"];
                if let Some(id) = response["request_id"].as_str()
                    && let Some(request) = self.permissions.remove(id)
                {
                    let inner = &response["response"];
                    let behavior = inner["behavior"].as_str().unwrap_or("deny");
                    if request.name == "ExitPlanMode" && request.input["plan"].is_string() {
                        let tool = json!({"name":request.name,"input":request.input,"id":request.tool_call.as_deref().unwrap_or(id)});
                        let row = tool_row(&tool, "completed", Value::Null, behavior != "allow");
                        self.add(row).await?;
                    }
                    self.emit(json!({
                        "type": "permission_resolved",
                        "requestId": id,
                        "resolution": { "behavior": behavior }
                    }))
                    .await?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn client(&self) -> DaemonResult<&ClaudeClient> {
        self.process
            .as_ref()
            .map(|process| &process.client)
            .ok_or_else(closed)
    }

    async fn prepare(&mut self) -> DaemonResult<bool> {
        self.idle.used();
        if self.process.is_some() {
            if !self.restart_for_settings || !self.state.can_restart() {
                return Ok(false);
            }
            if let Some(process) = self.process.take() {
                process.close().await;
            }
        }
        let (process, ready) = self
            .launch
            .open(self.state.native_id(), self.state.persistent(), None)
            .await?;
        self.restart_for_settings = false;
        self.commands = ready["response"]["commands"].clone();
        self.models = native_models(&ready, self.state.provider(), self.resumed_model.as_deref());
        self.state.catalog(
            claude_modes(),
            vec![fast_mode_control(ready["inheritedFastMode"].as_bool())],
        );
        self.ready = ready;
        self.started(process);
        self.sync_thin_meta(true, true).await;
        Ok(true)
    }

    /// A new process: nothing of what lived in the one before is left.
    fn started(&mut self, process: ClaudeProcess) {
        self.process = Some(process);
        self.crons = SessionCrons::default();
        self.ask_window();
    }

    /// Asks Claude Code how large its context window is and what it holds, without its token-count
    /// requests. The answer comes back to the session's loop, which keeps reading meanwhile.
    fn ask_window(&self) {
        if self.replaying {
            return;
        }
        let Ok(client) = self.client().cloned() else {
            return;
        };
        let answers = self.windows.0.clone();
        let revision = self.usage.revision();
        tokio::spawn(async move {
            if let Ok(answer) = client
                .control("get_context_usage", json!({"detail":"summary"}))
                .await
            {
                let _ = answers.send((revision, answer["response"].clone())).await;
            }
        });
    }

    async fn report_usage(&mut self) -> DaemonResult<()> {
        let event = json!({"type":"usage_updated","usage":self.usage.report()});
        // A meter's change is no activity of the session's.
        let envelope = self.state.observe(event);
        self.send_event(envelope).await
    }

    /**
     * A conversation the Host reopened without starting Claude Code has no models yet: asks Claude
     * Code what it offers and would start with, so the Pane shows that before its next turn.
     */
    async fn probe_defaults(&mut self) -> DaemonResult<()> {
        let Ok(ready) = probe(
            &self.launch.executable,
            &self.launch.arguments,
            &self.launch.cwd,
            &self.launch.env,
        )
        .await
        else {
            return Ok(());
        };
        self.models = native_models(&ready, self.state.provider(), self.resumed_model.as_deref());
        let mut visible = self.state.settings();
        if visible["modeId"].is_null()
            && let Some(mode) = native_mode(&ready)
        {
            visible["modeId"] = json!(mode);
            self.state.update_settings(&visible);
        }
        self.state.catalog(
            claude_modes(),
            vec![fast_mode_control(configured_fast_mode(&ready))],
        );
        self.ready = ready;
        self.sync_thin_meta(false, false).await;
        let event = self.state.state_event();
        self.send_event(event).await?;
        Ok(())
    }

    async fn release(&mut self) -> bool {
        self.idle.used();
        if self.state.can_release()
            && self.crons.none()
            && let Some(process) = self.process.take()
        {
            process.close().await;
            self.idle = IdleClock::default();
            self.sync_thin_meta(false, false).await;
            let mut event = self.state.state_event();
            event["processReleased"] = json!(true);
            let _ = self.send_event(event).await;
            return true;
        }
        false
    }

    async fn call(&mut self, method: &str, args: &Value) -> DaemonResult<Value> {
        match method {
            "snapshot" => Ok(self.state.snapshot()),
            "catalog" => {
                if self.models.is_empty() && self.process.is_none() {
                    self.probe_defaults().await?;
                }
                Ok(self.state.catalog_payload(
                    self.models.clone(),
                    &["image/png", "image/jpeg", "image/gif", "image/webp"],
                ))
            }
            "search" => self.state.search(args).await,
            "subagentHistory" => self.state.subagent_history(args),
            "messageImage" => {
                let image = async {
                    let id = self.state.provider_prompt_id(args[0].as_str()?);
                    let cwd = self.launch.cwd.to_str();
                    let (mime, bytes) = crate::agent::native_claude::read_image(
                        &self.launch.env,
                        cwd,
                        self.state.native_id(),
                        id,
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
                        "daemonAgents.claude.imageMissing"
                    ))
                })
            }
            "activity" => {
                let mut activity = self.state.activity(self.process.is_some());
                activity["canRelease"] = json!(self.state.can_release() && self.crons.none());
                activity["sawPeer"] = json!(self.idle.saw_peer());
                activity["idleSeconds"] = json!(self.idle.idle_elapsed().as_secs());
                activity["restartForSettings"] = json!(self.restart_for_settings);
                Ok(activity)
            }
            "setDraining" => {
                self.idle.set_draining(args[0].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "configure" => self.configure(&args[0]).await,
            // The name Stoa shares, or none (`null`) when the Pane has none to show.
            "setTitle" => {
                self.state
                    .put_title(args[0].as_str().map(|title| title.trim().to_owned()));
                self.sync_thin_meta(false, false).await;
                let event = self.state.state_event();
                self.send_event(event).await?;
                Ok(Value::Null)
            }
            "renameSession" => self.rename(args).await,
            "commands" => Ok(json!(commands_for_web(&self.commands))),
            "history" => {
                let options = if args[0].is_null() {
                    Default::default()
                } else {
                    serde_json::from_value(args[0].clone())?
                };
                Ok(self.state.page(&options))
            }
            "rewind" => self.rewind(args).await,
            "fork" => self.fork(&args[0]).await,
            "respond" => {
                self.respond(args[0].as_str().unwrap_or_default(), &args[1])
                    .await?;
                Ok(Value::Null)
            }
            "interrupt" => {
                if self.state.turn_id().is_none() {
                    return Ok(json!({"cancelled":false}));
                }
                self.client()?
                    .control("interrupt", json!({"cancel_queued":true}))
                    .await?;
                Ok(json!({"cancelled":true}))
            }
            "stopTask" => self.stop_task(args[0].as_str().unwrap_or_default()).await,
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

    async fn configure(&mut self, settings: &Value) -> DaemonResult<Value> {
        let mut visible = self.state.settings();
        let mode = settings
            .get("modeId")
            .map(|mode| mode.as_str().unwrap_or("default"));
        if mode.is_some_and(|mode| {
            !matches!(
                mode,
                "default" | "acceptEdits" | "plan" | "bypassPermissions" | "auto"
            )
        }) {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.permissionModeUnreadable"
            )));
        }
        let effort = settings.get("thinkingOptionId").map(|value| {
            value
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty() && *value != "default")
        });
        if effort.flatten().is_some_and(|effort| {
            !matches!(
                effort,
                "low" | "medium" | "high" | "xhigh" | "max" | "off" | "ultracode"
            )
        }) {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.thinkingUnreadable"
            )));
        }
        let mut options = settings["featureValues"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        if let Some(patch) = settings["providerOptions"].as_object() {
            options.extend(patch.clone());
        }
        if options
            .iter()
            .any(|(key, value)| key != "fast_mode" || !(value.is_boolean() || value.is_null()))
        {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.settingFixed"
            )));
        }

        if let Some(model) = settings.get("model") {
            let model = model
                .as_str()
                .map(str::trim)
                .filter(|model| !model.is_empty());
            self.prepare().await?;
            self.client()?
                .control("set_model", json!({"model":model}))
                .await?;
            self.launch.settings["model"] = json!(model);
            visible["model"] = json!(model);
            self.state.update_settings(&visible);
            self.ask_window();
        }
        if let Some(mode) = mode {
            self.prepare().await?;
            self.client()?
                .control("set_permission_mode", json!({"mode":mode}))
                .await?;
            self.launch.settings["modeId"] = json!(mode);
            visible["modeId"] = json!(mode);
            self.state.update_settings(&visible);
            if mode != "plan" {
                self.plan_resume = Some(mode.into());
            }
        }
        if let Some(fast) = options.get("fast_mode") {
            self.prepare().await?;
            self.client()?
                .control("apply_flag_settings", json!({"settings":{"fastMode":fast}}))
                .await?;
            if let Some(value) = fast.as_bool() {
                self.launch.settings["providerOptions"]["fast_mode"] = json!(value);
                visible["providerOptions"]["fast_mode"] = json!(value);
            } else {
                if let Some(options) = self.launch.settings["providerOptions"].as_object_mut() {
                    options.remove("fast_mode");
                }
                if let Some(options) = visible["providerOptions"].as_object_mut() {
                    options.remove("fast_mode");
                }
                let mut ready = Value::Null;
                read_applied_settings(self.client()?, &mut ready).await;
                self.state.catalog(
                    claude_modes(),
                    vec![fast_mode_control(configured_fast_mode(&ready))],
                );
            }
            self.state.update_settings(&visible);
        }
        if let Some(effort) = effort {
            self.launch.settings["thinkingOptionId"] = json!(effort);
            visible["thinkingOptionId"] = json!(effort);
            self.restart_for_settings = true;
        }
        self.state.update_settings(&visible);
        self.sync_thin_meta(false, false).await;
        let event = self.state.state_event();
        self.send_event(event).await?;
        self.idle.used();
        let mut snapshot = self.state.snapshot();
        if effort.is_some() && self.state.turn_id().is_some() {
            snapshot["configureNotice"] = json!({
                "type":"warning","message":"Thinking level applies next turn",
                "messageText":{"kind":"notice.thinkingAppliesNextTurn"},
            });
        }
        Ok(snapshot)
    }

    async fn rename(&mut self, args: &Value) -> DaemonResult<Value> {
        let title = args[0]
            .as_str()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.claude.noSessionName"
                ))
            })?;
        self.prepare().await?;
        self.client()?
            .control(
                "rename_session",
                json!({
                    "title":title, "source":"host","session_id":self.state.native_id(),
                }),
            )
            .await?;
        self.native_title(true, title).await?;
        Ok(json!({"title":title}))
    }

    async fn begin_prompt(&mut self, args: &Value, reply: Reply) {
        let prompt = match Prompt::read(args, Format::Claude) {
            Ok(prompt) => prompt,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        if self.replacement.is_some() {
            let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.accepting"
            ))));
            return;
        }
        if prompt.text().starts_with('!') {
            let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.shellTerminalOnly"
            ))));
            return;
        }
        if let Some(turn) = self.state.turn_id().map(str::to_owned) {
            if args[2] == "steer" {
                let result = if self.is_command(&prompt) {
                    self.queue_command(prompt).await
                } else {
                    self.write_prompt(prompt, &turn, true).await
                };
                let _ = reply.send(result);
                return;
            }
            let interrupt = async {
                self.client()?
                    .control("interrupt", json!({"cancel_queued":true}))
                    .await
            }
            .await;
            if let Err(error) = interrupt {
                let _ = reply.send(Err(error));
                return;
            }
            self.replacement = Some(Replacement {
                prompt,
                reply,
                deadline: Instant::now() + std::time::Duration::from_secs(30),
            });
        } else {
            let turn = Uuid::new_v4().to_string();
            let result = self.write_prompt(prompt, &turn, false).await;
            let _ = reply.send(result);
        }
    }

    fn is_command(&self, prompt: &Prompt) -> bool {
        prompt.slash_name().is_some_and(|name| {
            self.commands.as_array().into_iter().flatten().any(|item| {
                let alias = item["aliases"].as_array().into_iter().flatten();
                std::iter::once(&item["name"])
                    .chain(alias)
                    .filter_map(Value::as_str)
                    .any(|command| command.trim_start_matches('/') == name)
            })
        })
    }

    /**
     * Sends a command while a turn runs, as the terminal queues one typed then: Claude Code runs it
     * once the turn ends, and the command shows when it starts.
     */
    async fn queue_command(&mut self, mut prompt: Prompt) -> DaemonResult<Value> {
        let message = Uuid::new_v4().to_string();
        prompt.place_command_last();
        let frame = json!({
            "type":"user","session_id":self.state.native_id(),"uuid":message,"parent_tool_use_id":null,
            "message":{"role":"user","content":std::mem::take(&mut prompt.input)},
        });
        self.client()?.send(frame).await?;
        self.idle.used();
        self.seen_prompts.insert(message.clone());
        self.queued_commands
            .insert(message.clone(), prompt.event("", Some(&message)));
        Ok(json!({"disposition":"queued","messageId":message}))
    }

    /// Claude Code starts a command sent while a turn ran: it shows, in a turn of its own.
    async fn start_queued(&mut self, frame: &Value) -> DaemonResult<()> {
        let Some(id) = frame["command_uuid"].as_str() else {
            return Ok(());
        };
        if frame["state"] == "cancelled" {
            self.queued_commands.remove(id);
        }
        if frame["state"] != "started" {
            return Ok(());
        }
        let Some(mut event) = self.queued_commands.remove(id) else {
            return Ok(());
        };
        let turn = match self.state.turn_id() {
            Some(turn) => turn.to_owned(),
            None => {
                let turn = Uuid::new_v4().to_string();
                self.emit(json!({"type":"turn_started","turnId":turn}))
                    .await?;
                turn
            }
        };
        event["turnId"] = json!(turn);
        self.last_prompt = Some((id.to_owned(), event.clone()));
        self.emit(event).await
    }

    async fn write_prompt(
        &mut self,
        mut prompt: Prompt,
        turn: &str,
        steer: bool,
    ) -> DaemonResult<Value> {
        self.prepare().await?;
        let message = Uuid::new_v4().to_string();
        if self.is_command(&prompt) {
            prompt.place_command_last();
        }
        let mut frame = json!({
            "type":"user","session_id":self.state.native_id(),"uuid":message,"parent_tool_use_id":null,
            "message":{"role":"user","content":std::mem::take(&mut prompt.input)},
        });
        if steer {
            frame["priority"] = json!("next");
        }
        self.client()?.send(frame).await?;
        self.seen_prompts.insert(message.clone());
        self.state.set_rewind_pending(false);
        if !steer {
            self.emit(json!({"type":"turn_started","turnId":turn}))
                .await?;
        }
        let event = prompt.event(turn, Some(&message));
        self.last_prompt = Some((message, event.clone()));
        self.emit(event).await?;
        self.sync_thin_meta(false, false).await;
        if steer {
            let stalled = self.permissions.keys().cloned().collect::<Vec<_>>();
            for id in stalled {
                self.respond(
                    &id,
                    &json!({"behavior":"deny","message":"The user sent another instruction."}),
                )
                .await?;
            }
        }
        Ok(json!({"disposition":if steer { "steered" } else { "turn_started" },"turnId":turn}))
    }

    async fn rewind(&mut self, args: &Value) -> DaemonResult<Value> {
        if self.state.turn_id().is_some() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.rewindWhileRunning"
            )));
        }
        let message = args[0].as_str().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.noRewindMessage"
            ))
        })?;
        let mode = args[1].as_str().unwrap_or("conversation");
        let id = self.state.native_id().to_owned();
        let chat = if matches!(mode, "conversation" | "both") {
            Some(
                claude_history::before_prompt(&self.launch.env, &self.launch.cwd, &id, message)
                    .await?,
            )
        } else if mode == "files" {
            None
        } else {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.invalidRewindMode"
            )));
        };
        if mode != "conversation" {
            self.prepare().await?;
            let result = self
                .client()?
                .control("rewind_files", json!({"user_message_id":message}))
                .await?;
            if result["response"]["canRewind"] != true {
                return Err(result["response"]["error"].as_str().map_or_else(
                    || {
                        DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.claude.cannotRewindFiles"
                        ))
                    },
                    DaemonError::remote,
                ));
            }
        }
        if let Some(chat) = chat {
            let (session, leaf, history, persistent) = match chat {
                claude_history::Rewind::Continue { leaf, history } => {
                    (id.clone(), Some(leaf), history, true)
                }
                claude_history::Rewind::Fresh => (
                    Uuid::new_v4().to_string(),
                    None,
                    claude_history::History::default(),
                    false,
                ),
                claude_history::Rewind::Copy { path, up_to, title } => {
                    let copy = self
                        .launch
                        .copy(&id, &path, Some(&up_to), Some(title.as_deref()))
                        .await?;
                    let history =
                        claude_history::read(&self.launch.env, &self.launch.cwd, &copy).await?;
                    (copy, None, history, true)
                }
            };
            if session == id
                && let Some(process) = self.process.take()
            {
                process.close().await;
            }
            let (process, ready) = match self
                .launch
                .open(&session, persistent, leaf.as_deref())
                .await
            {
                Ok(opened) => opened,
                Err(error) => {
                    if self.process.is_none()
                        && session == id
                        && let Ok((process, _)) = self.launch.open(&id, true, None).await
                    {
                        self.started(process);
                    }
                    return Err(error);
                }
            };
            if let Some(old) = self.process.take() {
                old.close().await;
            }
            self.started(process);
            self.unstreamed =
                Unstreamed::follow(&self.launch.env, &self.launch.cwd, &session).await;
            self.commands = ready["response"]["commands"].clone();
            self.resumed_model = history.model.clone();
            self.has_history = persistent;
            self.history_uuid = history.last_uuid.clone();
            self.last_transcript_uuid = self.history_uuid.clone();
            self.models =
                native_models(&ready, self.state.provider(), self.resumed_model.as_deref());
            self.ready = ready;
            self.state.set_rewind_pending(leaf.is_some() || !persistent);
            self.restart_for_settings = false;
            self.stream = Stream::default();
            self.compacting = false;
            self.seen_prompts.clear();
            let previous = self.state.clear_children();
            self.children = ClaudeChildren::default();
            restore_children(&mut self.state, &mut self.children, history.children);
            let switched = id != session;
            if switched {
                self.manually_named = history.has_custom_title;
                self.fork_title = history.fork_title.clone();
                self.state.put_native_title_named(Some(self.manually_named));
                self.title_poll = persistent.then(|| Instant::now() + Duration::from_secs(5));
            }
            let replacement = self.state.replace_history(
                session.clone(),
                history.title,
                history.rows,
                persistent,
            );
            self.sync_thin_meta(true, true).await;
            self.send_event(replacement).await?;
            for removed in self.state.remove_obsolete_children(previous) {
                self.send_event(removed).await?;
            }
            if switched && persistent {
                self.add(json!({"type":"notification","level":"info",
                    "message":format!("Claude switched to a new session: {id} -> {session}"),
                    "messageText":{"kind":"claude.sessionChanged","params":{"from":id,"to":session}},
                })).await?;
            }
        }
        Ok(self.state.snapshot())
    }

    async fn fork(&self, boundary: &Value) -> DaemonResult<Value> {
        let before = self.state.prompt_after(boundary).map_err(|()| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.forkEndMissing"
            ))
        })?;
        let current = self.state.native_id();
        let (path, up_to) = claude_history::fork_record(
            &self.launch.env,
            &self.launch.cwd,
            current,
            before.as_deref(),
        )
        .await?;
        let session = self
            .launch
            .copy(current, &path, up_to.as_deref(), None)
            .await?;
        Ok(json!({"sessionId":session}))
    }

    /// Stops one task of the session: a child by its row, or background work by its own ID.
    async fn stop_task(&mut self, id: &str) -> DaemonResult<Value> {
        let task = self.children.task_of(id).unwrap_or(id).to_owned();
        self.client()?
            .control("stop_task", json!({"task_id":task}))
            .await?;
        self.idle.used();
        Ok(Value::Null)
    }

    async fn receive(&mut self, frame: Value) -> DaemonResult<()> {
        self.crons.observe(&frame);
        if frame["parent_tool_use_id"].is_null() {
            if matches!(
                frame["type"].as_str(),
                Some("user" | "assistant" | "system")
            ) && !matches!(
                frame["subtype"].as_str(),
                Some(
                    "init"
                        | "status"
                        | "background_tasks_changed"
                        | "commands_changed"
                        | "session_state_changed"
                        | "api_retry"
                )
            ) && let Some(uuid) = frame["uuid"].as_str().filter(|id| !id.is_empty())
            {
                self.last_transcript_uuid = Some(uuid.to_owned());
            }
            self.settle_retry(&frame).await?;
            if self.unstreamed.expecting() {
                self.show_unstreamed().await?;
            }
            self.unstreamed.observe(&frame);
        }
        if frame["type"] == "system"
            && let Some((child, patch, prompt)) = self.children.task(&frame, &self.stream)
        {
            if let Some(status) = patch["status"]
                .as_str()
                .filter(|status| *status != "running")
            {
                for row in self.children.ended(&child, status) {
                    self.add_child_row(&child, row).await?;
                }
                if matches!(status, "failed" | "canceled")
                    && let Some(task) = frame["task_id"].as_str()
                {
                    let outcomes = claude_history::read_child_outcomes(
                        &self.launch.env,
                        &self.launch.cwd,
                        self.state.native_id(),
                        task,
                    )
                    .await;
                    for row in outcomes {
                        self.add_child_row(&child, row).await?;
                    }
                }
            }
            let known = self.state.knows_child(&child);
            let event = self.state.upsert_child(&child, patch);
            self.send_event(event).await?;
            if let Some(prompt) = prompt
                && !known
            {
                self.children.announced_prompt(&child);
                self.add_child(&child, prompt).await?;
            }
            self.idle.used();
            return Ok(());
        }
        if let Some(child) = frame["parent_tool_use_id"].as_str()
            && matches!(
                frame["type"].as_str(),
                Some("assistant" | "user" | "stream_event")
            )
        {
            if !self.state.knows_child(child) {
                let created = self.state.upsert_child(child, json!({"toolCallId":child}));
                self.send_event(created).await?;
            }
            if let Some(facts) = self.children.model(child, &frame) {
                let event = self.state.upsert_child(child, facts);
                self.send_event(event).await?;
            }
            for row in self.children.frames(child, &frame) {
                self.add_child_row(child, row).await?;
            }
            return self.child_total(&frame).await;
        }
        // What a compaction kept was shown before it; Claude Code only redraws its terminal with it.
        if matches!(frame["type"].as_str(), Some("user" | "assistant"))
            && frame["uuid"]
                .as_str()
                .is_some_and(|id| self.kept.contains(id))
        {
            return Ok(());
        }
        match frame["type"].as_str() {
            Some("control_request") => self.permission(&frame).await?,
            Some("command_lifecycle") => self.start_queued(&frame).await?,
            Some("control_cancel_request") => {
                if let Some(id) = frame["request_id"].as_str()
                    && self.permissions.remove(id).is_some()
                {
                    self.emit(json!({"type":"permission_resolved","requestId":id,"resolution":{"behavior":"deny","interrupt":true}})).await?;
                }
            }
            Some("stream_event") => {
                self.release_withheld().await?;
                if self.usage.stream(&frame["event"]) {
                    self.report_usage().await?;
                }
                if let Some(item) = self.stream.partial(&frame["event"]) {
                    self.add(item).await?;
                }
            }
            Some("assistant") if frame["local_command_source"].is_string() => {
                self.release_withheld().await?;
                self.command_output(&frame).await?;
            }
            Some("assistant") => {
                let items = self.stream.assistant(&frame["message"]);
                let outcome = assistant_outcome(&frame);
                let recorded_failure = outcome == Some(RecordedOutcome::Failed);
                if frame["error"].is_string() || recorded_failure {
                    self.withheld.extend(items);
                    self.withheld_failure = recorded_failure.then(|| {
                        outcome_row(&frame, self.state.turn_id(), RecordedOutcome::Failed)
                    });
                } else {
                    self.release_withheld().await?;
                    for item in items {
                        self.add(item).await?;
                    }
                }
                if outcome == Some(RecordedOutcome::Interrupted) {
                    self.record_outcome(&frame, RecordedOutcome::Interrupted)
                        .await?;
                }
            }
            Some("user") if frame["parent_tool_use_id"].is_null() => {
                self.release_withheld().await?;
                self.user(&frame).await?;
                self.child_total(&frame).await?;
            }
            Some("result") => self.finish(&frame).await?,
            Some("system") if frame["subtype"] == "session_title_changed" => {
                if let Some(title) = frame["title"].as_str() {
                    self.native_title(true, title).await?;
                }
            }
            Some("rate_limit_event") => {
                self.emit(json!({"type":"usage_warning","warning":usage_warning(&frame["rate_limit_info"])})).await?;
            }
            Some("system") if frame["subtype"] == "task_notification" => {
                if frame["skip_transcript"] != true {
                    self.task_notice(&frame["task_id"], TaskNotice::live(&frame))
                        .await?;
                }
            }
            Some("conversation_reset") => self.reset(&frame).await?,
            Some("system") if frame["subtype"] == "session_state_changed" => {
                // The end of a turn Claude Code began itself that no result closed.
                if frame["state"] == "idle"
                    && self.began_itself
                    && let Some(turn) = self.state.turn_id().map(str::to_owned)
                {
                    self.end_turn(
                        json!({"type":"turn_completed","turnId":turn,"usage":self.usage.report()}),
                    )
                    .await?;
                }
            }
            Some("system") if frame["subtype"] == "peer_message_hold" => {
                if let Some(notice) = peer_hold(&frame) {
                    self.add(notice).await?;
                }
            }
            Some("system") if matches!(frame["subtype"].as_str(), Some("init" | "status")) => {
                if frame["subtype"] == "init" {
                    self.begin(&frame).await?;
                }
                if frame["status"] == "compacting" && !self.compacting {
                    self.compacting = true;
                    self.add(json!({"type":"compaction","status":"loading"}))
                        .await?;
                }
                if let Some(mode) = frame["permissionMode"].as_str() {
                    let mut visible = self.state.settings();
                    if visible["modeId"] != mode {
                        visible["modeId"] = json!(mode);
                        self.state.update_settings(&visible);
                        let event = self.state.state_event();
                        self.send_event(event).await?;
                    }
                    if mode != "plan" {
                        self.plan_resume = Some(mode.into());
                    }
                }
            }
            Some("system") if frame["subtype"] == "compact_boundary" => {
                self.compacting = false;
                let kept = &frame["compact_metadata"]["preserved_messages"];
                self.kept.extend(
                    ["uuids", "all_uuids"]
                        .iter()
                        .flat_map(|key| kept[key].as_array().into_iter().flatten())
                        .filter_map(Value::as_str)
                        .map(str::to_owned),
                );
                self.add(compaction(&frame)).await?;
                let left = compacted_tokens(&frame);
                if self.usage.compacted(left) {
                    self.report_usage().await?;
                }
                if left.is_none() {
                    self.ask_window();
                }
            }
            Some("system") if frame["subtype"] == "local_command" => {
                if let Some(notices) = local_output(&frame["content"]) {
                    for notice in notices {
                        self.add(notice).await?;
                    }
                }
            }
            Some("system") if frame["subtype"] == "background_tasks_changed" => {
                let tasks = frame["tasks"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|task| {
                        Some(stoa_protocol::AgentBackgroundTask {
                            id: task["task_id"].as_str()?.into(),
                            kind: task["task_type"].as_str()?.into(),
                            description: task["description"].as_str().unwrap_or_default().into(),
                        })
                    })
                    .collect();
                if let Some(event) = self.state.background_changed(tasks) {
                    self.idle.used();
                    self.send_event(event).await?;
                    self.sync_thin_meta(false, false).await;
                }
            }
            Some("system")
                if frame["subtype"] == "commands_changed" && frame["commands"].is_array() =>
            {
                self.commands = frame["commands"].clone();
            }
            _ => {
                if let Some(item) = claude_unsupported::frame(&frame) {
                    self.add(item).await?;
                }
            }
        }
        Ok(())
    }

    /// Claude Code announces a session at the start of each of its turns: the one it runs, which
    /// its own commands and hooks can change, and the model. A turn nobody sent a prompt for, such
    /// as one that finished background work woke, begins here.
    /**
     * What a local command printed, which Claude Code sends as a reply of its own and records as
     * the command's output: shown as its record is. After `/model` or `/effort` the Pane follows
     * what the session then uses.
     */
    async fn command_output(&mut self, frame: &Value) -> DaemonResult<()> {
        let source = json!(frame["local_command_source"]);
        for notice in local_output(&source).unwrap_or_default() {
            self.add(notice).await?;
        }
        self.replied = true;
        if matches!(
            frame["local_command_run"]["command"].as_str(),
            Some("model" | "effort")
        ) {
            self.follow_applied(frame["local_command_run"]["args"].as_str())
                .await?;
        }
        Ok(())
    }

    /// Takes the model and effort Claude Code applies as the Pane's, so they stay on its relaunch.
    async fn follow_applied(&mut self, typed: Option<&str>) -> DaemonResult<()> {
        let Ok(client) = self.client() else {
            return Ok(());
        };
        if self.replaying {
            return Ok(());
        }
        let mut read = Value::Null;
        read_applied_settings(client, &mut read).await;
        let applied = &read["settings"]["applied"];
        let mut visible = self.state.settings();
        let mut changed = false;
        if let Some(model) = applied["model"].as_str() {
            let entries = &self.ready["response"]["models"];
            let current = visible["model"]
                .as_str()
                .map(|id| resolved_model(entries, id));
            if current.as_deref() != Some(&canonical_model(model)) {
                let id = catalog_model(entries, model, typed);
                self.launch.settings["model"] = json!(id);
                visible["model"] = json!(id);
                changed = true;
                self.ask_window();
            }
        }
        if let Some(effort) = applied["effort"].as_str() {
            let ultra = applied["ultracode"] == true;
            let effort = if ultra { "ultracode" } else { effort };
            if visible["thinkingOptionId"] != effort {
                self.launch.settings["thinkingOptionId"] = json!(effort);
                visible["thinkingOptionId"] = json!(effort);
                changed = true;
            }
        }
        if changed {
            self.state.update_settings(&visible);
            self.sync_thin_meta(false, false).await;
            let event = self.state.state_event();
            self.send_event(event).await?;
        }
        Ok(())
    }

    async fn begin(&mut self, frame: &Value) -> DaemonResult<()> {
        self.usage.runs(&frame["model"]);
        let mcp = mcp_warnings(&frame["mcp_servers"]);
        if mcp != self.mcp {
            self.mcp = mcp;
            self.emit(json!({"type":"warnings","warnings":self.mcp}))
                .await?;
        }
        if let Some(session) = frame["session_id"]
            .as_str()
            .filter(|session| *session != self.state.native_id())
        {
            let old = self.state.native_id().to_owned();
            self.state.switch_native_id(session.into());
            self.unstreamed = Unstreamed::default();
            if std::mem::take(&mut self.cleared) {
                let event = self.state.state_event();
                self.send_event(event).await?;
            } else {
                self.add(json!({"type":"notification","level":"info",
                    "message":format!("Claude switched to a new session: {old} -> {session}"),
                    "messageText":{"kind":"claude.sessionChanged","params":{"from":old,"to":session}},
                }))
                .await?;
            }
            self.sync_thin_meta(false, false).await;
        }
        if self.state.turn_id().is_none() {
            let turn = Uuid::new_v4().to_string();
            self.emit(json!({"type":"turn_started","turnId":turn}))
                .await?;
            self.woken = true;
            self.began_itself = true;
            self.sync_thin_meta(false, false).await;
            // What woke it, if a task's notice did, is only in the transcript.
            self.unstreamed.woke();
            self.show_unstreamed().await?;
        }
        Ok(())
    }

    /// Claude Code discarded the conversation, as its `/clear` does, and goes on in a new session.
    async fn reset(&mut self, frame: &Value) -> DaemonResult<()> {
        self.cleared = true;
        self.manually_named = false;
        self.state.put_native_title_named(Some(false));
        self.compacting = false;
        self.stream = Stream::default();
        self.withheld.clear();
        self.withheld_failure = None;
        self.usage.compacted(None);
        self.has_history = false;
        self.history_uuid = None;
        self.last_transcript_uuid = None;
        let previous = self.state.clear_children();
        let replacement =
            self.state
                .replace_history(self.state.native_id().to_owned(), None, Vec::new(), true);
        self.send_event(replacement).await?;
        for removed in self.state.remove_obsolete_children(previous) {
            self.send_event(removed).await?;
        }
        if let Some((id, prompt)) = self.last_prompt.clone()
            && frame["user_message_uuid"] == *id
        {
            self.emit(prompt).await?;
        }
        self.sync_thin_meta(false, true).await;
        self.ask_window();
        Ok(())
    }

    /// Claude Code's terminal shows a request it sends again in place of its spinner, until the
    /// retried request starts.
    async fn settle_retry(&mut self, frame: &Value) -> DaemonResult<()> {
        let system = frame["type"] == "system";
        if system && frame["subtype"] == "api_retry" {
            let Some(retry) = turn_retry(frame) else {
                return self
                    .add(claude_unsupported::item("system/api_retry", frame))
                    .await;
            };
            self.retrying = true;
            return self.emit(json!({"type":"turn_retry","retry":retry})).await;
        }
        let retried =
            matches!(
                frame["type"].as_str(),
                Some("stream_event" | "assistant" | "result")
            ) || (system && frame["subtype"] == "status" && frame["status"] == "requesting");
        if retried && std::mem::take(&mut self.retrying) {
            self.emit(json!({"type":"turn_retry","retry":null})).await?;
        }
        Ok(())
    }

    async fn show_unstreamed(&mut self) -> DaemonResult<()> {
        let rows = self
            .unstreamed
            .take(&self.launch.env, &self.launch.cwd, self.state.native_id())
            .await;
        for row in rows {
            match row {
                Row::Item(item) => self.add(item).await?,
                Row::Woke(notice) => {
                    self.task_notice(&notice.row["metadata"]["taskId"].clone(), notice)
                        .await?;
                }
            }
        }
        Ok(())
    }

    async fn release_withheld(&mut self) -> DaemonResult<()> {
        self.withheld_failure = None;
        for item in std::mem::take(&mut self.withheld) {
            self.add(item).await?;
        }
        Ok(())
    }

    fn take_withheld_error(&mut self) -> Option<String> {
        let message = std::mem::take(&mut self.withheld)
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let message = message.trim();
        (!message.is_empty()).then(|| message.to_owned())
    }

    async fn child_total(&mut self, frame: &Value) -> DaemonResult<()> {
        if let Some((child, facts)) = self.children.finished(frame)
            && self.state.knows_child(&child)
        {
            let event = self.state.upsert_child(&child, facts);
            self.send_event(event).await?;
        }
        Ok(())
    }

    /// A background task's notice, in the conversation whose call started it; none for a child's.
    async fn task_notice(&mut self, task: &Value, notice: TaskNotice) -> DaemonResult<()> {
        let call = notice.call.as_deref();
        if self.children.is_child(task, call) {
            return Ok(());
        }
        match call
            .and_then(|call| self.children.caller(call))
            .map(str::to_owned)
        {
            Some(child) => self.add_child(&child, notice.row).await,
            None => self.add(notice.row).await,
        }
    }

    async fn add_child(&mut self, child: &str, item: Value) -> DaemonResult<()> {
        if let Some(event) = self
            .state
            .append_child(child, item, self.children.turn(child))
        {
            self.idle.used();
            self.send_event(event).await?;
        }
        Ok(())
    }

    async fn add_child_row(&mut self, child: &str, row: HistoryRow) -> DaemonResult<()> {
        let event = if row.item["type"] == "turn_outcome" {
            self.state.record_child(child, row)
        } else {
            self.state
                .append_child(child, row.item, row.turn.as_deref())
        };
        if let Some(event) = event {
            self.idle.used();
            self.send_event(event).await?;
        }
        Ok(())
    }

    async fn user(&mut self, frame: &Value) -> DaemonResult<()> {
        let body = &frame["message"]["content"];
        if let Some(notices) = local_output(body) {
            for notice in notices {
                self.add(notice).await?;
            }
            return Ok(());
        }
        if let Some(notices) = interrupted(body) {
            for notice in notices {
                self.add(notice).await?;
            }
            self.record_outcome(frame, RecordedOutcome::Interrupted)
                .await?;
            return Ok(());
        }
        let id = frame["uuid"].as_str();
        if id.is_some_and(|id| self.seen_prompts.contains(id)) {
            return Ok(());
        }
        // What a background task reported while the turn ran; its end has a frame of its own.
        if let Some(notice) = TaskNotice::recorded(&prompt_text(body), id)
            && !notice.ended
        {
            return self
                .task_notice(&notice.row["metadata"]["taskId"].clone(), notice)
                .await;
        }
        if frame["origin"]["kind"] == "peer"
            && let Some(item) = peer_message(&frame["origin"], &prompt_text(body), id)
        {
            if let Some(id) = id {
                self.seen_prompts.insert(id.into());
            }
            if item["sender"]["taskId"].is_null() && item["sender"]["handback"] != true {
                self.idle.received_peer();
            }
            self.woken = false;
            if self.state.turn_id().is_none() {
                let turn = Uuid::new_v4().to_string();
                self.emit(json!({"type":"turn_started","turnId":turn}))
                    .await?;
            }
            return self.add(item).await;
        }
        if frame["isReplay"] == true {
            return Ok(());
        }
        for item in self.stream.tool_results(body) {
            self.add(item).await?;
        }
        let prompt = frame["isSynthetic"] != true
            && frame["isMeta"] != true
            && !body.as_array().into_iter().flatten().any(is_result);
        if prompt
            && (self.state.turn_id().is_none() || self.woken)
            && let Some(id) = id
        {
            let text = prompt_text(body);
            let text = command_prompt(&text).unwrap_or(text);
            if !text.trim().is_empty() && !text.trim_start().starts_with("<task-notification>") {
                self.woken = false;
                let turn = match self.state.turn_id() {
                    Some(turn) => turn.to_owned(),
                    None => {
                        let turn = Uuid::new_v4().to_string();
                        self.emit(json!({"type":"turn_started","turnId":turn}))
                            .await?;
                        turn
                    }
                };
                self.emit(
                    json!({"type":"timeline","turnId":turn,"providerMessageId":id,
                        "item":{"type":"user_message","text":text,"messageId":id},
                    }),
                )
                .await?;
            }
        }
        Ok(())
    }

    async fn finish(&mut self, frame: &Value) -> DaemonResult<()> {
        let Some(turn) = self.state.turn_id().map(str::to_owned) else {
            return Ok(());
        };
        self.state.mark_persistent();
        self.title_poll = Some(Instant::now() + Duration::from_secs(5));
        let pending = std::mem::take(&mut self.permissions);
        for id in pending.into_keys() {
            self.emit(json!({"type":"permission_resolved","requestId":id,"resolution":{"behavior":"deny","interrupt":true}})).await?;
        }
        self.usage.result(frame);
        self.show_unstreamed().await?;
        let text = |value: &Value| {
            value
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let kind = if matches!(
            frame["terminal_reason"].as_str(),
            Some("aborted_tools" | "interrupted" | "aborted")
        ) {
            self.withheld.clear();
            json!({"type":"turn_canceled","turnId":turn,"reason":"user"})
        } else if frame["is_error"] == true {
            let withheld = self.take_withheld_error();
            let errors = frame["errors"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            let error = text(&frame["result"])
                .or_else(|| text(&json!(errors)))
                .or(withheld)
                .unwrap_or_else(|| "Claude Code turn failed".into());
            json!({"type":"turn_failed","turnId":turn,"error":error})
        } else {
            self.release_withheld().await?;
            // A command Claude Code answered itself, without a request, says so only here.
            if !self.replied
                && frame["usage"]["output_tokens"] == 0
                && let Some(words) = text(&frame["result"])
            {
                self.add(
                    json!({"type":"assistant_message","text":words,"messageId":frame["uuid"]}),
                )
                .await?;
            }
            json!({"type":"turn_completed","turnId":turn})
        };
        let mut kind = kind;
        kind["usage"] = self.usage.report();
        self.end_turn(kind).await?;
        if let Some(waiting) = self.replacement.take() {
            let new_turn = Uuid::new_v4().to_string();
            let outcome = self.write_prompt(waiting.prompt, &new_turn, false).await;
            let _ = waiting.reply.send(outcome);
        }
        Ok(())
    }

    async fn finish_exited_turn(&mut self, reason: crate::error::Message) -> DaemonResult<()> {
        self.process = None;
        if let Some(turn) = self.state.turn_id().map(str::to_owned) {
            let error = if self.withheld_failure.is_some() {
                self.state.mark_persistent();
                // Claude Code's own words for the failure come first.
                self.take_withheld_error().map_or(reason, Into::into)
            } else {
                reason
            };
            self.end_turn(super::turn_failed(&turn, &error)).await?;
        }
        Ok(())
    }

    async fn end_turn(&mut self, end: Value) -> DaemonResult<()> {
        let failed = end["type"] == "turn_failed";
        let failure = self.withheld_failure.take().filter(|_| failed);
        let disposition = if failed { "failed" } else { "canceled" };
        for item in self.stream.end_tools(disposition) {
            self.add(item).await?;
        }
        self.stream = Stream::default();
        self.compacting = false;
        self.kept.clear();
        self.woken = false;
        self.began_itself = false;
        self.replied = false;
        self.emit(end).await?;
        if let Some(row) = failure
            && let Some(envelope) = self.state.observe_recorded_row(row)
        {
            self.send_event(envelope).await?;
        }
        self.has_history = self.state.persistent();
        self.history_uuid = self.last_transcript_uuid.clone();
        self.sync_thin_meta(false, true).await;
        Ok(())
    }

    async fn permission(&mut self, frame: &Value) -> DaemonResult<()> {
        let Some(id) = frame["request_id"].as_str() else {
            return Ok(());
        };
        let request = &frame["request"];
        if request["subtype"] == "hook_callback" {
            return self.hook(id, request).await;
        }
        let unsupported = match request["subtype"].as_str() {
            Some("elicitation") => Some(UnsupportedRequest::Elicitation),
            Some("request_user_dialog") => Some(UnsupportedRequest::Dialog),
            Some("can_use_tool") => None,
            _ => Some(UnsupportedRequest::Unknown),
        };
        if let Some(unsupported) = unsupported {
            let label = match unsupported {
                UnsupportedRequest::Elicitation => "elicitation".to_owned(),
                UnsupportedRequest::Dialog => format!(
                    "request_user_dialog/{}",
                    request["dialog_kind"].as_str().unwrap_or_default(),
                ),
                UnsupportedRequest::Unknown => {
                    request["subtype"].as_str().unwrap_or("unknown").into()
                }
            };
            let raw = serde_json::to_string_pretty(request)?;
            let end = raw.floor_char_boundary(raw.len().min(8192));
            let mut offered = json!({
                "id":id,"provider":self.state.provider(),"name":label,"kind":"unsupported",
                "title":format!("Unsupported request: {label}"),
                "detail":{"type":"plain_text","text":&raw[..end]},
                "actions":[{"id":"decline","label":"Decline","behavior":"deny","variant":"danger"}],
            });
            if let Some(description) = request["message"].as_str() {
                offered["description"] = json!(description);
            }
            self.permissions.insert(
                id.into(),
                ToolRequest {
                    id: id.into(),
                    name: label,
                    input: Value::Null,
                    tool_call: None,
                    unsupported: Some(unsupported),
                    subagent: false,
                    always: None,
                },
            );
            return self
                .emit(json!({"type":"permission_requested","request":offered}))
                .await;
        }
        let name = request["tool_name"].as_str().unwrap_or("tool");
        let input = &request["input"];
        let kind = match name {
            "ExitPlanMode" => "plan",
            "AskUserQuestion" if input["questions"].is_array() => "question",
            _ => "tool",
        };
        let title = request["title"].as_str().unwrap_or(name);
        let mut offered = json!({"id":id,"provider":self.state.provider(),"name":name,"title":title,"input":input,
            "kind":kind,
            "metadata":{"toolUseId":request["tool_use_id"]},
        });
        if let Some(description) = request["description"]
            .as_str()
            .or_else(|| request["decision_reason"].as_str())
        {
            offered["description"] = json!(description);
        }
        let tool_call = request["tool_use_id"].as_str().map(str::to_owned);
        if kind == "plan" {
            offered["actions"] = json!(claude_approvals::plan_actions(self.plan_resume.as_deref()));
            if let Some(plan) = input["plan"].as_str() {
                offered["metadata"]["planText"] = json!(plan);
                let block =
                    json!({"name":name,"id":tool_call.as_deref().unwrap_or(id),"input":input});
                self.add(tool_row(&block, "running", Value::Null, false))
                    .await?;
            }
        } else if kind == "question" {
            // Claude Code's terminal offers a written answer beside every question's choices.
            if let Some(questions) = offered["input"]["questions"].as_array_mut() {
                for question in questions.iter_mut().filter(|question| question.is_object()) {
                    question["allowOther"] = json!(true);
                }
            }
            if let Some(question) = input["questions"][0]["question"].as_str() {
                offered["title"] = json!(question);
            }
            let labels = input["questions"][0]["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|option| option["label"].as_str().or_else(|| option.as_str()))
                .collect::<Vec<_>>();
            if !labels.is_empty() {
                offered["description"] = json!(labels.join(" / "));
            }
        }
        if let Some(suggestions) = request["permission_suggestions"].as_array() {
            offered["suggestions"] = json!(suggestions);
        }
        let mut always = None;
        if kind == "tool" {
            offered["detail"] = super::claude_tools::detail(
                &json!({"name":name,"input":input,"id":tool_call}),
                Value::Null,
            );
            let cwd = claude_approvals::home_relative(
                &self.launch.cwd.to_string_lossy(),
                self.launch.env.get("HOME").map(String::as_str),
            );
            let row = claude_approvals::always(name, request, &cwd);
            offered["actions"] = json!(claude_approvals::tool_actions(row.as_ref()));
            always = row.map(|row| row.updates);
        }
        self.permissions.insert(
            id.into(),
            ToolRequest {
                id: id.into(),
                name: name.into(),
                input: input.clone(),
                tool_call,
                unsupported: None,
                subagent: request["agent_id"]
                    .as_str()
                    .is_some_and(|agent| !agent.is_empty()),
                always,
            },
        );
        self.emit(json!({"type":"permission_requested","request":offered}))
            .await
    }

    /// A hook the Host only observes with: it reads what the hook says and lets everything go on.
    async fn hook(&mut self, id: &str, request: &Value) -> DaemonResult<()> {
        if !(self.replaying && self.answered_controls.contains(id)) {
            self.client()?
                .send(json!({"type":"control_response",
                    "response":{"subtype":"success","request_id":id,"response":{}}}))
                .await?;
        }
        let input = &request["input"];
        if input["hook_event_name"] == "Stop" {
            self.crons.stopped(input);
        } else if let Some((child, facts)) = self.children.effort(input)
            && self.state.knows_child(&child)
        {
            let event = self.state.upsert_child(&child, facts);
            self.send_event(event).await?;
        }
        Ok(())
    }

    async fn respond(&mut self, id: &str, answer: &Value) -> DaemonResult<()> {
        let request = self.permissions.get(id).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.approvals.alreadyHandled"
            ))
        })?;
        let mut resolution = answer.clone();
        let mut plan = None;
        let mut next_mode = None;
        let result = if let Some(unsupported) = request.unsupported {
            resolution = json!({"behavior":"deny","selectedActionId":"decline"});
            match unsupported {
                UnsupportedRequest::Elicitation => json!({
                    "action":if answer["interrupt"] == true { "cancel" } else { "decline" },
                }),
                UnsupportedRequest::Dialog => json!({"behavior":"cancelled"}),
                UnsupportedRequest::Unknown => Value::Null,
            }
        } else {
            let choice = answer["selectedActionId"].as_str();
            match answer["behavior"].as_str() {
                Some("allow") => {
                    let input = if request.name == "AskUserQuestion"
                        && request.input["questions"].is_array()
                    {
                        question_answer(&request.input, &answer["updatedInput"])?
                    } else {
                        answer
                            .get("updatedInput")
                            .cloned()
                            .unwrap_or_else(|| request.input.clone())
                    };
                    if request.name == "ExitPlanMode" {
                        next_mode = Some(
                            choice
                                .and_then(claude_approvals::plan_mode)
                                .unwrap_or("acceptEdits"),
                        );
                    }
                    let mut reply = json!({"behavior":"allow","updatedInput":input});
                    if choice == Some(claude_approvals::ALWAYS)
                        && let Some(updates) = &request.always
                    {
                        reply["updatedPermissions"] = json!(updates);
                        reply["decisionClassification"] = json!("user_permanent");
                    } else if let Some(updates) = answer.get("updatedPermissions") {
                        reply["updatedPermissions"] = updates.clone();
                    } else if choice.is_some() {
                        reply["decisionClassification"] = json!("user_temporary");
                    }
                    reply
                }
                Some("deny") if choice == Some(claude_approvals::NO) => {
                    claude_approvals::refusal(answer["message"].as_str(), request.subagent)
                }
                Some("deny") => {
                    json!({"behavior":"deny","message":answer["message"].as_str().unwrap_or("User declined"),
                "interrupt":answer["interrupt"].as_bool().unwrap_or(false)})
                }
                _ => {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.approvals.invalidResponse"
                    )));
                }
            }
        };
        if request.name == "ExitPlanMode" && request.input["plan"].is_string() {
            let tool = json!({"name":request.name,"input":request.input,"id":request.tool_call.as_deref().unwrap_or(id)});
            let mut row = tool_row(&tool, "completed", Value::Null, next_mode.is_none());
            if let Some(action) = answer["selectedActionId"].as_str() {
                row["metadata"]["actionId"] = json!(action);
            }
            plan = Some(row);
        }
        let request_id = request.id.clone();
        if let Some(mode) = next_mode {
            self.configure(&json!({"modeId":mode})).await?;
        }
        let response = if result.is_null() {
            json!({"subtype":"error","request_id":request_id,"error":"This Claude request is unsupported."})
        } else {
            json!({"subtype":"success","request_id":request_id,"response":result})
        };
        self.client()?
            .send(json!({"type":"control_response","response":response}))
            .await?;
        self.permissions.remove(id);
        if let Some(plan) = plan {
            self.add(plan).await?;
        }
        self.emit(json!({"type":"permission_resolved","requestId":id,"resolution":resolution}))
            .await
    }

    async fn add(&mut self, item: Value) -> DaemonResult<()> {
        self.replied |= item["type"] == "assistant_message";
        let mut event = json!({"type":"timeline","item":item});
        if let Some(turn) = self.state.turn_id() {
            event["turnId"] = json!(turn);
        }
        self.emit(event).await
    }

    async fn record_outcome(
        &mut self,
        frame: &Value,
        outcome: RecordedOutcome,
    ) -> DaemonResult<()> {
        if let Some(turn) = self.state.latest_turn_id()
            && let Some(envelope) =
                self.state
                    .observe_recorded_row(outcome_row(frame, Some(turn), outcome))
        {
            self.send_event(envelope).await?;
        }
        Ok(())
    }

    async fn native_title(&mut self, custom: bool, title: &str) -> DaemonResult<()> {
        let title = title.trim();
        // The name a fork was born with is Claude Code's, though it is kept like a rename.
        let custom = custom && self.fork_title.as_deref() != Some(title);
        if !custom && self.manually_named {
            return Ok(());
        }
        if title.is_empty() {
            return Ok(());
        }
        let named = self.manually_named || custom;
        if self.state.native_title() != Some(title) || named != self.manually_named {
            self.manually_named = named;
            self.state.put_native_title_named(Some(named));
            self.state.put_native_title(Some(title.into()));
            self.sync_thin_meta(false, false).await;
            let update = self.state.state_event();
            self.send_event(update).await?;
        }
        Ok(())
    }

    async fn emit(&mut self, event: Value) -> DaemonResult<()> {
        self.idle.used();
        let envelope = self.state.observe(event);
        self.send_event(envelope).await
    }
}

fn restore_children(
    state: &mut LiveState,
    children: &mut ClaudeChildren,
    restored: Vec<claude_history::RestoredChild>,
) {
    for child in restored {
        let turn = child.rows.iter().rev().find_map(|row| row.turn.clone());
        children.restore(child.task, &child.id, child.facts, turn);
        state.restore_child(&child.id, &child.metadata, child.rows);
    }
}

/// Claude Code does not start with Bypass allowed as root, unless it is told it runs in a sandbox,
/// nor in restricted mode (`--restricted` among its `arguments`).
fn may_bypass(env: &ShellEnvironment, arguments: &[String]) -> bool {
    if arguments.iter().any(|argument| argument == "--restricted") {
        return false;
    }
    #[cfg(unix)]
    // SAFETY: geteuid has no preconditions and cannot fail.
    if unsafe { libc::geteuid() } == 0 {
        return env.get("IS_SANDBOX").is_some_and(|value| value == "1");
    }
    let _ = env;
    true
}

/// What the Host observes by hooks, the only place Claude Code says it: the prompts it scheduled
/// for itself, as a turn stops, and the effort a child really runs with.
fn observing_hooks() -> Value {
    let hook = json!([{"hookCallbackIds":["observe"]}]);
    json!({"Stop":hook,"PreToolUse":hook,"SubagentStop":hook})
}

fn usage_warning(info: &Value) -> Option<Value> {
    let time = |seconds: &Value| {
        let millis = seconds.as_f64().filter(|seconds| *seconds > 0.0)? * 1000.0;
        jiff::Timestamp::from_millisecond(millis as i64)
            .ok()
            .map(|time| format!("{time:.3}"))
    };
    if info["isUsingOverage"] == true {
        return (info["overageStatus"] == "allowed_warning").then(|| json!({
            "limit":"overage","percentUsed":null,"thresholdPercent":null,"resetsAt":time(&info["overageResetsAt"]),
        }));
    }
    let utilization = info["utilization"].as_f64();
    let limit = info["rateLimitType"].as_str()?;
    if info["status"] != "allowed_warning"
        || utilization.is_some_and(|value| value < 0.7)
        || !matches!(
            limit,
            "five_hour"
                | "seven_day"
                | "seven_day_opus"
                | "seven_day_sonnet"
                | "seven_day_overage_included"
                | "overage"
        )
    {
        return None;
    }
    let percent = utilization.map(|value| (((value * 1000.0).round() / 10.0).min(100.0)) as u64);
    let threshold = if percent.is_none() {
        info["surpassedThreshold"]
            .as_f64()
            .filter(|value| *value > 0.0 && *value < 1.0)
            .map(|value| ((value * 10_000.0).round() / 100.0).min(99.0) as u64)
    } else {
        None
    };
    Some(
        json!({"limit":limit,"percentUsed":percent,"thresholdPercent":threshold,
            "resetsAt":if limit=="overage" {None} else {time(&info["resetsAt"])},
        }),
    )
}

fn question_answer(request: &Value, response: &Value) -> DaemonResult<Value> {
    let mut input = request.clone();
    let mut answers = serde_json::Map::new();
    if let Some(questions) = input["questions"].as_array_mut() {
        for question in questions {
            let Some(text) = question["question"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
            else {
                continue;
            };
            let answer = |key| {
                response["answers"]
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
            };
            if let Some(reply) =
                answer(text).or_else(|| question["header"].as_str().and_then(answer))
            {
                answers.insert(text.into(), json!(reply));
            }
            if let Some(fields) = question.as_object_mut() {
                fields.remove("allowOther");
            }
        }
    }
    if answers.is_empty() {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.questions.answerRequired"
        )));
    }
    input["answers"] = Value::Object(answers);
    Ok(input)
}

pub(super) fn claude_modes() -> Vec<Value> {
    [
        ("plan", "Plan Mode"),
        ("default", "Always Ask"),
        ("acceptEdits", "Accept File Edits"),
        ("auto", "Auto mode"),
        ("bypassPermissions", "Bypass"),
    ]
    .into_iter()
    .map(|(id, label)| json!({"id":id,"label":label}))
    .collect()
}

/**
 * Asks Claude Code, without a session, what one in `cwd` would offer and start with: its commands
 * and models, and the mode, model and effort its settings give.
 */
pub(super) async fn probe(
    executable: &Path,
    arguments: &[String],
    cwd: &Path,
    env: &ShellEnvironment,
) -> DaemonResult<Value> {
    let mut env = env.clone();
    env.remove("CLAUDECODE");
    env.insert("CLAUDE_CODE_ENTRYPOINT".into(), ENTRYPOINT.into());
    let mut arguments = arguments.to_vec();
    arguments.extend(
        [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--tools=",
            "--settings={\"disableAllHooks\":true}",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    let executable = super::native::executable_for_launch(executable, &env)?;
    let process = ClaudeProcess::launch(executable.as_ref(), &arguments, cwd, &env)?;
    let response = process
        .client
        .control("initialize", json!({"hooks":{}}))
        .await;
    let response = match response {
        Ok(mut response) => {
            read_applied_settings(&process.client, &mut response).await;
            Ok(response)
        }
        Err(error) => Err(error),
    };
    process.close().await;
    response
}

/**
 * Adds to Claude Code's `initialize` reply what its settings apply (`get_settings`): the model and
 * effort a session nobody chose them for starts with. A CLI without the request leaves it out.
 */
pub(super) async fn read_applied_settings(client: &ClaudeClient, ready: &mut Value) {
    if let Ok(settings) = client.control("get_settings", json!({})).await {
        ready["settings"] = settings["response"].clone();
    }
}

pub(super) fn configured_fast_mode(ready: &Value) -> Option<bool> {
    ready["settings"]["effective"].as_object().map(|settings| {
        settings
            .get("fastMode")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    })
}

pub(super) fn fast_mode_control(inherited: Option<bool>) -> Value {
    let mut control =
        json!({"type":"toggle","key":"fast_mode","label":"Fast Mode","inheritsSettings":true});
    if let Some(inherited) = inherited {
        control["defaultValue"] = json!(inherited);
    }
    control
}

/// The permission mode Claude Code starts a session in when nobody chose one, as it reports it.
pub(super) fn native_mode(ready: &Value) -> Option<String> {
    let mode = ready["response"]["current_permission_mode"].as_str()?;
    claude_modes()
        .iter()
        .any(|known| known["id"] == mode)
        .then(|| mode.to_owned())
}

/**
 * The models Claude Code offers, marked with what a session starts with when nobody chose: the
 * model of the conversation's last reply when it resumes one, else the one its settings name (its
 * `/model` menu entry, `default` when they name none), and each model's saved effort.
 */
pub(super) fn native_models(ready: &Value, provider: &str, resumed: Option<&str>) -> Vec<Value> {
    let entries = ready["response"]["models"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let resolved = |entry: &Value| {
        entry["resolvedModel"]
            .as_str()
            .or_else(|| entry["value"].as_str())
            .map(canonical_model)
    };
    let settings = &ready["settings"];
    let applied = settings["applied"]["model"].as_str().map(canonical_model);
    let by_model = |model: &str| {
        let model = canonical_model(model);
        entries
            .iter()
            .position(|entry| {
                entry["value"] != "default" && resolved(entry).as_ref() == Some(&model)
            })
            .or_else(|| {
                entries
                    .iter()
                    .position(|entry| resolved(entry).as_ref() == Some(&model))
            })
    };
    let chosen = if let Some(model) = resumed {
        by_model(model)
    } else {
        let named = settings["effective"]["model"].as_str().unwrap_or("default");
        entries
            .iter()
            .position(|entry| {
                entry["value"] == named && (applied.is_none() || resolved(entry) == applied)
            })
            .or_else(|| applied.as_deref().and_then(by_model))
    };
    let efforts = &settings["effective"]["modelSettings"];
    let mut listed = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(mut model) = model_info(entry, provider) else {
            continue;
        };
        let id = resolved(entry);
        let saved = id
            .as_deref()
            .and_then(|id| efforts[id]["effortLevel"].as_str());
        // What Claude applies covers a level from the environment or older settings too.
        let effort = settings["applied"]["effort"]
            .as_str()
            .filter(|_| resumed.is_none() && applied.is_some() && id == applied)
            .or(saved);
        if let Some(effort) = effort.filter(|effort| {
            model["thinkingOptions"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["id"] == *effort))
        }) {
            model["defaultThinkingOptionId"] = json!(effort);
        }
        if chosen == Some(index) {
            model["isDefault"] = json!(true);
        }
        listed.push(model);
    }
    listed
}

/// The name Claude Code keys a model's settings by: without its context-window suffix or date.
pub(super) fn canonical_model(model: &str) -> String {
    let model = model.trim();
    let model = model
        .strip_suffix("[1m]")
        .or_else(|| model.strip_suffix("[1M]"))
        .unwrap_or(model);
    match model.rsplit_once('-') {
        Some((name, date)) if date.len() == 8 && date.bytes().all(|byte| byte.is_ascii_digit()) => {
            name.to_owned()
        }
        _ => model.to_owned(),
    }
}

/// The model a `/model` menu entry runs, or the ID itself when no entry names it.
fn resolved_model(entries: &Value, id: &str) -> String {
    entries
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["value"] == id)
        .and_then(|entry| entry["resolvedModel"].as_str())
        .map_or_else(|| canonical_model(id), canonical_model)
}

/**
 * The `/model` menu entry for a model Claude Code runs: the one typed after `/model` if it runs
 * that model, else a named one before `default`.
 */
fn catalog_model(entries: &Value, model: &str, typed: Option<&str>) -> String {
    let model = canonical_model(model);
    let entries = entries.as_array().map(Vec::as_slice).unwrap_or_default();
    let runs = |entry: &&Value| {
        entry["value"].is_string()
            && entry["resolvedModel"]
                .as_str()
                .is_some_and(|resolved| canonical_model(resolved) == model)
    };
    let typed = typed.map(str::trim).filter(|typed| !typed.is_empty());
    entries
        .iter()
        .filter(runs)
        .find(|entry| typed.is_some_and(|typed| entry["value"] == typed))
        .or_else(|| {
            entries
                .iter()
                .filter(runs)
                .find(|entry| entry["value"] != "default")
        })
        .or_else(|| entries.iter().find(runs))
        .and_then(|entry| entry["value"].as_str())
        .map_or(model, str::to_owned)
}

pub(super) fn commands_for_web(raw: &Value) -> Vec<Value> {
    let mut commands = raw
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|command| {
            Some(json!({
                "name":command["name"].as_str()?,
                "description":command["description"].as_str().unwrap_or_default(),
                "argumentHint":command["argumentHint"].as_str().unwrap_or_default(),
                "kind":command["kind"].as_str().unwrap_or("command"),
            }))
        })
        .collect::<Vec<_>>();
    if !commands.iter().any(|command| command["name"] == "rewind") {
        commands.push(json!({"name":"rewind","description":"Rewind the conversation or files","argumentHint":"","kind":"command"}));
    }
    commands.sort_by(|left, right| left["name"].as_str().cmp(&right["name"].as_str()));
    commands
}

fn model_info(model: &Value, provider: &str) -> Option<Value> {
    let id = model["value"].as_str().or_else(|| model["id"].as_str())?;
    let label = model["displayName"].as_str().unwrap_or(id);
    let mut info = json!({"provider":provider,"id":id,"label":label});
    if let Some(description) = model["description"].as_str() {
        info["description"] = json!(description);
    }
    if let Some(default) = model["isDefault"].as_bool() {
        info["isDefault"] = json!(default);
    }
    let thinking = model["supportedEffortLevels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|effort| {
            let id = effort.as_str()?;
            Some(json!({"id":id,"label":id}))
        })
        .collect::<Vec<_>>();
    if !thinking.is_empty() {
        info["thinkingOptions"] = json!(thinking);
    }
    Some(info)
}

async fn receive(process: &mut Option<ClaudeProcess>) -> DaemonResult<ProcessEvent> {
    if let Some(process) = process {
        process.next_event().await
    } else {
        future::pending().await
    }
}

fn closed() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.claude.notConnected"
    ))
}

pub(super) fn tool_row(tool: &Value, status: &str, output: Value, failed: bool) -> Value {
    if tool["name"] == "ExitPlanMode"
        && let Some(plan) = tool["input"]["plan"].as_str()
    {
        let terminal = matches!(status, "completed" | "failed");
        let mut item = json!({"type":"tool_call","callId":tool["id"],
            "name":if terminal { "plan_approval" } else { "ExitPlanMode" },
            "status":if terminal { "completed" } else { status },"error":null,
            "detail":{"type":"plan","text":plan},
        });
        if terminal {
            item["metadata"] = json!({"approved":!failed});
        }
        return item;
    }
    let error = if failed {
        json!({"message":"Claude Code tool failed","output":output})
    } else {
        Value::Null
    };
    let detail = super::claude_tools::detail(tool, output);
    json!({"type":"tool_call","name":tool["name"],"callId":tool["id"],"status":status,"error":error,
        "detail":detail,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn restricted_mode_starts_without_bypass_allowed() {
        let env = ShellEnvironment::from([("IS_SANDBOX".into(), "1".into())]);
        assert!(may_bypass(&env, &["--safe-mode".into()]));
        assert!(!may_bypass(&env, &["--restricted".into()]));
    }
    use std::{path::PathBuf, time::Duration};

    #[tokio::test]
    #[ignore = "requires a local Claude Messages fixture and its executable"]
    async fn actual_claude_turn_and_permission_calls_run_in_rust() {
        let root = PathBuf::from(std::env::var_os("STOA_CLAUDE_PROBE_ROOT").unwrap());
        let cwd = root.join("project");
        #[cfg(feature = "test-support")]
        if crate::agent_runtime::native::selected("claude") {
            let catalog = crate::agent_runtime::native::draft_catalog_request(
                &root.join("draft-host"),
                "claude",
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
            let state = root.join("settings-state");
            let saved = crate::agent_runtime::native::save_claude_settings(
                &state,
                "claude",
                &cwd,
                &json!({"options":{"fast_mode":false}}),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(saved["saved"], json!(["option:fast_mode"]));
            let config = PathBuf::from(std::env::var_os("CLAUDE_CONFIG_DIR").unwrap());
            let preferences: Value =
                serde_json::from_slice(&std::fs::read(config.join("settings.json")).unwrap())
                    .unwrap();
            assert_eq!(preferences["fastMode"], false);
        }
        let executable = root.join("bin/claude");
        let env = std::env::vars().collect::<ShellEnvironment>();
        let pane = PaneId::new();
        let (session, snapshot, mut events) = ClaudeLive::open(
            &executable,
            pane,
            &cwd,
            json!({"model":"sonnet","modeId":"default"}),
            &env,
            None,
        )
        .await
        .unwrap();
        assert!(session.is_alive());
        assert_eq!(snapshot["provider"], "claude");

        async fn wait_for(events: &mut mpsc::Receiver<Value>, kind: &str) -> Value {
            tokio::time::timeout(Duration::from_secs(18), async {
                loop {
                    let next = events.recv().await.expect("Rust session still active");
                    assert!(next["disconnected"].is_null(), "{next}");
                    assert_ne!(next["event"]["type"], "turn_failed", "{next}");
                    if next["event"]["type"] == kind {
                        return next;
                    }
                }
            })
            .await
            .unwrap_or_else(|_| panic!("Claude did not emit {kind}"))
        }

        session
            .call("send", json!([{"text":"probe:approve-write"},"write"]))
            .await
            .unwrap();
        let pending = wait_for(&mut events, "permission_requested").await;
        assert_eq!(pending["event"]["request"]["name"], "Write");
        assert!(!cwd.join("approved.txt").exists());
        assert_eq!(session.call("releaseIdle", json!([])).await.unwrap(), false);
        let settings = session
            .call("configure", json!([{"thinkingOptionId":"medium"}]))
            .await
            .unwrap();
        assert_eq!(settings["agent"]["thinkingOptionId"], "medium");
        assert_eq!(
            settings["configureNotice"]["messageText"]["kind"],
            "notice.thinkingAppliesNextTurn"
        );
        assert_eq!(
            session.call("activity", json!([])).await.unwrap()["pendingPermissions"],
            1
        );
        session
            .call(
                "respond",
                json!([pending["event"]["request"]["id"], {"behavior":"allow"}]),
            )
            .await
            .unwrap();
        let completed = wait_for(&mut events, "turn_completed").await;
        assert_eq!(completed["completionText"], "probe:tool-result-observed");
        assert_eq!(
            std::fs::read_to_string(cwd.join("approved.txt")).unwrap(),
            "approved\n"
        );

        session
            .call("send", json!([{"text":"probe:ask-question"},"question"]))
            .await
            .unwrap();
        let pending = wait_for(&mut events, "permission_requested").await;
        assert_eq!(pending["event"]["request"]["name"], "AskUserQuestion");
        session.call("respond", json!([pending["event"]["request"]["id"], {
            "behavior":"allow", "updatedInput":{"answers":{"Which test label should I use?":"Green"}},
        }])).await.unwrap();
        wait_for(&mut events, "turn_completed").await;

        session
            .call("send", json!([{"text":"probe:cancel-write"},"will-cancel"]))
            .await
            .unwrap();
        wait_for(&mut events, "permission_requested").await;
        let replacement = session
            .call(
                "send",
                json!([{"text":"probe:after-interrupt"},"replacement","interrupt"]),
            )
            .await
            .unwrap();
        assert_eq!(replacement["disposition"], "turn_started");
        let ended = wait_for(&mut events, "turn_completed").await;
        assert_eq!(ended["completionText"], "probe:turn-completed");
        assert!(!cwd.join("cancelled.txt").exists());

        let page = session.call("history", json!([{"limit":0}])).await.unwrap();
        assert_eq!(page["rows"][0]["item"]["clientMessageId"], "write");
        assert!(page["rows"].to_string().contains("probe:ask-question"));
        session.close().await;

        let id = snapshot["sessionId"].as_str().unwrap();
        let (resumed, snapshot, mut events) = ClaudeLive::open(
            &executable,
            pane,
            &cwd,
            json!({"model":"sonnet","modeId":"default"}),
            &env,
            Some(id),
        )
        .await
        .unwrap();
        assert_eq!(snapshot["sessionId"], id);
        assert!(
            snapshot["timeline"]["rows"]
                .to_string()
                .contains("probe:approve-write")
        );
        resumed
            .call(
                "send",
                json!([{"text":"probe:resumed-in-rust"},"follow-up"]),
            )
            .await
            .unwrap();
        wait_for(&mut events, "turn_completed").await;
        resumed.close().await;

        let peer_name = std::env::var("STOA_CLAUDE_PROBE_PEER_NAME").unwrap();
        let (receiver, _, mut receiver_events) = ClaudeLive::open(
            &executable,
            PaneId::new(),
            &cwd,
            json!({"model":"sonnet","modeId":"default","title":peer_name}),
            &env,
            None,
        )
        .await
        .unwrap();
        let (sender, _, mut sender_events) = ClaudeLive::open(
            &executable,
            PaneId::new(),
            &cwd,
            json!({"model":"sonnet","modeId":"default","title":"native-probe-sender"}),
            &env,
            None,
        )
        .await
        .unwrap();
        sender
            .call(
                "send",
                json!([{"text":"probe:send-to-idle-peer"},"sender-prompt"]),
            )
            .await
            .unwrap();
        wait_for(&mut sender_events, "turn_completed").await;
        let end = wait_for(&mut receiver_events, "turn_completed").await;
        assert_eq!(end["completionText"], "probe:peer-turn-completed");
        let history = receiver
            .call("history", json!([{"limit":0}]))
            .await
            .unwrap();
        let prompt = &history["rows"][0]["item"];
        assert_eq!(prompt["text"], "probe:peer-message-from-another-session");
        assert_eq!(prompt["sender"]["name"], "native-probe-sender");
        sender.close().await;
        receiver.close().await;

        let (parent, parent_snapshot, mut child_events) = ClaudeLive::open(
            &executable,
            PaneId::new(),
            &cwd,
            json!({"model":"sonnet","modeId":"default"}),
            &env,
            None,
        )
        .await
        .unwrap();
        parent
            .call("send", json!([{"text":"probe:start-child"},"child"]))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(18), async {
            loop {
                let event = child_events.recv().await.unwrap();
                assert!(event["disconnected"].is_null(), "{event}");
                assert_ne!(event["event"]["type"], "turn_failed", "{event}");
                if event["event"]["type"] == "permission_requested" {
                    assert_eq!(event["event"]["request"]["name"], "Agent");
                    parent
                        .call(
                            "respond",
                            json!([event["event"]["request"]["id"],{"behavior":"allow"}]),
                        )
                        .await
                        .unwrap();
                }
                if event["event"]["type"] == "turn_completed" {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let state = parent.call("snapshot", json!([])).await.unwrap();
        let children = state["subagents"].as_array().unwrap();
        assert_eq!(children.len(), 1, "{state}");
        let child = parent
            .call("subagentHistory", json!([children[0]["id"],{"limit":0}]))
            .await
            .unwrap();
        assert!(
            child["rows"].to_string().contains("probe:child-answer"),
            "{child}"
        );
        assert!(
            !state["timeline"]["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| {
                    row["item"]["type"] == "assistant_message"
                        && row["item"]["text"] == "probe:child-answer"
                })
        );
        parent.close().await;
        let (reopened, restored, _) = ClaudeLive::open(
            &executable,
            PaneId::new(),
            &cwd,
            json!({"model":"sonnet","modeId":"default"}),
            &env,
            parent_snapshot["sessionId"].as_str(),
        )
        .await
        .unwrap();
        assert_eq!(
            restored["subagents"][0]["id"], children[0]["id"],
            "{restored}"
        );
        let history = reopened
            .call("subagentHistory", json!([children[0]["id"],{"limit":0}]))
            .await
            .unwrap();
        assert!(
            history["rows"].to_string().contains("probe:child-answer"),
            "{history}"
        );
        reopened.close().await;

        let (undo, before, mut undo_events) = ClaudeLive::open(
            &executable,
            PaneId::new(),
            &cwd,
            json!({"model":"sonnet","modeId":"default"}),
            &env,
            None,
        )
        .await
        .unwrap();
        for text in ["probe:rewind-keep", "probe:rewind-discard"] {
            undo.call("send", json!([{"text":text},text]))
                .await
                .unwrap();
            wait_for(&mut undo_events, "turn_completed").await;
        }
        let page = undo.call("history", json!([{"limit":0}])).await.unwrap();
        let prompt = page["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["item"]["text"] == "probe:rewind-discard")
            .unwrap();
        let rewound = undo
            .call(
                "rewind",
                json!([prompt["item"]["messageId"], "conversation"]),
            )
            .await
            .unwrap();
        assert_eq!(rewound["sessionId"], before["sessionId"]);
        assert_eq!(rewound["agent"]["rewindPending"], true);
        assert_eq!(undo.call("releaseIdle", json!([])).await.unwrap(), false);
        assert!(
            !rewound["timeline"]["rows"]
                .to_string()
                .contains("probe:rewind-discard")
        );
        undo.call(
            "send",
            json!([{"text":"probe:rewind-new-branch"},"rewound"]),
        )
        .await
        .unwrap();
        wait_for(&mut undo_events, "turn_completed").await;
        undo.close().await;

        // A released session resumes without starting its process until it is prepared.
        let (resumed, opened, mut events) = ClaudeLive::open_with(
            Launch {
                executable: executable.clone(),
                cwd: cwd.clone(),
                settings: json!({"model":"sonnet","modeId":"default"}),
                env,
                provider: "claude".into(),
                arguments: Vec::new(),
                thin_host: None,
            },
            pane,
            Some(id),
            true,
        )
        .await
        .unwrap();
        assert_eq!(opened["sessionId"], id);
        assert_eq!(
            resumed.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        assert_eq!(resumed.call("prepare", json!([])).await.unwrap(), true);
        resumed
            .call(
                "send",
                json!([{"text":"probe:resumed-via-host"},"host-prompt"]),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(18), async {
            loop {
                let envelope = events.recv().await.unwrap();
                assert!(envelope["disconnected"].is_null(), "{envelope}");
                assert_ne!(envelope["event"]["type"], "turn_failed", "{envelope}");
                if envelope["event"]["type"] == "turn_completed" {
                    assert_eq!(envelope["completionText"], "probe:turn-completed");
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(resumed.call("releaseIdle", json!([])).await.unwrap(), true);
        assert_eq!(
            resumed.call("activity", json!([])).await.unwrap()["processRunning"],
            false
        );
        resumed.close().await;
    }

    /// A stand-in Claude Code: it writes the name it runs under to `entrypoint`, answers each
    /// control request with `<subtype>.json` (or `{}`),
    /// logs its subtype to `controls.log` and each answer it gets to `responses.log`, and answers
    /// the nth message with `turn-<n>.jsonl`,
    /// where `@UUID@` stands for that message's UUID. It exits after a turn with an
    /// `exit-after-turn-<n>.json` file, and sends `later.jsonl` of its own once that file appears.
    fn scripted_claude(turns: &[&str], files: &[(&str, Value)]) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("stoa-claude-script-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let script = root.join("claude");
        std::fs::write(
            &script,
            r#"#!/bin/sh
dir=$(dirname "$0")
printf '%s' "$CLAUDE_CODE_ENTRYPOINT" > "$dir/entrypoint"
n=0
(while [ ! -f "$dir/later.jsonl" ]; do sleep 0.05; done; cat "$dir/later.jsonl") &
later=$!
while IFS= read -r line; do
  case "$line" in
    *'"type":"control_request"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      sub=$(printf '%s\n' "$line" | sed -n 's/.*"subtype":"\([^"]*\)".*/\1/p')
      echo "$sub" >> "$dir/controls.log"
      body='{}'
      [ -f "$dir/$sub.json" ] && body=$(cat "$dir/$sub.json")
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":%s}}\n' "$id" "$body"
      ;;
    *'"type":"control_response"'*)
      printf '%s\n' "$line" >> "$dir/responses.log"
      ;;
    *'"type":"user"'*)
      n=$((n+1))
      uuid=$(printf '%s\n' "$line" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p')
      [ -f "$dir/turn-$n.jsonl" ] && sed "s/@UUID@/$uuid/g" "$dir/turn-$n.jsonl"
      if [ -f "$dir/exit-after-turn-$n.json" ]; then
        kill "$later" 2>/dev/null
        exit 1
      fi
      ;;
  esac
done
kill "$later" 2>/dev/null
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        for (index, turn) in turns.iter().enumerate() {
            std::fs::write(root.join(format!("turn-{}.jsonl", index + 1)), turn).unwrap();
        }
        for (name, body) in files {
            std::fs::write(root.join(format!("{name}.json")), body.to_string()).unwrap();
        }
        script
    }

    fn frames(frames: &[Value]) -> String {
        frames.iter().map(|frame| format!("{frame}\n")).collect()
    }

    /// The events up to and including the next end of a turn.
    async fn turn_events(events: &mut mpsc::Receiver<Value>) -> Vec<Value> {
        let mut seen = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let next = events.recv().await.expect("session still active");
                assert!(next["disconnected"].is_null(), "{next}");
                let kind = next["event"]["type"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                seen.push(next["event"].clone());
                if matches!(
                    kind.as_str(),
                    "turn_completed" | "turn_canceled" | "turn_failed"
                ) {
                    return;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no turn ended: {seen:#?}"));
        seen
    }

    fn items(events: &[Value]) -> Vec<&Value> {
        events
            .iter()
            .filter(|event| event["type"] == "timeline")
            .map(|event| &event["item"])
            .collect()
    }

    async fn scripted_session(
        turns: &[&str],
        files: &[(&str, Value)],
        settings: Value,
    ) -> (ClaudeLive, mpsc::Receiver<Value>, PathBuf) {
        let script = scripted_claude(turns, files);
        let cwd = script.parent().unwrap().to_owned();
        let env = std::env::vars().collect::<ShellEnvironment>();
        let (session, _, events) =
            ClaudeLive::open(&script, PaneId::new(), &cwd, settings, &env, None)
                .await
                .unwrap();
        // Under Stoa's own name, which Claude Code's `/resume` lists, never an `sdk-` one.
        assert_eq!(
            std::fs::read_to_string(cwd.join("entrypoint")).unwrap(),
            ENTRYPOINT
        );
        (session, events, cwd)
    }

    fn init(extra: Value) -> Value {
        let mut frame =
            json!({"type":"system","subtype":"init","session_id":"s","model":"claude-sonnet-5-5"});
        frame
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        frame
    }

    fn command_output(uuid: &str, command: &str, args: &str, output: &str) -> Value {
        json!({"type":"assistant","uuid":uuid,"parent_tool_use_id":null,
            "local_command_source":format!("<local-command-stdout>{output}</local-command-stdout>"),
            "local_command_run":{"command":command,"args":args},
            "message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":output}]}})
    }

    fn finished(result: &str, tokens: u64) -> Value {
        json!({"type":"result","subtype":"success","is_error":false,"result":result,
            "usage":{"output_tokens":tokens}})
    }

    #[tokio::test]
    async fn a_claude_exit_keeps_the_recorded_api_failure_after_the_error() {
        let error = json!({"type":"assistant","uuid":"api-failure","parentUuid":"prompt",
            "is_api_error_message":true,"error":"rate_limit",
            "timestamp":"2026-11-20T09:00:04.000Z",
            "message":{"id":"api-error","model":"<synthetic>","content":[
                {"type":"text","text":"API Error: rate limit"}]}});
        let output = frames(&[init(json!({})), error.clone()]);
        let (session, mut events, root) =
            scripted_session(&[&output], &[("exit-after-turn-1", Value::Null)], json!({})).await;
        let sent = session
            .call(
                "send",
                json!([{"text":"Check the document"},"client-prompt"]),
            )
            .await
            .unwrap();
        let live = tokio::time::timeout(Duration::from_secs(5), async {
            let mut rows = Vec::new();
            loop {
                let envelope = events.recv().await.expect("process exit notification");
                if envelope["disconnected"].is_string() {
                    break rows;
                }
                if matches!(
                    envelope["row"]["item"]["type"].as_str(),
                    Some("error" | "turn_outcome")
                ) {
                    assert_eq!(envelope["row"]["turnId"], sent["turnId"]);
                    rows.push(envelope["row"]["item"].clone());
                }
            }
        })
        .await
        .unwrap();

        let config = root.join("config");
        let project = config.join("projects/work");
        std::fs::create_dir_all(&project).unwrap();
        let native_id = Uuid::new_v4().to_string();
        let mut recorded_error = error;
        recorded_error
            .as_object_mut()
            .unwrap()
            .remove("is_api_error_message");
        recorded_error["isApiErrorMessage"] = json!(true);
        std::fs::write(project.join(format!("{native_id}.jsonl")), frames(&[
            json!({"type":"user","uuid":"prompt","parentUuid":null,"message":{"content":"Check the document"}}),
            recorded_error,
        ])).unwrap();
        let env =
            ShellEnvironment::from([("CLAUDE_CONFIG_DIR".into(), config.display().to_string())]);
        let replay = claude_history::read(&env, &root, &native_id).await.unwrap();
        let recorded = replay
            .rows
            .into_iter()
            .skip(1)
            .map(|row| row.item)
            .collect::<Vec<_>>();
        assert_eq!(
            recorded,
            [
                json!({"type":"error","message":"API Error: rate limit"}),
                json!({"type":"turn_outcome","outcome":"failed"}),
            ]
        );
        assert_eq!(live, recorded);
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn claude_sends_the_recorded_outcome_live_and_in_history() {
        // Sanitized Claude transcript entries. The SDK renames the assistant flags and also
        // sends a result, while the transcript keeps the terminal message itself.
        let api_error = json!({"type":"assistant","isApiErrorMessage":true,"error":"rate_limit",
            "message":{"id":"synthetic-error","model":"<synthetic>","content":[
                {"type":"text","text":"API Error: rate limit"}]}});
        let cases = [
            (vec![api_error.clone()], Some("failed")),
            (
                vec![json!({"type":"user","message":{"role":"user","content":[
                {"type":"text","text":"[Request interrupted by user]"}]}})],
                Some("interrupted"),
            ),
            (
                vec![json!({"type":"user","message":{"role":"user","content":[
                {"type":"text","text":"[Request interrupted by user for tool use]"}]}})],
                Some("interrupted"),
            ),
            (
                vec![json!({"type":"assistant","isAbortedMidStream":true,
                "message":{"id":"partial","content":[{"type":"text","text":"A partial reply"}]}})],
                Some("interrupted"),
            ),
            (
                vec![
                    json!({"type":"system","subtype":"api_error","retryAttempt":1,"maxRetries":10}),
                ],
                None,
            ),
            (
                vec![
                    api_error,
                    json!({"type":"assistant","message":{"id":"recovered",
                    "content":[{"type":"text","text":"Recovered and checked the document."}]}}),
                ],
                None,
            ),
        ];
        let mut transcript = Vec::new();
        let mut scripts = Vec::new();
        let mut parent = Value::Null;
        for (index, (records, status)) in cases.iter().enumerate() {
            let prompt = format!("prompt-{index}");
            transcript.push(json!({"type":"user","uuid":prompt,"parentUuid":parent,
                "message":{"content":"Check the document"}}));
            parent = json!(prompt);
            let mut script = vec![init(json!({}))];
            for (record_index, record) in records.iter().enumerate() {
                let mut record = record.clone();
                let uuid = format!("end-{index}-{record_index}");
                record["uuid"] = json!(uuid);
                record["parentUuid"] = parent;
                record["timestamp"] = json!("2026-11-20T09:00:04.000Z");
                transcript.push(record.clone());
                parent = json!(uuid);
                for (from, to) in [
                    ("isApiErrorMessage", "is_api_error_message"),
                    ("isAbortedMidStream", "aborted"),
                ] {
                    if let Some(value) = record.as_object_mut().unwrap().remove(from) {
                        record[to] = value;
                    }
                }
                if record["subtype"] == "api_error" {
                    record["subtype"] = json!("api_retry");
                }
                script.push(record);
            }
            let end = match status {
                Some("failed") => {
                    json!({"type":"result","is_error":true,"result":"API Error: rate limit"})
                }
                Some("interrupted") => {
                    json!({"type":"result","is_error":true,"terminal_reason":"aborted"})
                }
                _ => finished("Done", 0),
            };
            script.push(end);
            scripts.push(frames(&script));
        }
        let scripts = scripts.iter().map(String::as_str).collect::<Vec<_>>();
        let (session, mut events, root) = scripted_session(&scripts, &[], json!({})).await;
        let config = root.join("config");
        let projects = config.join("projects/work");
        std::fs::create_dir_all(&projects).unwrap();
        let native_id = Uuid::new_v4().to_string();
        std::fs::write(
            projects.join(format!("{native_id}.jsonl")),
            frames(&transcript),
        )
        .unwrap();
        let env = ShellEnvironment::from([(
            "CLAUDE_CONFIG_DIR".into(),
            config.to_string_lossy().into_owned(),
        )]);
        let replay = claude_history::read(&env, &root, &native_id).await.unwrap();
        let mut live = Vec::new();
        for (index, (_, status)) in cases.iter().enumerate() {
            let reply = session
                .call(
                    "send",
                    json!([{"text":"Check the document"},format!("client-{index}")]),
                )
                .await
                .unwrap();
            let mut turn = turn_events(&mut events).await;
            if *status == Some("failed") {
                assert!(
                    turn.iter()
                        .all(|event| event["item"]["type"] != "turn_outcome")
                );
                let next = tokio::time::timeout(Duration::from_secs(5), events.recv())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(next["row"]["item"]["outcome"], "failed");
                turn.push(next["event"].clone());
                let snapshot = session.call("snapshot", json!([])).await.unwrap();
                let rows = snapshot["timeline"]["rows"].as_array().unwrap();
                assert!(
                    rows.windows(2)
                        .any(|pair| pair[0]["item"]["type"] == "error"
                            && pair[1]["item"]["outcome"] == "failed"
                            && pair[0]["turnId"] == pair[1]["turnId"])
                );
            }
            let outcomes = turn
                .iter()
                .filter(|event| event["item"]["type"] == "turn_outcome")
                .collect::<Vec<_>>();
            assert_eq!(outcomes.len(), usize::from(status.is_some()), "{turn:#?}");
            if let Some(status) = status {
                let event = outcomes[0];
                assert_eq!(event["item"]["outcome"], *status);
                assert_eq!(event["turnId"], reply["turnId"]);
                live.push(event["item"].clone());
            }
        }
        let recorded = replay
            .rows
            .iter()
            .filter(|row| row.item["type"] == "turn_outcome")
            .map(|row| row.item.clone())
            .collect::<Vec<_>>();
        assert_eq!(live, recorded);
        assert!(
            replay
                .rows
                .windows(2)
                .any(|pair| pair[0].item["message"] == "API Error: rate limit"
                    && pair[1].item["outcome"] == "failed"
                    && pair[0].turn == pair[1].turn)
        );
        session.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_commands_output_is_a_notice_and_the_pane_follows_its_model_and_effort() {
        let output = "Set model to `Sonnet 5.5` for this session only";
        let turn = frames(&[
            init(json!({"mcp_servers":[{"name":"broken","status":"failed"},
                {"name":"mail","status":"needs-auth"},{"name":"docs","status":"connected"}]})),
            command_output("o1", "model", "sonnet", output),
            json!({"type":"user","uuid":"@UUID@","isReplay":true,"parent_tool_use_id":null,
                "message":{"role":"user","content":"<command-name>/model</command-name>\n<command-args>sonnet</command-args>"}}),
            finished(output, 0),
        ]);
        let models = json!({"commands":[{"name":"model"}],"models":[
            {"value":"default","resolvedModel":"claude-opus-5-5"},
            {"value":"sonnet","resolvedModel":"claude-sonnet-5-5"},
            {"value":"haiku","resolvedModel":"claude-haiku-5-5"}]});
        let applied = json!({"applied":{"model":"claude-sonnet-5-5","effort":"low"}});
        let (session, mut events, root) = scripted_session(
            &[&turn],
            &[("initialize", models), ("get_settings", applied)],
            json!({"model":"haiku","thinkingOptionId":"high"}),
        )
        .await;
        session
            .call("send", json!([{"text":"/model sonnet"},"m"]))
            .await
            .unwrap();
        let seen = turn_events(&mut events).await;
        let shown = items(&seen);
        assert!(
            !shown.iter().any(|item| item["type"] == "assistant_message"),
            "{seen:#?}"
        );
        assert!(
            shown
                .iter()
                .any(|item| item["type"] == "notification" && item["message"] == output)
        );
        let snapshot = session.call("snapshot", json!([])).await.unwrap();
        assert_eq!(snapshot["agent"]["model"], "sonnet", "{snapshot}");
        assert_eq!(snapshot["agent"]["thinkingOptionId"], "low");
        let warned = snapshot["agent"]["warnings"].as_array().unwrap();
        assert_eq!(warned.len(), 1, "{snapshot}");
        assert_eq!(warned[0]["server"], "broken");
        session.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn a_command_sent_while_a_turn_runs_waits_for_it_without_stopping_it() {
        let tick = "<task-notification>\n<task-id>m</task-id>\n<summary>Monitor event: \"ticks\"</summary>\n<event>tick 1</event>\n</task-notification>";
        let first = frames(&[
            init(json!({})),
            json!({"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"working"}]}}),
        ]);
        let queued = frames(&[
            json!({"type":"command_lifecycle","command_uuid":"@UUID@","state":"queued"}),
            json!({"type":"user","uuid":"ev","isReplay":true,"parent_tool_use_id":null,
                "origin":{"kind":"task-notification"},"message":{"role":"user","content":tick}}),
            finished("working", 5),
            json!({"type":"command_lifecycle","command_uuid":"@UUID@","state":"started"}),
            init(json!({})),
            command_output("o1", "context", "", "## Context Usage"),
            finished("## Context Usage", 0),
        ]);
        let compacted = frames(&[
            init(json!({})),
            json!({"type":"system","subtype":"status","status":"compacting"}),
            json!({"type":"system","subtype":"compact_boundary","uuid":"b",
                "compact_metadata":{"trigger":"manual","preserved_messages":{"uuids":["o1"]}}}),
            command_output("o1", "context", "", "## Context Usage"),
            json!({"type":"user","uuid":"c","isReplay":true,"parent_tool_use_id":null,
                "message":{"role":"user","content":"<local-command-stdout>Compacted </local-command-stdout>"}}),
            finished("", 0),
        ]);
        let stopped = frames(&[
            init(json!({})),
            json!({"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"Rivers are"}]}}),
            json!({"type":"user","uuid":"i","parent_tool_use_id":null,
                "message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}),
            json!({"type":"result","subtype":"error_during_execution","is_error":true,"terminal_reason":"aborted","usage":{"output_tokens":0}}),
        ]);
        let (session, mut events, root) = scripted_session(
            &[&first, &queued, &compacted, &stopped],
            &[(
                "initialize",
                json!({"commands":[{"name":"context"},{"name":"compact"}]}),
            )],
            json!({}),
        )
        .await;
        session
            .call("send", json!([{"text":"work"},"w"]))
            .await
            .unwrap();
        let sent = session
            .call("send", json!([{"text":"/context"},"c","steer"]))
            .await
            .unwrap();
        assert_eq!(sent["disposition"], "queued");
        let running = turn_events(&mut events).await;
        let shown = items(&running);
        assert_eq!(running.last().unwrap()["type"], "turn_completed");
        assert!(
            shown.iter().any(|item| item["name"] == "task_notification"
                && item["detail"]["label"] == "Monitor event: \"ticks\""),
            "{running:#?}"
        );
        assert!(!shown.iter().any(|item| item["text"] == "/context"));
        let command = turn_events(&mut events).await;
        let shown = items(&command);
        assert_eq!(shown[0]["text"], "/context", "{command:#?}");
        assert_eq!(shown[1]["message"], "## Context Usage");
        let controls = std::fs::read_to_string(root.join("controls.log")).unwrap();
        assert!(!controls.contains("interrupt"), "{controls}");

        session
            .call("send", json!([{"text":"/compact"},"k"]))
            .await
            .unwrap();
        let compaction = turn_events(&mut events).await;
        let notices = items(&compaction)
            .into_iter()
            .filter(|item| item["type"] == "notification")
            .map(|item| item["message"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(notices, ["Compacted"], "{compaction:#?}");

        session
            .call("send", json!([{"text":"essay"},"e"]))
            .await
            .unwrap();
        let canceled = turn_events(&mut events).await;
        assert_eq!(canceled.last().unwrap()["type"], "turn_canceled");
        assert!(
            items(&canceled)
                .iter()
                .any(|item| { item["messageText"]["kind"] == "claude.turnInterrupted" })
        );

        let refused = session.call("send", json!([{"text":"!pwd"},"b"])).await;
        assert!(refused.is_err());
        session.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    /// A Monitor event that wakes the idle session is only written to its transcript: the turn it
    /// began shows it first, as the reopened conversation does, and the reply follows.
    #[tokio::test]
    async fn a_task_notice_that_wakes_the_session_shows_before_its_reply() {
        let first = frames(&[
            init(json!({})),
            json!({"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"watching"}]}}),
            finished("watching", 5),
        ]);
        let script = scripted_claude(&[&first], &[]);
        let root = script.parent().unwrap().to_owned();
        let transcript = root.join("config/projects/work/s.jsonl");
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, "").unwrap();
        let mut env = std::env::vars().collect::<ShellEnvironment>();
        env.insert(
            "CLAUDE_CONFIG_DIR".into(),
            root.join("config").to_string_lossy().into_owned(),
        );
        let (session, _, mut events) =
            ClaudeLive::open(&script, PaneId::new(), &root, json!({}), &env, None)
                .await
                .unwrap();
        session
            .call("send", json!([{"text":"watch"},"w"]))
            .await
            .unwrap();
        turn_events(&mut events).await;

        let tick = "<task-notification>\n<task-id>m</task-id>\n<summary>Monitor event: \"ticks\"</summary>\n<event>tick 1</event>\n</task-notification>";
        let woke = json!({"type":"user","uuid":"ev","origin":{"kind":"task-notification"},
            "message":{"role":"user","content":tick}});
        std::fs::write(&transcript, format!("{woke}\n")).unwrap();
        let later = frames(&[
            json!({"type":"system","subtype":"session_state_changed","state":"running"}),
            init(json!({})),
            json!({"type":"system","subtype":"status","status":"requesting"}),
            json!({"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"tick 1"}]}}),
            finished("tick 1", 3),
        ]);
        std::fs::write(root.join("later.part"), later).unwrap();
        std::fs::rename(root.join("later.part"), root.join("later.jsonl")).unwrap();
        let woken = turn_events(&mut events).await;
        let shown = items(&woken)
            .into_iter()
            .filter(|item| item["type"] != "notification")
            .collect::<Vec<_>>();
        assert_eq!(shown.len(), 2, "{woken:#?}");
        assert_eq!(shown[0]["callId"], "task_notification_ev");
        assert_eq!(shown[0]["detail"]["label"], "Monitor event: \"ticks\"");
        assert_eq!(shown[1]["text"], "tick 1");
        session.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn a_claude_question_takes_written_words() {
        let ask = frames(&[
            init(json!({})),
            json!({"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool",
                "tool_name":"AskUserQuestion","tool_use_id":"t","input":{"questions":[
                    {"question":"Which name?","header":"Name","multiSelect":false,
                        "options":[{"label":"mul"},{"label":"times"}]}]}}}),
        ]);
        let (session, mut events, root) = scripted_session(&[&ask], &[], json!({})).await;
        session
            .call("send", json!([{"text":"ask"},"a"]))
            .await
            .unwrap();
        let asked = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let next = events.recv().await.unwrap();
                if next["event"]["type"] == "permission_requested" {
                    return next["event"]["request"].clone();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(asked["input"]["questions"][0]["allowOther"], true);
        let input = question_answer(
            &json!({"questions":[{"question":"Which name?","header":"Name","options":[]}]}),
            &json!({"answers":{"Name":"product"}}),
        )
        .unwrap();
        assert_eq!(input["answers"]["Which name?"], "product");
        session.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    /// Claude Code's answers for the terminal's choices: "don't ask again" saves the request's
    /// suggestions, No without words stops the turn, and a plan goes on in the mode chosen.
    #[tokio::test]
    async fn approvals_answer_with_the_terminals_choices() {
        let suggestion = json!({"type":"addRules","behavior":"allow","destination":"localSettings",
            "rules":[{"toolName":"Bash","ruleContent":"mkdir:*"}]});
        let ask = |id: &str, tool: &str, input: Value| {
            json!({"type":"control_request","request_id":id,"request":{"subtype":"can_use_tool",
                "tool_name":tool,"tool_use_id":format!("tool-{id}"),"input":input,
                "permission_suggestions":[suggestion]}})
        };
        let turn = frames(&[
            init(json!({})),
            ask("always", "Bash", json!({"command":"mkdir out"})),
            ask("refuse", "Bash", json!({"command":"rm -r out"})),
            ask("plan", "ExitPlanMode", json!({"plan":"1. Do it."})),
        ]);
        let (session, mut events, root) = scripted_session(&[&turn], &[], json!({})).await;
        session
            .call("send", json!([{"text":"go"},"g"]))
            .await
            .unwrap();
        let mut offered = HashMap::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while offered.len() < 3 {
                let next = events.recv().await.unwrap();
                if next["event"]["type"] == "permission_requested" {
                    let request = next["event"]["request"].clone();
                    offered.insert(request["id"].as_str().unwrap().to_owned(), request);
                }
            }
        })
        .await
        .unwrap();
        let labels = |id: &str| {
            offered[id]["actions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|action| action["label"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        let cwd = claude_approvals::home_relative(
            &root.to_string_lossy(),
            std::env::var("HOME").ok().as_deref(),
        );
        assert_eq!(
            labels("always"),
            [
                "Yes".to_owned(),
                format!("Yes, and don't ask again for mkdir commands in {cwd}"),
                "No".to_owned(),
            ]
        );
        assert_eq!(
            labels("plan"),
            [
                "Yes, auto-accept edits",
                "Yes, manually approve edits",
                "No, keep planning"
            ]
        );
        for (id, answer) in [
            (
                "always",
                json!({"behavior":"allow","selectedActionId":"yes-dont-ask-again"}),
            ),
            ("refuse", json!({"behavior":"deny","selectedActionId":"no"})),
            (
                "plan",
                json!({"behavior":"allow","selectedActionId":"yes-default"}),
            ),
        ] {
            session.call("respond", json!([id, answer])).await.unwrap();
        }
        let answers = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let log = std::fs::read_to_string(root.join("responses.log")).unwrap_or_default();
                let answers = log
                    .lines()
                    .map(|line| serde_json::from_str::<Value>(line).unwrap()["response"].clone())
                    .filter(|answer| answer["request_id"] != Value::Null)
                    .map(|answer| {
                        (
                            answer["request_id"].as_str().unwrap().to_owned(),
                            answer["response"].clone(),
                        )
                    })
                    .collect::<HashMap<_, _>>();
                if ["always", "refuse", "plan"]
                    .iter()
                    .all(|id| answers.contains_key(*id))
                {
                    return answers;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(answers["always"]["updatedPermissions"], json!([suggestion]));
        assert_eq!(
            answers["always"]["decisionClassification"],
            "user_permanent"
        );
        assert_eq!(answers["refuse"]["behavior"], "deny");
        assert_eq!(answers["refuse"]["interrupt"], true);
        assert_eq!(answers["plan"]["behavior"], "allow");
        let controls = std::fs::read_to_string(root.join("controls.log")).unwrap();
        assert!(controls.contains("set_permission_mode"), "{controls}");
        session.close().await;
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn scheduled_prompts_keep_the_process_until_a_stop_reports_none() {
        let mut crons = SessionCrons::default();
        assert!(crons.none());
        crons.observe(&json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","name":"ScheduleWakeup"}]}}));
        assert!(!crons.none());
        crons.stopped(&json!({"session_crons":[{"id":"a"}]}));
        assert!(!crons.none());
        crons.stopped(&json!({"session_crons":[]}));
        assert!(crons.none());
    }

    fn ready(settings: Value) -> Value {
        let model = |value: &str, resolved: &str| {
            json!({"value":value,"resolvedModel":resolved,"displayName":value,
                "supportedEffortLevels":["low","medium","high","xhigh","max"]})
        };
        json!({
            "response":{
                "current_permission_mode":"bypassPermissions",
                "models":[
                    model("default","claude-opus-5-5"),
                    model("opus","claude-opus-5-5"),
                    model("sonnet","claude-sonnet-5-5"),
                    model("claude-haiku-4-5-20251001","claude-haiku-4-5-20251001"),
                ],
            },
            "settings":settings,
        })
    }

    fn marked(models: &[Value]) -> Vec<&str> {
        models
            .iter()
            .filter(|model| model["isDefault"] == true)
            .map(|model| model["id"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn a_new_session_shows_the_model_mode_and_effort_claude_code_applies() {
        let ready = ready(json!({
            "effective":{"model":"opus","modelSettings":{
                "claude-opus-5-5":{"effortLevel":"high"},
                "claude-haiku-4-5":{"effortLevel":"low"},
            }},
            "applied":{"model":"claude-opus-5-5","effort":"high"},
        }));
        let models = native_models(&ready, "claude", None);
        assert_eq!(marked(&models), ["opus"]);
        assert_eq!(models[1]["defaultThinkingOptionId"], "high");
        assert_eq!(models[3]["defaultThinkingOptionId"], "low");
        assert!(models[2].get("defaultThinkingOptionId").is_none());
        assert_eq!(native_mode(&ready).as_deref(), Some("bypassPermissions"));
    }

    #[test]
    fn settings_without_a_model_mark_the_menu_default() {
        let ready = ready(json!({"effective":{},"applied":{"model":"claude-opus-5-5"}}));
        assert_eq!(marked(&native_models(&ready, "claude", None)), ["default"]);
    }

    #[test]
    fn a_model_the_environment_applies_wins_over_the_settings_name() {
        let ready = ready(json!({
            "effective":{"model":"opus"},
            "applied":{"model":"claude-sonnet-5-5","effort":"medium"},
        }));
        let models = native_models(&ready, "claude", None);
        assert_eq!(marked(&models), ["sonnet"]);
        assert_eq!(models[2]["defaultThinkingOptionId"], "medium");
    }

    #[test]
    fn a_resumed_conversation_shows_its_last_reply_model() {
        let ready =
            ready(json!({"effective":{"model":"opus"},"applied":{"model":"claude-opus-5-5"}}));
        let models = native_models(&ready, "claude", Some("claude-haiku-4-5-20251001"));
        assert_eq!(marked(&models), ["claude-haiku-4-5-20251001"]);
        let models = native_models(&ready, "claude", Some("claude-sonnet-5-5"));
        assert_eq!(marked(&models), ["sonnet"]);
    }

    #[test]
    fn a_cli_that_reports_nothing_marks_nothing() {
        let ready =
            json!({"response":{"models":[{"value":"opus"}],"current_permission_mode":"unknown"}});
        assert!(marked(&native_models(&ready, "claude", None)).is_empty());
        assert_eq!(native_mode(&ready), None);
    }
}
