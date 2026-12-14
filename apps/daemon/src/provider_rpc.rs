//! JSON-RPC over a native agent's pipes (direct child or hosted in the Thin Agent Process Host).
//! An outstanding client call does not prevent draining events or answering a request from the
//! provider.
use crate::{
    agent_host::{
        ExitReason,
        process_client::{RawRecord, RawStream, ThinSessionClient},
        wire::{RawEvent, SessionEnvironment},
    },
    error::{DaemonError, DaemonResult},
    native_stdio::{self, Frame},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    process::Command,
    sync::{
        mpsc::{self, error::TrySendError},
        oneshot,
    },
};
use uuid::Uuid;

const QUEUE: usize = 256;
const WRITE_TIMEOUT: Duration = Duration::from_secs(20);
const STOP_GRACE: Duration = Duration::from_secs(2);
/// How long a hosted child's failed write waits for its exit, whose reason explains it. The Host
/// records an exit within its 2-second wait for the child and 250 ms for its stderr.
const EXIT_WAIT: Duration = Duration::from_secs(3);

type Reply = oneshot::Sender<DaemonResult<Value>>;

fn disconnected() -> (String, stoa_protocol::AgentText) {
    stoa_protocol::agent_text!("daemon.agent.disconnected")
}

enum Input {
    Request {
        method: String,
        params: Value,
        reply: Reply,
    },
    StreamRequest {
        method: String,
        params: Value,
        accepted: oneshot::Sender<DaemonResult<u64>>,
    },
    /// A notification, acknowledged once it is queued for the child or refused.
    Send(Value, oneshot::Sender<DaemonResult<()>>),
    Stop(oneshot::Sender<()>),
}

/// A reply the hosted actor holds while its writer is gone, given why the connection ended.
type Held = Box<dyn FnOnce(DaemonError) + Send>;

pub(crate) struct RemoteLaunchSpec {
    pub host: ThinSessionClient,
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: SessionEnvironment,
    pub frame_limit: usize,
}

pub(crate) struct Connection {
    pub(crate) caller: Caller,
    pub(crate) server_identity: Option<String>,
    incoming: mpsc::UnboundedReceiver<DaemonResult<Value>>,
    last_seq: Arc<AtomicU64>,
    process_id: Option<Uuid>,
    terminals_changed: Option<mpsc::UnboundedReceiver<()>>,
}

#[derive(Clone)]
pub(crate) struct Caller {
    commands: mpsc::Sender<Input>,
    /// Why the connection ended, for requests made after it did.
    ended: ExitReason,
}

impl Connection {
    pub(crate) fn launch(command: Command, frame_limit: usize) -> DaemonResult<Self> {
        Self::with_envelope(command, frame_limit, false)
    }

    pub(crate) fn launch_versioned(command: Command, frame_limit: usize) -> DaemonResult<Self> {
        Self::with_envelope(command, frame_limit, true)
    }

    pub(crate) async fn launch_remote(
        spec: RemoteLaunchSpec,
        versioned: bool,
    ) -> DaemonResult<Self> {
        let spawned = spec
            .host
            .spawn_child(
                spec.executable,
                spec.args,
                spec.cwd,
                spec.env,
                Vec::new(),
                spec.frame_limit,
            )
            .await?;
        let raw = spec.host.stream_raw(spawned.process_id, 0).await?;
        Ok(Self::from_remote_stream(
            spec.host,
            spawned.process_id,
            raw,
            0,
            1,
            None,
            versioned,
        ))
    }

    /// Reattaches to an already-running JSON-RPC child process in the Thin Agent Process Host,
    /// returning the live connection plus all raw events recorded after `after` up to the live head.
    pub(crate) async fn attach_remote(
        host: ThinSessionClient,
        process_id: Uuid,
        after: u64,
        versioned: bool,
    ) -> DaemonResult<(Self, Vec<RawRecord>)> {
        let mut raw = host.stream_raw(process_id, after).await?;
        let catch_up = raw.drain_catch_up(after).await?;
        let current_seq = catch_up
            .last()
            .map_or(raw.current.max(after), |record| record.sequence);
        let next_id = max_out_rpc_id(&catch_up).saturating_add(1).max(1);
        let stream_request = active_stream_request(&catch_up);
        let conn = Self::from_remote_stream(
            host,
            process_id,
            raw,
            current_seq,
            next_id,
            stream_request,
            versioned,
        );
        Ok((conn, catch_up))
    }

