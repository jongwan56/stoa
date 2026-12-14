//! The Daemon's side of the Agent Host: starting it when no service manager does, connecting,
//! and following each Pane's session through the Host's event stream.
use std::path::Path;

use stoa_domain::{DaemonId, PaneId};

#[cfg(windows)]
use super::wire::pipe_name;
#[cfg(unix)]
use super::wire::socket_path;
use super::{
    COMPATIBLE_GENERATION,
    wire::{ChildExit, HostErrorCode, HostedPane, PROTOCOL, Request, Response},
};
use crate::{
    error::{DaemonError, DaemonResult},
    host_endpoint::{AsyncReadWrite, HostEndpoint},
    local_wire,
};

/// The Agent Host's endpoint, named by its wire.
const ENDPOINT: HostEndpoint = HostEndpoint {
    name: "Agent Host",
    command: "agent-host",
    #[cfg(unix)]
    socket: socket_path,
    #[cfg(windows)]
    pipe: pipe_name,
};

pub async fn ensure_running(
    state_dir: &Path,
    daemon_id: DaemonId,
    agent_binary: Option<&Path>,
    allow_fallback_spawn: bool,
) -> DaemonResult<()> {
    ENDPOINT
        .ensure_running(state_dir, daemon_id, agent_binary, allow_fallback_spawn)
        .await
}

/// Sends one request to a Host this Daemon can work with and reads its answer.
pub(super) async fn exchange(
    state_dir: &Path,
    daemon_id: DaemonId,
    message: Request,
) -> DaemonResult<Response> {
    let (mut stream, _) = connect(state_dir, daemon_id).await?;
    async {
        local_wire::write(&mut stream, &message).await?;
        local_wire::read(&mut stream).await
    }
    .await
    .map_err(no_answer)
}

/// A connection to a Host this Daemon can work with: its own generation, or an older one it still
/// uses until that Host is replaced. Nothing can start or resume in a Host older than that.
pub(super) async fn connect(
    state_dir: &Path,
    daemon_id: DaemonId,
) -> DaemonResult<(Box<dyn AsyncReadWrite>, HostStatus)> {
    let (stream, welcome) = handshake(state_dir, daemon_id).await?;
    if welcome.protocol == PROTOCOL && welcome.host.generation >= COMPATIBLE_GENERATION {
        Ok((stream, welcome.host))
    } else {
        Err(DaemonError::AgentHostUpdateRequired)
    }
}

/// The running Host's welcome: its protocol and what it reports about itself.
struct Welcome {
    protocol: u16,
    host: HostStatus,
}

/// Opens a connection to the running Agent Host and reads its welcome. Every Daemon request
/// starts here; the caller decides whether that Host will do.
async fn handshake(
    state_dir: &Path,
    daemon_id: DaemonId,
) -> DaemonResult<(Box<dyn AsyncReadWrite>, Welcome)> {
    let mut stream = ENDPOINT
        .connect(state_dir, daemon_id)
        .await
        .map_err(|error| not_reached(error.into()))?;
    let welcome = async {
        local_wire::write(&mut stream, &Request::Hello { protocol: PROTOCOL }).await?;
        local_wire::read(&mut stream).await
    }
    .await
    .map_err(not_reached)?;
    match welcome {
        Response::Welcome {
            protocol,
            version,
            generation,
        } => Ok((
            stream,
            Welcome {
                protocol,
                host: HostStatus {
                    version,
                    generation,
                },
            },
        )),
        Response::Error { message, code } => Err(host_refusal(message, code)),
        _ => Err(DaemonError::configuration(
            "Agent Host did not send welcome",
        )),
    }
}

/// The Agent Host could not be reached; the system's own text follows.
fn not_reached(error: DaemonError) -> DaemonError {
    error.during(stoa_text::text!("daemon.agentHost.unreachable"))
}

/// The Agent Host stopped answering; the system's own text follows.
pub(super) fn no_answer(error: DaemonError) -> DaemonError {
    error.during(stoa_text::text!("daemon.agentHost.noAnswer"))
}

/// The running Agent Host is older than this Daemon can work with. Nothing can start or resume in
/// it until it is replaced, so waiting for that is not a failure.
pub fn update_required(error: &DaemonError) -> bool {
    matches!(error, DaemonError::AgentHostUpdateRequired)
}

