//! The Terminal Host process: each Pane's PTY and shell, their raw output sequence and replay,
//! and the input operation dedupe. Everything here runs in the Host.
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use directories::BaseDirs;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use stoa_domain::{DaemonId, PaneId};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::{Mutex as AsyncMutex, broadcast},
};
use uuid::Uuid;

#[cfg(windows)]
use super::wire::pipe_name;
#[cfg(unix)]
use super::wire::socket_path;
use super::{
    GENERATION,
    wire::{Event, PROTOCOL, Request, Response, SessionInfo},
};
use crate::{
    error::{DaemonError, DaemonResult},
    local_wire::{self, FrameReader},
    resources::FileDescriptorUsage,
};

const REPLAY_BYTES: usize = 16 * 1024 * 1024;
const DEDUPE_OPERATIONS: usize = 4096;

struct Session {
    pane_id: PaneId,
    generation_id: Uuid,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    process_id: Option<u32>,
    initial_cwd: PathBuf,
    rows: AtomicU64,
    cols: AtomicU64,
    next_sequence: AtomicU64,
    exited: AtomicBool,
    replay: Mutex<Replay>,
    operations: Mutex<OperationDedupe>,
    live: broadcast::Sender<Event>,
}

#[derive(Default)]
struct Replay {
    bytes: usize,
    events: VecDeque<Event>,
}

#[derive(Default)]
struct OperationDedupe {
    order: VecDeque<Uuid>,
    ids: HashSet<Uuid>,
}

/// What a Terminal's shell starts with; Windows shells start as they would without Stoa.
#[cfg(unix)]
type ShellIntegration = super::shell::ShellIntegration;
#[cfg(windows)]
enum ShellIntegration {}

#[derive(Default)]
pub(crate) struct Host {
    sessions: AsyncMutex<HashMap<PaneId, Arc<Session>>>,
    /// What the Terminals' shells start with, on a platform that has it.
    shell: Option<Arc<ShellIntegration>>,
}

pub async fn run(state_dir: &Path, _daemon_id: DaemonId) -> DaemonResult<()> {
    tokio::fs::create_dir_all(state_dir).await?;
    #[cfg(unix)]
    let host = Arc::new(Host {
        shell: Some(Arc::new(ShellIntegration::install(
            state_dir,
            &stoa_cli()?,
        )?)),
        ..Host::default()
    });
    #[cfg(windows)]
    let host = Arc::new(Host::default());
    #[cfg(unix)]
    run_unix(state_dir, host).await?;
    #[cfg(windows)]
    run_windows(_daemon_id, host).await?;
    Ok(())
}

#[cfg(unix)]
pub(crate) async fn run_unix(state_dir: &Path, host: Arc<Host>) -> DaemonResult<()> {
    use std::os::unix::fs::PermissionsExt;
    let path = socket_path(state_dir);
    if tokio::net::UnixStream::connect(&path).await.is_ok() {
        return Err(DaemonError::configuration(
            "Terminal Host is already running",
        ));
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
                tracing::debug!(%error, "Terminal Host client disconnected");
            }
        });
    }
}

#[cfg(windows)]
async fn run_windows(daemon_id: DaemonId, host: Arc<Host>) -> DaemonResult<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let pipe = pipe_name(daemon_id);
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
                tracing::debug!(%error, "Terminal Host client disconnected");
            }
        });
    }
}

