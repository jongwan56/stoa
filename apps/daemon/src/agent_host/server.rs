//! Thin Agent Process Host: owns provider CLI child processes, raw stdio replay buffers and
//! ACP child terminals so they outlive Daemon restarts and upgrades.
//!
//! All provider protocol interpretation, history loading, timeline state, search, catalog and
//! settings live in the Daemon (`crate::agent_runtime`). This process intentionally stays as thin
//! as `terminal_host` so Daemon changes rarely require replacing running Agent Hosts.
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};

use serde_json::{Value, json};
use stoa_domain::{DaemonId, PaneId};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    process::{Child, ChildStderr, ChildStdin},
    sync::{Mutex, broadcast, mpsc, oneshot},
};
use uuid::Uuid;

#[cfg(windows)]
use super::wire::pipe_name;
#[cfg(unix)]
use super::wire::socket_path;
use super::{
    GENERATION,
    acp_terminals::{Terminals, stop_tree, terminate_tree},
    wire::{
        ChildExit, HostErrorCode, PROTOCOL, RawEvent, Request, Response, SessionEnvironment,
        TempFileSpec, ThinChildState, ThinSessionState,
    },
};
use crate::{
    error::{DaemonError, DaemonResult},
    local_wire::{self, FrameReader},
    native_stdio::{self, Frame},
};

const WRITE_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_STOP_GRACE: Duration = Duration::from_secs(2);
const LIVE_CAPACITY: usize = 4_096;
const REPLAY_RAW_EVENTS: usize = 32_768;
const REPLAY_RAW_BYTES: usize = 16 * 1024 * 1024;
const LIVE_RAW_EVENTS: usize = 2_048;
const HARD_RAW_BYTES: usize = 64 * 1024 * 1024;
const MAX_BOOTSTRAP_EVENTS: usize = 128;
const MAX_BOOTSTRAP_BYTES: usize = 2 * 1024 * 1024;

/// Provider sessions this Host process holds, for `stoa.agent_host.sessions`.
static HELD_SESSIONS: AtomicI64 = AtomicI64::new(0);
/// Raw frames the held sessions keep for replay, for `stoa.agent_host.replay.events`.
static HELD_REPLAY_EVENTS: AtomicI64 = AtomicI64::new(0);
/// Serialized bytes of those raw frames, for `stoa.agent_host.replay.bytes`.
static HELD_REPLAY_BYTES: AtomicI64 = AtomicI64::new(0);

fn observe_sessions() {
    let meter = opentelemetry::global::meter("stoa.agent_host");
    meter
        .u64_observable_gauge("stoa.agent_host.sessions")
        .with_unit("{session}")
        .with_description("Provider sessions the Agent Host holds")
        .with_callback(|observer| {
            observer.observe(HELD_SESSIONS.load(Ordering::Relaxed).max(0) as u64, &[]);
        })
        .build();
    meter
        .u64_observable_gauge("stoa.agent_host.replay.events")
        .with_unit("{event}")
        .with_description("Events the Agent Host keeps for replay across its sessions")
        .with_callback(|observer| {
            observer.observe(
                HELD_REPLAY_EVENTS.load(Ordering::Relaxed).max(0) as u64,
                &[],
            );
        })
        .build();
    meter
        .u64_observable_gauge("stoa.agent_host.replay.bytes")
        .with_unit("By")
        .with_description("Serialized bytes of the events the Agent Host keeps for replay")
        .with_callback(|observer| {
            observer.observe(HELD_REPLAY_BYTES.load(Ordering::Relaxed).max(0) as u64, &[]);
        })
        .build();
}

#[derive(Clone)]
struct RawLogEntry {
    seq: u64,
    timestamp: Box<str>,
    text: Box<str>,
}

impl RawLogEntry {
    fn bytes(&self) -> usize {
        self.timestamp.len() + self.text.len()
    }
}

fn now_timestamp() -> String {
    format!("{:.3}", jiff::Timestamp::now())
}

/// Retained raw stdio frames for one child OS process, stored as compact JSON strings.
#[derive(Default)]
struct RawLog {
    next_seq: u64,
    bootstrap_end_seq: u64,
    checkpoint_seq: u64,
    bootstrap: Vec<RawLogEntry>,
    bootstrap_bytes: usize,
    tail: VecDeque<RawLogEntry>,
    tail_bytes: usize,
}

impl RawLog {
    fn push(&mut self, event: &RawEvent, timestamp: &str) -> u64 {
        self.next_seq += 1;
        let seq = self.next_seq;
        let Ok(text) = serde_json::to_string(event) else {
            return seq;
        };
        let (prev_events, prev_bytes) = (self.total_events(), self.total_bytes());
        let entry = RawLogEntry {
            seq,
            timestamp: timestamp.into(),
            text: text.into_boxed_str(),
        };
        self.tail_bytes += entry.bytes();
        self.tail.push_back(entry);
        self.trim();
        HELD_REPLAY_EVENTS.fetch_add(
            self.total_events() as i64 - prev_events as i64,
            Ordering::Relaxed,
        );
        HELD_REPLAY_BYTES.fetch_add(
            self.total_bytes() as i64 - prev_bytes as i64,
            Ordering::Relaxed,
        );
        seq
    }

    fn set_bootstrap_end(&mut self, seq: u64) {
        if seq <= self.bootstrap_end_seq {
            return;
        }
        let (prev_events, prev_bytes) = (self.total_events(), self.total_bytes());
        self.bootstrap_end_seq = seq;
        for entry in &self.tail {
            if entry.seq > seq {
                break;
            }
            if self
                .bootstrap
                .last()
                .is_some_and(|last| last.seq >= entry.seq)
            {
                continue;
            }
            if self.bootstrap.len() >= MAX_BOOTSTRAP_EVENTS
                || self.bootstrap_bytes + entry.bytes() > MAX_BOOTSTRAP_BYTES
            {
                break;
            }
            self.bootstrap_bytes += entry.bytes();
            self.bootstrap.push(entry.clone());
        }
        HELD_REPLAY_EVENTS.fetch_add(
            self.total_events() as i64 - prev_events as i64,
            Ordering::Relaxed,
        );
        HELD_REPLAY_BYTES.fetch_add(
            self.total_bytes() as i64 - prev_bytes as i64,
            Ordering::Relaxed,
        );
    }