/// The Agent Host runs no session of the Pane.
pub fn session_not_running(error: &DaemonError) -> bool {
    matches!(
        error,
        DaemonError::AgentHost(HostErrorCode::SessionNotRunning)
    )
}

/// What the running Agent Host reports about itself.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostStatus {
    pub version: String,
    pub generation: u16,
}

/// Closes the Pane's session in the Agent Host, whatever its generation; nothing happens if there
/// is none.
pub async fn close(state_dir: &Path, daemon_id: DaemonId, pane_id: PaneId) {
    #[cfg(all(unix, any(test, feature = "test-support")))]
    if let Some(fixture) = super::fixture::fixture_at(state_dir) {
        fixture.closed(pane_id).await;
    }
    let Ok(mut stream) = connect_any_generation(state_dir, daemon_id).await else {
        return;
    };
    if local_wire::write(&mut stream, &Request::Close { pane_id })
        .await
        .is_ok()
    {
        let _: DaemonResult<Response> = local_wire::read(&mut stream).await;
    }
}

pub async fn list(state_dir: &Path, daemon_id: DaemonId) -> DaemonResult<Vec<HostedPane>> {
    match exchange(state_dir, daemon_id, Request::List).await? {
        Response::Value { value } => Ok(serde_json::from_value(value)?),
        response => Err(response_error(response)),
    }
}

pub(crate) async fn inventory(
    state_dir: &Path,
    daemon_id: DaemonId,
) -> DaemonResult<Vec<HostedPane>> {
    // The inventory request is independent of the provider wire. It distinguishes a vacant
    // slot from one that still holds sessions when switching to an incompatible release.
    let mut stream = connect_any_generation(state_dir, daemon_id).await?;
    local_wire::write(&mut stream, &Request::List).await?;
    match local_wire::read(&mut stream).await? {
        Response::Value { value } => Ok(serde_json::from_value(value)?),
        response => Err(response_error(response)),
    }
}

/// The Panes whose provider is working in the running Agent Host, whatever its generation.
pub async fn busy_panes(state_dir: &Path, daemon_id: DaemonId) -> DaemonResult<Vec<PaneId>> {
    let mut stream = connect_any_generation(state_dir, daemon_id).await?;
    local_wire::write(&mut stream, &Request::Activity).await?;
    match local_wire::read(&mut stream).await? {
        Response::Value { value } => Ok(serde_json::from_value(value)?),
        response => Err(response_error(response)),
    }
}

/// A connection to the running Host whatever its generation, for probes that decide about it.
async fn connect_any_generation(
    state_dir: &Path,
    daemon_id: DaemonId,
) -> DaemonResult<Box<dyn AsyncReadWrite>> {
    handshake(state_dir, daemon_id)
        .await
        .map(|(stream, _)| stream)
}

pub async fn status(state_dir: &Path, daemon_id: DaemonId) -> DaemonResult<HostStatus> {
    handshake(state_dir, daemon_id)
        .await
        .map(|(_, welcome)| welcome.host)
}

/// Whether anything listens at the Agent Host's endpoint, answering or not. Only a missing or
/// refused endpoint says no; any other failure, or a connection that does not finish in time,
/// counts as a Host.
pub async fn listening(state_dir: &Path, daemon_id: DaemonId) -> bool {
    use std::io::ErrorKind::{ConnectionRefused, NotFound};
    !matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            ENDPOINT.connect(state_dir, daemon_id),
        )
        .await,
        Ok(Err(error)) if matches!(error.kind(), NotFound | ConnectionRefused)
    )
}

/// The Host's refusal: its code, which reads in the language of whoever sees it, or else its own
/// words.
pub(super) fn host_refusal(message: String, code: Option<HostErrorCode>) -> DaemonError {
    match code {
        Some(code) => DaemonError::AgentHost(code),
        None => DaemonError::remote(message),
    }
}

