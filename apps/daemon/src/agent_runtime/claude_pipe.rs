//! Calls and callbacks from a Rust session to the native Claude process (direct child in tests,
//! or hosted in the Thin Agent Process Host in production).
use crate::{
    agent_host::{
        ExitReason,
        process_client::{RawRecord, RawStream, ThinSessionClient},
        wire::{RawEvent, SessionEnvironment, TempFileSpec},
    },
    error::{DaemonError, DaemonResult},
    native_provider_process::{Children, Request},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use stoa_protocol::AgentText;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

/// Why a request to the Claude Code process cannot complete once its connection is gone.
pub(super) fn ended() -> (String, AgentText) {
    stoa_protocol::agent_text!("daemonAgents.claude.processEnded")
}

const RPC_DEADLINE: Duration = Duration::from_secs(45);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
const CLAUDE_STOP_GRACE_MS: u64 = 4_000;
/// How long a write that failed waits for the child's exit, whose reason explains it. The Host
/// records an exit within its 2-second wait for the child and 250 ms for its stderr.
const EXIT_WAIT: Duration = Duration::from_secs(3);

type Reply = oneshot::Sender<DaemonResult<Value>>;

pub(super) enum ProcessEvent {
    Frame(Value),
    /// Why the process ended.
    Exit(crate::error::Message),
}

pub(crate) struct ClaudeProcess {
    pub client: ClaudeClient,
    events: mpsc::Receiver<DaemonResult<ProcessEvent>>,
    _configuration: Vec<Configuration>,
    last_seq: Arc<AtomicU64>,
    process_id: Option<Uuid>,
}

pub(super) struct Configuration {
    pub path: PathBuf,
}

impl Configuration {
    pub(super) fn write(directory: &Path, kind: &str, config: &Value) -> DaemonResult<Self> {
        let path = Self::path(directory, kind);
        crate::files::atomic_write(&path, &serde_json::to_vec(config)?, true)?;
        Ok(Self { path })
    }

    pub(super) fn path(directory: &Path, kind: &str) -> PathBuf {
        directory.join(format!("stoa-claude-{kind}-{}.json", Uuid::new_v4()))
    }
}

impl Drop for Configuration {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[derive(Clone)]
pub(crate) struct ClaudeClient {
    actions: mpsc::Sender<(Value, Reply)>,
    exit: ExitReason,
}

impl ClaudeProcess {
    pub(crate) fn launch(
        executable: &Path,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> DaemonResult<Self> {
        let pane = Uuid::new_v4();
        let (wire_tx, wire_rx) = mpsc::channel(128);
        let mut children = Children::new(wire_tx);
        let open = json!({"type":"open","provider":"claude","executable":executable,"args":args,"cwd":cwd,"env":env});
        let result = dispatch(&mut children, pane, Uuid::new_v4(), open)?
            .ok_or_else(|| DaemonError::said(ended()))?;
        result?;
        let (client, actions) = mpsc::channel(64);
        let (output, events) = mpsc::channel(256);
        let exit = ExitReason::default();
        tokio::spawn(drive(
            pane,
            children,
            actions,
            wire_rx,
            output,
            exit.clone(),
        ));
        Ok(Self {
            client: ClaudeClient {
                actions: client,
                exit,
            },
            events,
            _configuration: Vec::new(),
            last_seq: Arc::new(AtomicU64::new(0)),
            process_id: None,
        })
    }

    pub(super) async fn launch_remote(
        host: ThinSessionClient,
        executable: &Path,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
        temp_files: Vec<TempFileSpec>,
    ) -> DaemonResult<Self> {
        let spawned = host
            .spawn_child(
                executable.to_path_buf(),
                args.to_vec(),
                cwd.to_path_buf(),
                SessionEnvironment(env.clone()),
                temp_files,
                128 * 1024 * 1024,
            )
            .await?;
        let raw = host.stream_raw(spawned.process_id, 0).await?;
        Ok(Self::from_remote(host, spawned.process_id, raw, 0))
    }

    pub(super) async fn attach_remote(
        host: ThinSessionClient,
        process_id: Uuid,
        after: u64,
    ) -> DaemonResult<(Self, Vec<RawRecord>)> {
        let mut raw = host.stream_raw(process_id, after).await?;
        let catch_up = raw.drain_catch_up(after).await?;
        let current_seq = catch_up
            .last()
            .map_or(raw.current.max(after), |record| record.sequence);
        let process = Self::from_remote(host, process_id, raw, current_seq);
        Ok((process, catch_up))
    }

    fn from_remote(
        host: ThinSessionClient,
        process_id: Uuid,
        raw: RawStream,
        initial_seq: u64,
    ) -> Self {
        let (client, actions) = mpsc::channel(64);
        let (output, events) = mpsc::channel(256);
        let last_seq = Arc::new(AtomicU64::new(initial_seq));
        let seq_ref = Arc::clone(&last_seq);
        let exit = ExitReason::default();
        tokio::spawn(drive_remote(
            host,
            process_id,
            raw,
            seq_ref,
            actions,
            output,
            exit.clone(),
        ));
        Self {
            client: ClaudeClient {
                actions: client,
                exit,
            },
            events,
            _configuration: Vec::new(),
            last_seq,
            process_id: Some(process_id),
        }
    }

    pub(super) fn keep_configuration(mut self, configuration: Vec<Configuration>) -> Self {
        self._configuration = configuration;
        self
    }

    pub(super) fn last_seq(&self) -> u64 {
        self.last_seq.load(Ordering::Acquire)
    }

    pub(super) fn process_id(&self) -> Option<Uuid> {
        self.process_id
    }

    pub(crate) async fn next(&mut self) -> DaemonResult<Value> {
        match self.next_event().await? {
            ProcessEvent::Frame(frame) => Ok(frame),
            ProcessEvent::Exit(reason) => Err(DaemonError::from_message(reason)),
        }
    }

    pub(super) async fn next_event(&mut self) -> DaemonResult<ProcessEvent> {
        self.events
            .recv()
            .await
            .unwrap_or_else(|| Err(DaemonError::said(ended())))
    }

    pub(crate) async fn close(self) {
        self.stop().await;
    }

    pub(super) async fn stop(&self) {
        let _ = self.client.call(json!({"type":"endInput"})).await;
        let _ = self.client.call(json!({"type":"stop","force":false})).await;
    }
}

impl ClaudeClient {
    pub(crate) async fn send(&self, frame: Value) -> DaemonResult<()> {
        self.call(json!({"type":"write","frame":frame}))
            .await
            .map(|_| ())
    }

    pub(crate) async fn control(&self, command: &str, fields: Value) -> DaemonResult<Value> {
        let reply = self
            .call(json!({"type":"control","subtype":command,"fields":fields}))
            .await?;
        let response = &reply["response"];
        if response["subtype"] != "success" {
            return Err(response["error"].as_str().map_or_else(
                || DaemonError::said(stoa_protocol::agent_text!("daemonAgents.claude.refused")),
                DaemonError::remote,
            ));
        }
        Ok(response.clone())
    }

    async fn call(&self, request: Value) -> DaemonResult<Value> {
        let (reply, wait) = oneshot::channel();
        let gone = || self.exit.error(|| DaemonError::said(ended()));
        tokio::time::timeout(RPC_DEADLINE, async {
            self.actions
                .send((request, reply))
                .await
                .map_err(|_| gone())?;
            wait.await.map_err(|_| gone())?
        })
        .await
        .map_err(|_| DaemonError::said(stoa_protocol::agent_text!("daemonAgents.claude.noReply")))?
    }
}

async fn drive_remote(
    host: ThinSessionClient,
    process_id: Uuid,
    raw: RawStream,
    last_seq: Arc<AtomicU64>,
    mut actions: mpsc::Receiver<(Value, Reply)>,
    events: mpsc::Sender<DaemonResult<ProcessEvent>>,
    exit: ExitReason,
) {
    let mut raw = Some(raw);
    let mut controls = HashMap::<Uuid, (tokio::time::Instant, String, Reply)>::new();
    // Writes that failed because the child is gone wait for its exit, whose reason they get,
    // such as `initialize` written as Claude Code refuses to start.
    let mut failed = Vec::<(tokio::time::Instant, DaemonError, Reply)>::new();
    // Why the process ended, for the requests still waiting on it.
    let mut exited = None;
    loop {
        let deadline = controls
            .values()
            .map(|(deadline, _, _)| *deadline)
            .chain(failed.iter().map(|(deadline, _, _)| *deadline))
            .min();
        tokio::select! {
            call = actions.recv() => {
                let Some((action, reply)) = call else {
                    // Daemon shutting down: drop without stopping the remote child process.
                    break;
                };
                match action["type"].as_str() {
                    Some("write") => {
                        let frame = action["frame"].clone();
                        match host.write_child(process_id, frame, true).await {
                            Ok(()) => {
                                let _ = reply.send(Ok(Value::Null));
                            }
                            Err(error) => failed.push((tokio::time::Instant::now() + EXIT_WAIT, error, reply)),
                        }
                    }
                    Some("control") => {
                        let id = Uuid::new_v4();
                        let subtype = action["subtype"].as_str().unwrap_or_default().to_owned();
                        let mut fields = action["fields"].as_object().cloned().unwrap_or_default();
                        fields.insert("subtype".into(), json!(subtype));
                        let frame = json!({"type":"control_request","request_id":id,"request":fields});
                        match host.write_child(process_id, frame, true).await {
                            Ok(()) => {
                                controls.insert(id, (tokio::time::Instant::now() + CONTROL_TIMEOUT, subtype, reply));
                            }
                            Err(error) => failed.push((tokio::time::Instant::now() + EXIT_WAIT, error, reply)),
                        }
                    }
                    Some("endInput") => {
                        let res = host.end_child_input(process_id).await.map(|()| Value::Null);
                        let _ = reply.send(res);
                    }
                    Some("stop") => {
                        let force = action["force"] == true;
                        let _ = host.stop_child(process_id, force, CLAUDE_STOP_GRACE_MS).await;
                        let _ = reply.send(Ok(Value::Null));
                        break;
                    }
                    _ => {
                        let _ = reply.send(Err(DaemonError::configuration("unknown Claude pipe action")));
                    }
                }
            }
            next = next_remote_claude(&mut raw) => match next {
                Ok(Some(record)) => {
                    last_seq.store(record.sequence, Ordering::Release);
                    match record.event {
                        RawEvent::Out { .. } | RawEvent::TerminalsChanged => {}
                        RawEvent::In { frame } => {
                            if frame["type"] == "control_response" {
                                if let Some(id) = frame["response"]["request_id"]
                                    .as_str()
                                    .and_then(|s| s.parse::<Uuid>().ok())
                                    && let Some((_, _, reply)) = controls.remove(&id)
                                {
                                    let _ = reply.send(Ok(frame));
                                }
                                continue;
                            }
                            if events.send(Ok(ProcessEvent::Frame(frame))).await.is_err() {
                                break;
                            }
                        }
                        RawEvent::Oversized { .. } => {
                            let _ = events.send(Err(DaemonError::said(stoa_protocol::agent_text!("daemonAgents.claude.replyTooLarge")))).await;
                            break;
                        }
                        RawEvent::Malformed { error } => {
                            let _ = events.send(Err(DaemonError::remote(error))).await;
                            break;
                        }
                        RawEvent::Exit(record) => {
                            let reason = super::exit_reason(record, ended);
                            exit.set(reason.clone());
                            exited = Some(reason.clone());
                            let _ = events.send(Ok(ProcessEvent::Exit(reason))).await;
                            break;
                        }
                    }
                }
                Ok(None) | Err(_) => {
                    let after = last_seq.load(Ordering::Acquire);
                    match host.stream_raw(process_id, after).await {
                        Ok(stream) if stream.running || stream.current > after => {
                            raw = Some(stream);
                        }
                        _ => {
                            let _ = events.send(Err(DaemonError::said(ended()))).await;
                            break;
                        }
                    }
                }
            },
            () = async { tokio::time::sleep_until(deadline.expect("deadline")).await }, if deadline.is_some() => {
                let now = tokio::time::Instant::now();
                let expired = controls
                    .iter()
                    .filter_map(|(id, (d, _, _))| (*d <= now).then_some(*id))
                    .collect::<Vec<_>>();
                for (_, error, reply) in failed.extract_if(.., |(d, _, _)| *d <= now) {
                    let _ = reply.send(Err(error));
                }
                for id in expired {
                    if let Some((_, subtype, reply)) = controls.remove(&id) {
                        let _ = reply.send(Err(DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.claude.controlNoReply",
                            subtype = subtype
                        ))));
                        let cancel = json!({"type":"control_cancel_request","request_id":id});
                        let _ = host.write_child(process_id, cancel, false).await;
                    }
                }
            }
        }
    }
    for (_, error, reply) in failed {
        let error = exited.clone().map_or(error, DaemonError::from_message);
        let _ = reply.send(Err(error));
    }
    let reason = exited.unwrap_or_else(|| ended().into());
    for (_, (_, _, reply)) in controls {
        let _ = reply.send(Err(DaemonError::from_message(reason.clone())));
    }
}

async fn next_remote_claude(raw: &mut Option<RawStream>) -> DaemonResult<Option<RawRecord>> {
    match raw.as_mut() {
        Some(stream) => stream.next().await,
        None => std::future::pending().await,
    }
}

async fn drive(
    pane: Uuid,
    mut children: Children,
    mut actions: mpsc::Receiver<(Value, Reply)>,
    mut provider: mpsc::Receiver<Value>,
    events: mpsc::Sender<DaemonResult<ProcessEvent>>,
    exit: ExitReason,
) {
    let mut pending = HashMap::<Uuid, Reply>::new();
    let mut exited = None;
    loop {
        tokio::select! {
            call = actions.recv() => {
                let Some((action, reply)) = call else { break };
                let request = Uuid::new_v4();
                match dispatch(&mut children, pane, request, action) {
                    Ok(None) => { pending.retain(|_, reply| !reply.is_closed()); pending.insert(request, reply); }
                    Ok(Some(result)) => { let _ = reply.send(result); }
                    Err(error) => { let _ = reply.send(Err(error)); }
                }
            }
            received = provider.recv() => {
                let Some(received) = received else { break };
                let message = &received["nativeProvider"];
                if let Some(id) = message["requestId"].as_str().and_then(|id| Uuid::parse_str(id).ok()) {
                    if let Some(reply) = pending.remove(&id) { let _ = reply.send(delivery_result(message)); }
                    continue;
                }
                match message["type"].as_str() {
                    Some("frame") => if events.try_send(Ok(ProcessEvent::Frame(message["value"].clone()))).is_err() { break; },
                    Some("exit") => {
                        let contents = &message["value"];
                        let reason: crate::error::Message = contents["error"]
                            .as_str()
                            .map_or_else(|| ended().into(), |reason| reason.to_owned().into());
                        exit.set(reason.clone());
                        exited = Some(reason.clone());
                        let _ = events.send(Ok(ProcessEvent::Exit(reason))).await;
                        break;
                    }
                    _ => {}
                }
            }
        }
    }
    let reason = exited.unwrap_or_else(|| ended().into());
    for (_, reply) in pending {
        let _ = reply.send(Err(DaemonError::from_message(reason.clone())));
    }
}

fn dispatch(
    children: &mut Children,
    pane: Uuid,
    id: Uuid,
    mut action: Value,
) -> DaemonResult<Option<DaemonResult<Value>>> {
    action["target"] = json!(pane);
    action["requestId"] = json!(id);
    let request: Request = serde_json::from_value(action)?;
    Ok(children
        .accept(request)
        .map(|response| delivery_result(&response["nativeProvider"])))
}

fn delivery_result(value: &Value) -> DaemonResult<Value> {
    if let Some(error) = value["error"].as_str() {
        return Err(DaemonError::remote(error));
    }
    Ok(value["result"].clone())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    // Claude Code refusing to start has exited before `initialize` reaches it, or as it does;
    // either way `initialize` and what follows fail with what it said on stderr.
    #[tokio::test]
    async fn a_request_to_a_claude_that_refused_gets_its_words() {
        let root = PathBuf::from(format!(
            "/tmp/stoa-pipe-{}",
            &Uuid::now_v7().simple().to_string()[20..]
        ));
        let host = crate::agent_host::serve_thin(&root);
        let client = ThinSessionClient::open(
            root.clone(),
            stoa_domain::DaemonId::new(),
            stoa_domain::PaneId::new(),
            "claude".into(),
            "session".into(),
            root.clone(),
            json!({}),
            None,
            json!({}),
        )
        .await
        .unwrap();
        let process = ClaudeProcess::launch_remote(
            client,
            Path::new("/bin/sh"),
            &["-c".into(), "printf 'Error: busy\\n' >&2; exit 1".into()],
            &root,
            &BTreeMap::new(),
            Vec::new(),
        )
        .await
        .unwrap();
        for wait in [0, 500] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let error = process
                .client
                .control("initialize", json!({}))
                .await
                .unwrap_err();
            assert_eq!(error.user_message(), "Error: busy", "after {wait} ms");
        }
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }
}