async fn serve<S>(mut stream: S, host: Arc<Host>) -> DaemonResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut frames = FrameReader::default();
    let Request::Hello {
        protocol,
        list_running_panes,
    } = frames.read(&mut stream).await?
    else {
        return Err(DaemonError::configuration(
            "Terminal Host connection must begin with hello",
        ));
    };
    if protocol != PROTOCOL {
        return Err(DaemonError::configuration(
            "Terminal Host protocol version mismatch",
        ));
    }
    let (sessions, exited_sessions, running_panes) = {
        let sessions = host.sessions.lock().await;
        let mut exited = 0;
        let mut running = list_running_panes.then(HashSet::new);
        for (pane_id, session) in sessions.iter() {
            if session.exited.load(Ordering::Acquire) {
                exited += 1;
            } else if let Some(running) = &mut running {
                running.insert(*pane_id);
            }
        }
        (sessions.len(), exited, running)
    };
    let file_descriptors = FileDescriptorUsage::for_process(std::process::id());
    if file_descriptors.is_some_and(FileDescriptorUsage::low_headroom) {
        tracing::warn!(
            ?file_descriptors,
            sessions,
            exited_sessions,
            "Terminal Host file descriptor headroom is low"
        );
    }
    local_wire::write(
        &mut stream,
        &Response::Welcome {
            protocol,
            foreground_commands: FOREGROUND_COMMANDS_SUPPORTED,
            file_descriptors,
            sessions,
            exited_sessions,
            running_panes,
            version: crate::DAEMON_VERSION.into(),
            generation: GENERATION,
        },
    )
    .await?;
    let request = frames.read(&mut stream).await?;
    match request {
        Request::RecoveryContexts { pane_ids } => {
            let sessions = host.sessions.lock().await;
            let contexts = pane_ids
                .into_iter()
                .filter_map(|id| {
                    sessions
                        .get(&id)
                        .and_then(|session| session.current_cwd())
                        .map(|cwd| (id, cwd.to_string_lossy().into_owned()))
                })
                .collect();
            drop(sessions);
            local_wire::write(&mut stream, &Response::RecoveryContexts { contexts }).await?;
        }
        Request::ForegroundCommands => {
            let sessions = host.sessions.lock().await;
            let commands = sessions
                .iter()
                .filter_map(|(id, session)| session.foreground_command().map(|name| (*id, name)))
                .collect();
            drop(sessions);
            local_wire::write(&mut stream, &Response::ForegroundCommands { commands }).await?;
        }
        Request::IdentityWorkloads => {
            let processes = super::workloads::process_workloads().await;
            let sessions = host.sessions.lock().await;
            let mut workloads = std::collections::BTreeMap::new();
            for (id, session) in sessions.iter() {
                if session.exited.load(Ordering::Acquire) {
                    continue;
                }
                if let Some(pid) = session.process_id {
                    let commands = super::workloads::descendant_workloads(pid, &processes);
                    if !commands.is_empty() {
                        workloads.insert(*id, commands);
                    }
                }
            }
            local_wire::write(&mut stream, &Response::IdentityWorkloads { workloads }).await?;
        }
        Request::Ensure {
            pane_id,
            source_pane_id,
            fallback_cwd,
            rows,
            cols,
        } => match host
            .ensure(pane_id, source_pane_id, fallback_cwd, rows, cols)
            .await
        {
            Ok(info) => local_wire::write(&mut stream, &Response::Ensured { info }).await?,
            Err(error) => send_error(&mut stream, error).await?,
        },
        Request::Close { pane_id } => match host.close(pane_id).await {
            Ok(()) => local_wire::write(&mut stream, &Response::Ok).await?,
            Err(error) => send_error(&mut stream, error).await?,
        },
        Request::Reconcile { pane_ids } => match host.reconcile(&pane_ids).await {
            Ok(()) => local_wire::write(&mut stream, &Response::Ok).await?,
            Err(error) => send_error(&mut stream, error).await?,
        },
        Request::Input {
            pane_id,
            generation_id,
            operation_id,
            payload,
        } => match host
            .input(pane_id, generation_id, operation_id, &payload)
            .await
        {
            Ok(()) => local_wire::write(&mut stream, &Response::Ok).await?,
            Err(error) => send_error(&mut stream, error).await?,
        },
        Request::Resize {
            pane_id,
            generation_id,
            rows,
            cols,
        } => match host.resize(pane_id, generation_id, rows, cols).await {
            Ok(()) => local_wire::write(&mut stream, &Response::Ok).await?,
            Err(error) => send_error(&mut stream, error).await?,
        },
        Request::Stream {
            pane_id,
            generation_id,
            after,
        } => stream_events(&mut stream, &host, pane_id, generation_id, after).await?,
        Request::Hello { .. } => {
            return Err(DaemonError::configuration("duplicate Terminal Host hello"));
        }
    }
    Ok(())
}

async fn send_error<W: AsyncWrite + Unpin>(writer: &mut W, error: DaemonError) -> DaemonResult<()> {
    local_wire::write(
        writer,
        &Response::Error {
            message: error.to_string(),
        },
    )
    .await
}