    fn from_remote_stream(
        host: ThinSessionClient,
        process_id: Uuid,
        raw: RawStream,
        initial_seq: u64,
        next_id: u64,
        stream_request: Option<u64>,
        versioned: bool,
    ) -> Self {
        let (commands, mut requests) = mpsc::channel(QUEUE);
        let ended = ExitReason::default();
        let actor_ended = ended.clone();
        let (outgoing, incoming) = mpsc::unbounded_channel();
        let (term_tx, term_rx) = mpsc::unbounded_channel();
        let last_seq = Arc::new(AtomicU64::new(initial_seq));
        let seq_ref = Arc::clone(&last_seq);

        tokio::spawn(async move {
            let mut actor = RemoteActor {
                host,
                process_id,
                raw: Some(raw),
                last_seq: seq_ref,
                outgoing,
                terminals_changed: term_tx,
                pending: HashMap::new(),
                held: Vec::new(),
                stream_request,
                next_id,
                versioned,
            };
            // The receiver outlives `run`, so no request finds it closed before the reason is kept.
            let result = actor.run(&mut requests).await;
            let (done, error) = match result {
                Ok(done) => (done, None),
                Err(error) => (None, Some(error)),
            };
            let message = error
                .as_ref()
                .map_or_else(|| disconnected().into(), DaemonError::message);
            if error.is_some() {
                actor_ended.set(message.clone());
            }
            for (_, reply) in actor.pending.drain() {
                let _ = reply.send(Err(DaemonError::from_message(message.clone())));
            }
            for held in actor.held.drain(..) {
                held(DaemonError::from_message(message.clone()));
            }
            drop(requests);
            if let Some(error) = error {
                let _ = actor.outgoing.send(Err(error));
            }
            if let Some(done) = done {
                actor
                    .host
                    .stop_child(actor.process_id, false, STOP_GRACE.as_millis() as u64)
                    .await
                    .ok();
                let _ = done.send(());
            }
            // Note: when `done` is None (Connection dropped on Daemon shutdown), we intentionally
            // do NOT stop the remote child process so it survives Daemon restarts.
        });

        Self {
            caller: Caller { commands, ended },
            server_identity: None,
            incoming,
            last_seq,
            process_id: Some(process_id),
            terminals_changed: Some(term_rx),
        }
    }

    fn with_envelope(command: Command, frame_limit: usize, versioned: bool) -> DaemonResult<Self> {
        let (mut child, mut stdin, stdout, _) = native_stdio::spawn(command, false)?;
        let (commands, mut requests) = mpsc::channel(QUEUE);
        let ended = ExitReason::default();
        let actor_ended = ended.clone();
        // The same pipe carries events and RPC replies. The event consumer can itself
        // be waiting on a reply, so a backlog must let the pipe reader keep reading.
        let (outgoing, incoming) = mpsc::unbounded_channel();
        let (writer, mut writes) = mpsc::channel(QUEUE);
        let (failed, failures) = mpsc::channel(1);

        let write_task = tokio::spawn(async move {
            while let Some(frame) = writes.recv().await {
                let result =
                    tokio::time::timeout(WRITE_TIMEOUT, native_stdio::write(&mut stdin, &frame))
                        .await
                        .unwrap_or_else(|_| {
                            Err(DaemonError::said(stoa_protocol::agent_text!(
                                "daemon.agent.inputTimedOut"
                            )))
                        });
                if let Err(error) = result {
                    let _ = failed.send(error).await;
                    break;
                }
            }
        });

        tokio::spawn(async move {
            let mut actor = Actor {
                output: stdout.with_limit(frame_limit),
                writer,
                outgoing,
                pending: HashMap::new(),
                stream_request: None,
                next_id: 1,
                versioned,
            };
            // The receiver outlives `run`, so no request finds it closed before the reason is kept.
            let result = actor.run(&mut requests, failures).await;
            let (done, error) = match result {
                Ok(done) => (done, None),
                Err(error) => (None, Some(error)),
            };
            let message = error
                .as_ref()
                .map_or_else(|| disconnected().into(), DaemonError::message);
            if error.is_some() {
                actor_ended.set(message.clone());
            }
            for (_, reply) in actor.pending.drain() {
                let _ = reply.send(Err(DaemonError::from_message(message.clone())));
            }
            drop(requests);
            if let Some(error) = error {
                let _ = actor.outgoing.send(Err(error));
            }
            drop(actor.writer);
            if done.is_none() {
                write_task.abort();
            }
            // On explicit close, finish queued writes, then drain output so
            // that the provider can save its session before exiting.
            let mut output = actor.output;
            let stopped = tokio::time::timeout(STOP_GRACE, async {
                loop {
                    tokio::select! {
                        _ = child.wait() => break,
                        frame = output.next_frame() => {
                            if !matches!(frame, Ok(Some(_))) {
                                let _ = child.wait().await;
                                break;
                            }
                        }
                    }
                }
            })
            .await;
            write_task.abort();
            if stopped.is_err() {
                let _ = child.kill().await;
            }
            if let Some(done) = done {
                let _ = done.send(());
            }
        });

        Ok(Self {
            caller: Caller { commands, ended },
            server_identity: None,
            incoming,
            last_seq: Arc::new(AtomicU64::new(0)),
            process_id: None,
            terminals_changed: None,
        })
    }

