use std::{
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use stoa_domain::DaemonId;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
};

use crate::{
    agent::{
        AgentManager, LocalAgentControlRequest, LocalAgentControlResponse, LocalPaneWaitRequest,
        LocalPaneWaitResponse,
    },
    error::{DaemonError, DaemonResult},
    jobs::JobService,
};

const MAX_CONTROL_MESSAGE: usize = 16 * 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_SECS: u64 = 300;
const PANE_SETTLE_GRACE: Duration = Duration::from_secs(10);
const DEFAULT_RECONNECT_WINDOW: Duration = Duration::from_secs(20);
const WAIT_RECONNECT_WINDOW: Duration = Duration::from_secs(30);
const INITIAL_RETRY_BACKOFF: Duration = Duration::from_millis(100);
const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(1);
const HEALTHY_CONNECTION_RESET: Duration = Duration::from_secs(1);
const DAEMON_RESTARTING_CODE: &str = "daemon_restarting";

pub struct ControlServer {
    task: tokio::task::JoinHandle<()>,
    active: watch::Receiver<usize>,
}

impl ControlServer {
    /// Stops accepting new local control connections (once the shared shutdown watch fires) and
    /// waits briefly for active handlers to finish flushing their responses.
    pub async fn drain(self, timeout: Duration) {
        let _ = tokio::time::timeout(Duration::from_millis(250), self.task).await;
        let mut active = self.active;
        let _ = tokio::time::timeout(timeout, active.wait_for(|count| *count == 0)).await;
    }
}

struct ActiveGuard {
    tx: watch::Sender<usize>,
}

impl ActiveGuard {
    fn enter(tx: &watch::Sender<usize>) -> Self {
        tx.send_modify(|count| *count += 1);
        Self { tx: tx.clone() }
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.tx
            .send_modify(|count| *count = count.saturating_sub(1));
    }
}

async fn wait_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow() {
        return;
    }
    let _ = shutdown.wait_for(|stopping| *stopping).await;
}

#[cfg(unix)]
pub async fn start(
    state_dir: &Path,
    _daemon_id: DaemonId,
    agents: Arc<AgentManager>,
    jobs: Arc<JobService>,
    mut shutdown: watch::Receiver<bool>,
) -> DaemonResult<ControlServer> {
    use std::os::unix::fs::PermissionsExt;
    let path = state_dir.join("control.sock");
    match tokio::fs::remove_file(&path).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = tokio::net::UnixListener::bind(&path)?;
    tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).await?;
    let (active_tx, active_rx) = watch::channel(0usize);
    let task = tokio::spawn(async move {
        loop {
            let accept = tokio::select! {
                accepted = listener.accept() => accepted,
                () = wait_shutdown(&mut shutdown) => break,
            };
            let Ok((stream, _)) = accept else {
                break;
            };
            let peer_pid = crate::caller_pid::unix_peer_pid(&stream);
            let agents = Arc::clone(&agents);
            let jobs = Arc::clone(&jobs);
            let conn_shutdown = shutdown.clone();
            let guard = ActiveGuard::enter(&active_tx);
            tokio::spawn(async move {
                let _guard = guard;
                let _ = serve(stream, peer_pid, agents, jobs, conn_shutdown).await;
            });
        }
    });
    Ok(ControlServer {
        task,
        active: active_rx,
    })
}

