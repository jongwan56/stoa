use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use stoa_domain::PaneId;
use stoa_protocol::{RelayAdmissionError, TerminalFrame, TerminalFrameKind};
use stoa_protocol::{
    TERMINAL_MAX_PAYLOAD, TERMINAL_MAX_SEALED_PLAINTEXT, TERMINAL_MAX_SNAPSHOT, TerminalSnapshot,
};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};
use uuid::Uuid;

use crate::{
    db::{self, TerminalCheckpoint},
    e2e::{Key, Salt, StreamContext, StreamKeyRef, StreamKind, TerminalStream},
    error::{DaemonError, DaemonResult},
    local_wire,
    terminal_host::{self, Event as HostEvent, Request as HostRequest, Response as HostResponse},
};

const REPLAY_BYTES: usize = 1024 * 1024;
const VT_SCROLLBACK_ROWS: usize = 5_000;

#[derive(Clone, Copy, Debug)]
pub enum TerminalRouteTarget {
    All,
    Attachment {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
}

type AttachmentKey = (PaneId, Uuid);

struct WireAttachment {
    codec: TerminalStream,
    host_salt: Salt,
    client_salt: Salt,
    keyed: bool,
}

struct TerminalRoute {
    target: TerminalRouteTarget,
    sender: mpsc::Sender<TerminalFrame>,
    wire: Option<HashMap<AttachmentKey, WireAttachment>>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct TerminalRelayKey {
    pub active: Option<(u32, Key)>,
    pub rotating: bool,
}

struct TerminalState {
    parser: vt100::Parser,
    replay: ReplayBuffer,
    applied_sequence: u64,
}

#[derive(Default)]
struct ReplayBuffer {
    bytes: usize,
    frames: VecDeque<TerminalFrame>,
}

#[derive(Clone)]
pub struct TerminalManager {
    recovery_cwds: Arc<AsyncMutex<HashMap<PaneId, PathBuf>>>,
    hosted: HostedTerminalManager,
    relay_key: Arc<std::sync::RwLock<TerminalRelayKey>>,
}

#[derive(Clone)]
struct HostedTerminalManager {
    state_dir: PathBuf,
    daemon_id: stoa_domain::DaemonId,
    terminals: Arc<AsyncMutex<HashMap<PaneId, Arc<HostedTerminal>>>>,
    lifecycles: Arc<AsyncMutex<HashMap<PaneId, Arc<AsyncMutex<()>>>>>,
    events: mpsc::Sender<TerminalFrame>,
    routes: Arc<Mutex<HashMap<Uuid, TerminalRoute>>>,
    pool: sqlx::SqlitePool,
    checkpoints: mpsc::Sender<PaneId>,
}

struct HostedTerminal {
    pane_id: PaneId,
    generation_id: Uuid,
    state: Mutex<TerminalState>,
    stream_gate: Mutex<()>,
    attachments: Mutex<HashSet<Uuid>>,
    size_owner: Mutex<Option<Uuid>>,
    exited: AtomicBool,
    /// Stoa closed the Pane or turned it into another kind: its clients are leaving with it, so
    /// the shell ending is not the Terminal's own exit and nothing more is sent to them.
    closed: AtomicBool,
    checkpoints: mpsc::Sender<PaneId>,
}

impl HostedTerminalManager {
    fn new(state_dir: PathBuf, daemon_id: stoa_domain::DaemonId, pool: sqlx::SqlitePool) -> Self {
        let (events, mut event_receiver) = mpsc::channel::<TerminalFrame>(256);
        let routes = Arc::new(Mutex::new(HashMap::<Uuid, TerminalRoute>::new()));
        let dispatcher_routes = Arc::clone(&routes);
        std::thread::Builder::new()
            .name("stoa-hosted-terminal-routes".into())
            .spawn(move || {
                while let Some(frame) = event_receiver.blocking_recv() {
                    dispatch_routes(&dispatcher_routes, &frame);
                }
            })
            .expect("hosted terminal route dispatcher must start");
        let terminals = Arc::new(AsyncMutex::new(
            HashMap::<PaneId, Arc<HostedTerminal>>::new(),
        ));
        let (checkpoints, mut checkpoint_rx) = mpsc::channel::<PaneId>(256);
        let checkpoint_terminals = Arc::clone(&terminals);
        let checkpoint_pool = pool.clone();
        tokio::spawn(async move {
            while let Some(pane_id) = checkpoint_rx.recv().await {
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                let mut pane_ids = HashSet::from([pane_id]);
                while let Ok(pane_id) = checkpoint_rx.try_recv() {
                    pane_ids.insert(pane_id);
                }
                for pane_id in pane_ids {
                    let terminal = checkpoint_terminals.lock().await.get(&pane_id).cloned();
                    let Some(terminal) = terminal else { continue };
                    let checkpoint = stoa_text::spawn_blocking(move || terminal.checkpoint())
                        .await
                        .map_err(|error| {
                            DaemonError::configuration(format!("terminal checkpoint task: {error}"))
                        })
                        .and_then(|checkpoint| checkpoint);
                    if let Ok(checkpoint) = checkpoint
                        && let Err(error) =
                            db::save_terminal_checkpoint(&checkpoint_pool, &checkpoint).await
                    {
                        tracing::warn!(%pane_id, %error, "terminal checkpoint write failed");
                        crate::telemetry::error(
                            crate::telemetry::ErrorKind::CheckpointWrite,
                            Some(pane_id),
                        )
                        .emit();
                    }
                }
            }
        });
        Self {
            state_dir,
            daemon_id,
            terminals,
            lifecycles: Arc::new(AsyncMutex::new(HashMap::new())),
            events,
            routes,
            pool,
            checkpoints,
        }
    }

    fn register_route(
        &self,
        target: TerminalRouteTarget,
        wire: bool,
    ) -> (Uuid, mpsc::Receiver<TerminalFrame>) {
        let id = Uuid::now_v7();
        let (sender, receiver) = mpsc::channel(256);
        self.routes.lock().expect("terminal route lock").insert(
            id,
            TerminalRoute {
                target,
                sender,
                wire: wire.then(HashMap::new),
            },
        );
        (id, receiver)
    }

    fn unregister_route(&self, id: Uuid) -> Option<TerminalRoute> {
        self.routes.lock().ok()?.remove(&id)
    }

    async fn ensure_with_fallback_cwd(
        &self,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        fallback_cwd: Option<PathBuf>,
        rows: u16,
        cols: u16,
    ) -> DaemonResult<Uuid> {
        let lifecycle = self.lifecycle(pane_id).await;
        let _guard = lifecycle.lock().await;
        self.ensure_with_fallback_cwd_locked(pane_id, source_pane_id, fallback_cwd, rows, cols)
            .await
    }