    pub(crate) fn last_seq(&self) -> u64 {
        self.last_seq.load(Ordering::Acquire)
    }

    pub(crate) fn process_id(&self) -> Option<Uuid> {
        self.process_id
    }

    pub(crate) fn take_terminals_changed(&mut self) -> Option<mpsc::UnboundedReceiver<()>> {
        self.terminals_changed.take()
    }

    pub(crate) async fn next(&mut self) -> DaemonResult<Value> {
        self.incoming
            .recv()
            .await
            .unwrap_or_else(|| Err(DaemonError::said(disconnected())))
    }

    pub(crate) fn try_next(&mut self) -> Option<DaemonResult<Value>> {
        self.incoming.try_recv().ok()
    }

    pub(crate) async fn close(self) {
        let (done, reply) = oneshot::channel();
        if self.caller.commands.send(Input::Stop(done)).await.is_ok() {
            let _ = reply.await;
        }
    }
}

impl Caller {
    /// The single live ACP prompt ends at its reply's position among session updates.
    pub(crate) async fn request_on_stream(&self, method: &str, params: Value) -> DaemonResult<u64> {
        let (accepted, result) = oneshot::channel();
        self.commands
            .send(Input::StreamRequest {
                method: method.into(),
                params,
                accepted,
            })
            .await
            .map_err(|_| self.gone())?;
        result.await.map_err(|_| self.gone())?
    }

    /// The error of a request that finds the connection gone: why it ended, when known.
    fn gone(&self) -> DaemonError {
        self.ended.error(|| DaemonError::said(disconnected()))
    }

    /// Keep the entire reply. Callers inspect native error codes when they
    /// need to distinguish retries from refusals.
    pub(crate) async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> DaemonResult<Value> {
        let (reply, response) = oneshot::channel();
        tokio::time::timeout(timeout, async {
            self.commands
                .send(Input::Request {
                    method: method.into(),
                    params,
                    reply,
                })
                .await
                .map_err(|_| self.gone())?;
            response.await.map_err(|_| self.gone())?
        })
        .await
        .map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemon.agent.responseTimedOut",
                request = method
            ))
        })?
    }

    pub(crate) async fn send(&self, value: Value) -> DaemonResult<()> {
        let (queued, result) = oneshot::channel();
        self.commands
            .send(Input::Send(value, queued))
            .await
            .map_err(|_| self.gone())?;
        result.await.map_err(|_| self.gone())?
    }
}

pub(crate) fn max_out_rpc_id(events: &[RawRecord]) -> u64 {
    events
        .iter()
        .filter_map(|record| match &record.event {
            RawEvent::Out { frame } => frame.get("id").and_then(Value::as_u64),
            _ => None,
        })
        .max()
        .unwrap_or(0)
}

fn active_stream_request(events: &[RawRecord]) -> Option<u64> {
    let mut current: Option<u64> = None;
    for record in events {
        match &record.event {
            RawEvent::Out { frame } if frame["method"] == "session/prompt" => {
                if let Some(id) = frame["id"].as_u64() {
                    current = Some(id);
                }
            }
            RawEvent::In { frame } if frame.get("method").is_none() => {
                if let Some(id) = current
                    && frame["id"].as_u64() == Some(id)
                {
                    current = None;
                }
            }
            _ => {}
        }
    }
    current
}