    fn set_checkpoint(&mut self, seq: u64) {
        if seq > self.checkpoint_seq {
            let (prev_events, prev_bytes) = (self.total_events(), self.total_bytes());
            self.checkpoint_seq = seq;
            self.trim();
            HELD_REPLAY_EVENTS.fetch_add(
                self.total_events() as i64 - prev_events as i64,
                Ordering::Relaxed,
            );
            HELD_REPLAY_BYTES.fetch_add(
                self.total_bytes() as i64 - prev_bytes as i64,
                Ordering::Relaxed,
            );
        }
    }

    fn trim(&mut self) {
        while self.tail.len() > REPLAY_RAW_EVENTS
            || (self.tail_bytes > REPLAY_RAW_BYTES && self.tail.len() > LIVE_RAW_EVENTS)
        {
            let Some(front) = self.tail.front() else {
                break;
            };
            // Keep frames after the last completed turn checkpoint unless we hit the hard cap.
            if front.seq > self.checkpoint_seq && self.tail_bytes <= HARD_RAW_BYTES {
                break;
            }
            let Some(oldest) = self.tail.pop_front() else {
                break;
            };
            self.tail_bytes -= oldest.bytes();
        }
    }

    fn total_events(&self) -> usize {
        self.bootstrap.len() + self.tail.len()
    }

    fn total_bytes(&self) -> usize {
        self.bootstrap_bytes + self.tail_bytes
    }

    fn oldest(&self) -> u64 {
        self.tail
            .front()
            .map(|entry| entry.seq)
            .unwrap_or_else(|| self.next_seq.saturating_add(1))
    }

    fn after(&self, after: u64) -> Vec<(u64, RawEvent, String)> {
        let mut out = Vec::new();
        let mut last_emitted = after;
        if after == 0 && !self.bootstrap.is_empty() {
            for entry in &self.bootstrap {
                if entry.seq > last_emitted
                    && let Ok(event) = serde_json::from_str::<RawEvent>(&entry.text)
                {
                    last_emitted = entry.seq;
                    out.push((entry.seq, event, entry.timestamp.to_string()));
                }
            }
        }
        for entry in &self.tail {
            if entry.seq > last_emitted
                && let Ok(event) = serde_json::from_str::<RawEvent>(&entry.text)
            {
                last_emitted = entry.seq;
                out.push((entry.seq, event, entry.timestamp.to_string()));
            }
        }
        out
    }
}

impl Drop for RawLog {
    fn drop(&mut self) {
        HELD_REPLAY_EVENTS.fetch_sub(self.total_events() as i64, Ordering::Relaxed);
        HELD_REPLAY_BYTES.fetch_sub(self.total_bytes() as i64, Ordering::Relaxed);
    }
}

enum ChildCommand {
    Write {
        frame: Value,
        record_out: bool,
        reply: oneshot::Sender<DaemonResult<()>>,
    },
    EndInput {
        reply: oneshot::Sender<DaemonResult<()>>,
    },
    Stop {
        force: bool,
        drain_grace: Duration,
        reply: oneshot::Sender<()>,
    },
}

struct ManagedChild {
    process_id: Uuid,
    pid: Option<u32>,
    running: AtomicBool,
    exit: Mutex<Option<ChildExit>>,
    commands: mpsc::Sender<ChildCommand>,
    log: Mutex<RawLog>,
    live: broadcast::Sender<(u64, RawEvent, String)>,
    temp_files: Mutex<Vec<PathBuf>>,
}

impl ManagedChild {
    async fn record(&self, event: RawEvent) -> u64 {
        let timestamp = now_timestamp();
        let seq = {
            let mut log = self.log.lock().await;
            log.push(&event, &timestamp)
        };
        let _ = self.live.send((seq, event, timestamp));
        seq
    }

    async fn state(&self) -> ThinChildState {
        let log = self.log.lock().await;
        ThinChildState {
            process_id: self.process_id,
            pid: self.pid,
            running: self.running.load(Ordering::Acquire),
            oldest_seq: log.oldest(),
            current_seq: log.next_seq,
            bootstrap_end_seq: log.bootstrap_end_seq,
            checkpoint_seq: log.checkpoint_seq,
            exit: self.exit.lock().await.clone(),
        }
    }

    async fn stop(&self, force: bool, drain_grace: Duration) {
        let (reply, wait) = oneshot::channel();
        if self
            .commands
            .send(ChildCommand::Stop {
                force,
                drain_grace,
                reply,
            })
            .await
            .is_ok()
        {
            let _ = wait.await;
        }
        self.cleanup_temp_files().await;
    }