    async fn ensure_with_fallback_cwd_locked(
        &self,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        fallback_cwd: Option<PathBuf>,
        rows: u16,
        cols: u16,
    ) -> DaemonResult<Uuid> {
        let response = self
            .request(HostRequest::Ensure {
                pane_id,
                source_pane_id,
                fallback_cwd,
                rows,
                cols,
            })
            .await?;
        let HostResponse::Ensured { info } = response else {
            return Err(response_error(response, "ensure terminal"));
        };
        if let Some(terminal) = self.terminals.lock().await.get(&pane_id)
            && terminal.generation_id == info.generation_id
        {
            return Ok(info.generation_id);
        }
        let checkpoint = db::load_terminal_checkpoint(&self.pool, pane_id)
            .await?
            .filter(|checkpoint| checkpoint.generation_id == info.generation_id);
        let mut parser = vt100::Parser::new(info.rows, info.cols, VT_SCROLLBACK_ROWS);
        let applied_sequence = checkpoint.as_ref().map_or(0, |checkpoint| {
            TerminalSnapshot::decode(&checkpoint.snapshot).map_or(0, |snapshot| {
                parser.process(&snapshot.state);
                checkpoint.output_sequence
            })
        });
        let terminal = Arc::new(HostedTerminal {
            pane_id,
            generation_id: info.generation_id,
            state: Mutex::new(TerminalState {
                parser,
                replay: ReplayBuffer::default(),
                applied_sequence,
            }),
            stream_gate: Mutex::new(()),
            attachments: Mutex::new(HashSet::new()),
            size_owner: Mutex::new(None),
            exited: AtomicBool::new(info.exited),
            closed: AtomicBool::new(false),
            checkpoints: self.checkpoints.clone(),
        });
        self.terminals
            .lock()
            .await
            .insert(pane_id, Arc::clone(&terminal));
        let (ready_tx, ready_rx) = oneshot::channel();
        self.spawn_stream(terminal, applied_sequence, ready_tx);
        tokio::time::timeout(std::time::Duration::from_secs(5), ready_rx)
            .await
            .map_err(|_| DaemonError::configuration("Terminal Host replay timed out"))?
            .map_err(|_| DaemonError::configuration("Terminal Host replay task stopped"))??;
        Ok(info.generation_id)
    }

    async fn close(&self, pane_id: PaneId) -> DaemonResult<()> {
        let lifecycle = self.lifecycle(pane_id).await;
        let _guard = lifecycle.lock().await;
        if let Some(terminal) = self.terminals.lock().await.get(&pane_id) {
            terminal.closed.store(true, Ordering::Release);
        }
        let response = self.request(HostRequest::Close { pane_id }).await?;
        if !matches!(response, HostResponse::Ok) {
            return Err(response_error(response, "close terminal"));
        }
        self.terminals.lock().await.remove(&pane_id);
        db::delete_terminal_checkpoint(&self.pool, pane_id).await?;
        Ok(())
    }