#[cfg(windows)]
pub async fn start(
    _state_dir: &Path,
    daemon_id: DaemonId,
    agents: Arc<AgentManager>,
    jobs: Arc<JobService>,
    mut shutdown: watch::Receiver<bool>,
) -> DaemonResult<ControlServer> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let pipe = format!(r"\\.\pipe\stoa-control-{daemon_id}");
    let (active_tx, active_rx) = watch::channel(0usize);
    let task = tokio::spawn(async move {
        loop {
            if *shutdown.borrow() {
                break;
            }
            let Ok(server) = ServerOptions::new()
                .first_pipe_instance(false)
                .reject_remote_clients(true)
                .create(&pipe)
            else {
                break;
            };
            let connected = tokio::select! {
                res = server.connect() => res,
                () = wait_shutdown(&mut shutdown) => break,
            };
            if connected.is_err() {
                break;
            }
            let peer_pid = crate::caller_pid::windows_pipe_peer_pid(&server);
            let agents = Arc::clone(&agents);
            let jobs = Arc::clone(&jobs);
            let conn_shutdown = shutdown.clone();
            let guard = ActiveGuard::enter(&active_tx);
            tokio::spawn(async move {
                let _guard = guard;
                let _ = serve(server, peer_pid, agents, jobs, conn_shutdown).await;
            });
        }
    });
    Ok(ControlServer {
        task,
        active: active_rx,
    })
}

async fn write_restarting<S>(stream: &mut S) -> DaemonResult<()>
where
    S: AsyncWrite + Unpin,
{
    write_json(
        stream,
        &serde_json::json!({
            "ok": false,
            "retryable": true,
            "code": DAEMON_RESTARTING_CODE,
            "error": "Daemon is restarting",
        }),
    )
    .await
}

fn needs_initial_reconcile(request: &LocalAgentControlRequest) -> Option<Option<Duration>> {
    match request {
        LocalAgentControlRequest::PaneWait(req) => {
            let cap = match req.timeout_secs {
                Some(0) | None => None,
                Some(secs) => Some(Duration::from_secs(secs)),
            };
            Some(cap)
        }
        LocalAgentControlRequest::Git(_)
        | LocalAgentControlRequest::Launch(_)
        | LocalAgentControlRequest::PaneList(_)
        | LocalAgentControlRequest::PaneOpen(_)
        | LocalAgentControlRequest::PaneSet(_)
        | LocalAgentControlRequest::PaneSend(_)
        | LocalAgentControlRequest::PaneRead(_)
        | LocalAgentControlRequest::PaneStop(_)
        | LocalAgentControlRequest::PaneMarkRead { .. }
        | LocalAgentControlRequest::PaneClose(_) => Some(None),
        LocalAgentControlRequest::AgentInfo(_)
        | LocalAgentControlRequest::JobList
        | LocalAgentControlRequest::JobShow(_)
        | LocalAgentControlRequest::JobCreate(_)
        | LocalAgentControlRequest::JobUpdate(_)
        | LocalAgentControlRequest::JobSetEnabled(_)
        | LocalAgentControlRequest::JobRun(_)
        | LocalAgentControlRequest::JobRuns(_)
        | LocalAgentControlRequest::JobHook(_)
        | LocalAgentControlRequest::JobDelete(_)
        | LocalAgentControlRequest::JobPath => None,
    }
}

fn targeted_pane_for_settle(request: &LocalAgentControlRequest) -> Option<stoa_domain::PaneId> {
    match request {
        LocalAgentControlRequest::PaneSet(req) => Some(req.pane_id),
        LocalAgentControlRequest::PaneSend(req) => Some(req.pane_id),
        LocalAgentControlRequest::PaneRead(req) => Some(req.pane_id),
        LocalAgentControlRequest::PaneStop(req) => Some(req.pane_id),
        _ => None,
    }
}