    async fn cleanup_temp_files(&self) {
        let paths = std::mem::take(&mut *self.temp_files.lock().await);
        for path in paths {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if let Ok(mut paths) = self.temp_files.try_lock() {
            for path in paths.drain(..) {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

struct ThinSession {
    pane_id: PaneId,
    meta: Mutex<SessionMeta>,
    child: Mutex<Option<Arc<ManagedChild>>>,
    terminals: Arc<Mutex<Terminals>>,
}

struct SessionMeta {
    provider: String,
    session_id: String,
    cwd: PathBuf,
    settings: Value,
    env: Option<SessionEnvironment>,
    vendor_meta: Value,
    busy: bool,
}

impl ThinSession {
    fn new(pane_id: PaneId, meta: SessionMeta) -> Arc<Self> {
        HELD_SESSIONS.fetch_add(1, Ordering::Relaxed);
        let (term_tx, mut term_rx) = mpsc::channel(16);
        let terminals = Arc::new(Mutex::new(Terminals::with_notifier(term_tx)));
        let session = Arc::new(Self {
            pane_id,
            meta: Mutex::new(meta),
            child: Mutex::new(None),
            terminals,
        });
        let weak = Arc::downgrade(&session);
        tokio::spawn(async move {
            while term_rx.recv().await.is_some() {
                let Some(session) = weak.upgrade() else {
                    break;
                };
                if let Some(child) = session.child.lock().await.clone() {
                    child.record(RawEvent::TerminalsChanged).await;
                }
            }
        });
        session
    }

    async fn snapshot(&self) -> ThinSessionState {
        let meta = self.meta.lock().await;
        let child = match self.child.lock().await.clone() {
            Some(child) => Some(child.state().await),
            None => None,
        };
        let terminals = self.terminals.lock().await.background();
        ThinSessionState {
            pane_id: self.pane_id,
            provider: meta.provider.clone(),
            session_id: meta.session_id.clone(),
            cwd: meta.cwd.clone(),
            settings: meta.settings.clone(),
            env: meta.env.clone(),
            vendor_meta: meta.vendor_meta.clone(),
            busy: meta.busy,
            child,
            terminals,
        }
    }
}

impl Drop for ThinSession {
    fn drop(&mut self) {
        HELD_SESSIONS.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Default)]
struct Host {
    sessions: Mutex<HashMap<PaneId, Arc<ThinSession>>>,
    reported_generation: Option<u16>,
}

/// Runs the Thin Agent Process Host on the state directory every Host of the Daemon shares.
/// A Host that runs beside another listens in `endpoint_dir` of its own; the first one listens in
/// the state directory.
pub async fn run(
    state_dir: &Path,
    endpoint_dir: Option<&Path>,
    _daemon_id: DaemonId,
) -> DaemonResult<()> {
    tokio::fs::create_dir_all(state_dir).await?;
    let endpoint_dir = endpoint_dir.unwrap_or(state_dir);
    tokio::fs::create_dir_all(endpoint_dir).await?;
    observe_sessions();
    let host = Arc::new(Host::default());
    #[cfg(unix)]
    run_unix(endpoint_dir, host).await?;
    #[cfg(windows)]
    run_windows(endpoint_dir, _daemon_id, host).await?;
    Ok(())
}

#[cfg(unix)]
async fn run_unix(endpoint_dir: &Path, host: Arc<Host>) -> DaemonResult<()> {
    use std::os::unix::fs::PermissionsExt;
    let path = socket_path(endpoint_dir);
    if tokio::net::UnixStream::connect(&path).await.is_ok() {
        return Err(DaemonError::configuration("Agent Host is already running"));
    }
    match tokio::fs::remove_file(&path).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = tokio::net::UnixListener::bind(&path)?;
    tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).await?;
    loop {
        let (stream, _) = listener.accept().await?;
        let host = Arc::clone(&host);
        tokio::spawn(async move {
            if let Err(error) = serve(stream, host).await {
                tracing::debug!(%error, "Thin Agent Host client disconnected");
            }
        });
    }
}

#[cfg(windows)]
async fn run_windows(
    endpoint_dir: &Path,
    daemon_id: DaemonId,
    host: Arc<Host>,
) -> DaemonResult<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let pipe = pipe_name(endpoint_dir, daemon_id);
    let mut first = true;
    loop {
        let server = ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create(&pipe)?;
        first = false;
        server.connect().await?;
        let host = Arc::clone(&host);
        tokio::spawn(async move {
            if let Err(error) = serve(server, host).await {
                tracing::debug!(%error, "Thin Agent Host client disconnected");
            }
        });
    }
}

#[cfg(all(test, unix))]
pub(crate) fn serve_thin(state_dir: &Path) -> tokio::task::JoinHandle<()> {
    serve_thin_at(state_dir, None)
}

#[cfg(all(unix, any(test, feature = "test-support")))]
pub(crate) fn serve_thin_at(
    endpoint_dir: &Path,
    generation: Option<u16>,
) -> tokio::task::JoinHandle<()> {
    std::fs::create_dir_all(endpoint_dir).expect("thin Host directory");
    let path = socket_path(endpoint_dir);
    let _ = std::fs::remove_file(&path);
    let listener = tokio::net::UnixListener::bind(&path).expect("thin Host socket");
    let host = Arc::new(Host {
        reported_generation: generation,
        ..Host::default()
    });
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let host = Arc::clone(&host);
            tokio::spawn(async move {
                let _ = serve(stream, host).await;
            });
        }
    })
}

async fn serve<S>(mut stream: S, host: Arc<Host>) -> DaemonResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut frames = FrameReader::default();
    let Request::Hello { protocol } = frames.read(&mut stream).await? else {
        return Err(DaemonError::configuration(
            "Agent Host connection must begin with hello",
        ));
    };
    if protocol != PROTOCOL {
        return Err(DaemonError::configuration(
            "Agent Host protocol version mismatch",
        ));
    }
    local_wire::write(
        &mut stream,
        &Response::Welcome {
            protocol,
            version: crate::DAEMON_VERSION.into(),
            generation: host.reported_generation.unwrap_or(GENERATION),
        },
    )
    .await?;
    let request = frames.read(&mut stream).await?;
    match dispatch(request, &host, &mut stream).await {
        Ok(Some(response)) => local_wire::write(&mut stream, &response).await?,
        Ok(None) => {}
        Err(error) => {
            let (message, code) = match error {
                DaemonError::AgentHost(code) => (code.text(), Some(code)),
                error => (error.user_message(), None),
            };
            local_wire::write(&mut stream, &Response::Error { message, code }).await?;
        }
    }
    Ok(())
}