    async fn lifecycle(&self, pane_id: PaneId) -> Arc<AsyncMutex<()>> {
        self.lifecycles
            .lock()
            .await
            .entry(pane_id)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    async fn reconcile(&self, desired: &[PaneId]) -> DaemonResult<()> {
        let response = self
            .request(HostRequest::Reconcile {
                pane_ids: desired.to_vec(),
            })
            .await?;
        if !matches!(response, HostResponse::Ok) {
            return Err(response_error(response, "reconcile terminals"));
        }
        let desired = desired.iter().copied().collect::<HashSet<_>>();
        self.terminals
            .lock()
            .await
            .retain(|pane_id, _| desired.contains(pane_id));
        // The Terminal Host closed the others; their checkpoints would only make them look known.
        db::delete_terminal_checkpoints_except(&self.pool, &desired).await
    }

    async fn handle(&self, frame: TerminalFrame) -> DaemonResult<()> {
        if frame.kind == TerminalFrameKind::Attach {
            self.ensure_with_fallback_cwd(frame.pane_id, None, None, frame.rows, frame.cols)
                .await?;
        }
        let terminal = self.terminals.lock().await.get(&frame.pane_id).cloned();
        let Some(terminal) = terminal else {
            if matches!(
                frame.kind,
                TerminalFrameKind::Detach
                    | TerminalFrameKind::Input
                    | TerminalFrameKind::ResizeClaim
                    | TerminalFrameKind::ResizeUpdate
            ) {
                return Ok(());
            }
            return Err(DaemonError::configuration("terminal Pane is not running"));
        };
        match frame.kind {
            TerminalFrameKind::Attach => {
                let events = self.events.clone();
                stoa_text::spawn_blocking(move || terminal.attach(&frame, &events))
                    .await
                    .map_err(|error| {
                        DaemonError::configuration(format!("terminal attach task: {error}"))
                    })??;
            }
            TerminalFrameKind::Detach => terminal.detach(&frame)?,
            TerminalFrameKind::Input => {
                let response = self
                    .request(HostRequest::Input {
                        pane_id: frame.pane_id,
                        generation_id: frame.generation_id,
                        operation_id: frame.operation_id,
                        payload: frame.payload,
                    })
                    .await?;
                if !matches!(response, HostResponse::Ok) {
                    return Err(response_error(response, "write terminal input"));
                }
            }
            TerminalFrameKind::ResizeClaim => {
                *terminal
                    .size_owner
                    .lock()
                    .map_err(|_| DaemonError::configuration("size owner lock poisoned"))? =
                    Some(frame.attachment_id);
                self.resize(&frame).await?;
            }
            TerminalFrameKind::ResizeUpdate => {
                let owner = *terminal
                    .size_owner
                    .lock()
                    .map_err(|_| DaemonError::configuration("size owner lock poisoned"))?;
                if owner == Some(frame.attachment_id) {
                    self.resize(&frame).await?;
                }
            }
            TerminalFrameKind::Attached
            | TerminalFrameKind::Output
            | TerminalFrameKind::Exit
            | TerminalFrameKind::Ack
            | TerminalFrameKind::Error
            | TerminalFrameKind::SnapshotStart
            | TerminalFrameKind::SnapshotChunk
            | TerminalFrameKind::SnapshotEnd
            | TerminalFrameKind::RouteAuth => {}
        }
        Ok(())
    }

    async fn resize(&self, frame: &TerminalFrame) -> DaemonResult<()> {
        let response = self
            .request(HostRequest::Resize {
                pane_id: frame.pane_id,
                generation_id: frame.generation_id,
                rows: frame.rows,
                cols: frame.cols,
            })
            .await?;
        if matches!(response, HostResponse::Ok) {
            Ok(())
        } else {
            Err(response_error(response, "resize terminal"))
        }
    }

    async fn request(&self, request: HostRequest) -> DaemonResult<HostResponse> {
        let mut stream = terminal_host::connect(&self.state_dir, self.daemon_id).await?;
        local_wire::write(&mut stream, &request).await?;
        local_wire::read(&mut stream).await
    }

    fn spawn_stream(
        &self,
        terminal: Arc<HostedTerminal>,
        after: u64,
        ready: oneshot::Sender<DaemonResult<()>>,
    ) {
        let state_dir = self.state_dir.clone();
        let daemon_id = self.daemon_id;
        let events = self.events.clone();
        tokio::spawn(async move {
            let mut ready = Some(ready);
            let mut after = after;
            loop {
                let result = stream_terminal(
                    &state_dir,
                    daemon_id,
                    &terminal,
                    after,
                    &events,
                    ready.take(),
                )
                .await;
                after = terminal
                    .state
                    .lock()
                    .map(|state| state.applied_sequence)
                    .unwrap_or(after);
                if terminal.exited.load(Ordering::Acquire)
                    || terminal.closed.load(Ordering::Acquire)
                {
                    break;
                }
                if let Err(error) = result {
                    tracing::warn!(pane_id = %terminal.pane_id, %error, "Terminal Host stream reconnecting");
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        });
    }
}

fn dispatch_routes(routes: &Mutex<HashMap<Uuid, TerminalRoute>>, frame: &TerminalFrame) {
    let Ok(mut routes_guard) = routes.lock() else {
        return;
    };
    let mut targets = Vec::new();
    for (id, route) in routes_guard
        .iter_mut()
        .filter(|(_, route)| route.target.matches(frame))
    {
        let frames = if let Some(attachments) = &mut route.wire {
            attachments.retain(|(pane, attachment_id), stream| {
                if *pane != frame.pane_id
                    || (!frame.attachment_id.is_nil() && frame.attachment_id != *attachment_id)
                {
                    return true;
                }
                let mut frame = frame.clone();
                frame.attachment_id = *attachment_id;
                let sealed = if frame.kind == TerminalFrameKind::Attached {
                    if stream.keyed || frame.payload != stream.host_salt {
                        return true;
                    }
                    stream.keyed = true;
                    Ok(frame)
                } else if stream.keyed {
                    stream.codec.seal(frame)
                } else {
                    return true;
                };
                let Ok(sealed) = sealed else {
                    return false;
                };
                targets.push((*id, route.target, route.sender.clone(), sealed));
                true
            });
            continue;
        } else {
            frame.clone()
        };
        targets.push((*id, route.target, route.sender.clone(), frames));
    }
    drop(routes_guard);
    for (id, target, sender, frame) in targets {
        let failed = match target {
            TerminalRouteTarget::All => sender.blocking_send(frame).is_err(),
            TerminalRouteTarget::Attachment { .. } => sender.try_send(frame).is_err(),
        };
        if failed {
            tracing::warn!(?target, "terminal attachment route stopped");
            if let Ok(mut routes) = routes.lock()
                && routes
                    .get(&id)
                    .is_some_and(|route| route.sender.same_channel(&sender))
            {
                routes.remove(&id);
            }
        }
    }
}

impl HostedTerminal {
    fn attach(
        &self,
        frame: &TerminalFrame,
        events: &mpsc::Sender<TerminalFrame>,
    ) -> DaemonResult<()> {
        let _gate = self
            .stream_gate
            .lock()
            .map_err(|_| DaemonError::configuration("terminal stream gate poisoned"))?;
        self.attachments
            .lock()
            .map_err(|_| DaemonError::configuration("attachment lock poisoned"))?
            .insert(frame.attachment_id);
        let state = self
            .state
            .lock()
            .map_err(|_| DaemonError::configuration("terminal state lock poisoned"))?;
        let current_sequence = state.applied_sequence;
        let mut attached = TerminalFrame::new(TerminalFrameKind::Attached, frame.pane_id);
        attached.attachment_id = frame.attachment_id;
        attached.generation_id = self.generation_id;
        attached.sequence = current_sequence;
        attached.payload.clone_from(&frame.payload);
        send_event(events, attached)?;
        let oldest = state
            .replay
            .frames
            .front()
            .map_or(current_sequence + 1, |item| item.sequence);
        if frame.generation_id == self.generation_id
            && frame.sequence > 0
            && frame.sequence + 1 >= oldest
        {
            send_replay(
                events,
                &state.replay,
                frame.pane_id,
                frame.attachment_id,
                frame.sequence,
            )
        } else {
            let snapshot = build_snapshot(&state)?;
            send_snapshot(
                events,
                frame.pane_id,
                frame.attachment_id,
                self.generation_id,
                current_sequence,
                snapshot.rows,
                snapshot.cols,
                &snapshot.encode().map_err(|error| {
                    DaemonError::configuration(format!("encode live snapshot: {error}"))
                })?,
            )
        }
    }

    fn detach(&self, frame: &TerminalFrame) -> DaemonResult<()> {
        self.attachments
            .lock()
            .map_err(|_| DaemonError::configuration("attachment lock poisoned"))?
            .remove(&frame.attachment_id);
        let mut owner = self
            .size_owner
            .lock()
            .map_err(|_| DaemonError::configuration("size owner lock poisoned"))?;
        if *owner == Some(frame.attachment_id) {
            *owner = None;
        }
        Ok(())
    }

    fn apply(&self, event: HostEvent, events: &mpsc::Sender<TerminalFrame>) -> DaemonResult<()> {
        let _gate = self
            .stream_gate
            .lock()
            .map_err(|_| DaemonError::configuration("terminal stream gate poisoned"))?;
        if self.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        match event {
            HostEvent::Output {
                pane_id,
                generation_id,
                sequence,
                payload,
            } => {
                if generation_id != self.generation_id {
                    return Ok(());
                }
                let mut frame = TerminalFrame::new(TerminalFrameKind::Output, pane_id);
                frame.generation_id = generation_id;
                frame.sequence = sequence;
                frame.payload = payload;
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| DaemonError::configuration("terminal state lock poisoned"))?;
                if sequence <= state.applied_sequence {
                    return Ok(());
                }
                state.parser.process(&frame.payload);
                state.applied_sequence = sequence;
                state.replay.push(frame.clone());
                drop(state);
                let _ = self.checkpoints.try_send(self.pane_id);
                send_event(events, frame)
            }
            HostEvent::Exit {
                pane_id,
                generation_id,
                sequence,
                code,
            } => {
                self.exited.store(true, Ordering::Release);
                let mut frame = TerminalFrame::new(TerminalFrameKind::Exit, pane_id);
                frame.generation_id = generation_id;
                frame.sequence = sequence;
                frame.auxiliary = code.map_or(u64::from(u32::MAX), u64::from);
                send_event(events, frame)
            }
        }
    }

    fn checkpoint(&self) -> DaemonResult<TerminalCheckpoint> {
        let state = self
            .state
            .lock()
            .map_err(|_| DaemonError::configuration("terminal state lock poisoned"))?;
        let snapshot = build_snapshot(&state)?;
        Ok(TerminalCheckpoint {
            pane_id: self.pane_id,
            generation_id: self.generation_id,
            output_sequence: state.applied_sequence,
            snapshot: snapshot.encode().map_err(|error| {
                DaemonError::configuration(format!("encode checkpoint: {error}"))
            })?,
        })
    }
}

async fn stream_terminal(
    state_dir: &std::path::Path,
    daemon_id: stoa_domain::DaemonId,
    terminal: &Arc<HostedTerminal>,
    after: u64,
    events: &mpsc::Sender<TerminalFrame>,
    ready: Option<oneshot::Sender<DaemonResult<()>>>,
) -> DaemonResult<()> {
    let mut stream = terminal_host::connect(state_dir, daemon_id).await?;
    local_wire::write(
        &mut stream,
        &HostRequest::Stream {
            pane_id: terminal.pane_id,
            generation_id: terminal.generation_id,
            after,
        },
    )
    .await?;
    let HostResponse::Streaming { oldest, current } = local_wire::read(&mut stream).await? else {
        return Err(DaemonError::configuration(
            "Terminal Host did not begin event stream",
        ));
    };
    if after > 0 && after + 1 < oldest {
        let mut state = terminal
            .state
            .lock()
            .map_err(|_| DaemonError::configuration("terminal state lock poisoned"))?;
        let (rows, cols) = state.parser.screen().size();
        state.parser = vt100::Parser::new(rows, cols, VT_SCROLLBACK_ROWS);
        state.replay = ReplayBuffer::default();
        state.applied_sequence = oldest.saturating_sub(1);
        tracing::warn!(pane_id = %terminal.pane_id, after, oldest, "terminal checkpoint fell behind Host replay; preserving process with a fresh screen");
    }
    let mut ready = ready;
    if current == after
        && let Some(sender) = ready.take()
    {
        let _ = sender.send(Ok(()));
    }
    loop {
        let event = match local_wire::read(&mut stream).await? {
            HostResponse::OutputBytes { sequence, length } => {
                if length > TERMINAL_MAX_PAYLOAD {
                    return Err(DaemonError::configuration(
                        "Terminal Host output frame too large",
                    ));
                }
                let mut payload = vec![0; length];
                stream.read_exact(&mut payload).await?;
                HostEvent::Output {
                    pane_id: terminal.pane_id,
                    generation_id: terminal.generation_id,
                    sequence,
                    payload,
                }
            }
            HostResponse::Event { event } => event,
            HostResponse::Error { message } => {
                return Err(DaemonError::configuration(message));
            }
            _ => {
                return Err(DaemonError::configuration(
                    "unexpected Terminal Host stream response",
                ));
            }
        };
        let sequence = event.sequence();
        let terminal = Arc::clone(terminal);
        let events = events.clone();
        stoa_text::spawn_blocking(move || terminal.apply(event, &events))
            .await
            .map_err(|error| {
                DaemonError::configuration(format!("terminal event task: {error}"))
            })??;
        if sequence >= current
            && let Some(sender) = ready.take()
        {
            let _ = sender.send(Ok(()));
        }
    }
}

fn response_error(response: HostResponse, action: &str) -> DaemonError {
    match response {
        HostResponse::Error { message } => DaemonError::configuration(message),
        _ => DaemonError::configuration(format!("Terminal Host could not {action}")),
    }
}

impl TerminalManager {
    #[must_use]
    pub fn hosted(
        state_dir: PathBuf,
        daemon_id: stoa_domain::DaemonId,
        pool: sqlx::SqlitePool,
    ) -> Self {
        Self {
            recovery_cwds: Arc::default(),
            hosted: HostedTerminalManager::new(state_dir, daemon_id, pool),
            relay_key: Arc::default(),
        }
    }

    pub async fn prepare_recovery(&self, contexts: std::collections::BTreeMap<PaneId, String>) {
        self.recovery_cwds.lock().await.extend(
            contexts
                .into_iter()
                .filter(|(_, path)| path.len() <= 4096 && !path.contains('\0'))
                .map(|(id, path)| (id, PathBuf::from(path))),
        );
    }

    pub async fn recovery_contexts(
        &self,
        pane_ids: Vec<PaneId>,
    ) -> std::collections::BTreeMap<PaneId, String> {
        let manager = &self.hosted;
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            match manager
                .request(HostRequest::RecoveryContexts { pane_ids })
                .await?
            {
                HostResponse::RecoveryContexts { contexts } => Ok(contexts),
                _ => Err(DaemonError::configuration(
                    "terminal recovery contexts unavailable",
                )),
            }
        })
        .await;
        result.ok().and_then(Result::ok).unwrap_or_default()
    }