async fn stream_events<S: AsyncWrite + Unpin>(
    stream: &mut S,
    host: &Host,
    pane_id: PaneId,
    generation_id: Uuid,
    after: u64,
) -> DaemonResult<()> {
    let session = host
        .sessions
        .lock()
        .await
        .get(&pane_id)
        .cloned()
        .ok_or_else(|| DaemonError::configuration("terminal session is not running"))?;
    if session.generation_id != generation_id {
        return send_error(
            stream,
            DaemonError::configuration("terminal generation changed"),
        )
        .await;
    }
    let mut live = session.live.subscribe();
    let (oldest, current, replay, exited) = {
        let replay = session
            .replay
            .lock()
            .map_err(|_| DaemonError::configuration("Terminal Host replay lock poisoned"))?;
        let current = session
            .next_sequence
            .load(Ordering::Acquire)
            .saturating_sub(1);
        let oldest = replay
            .events
            .front()
            .map_or(current.saturating_add(1), Event::sequence);
        let events = replay
            .events
            .iter()
            .filter(|event| event.sequence() > after)
            .cloned()
            .collect::<Vec<_>>();
        (
            oldest,
            current,
            events,
            session.exited.load(Ordering::Acquire),
        )
    };
    local_wire::write(stream, &Response::Streaming { oldest, current }).await?;
    for event in replay {
        let terminal_exited = matches!(event, Event::Exit { .. });
        write_event(stream, event).await?;
        if terminal_exited {
            return Ok(());
        }
    }
    if exited {
        return Ok(());
    }
    loop {
        match live.recv().await {
            Ok(event) if event.sequence() > current => {
                let terminal_exited = matches!(event, Event::Exit { .. });
                write_event(stream, event).await?;
                if terminal_exited {
                    return Ok(());
                }
            }
            Ok(_) => {}
            Err(broadcast::error::RecvError::Lagged(_)) => {
                return Err(DaemonError::configuration(
                    "Terminal Host live stream lagged; reconnect for replay",
                ));
            }
            Err(broadcast::error::RecvError::Closed) => return Ok(()),
        }
    }
}

/// Writes an event to a stream: output as its raw bytes after an `OutputBytes` header.
async fn write_event<W: AsyncWrite + Unpin>(writer: &mut W, event: Event) -> DaemonResult<()> {
    if let Event::Output {
        sequence, payload, ..
    } = event
    {
        local_wire::write(
            writer,
            &Response::OutputBytes {
                sequence,
                length: payload.len(),
            },
        )
        .await?;
        writer.write_all(&payload).await?;
        writer.flush().await?;
        return Ok(());
    }
    local_wire::write(writer, &Response::Event { event }).await
}

impl Host {
    async fn ensure(
        &self,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        fallback_cwd: Option<PathBuf>,
        rows: u16,
        cols: u16,
    ) -> DaemonResult<SessionInfo> {
        let mut sessions = self.sessions.lock().await;
        if let Some(session) = sessions.get(&pane_id) {
            if !session.exited.load(Ordering::Acquire) {
                return session.info();
            }
            sessions.remove(&pane_id);
        }
        let cwd = source_pane_id
            .and_then(|source| sessions.get(&source))
            .and_then(|session| session.current_cwd())
            .or(fallback_cwd)
            .filter(|path| path.is_dir())
            .unwrap_or_else(home_dir);
        let shell = self.shell.clone();
        let session =
            stoa_text::spawn_blocking(move || spawn(pane_id, cwd, rows, cols, shell.as_deref()))
                .await
                .map_err(|error| {
                    DaemonError::configuration(format!("PTY spawn task: {error}"))
                })??;
        let info = session.info()?;
        sessions.insert(pane_id, session);
        Ok(info)
    }

    async fn close(&self, pane_id: PaneId) -> DaemonResult<()> {
        if let Some(session) = self.sessions.lock().await.remove(&pane_id) {
            stoa_text::spawn_blocking(move || {
                let killer = session
                    .killer
                    .lock()
                    .map_err(|_| DaemonError::configuration("PTY killer lock poisoned"))?
                    .take();
                if let Some(mut killer) = killer {
                    killer.kill()?;
                }
                session.release_pty_handles()?;
                DaemonResult::<()>::Ok(())
            })
            .await
            .map_err(|error| DaemonError::configuration(format!("PTY close task: {error}")))??;
        }
        Ok(())
    }