async fn serve<S>(
    mut stream: S,
    peer_pid: Option<u32>,
    agents: Arc<AgentManager>,
    jobs: Arc<JobService>,
    mut shutdown: watch::Receiver<bool>,
) -> DaemonResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let request: LocalAgentControlRequest = read_json(&mut stream).await?;
    if *shutdown.borrow() {
        return write_restarting(&mut stream).await;
    }
    if let Some(cap) = needs_initial_reconcile(&request) {
        agents
            .wait_for_initial_reconcile(cap, Some(&mut shutdown))
            .await;
        if *shutdown.borrow() {
            return write_restarting(&mut stream).await;
        }
    }
    if let Some(pane_id) = targeted_pane_for_settle(&request) {
        agents
            .wait_until_pane_settled(pane_id, PANE_SETTLE_GRACE, Some(&mut shutdown))
            .await;
        if *shutdown.borrow() {
            return write_restarting(&mut stream).await;
        }
    }

    let started = std::time::Instant::now();
    let (action, response) = match request {
        LocalAgentControlRequest::Git(request) => (
            "git",
            agents
                .open_git(request)
                .await
                .map(LocalAgentControlResponse::Agent),
        ),
        LocalAgentControlRequest::Launch(request) => (
            "launch",
            agents
                .launch_agent(*request)
                .await
                .map(LocalAgentControlResponse::Launch),
        ),
        LocalAgentControlRequest::AgentInfo(request) => (
            "agentInfo",
            agents
                .cli_agent_info(request)
                .await
                .map(LocalAgentControlResponse::AgentInfo),
        ),
        LocalAgentControlRequest::PaneList(request) => (
            "paneList",
            agents
                .cli_pane_list(peer_pid, request)
                .await
                .map(LocalAgentControlResponse::PaneList),
        ),
        LocalAgentControlRequest::PaneOpen(request) => (
            "paneOpen",
            agents
                .cli_pane_open(peer_pid, *request)
                .await
                .map(LocalAgentControlResponse::PaneOpen),
        ),
        LocalAgentControlRequest::PaneSet(request) => (
            "paneSet",
            agents
                .cli_pane_set(request)
                .await
                .map(LocalAgentControlResponse::PaneSet),
        ),
        LocalAgentControlRequest::PaneSend(request) => (
            "paneSend",
            agents
                .cli_pane_send(request)
                .await
                .map(LocalAgentControlResponse::PaneSend),
        ),
        LocalAgentControlRequest::PaneWait(request) => {
            let outcome = tokio::select! {
                result = agents.cli_pane_wait(request) => Some(result),
                () = wait_shutdown(&mut shutdown) => None,
            };
            let Some(result) = outcome else {
                return write_restarting(&mut stream).await;
            };
            ("paneWait", result.map(LocalAgentControlResponse::PaneWait))
        }
        LocalAgentControlRequest::PaneMarkRead {
            terminal_pane_id,
            pane_id,
            turn_id,
        } => (
            "paneMarkRead",
            agents
                .cli_pane_mark_read(peer_pid, terminal_pane_id, pane_id, &turn_id)
                .await
                .map(|()| LocalAgentControlResponse::PaneMarkedRead),
        ),
        LocalAgentControlRequest::PaneRead(request) => (
            "paneRead",
            agents
                .cli_pane_read(request)
                .await
                .map(LocalAgentControlResponse::PaneRead),
        ),
        LocalAgentControlRequest::PaneStop(request) => (
            "paneStop",
            agents
                .cli_pane_stop(request)
                .await
                .map(LocalAgentControlResponse::PaneStop),
        ),
        LocalAgentControlRequest::PaneClose(request) => (
            "paneClose",
            agents
                .cli_pane_close(peer_pid, request)
                .await
                .map(LocalAgentControlResponse::PaneClose),
        ),
        LocalAgentControlRequest::JobList => (
            "jobList",
            jobs.cli_list()
                .await
                .map(LocalAgentControlResponse::JobList),
        ),
        LocalAgentControlRequest::JobShow(request) => (
            "jobShow",
            jobs.cli_show(request)
                .await
                .map(|resp| LocalAgentControlResponse::JobShow(Box::new(resp))),
        ),
        LocalAgentControlRequest::JobCreate(request) => (
            "jobCreate",
            jobs.cli_create(peer_pid, *request)
                .await
                .map(LocalAgentControlResponse::JobCreate),
        ),
        LocalAgentControlRequest::JobUpdate(request) => (
            "jobUpdate",
            jobs.cli_update(peer_pid, *request)
                .await
                .map(LocalAgentControlResponse::JobUpdate),
        ),
        LocalAgentControlRequest::JobSetEnabled(request) => (
            "jobSetEnabled",
            jobs.cli_set_enabled(request)
                .await
                .map(LocalAgentControlResponse::JobSetEnabled),
        ),
        LocalAgentControlRequest::JobRun(request) => (
            "jobRun",
            jobs.cli_run(request)
                .await
                .map(LocalAgentControlResponse::JobRun),
        ),
        LocalAgentControlRequest::JobRuns(request) => (
            "jobRuns",
            jobs.cli_runs(request)
                .await
                .map(LocalAgentControlResponse::JobRuns),
        ),
        LocalAgentControlRequest::JobHook(request) => (
            "jobHook",
            jobs.cli_hook(request)
                .await
                .map(LocalAgentControlResponse::JobHook),
        ),
        LocalAgentControlRequest::JobDelete(request) => (
            "jobDelete",
            jobs.cli_delete(request)
                .await
                .map(LocalAgentControlResponse::JobDelete),
        ),
        LocalAgentControlRequest::JobPath => (
            "jobPath",
            Ok(LocalAgentControlResponse::JobPath(jobs.cli_path().await)),
        ),
    };
    tracing::info!(
        target: "stoa_daemon::timing",
        component = "daemon",
        action,
        elapsed_ms = started.elapsed().as_millis(),
        success = response.is_ok(),
        "Agent local control timing"
    );
    crate::telemetry::timing("daemon.agent_control", started.elapsed(), response.is_ok())
        .attr("action", action)
        .emit();
    match response {
        Ok(response) => {
            write_json(
                &mut stream,
                &serde_json::json!({"ok":true,"value":response}),
            )
            .await
        }
        Err(error) => {
            write_json(
                &mut stream,
                &serde_json::json!({"ok":false,"error":error.user_message()}),
            )
            .await
        }
    }
}