    /// The command each Terminal runs in its foreground, or `None` when the Terminal Host
    /// cannot tell (a platform without PTY process groups).
    pub async fn foreground_commands(&self) -> Option<std::collections::BTreeMap<PaneId, String>> {
        let manager = &self.hosted;
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            if !crate::terminal_host::status(&manager.state_dir, manager.daemon_id)
                .await?
                .foreground_commands
            {
                return Ok(None);
            }
            match manager.request(HostRequest::ForegroundCommands).await? {
                HostResponse::ForegroundCommands { commands } => Ok(Some(commands)),
                response => Err(response_error(response, "report foreground commands")),
            }
        })
        .await;
        result.ok().and_then(Result::ok).flatten()
    }

    #[cfg(all(test, unix))]
    pub fn register_route(
        &self,
        target: TerminalRouteTarget,
    ) -> (Uuid, mpsc::Receiver<TerminalFrame>) {
        self.hosted.register_route(target, false)
    }

    pub fn register_wire_route(
        &self,
        target: TerminalRouteTarget,
    ) -> (Uuid, mpsc::Receiver<TerminalFrame>) {
        self.hosted.register_route(target, true)
    }

    pub fn unregister_route(&self, id: Uuid) {
        let Some(attachments) = self
            .hosted
            .unregister_route(id)
            .and_then(|route| route.wire)
        else {
            return;
        };
        if attachments.is_empty() {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move {
            for (pane_id, attachment_id) in attachments.into_keys() {
                manager.detach_local(pane_id, attachment_id).await;
            }
        });
    }

    pub(crate) fn set_relay_key(&self, key: TerminalRelayKey) {
        *self.relay_key.write().expect("terminal relay key lock") = key;
    }

    pub(crate) async fn stop_member_relay(&self, key: TerminalRelayKey) {
        self.set_relay_key(key);
        let ends = {
            let mut routes = self.hosted.routes.lock().expect("terminal route lock");
            let mut ends = Vec::new();
            routes.retain(|_, route| {
                let Some(wire) = &mut route.wire else {
                    return true;
                };
                ends.extend(wire.drain().map(|(address, _)| address));
                matches!(route.target, TerminalRouteTarget::All)
            });
            ends
        };
        for (pane_id, attachment_id) in ends {
            self.detach_local(pane_id, attachment_id).await;
        }
    }

    pub(crate) fn relay_daemon_id(&self) -> stoa_domain::DaemonId {
        self.hosted.daemon_id
    }

    pub(crate) fn relay_key(&self) -> TerminalRelayKey {
        *self.relay_key.read().expect("terminal relay key lock")
    }

    pub(crate) async fn end_relay_attachment(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        client_salt: Salt,
    ) {
        let removed = self
            .hosted
            .routes
            .lock()
            .expect("terminal route lock")
            .values_mut()
            .filter(|route| matches!(route.target, TerminalRouteTarget::All))
            .filter_map(|route| route.wire.as_mut())
            .any(|routes| {
                let key = (pane_id, attachment_id);
                routes
                    .get(&key)
                    .is_some_and(|stream| stream.client_salt == client_salt)
                    && routes.remove(&key).is_some()
            });
        if removed {
            self.detach_local(pane_id, attachment_id).await;
        }
    }

    async fn detach_local(&self, pane_id: PaneId, attachment_id: Uuid) {
        let mut frame = TerminalFrame::new(TerminalFrameKind::Detach, pane_id);
        frame.attachment_id = attachment_id;
        let _ = self.handle(frame).await;
    }

    pub async fn handle_wire(&self, route_id: Uuid, mut frame: TerminalFrame) -> DaemonResult<()> {
        let key = (frame.pane_id, frame.attachment_id);
        if frame.attachment_id.is_nil() {
            return Err(DaemonError::configuration("missing Terminal attachment"));
        }
        if frame.kind == TerminalFrameKind::Attach {
            let duplicate = self
                .hosted
                .routes
                .lock()
                .expect("terminal route lock")
                .get(&route_id)
                .and_then(|route| route.wire.as_ref())
                .is_some_and(|attachments| attachments.contains_key(&key));
            if duplicate {
                self.fail_wire_attachment(route_id, key, "invalidStreamFrame", false)
                    .await;
                return Ok(());
            }
            let offered = self.terminal_offer(&frame);
            let (sender, rejection) = {
                let mut routes = self.hosted.routes.lock().expect("terminal route lock");
                let Some(route) = routes.get_mut(&route_id) else {
                    return Ok(());
                };
                let Some(attachments) = route.wire.as_mut() else {
                    return Ok(());
                };
                let rejection = match offered {
                    Ok(stream) => {
                        frame.payload = stream.host_salt.to_vec();
                        attachments.insert(key, stream);
                        None
                    }
                    Err(code) => Some(code),
                };
                (route.sender.clone(), rejection)
            };
            if let Some(code) = rejection {
                self.detach_local(key.0, key.1).await;
                let _ = sender
                    .send(TerminalFrame::rejected(key.0, key.1, code))
                    .await;
                return Ok(());
            }
            if self.handle(frame).await.is_err() {
                self.fail_wire_attachment(route_id, key, "terminalUnavailable", true)
                    .await;
            }
            return Ok(());
        }
        let kind = frame.kind;
        let opened = {
            let mut routes = self.hosted.routes.lock().expect("terminal route lock");
            let Some(attachment) = routes
                .get_mut(&route_id)
                .and_then(|route| route.wire.as_mut())
                .and_then(|attachments| attachments.get_mut(&key))
            else {
                return Ok(());
            };
            if !attachment.keyed {
                return Ok(());
            }
            attachment.codec.open(frame)
        };
        let Ok(frame) = opened else {
            self.fail_wire_attachment(route_id, key, "streamInvalid", false)
                .await;
            return Ok(());
        };
        if kind == TerminalFrameKind::Ack {
            self.send_wire_frame(route_id, frame).await;
        } else if self.handle(frame).await.is_err() {
            self.fail_wire_attachment(route_id, key, "terminalUnavailable", false)
                .await;
        } else if kind == TerminalFrameKind::Detach {
            self.remove_wire_attachment(route_id, key);
        }
        Ok(())
    }