struct RemoteActor {
    host: ThinSessionClient,
    process_id: Uuid,
    raw: Option<RawStream>,
    last_seq: Arc<AtomicU64>,
    outgoing: mpsc::UnboundedSender<DaemonResult<Value>>,
    terminals_changed: mpsc::UnboundedSender<()>,
    pending: HashMap<u64, Reply>,
    /// Replies to commands that found the writer gone, answered with the connection's end.
    held: Vec<Held>,
    stream_request: Option<u64>,
    next_id: u64,
    versioned: bool,
}

impl RemoteActor {
    async fn run(
        &mut self,
        requests: &mut mpsc::Receiver<Input>,
    ) -> DaemonResult<Option<oneshot::Sender<()>>> {
        let (write_tx, mut write_rx) =
            mpsc::channel::<(Value, Option<oneshot::Sender<DaemonResult<()>>>)>(QUEUE);
        let (write_fail_tx, mut write_fail_rx) = mpsc::channel::<DaemonError>(1);
        let write_host = self.host.clone();
        let write_pid = self.process_id;
        let write_task = tokio::spawn(async move {
            while let Some((frame, ack)) = write_rx.recv().await {
                let result = write_host.write_child(write_pid, frame, true).await;
                match ack {
                    Some(reply) => {
                        let _ = reply.send(result);
                    }
                    None => {
                        if let Err(error) = result {
                            let _ = write_fail_tx.send(error).await;
                            break;
                        }
                    }
                }
            }
        });

        let mut write_failure: Option<(tokio::time::Instant, DaemonError)> = None;
        let result = async {
            loop {
                tokio::select! {
                    // A command that finds the writer gone is held for the exit's reason.
                    command = requests.recv() => match command {
                        Some(Input::Request { method, params, reply }) => {
                            let id = self.next_id;
                            self.next_id += 1;
                            self.pending.retain(|_, reply| !reply.is_closed());
                            let frame = self.envelope(json!({"id":id,"method":method,"params":params}));
                            match write_tx.try_send((frame, None)) {
                                Ok(()) => {
                                    self.pending.insert(id, reply);
                                }
                                Err(TrySendError::Closed(_)) => {
                                    self.pending.insert(id, reply);
                                    writer_gone(&mut write_failure, &mut write_fail_rx);
                                }
                                Err(TrySendError::Full(_)) => {
                                    let _ = reply.send(Err(not_delivered()));
                                }
                            }
                        }
                        Some(Input::StreamRequest { method, params, accepted }) => {
                            let id = self.next_id;
                            self.next_id += 1;
                            let frame = self.envelope(json!({"id":id,"method":method,"params":params}));
                            match write_tx.try_send((frame, None)) {
                                Ok(()) => {
                                    self.stream_request = Some(id);
                                    let _ = accepted.send(Ok(id));
                                }
                                Err(TrySendError::Closed(_)) => {
                                    self.held.push(Box::new(move |error| { let _ = accepted.send(Err(error)); }));
                                    writer_gone(&mut write_failure, &mut write_fail_rx);
                                }
                                Err(TrySendError::Full(_)) => {
                                    let _ = accepted.send(Err(not_delivered()));
                                }
                            }
                        }
                        Some(Input::Send(value, queued)) => {
                            let frame = self.envelope(value);
                            match write_tx.try_send((frame, None)) {
                                Ok(()) => {
                                    let _ = queued.send(Ok(()));
                                }
                                Err(TrySendError::Closed(_)) => {
                                    self.held.push(Box::new(move |error| { let _ = queued.send(Err(error)); }));
                                    writer_gone(&mut write_failure, &mut write_fail_rx);
                                }
                                Err(TrySendError::Full(_)) => {
                                    let _ = queued.send(Err(not_delivered()));
                                    return Err(not_delivered());
                                }
                            }
                        }
                        Some(Input::Stop(done)) => return Ok(Some(done)),
                        None => return Ok(None),
                    },
                    // A child that is gone fails its writes before its exit is read; the exit,
                    // recorded moments later, says why.
                    failure = write_fail_rx.recv(), if write_failure.is_none() => {
                        let failure = failure.unwrap_or_else(|| DaemonError::said(disconnected()));
                        write_failure = Some((tokio::time::Instant::now() + EXIT_WAIT, failure));
                    },
                    () = async { tokio::time::sleep_until(write_failure.as_ref().expect("a failed write").0).await }, if write_failure.is_some() => {
                        return Err(write_failure.take().expect("a failed write").1);
                    },
                    next = next_remote(&mut self.raw) => match next {
                        Ok(Some(record)) => {
                            self.last_seq.store(record.sequence, Ordering::Release);
                            self.handle_raw_event(record.event)?;
                        }
                        Ok(None) => {
                            // Stream ended cleanly (either child exited or lagged reconnect needed).
                            let after = self.last_seq.load(Ordering::Acquire);
                            match self.host.stream_raw(self.process_id, after).await {
                                Ok(stream) if stream.running || stream.current > after => {
                                    self.raw = Some(stream);
                                }
                                _ => return Err(DaemonError::said(disconnected())),
                            }
                        }
                        Err(error) => {
                            // Reconnect once if the stream lagged or the local socket hiccuped.
                            let after = self.last_seq.load(Ordering::Acquire);
                            match self.host.stream_raw(self.process_id, after).await {
                                Ok(stream) if stream.running || stream.current > after => {
                                    self.raw = Some(stream);
                                }
                                _ => return Err(error),
                            }
                        }
                    }
                }
            }
        }
        .await;
        write_task.abort();
        result
    }