/// What ended a child, as the Host recorded it (`RawEvent::Exit`): the Host's code, or else its
/// words; for a child that failed, what it wrote to stderr, or else how its process ended. None
/// when it exited cleanly, whatever it wrote on the way.
pub(crate) fn exit_error(exit: ChildExit) -> Option<DaemonError> {
    if let Some(code) = exit.reason {
        return Some(DaemonError::AgentHost(code));
    }
    if let Some(words) = exit.error {
        return Some(DaemonError::remote(words));
    }
    if exit.code == Some(0) {
        return None;
    }
    if let Some(words) = exit.stderr {
        return Some(DaemonError::remote(words));
    }
    match (exit.signal, exit.code) {
        (Some(signal), _) => Some(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.agent.endedBySignal",
            signal = signal
        ))),
        (None, Some(code)) => Some(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.agent.exitCode",
            code = code
        ))),
        _ => None,
    }
}

/// Why a child ended, once its exit is known: requests that find the process gone after it learns
/// this fail with the child's reason rather than only that the process is gone.
#[derive(Clone, Default)]
pub(crate) struct ExitReason(std::sync::Arc<std::sync::OnceLock<crate::error::Message>>);

impl ExitReason {
    /// Keeps the first reason; a process ends once.
    pub(crate) fn set(&self, reason: crate::error::Message) {
        let _ = self.0.set(reason);
    }

    /// The error a request gets when the process is gone: the child's reason, else `gone`.
    pub(crate) fn error(&self, gone: impl FnOnce() -> DaemonError) -> DaemonError {
        self.0
            .get()
            .map_or_else(gone, |reason| DaemonError::from_message(reason.clone()))
    }
}

