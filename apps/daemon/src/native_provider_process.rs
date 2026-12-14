//! Native provider subprocesses owned by the Agent Host. Each Pane has its own streams.
use crate::{
    agent_host::acp_terminals::{stop_tree, terminate_tree},
    error::{DaemonError, DaemonResult},
    native_stdio,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, ChildStderr, ChildStdin},
    sync::mpsc,
};
use uuid::Uuid;

const STOP_TIMEOUT: Duration = Duration::from_secs(4);
const WRITE_TIMEOUT: Duration = Duration::from_secs(20);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    target: Uuid,
    request_id: Uuid,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Action {
    Open {
        provider: Provider,
        executable: PathBuf,
        args: Vec<String>,
        cwd: PathBuf,
        env: HashMap<String, String>,
    },
    Write {
        frame: Value,
    },
    Control {
        subtype: String,
        fields: serde_json::Map<String, Value>,
    },
    EndInput,
    Stop {
        force: bool,
    },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Claude,
    Codex,
    Acp,
}

impl Provider {
    fn launch_action(self) -> String {
        match self {
            Self::Claude => stoa_text::text!("daemonAgents.claude.startFailed"),
            Self::Codex => stoa_text::text!("daemonAgents.codex.startFailed"),
            Self::Acp => stoa_text::text!("daemonAgents.acp.startFailed"),
        }
    }
}

enum Input {
    Write {
        request: Uuid,
        frame: Value,
    },
    Control {
        request: Uuid,
        subtype: String,
        fields: serde_json::Map<String, Value>,
    },
    End {
        request: Uuid,
    },
    Stop {
        request: Uuid,
        force: bool,
    },
}

enum WriteOperation {
    Send(Value),
    Close,
}

#[derive(Clone, Copy)]
enum Acknowledgement {
    Write(Uuid),
    Control(Uuid),
    None,
}

struct WriteRequest {
    operation: WriteOperation,
    acknowledgement: Acknowledgement,
}

struct WriteResult {
    result: DaemonResult<()>,
    acknowledgement: Acknowledgement,
}

pub(crate) struct Children {
    running: HashMap<Uuid, mpsc::Sender<Input>>,
    output: mpsc::Sender<Value>,
}

impl Children {
    pub(crate) fn new(output: mpsc::Sender<Value>) -> Self {
        Self {
            running: HashMap::new(),
            output,
        }
    }

    /// Accept input without waiting for a particular Pane's process or for its stdin pipe.
    pub(crate) fn accept(&mut self, request: Request) -> Option<Value> {
        let Request {
            target,
            request_id,
            action,
        } = request;
        self.running.retain(|_, running| !running.is_closed());
        match action {
            Action::Open {
                provider,
                executable,
                args,
                cwd,
                env,
            } => {
                let result = self.open(target, provider, executable, args, cwd, env);
                Some(reply(target, request_id, result))
            }
            action => {
                let input = match action {
                    Action::Write { frame } => Input::Write {
                        request: request_id,
                        frame,
                    },
                    Action::Control { subtype, fields } => Input::Control {
                        request: request_id,
                        subtype,
                        fields,
                    },
                    Action::EndInput => Input::End {
                        request: request_id,
                    },
                    Action::Stop { force } => Input::Stop {
                        request: request_id,
                        force,
                    },
                    Action::Open { .. } => unreachable!(),
                };
                let result = self
                    .running
                    .get(&target)
                    .ok_or_else(|| {
                        DaemonError::said(stoa_protocol::agent_text!("daemon.agent.processEnded"))
                    })
                    .and_then(|running| {
                        running.try_send(input).map_err(|_| {
                            DaemonError::said(stoa_protocol::agent_text!(
                                "daemon.agent.requestNotDelivered"
                            ))
                        })
                    });
                result
                    .err()
                    .map(|error| reply(target, request_id, Err(error)))
            }
        }
    }

    fn open(
        &mut self,
        target: Uuid,
        provider: Provider,
        executable: PathBuf,
        args: Vec<String>,
        cwd: PathBuf,
        env: HashMap<String, String>,
    ) -> DaemonResult<Value> {
        if self.running.contains_key(&target) {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemon.agent.alreadyOpen"
            )));
        }
        let mut command = crate::process::async_command(executable);
        command.args(args).env_clear().envs(env).current_dir(cwd);
        #[cfg(unix)]
        command.process_group(0);
        let (child, input, output, stderr) = native_stdio::spawn(command, true)
            .map_err(|error| DaemonError::from(error).during(provider.launch_action()))?;
        let pid = child.id();
        let (requests, inbound) = mpsc::channel(64);
        let output_sender = self.output.clone();
        self.running.insert(target, requests);
        tokio::spawn(run(
            target,
            provider,
            child,
            input,
            output.with_limit(128 * 1024 * 1024),
            stderr.expect("piped stderr"),
            inbound,
            output_sender,
        ));
        Ok(json!({"pid":pid}))
    }
}