pub async fn request_launch(
    state_dir: &Path,
    daemon_id: DaemonId,
    request: crate::agent::LocalAgentLaunchRequest,
) -> DaemonResult<crate::agent::LocalAgentLaunchResponse> {
    match request_control(
        state_dir,
        daemon_id,
        &LocalAgentControlRequest::Launch(Box::new(request)),
    )
    .await?
    {
        LocalAgentControlResponse::Launch(response) => Ok(response),
        _ => Err(DaemonError::configuration(
            "invalid local control response for an agent command",
        )),
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RetryPolicy {
    /// Safe to retry on both connect failures and post-write disconnects (read-only or durably
    /// deduplicated by `operation_id`).
    Idempotent,
    /// Safe to retry only before the request was delivered or when the Daemon explicitly declined
    /// the request before executing (`daemon_restarting`).
    ConnectOrRestartingOnly,
}

fn retry_policy(request: &LocalAgentControlRequest) -> RetryPolicy {
    match request {
        LocalAgentControlRequest::AgentInfo(_)
        | LocalAgentControlRequest::PaneList(_)
        | LocalAgentControlRequest::PaneRead(_)
        | LocalAgentControlRequest::PaneSet(_)
        | LocalAgentControlRequest::PaneStop(_)
        | LocalAgentControlRequest::JobList
        | LocalAgentControlRequest::JobShow(_)
        | LocalAgentControlRequest::JobRuns(_)
        | LocalAgentControlRequest::JobPath
        | LocalAgentControlRequest::JobSetEnabled(_)
        | LocalAgentControlRequest::JobDelete(_) => RetryPolicy::Idempotent,
        LocalAgentControlRequest::PaneSend(req) if !req.wait => RetryPolicy::Idempotent,
        LocalAgentControlRequest::Git(_)
        | LocalAgentControlRequest::Launch(_)
        | LocalAgentControlRequest::PaneOpen(_)
        | LocalAgentControlRequest::PaneSend(_)
        | LocalAgentControlRequest::PaneWait(_)
        | LocalAgentControlRequest::PaneMarkRead { .. }
        | LocalAgentControlRequest::PaneClose(_)
        | LocalAgentControlRequest::JobCreate(_)
        | LocalAgentControlRequest::JobUpdate(_)
        | LocalAgentControlRequest::JobRun(_)
        | LocalAgentControlRequest::JobHook(_) => RetryPolicy::ConnectOrRestartingOnly,
    }
}

enum ControlCallError {
    /// Failed before the request was written to the Daemon socket/pipe.
    ConnectTransient(DaemonError),
    /// The Daemon explicitly signaled that it is restarting before executing the request.
    Restarting(DaemonError),
    /// Transport dropped after the request was written (e.g. unexpected EOF on Daemon exit).
    AfterWriteTransient(DaemonError),
    /// Permanent or application-level error.
    Permanent(DaemonError),
}

impl ControlCallError {
    fn into_error(self) -> DaemonError {
        match self {
            Self::ConnectTransient(error)
            | Self::Restarting(error)
            | Self::AfterWriteTransient(error)
            | Self::Permanent(error) => error,
        }
    }
}

fn is_transient_io(error: &std::io::Error) -> bool {
    if matches!(
        error.kind(),
        std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::NotFound
            | std::io::ErrorKind::UnexpectedEof
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::Interrupted
            | std::io::ErrorKind::WouldBlock
            | std::io::ErrorKind::TimedOut
    ) {
        return true;
    }
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(2 | 109 | 231 | 232 | 233)) {
        return true;
    }
    false
}

async fn request_once(
    state_dir: &Path,
    daemon_id: DaemonId,
    request: &LocalAgentControlRequest,
) -> Result<LocalAgentControlResponse, ControlCallError> {
    #[cfg(unix)]
    let mut stream = tokio::net::UnixStream::connect(state_dir.join("control.sock"))
        .await
        .map_err(|error| {
            if is_transient_io(&error) {
                ControlCallError::ConnectTransient(error.into())
            } else {
                ControlCallError::Permanent(error.into())
            }
        })?;
    #[cfg(windows)]
    let mut stream = {
        use tokio::net::windows::named_pipe::ClientOptions;
        let _ = state_dir;
        ClientOptions::new()
            .open(format!(r"\\.\pipe\stoa-control-{daemon_id}"))
            .map_err(|error| {
                if is_transient_io(&error) {
                    ControlCallError::ConnectTransient(error.into())
                } else {
                    ControlCallError::Permanent(error.into())
                }
            })?
    };
    #[cfg(unix)]
    let _ = daemon_id;

    write_json(&mut stream, request).await.map_err(|error| {
        if error.io().is_some_and(is_transient_io) {
            ControlCallError::AfterWriteTransient(error)
        } else {
            ControlCallError::Permanent(error)
        }
    })?;
    let response: serde_json::Value = read_json(&mut stream).await.map_err(|error| {
        if error.io().is_some_and(is_transient_io) {
            ControlCallError::AfterWriteTransient(error)
        } else {
            ControlCallError::Permanent(error)
        }
    })?;
    if response.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        let message = response
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Agent start failed");
        let retryable = response
            .get("retryable")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
            || response.get("code").and_then(serde_json::Value::as_str)
                == Some(DAEMON_RESTARTING_CODE);
        let error = DaemonError::remote(message);
        return Err(if retryable {
            ControlCallError::Restarting(error)
        } else {
            ControlCallError::Permanent(error)
        });
    }
    serde_json::from_value(response.get("value").cloned().unwrap_or_default())
        .map_err(|error| ControlCallError::Permanent(error.into()))
}