    async fn reconcile(&self, desired: &[PaneId]) -> DaemonResult<()> {
        let desired = desired.iter().copied().collect::<HashSet<_>>();
        let running = self
            .sessions
            .lock()
            .await
            .keys()
            .copied()
            .collect::<Vec<_>>();
        for pane_id in running {
            if !desired.contains(&pane_id) {
                self.close(pane_id).await?;
            }
        }
        Ok(())
    }

    async fn input(
        &self,
        pane_id: PaneId,
        generation_id: Uuid,
        operation_id: Uuid,
        payload: &[u8],
    ) -> DaemonResult<()> {
        let session = self.session(pane_id, generation_id).await?;
        let payload = payload.to_vec();
        stoa_text::spawn_blocking(move || session.input(operation_id, &payload))
            .await
            .map_err(|error| DaemonError::configuration(format!("PTY input task: {error}")))?
    }

    async fn resize(
        &self,
        pane_id: PaneId,
        generation_id: Uuid,
        rows: u16,
        cols: u16,
    ) -> DaemonResult<()> {
        let session = self.session(pane_id, generation_id).await?;
        stoa_text::spawn_blocking(move || session.resize(rows, cols))
            .await
            .map_err(|error| DaemonError::configuration(format!("PTY resize task: {error}")))?
    }

    async fn session(&self, pane_id: PaneId, generation_id: Uuid) -> DaemonResult<Arc<Session>> {
        let session = self
            .sessions
            .lock()
            .await
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| DaemonError::configuration("terminal session is not running"))?;
        if session.generation_id != generation_id {
            return Err(DaemonError::configuration("terminal generation changed"));
        }
        Ok(session)
    }
}

impl Session {
    fn info(&self) -> DaemonResult<SessionInfo> {
        let replay = self
            .replay
            .lock()
            .map_err(|_| DaemonError::configuration("Terminal Host replay lock poisoned"))?;
        let current_sequence = self.next_sequence.load(Ordering::Acquire).saturating_sub(1);
        Ok(SessionInfo {
            pane_id: self.pane_id,
            generation_id: self.generation_id,
            current_sequence,
            oldest_sequence: replay
                .events
                .front()
                .map_or(current_sequence.saturating_add(1), Event::sequence),
            cwd: self
                .current_cwd()
                .unwrap_or_else(|| self.initial_cwd.clone()),
            rows: self.rows.load(Ordering::Acquire) as u16,
            cols: self.cols.load(Ordering::Acquire) as u16,
            exited: self.exited.load(Ordering::Acquire),
        })
    }

    fn input(&self, operation_id: Uuid, payload: &[u8]) -> DaemonResult<()> {
        if operation_id.is_nil()
            || !self
                .operations
                .lock()
                .map_err(|_| DaemonError::configuration("PTY operation lock poisoned"))?
                .insert(operation_id)
        {
            return Ok(());
        }
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| DaemonError::configuration("PTY writer lock poisoned"))?;
        let writer = writer
            .as_mut()
            .ok_or_else(|| DaemonError::configuration("terminal session has exited"))?;
        writer.write_all(payload)?;
        writer.flush()?;
        Ok(())
    }

    fn resize(&self, rows: u16, cols: u16) -> DaemonResult<()> {
        let rows = rows.clamp(2, 512);
        let cols = cols.clamp(2, 1024);
        self.master
            .lock()
            .map_err(|_| DaemonError::configuration("PTY master lock poisoned"))?
            .as_mut()
            .ok_or_else(|| DaemonError::configuration("terminal session has exited"))?
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| DaemonError::configuration(format!("PTY resize: {error}")))?;
        self.rows.store(u64::from(rows), Ordering::Release);
        self.cols.store(u64::from(cols), Ordering::Release);
        Ok(())
    }

    fn current_cwd(&self) -> Option<PathBuf> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(pid) = self.process_id
            && let Some(path) = process_cwd(pid)
        {
            return Some(path);
        }
        Some(self.initial_cwd.clone())
    }

    fn foreground_command(&self) -> Option<String> {
        if self.exited.load(Ordering::Acquire) {
            return None;
        }
        let master = self.master.lock().ok()?;
        foreground_command(master.as_deref()?, self.process_id)
    }

    fn release_pty_handles(&self) -> DaemonResult<()> {
        self.writer
            .lock()
            .map_err(|_| DaemonError::configuration("PTY writer lock poisoned"))?
            .take();
        self.master
            .lock()
            .map_err(|_| DaemonError::configuration("PTY master lock poisoned"))?
            .take();
        self.killer
            .lock()
            .map_err(|_| DaemonError::configuration("PTY killer lock poisoned"))?
            .take();
        Ok(())
    }

    fn record(&self, event: Event) {
        if let Ok(mut replay) = self.replay.lock() {
            replay.push(event.clone());
        }
        let _ = self.live.send(event);
    }
}