async fn dispatch<S: AsyncWrite + Unpin>(
    request: Request,
    host: &Host,
    stream: &mut S,
) -> DaemonResult<Option<Response>> {
    let response = match request {
        Request::List => {
            let sessions: Vec<Arc<ThinSession>> =
                host.sessions.lock().await.values().cloned().collect();
            let mut listed = Vec::with_capacity(sessions.len());
            for session in sessions {
                let meta = session.meta.lock().await;
                let mut pids = Vec::new();
                if let Some(child) = session.child.lock().await.as_ref()
                    && child.running.load(Ordering::Acquire)
                    && let Some(pid) = child.pid
                {
                    pids.push(pid);
                }
                pids.extend(session.terminals.lock().await.live_pids());
                listed.push(json!({
                    "paneId": session.pane_id,
                    "provider": meta.provider,
                    "sessionId": meta.session_id,
                    "pids": pids,
                }));
            }
            Ok(Response::Value {
                value: Value::Array(listed),
            })
        }
        Request::Activity => {
            let sessions: Vec<Arc<ThinSession>> =
                host.sessions.lock().await.values().cloned().collect();
            let mut busy = Vec::new();
            for session in sessions {
                let is_busy = session.meta.lock().await.busy
                    || !session.terminals.lock().await.background().is_empty();
                if is_busy {
                    busy.push(session.pane_id);
                }
            }
            Ok(Response::Value { value: json!(busy) })
        }
        Request::Close { pane_id } => {
            let session = host.sessions.lock().await.remove(&pane_id);
            if let Some(session) = session {
                if let Some(child) = session.child.lock().await.take() {
                    child.stop(false, DEFAULT_STOP_GRACE).await;
                }
                session.terminals.lock().await.shutdown().await;
            }
            Ok(Response::Ok)
        }
        Request::OpenThinSession {
            pane_id,
            provider,
            session_id,
            cwd,
            settings,
            env,
            vendor_meta,
        } => {
            let session = ThinSession::new(
                pane_id,
                SessionMeta {
                    provider,
                    session_id,
                    cwd,
                    settings,
                    env,
                    vendor_meta,
                    busy: false,
                },
            );
            let old = host.sessions.lock().await.insert(pane_id, session.clone());
            if let Some(old) = old {
                if let Some(child) = old.child.lock().await.take() {
                    child.stop(false, DEFAULT_STOP_GRACE).await;
                }
                old.terminals.lock().await.shutdown().await;
            }
            Ok(Response::ThinSession {
                state: Box::new(session.snapshot().await),
            })
        }
        Request::AttachThinSession { pane_id } => {
            let session = host.session(pane_id).await?;
            Ok(Response::ThinSession {
                state: Box::new(session.snapshot().await),
            })
        }
        Request::UpdateThinMeta {
            pane_id,
            session_id,
            settings,
            vendor_meta,
            busy,
            process_id,
            bootstrap_end_seq,
            checkpoint_seq,
        } => {
            let session = host.session(pane_id).await?;
            {
                let mut meta = session.meta.lock().await;
                if let Some(id) = session_id {
                    meta.session_id = id;
                }
                if let Some(settings) = settings {
                    meta.settings = settings;
                }
                if let Some(vendor_meta) = vendor_meta {
                    meta.vendor_meta = vendor_meta;
                }
                if let Some(busy) = busy {
                    meta.busy = busy;
                }
            }
            if (bootstrap_end_seq.is_some() || checkpoint_seq.is_some())
                && let Some(child) = session.child.lock().await.clone()
                && process_id.is_none_or(|id| id == child.process_id)
            {
                let mut log = child.log.lock().await;
                if let Some(seq) = bootstrap_end_seq {
                    log.set_bootstrap_end(seq);
                }
                if let Some(seq) = checkpoint_seq {
                    log.set_checkpoint(seq);
                }
            }
            Ok(Response::Ok)
        }
        Request::SpawnChild {
            pane_id,
            executable,
            args,
            cwd,
            env,
            temp_files,
            frame_limit,
        } => {
            let session = host.session(pane_id).await?;
            let child = spawn_managed_child(executable, args, cwd, env, temp_files, frame_limit)?;
            let process_id = child.process_id;
            let pid = child.pid;
            let old = session.child.lock().await.replace(child);
            if let Some(old) = old {
                old.stop(false, DEFAULT_STOP_GRACE).await;
            }
            Ok(Response::ChildSpawned { process_id, pid })
        }
        Request::WriteChild {
            pane_id,
            process_id,
            frame,
            record_out,
        } => {
            let child = host.child(pane_id, process_id).await?;
            let (reply, wait) = oneshot::channel();
            child
                .commands
                .send(ChildCommand::Write {
                    frame,
                    record_out,
                    reply,
                })
                .await
                .map_err(|_| DaemonError::AgentHost(HostErrorCode::ProcessEnded))?;
            wait.await
                .map_err(|_| DaemonError::AgentHost(HostErrorCode::ProcessEnded))??;
            Ok(Response::Ok)
        }
        Request::EndChildInput {
            pane_id,
            process_id,
        } => {
            let child = host.child(pane_id, process_id).await?;
            let (reply, wait) = oneshot::channel();
            if child
                .commands
                .send(ChildCommand::EndInput { reply })
                .await
                .is_ok()
            {
                let _ = wait.await;
            }
            Ok(Response::Ok)
        }
        Request::StopChild {
            pane_id,
            process_id,
            force,
            drain_grace_ms,
        } => {
            let session = host.session(pane_id).await?;
            let child = {
                let mut slot = session.child.lock().await;
                if slot.as_ref().is_some_and(|c| c.process_id == process_id) {
                    slot.take()
                } else {
                    None
                }
            };
            if let Some(child) = child {
                child
                    .stop(force, Duration::from_millis(drain_grace_ms))
                    .await;
            }
            Ok(Response::Ok)
        }
        Request::StreamRaw {
            pane_id,
            process_id,
            after,
        } => {
            stream_raw(stream, host, pane_id, process_id, after).await?;
            return Ok(None);
        }
        Request::TerminalCreate {
            pane_id,
            request,
            cwd,
            env,
        } => {
            let session = host.session(pane_id).await?;
            let value = session
                .terminals
                .lock()
                .await
                .create(&request, &cwd, &env.0)?;
            Ok(Response::Value { value })
        }
        Request::TerminalOutput {
            pane_id,
            terminal_id,
        } => {
            let session = host.session(pane_id).await?;
            let terminal = session.terminals.lock().await.get(&terminal_id)?;
            Ok(Response::Value {
                value: terminal.output(),
            })
        }
        Request::TerminalWait {
            pane_id,
            terminal_id,
        } => {
            let session = host.session(pane_id).await?;
            let terminal = session.terminals.lock().await.get(&terminal_id)?;
            let value = terminal.wait().await?;
            Ok(Response::Value { value })
        }
        Request::TerminalKill {
            pane_id,
            terminal_id,
        } => {
            let session = host.session(pane_id).await?;
            let terminal = session.terminals.lock().await.get(&terminal_id)?;
            terminal.stop().await?;
            Ok(Response::Ok)
        }
        Request::TerminalRelease {
            pane_id,
            terminal_id,
        } => {
            let session = host.session(pane_id).await?;
            session.terminals.lock().await.release(&terminal_id).await?;
            Ok(Response::Ok)
        }
        Request::TerminalList { pane_id } => {
            let session = host.session(pane_id).await?;
            let list = session.terminals.lock().await.background();
            Ok(Response::Value { value: json!(list) })
        }
        Request::TerminalShutdown { pane_id } => {
            let session = host.session(pane_id).await?;
            session.terminals.lock().await.shutdown().await;
            Ok(Response::Ok)
        }
        Request::Hello { .. } => Err(DaemonError::configuration("duplicate Agent Host hello")),
    }?;
    Ok(Some(response))
}