pub async fn request_control(
    state_dir: &Path,
    daemon_id: DaemonId,
    request: &LocalAgentControlRequest,
) -> DaemonResult<LocalAgentControlResponse> {
    if let LocalAgentControlRequest::PaneWait(wait_request) = request {
        let waited = request_pane_wait(state_dir, daemon_id, wait_request.clone()).await?;
        return Ok(LocalAgentControlResponse::PaneWait(waited));
    }
    request_control_with_window(state_dir, daemon_id, request, DEFAULT_RECONNECT_WINDOW).await
}

async fn request_control_with_window(
    state_dir: &Path,
    daemon_id: DaemonId,
    request: &LocalAgentControlRequest,
    reconnect_window: Duration,
) -> DaemonResult<LocalAgentControlResponse> {
    let policy = retry_policy(request);
    let started = Instant::now();
    let mut backoff = INITIAL_RETRY_BACKOFF;
    loop {
        match request_once(state_dir, daemon_id, request).await {
            Ok(response) => return Ok(response),
            Err(error) => {
                let can_retry = match &error {
                    ControlCallError::ConnectTransient(_) | ControlCallError::Restarting(_) => true,
                    ControlCallError::AfterWriteTransient(_) => policy == RetryPolicy::Idempotent,
                    ControlCallError::Permanent(_) => false,
                };
                if !can_retry {
                    return Err(error.into_error());
                }
                let remaining = reconnect_window.saturating_sub(started.elapsed());
                if remaining.is_zero() {
                    return Err(error.into_error());
                }
                tokio::time::sleep(backoff.min(remaining)).await;
                backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
            }
        }
    }
}