    fn envelope(&self, mut value: Value) -> Value {
        if self.versioned {
            value["jsonrpc"] = json!("2.0");
        }
        value
    }

    fn handle_raw_event(&mut self, event: RawEvent) -> DaemonResult<()> {
        match event {
            RawEvent::Out { .. } => Ok(()),
            RawEvent::TerminalsChanged => {
                let _ = self.terminals_changed.send(());
                Ok(())
            }
            RawEvent::In { frame: value } => {
                let stream_reply = value.get("method").is_none()
                    && self.stream_request.is_some()
                    && value["id"].as_u64() == self.stream_request;
                if stream_reply {
                    self.stream_request = None;
                }
                if stream_reply || value.get("method").is_some() {
                    self.outgoing
                        .send(Ok(value))
                        .map_err(|_| DaemonError::said(disconnected()))?;
                } else if let Some(reply) =
                    value["id"].as_u64().and_then(|id| self.pending.remove(&id))
                {
                    let _ = reply.send(Ok(value));
                }
                Ok(())
            }
            RawEvent::Oversized { head } => {
                let error = DaemonError::ResponseTooLarge;
                let id = response_id(&head);
                if id.is_some() && id == self.stream_request {
                    self.stream_request = None;
                    self.outgoing
                        .send(Ok(json!({"id":id,"error":{"message":error.to_string()}})))
                        .map_err(|_| DaemonError::said(disconnected()))?;
                    Ok(())
                } else if let Some(reply) = id.and_then(|id| self.pending.remove(&id)) {
                    let _ = reply.send(Err(error));
                    Ok(())
                } else {
                    Err(error)
                }
            }
            RawEvent::Malformed { error } => Err(DaemonError::remote(error)),
            RawEvent::Exit(exit) => Err(crate::agent_host::exit_error(exit)
                .unwrap_or_else(|| DaemonError::said(disconnected()))),
        }
    }
}

async fn next_remote(raw: &mut Option<RawStream>) -> DaemonResult<Option<RawRecord>> {
    match raw.as_mut() {
        Some(stream) => stream.next().await,
        None => std::future::pending().await,
    }
}

struct Actor {
    output: native_stdio::ChildOutput,
    writer: mpsc::Sender<Value>,
    outgoing: mpsc::UnboundedSender<DaemonResult<Value>>,
    pending: HashMap<u64, Reply>,
    stream_request: Option<u64>,
    next_id: u64,
    versioned: bool,
}