impl Host {
    async fn session(&self, pane_id: PaneId) -> DaemonResult<Arc<ThinSession>> {
        self.sessions
            .lock()
            .await
            .get(&pane_id)
            .cloned()
            .ok_or(DaemonError::AgentHost(HostErrorCode::SessionNotRunning))
    }

    async fn child(&self, pane_id: PaneId, process_id: Uuid) -> DaemonResult<Arc<ManagedChild>> {
        let session = self.session(pane_id).await?;
        session
            .child
            .lock()
            .await
            .as_ref()
            .filter(|child| child.process_id == process_id)
            .cloned()
            .ok_or(DaemonError::AgentHost(HostErrorCode::ProcessEnded))
    }
}

async fn stream_raw<S: AsyncWrite + Unpin>(
    stream: &mut S,
    host: &Host,
    pane_id: PaneId,
    process_id: Uuid,
    after: u64,
) -> DaemonResult<()> {
    let child = host.child(pane_id, process_id).await?;
    let mut live = child.live.subscribe();
    let (oldest, current, running, replay) = {
        let log = child.log.lock().await;
        let running = child.running.load(Ordering::Acquire);
        (log.oldest(), log.next_seq, running, log.after(after))
    };
    local_wire::write(
        stream,
        &Response::RawStreaming {
            oldest,
            current,
            running,
        },
    )
    .await?;
    for (sequence, event, timestamp) in replay {
        let is_exit = matches!(event, RawEvent::Exit(_));
        local_wire::write(
            stream,
            &Response::RawFrame {
                sequence,
                event,
                timestamp,
            },
        )
        .await?;
        if is_exit {
            return Ok(());
        }
    }
    if !running && after >= current {
        return Ok(());
    }
    loop {
        match live.recv().await {
            Ok((sequence, event, timestamp)) if sequence > current => {
                let is_exit = matches!(event, RawEvent::Exit(_));
                local_wire::write(
                    stream,
                    &Response::RawFrame {
                        sequence,
                        event,
                        timestamp,
                    },
                )
                .await?;
                if is_exit {
                    return Ok(());
                }
            }
            Ok(_) => {}
            Err(broadcast::error::RecvError::Lagged(_)) => {
                return Err(DaemonError::configuration(
                    "Agent Host raw stream lagged; reconnect for replay",
                ));
            }
            Err(broadcast::error::RecvError::Closed) => return Ok(()),
        }
    }
}

fn write_temp_file(spec: &TempFileSpec) -> DaemonResult<()> {
    if let Some(parent) = spec.path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec(&spec.content)?;
    let tmp = spec.path.with_extension(format!("tmp-{}", Uuid::new_v4()));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp, &bytes)?;
    }
    std::fs::rename(&tmp, &spec.path)?;
    Ok(())
}

fn spawn_managed_child(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    env: SessionEnvironment,
    temp_files: Vec<TempFileSpec>,
    frame_limit: usize,
) -> DaemonResult<Arc<ManagedChild>> {
    let mut written_paths = Vec::with_capacity(temp_files.len());
    for spec in &temp_files {
        if let Err(error) = write_temp_file(spec) {
            for path in written_paths {
                let _ = std::fs::remove_file(path);
            }
            return Err(error);
        }
        written_paths.push(spec.path.clone());
    }
    let mut command = crate::process::async_command(&executable);
    command.args(args).env_clear().envs(env.0).current_dir(cwd);
    #[cfg(unix)]
    command.process_group(0);
    let (child, stdin, stdout, stderr) = match native_stdio::spawn(command, true) {
        Ok(spawned) => spawned,
        Err(error) => {
            for path in written_paths {
                let _ = std::fs::remove_file(path);
            }
            return Err(error.into());
        }
    };
    let pid = child.id();
    let process_id = Uuid::new_v4();
    let (commands_tx, commands_rx) = mpsc::channel(256);
    let (live, _) = broadcast::channel(LIVE_CAPACITY);
    let managed = Arc::new(ManagedChild {
        process_id,
        pid,
        running: AtomicBool::new(true),
        exit: Mutex::new(None),
        commands: commands_tx,
        log: Mutex::new(RawLog::default()),
        live,
        temp_files: Mutex::new(written_paths),
    });
    tokio::spawn(drive_child(
        Arc::clone(&managed),
        child,
        stdin,
        stdout.with_limit(frame_limit.max(64 * 1024)),
        stderr.expect("piped stderr"),
        commands_rx,
    ));
    Ok(managed)
}