    fn terminal_offer(&self, frame: &TerminalFrame) -> Result<WireAttachment, RelayAdmissionError> {
        let (client_salt, generation) = frame
            .stream_offer()
            .map_err(|_| RelayAdmissionError::InvalidAttach)?;
        let relay = self.relay_key();
        if relay.rotating {
            return Err(RelayAdmissionError::KeyRotating);
        }
        let (active, root) = relay.active.ok_or(RelayAdmissionError::KeysMissing)?;
        if generation != active {
            return Err(RelayAdmissionError::KeyGenerationStale);
        }
        let host_salt = rand::random();
        let context = StreamContext {
            kind: StreamKind::Terminal,
            pane_id: frame.pane_id,
            attachment_id: frame.attachment_id,
            key_ref: StreamKeyRef::Host {
                daemon_id: self.hosted.daemon_id,
                generation,
            },
            client_salt,
            host_salt,
        };
        Ok(WireAttachment {
            codec: TerminalStream::new(&root, &context),
            host_salt,
            client_salt,
            keyed: false,
        })
    }

    fn remove_wire_attachment(&self, route_id: Uuid, key: AttachmentKey) {
        if let Some(attachments) = self
            .hosted
            .routes
            .lock()
            .expect("terminal route lock")
            .get_mut(&route_id)
            .and_then(|route| route.wire.as_mut())
        {
            attachments.remove(&key);
        }
    }

    async fn send_wire_frame(&self, route_id: Uuid, frame: TerminalFrame) {
        let outbound =
            {
                let mut routes = self.hosted.routes.lock().expect("terminal route lock");
                let Some(route) = routes.get_mut(&route_id) else {
                    return;
                };
                let Some(stream) = route.wire.as_mut().and_then(|attachments| {
                    attachments.get_mut(&(frame.pane_id, frame.attachment_id))
                }) else {
                    return;
                };
                stream
                    .codec
                    .seal(frame)
                    .ok()
                    .map(|frame| (route.sender.clone(), frame))
            };
        if let Some((sender, frame)) = outbound {
            let _ = sender.send(frame).await;
        }
    }

    async fn fail_wire_attachment(
        &self,
        route_id: Uuid,
        key: AttachmentKey,
        code: &str,
        opening: bool,
    ) {
        if opening {
            let sender = self
                .hosted
                .routes
                .lock()
                .expect("terminal route lock")
                .get(&route_id)
                .map(|route| route.sender.clone());
            if let Some(sender) = sender {
                let _ = sender
                    .send(TerminalFrame::rejected(
                        key.0,
                        key.1,
                        RelayAdmissionError::AttachmentUnavailable,
                    ))
                    .await;
            }
        } else {
            let mut frame = TerminalFrame::new(TerminalFrameKind::Error, key.0);
            frame.attachment_id = key.1;
            frame.payload = code.as_bytes().to_vec();
            self.send_wire_frame(route_id, frame).await;
        }
        self.remove_wire_attachment(route_id, key);
        self.detach_local(key.0, key.1).await;
    }

    pub async fn ensure(
        &self,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        rows: u16,
        cols: u16,
    ) -> DaemonResult<Uuid> {
        self.ensure_with_fallback_cwd(pane_id, source_pane_id, None, rows, cols)
            .await
    }

    pub async fn ensure_with_fallback_cwd(
        &self,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        fallback_cwd: Option<PathBuf>,
        rows: u16,
        cols: u16,
    ) -> DaemonResult<Uuid> {
        let fallback_cwd = fallback_cwd.or(self.recovery_cwds.lock().await.get(&pane_id).cloned());
        let started = std::time::Instant::now();
        let result = self
            .hosted
            .ensure_with_fallback_cwd(pane_id, source_pane_id, fallback_cwd, rows, cols)
            .await;
        tracing::info!(
            target: "stoa_daemon::timing",
            component = "daemon",
            action = "terminalEnsure",
            backend = "hosted",
            source = source_pane_id.is_some(),
            elapsed_ms = started.elapsed().as_millis(),
            success = result.is_ok(),
            "Terminal runtime timing"
        );
        crate::telemetry::timing("daemon.terminal_ensure", started.elapsed(), result.is_ok())
            .attr("backend", "hosted")
            .attr(
                "kind",
                if source_pane_id.is_some() {
                    "fromSource"
                } else {
                    "fresh"
                },
            )
            .attr("pane", pane_id.to_string())
            .emit();
        result
    }

    pub async fn close(&self, pane_id: PaneId) -> DaemonResult<()> {
        self.recovery_cwds.lock().await.remove(&pane_id);
        self.hosted.close(pane_id).await
    }

    pub async fn reconcile(&self, desired: &[PaneId]) -> DaemonResult<()> {
        let wanted: HashSet<_> = desired.iter().copied().collect();
        self.recovery_cwds
            .lock()
            .await
            .retain(|id, _| wanted.contains(id));
        self.hosted.reconcile(desired).await
    }

    /// The working directory of every Terminal the Terminal Host still runs, among the attached and
    /// checkpointed ones. A Host that cannot tell (an older one) leaves this empty.
    pub async fn current_directories(
        &self,
    ) -> DaemonResult<std::collections::BTreeMap<PaneId, String>> {
        let mut candidates = db::terminal_checkpoint_panes(&self.hosted.pool).await?;
        candidates.extend(self.hosted.terminals.lock().await.keys().copied());
        candidates.sort_unstable();
        candidates.dedup();
        Ok(self.recovery_contexts(candidates).await)
    }

    /// Whether the running Terminal Host is older than this Daemon uses, so it serves nothing
    /// until it is replaced.
    /// A Host that does not answer in time is unavailable.
    pub(crate) async fn host_outdated(&self) -> DaemonResult<bool> {
        let status = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            terminal_host::status(&self.hosted.state_dir, self.hosted.daemon_id),
        )
        .await
        .map_err(|_| DaemonError::configuration("Terminal Host status timed out"))??;
        Ok(status.generation < terminal_host::COMPATIBLE_GENERATION)
    }

    /// The complete running inventory the Terminal Host reports.
    pub(crate) async fn reconcile_inventory(
        &self,
    ) -> DaemonResult<crate::reconcile_guard::RuntimeInventory> {
        let panes = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            terminal_host::running_panes(&self.hosted.state_dir, self.hosted.daemon_id),
        )
        .await
        .map_err(|_| DaemonError::configuration("Terminal Host inventory timed out"))??;
        Ok(crate::reconcile_guard::RuntimeInventory::Observed(panes))
    }

    pub async fn handle(&self, frame: TerminalFrame) -> DaemonResult<()> {
        if frame.kind == TerminalFrameKind::Attach
            && self.recovery_cwds.lock().await.contains_key(&frame.pane_id)
        {
            self.ensure(frame.pane_id, None, frame.rows, frame.cols)
                .await?;
        }
        self.hosted.handle(frame).await
    }
}