/// Waits on one or more Agent Panes, transparently reconnecting with the remaining wall-clock
/// deadline if the local Daemon restarts or upgrades mid-wait.
pub async fn request_pane_wait(
    state_dir: &Path,
    daemon_id: DaemonId,
    request: LocalPaneWaitRequest,
) -> DaemonResult<LocalPaneWaitResponse> {
    request_pane_wait_with_window(state_dir, daemon_id, request, WAIT_RECONNECT_WINDOW).await
}

async fn request_pane_wait_with_window(
    state_dir: &Path,
    daemon_id: DaemonId,
    request: LocalPaneWaitRequest,
    reconnect_window: Duration,
) -> DaemonResult<LocalPaneWaitResponse> {
    let overall_deadline = match request.timeout_secs {
        Some(0) => None,
        Some(secs) => Some(Instant::now() + Duration::from_secs(secs)),
        None => Some(Instant::now() + Duration::from_secs(DEFAULT_WAIT_TIMEOUT_SECS)),
    };
    let mut disconnected_since: Option<Instant> = None;
    let mut backoff = INITIAL_RETRY_BACKOFF;
    loop {
        let mut attempt = request.clone();
        if let Some(deadline) = overall_deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let rem_secs = remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0);
            attempt.timeout_secs = Some(rem_secs.max(1));
        }
        let attempt_started = Instant::now();
        match request_once(
            state_dir,
            daemon_id,
            &LocalAgentControlRequest::PaneWait(attempt),
        )
        .await
        {
            Ok(LocalAgentControlResponse::PaneWait(waited)) => return Ok(waited),
            Ok(_) => {
                return Err(DaemonError::configuration(
                    "invalid local control response for pane wait",
                ));
            }
            Err(ControlCallError::Permanent(error)) => return Err(error),
            Err(error) => {
                // If we held a live wait connection on the Daemon before it restarted again,
                // start a fresh reconnect budget for this restart.
                if matches!(
                    error,
                    ControlCallError::Restarting(_) | ControlCallError::AfterWriteTransient(_)
                ) && attempt_started.elapsed() >= HEALTHY_CONNECTION_RESET
                {
                    disconnected_since = None;
                    backoff = INITIAL_RETRY_BACKOFF;
                }
                let now = Instant::now();
                if let Some(deadline) = overall_deadline
                    && now >= deadline
                {
                    return Err(error.into_error());
                }
                let since = *disconnected_since.get_or_insert(now);
                let mut budget = reconnect_window.saturating_sub(since.elapsed());
                if let Some(deadline) = overall_deadline {
                    budget = budget.min(deadline.saturating_duration_since(now));
                }
                if budget.is_zero() {
                    return Err(error.into_error());
                }
                tokio::time::sleep(backoff.min(budget)).await;
                backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
            }
        }
    }
}