/// How much of a child's stderr its exit keeps: enough for the lines that say why it ended.
const STDERR_TAIL_BYTES: usize = 2 * 1024;

/// The last lines a child wrote to stderr, at most [`STDERR_TAIL_BYTES`]. It takes bytes as they
/// come, so neither invalid UTF-8 nor a line without an end stops it reading, which would leave
/// the child blocked on a full pipe.
#[derive(Default)]
struct StderrTail {
    lines: std::collections::VecDeque<String>,
    bytes: usize,
    /// The line still being written, at most its last [`STDERR_TAIL_BYTES`].
    partial: Vec<u8>,
}

impl StderrTail {
    fn feed(&mut self, mut bytes: &[u8]) {
        while let Some(end) = bytes.iter().position(|byte| *byte == b'\n') {
            self.extend_partial(&bytes[..end]);
            self.finish_line();
            bytes = &bytes[end + 1..];
        }
        self.extend_partial(bytes);
    }

    fn extend_partial(&mut self, bytes: &[u8]) {
        self.partial.extend_from_slice(bytes);
        if self.partial.len() > STDERR_TAIL_BYTES {
            self.partial.drain(..self.partial.len() - STDERR_TAIL_BYTES);
        }
    }

    fn finish_line(&mut self) {
        let line = String::from_utf8_lossy(&self.partial)
            .trim_end_matches('\r')
            .to_owned();
        self.partial.clear();
        self.bytes += line.len() + 1;
        self.lines.push_back(line);
        while self.bytes > STDERR_TAIL_BYTES * 2 && self.lines.len() > 1 {
            let dropped = self.lines.pop_front().expect("more than one line");
            self.bytes -= dropped.len() + 1;
        }
    }

    /// The end of what it kept, without blank lines around it, at most [`STDERR_TAIL_BYTES`];
    /// none when the child said nothing.
    fn text(&self) -> Option<String> {
        let mut text = self
            .lines
            .iter()
            .map(String::as_str)
            .chain(
                (!self.partial.is_empty())
                    .then(|| String::from_utf8_lossy(&self.partial))
                    .as_deref(),
            )
            .collect::<Vec<_>>()
            .join("\n");
        if text.len() > STDERR_TAIL_BYTES {
            let mut start = text.len() - STDERR_TAIL_BYTES;
            while !text.is_char_boundary(start) {
                start += 1;
            }
            text.drain(..start);
        }
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_owned())
    }
}