fn reply(target: Uuid, request: Uuid, result: DaemonResult<Value>) -> Value {
    let mut message = json!({"nativeProvider":{"target":target,"requestId":request}});
    match result {
        Ok(value) => message["nativeProvider"]["result"] = value,
        Err(error) => message["nativeProvider"]["error"] = json!(error.user_message()),
    }
    message
}

fn event(target: Uuid, kind: &str, value: Value) -> Value {
    json!({"nativeProvider":{"target":target,"type":kind,"value":value}})
}

#[expect(clippy::too_many_arguments)]
async fn run(
    target: Uuid,
    provider: Provider,
    mut child: Child,
    input: ChildStdin,
    mut frames: native_stdio::ChildOutput,
    errors: ChildStderr,
    mut inbound: mpsc::Receiver<Input>,
    outbound: mpsc::Sender<Value>,
) {
    let error_output = outbound.clone();
    let mut stderr = tokio::spawn(async move {
        let mut errors = BufReader::new(errors).lines();
        while let Ok(Some(line)) = errors.next_line().await {
            if error_output
                .send(event(target, "stderr", json!(line)))
                .await
                .is_err()
            {
                break;
            }
        }
    });
    let (writes, write_requests) = mpsc::channel(64);
    let (report, mut written) = mpsc::channel(64);
    let writer = tokio::spawn(write_input(input, write_requests, report));
    let mut stopping = None;
    let mut stop_ack = Vec::new();
    let mut controls = HashMap::<Uuid, (tokio::time::Instant, String)>::new();
    let result: DaemonResult<()> = async {
        loop {
            let deadline = controls.values().map(|(deadline, _)| *deadline).min();
            tokio::select! {
                request = inbound.recv() => match request {
                    Some(Input::Write { request, frame }) => {
                        if let Err(error) = enqueue(&writes, WriteOperation::Send(frame), Acknowledgement::Write(request))
                            && outbound.send(reply(target, request, Err(error))).await.is_err()
                        {
                            break;
                        }
                    }
                    Some(Input::Control { request, subtype, mut fields }) => {
                        fields.insert("subtype".into(), json!(subtype));
                        let frame = json!({"type":"control_request","request_id":request,"request":fields});
                        match enqueue(&writes, WriteOperation::Send(frame), Acknowledgement::Control(request)) {
                            Ok(()) => {
                                controls.insert(request, (tokio::time::Instant::now() + CONTROL_TIMEOUT, subtype));
                            }
                            Err(error) => {
                                if outbound.send(reply(target, request, Err(error))).await.is_err() { break; }
                            }
                        }
                    }
                    Some(Input::End { request }) => {
                        if let Err(error) = enqueue(&writes, WriteOperation::Close, Acknowledgement::Write(request))
                            && outbound.send(reply(target, request, Err(error))).await.is_err()
                        {
                            break;
                        }
                    }
                    Some(Input::Stop { request, force }) => {
                        writer.abort();
                        stop_ack.push(request);
                        if force {
                            stop_tree(&mut child).await;
                        }
                        stopping.get_or_insert_with(|| tokio::time::Instant::now() + STOP_TIMEOUT);
                    }
                    None => break,
                },
                result = written.recv(), if !written.is_closed() => {
                    if let Some(WriteResult { result, acknowledgement }) = result {
                        let response = match acknowledgement {
                            Acknowledgement::Write(request) => Some(reply(target, request, result.map(|()| Value::Null))),
                            Acknowledgement::Control(request) => result.err().map(|error| {
                                controls.remove(&request);
                                reply(target, request, Err(error))
                            }),
                            Acknowledgement::None => None,
                        };
                        if let Some(response) = response && outbound.send(response).await.is_err() { break; }
                    }
                },
                frame = frames.next_frame() => match frame? {
                    Some(native_stdio::Frame::Json(value)) => {
                        if matches!(provider, Provider::Claude) && value["type"] == "control_response" {
                            if let Some(request) = value["response"]["request_id"].as_str()
                                .and_then(|request| request.parse::<Uuid>().ok())
                                && controls.remove(&request).is_some()
                                && outbound.send(reply(target, request, Ok(value))).await.is_err()
                            {
                                break;
                            }
                            continue;
                        }
                        if outbound.send(event(target, "frame", value)).await.is_err() {
                            break;
                        }
                    }
                    Some(native_stdio::Frame::Oversized(head)) => {
                        if matches!(provider, Provider::Claude) {
                            return Err(DaemonError::said(stoa_protocol::agent_text!("daemon.agent.claudeResponseTooLarge")));
                        }
                        if outbound.send(event(target, "oversized", json!(head))).await.is_err() {
                            break;
                        }
                    }
                    Some(native_stdio::Frame::Invalid(error)) => {
                        if matches!(provider, Provider::Claude) {
                            return Err(error.into());
                        }
                        if outbound.send(event(target, "malformed", json!(error.to_string()))).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                },
                () = async { tokio::time::sleep_until(stopping.expect("enabled stop timeout")).await; }, if stopping.is_some() => {
                    terminate_tree(&mut child).await;
                    break;
                }
                () = async { tokio::time::sleep_until(deadline.expect("enabled control timeout")).await; }, if deadline.is_some() => {
                    let now = tokio::time::Instant::now();
                    let expired = controls.iter().filter_map(|(request, (deadline, _))|
                        (*deadline <= now).then_some(*request)).collect::<Vec<_>>();
                    for request in expired {
                        let (_, subtype) = controls.remove(&request).expect("expired control still exists");
                        let failure = DaemonError::said(stoa_protocol::agent_text!("daemon.agent.claudeControlUnanswered", request = subtype));
                        if outbound.send(reply(target, request, Err(failure))).await.is_err() {
                            return Ok(());
                        }
                        let frame = json!({"type":"control_cancel_request","request_id":request});
                        let _ = enqueue(&writes, WriteOperation::Send(frame), Acknowledgement::None);
                    }
                }
            }
        }
        Ok(())
    }.await;
    writer.abort();
    let _ = writer.await;
    let status = match tokio::time::timeout(STOP_TIMEOUT, child.wait()).await {
        Ok(status) => status.ok(),
        Err(_) => {
            terminate_tree(&mut child).await;
            child.wait().await.ok()
        }
    };
    if tokio::time::timeout(Duration::from_millis(250), &mut stderr)
        .await
        .is_err()
    {
        stderr.abort();
    }
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.and_then(|status| status.signal())
    };
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    let _ = outbound
        .send(event(
            target,
            "exit",
            json!({
                "code":status.and_then(|status| status.code()),
                "signal":signal,
                "error":result.err().map(|error| error.user_message()),
            }),
        ))
        .await;
    for request in stop_ack {
        let _ = outbound.send(reply(target, request, Ok(Value::Null))).await;
    }
}