impl Replay {
    fn push(&mut self, event: Event) {
        self.bytes += match &event {
            Event::Output { payload, .. } => payload.len(),
            Event::Exit { .. } => 0,
        };
        self.events.push_back(event);
        while self.bytes > REPLAY_BYTES {
            let Some(oldest) = self.events.pop_front() else {
                break;
            };
            if let Event::Output { payload, .. } = oldest {
                self.bytes = self.bytes.saturating_sub(payload.len());
            }
        }
    }
}

impl OperationDedupe {
    fn insert(&mut self, id: Uuid) -> bool {
        if !self.ids.insert(id) {
            return false;
        }
        self.order.push_back(id);
        while self.order.len() > DEDUPE_OPERATIONS {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        true
    }
}

fn spawn(
    pane_id: PaneId,
    cwd: PathBuf,
    rows: u16,
    cols: u16,
    shell: Option<&ShellIntegration>,
) -> DaemonResult<Arc<Session>> {
    let rows = rows.clamp(2, 512);
    let cols = cols.clamp(2, 1024);
    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| DaemonError::configuration(format!("open PTY: {error}")))?;
    let mut command = default_shell_command(shell);
    command.cwd(&cwd);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("STOA_PANE_ID", pane_id.to_string());
    if let Some(root) = crate::env::daemon_root_os() {
        command.env("STOA_DAEMON_ROOT", root);
    }
    if let Some(cli) = crate::env::daemon_cli_os() {
        command.env("STOA_DAEMON_CLI", cli);
    }
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| DaemonError::configuration(format!("spawn shell: {error}")))?;
    drop(pair.slave);
    let process_id = child.process_id();
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| DaemonError::configuration(format!("clone PTY reader: {error}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| DaemonError::configuration(format!("take PTY writer: {error}")))?;
    let killer = child.clone_killer();
    let (live, _) = broadcast::channel(2048);
    let session = Arc::new(Session {
        pane_id,
        generation_id: Uuid::now_v7(),
        master: Mutex::new(Some(pair.master)),
        writer: Mutex::new(Some(writer)),
        killer: Mutex::new(Some(killer)),
        process_id,
        initial_cwd: cwd,
        rows: AtomicU64::new(u64::from(rows)),
        cols: AtomicU64::new(u64::from(cols)),
        next_sequence: AtomicU64::new(1),
        exited: AtomicBool::new(false),
        replay: Mutex::new(Replay::default()),
        operations: Mutex::new(OperationDedupe::default()),
        live,
    });
    spawn_reader(Arc::clone(&session), reader);
    spawn_waiter(Arc::clone(&session), child);
    Ok(session)
}

fn spawn_reader(session: Arc<Session>, mut reader: Box<dyn Read + Send>) {
    std::thread::Builder::new()
        .name(format!("stoa-terminal-host-read-{}", session.pane_id))
        .spawn(move || {
            let mut buffer = vec![0_u8; 32 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        let sequence = session.next_sequence.fetch_add(1, Ordering::AcqRel);
                        session.record(Event::Output {
                            pane_id: session.pane_id,
                            generation_id: session.generation_id,
                            sequence,
                            payload: buffer[..count].to_vec(),
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        tracing::debug!(pane_id = %session.pane_id, %error, "Terminal Host PTY read ended");
                        break;
                    }
                }
            }
        })
        .expect("Terminal Host reader thread must start");
}

fn spawn_waiter(session: Arc<Session>, mut child: Box<dyn portable_pty::Child + Send + Sync>) {
    std::thread::Builder::new()
        .name(format!("stoa-terminal-host-wait-{}", session.pane_id))
        .spawn(move || {
            let code = child.wait().ok().map(|status| status.exit_code());
            if let Err(error) = session.release_pty_handles() {
                tracing::warn!(pane_id = %session.pane_id, %error, "Terminal Host could not release exited PTY handles");
            }
            session.exited.store(true, Ordering::Release);
            let sequence = session.next_sequence.fetch_add(1, Ordering::AcqRel);
            session.record(Event::Exit {
                pane_id: session.pane_id,
                generation_id: session.generation_id,
                sequence,
                code,
            });
        })
        .expect("Terminal Host waiter thread must start");
}

fn default_shell_command(shell: Option<&ShellIntegration>) -> CommandBuilder {
    #[cfg(windows)]
    {
        let _ = shell;
        let pwsh = crate::env::path().and_then(|path| {
            std::env::split_paths(&path)
                .map(|directory| directory.join("pwsh.exe"))
                .find(|candidate| candidate.is_file())
        });
        let mut command =
            CommandBuilder::new(pwsh.unwrap_or_else(|| PathBuf::from("powershell.exe")));
        command.arg("-NoLogo");
        command
    }
    #[cfg(not(windows))]
    {
        let default = CommandBuilder::new_default_prog();
        match shell {
            Some(shell) => shell.command(std::path::Path::new(&default.get_shell())),
            None => default,
        }
    }
}

/// The `stoa` CLI a Terminal's agent commands run: the development Daemon's own binary, or the
/// installed one that every Daemon upgrade replaces. The Terminal Host's copy stays at the build
/// it started with, so its own parsing and wire would fall behind the Daemon's.
#[cfg(unix)]
fn stoa_cli() -> DaemonResult<PathBuf> {
    match crate::env::daemon_cli_os() {
        Some(cli) => Ok(PathBuf::from(cli)),
        None => Ok(crate::config::Paths::discover()?.binary),
    }
}

fn home_dir() -> PathBuf {
    BaseDirs::new()
        .map(|base| base.home_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Whether this platform can tell a Terminal's foreground command from its shell.
pub(crate) const FOREGROUND_COMMANDS_SUPPORTED: bool =
    cfg!(any(target_os = "linux", target_os = "macos"));

/// The executable a PTY runs in its foreground, or `None` while the shell itself is in front.
///
/// The foreground process group comes from the PTY (`tcgetpgrp`) and is compared with the shell
/// that owns it, so background jobs and the idle prompt stay quiet. Only the executable name is
/// read, never arguments or environment.
pub(crate) fn foreground_command(master: &dyn MasterPty, shell: Option<u32>) -> Option<String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let leader = u32::try_from(master.process_group_leader()?).ok()?;
        if leader == 0 || Some(leader) == shell {
            return None;
        }
        let name = process_name(leader)?;
        let name = name
            .trim()
            .chars()
            .filter(|character| !character.is_control())
            .take(stoa_protocol::TERMINAL_COMMAND_MAX_CHARS)
            .collect::<String>();
        (!name.is_empty()).then_some(name)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (master, shell);
        None
    }
}

#[cfg(target_os = "linux")]
fn process_name(pid: u32) -> Option<String> {
    std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()
}

#[cfg(target_os = "macos")]
fn process_name(pid: u32) -> Option<String> {
    let mut buffer = [0_u8; 256];
    let written = unsafe {
        libc::proc_name(
            pid as libc::c_int,
            buffer.as_mut_ptr().cast(),
            buffer.len() as u32,
        )
    };
    let length = usize::try_from(written).ok().filter(|length| *length > 0)?;
    Some(String::from_utf8_lossy(&buffer[..length.min(buffer.len())]).into_owned())
}

#[cfg(target_os = "linux")]
fn process_cwd(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
}

#[cfg(target_os = "macos")]
fn process_cwd(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>();
    let written = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            info.as_mut_ptr().cast(),
            size as libc::c_int,
        )
    };
    if written != size as libc::c_int {
        return None;
    }
    let info = unsafe { info.assume_init() };
    let bytes = info
        .pvi_cdir
        .vip_path
        .iter()
        .flatten()
        .map(|byte| *byte as u8)
        .take_while(|byte| *byte != 0)
        .collect::<Vec<_>>();
    (!bytes.is_empty()).then(|| PathBuf::from(std::ffi::OsString::from_vec(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn foreground_command_names_the_running_executable_but_not_the_shell() {
        let session = spawn(
            PaneId::new(),
            std::env::current_dir().unwrap(),
            24,
            80,
            None,
        )
        .unwrap();
        let until = |expected: Option<&'static str>| {
            let session = Arc::clone(&session);
            async move {
                tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    loop {
                        let current = session.foreground_command();
                        if current.as_deref() == expected {
                            return;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap_or_else(|_| panic!("foreground command never became {expected:?}"));
            }
        };
        until(None).await;
        session.input(Uuid::now_v7(), b"sleep 30\n").unwrap();
        until(Some("sleep")).await;
        // Ctrl+C returns the prompt; the shell itself is never reported.
        session.input(Uuid::now_v7(), b"\x03").unwrap();
        until(None).await;
        session.input(Uuid::now_v7(), b"exit\n").unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !session.exited.load(Ordering::Acquire) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(session.foreground_command(), None);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn exited_shell_releases_retained_pty_handles() {
        let session = spawn(
            PaneId::new(),
            std::env::current_dir().unwrap(),
            24,
            80,
            None,
        )
        .unwrap();
        session.input(Uuid::now_v7(), b"exit\n").unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !session.exited.load(Ordering::Acquire) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(session.master.lock().unwrap().is_none());
        assert!(session.writer.lock().unwrap().is_none());
        assert!(session.killer.lock().unwrap().is_none());

        let host = Arc::new(Host::default());
        host.sessions
            .lock()
            .await
            .insert(session.pane_id, Arc::clone(&session));
        let (mut server, mut client) = tokio::io::duplex(1024 * 1024);
        let pane_id = session.pane_id;
        let generation_id = session.generation_id;
        let streaming_host = Arc::clone(&host);
        let streaming = tokio::spawn(async move {
            stream_events(&mut server, &streaming_host, pane_id, generation_id, 0).await
        });
        loop {
            match local_wire::read::<Response, _>(&mut client).await.unwrap() {
                Response::OutputBytes { length, .. } => {
                    let mut payload = vec![0; length];
                    tokio::io::AsyncReadExt::read_exact(&mut client, &mut payload)
                        .await
                        .unwrap();
                }
                Response::Event {
                    event: Event::Exit { .. },
                } => break,
                _ => {}
            }
        }
        tokio::time::timeout(std::time::Duration::from_secs(1), streaming)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn output_keeps_binary_bytes_and_the_next_event_boundary() {
        use tokio::io::AsyncReadExt;
        let (mut writer, mut reader) = tokio::io::duplex(4096);
        let pane_id = PaneId::new();
        let generation_id = Uuid::new_v4();
        let payload: Vec<u8> = (0..=255).collect();
        write_event(
            &mut writer,
            Event::Output {
                pane_id,
                generation_id,
                sequence: 3,
                payload: payload.clone(),
            },
        )
        .await
        .unwrap();
        write_event(
            &mut writer,
            Event::Exit {
                pane_id,
                generation_id,
                sequence: 4,
                code: Some(0),
            },
        )
        .await
        .unwrap();
        let Response::OutputBytes {
            sequence: 3,
            length,
        } = local_wire::read(&mut reader).await.unwrap()
        else {
            panic!("expected raw output header")
        };
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes).await.unwrap();
        assert_eq!(bytes, payload);
        assert!(matches!(
            local_wire::read(&mut reader).await.unwrap(),
            Response::Event {
                event: Event::Exit { sequence: 4, .. }
            }
        ));
    }

    #[test]
    fn replay_is_bounded_and_keeps_sequence_order() {
        let pane_id = PaneId::new();
        let generation_id = Uuid::now_v7();
        let mut replay = Replay::default();
        for sequence in 1..=600 {
            replay.push(Event::Output {
                pane_id,
                generation_id,
                sequence,
                payload: vec![0; 32 * 1024],
            });
        }
        assert!(replay.bytes <= REPLAY_BYTES);
        assert!(replay.events.front().unwrap().sequence() > 1);
        assert_eq!(replay.events.back().unwrap().sequence(), 600);
    }

    #[test]
    fn operation_dedupe_is_bounded_and_rejects_duplicates() {
        let mut dedupe = OperationDedupe::default();
        let first = Uuid::now_v7();
        assert!(dedupe.insert(first));
        assert!(!dedupe.insert(first));
        for _ in 0..=DEDUPE_OPERATIONS {
            assert!(dedupe.insert(Uuid::now_v7()));
        }
        assert_eq!(dedupe.order.len(), DEDUPE_OPERATIONS);
        assert_eq!(dedupe.ids.len(), DEDUPE_OPERATIONS);
    }
}