fn response_error(response: Response) -> DaemonError {
    match response {
        Response::Error { message, code } => host_refusal(message, code),
        _ => DaemonError::configuration("unexpected Agent Host response"),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{path::PathBuf, sync::Arc};

    use serde_json::{Value, json};

    use super::{super::GENERATION, *};

    /// An exit says why in the most telling words it has: the Host's code, the Host's words, then
    /// for a failed agent its stderr or how its process ended. A clean exit says nothing, even
    /// with stderr, so the caller names it. A previous Host's exit, without stderr, reads as
    /// before.
    #[test]
    fn an_exit_reads_as_the_most_telling_reason_it_records() {
        let exit = |value: Value| exit_error(serde_json::from_value(value).unwrap());
        let message = |value: Value| exit(value).unwrap().user_message();
        let all = json!({"code":1,"signal":null,"error":"read failed","reason":"inputTaskEnded",
            "stderr":"Error: busy"});
        assert!(matches!(
            exit(all.clone()),
            Some(DaemonError::AgentHost(HostErrorCode::InputTaskEnded))
        ));
        let mut words = all.clone();
        words.as_object_mut().unwrap().remove("reason");
        assert_eq!(message(words.clone()), "read failed");
        words["error"] = Value::Null;
        assert_eq!(message(words), "Error: busy");
        let ended_by =
            |code: Value, signal: Value| exit(json!({"code":code,"signal":signal,"error":null}));
        assert_eq!(
            ended_by(json!(3), Value::Null)
                .unwrap()
                .text()
                .unwrap()
                .kind,
            "daemon.agent.exitCode"
        );
        assert_eq!(
            ended_by(Value::Null, json!(9))
                .unwrap()
                .text()
                .unwrap()
                .kind,
            "daemon.agent.endedBySignal"
        );
        assert!(ended_by(json!(0), Value::Null).is_none());
        assert!(
            exit(json!({"code":0,"signal":null,"error":null,"stderr":"WARN: noisy"})).is_none()
        );
    }

    /// A Host that answers every `Hello` with `welcome`, records requests, and answers `Close`
    /// with `Ok` and everything else with an empty list.
    fn scripted_host(
        root: &Path,
        welcome: Arc<std::sync::Mutex<Value>>,
        requests: Arc<std::sync::Mutex<Vec<Value>>>,
    ) -> tokio::task::JoinHandle<()> {
        let listener = tokio::net::UnixListener::bind(socket_path(root)).unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let welcome = welcome.lock().unwrap().clone();
                let requests = Arc::clone(&requests);
                tokio::spawn(async move {
                    let hello: Value = local_wire::read(&mut stream).await.unwrap();
                    assert_eq!(hello, json!({"type":"hello","protocol":PROTOCOL}));
                    local_wire::write(&mut stream, &welcome).await.unwrap();
                    if let Ok(req) = local_wire::read::<Value, _>(&mut stream).await {
                        let reply = if req["type"] == "close" {
                            json!({"type":"ok"})
                        } else {
                            json!({"type":"value","value":[]})
                        };
                        requests.lock().unwrap().push(req);
                        let _ = local_wire::write(&mut stream, &reply).await;
                    }
                });
            }
        })
    }

    /// Every Daemon request opens with the same handshake. Requests accept a Host this Daemon can
    /// work with, including an older one it has yet to replace, and refuse an older or foreign
    /// Host as one that needs an update; the status, inventory, activity and close lifecycle
    /// requests accept any welcome.
    #[tokio::test]
    async fn the_handshake_admits_a_host_by_its_welcome_and_the_request() {
        let root = PathBuf::from(format!(
            "/tmp/stoa-hs-{}",
            &uuid::Uuid::now_v7().simple().to_string()[20..]
        ));
        std::fs::create_dir_all(&root).unwrap();
        let daemon_id = DaemonId::new();
        let welcome = Arc::new(std::sync::Mutex::new(Value::Null));
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let host = scripted_host(&root, Arc::clone(&welcome), Arc::clone(&requests));
        let answer = |value: Value| *welcome.lock().unwrap() = value;

        let welcome_of = |protocol: u16, generation: u16| {
            json!({"type":"welcome","protocol":protocol,"version":"9.9.9",
                "generation":generation})
        };
        answer(welcome_of(PROTOCOL, GENERATION));
        assert!(list(&root, daemon_id).await.unwrap().is_empty());
        assert!(busy_panes(&root, daemon_id).await.unwrap().is_empty());
        assert_eq!(
            status(&root, daemon_id).await.unwrap(),
            HostStatus {
                version: "9.9.9".into(),
                generation: GENERATION,
            }
        );

        // An older Host this Daemon still works with serves its Panes until it is replaced.
        answer(welcome_of(PROTOCOL, COMPATIBLE_GENERATION));
        assert!(list(&root, daemon_id).await.unwrap().is_empty());
        // An even older generation, or a Host of another protocol, waits for its replacement.
        for welcome in [
            welcome_of(PROTOCOL, COMPATIBLE_GENERATION - 1),
            welcome_of(PROTOCOL + 1, GENERATION),
        ] {
            answer(welcome.clone());
            let error = list(&root, daemon_id).await.unwrap_err();
            assert!(update_required(&error), "{welcome}: {error}");
            assert!(inventory(&root, daemon_id).await.unwrap().is_empty());
            assert!(busy_panes(&root, daemon_id).await.unwrap().is_empty());
            let pane = PaneId::new();
            requests.lock().unwrap().clear();
            close(&root, daemon_id, pane).await;
            assert!(
                requests
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|req| req["type"] == "close" && req["paneId"] == json!(pane)),
                "close must reach an incompatible Agent Host"
            );
            assert_eq!(
                status(&root, daemon_id).await.unwrap().generation,
                welcome["generation"].as_u64().unwrap() as u16
            );
        }
        // A Host that refuses the connection says why.
        answer(json!({"type":"error","message":"Agent Host is closing"}));
        for error in [
            list(&root, daemon_id).await.unwrap_err(),
            busy_panes(&root, daemon_id).await.unwrap_err(),
            status(&root, daemon_id).await.unwrap_err(),
        ] {
            assert!(!update_required(&error));
            assert!(
                error.to_string().contains("Agent Host is closing"),
                "{error}"
            );
        }
        // A refusal's code decides; a code this Daemon does not know leaves the Host's own words.
        for (refusal, session_absent) in [
            (
                json!({"type":"error","message":"anything","code":"sessionNotRunning"}),
                true,
            ),
            (
                json!({"type":"error","message":"Agent Host is closing","code":"newerReason"}),
                false,
            ),
        ] {
            answer(refusal.clone());
            let error = status(&root, daemon_id).await.unwrap_err();
            assert_eq!(session_not_running(&error), session_absent, "{refusal}");
            if !session_absent {
                assert_eq!(error.to_string(), "Agent Host is closing");
            }
        }
        // Any other answer is no welcome.
        answer(json!({"type":"ok"}));
        for error in [
            list(&root, daemon_id).await.unwrap_err(),
            busy_panes(&root, daemon_id).await.unwrap_err(),
            status(&root, daemon_id).await.unwrap_err(),
        ] {
            assert!(
                error
                    .to_string()
                    .contains("Agent Host did not send welcome"),
                "{error}"
            );
        }
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A Host whose child's input is gone: every write fails, and the child's exit, saying why on
    /// stderr, is sent only when `exit` turns true.
    fn host_withholding_the_exit(
        root: &Path,
        exit: tokio::sync::watch::Receiver<bool>,
    ) -> tokio::task::JoinHandle<()> {
        let listener = tokio::net::UnixListener::bind(socket_path(root)).unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut exit = exit.clone();
                tokio::spawn(async move {
                    let _hello: Value = local_wire::read(&mut stream).await.unwrap();
                    let welcome = json!({"type":"welcome","protocol":PROTOCOL,"version":"test",
                        "generation":GENERATION});
                    local_wire::write(&mut stream, &welcome).await.unwrap();
                    let request: Value = local_wire::read(&mut stream).await.unwrap();
                    let reply = match request["type"].as_str().unwrap() {
                        "spawnChild" => {
                            json!({"type":"childSpawned","processId":uuid::Uuid::new_v4(),"pid":null})
                        }
                        "writeChild" => {
                            json!({"type":"error","message":"input closed","code":"inputClosed"})
                        }
                        "streamRaw" => {
                            let streaming = json!({"type":"rawStreaming","oldest":0,"current":0,"running":true});
                            local_wire::write(&mut stream, &streaming).await.unwrap();
                            exit.wait_for(|exit| *exit).await.unwrap();
                            json!({"type":"rawFrame","sequence":1,"timestamp":"2026-12-14T00:00:00Z",
                                "event":{"type":"exit","code":1,"signal":null,"error":null,
                                    "stderr":"Error: busy"}})
                        }
                        other => panic!("unexpected request {other}"),
                    };
                    let _ = local_wire::write(&mut stream, &reply).await;
                    // Keeps the raw stream open, as a running Host does.
                    let _ = local_wire::read::<Value, _>(&mut stream).await;
                });
            }
        })
    }

    /// A hosted Codex or ACP child whose input is gone fails its writes before its exit is read.
    /// Requests, stream requests and notifications made in between neither fail at once nor
    /// report success: each gets the child's own reason once its exit arrives.
    #[tokio::test]
    async fn commands_to_a_child_whose_input_is_gone_wait_for_its_exit_reason() {
        let root = PathBuf::from(format!(
            "/tmp/stoa-wexit-{}",
            &uuid::Uuid::now_v7().simple().to_string()[20..]
        ));
        std::fs::create_dir_all(&root).unwrap();
        let (exit, withheld) = tokio::sync::watch::channel(false);
        let host = host_withholding_the_exit(&root, withheld);
        let connection = crate::provider_rpc::Connection::launch_remote(
            crate::provider_rpc::RemoteLaunchSpec {
                host: super::super::process_client::ThinSessionClient::new(
                    root.clone(),
                    DaemonId::new(),
                    PaneId::new(),
                ),
                executable: "/bin/false".into(),
                args: Vec::new(),
                cwd: root.clone(),
                env: super::super::wire::SessionEnvironment::default(),
                frame_limit: 1024 * 1024,
            },
            true,
        )
        .await
        .unwrap();
        let caller = connection.caller.clone();
        // Queued for the child: its write then fails, and the writer ends.
        caller.send(json!({"method":"initialized"})).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let request = tokio::spawn({
            let caller = caller.clone();
            async move {
                caller
                    .request(
                        "thread/start",
                        json!({}),
                        std::time::Duration::from_secs(10),
                    )
                    .await
                    .map(|_| ())
            }
        });
        let stream = tokio::spawn({
            let caller = caller.clone();
            async move {
                caller
                    .request_on_stream("turn/start", json!({}))
                    .await
                    .map(|_| ())
            }
        });
        let notification = tokio::spawn({
            let caller = caller.clone();
            async move { caller.send(json!({"method":"cancel"})).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        for (name, task) in [
            ("request", &request),
            ("stream", &stream),
            ("send", &notification),
        ] {
            assert!(!task.is_finished(), "{name} finished before the exit");
        }
        exit.send(true).unwrap();
        for (name, task) in [
            ("request", request),
            ("stream", stream),
            ("send", notification),
        ] {
            let error = task.await.unwrap().unwrap_err();
            assert_eq!(error.user_message(), "Error: busy", "{name}");
        }
        host.abort();
        std::fs::remove_dir_all(root).unwrap();
    }
}