fn enqueue(
    writes: &mpsc::Sender<WriteRequest>,
    operation: WriteOperation,
    acknowledgement: Acknowledgement,
) -> DaemonResult<()> {
    writes
        .try_send(WriteRequest {
            operation,
            acknowledgement,
        })
        .map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!("daemon.agent.inputNotDelivered"))
        })
}

async fn write_input(
    input: ChildStdin,
    mut requests: mpsc::Receiver<WriteRequest>,
    report: mpsc::Sender<WriteResult>,
) {
    let mut input = Some(input);
    while let Some(WriteRequest {
        operation,
        acknowledgement,
    }) = requests.recv().await
    {
        let result = match operation {
            WriteOperation::Send(frame) => send(&mut input, &frame).await,
            WriteOperation::Close => {
                input.take();
                Ok(())
            }
        };
        if !matches!(acknowledgement, Acknowledgement::None)
            && report
                .send(WriteResult {
                    result,
                    acknowledgement,
                })
                .await
                .is_err()
        {
            break;
        }
    }
}

async fn send(input: &mut Option<ChildStdin>, frame: &Value) -> DaemonResult<()> {
    let Some(stream) = input.as_mut() else {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.agent.claudeInputClosed"
        )));
    };
    match tokio::time::timeout(WRITE_TIMEOUT, native_stdio::write(stream, frame)).await {
        Ok(result) => result,
        Err(_) => {
            // A timed-out write may have left a partial JSON line.
            input.take();
            Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemon.agent.claudeInputTimedOut"
            )))
        }
    }
}