async fn read_json<T: serde::de::DeserializeOwned, S: AsyncRead + Unpin>(
    stream: &mut S,
) -> DaemonResult<T> {
    let length = stream.read_u32().await? as usize;
    if length == 0 || length > MAX_CONTROL_MESSAGE {
        return Err(DaemonError::configuration(
            "invalid local control message length",
        ));
    }
    let mut bytes = vec![0; length];
    stream.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn write_json<T: serde::Serialize, S: AsyncWrite + Unpin>(
    stream: &mut S,
    value: &T,
) -> DaemonResult<()> {
    let bytes = serde_json::to_vec(value)?;
    if bytes.len() > MAX_CONTROL_MESSAGE {
        return Err(DaemonError::configuration(
            "local control response is too large",
        ));
    }
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await?;
    stream.flush().await?;
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serde_json::json;
    use stoa_domain::PaneId;
    use url::Url;

    fn short_test_root(prefix: &str) -> std::path::PathBuf {
        let id = uuid::Uuid::now_v7().simple().to_string();
        std::path::PathBuf::from("/tmp").join(format!("{prefix}-{}", &id[..12]))
    }

    #[tokio::test]
    async fn pane_wait_transparently_reconnects_across_daemon_restart_and_startup_reconcile() {
        let root = short_test_root("scw");
        let config_dir = root.join("c");
        let state_dir = root.join("s");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let daemon_id = DaemonId::new();
        let pane = PaneId::new();
        let pool = crate::db::test_pool().await;

        let make_stack = |pool: sqlx::SqlitePool| {
            let agents = AgentManager::new(
                crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
                daemon_id,
                String::new(),
                pool.clone(),
                root.join("uploads"),
                state_dir.clone(),
            );
            let jobs = JobService::new_for_test(
                config_dir.clone(),
                state_dir.clone(),
                Url::parse("https://stoa.example").unwrap(),
                daemon_id,
                pool,
                Arc::clone(&agents),
            );
            (agents, jobs)
        };

        // Daemon #1: Pane completed turn 1 and is now running turn 2.
        let (agents1, jobs1) = make_stack(pool.clone());
        agents1.test_mark_reconciled();
        agents1
            .test_insert_runtime(pane, "codex", "thread-restart", false)
            .await;
        agents1
            .test_consume_event(
                pane,
                json!({
                    "sessionId": "thread-restart",
                    "epoch": "e1",
                    "sequence": 1,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "completionText": "First done",
                    "completedTurns": 1,
                    "event": {"type": "turn_completed", "turnId": "turn-1"}
                }),
            )
            .await;
        let first_wait = agents1
            .cli_pane_wait(LocalPaneWaitRequest {
                pane_id: pane,
                pane_ids: Vec::new(),
                since: None,
                since_by_pane: std::collections::BTreeMap::new(),
                timeout_secs: Some(1),
            })
            .await
            .unwrap();
        assert_eq!(first_wait.turn_id.as_deref(), Some("turn-1"));

        agents1
            .test_consume_event(
                pane,
                json!({
                    "sessionId": "thread-restart",
                    "epoch": "e1",
                    "sequence": 2,
                    "lifecycle": "running",
                    "activeTurns": ["turn-2"],
                    "completedTurns": 1,
                    "event": {"type": "turn_started", "turnId": "turn-2"}
                }),
            )
            .await;

        let (shutdown_tx1, shutdown_rx1) = watch::channel(false);
        let server1 = start(
            &state_dir,
            daemon_id,
            Arc::clone(&agents1),
            Arc::clone(&jobs1),
            shutdown_rx1,
        )
        .await
        .unwrap();

        // Start a blocking CLI pane wait against Daemon #1.
        let wait_state_dir = state_dir.clone();
        let wait_cursor = first_wait.cursor.clone();
        let wait_task = tokio::spawn(async move {
            request_pane_wait_with_window(
                &wait_state_dir,
                daemon_id,
                LocalPaneWaitRequest {
                    pane_id: pane,
                    pane_ids: Vec::new(),
                    since: Some(wait_cursor),
                    since_by_pane: std::collections::BTreeMap::new(),
                    timeout_secs: Some(10),
                },
                Duration::from_secs(5),
            )
            .await
        });

        tokio::time::sleep(Duration::from_millis(60)).await;

        // Daemon #1 receives SIGTERM/shutdown and drains (leaving a real gap with no listener).
        let _ = shutdown_tx1.send(true);
        server1.drain(Duration::from_secs(1)).await;
        tokio::time::sleep(Duration::from_millis(160)).await;

        // Daemon #2 starts up with startup reconcile wait enabled (inventory not yet reconciled).
        let (agents2, jobs2) = make_stack(pool.clone());
        agents2.enable_startup_reconcile_wait(Duration::from_secs(5));
        let (shutdown_tx2, shutdown_rx2) = watch::channel(false);
        let server2 = start(
            &state_dir,
            daemon_id,
            Arc::clone(&agents2),
            Arc::clone(&jobs2),
            shutdown_rx2,
        )
        .await
        .unwrap();

        // Simulate the Agent inventory arriving 120ms after socket bind, followed by Host snapshot
        // showing turn-2 finished during the Daemon restart window.
        tokio::time::sleep(Duration::from_millis(120)).await;
        agents2
            .test_insert_runtime(pane, "codex", "thread-restart", true)
            .await;
        agents2.test_mark_reconciled();
        tokio::time::sleep(Duration::from_millis(50)).await;
        agents2
            .test_install_snapshot(
                pane,
                json!({
                    "sessionId": "thread-restart",
                    "sequence": 3,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e2", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                    "turnId": "turn-2",
                    "lastOutcome": {"type": "turn_completed", "turnId": "turn-2"},
                    "completionText": "Finished during restart!",
                    "completedTurns": 2,
                    "replayedCompletedTurns": 1
                }),
            )
            .await;

        let waited = tokio::time::timeout(Duration::from_secs(5), wait_task)
            .await
            .expect("pane wait should complete after reconnect")
            .unwrap()
            .expect("pane wait must succeed transparently across Daemon restart");
        assert_eq!(waited.status, crate::agent::LocalPaneWaitStatus::Completed);
        assert_eq!(waited.turn_id.as_deref(), Some("turn-2"));
        assert_eq!(
            waited.last_message.as_deref(),
            Some("Finished during restart!")
        );

        let _ = shutdown_tx2.send(true);
        server2.drain(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn control_retries_read_only_requests_across_daemon_restart() {
        let root = short_test_root("scr");
        let config_dir = root.join("c");
        let state_dir = root.join("s");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let daemon_id = DaemonId::new();
        let pool = crate::db::test_pool().await;
        let agents = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        let jobs = JobService::new_for_test(
            config_dir.clone(),
            state_dir.clone(),
            Url::parse("https://stoa.example").unwrap(),
            daemon_id,
            pool,
            Arc::clone(&agents),
        );

        // Start a CLI request while no Daemon is listening yet; start Daemon 150ms later.
        let req_state = state_dir.clone();
        let call = tokio::spawn(async move {
            request_control_with_window(
                &req_state,
                daemon_id,
                &LocalAgentControlRequest::JobList,
                Duration::from_secs(3),
            )
            .await
        });

        tokio::time::sleep(Duration::from_millis(150)).await;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let server = start(&state_dir, daemon_id, agents, jobs, shutdown_rx)
            .await
            .unwrap();

        let response = tokio::time::timeout(Duration::from_secs(3), call)
            .await
            .expect("request should finish")
            .unwrap()
            .expect("request should succeed once Daemon binds socket");
        assert!(matches!(response, LocalAgentControlResponse::JobList(_)));

        let invalid_open = serde_json::from_value(json!({
            "type": "paneOpen",
            "operationId": uuid::Uuid::now_v7(),
            "provider": "",
            "cwd": root,
        }))
        .unwrap();
        let Err(ControlCallError::Permanent(error)) =
            request_once(&state_dir, daemon_id, &invalid_open).await
        else {
            panic!("an invalid Pane open should fail without retrying");
        };
        assert_eq!(error.to_string(), "provider id is required");

        let _ = shutdown_tx.send(true);
        server.drain(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(root);
    }
}