impl TerminalRouteTarget {
    fn matches(self, frame: &TerminalFrame) -> bool {
        match self {
            Self::All => true,
            Self::Attachment {
                pane_id,
                attachment_id,
            } => {
                frame.pane_id == pane_id
                    && (frame.attachment_id.is_nil() || frame.attachment_id == attachment_id)
            }
        }
    }
}

impl ReplayBuffer {
    fn push(&mut self, frame: TerminalFrame) {
        self.bytes += frame.payload.len();
        self.frames.push_back(frame);
        while self.bytes > REPLAY_BYTES {
            if let Some(oldest) = self.frames.pop_front() {
                self.bytes = self.bytes.saturating_sub(oldest.payload.len());
            } else {
                break;
            }
        }
    }
}

fn build_snapshot(state: &TerminalState) -> DaemonResult<TerminalSnapshot> {
    let formatted = state.parser.screen().state_formatted();
    let available = TERMINAL_MAX_SNAPSHOT
        .checked_sub(stoa_protocol::TERMINAL_SNAPSHOT_HEADER_LEN + formatted.len())
        .ok_or_else(|| {
            DaemonError::configuration("formatted terminal state exceeds snapshot limit")
        })?;
    let mut selected = Vec::new();
    let mut bytes = 0;
    for frame in state.replay.frames.iter().rev() {
        if bytes + frame.payload.len() > available {
            break;
        }
        bytes += frame.payload.len();
        selected.push(frame.payload.as_slice());
    }
    selected.reverse();
    let mut raw_tail = Vec::with_capacity(bytes);
    for payload in selected {
        raw_tail.extend_from_slice(payload);
    }
    let (rows, cols) = state.parser.screen().size();
    Ok(TerminalSnapshot {
        rows,
        cols,
        raw_tail,
        state: formatted,
    })
}

fn send_event(events: &mpsc::Sender<TerminalFrame>, frame: TerminalFrame) -> DaemonResult<()> {
    events
        .blocking_send(frame)
        .map_err(|_| DaemonError::configuration("terminal event stream closed"))
}

fn send_replay(
    events: &mpsc::Sender<TerminalFrame>,
    replay: &ReplayBuffer,
    pane_id: PaneId,
    attachment_id: Uuid,
    after: u64,
) -> DaemonResult<()> {
    for frame in replay.frames.iter().filter(|frame| frame.sequence > after) {
        let mut frame = frame.clone();
        frame.pane_id = pane_id;
        frame.attachment_id = attachment_id;
        send_event(events, frame)?;
    }
    Ok(())
}

#[expect(clippy::too_many_arguments)]
fn send_snapshot(
    events: &mpsc::Sender<TerminalFrame>,
    pane_id: PaneId,
    attachment_id: Uuid,
    generation_id: Uuid,
    sequence: u64,
    rows: u16,
    cols: u16,
    snapshot: &[u8],
) -> DaemonResult<()> {
    let mut start = TerminalFrame::new(TerminalFrameKind::SnapshotStart, pane_id);
    start.attachment_id = attachment_id;
    start.generation_id = generation_id;
    start.sequence = sequence;
    start.auxiliary = snapshot.len() as u64;
    start.rows = rows;
    start.cols = cols;
    send_event(events, start)?;
    for (index, chunk) in snapshot.chunks(TERMINAL_MAX_SEALED_PLAINTEXT).enumerate() {
        let mut frame = TerminalFrame::new(TerminalFrameKind::SnapshotChunk, pane_id);
        frame.attachment_id = attachment_id;
        frame.generation_id = generation_id;
        frame.sequence = sequence;
        frame.auxiliary = (index * TERMINAL_MAX_SEALED_PLAINTEXT) as u64;
        frame.payload = chunk.to_vec();
        send_event(events, frame)?;
    }
    let mut end = TerminalFrame::new(TerminalFrameKind::SnapshotEnd, pane_id);
    end.attachment_id = attachment_id;
    end.generation_id = generation_id;
    end.sequence = sequence;
    end.auxiliary = snapshot.len() as u64;
    send_event(events, end)
}