async fn drive_child(
    managed: Arc<ManagedChild>,
    mut child: Child,
    stdin: ChildStdin,
    mut output: native_stdio::ChildOutput,
    stderr: ChildStderr,
    mut commands: mpsc::Receiver<ChildCommand>,
) {
    // Kept outside the task: a grandchild that inherited stderr can hold it open past the child's
    // exit, and the task is then aborted with what it read so far.
    let stderr_tail = Arc::new(std::sync::Mutex::new(StderrTail::default()));
    let mut stderr_task = {
        let tail = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            let mut stderr = stderr;
            let mut buffer = [0; 8 * 1024];
            while let Ok(read) = stderr.read(&mut buffer).await
                && read > 0
            {
                tail.lock().expect("stderr tail").feed(&buffer[..read]);
            }
        })
    };

    enum StdinOp {
        Write(Value, oneshot::Sender<DaemonResult<()>>),
        Close(oneshot::Sender<DaemonResult<()>>),
    }

    let (write_tx, mut write_rx) = mpsc::channel::<StdinOp>(256);
    let mut writer_task = tokio::spawn(async move {
        let mut stdin = Some(stdin);
        while let Some(op) = write_rx.recv().await {
            match op {
                StdinOp::Write(frame, reply) => {
                    let result = if let Some(stream) = stdin.as_mut() {
                        match tokio::time::timeout(
                            WRITE_TIMEOUT,
                            native_stdio::write(stream, &frame),
                        )
                        .await
                        {
                            Ok(result) => result,
                            Err(_) => {
                                stdin.take();
                                Err(DaemonError::AgentHost(HostErrorCode::InputTimedOut))
                            }
                        }
                    } else {
                        Err(DaemonError::AgentHost(HostErrorCode::InputClosed))
                    };
                    let _ = reply.send(result);
                }
                StdinOp::Close(reply) => {
                    stdin.take();
                    let _ = reply.send(Ok(()));
                }
            }
        }
    });

    let mut stop_reply: Option<oneshot::Sender<()>> = None;
    let mut stop_grace = DEFAULT_STOP_GRACE;
    let mut force_stop = false;

    // What ended the child's output, in words and, when the Host ended it, as a code.
    let (read_error, reason): (Option<String>, Option<HostErrorCode>) = loop {
        tokio::select! {
            cmd = commands.recv() => match cmd {
                Some(ChildCommand::Write { frame, record_out, reply }) => {
                    if record_out {
                        managed.record(RawEvent::Out { frame: frame.clone() }).await;
                    }
                    if write_tx.send(StdinOp::Write(frame, reply)).await.is_err() {
                        let code = HostErrorCode::InputTaskEnded;
                        break (Some(code.text()), Some(code));
                    }
                }
                Some(ChildCommand::EndInput { reply }) => {
                    let _ = write_tx.send(StdinOp::Close(reply)).await;
                }
                Some(ChildCommand::Stop { force, drain_grace, reply }) => {
                    stop_reply = Some(reply);
                    stop_grace = drain_grace;
                    force_stop = force;
                    break (None, None);
                }
                None => break (None, None),
            },
            frame = output.next_frame() => match frame {
                Ok(Some(Frame::Json(frame))) => {
                    managed.record(RawEvent::In { frame }).await;
                }
                Ok(Some(Frame::Oversized(head))) => {
                    managed.record(RawEvent::Oversized { head }).await;
                }
                Ok(Some(Frame::Invalid(error))) => {
                    managed.record(RawEvent::Malformed { error: error.to_string() }).await;
                }
                Ok(None) => break (None, None),
                Err(error) => break (Some(error.to_string()), None),
            },
        }
    };

    drop(write_tx);
    if force_stop {
        writer_task.abort();
        stop_tree(&mut child).await;
    } else {
        // On graceful stop, wait briefly for queued writes to flush and drain stdout so the
        // provider can persist its session before exiting.
        let _ = tokio::time::timeout(stop_grace, async {
            let _ = (&mut writer_task).await;
            loop {
                tokio::select! {
                    _ = child.wait() => break,
                    frame = output.next_frame() => match frame {
                        Ok(Some(Frame::Json(frame))) => {
                            managed.record(RawEvent::In { frame }).await;
                        }
                        Ok(Some(Frame::Oversized(head))) => {
                            managed.record(RawEvent::Oversized { head }).await;
                        }
                        Ok(Some(Frame::Invalid(error))) => {
                            managed.record(RawEvent::Malformed { error: error.to_string() }).await;
                        }
                        _ => {
                            let _ = child.wait().await;
                            break;
                        }
                    },
                }
            }
        })
        .await;
        writer_task.abort();
    }

    // A requested stop has already waited out its grace. A child that ended its output by itself
    // gets a moment to exit before being asked to.
    let exited = if stop_reply.is_some() {
        matches!(child.try_wait(), Ok(Some(_)))
    } else {
        tokio::time::timeout(Duration::from_secs(2), child.wait())
            .await
            .is_ok()
    };
    if !force_stop && !exited {
        terminate_tree(&mut child).await;
    }
    let status = child.wait().await.ok();

    if tokio::time::timeout(Duration::from_millis(250), &mut stderr_task)
        .await
        .is_err()
    {
        stderr_task.abort();
    }
    let stderr = stderr_tail.lock().expect("stderr tail").text();

    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.and_then(|status| status.signal())
    };
    #[cfg(not(unix))]
    let signal: Option<i32> = None;

    let exit = ChildExit {
        code: status.and_then(|status| status.code()),
        signal,
        error: read_error,
        reason,
        stderr,
    };
    *managed.exit.lock().await = Some(exit.clone());
    managed.running.store(false, Ordering::Release);
    managed.record(RawEvent::Exit(exit)).await;
    managed.cleanup_temp_files().await;

    if let Some(reply) = stop_reply {
        let _ = reply.send(());
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::super::client::status;
    use super::*;

    /// A Pane the Host runs no session of is refused with its code.
    #[tokio::test]
    async fn missing_session_replies_to_unary_and_stream_requests() {
        let pane_id = PaneId::new();
        for request in [
            Request::AttachThinSession { pane_id },
            Request::StreamRaw {
                pane_id,
                process_id: Uuid::new_v4(),
                after: 0,
            },
        ] {
            let (mut client, server) = tokio::io::duplex(4096);
            let serving = tokio::spawn(serve(server, Arc::new(Host::default())));
            local_wire::write(&mut client, &Request::Hello { protocol: PROTOCOL })
                .await
                .unwrap();
            assert!(matches!(
                local_wire::read::<Response, _>(&mut client).await.unwrap(),
                Response::Welcome { .. }
            ));
            local_wire::write(&mut client, &request).await.unwrap();
            assert!(matches!(
                local_wire::read::<Response, _>(&mut client).await.unwrap(),
                Response::Error {
                    code: Some(HostErrorCode::SessionNotRunning),
                    ..
                }
            ));
            serving.await.unwrap().unwrap();
        }
    }

    #[test]
    fn raw_log_keeps_bootstrap_and_post_checkpoint_frames_across_trimming() {
        let mut log = RawLog::default();
        let s1 = log.push(
            &RawEvent::In {
                frame: json!({"type":"init"}),
            },
            "2026-12-01T00:00:01.000Z",
        );
        log.set_bootstrap_end(s1);
        for i in 0..10 {
            log.push(
                &RawEvent::In {
                    frame: json!({"turn": 1, "i": i}),
                },
                "2026-12-01T00:00:02.000Z",
            );
        }
        let cp = log.next_seq;
        log.set_checkpoint(cp);
        let live_seq = log.push(
            &RawEvent::In {
                frame: json!({"turn": 2}),
            },
            "2026-12-01T00:00:09.000Z",
        );
        let all = log.after(0);
        assert_eq!(all.first().unwrap().0, s1);
        assert_eq!(all.first().unwrap().2, "2026-12-01T00:00:01.000Z");
        assert_eq!(all.last().unwrap().0, live_seq);
        assert_eq!(all.last().unwrap().2, "2026-12-01T00:00:09.000Z");
        let since_cp = log.after(cp);
        assert_eq!(since_cp.len(), 1);
        assert_eq!(since_cp[0].0, live_seq);
        assert_eq!(since_cp[0].2, "2026-12-01T00:00:09.000Z");
    }

    // An agent that refuses to start says why on stderr and exits, as Claude Code does for a
    // session running in the background; a process it left behind can hold stderr open.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_exit_keeps_the_end_of_what_the_child_wrote_to_stderr() {
        let root = std::env::temp_dir().join(format!("stoa-stderr-{}", Uuid::now_v7().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let script = "/bin/sleep 5 >/dev/null & printf 'warming up\\n\\nError: That session is running in the background.\\n' >&2; exit 1";
        let child = spawn_managed_child(
            PathBuf::from("/bin/sh"),
            vec!["-c".into(), script.into()],
            root.clone(),
            SessionEnvironment::default(),
            Vec::new(),
            1024 * 1024,
        )
        .unwrap();
        let exit = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(exit) = child.exit.lock().await.clone() {
                    break exit;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the child exits while its background process holds stderr");
        assert_eq!(exit.code, Some(1));
        assert_eq!(
            exit.stderr.as_deref(),
            Some("warming up\n\nError: That session is running in the background.")
        );
        let recorded = child.log.lock().await.after(0);
        assert!(matches!(
            &recorded.last().unwrap().1,
            RawEvent::Exit(recorded) if recorded == &exit
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_stderr_tail_keeps_the_end_of_any_bytes_within_its_limit() {
        let mut tail = StderrTail::default();
        assert_eq!(tail.text(), None);
        tail.feed(b"  \r\n\n");
        assert_eq!(tail.text(), None);
        // Lines arrive split across reads; invalid UTF-8 reads as replacement characters.
        tail.feed(b"first \xff li");
        tail.feed(b"ne\r\nError: busy");
        assert_eq!(
            tail.text().as_deref(),
            Some("first \u{fffd} line\nError: busy")
        );
        for i in 0..1_000 {
            tail.feed(format!("line {i}\n").as_bytes());
        }
        let text = tail.text().unwrap();
        assert!(text.len() <= STDERR_TAIL_BYTES);
        assert!(text.ends_with("line 999"));
        // A line that never ends keeps only its end.
        tail.feed("가".repeat(STDERR_TAIL_BYTES).as_bytes());
        let text = tail.text().unwrap();
        assert!(text.len() <= STDERR_TAIL_BYTES);
        assert!(text.ends_with('가'));
        assert!(tail.partial.len() <= STDERR_TAIL_BYTES);
    }

    // Claude Code keeps running after its input ends while background commands run, and cleans
    // them up only when it is asked to terminate.
    #[cfg(unix)]
    #[tokio::test]
    async fn graceful_stop_asks_a_lingering_child_to_terminate_before_killing_it() {
        let root = std::env::temp_dir().join(format!("stoa-stop-{}", Uuid::now_v7().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let marker = root.join("terminated");
        let script = format!(
            "trap 'echo > {}; exit 0' TERM; while :; do /bin/sleep 0.05; done",
            marker.display()
        );
        let child = spawn_managed_child(
            PathBuf::from("/bin/sh"),
            vec!["-c".into(), script],
            root.clone(),
            SessionEnvironment::default(),
            Vec::new(),
            1024 * 1024,
        )
        .unwrap();
        child.stop(false, Duration::from_millis(100)).await;
        assert!(marker.exists(), "the child was killed without SIGTERM");
        assert!(!child.running.load(Ordering::Acquire));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn thin_host_reports_generation_and_streams_child_across_reconnect() {
        let root = PathBuf::from(format!(
            "/tmp/stoa-thin-{}",
            &Uuid::now_v7().simple().to_string()[20..]
        ));
        std::fs::create_dir_all(&root).unwrap();
        let host = serve_thin(&root);
        let daemon_id = DaemonId::new();
        let reported = status(&root, daemon_id).await.unwrap();
        assert_eq!(reported.generation, GENERATION);
        assert_eq!(reported.version, crate::DAEMON_VERSION);

        let pane_id = PaneId::new();
        let client = super::super::process_client::ThinSessionClient::open(
            root.clone(),
            daemon_id,
            pane_id,
            "codex".into(),
            "thread-1".into(),
            root.clone(),
            json!({}),
            None,
            json!({"hello": true}),
        )
        .await
        .unwrap();

        let spawned = client.clone()
            .spawn_child(
                PathBuf::from("/bin/sh"),
                vec![
                    "-c".into(),
                    r#"IFS= read -r line; printf '{"echo":%s}\n' "$line"; IFS= read -r line2; printf '{"echo2":%s}\n' "$line2""#.into(),
                ],
                root.clone(),
                SessionEnvironment::default(),
                Vec::new(),
                1024 * 1024,
            )
            .await
            .unwrap();

        let live_inventory = super::super::client::inventory(&root, daemon_id)
            .await
            .unwrap();
        assert_eq!(live_inventory.len(), 1);
        assert_eq!(client.provider_pid(), spawned.pid);
        assert_eq!(live_inventory[0].pane_id, pane_id);
        assert_eq!(
            live_inventory[0].pids,
            spawned.pid.into_iter().collect::<Vec<_>>()
        );

        client
            .write_child(spawned.process_id, json!({"n": 1}), true)
            .await
            .unwrap();

        // Simulate Daemon restart: attach a fresh client and replay from seq 0.
        let attached = super::super::process_client::ThinSessionClient::attach(
            root.clone(),
            daemon_id,
            pane_id,
        )
        .await
        .unwrap();
        assert_eq!(attached.client.provider_pid(), spawned.pid);
        assert_eq!(attached.state.provider, "codex");
        assert_eq!(attached.state.vendor_meta, json!({"hello": true}));
        let child = attached.state.child.as_ref().unwrap();
        assert_eq!(child.process_id, spawned.process_id);
        assert!(child.running);

        let mut stream = attached
            .client
            .stream_raw(spawned.process_id, 0)
            .await
            .unwrap();
        let mut saw_echo = false;
        let mut last_seq = 0;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(record) = stream.next().await.unwrap() {
                last_seq = record.sequence;
                assert!(!record.timestamp.is_empty());
                if matches!(&record.event, RawEvent::In { frame } if frame["echo"]["n"] == 1) {
                    saw_echo = true;
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(saw_echo);

        // Continue driving the surviving child process after reconnect.
        attached
            .client
            .write_child(spawned.process_id, json!({"n": 2}), true)
            .await
            .unwrap();
        let mut saw_echo2 = false;
        let mut saw_exit = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(record) = stream.next().await.unwrap() {
                assert!(record.sequence > last_seq);
                assert!(!record.timestamp.is_empty());
                last_seq = record.sequence;
                match record.event {
                    RawEvent::In { frame } if frame["echo2"]["n"] == 2 => saw_echo2 = true,
                    RawEvent::Exit(ChildExit { code: Some(0), .. }) => {
                        saw_exit = true;
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert!(saw_echo2 && saw_exit);
        let exited_inventory = super::super::client::inventory(&root, daemon_id)
            .await
            .unwrap();
        assert_eq!(exited_inventory.len(), 1);
        assert!(exited_inventory[0].pids.is_empty());

        attached.client.close_session().await;
        host.abort();
        let _ = std::fs::remove_dir_all(&root);
    }
}