impl Actor {
    async fn run(
        &mut self,
        requests: &mut mpsc::Receiver<Input>,
        mut failures: mpsc::Receiver<DaemonError>,
    ) -> DaemonResult<Option<oneshot::Sender<()>>> {
        loop {
            tokio::select! {
                command = requests.recv() => match command {
                    Some(Input::Request { method, params, reply }) => {
                        let id = self.next_id;
                        self.next_id += 1;
                        self.pending.retain(|_, reply| !reply.is_closed());
                        let frame = json!({"id":id,"method":method,"params":params});
                        if let Err(error) = self.write(frame) {
                            let _ = reply.send(Err(error));
                        } else {
                            self.pending.insert(id, reply);
                        }
                    }
                    Some(Input::StreamRequest { method, params, accepted }) => {
                        let id = self.next_id;
                        self.next_id += 1;
                        let result = self.write(json!({"id":id,"method":method,"params":params})).map(|()| {
                            self.stream_request = Some(id);
                            id
                        });
                        let _ = accepted.send(result);
                    }
                    Some(Input::Send(value, queued)) => {
                        if let Err(error) = self.write(value) {
                            let _ = queued.send(Err(DaemonError::from_message(error.message())));
                            return Err(error);
                        }
                        let _ = queued.send(Ok(()));
                    }
                    Some(Input::Stop(done)) => return Ok(Some(done)),
                    None => return Ok(None),
                },
                failure = failures.recv() => {
                    return Err(failure.unwrap_or_else(|| DaemonError::said(disconnected())));
                },
                frame = self.output.next_frame() => match frame? {
                    Some(Frame::Json(value)) => {
                        let stream_reply = value.get("method").is_none() && self.stream_request.is_some()
                            && value["id"].as_u64() == self.stream_request;
                        if stream_reply { self.stream_request = None; }
                        if stream_reply || value.get("method").is_some() {
                            self.outgoing.send(Ok(value)).map_err(|_| DaemonError::said(disconnected()))?;
                        } else if let Some(reply) = value["id"].as_u64().and_then(|id| self.pending.remove(&id)) {
                            let _ = reply.send(Ok(value));
                        }
                    }
                    Some(Frame::Oversized(head)) => {
                        let error = DaemonError::ResponseTooLarge;
                        let id = response_id(&head);
                        if id.is_some() && id == self.stream_request {
                            self.stream_request = None;
                            self.outgoing.send(Ok(json!({"id":id,"error":{"message":error.to_string()}})))
                                .map_err(|_| DaemonError::said(disconnected()))?;
                        } else if let Some(reply) = id.and_then(|id| self.pending.remove(&id)) {
                            let _ = reply.send(Err(error));
                        } else {
                            return Err(error);
                        }
                    }
                    Some(Frame::Invalid(error)) => return Err(error.into()),
                    None => return Err(DaemonError::said(disconnected())),
                }
            }
        }
    }

    fn write(&self, mut value: Value) -> DaemonResult<()> {
        if self.versioned {
            value["jsonrpc"] = json!("2.0");
        }
        self.writer.try_send(value).map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemon.agent.requestNotDelivered"
            ))
        })
    }
}

fn not_delivered() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemon.agent.requestNotDelivered"
    ))
}

/// The writer of a hosted child ends after its first failed write, which it reports first; a
/// command that finds it gone waits with that failure for the child's exit.
fn writer_gone(
    failure: &mut Option<(tokio::time::Instant, DaemonError)>,
    reported: &mut mpsc::Receiver<DaemonError>,
) {
    if failure.is_none() {
        let error = reported
            .try_recv()
            .unwrap_or_else(|_| DaemonError::said(disconnected()));
        *failure = Some((tokio::time::Instant::now() + EXIT_WAIT, error));
    }
}