// `test-support` builds the Terminal Host fixture without the tests that use the rest of this
// module.
#[cfg(any(test, all(unix, feature = "test-support")))]
#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod tests {
    use std::time::Duration;

    use serde::Deserialize;

    use super::*;

    /// A Terminal Host served from the test process, for tests of real Terminals through the
    /// hosted manager the Daemon runs.
    #[cfg(unix)]
    pub(crate) struct TerminalHostFixture {
        root: PathBuf,
        pub(crate) daemon_id: stoa_domain::DaemonId,
        pool: sqlx::SqlitePool,
        host: tokio::task::JoinHandle<DaemonResult<()>>,
    }

    #[cfg(unix)]
    impl TerminalHostFixture {
        pub(crate) async fn start() -> Self {
            Self::for_daemon(stoa_domain::DaemonId::new()).await
        }

        pub(crate) async fn for_daemon(daemon_id: stoa_domain::DaemonId) -> Self {
            // The platform temporary directory can exceed the Unix socket path limit.
            let root = PathBuf::from(format!(
                "/tmp/stoa-terminal-host-{}",
                Uuid::now_v7().simple()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let host = Self::listen(&root).await;
            let pool = db::connect(&root.join("stoa.db")).await.unwrap();
            Self {
                root,
                daemon_id,
                pool,
                host,
            }
        }

        async fn listen(root: &std::path::Path) -> tokio::task::JoinHandle<DaemonResult<()>> {
            let state_dir = root.to_owned();
            let host =
                tokio::spawn(
                    async move { terminal_host::run_unix(&state_dir, Arc::default()).await },
                );
            tokio::time::timeout(Duration::from_secs(5), async {
                while !terminal_host::socket_path(root).exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the fixture Terminal Host listens");
            host
        }

        #[cfg(test)]
        pub(crate) async fn restart(&mut self) {
            self.host.abort();
            (&mut self.host).await.unwrap_err();
            std::fs::remove_file(terminal_host::socket_path(&self.root)).unwrap();
            self.host = Self::listen(&self.root).await;
        }

        /// A manager of this Host's Terminals, as the Daemon runtime creates one; managers share
        /// the Daemon database as a restarted runtime does.
        pub(crate) fn manager(&self) -> TerminalManager {
            TerminalManager::hosted(self.root.clone(), self.daemon_id, self.pool.clone())
        }
    }

    #[cfg(unix)]
    impl Drop for TerminalHostFixture {
        fn drop(&mut self) {
            self.host.abort();
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// A hosted manager without a Terminal Host, for tests whose frames never reach a Terminal:
    /// the Daemon handles routes, and frames for Panes without one, by itself.
    #[cfg(test)]
    pub(crate) async fn manager_without_host() -> TerminalManager {
        TerminalManager::hosted(
            std::env::temp_dir().join(format!("stoa-no-terminal-host-{}", Uuid::now_v7())),
            stoa_domain::DaemonId::new(),
            db::test_pool().await,
        )
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wire_route_rejects_stale_keys_and_seals_each_attachment() {
        let host = TerminalHostFixture::start().await;
        let manager = host.manager();
        let root = [17; 32];
        let pane_id = PaneId::new();
        let attachment_id = Uuid::now_v7();
        let client_salt = [13; 16];
        let (route, mut events) = manager.register_wire_route(TerminalRouteTarget::All);
        let mut offer = TerminalFrame::new(TerminalFrameKind::Attach, pane_id);
        offer.attachment_id = attachment_id;
        offer.rows = 24;
        offer.cols = 80;
        offer.payload = [client_salt.as_slice(), &1u32.to_be_bytes()].concat();
        async fn receive(events: &mut mpsc::Receiver<TerminalFrame>) -> TerminalFrame {
            tokio::time::timeout(Duration::from_secs(5), events.recv())
                .await
                .unwrap()
                .unwrap()
        }
        manager.set_relay_key(TerminalRelayKey {
            active: Some((2, root)),
            rotating: false,
        });
        manager.handle_wire(route, offer.clone()).await.unwrap();
        let rejected = receive(&mut events).await;
        assert_eq!(
            rejected.admission_error(),
            Some(RelayAdmissionError::KeyGenerationStale)
        );
        assert!(rejected.payload.is_empty());

        manager.set_relay_key(TerminalRelayKey {
            active: Some((1, root)),
            rotating: false,
        });
        manager.handle_wire(route, offer.clone()).await.unwrap();
        let first = receive(&mut events).await;
        assert_eq!(first.kind, TerminalFrameKind::Attached);
        let mut snapshot = receive(&mut events).await;
        while snapshot.kind != TerminalFrameKind::SnapshotEnd {
            assert!(snapshot.sealed);
            assert_eq!(snapshot.attachment_id, attachment_id);
            snapshot = receive(&mut events).await;
        }
        manager.handle_wire(route, offer.clone()).await.unwrap();
        let duplicate = receive(&mut events).await;
        assert_eq!(duplicate.kind, TerminalFrameKind::Error);
        assert!(duplicate.sealed);
        let attachment_id = Uuid::now_v7();
        offer.attachment_id = attachment_id;
        manager.handle_wire(route, offer).await.unwrap();
        let retry = receive(&mut events).await;
        assert_eq!(retry.kind, TerminalFrameKind::Attached);
        assert_ne!(retry.payload, first.payload);
        let context = StreamContext {
            kind: StreamKind::Terminal,
            pane_id,
            attachment_id,
            key_ref: StreamKeyRef::Host {
                daemon_id: host.daemon_id,
                generation: 1,
            },
            client_salt,
            host_salt: retry.payload.as_slice().try_into().unwrap(),
        };
        let mut open =
            crate::e2e::StreamOpener::new(&context.key(&root, crate::e2e::StreamDirection::Down));
        let next = receive(&mut events).await;
        assert!(open.open(&next.header(), &next.payload).is_ok());
        manager.unregister_route(route);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recovery_contexts_only_observe_existing_terminals_and_restore_the_directory() {
        let host = TerminalHostFixture::start().await;
        let manager = host.manager();
        let original = PaneId::new();
        assert!(manager.recovery_contexts(vec![original]).await.is_empty());
        let directory = std::fs::canonicalize("/tmp").unwrap();
        manager
            .ensure_with_fallback_cwd(original, None, Some(directory.clone()), 24, 80)
            .await
            .unwrap();
        let contexts = manager
            .recovery_contexts(vec![original, PaneId::new()])
            .await;
        assert_eq!(contexts.len(), 1);
        assert_eq!(contexts[&original], directory.to_string_lossy());
        manager.close(original).await.unwrap();
        assert!(manager.recovery_contexts(vec![original]).await.is_empty());
        let restored = PaneId::new();
        manager
            .prepare_recovery(std::collections::BTreeMap::from([(
                restored,
                contexts[&original].clone(),
            )]))
            .await;
        assert!(
            manager.recovery_contexts(vec![restored]).await.is_empty(),
            "preparing recovery must not spawn a shell"
        );
        let mut attach = TerminalFrame::new(TerminalFrameKind::Attach, restored);
        attach.attachment_id = Uuid::now_v7();
        attach.rows = 24;
        attach.cols = 80;
        tokio::time::timeout(Duration::from_secs(3), manager.handle(attach))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            manager.recovery_contexts(vec![restored]).await[&restored],
            contexts[&original]
        );
        manager.close(restored).await.unwrap();
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ParityFixtures {
        cases: Vec<ParityFixture>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ParityFixture {
        name: String,
        rows: u16,
        cols: u16,
        chunks_hex: Vec<String>,
        lines: Vec<String>,
        cursor: (u16, u16),
        red_cell: Option<(u16, u16)>,
    }

    fn hex_bytes(value: &str) -> Vec<u8> {
        value
            .as_bytes()
            .chunks_exact(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    #[test]
    fn global_terminal_route_applies_backpressure_without_disconnect() {
        let routes = Arc::new(Mutex::new(HashMap::new()));
        let id = Uuid::now_v7();
        let (sender, mut receiver) = mpsc::channel(1);
        routes.lock().unwrap().insert(
            id,
            TerminalRoute {
                target: TerminalRouteTarget::All,
                sender,
                wire: None,
            },
        );
        let frame = TerminalFrame::new(TerminalFrameKind::Output, PaneId::new());
        dispatch_routes(&routes, &frame);
        let blocked_routes = Arc::clone(&routes);
        let blocked_frame = frame.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            dispatch_routes(&blocked_routes, &blocked_frame);
            let _ = done_tx.send(());
        });
        assert!(done_rx.recv_timeout(Duration::from_millis(20)).is_err());
        assert!(routes.lock().unwrap().contains_key(&id));
        assert!(receiver.blocking_recv().is_some());
        done_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(receiver.blocking_recv().is_some());
        assert!(routes.lock().unwrap().contains_key(&id));
    }

    #[test]
    fn replay_buffer_evicts_oldest_output_at_its_byte_limit() {
        let pane_id = PaneId::new();
        let mut replay = ReplayBuffer::default();
        for sequence in 1..=65 {
            let mut frame = TerminalFrame::new(TerminalFrameKind::Output, pane_id);
            frame.sequence = sequence;
            frame.payload = vec![0; 16 * 1024];
            replay.push(frame);
        }
        assert_eq!(replay.bytes, REPLAY_BYTES);
        assert_eq!(replay.frames.len(), 64);
        assert_eq!(replay.frames.front().unwrap().sequence, 2);
    }

    #[test]
    fn vt100_matches_shared_terminal_parity_fixtures() {
        let fixtures: ParityFixtures =
            serde_json::from_str(include_str!("../../web/src/fixtures/terminal-parity.json"))
                .unwrap();
        for fixture in fixtures.cases {
            let mut parser = vt100::Parser::new(fixture.rows, fixture.cols, 100);
            for chunk in fixture.chunks_hex {
                parser.process(&hex_bytes(&chunk));
            }
            let lines = parser
                .screen()
                .rows(0, fixture.cols)
                .map(|line| line.trim_end().to_owned())
                .collect::<Vec<_>>();
            assert_eq!(lines, fixture.lines, "{} lines", fixture.name);
            assert_eq!(
                parser.screen().cursor_position(),
                fixture.cursor,
                "{} cursor",
                fixture.name
            );
            if let Some((row, col)) = fixture.red_cell {
                assert_eq!(
                    parser.screen().cell(row, col).unwrap().fgcolor(),
                    vt100::Color::Idx(1),
                    "{} red cell",
                    fixture.name
                );
            }
        }
    }

    #[test]
    fn bounded_snapshot_build_latency_stays_interactive() {
        let mut parser = vt100::Parser::new(24, 80, VT_SCROLLBACK_ROWS);
        for line in 0..5_000 {
            parser.process(format!("line-{line:04} 한글 \x1b[31mred\x1b[0m\r\n").as_bytes());
        }
        let mut replay = ReplayBuffer::default();
        for sequence in 1..=64 {
            let mut frame = TerminalFrame::new(TerminalFrameKind::Output, PaneId::new());
            frame.sequence = sequence;
            frame.payload = vec![b'x'; 4 * 1024];
            replay.push(frame);
        }
        let state = TerminalState {
            parser,
            replay,
            applied_sequence: 5_000,
        };
        let mut samples = Vec::with_capacity(100);
        let mut encoded_size = 0;
        for _ in 0..100 {
            let started = std::time::Instant::now();
            let snapshot = build_snapshot(&state).unwrap().encode().unwrap();
            samples.push(started.elapsed());
            encoded_size = snapshot.len();
        }
        samples.sort_unstable();
        let p95 = samples[94];
        eprintln!("terminal snapshot p95: {p95:?}, encoded: {encoded_size} bytes");
        assert!(p95 < Duration::from_millis(50));
        assert!(encoded_size <= TERMINAL_MAX_SNAPSHOT);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_pty_accepts_atomic_input_and_emits_output() {
        let host = TerminalHostFixture::start().await;
        let manager = host.manager();
        let (_route, mut events) = manager.register_route(TerminalRouteTarget::All);
        let pane_id = PaneId::new();
        let generation_id = manager.ensure(pane_id, None, 24, 80).await.unwrap();
        let mut input = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
        input.generation_id = generation_id;
        input.attachment_id = Uuid::now_v7();
        input.operation_id = Uuid::now_v7();
        input.payload = b"printf '__STOA_PTY_OK__\\n'\r".to_vec();
        manager.handle(input).await.unwrap();
        let output = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let mut output = Vec::new();
            loop {
                if let Some(frame) = events.recv().await
                    && frame.kind == TerminalFrameKind::Output
                    && frame.pane_id == pane_id
                {
                    output.extend(frame.payload);
                    if output
                        .windows(b"__STOA_PTY_OK__".len())
                        .any(|window| window == b"__STOA_PTY_OK__")
                    {
                        break output;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert!(String::from_utf8_lossy(&output).contains("__STOA_PTY_OK__"));
        manager.close(pane_id).await.unwrap();
        // Closing is Stoa's, not the shell's exit: a Pane turning into an Agent must not show its
        // Terminal as ended before it switches.
        let after_close = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                if let Some(frame) = events.recv().await
                    && frame.pane_id == pane_id
                {
                    break frame.kind;
                }
            }
        })
        .await;
        assert!(
            after_close.is_err(),
            "a closed Terminal sent {after_close:?}"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn source_terminal_cwd_is_inherited_and_resize_owner_is_respected() {
        let host = TerminalHostFixture::start().await;
        let manager = host.manager();
        // What the Terminal Host reports for a running Terminal: its size and directory.
        let session = async |pane_id| match manager
            .hosted
            .request(HostRequest::Ensure {
                pane_id,
                source_pane_id: None,
                fallback_cwd: None,
                rows: 24,
                cols: 80,
            })
            .await
            .unwrap()
        {
            HostResponse::Ensured { info } => info,
            response => panic!("the Terminal Host did not report {pane_id}: {response:?}"),
        };
        let expected_cwd = std::fs::canonicalize("/tmp").unwrap();
        let source = PaneId::new();
        let generation = manager.ensure(source, None, 24, 80).await.unwrap();
        let first_attachment = Uuid::now_v7();
        let second_attachment = Uuid::now_v7();

        let mut claim = TerminalFrame::new(TerminalFrameKind::ResizeClaim, source);
        claim.generation_id = generation;
        claim.attachment_id = first_attachment;
        claim.rows = 30;
        claim.cols = 90;
        manager.handle(claim).await.unwrap();
        let mut ignored = TerminalFrame::new(TerminalFrameKind::ResizeUpdate, source);
        ignored.generation_id = generation;
        ignored.attachment_id = second_attachment;
        ignored.rows = 40;
        ignored.cols = 100;
        manager.handle(ignored).await.unwrap();
        let info = session(source).await;
        assert_eq!((info.rows, info.cols), (30, 90));

        let mut change_directory = TerminalFrame::new(TerminalFrameKind::Input, source);
        change_directory.generation_id = generation;
        change_directory.attachment_id = first_attachment;
        change_directory.operation_id = Uuid::now_v7();
        change_directory.payload = b"cd /tmp\r".to_vec();
        manager.handle(change_directory).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if session(source).await.cwd == expected_cwd {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let inherited = PaneId::new();
        manager
            .ensure(inherited, Some(source), 24, 80)
            .await
            .unwrap();
        assert_eq!(session(inherited).await.cwd, expected_cwd);
        let agent_source = PaneId::new();
        let inherited_from_agent = PaneId::new();
        manager
            .ensure_with_fallback_cwd(
                inherited_from_agent,
                Some(agent_source),
                Some(expected_cwd.clone()),
                24,
                80,
            )
            .await
            .unwrap();
        assert_eq!(session(inherited_from_agent).await.cwd, expected_cwd);
        manager.close(source).await.unwrap();
        manager.close(inherited).await.unwrap();
        manager.close(inherited_from_agent).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_host_keeps_shell_across_daemon_manager_replacement() {
        let host = TerminalHostFixture::start().await;
        let first = host.manager();
        let pane_id = PaneId::new();
        let generation = first.ensure(pane_id, None, 24, 80).await.unwrap();
        let mut set = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
        set.generation_id = generation;
        set.operation_id = Uuid::now_v7();
        set.payload = b"export STOA_HOST_SURVIVED=terminal-host-ok\r".to_vec();
        first.handle(set).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        let second = host.manager();
        let same_generation = second.ensure(pane_id, None, 24, 80).await.unwrap();
        assert_eq!(same_generation, generation);
        let (_, mut output) = second.register_route(TerminalRouteTarget::All);
        let mut print = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
        print.generation_id = generation;
        print.operation_id = Uuid::now_v7();
        print.payload = b"printf '__%s__' \"$STOA_HOST_SURVIVED\"\r".to_vec();
        second.handle(print).await.unwrap();
        let observed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let mut bytes = Vec::new();
            loop {
                let frame = output.recv().await.unwrap();
                if frame.kind == TerminalFrameKind::Output && frame.pane_id == pane_id {
                    bytes.extend(frame.payload);
                    if bytes
                        .windows(b"__terminal-host-ok__".len())
                        .any(|window| window == b"__terminal-host-ok__")
                    {
                        break bytes;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert!(String::from_utf8_lossy(&observed).contains("__terminal-host-ok__"));

        let lifecycle = second.hosted.lifecycle(pane_id).await;
        let guard = lifecycle.lock().await;
        let closing = tokio::spawn({
            let manager = second.clone();
            async move { manager.close(pane_id).await }
        });
        tokio::task::yield_now().await;
        let reopening = tokio::spawn({
            let manager = second.clone();
            async move { manager.ensure(pane_id, None, 24, 80).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        assert!(!closing.is_finished());
        assert!(!reopening.is_finished());
        drop(guard);
        closing.await.unwrap().unwrap();
        let reopened_generation = reopening.await.unwrap().unwrap();
        assert_ne!(reopened_generation, generation);

        second.close(pane_id).await.unwrap();
    }
}