fn response_id(head: &str) -> Option<u64> {
    // Codex emits the ID first. If the head is not a response, losing it
    // cannot be recovered by rejecting only a call.
    let rest = head
        .trim_start()
        .strip_prefix('{')?
        .trim_start()
        .strip_prefix("\"id\"")?;
    let rest = rest.trim_start().strip_prefix(':')?.trim_start();
    let (id, tail) = rest.split_once(',')?;
    let tail = tail.trim_start();
    if !tail.starts_with("\"result\"") && !tail.starts_with("\"error\"") {
        return None;
    }
    id.trim_end().parse().ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    // A hosted agent that refused to start has exited before its first request reaches it; the
    // request fails with what the agent said on stderr, however the exit and the request race.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_request_to_a_hosted_agent_that_refused_gets_its_words() {
        let root = PathBuf::from(format!(
            "/tmp/stoa-rpc-{}",
            &Uuid::now_v7().simple().to_string()[20..]
        ));
        let host = crate::agent_host::serve_thin(&root);
        let client = ThinSessionClient::open(
            root.clone(),
            stoa_domain::DaemonId::new(),
            stoa_domain::PaneId::new(),
            "codex".into(),
            "thread".into(),
            root.clone(),
            json!({}),
            None,
            json!({}),
        )
        .await
        .unwrap();
        let connection = Connection::launch_remote(
            RemoteLaunchSpec {
                host: client,
                executable: "/bin/sh".into(),
                args: vec!["-c".into(), "printf 'Error: busy\\n' >&2; exit 1".into()],
                cwd: root.clone(),
                env: SessionEnvironment::default(),
                frame_limit: 1024 * 1024,
            },
            true,
        )
        .await
        .unwrap();
        for wait in [0, 500] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let error = connection
                .caller
                .request("initialize", json!({}), Duration::from_secs(10))
                .await
                .unwrap_err();
            assert_eq!(error.user_message(), "Error: busy", "after {wait} ms");
        }
        // A notification, such as Codex's `initialized`, gets the same reason.
        let error = connection
            .caller
            .send(json!({"method":"initialized"}))
            .await
            .unwrap_err();
        assert_eq!(error.user_message(), "Error: busy");
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn output_burst_preserves_the_connection_and_event_order() {
        let mut child = crate::process::async_command("/bin/sh");
        child.args([
            "-c",
            r#"
            IFS= read -r first
            case "$first" in *'"method":"turn/start"'*) ;; *) exit 4;; esac
            i=0
            while [ "$i" -lt 499 ]; do
                printf '{"method":"item/commandExecution/outputDelta","params":{"delta":"%s"}}\n' "$i"
                i=$((i+1))
            done
            printf '%s\n' '{"id":9,"method":"item/commandExecution/requestApproval","params":{}}'
            printf '%s\n' '{"id":1,"result":{"turn":{"id":"first"}}}'
            IFS= read -r answer
            case "$answer" in *'"id":9'*'"decision":"accept"'*) ;; *) exit 5;; esac
            printf '%s\n' '{"method":"turn/completed","params":{"turn":{"id":"first","status":"completed"}}}'
            cat >/dev/null
        "#,
        ]);
        let mut host = Connection::launch(child, 1024 * 1024).unwrap();
        let response = host
            .caller
            .request("turn/start", json!({}), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(response["result"]["turn"]["id"], "first");

        tokio::time::timeout(Duration::from_secs(5), async {
            for index in 0..499 {
                let event = host.next().await.unwrap();
                assert_eq!(event["method"], "item/commandExecution/outputDelta");
                assert_eq!(event["params"]["delta"], index.to_string());
            }
            let approval = host.next().await.unwrap();
            assert_eq!(approval["method"], "item/commandExecution/requestApproval");
            assert_eq!(approval["id"], 9);
            host.caller
                .send(json!({"id":9,"result":{"decision":"accept"}}))
                .await
                .unwrap();
            let completion = host.next().await.unwrap();
            assert_eq!(completion["method"], "turn/completed");
            assert_eq!(completion["params"]["turn"]["status"], "completed");
        })
        .await
        .unwrap();
        host.close().await;
    }

    #[tokio::test]
    async fn answers_a_provider_request_while_the_client_call_waits() {
        let mut child = crate::process::async_command("/bin/sh");
        child.args([
            "-c",
            r#"
            IFS= read -r first
            case "$first" in *'"method":"turn/start"'*) ;; *) exit 4;; esac
            printf '%s\n' '{"id":9,"method":"item/commandExecution/requestApproval","params":{}}'
            IFS= read -r answer
            case "$answer" in *'"id":9'*'"decision":"decline"'*) ;; *) exit 5;; esac
            printf '%s\n' '{"id":1,"result":{"turn":{"id":"first"}}}'
            cat >/dev/null
        "#,
        ]);
        let mut host = Connection::launch(child, 1024 * 1024).unwrap();
        let caller = host.caller.clone();
        let running = tokio::spawn(async move {
            caller
                .request("turn/start", json!({}), Duration::from_secs(3))
                .await
        });
        let request = tokio::time::timeout(Duration::from_secs(3), host.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(request["id"], 9);
        assert_eq!(request["method"], "item/commandExecution/requestApproval");
        host.caller
            .send(json!({"id":9,"result":{"decision":"decline"}}))
            .await
            .unwrap();
        assert_eq!(
            running.await.unwrap().unwrap()["result"]["turn"]["id"],
            "first"
        );
        host.close().await;
    }
}
