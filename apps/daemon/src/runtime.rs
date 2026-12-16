use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use stoa_domain::PaneId;
use stoa_protocol::{
    ByteRange, DaemonMaintenanceAction, DaemonMessage, DaemonServerMessage, GitQuery,
    HostAgentsAction, HostJobsAction, PROTOCOL_MAJOR, TerminalCommand, TerminalDirectory,
    VersionRange,
};
use tokio_tungstenite::tungstenite::{
    Message, Utf8Bytes,
    client::IntoClientRequest,
    http::header,
    protocol::{CloseFrame, frame::coding::CloseCode},
};

use crate::{
    agent::AgentManager,
    agent_host,
    api::ServerApi,
    config::{DaemonConfig, Paths, read_credential},
    control,
    direct::{self, TicketStore},
    e2e::keys::{DeliveryOutcome, HostKeys, KeyHost, PairOutcome},
    error::{DaemonError, DaemonResult},
    files::atomic_write,
    ipc, service,
    terminal::TerminalManager,
    terminal_host,
    webrtc::WebRtcManager,
};

pub(crate) mod maintenance;

use maintenance::{Maintenance, MaintenanceAnswer};

const INITIAL_RECONNECT_DELAY: Duration = Duration::from_secs(1);
const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(30);
const STABLE_CONNECTION_WINDOW: Duration = Duration::from_secs(30);
/// How long after a connection drops the retries keep their first interval. A Server being
/// replaced is back within seconds, and doubling from the first failure made a 3-second outage
/// last 7.
const QUICK_RECONNECT_WINDOW: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub daemon_id: stoa_domain::DaemonId,
    pub pid: u32,
    pub connected: bool,
    pub local_ready: bool,
    pub recovery_pending: usize,
    pub updated_at: u64,
    pub detail: Option<String>,
    pub version: Option<String>,
    pub build_commit: Option<String>,
}

pub async fn run(config_path: &Path) -> DaemonResult<()> {
    let paths = Paths::from_config_file(config_path.to_path_buf())?;
    // It listens once the Daemon serves; a signal while it starts still ends the process at once.
    run_with_paths(paths, false, async { shutdown_signal().await }).await
}

/// Runs a development Daemon until `stop`, which is the only thing that stops it: a caller that
/// should stop on a signal passes `shutdown_signal()`. When it returns, its Hosts have exited and
/// its database is closed, so nothing it started still holds files under its root.
pub async fn run_development(
    paths: Paths,
    stop: impl Future<Output = ()> + Send + 'static,
) -> DaemonResult<()> {
    run_with_paths(paths, true, stop).await
}

async fn run_with_paths(
    paths: Paths,
    development: bool,
    stop: impl Future<Output = ()> + Send + 'static,
) -> DaemonResult<()> {
    let config_path = paths.config_file.clone();
    let config = DaemonConfig::load(&config_path)?;
    let credential = read_credential(&paths.credential_file)?;
    write_status(&paths, &config, false, Some("starting".into()))?;
    #[cfg(target_os = "macos")]
    if !development
        && let Err(error) =
            service::refresh_macos_registration(&paths, &config.daemon_id.to_string())
    {
        tracing::warn!(target: "stoa_local::process", %error, "Could not refresh the Stoa Daemon background registrations");
    }
    let database = crate::db::connect(&paths.state_dir.join("stoa.db")).await?;
    let development_hosts = match development
        .then(|| DevelopmentHosts::start(&paths, config.daemon_id))
        .transpose()
    {
        Ok(hosts) => hosts.map(|hosts| Arc::new(std::sync::Mutex::new(hosts))),
        Err(error) => {
            database.close().await;
            return Err(error);
        }
    };
    let result = serve(
        paths,
        config,
        credential,
        database.clone(),
        development_hosts.clone(),
        development,
        stop,
    )
    .await;
    if let Some(hosts) = development_hosts {
        DevelopmentHosts::stop(&hosts).await;
    }
    // Tasks the run spawned may still hold the database; closing it releases its files for them.
    database.close().await;
    result
}

async fn serve(
    paths: Paths,
    config: DaemonConfig,
    credential: String,
    database: sqlx::SqlitePool,
    development_hosts: Option<Arc<std::sync::Mutex<DevelopmentHosts>>>,
    development: bool,
    stop: impl Future<Output = ()> + Send + 'static,
) -> DaemonResult<()> {
    let registered_hosts = if development_hosts.is_some() {
        service::RegisteredHostServices {
            agent: true,
            terminal: true,
        }
    } else {
        service::start_registered_hosts()?
    };
    agent_host::ensure_running(
        &paths.state_dir,
        config.daemon_id,
        Some(&paths.agent_binary),
        !registered_hosts.agent,
    )
    .await?;
    terminal_host::ensure_running(
        &paths.state_dir,
        config.daemon_id,
        Some(&paths.terminal_binary),
        !registered_hosts.terminal,
    )
    .await?;
    let terminals = Arc::new(TerminalManager::hosted(
        paths.state_dir.clone(),
        config.daemon_id,
        database.clone(),
    ));
    let reconcile_guard = Arc::new(crate::reconcile_guard::ReconcileGuard::new(
        database.clone(),
    ));
    let tickets = TicketStore::new();
    let web_rtc = WebRtcManager::new(Arc::clone(&terminals))?;
    let agents = AgentManager::new(
        ServerApi::new(config.server_url.clone())?,
        config.daemon_id,
        credential.clone(),
        database.clone(),
        paths.uploads_dir.clone(),
        paths.state_dir.clone(),
    );
    let relay_key = HostKeys::cached_relay_key(&paths, config.daemon_id)?;
    terminals.set_relay_key(relay_key);
    agents.set_relay_key(relay_key);
    agents.enable_startup_reconcile_wait(Duration::from_secs(12));
    // Requests and final answers are kept by session so that closed sessions stay searchable.
    tokio::spawn(Arc::clone(&agents).keep_conversation_texts());
    // New sessions start in the Agent Host of this Daemon's generation when one runs.
    crate::host_upgrade::choose_current_agent_host(&agents, config.daemon_id).await;
    let automatic_agent_host =
        crate::host_upgrade::automatic_agent_host_upgrade(development, registered_hosts.agent);
    // A development Daemon hands over between the Agent Hosts it runs itself, so the handover can
    // be tried out against an older Host binary (`STOA_DEV_AGENT_HOST_BINARY`).
    let slot_refresh = if automatic_agent_host {
        Some(crate::host_upgrade::service_slots(
            paths.clone(),
            config.daemon_id,
        ))
    } else {
        development_hosts.as_ref().map(|hosts| {
            DevelopmentHosts::slots(Arc::clone(hosts), paths.clone(), config.daemon_id)
        })
    };
    // A development Daemon can wait before its first handover, so Panes start in the older Host.
    let handover_delay = if development {
        crate::env::dev_agent_host_handover_delay()
    } else {
        Duration::ZERO
    };
    let _agent_host_handover = slot_refresh.map(|control| {
        AbortTask(crate::host_upgrade::spawn_agent_host_handover(
            config.daemon_id,
            Arc::clone(&agents),
            control,
            handover_delay,
        ))
    });
    let direct_tickets = crate::agent_direct::Tickets::default();
    let agent_direct = crate::agent_direct::start(
        direct_tickets.clone(),
        Arc::clone(&agents),
        if development {
            0
        } else {
            crate::agent_direct::PORT
        },
    )
    .await
    .map_err(|error| {
        tracing::warn!(%error,"Agent direct endpoint unavailable; using relay");
        error
    })
    .ok();
    let direct_port = agent_direct.as_ref().map(|(port, _)| *port);
    let jobs = crate::jobs::JobService::start(
        paths.config_dir.clone(),
        paths.state_dir.clone(),
        config.server_url.clone(),
        config.daemon_id,
        database.clone(),
        Arc::clone(&agents),
    );
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
    let _shutdown_watcher = AbortTask(tokio::spawn({
        let shutdown_tx = shutdown_tx.clone();
        async move {
            stop.await;
            let _ = shutdown_tx.send(true);
        }
    }));
    let control_server = control::start(
        &paths.state_dir,
        config.daemon_id,
        Arc::clone(&agents),
        Arc::clone(&jobs),
        shutdown_rx.clone(),
    )
    .await?;
    let metadata_worker = crate::metadata::spawn_worker(
        ServerApi::new(config.server_url.clone())?,
        config.daemon_id,
        credential.clone(),
        paths.state_dir.clone(),
        Arc::clone(&agents),
    );
    let _ipc = ipc::start(&paths.state_dir, config.daemon_id, Arc::clone(&terminals)).await?;
    let loopback = if development {
        None
    } else {
        match direct::start(
            config.server_url.origin().ascii_serialization(),
            tickets.clone(),
            Arc::clone(&terminals),
        )
        .await
        {
            Ok(handle) => Some(handle),
            Err(error) => {
                tracing::warn!(%error, "loopback terminal endpoint unavailable; continuing without it");
                None
            }
        }
    };
    let loopback_available = loopback.is_some();
    let power = crate::power::Monitor::new();
    let mut power_state = power.receiver.clone();
    let runtime_id = uuid::Uuid::now_v7();
    let relays = crate::relay::Relays::new(
        &config,
        &credential,
        runtime_id,
        terminals.clone(),
        agents.clone(),
    );
    let control = ControlContext {
        config: &config,
        credential: &credential,
        paths: &paths,
        database: &database,
        runtime_id,
        terminals: &terminals,
        agents: &agents,
        jobs: &jobs,
        tickets: &tickets,
        direct_tickets: &direct_tickets,
        web_rtc: &web_rtc,
        relays: &relays,
        direct_port,
        loopback_available,
        automatic_agent_host,
        reconcile_guard: &reconcile_guard,
    };
    let mut reconnect = Reconnect::default();
    write_status(
        &paths,
        &config,
        false,
        Some("waiting for server reconciliation".into()),
    )?;
    'running: loop {
        if *shutdown_rx.borrow() {
            break 'running;
        }
        let was_sleeping = power_state.borrow().sleeping;
        while power_state.borrow_and_update().sleeping {
            power_state.borrow().acknowledge();
            relays.enable(false);
            tokio::select! {
                _=power_state.changed()=>{},
                _=wait_for_shutdown(&mut shutdown_rx)=>break 'running,
            }
            reconnect = Reconnect::default();
        }
        if was_sleeping {
            crate::telemetry::event("daemon.power")
                .attr("state", "awake")
                .emit();
        }
        let connection_started = tokio::time::Instant::now();
        let result = tokio::select! {
            result = connect_once(&control, power_state.clone()) => result,
            _ = wait_for_shutdown(&mut shutdown_rx) => break 'running,
        };
        direct_tickets.online(false);
        if let Err(error) = result {
            if control_authorization_rejected(&error) {
                direct_tickets.revoke();
                relays.enable(false);
            }
            crate::telemetry::event("daemon.connection_closed")
                .duration(connection_started.elapsed())
                .attr("route", "control")
                .attr("reason", crate::relay::classify(&error))
                .emit();
            let network = connection_diagnostics(&config).await;
            tracing::warn!(
                %error,
                daemon_id = %config.daemon_id,
                %runtime_id,
                server_origin = %config.server_url.origin().ascii_serialization(),
                connection_ms = connection_started.elapsed().as_millis(),
                resolved = %network.resolved,
                selected_local_address = %network.local_address,
                "control connection lost"
            );
            write_status(&paths, &config, false, Some(error.to_string()))?;
        }
        let wait = reconnect.next(connection_started.elapsed(), tokio::time::Instant::now());
        tokio::select! {
            _=tokio::time::sleep(wait)=>{},
            _=power_state.changed()=>{reconnect = Reconnect::default();},
            _=wait_for_shutdown(&mut shutdown_rx)=>break 'running,
        }
    }
    let _ = shutdown_tx.send(true);
    control_server.drain(Duration::from_secs(2)).await;
    direct_tickets.revoke();
    relays.enable(false);
    if let Some((_, task)) = &agent_direct {
        task.abort();
    }
    metadata_worker.abort();
    if development {
        agents
            .apply_inventory(Vec::new(), &std::collections::HashSet::new())
            .await;
        if let Err(error) = terminals.reconcile(&[]).await {
            tracing::warn!(%error,"development terminal cleanup failed");
        }
    }
    write_status(&paths, &config, false, Some("stopped".into()))?;
    Ok(())
}

async fn wait_for_shutdown(shutdown: &mut tokio::sync::watch::Receiver<bool>) {
    if *shutdown.borrow() {
        return;
    }
    let _ = shutdown.wait_for(|stopping| *stopping).await;
}

/// Completes on Ctrl-C, or SIGTERM on Unix. It listens from the call on, so a signal that arrives
/// before the first poll still counts.
pub(crate) fn shutdown_signal() -> impl Future<Output = ()> + Send + 'static {
    #[cfg(unix)]
    let signals = {
        use tokio::signal::unix::{SignalKind, signal};
        signal(SignalKind::interrupt())
            .and_then(|interrupt| Ok((interrupt, signal(SignalKind::terminate())?)))
    };
    #[cfg(not(unix))]
    let signals = tokio::signal::windows::ctrl_c();
    async move {
        // Without signal handling nothing could stop it cleanly, so it stops at once.
        let Ok(signals) = signals else {
            return;
        };
        #[cfg(unix)]
        {
            let (mut interrupt, mut terminate) = signals;
            tokio::select! {
                _ = interrupt.recv() => {}
                _ = terminate.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let mut ctrl_c = signals;
            ctrl_c.recv().await;
        }
    }
}

#[derive(Debug)]
struct ConnectionDiagnostics {
    resolved: String,
    local_address: String,
}

async fn connection_diagnostics(config: &DaemonConfig) -> ConnectionDiagnostics {
    let host = config.server_url.host_str().unwrap_or_default();
    let port = config.server_url.port_or_known_default().unwrap_or(443);
    let addresses = match tokio::time::timeout(
        Duration::from_secs(2),
        tokio::net::lookup_host((host, port)),
    )
    .await
    {
        Ok(Ok(addresses)) => {
            let mut addresses = addresses.collect::<Vec<_>>();
            addresses.sort();
            addresses.dedup();
            addresses
        }
        Ok(Err(error)) => {
            return ConnectionDiagnostics {
                resolved: format!("lookup-error:{error}"),
                local_address: "unresolved".into(),
            };
        }
        Err(_) => {
            return ConnectionDiagnostics {
                resolved: "lookup-timeout".into(),
                local_address: "unresolved".into(),
            };
        }
    };
    let resolved = {
        let addresses = addresses
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        if addresses.is_empty() {
            "none".into()
        } else {
            addresses.join(",")
        }
    };
    let Some(target) = addresses.first().copied() else {
        return ConnectionDiagnostics {
            resolved,
            local_address: "unresolved".into(),
        };
    };
    let bind = if target.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    let local_address = match tokio::net::UdpSocket::bind(bind).await {
        Ok(socket) => match socket.connect(target).await {
            Ok(()) => socket
                .local_addr()
                .map(|address| address.to_string())
                .unwrap_or_else(|error| format!("local-error:{error}")),
            Err(error) => format!("connect-error:{error}"),
        },
        Err(error) => format!("bind-error:{error}"),
    };
    ConnectionDiagnostics {
        resolved,
        local_address,
    }
}

fn control_authorization_rejected(error: &DaemonError) -> bool {
    match error {
        DaemonError::WebSocket(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            matches!(response.status().as_u16(), 401 | 403)
        }
        _ => false,
    }
}

struct DevelopmentHosts {
    /// Each Agent Host slot's Host, then the Terminal Host.
    agents: Vec<Option<tokio::process::Child>>,
    terminal: Option<tokio::process::Child>,
    executable: PathBuf,
    search_path: std::ffi::OsString,
    root: PathBuf,
    state_dir: PathBuf,
    daemon_id: stoa_domain::DaemonId,
    /// Set by `stop`; no Host starts after it.
    stopped: bool,
}

impl DevelopmentHosts {
    fn start(paths: &Paths, daemon_id: stoa_domain::DaemonId) -> DaemonResult<Self> {
        let executable = std::env::current_exe()?;
        let executable_directory = executable.parent().ok_or_else(|| {
            DaemonError::configuration("development Daemon executable has no parent directory")
        })?;
        let mut search_path = vec![executable_directory.to_path_buf()];
        if let Some(existing) = crate::env::path() {
            search_path.extend(std::env::split_paths(&existing));
        }
        let search_path = std::env::join_paths(search_path).map_err(|error| {
            DaemonError::configuration(format!("development Daemon PATH: {error}"))
        })?;
        let root = paths.config_dir.parent().ok_or_else(|| {
            DaemonError::configuration("development Daemon paths have no root directory")
        })?;
        let mut hosts = Self {
            agents: (0..crate::config::AGENT_HOST_SLOTS).map(|_| None).collect(),
            terminal: None,
            executable: executable.clone(),
            search_path,
            root: root.to_path_buf(),
            state_dir: paths.state_dir.clone(),
            daemon_id,
            stopped: false,
        };
        // An older build's Agent Host can stand in for the first one, to try out the handover.
        let first = crate::env::dev_agent_host_binary().unwrap_or(executable);
        hosts.spawn_agent(0, &first)?;
        hosts.terminal = Some(hosts.spawn(&hosts.executable.clone(), "terminal-host", None)?);
        Ok(hosts)
    }

    fn spawn(
        &self,
        binary: &Path,
        command: &str,
        endpoint_dir: Option<&Path>,
    ) -> DaemonResult<tokio::process::Child> {
        let mut process = crate::process::async_command(binary);
        process
            .args([command, "run", "--state-dir"])
            .arg(&self.state_dir);
        if let Some(endpoint_dir) = endpoint_dir {
            process.arg("--endpoint-dir").arg(endpoint_dir);
        }
        process
            .arg("--daemon-id")
            .arg(self.daemon_id.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .env("STOA_DAEMON_ROOT", &self.root)
            .env("STOA_DAEMON_CLI", &self.executable)
            .env("PATH", &self.search_path)
            .kill_on_drop(true);
        #[cfg(unix)]
        process.process_group(0);
        Ok(process.spawn()?)
    }

    /// Runs `binary` as the slot's Agent Host, in place of the one it ran.
    fn spawn_agent(&mut self, slot: usize, binary: &Path) -> DaemonResult<()> {
        if self.stopped {
            return Err(DaemonError::configuration(
                "the development Daemon is stopping",
            ));
        }
        if let Some(mut previous) = self.agents.get_mut(slot).and_then(Option::take) {
            end_host(&mut previous);
        }
        let endpoint = (slot > 0).then(|| {
            self.state_dir
                .join(crate::config::agent_slot_dir_name(slot))
        });
        let child = self.spawn(binary, "agent-host", endpoint.as_deref())?;
        self.agents[slot] = Some(child);
        Ok(())
    }

    /// Refreshes a slot with this binary's Agent Host and ends a slot no longer needed, as the
    /// services of an installed Daemon do.
    fn slots(
        hosts: Arc<std::sync::Mutex<Self>>,
        paths: Paths,
        daemon_id: stoa_domain::DaemonId,
    ) -> crate::host_upgrade::SlotControl {
        let refresh_hosts = Arc::clone(&hosts);
        let retire_paths = paths.clone();
        crate::host_upgrade::SlotControl {
            refresh: Arc::new(move |slot| {
                let hosts = Arc::clone(&refresh_hosts);
                let endpoint = paths.agent_slot_endpoint(slot);
                Box::pin(async move {
                    {
                        let mut hosts = hosts.lock().expect("development Hosts lock");
                        let executable = hosts.executable.clone();
                        hosts.spawn_agent(slot, &executable)?;
                    }
                    crate::host_upgrade::wait_for_agent_host(&endpoint, daemon_id).await
                })
            }),
            retire: Arc::new(move |slot| {
                if let Some(mut child) = hosts
                    .lock()
                    .expect("development Hosts lock")
                    .agents
                    .get_mut(slot)
                    .and_then(Option::take)
                {
                    end_host(&mut child);
                }
                let endpoint = retire_paths.agent_slot_endpoint(slot);
                Box::pin(async move {
                    let _ = tokio::fs::remove_dir_all(endpoint).await;
                    Ok(())
                })
            }),
        }
    }
}

impl DevelopmentHosts {
    /// Ends every Host and waits for each to exit.
    async fn stop(hosts: &std::sync::Mutex<Self>) {
        let children: Vec<_> = {
            let mut guard = hosts.lock().expect("development Hosts lock");
            let hosts = &mut *guard;
            hosts.stopped = true;
            hosts
                .agents
                .iter_mut()
                .chain([&mut hosts.terminal])
                .filter_map(Option::take)
                .collect()
        };
        for mut child in children {
            end_host(&mut child);
            let _ = child.wait().await;
        }
    }
}

/// Ends a development Host and the provider or PTY children in its process group.
fn end_host(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // Each development Host owns a process group so its provider or PTY children
        // cannot outlive the disposable Daemon root.
        unsafe {
            libc::kill(-(pid as i32), libc::SIGTERM);
        }
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let _ = crate::process::command("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
    }
    let _ = child.start_kill();
}

impl Drop for DevelopmentHosts {
    fn drop(&mut self) {
        for child in self.agents.iter_mut().chain([&mut self.terminal]).flatten() {
            end_host(child);
        }
    }
}

/// The wait before each attempt to reach the Server again.
struct Reconnect {
    delay: Duration,
    /// When the Server was lost: the end of the last connection that had lasted.
    lost_at: Option<tokio::time::Instant>,
}

impl Default for Reconnect {
    fn default() -> Self {
        Self {
            delay: INITIAL_RECONNECT_DELAY,
            lost_at: None,
        }
    }
}

impl Reconnect {
    /// The wait after a connection that lasted `lifetime` ended, or an attempt failed, at `now`.
    /// It stays at the first interval for `QUICK_RECONNECT_WINDOW` and doubles after that.
    fn next(&mut self, lifetime: Duration, now: tokio::time::Instant) -> Duration {
        if lifetime >= STABLE_CONNECTION_WINDOW {
            *self = Self::default();
        }
        let lost_at = *self.lost_at.get_or_insert(now);
        let wait = self.delay;
        if now.duration_since(lost_at) >= QUICK_RECONNECT_WINDOW {
            self.delay = (self.delay * 2).min(MAX_RECONNECT_DELAY);
        }
        wait
    }
}

/// What every control connection uses of the running Daemon.
struct ControlContext<'a> {
    config: &'a DaemonConfig,
    credential: &'a str,
    paths: &'a Paths,
    database: &'a sqlx::SqlitePool,
    runtime_id: uuid::Uuid,
    terminals: &'a Arc<TerminalManager>,
    agents: &'a Arc<AgentManager>,
    jobs: &'a Arc<crate::jobs::JobService>,
    tickets: &'a TicketStore,
    direct_tickets: &'a crate::agent_direct::Tickets,
    web_rtc: &'a Arc<WebRtcManager>,
    relays: &'a crate::relay::Relays,
    /// The Agent direct listener's port, when it runs.
    direct_port: Option<u16>,
    /// Whether the loopback Terminal listener runs.
    loopback_available: bool,
    /// Whether this Daemon replaces an idle outdated Agent Host by itself.
    automatic_agent_host: bool,
    reconcile_guard: &'a Arc<crate::reconcile_guard::ReconcileGuard>,
}

/// The Server's `Welcome`: how often to send a heartbeat.
struct Welcome {
    heartbeat_interval_ms: u32,
}

/// This Daemon advertises its loopback listeners.
fn hello_capabilities(context: &ControlContext<'_>) -> Vec<String> {
    let mut capabilities = Vec::new();
    if let Some(port) = context.direct_port {
        capabilities.push(stoa_protocol::loopback_capability(
            stoa_protocol::AGENT_DIRECT_CAPABILITY,
            port,
        ));
    }
    if context.loopback_available {
        capabilities.push(stoa_protocol::loopback_capability(
            stoa_protocol::TERMINAL_LOOPBACK_CAPABILITY,
            direct::LOOPBACK_PORT,
        ));
    }
    capabilities
}

/// Opens the control socket, says `Hello` and waits for a `Welcome` of this protocol major.
async fn handshake(context: &ControlContext<'_>) -> DaemonResult<(ControlSocket, Welcome)> {
    let ControlContext {
        config,
        credential,
        paths,
        runtime_id,
        direct_tickets,
        automatic_agent_host,
        agents,
        ..
    } = *context;
    let url = control_url(config, runtime_id)?;
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {credential}")
            .parse()
            .map_err(|error| DaemonError::configuration(format!("credential header: {error}")))?,
    );
    request.headers_mut().insert(
        header::USER_AGENT,
        crate::USER_AGENT
            .parse()
            .expect("static user agent is valid"),
    );
    let (socket, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| DaemonError::configuration("control connect timed out"))??;
    let mut socket = ControlSocket(socket);
    let capabilities = hello_capabilities(context);
    let hosts = crate::host_upgrade::observe(
        paths,
        &agents.current_host_endpoint(),
        config.daemon_id,
        automatic_agent_host,
        agents.host_update_wait(),
    )
    .await;
    socket
        .send(json_message(&DaemonMessage::Hello {
            daemon_id: config.daemon_id,
            versions: VersionRange::default(),
            capabilities,
            platform: std::env::consts::OS.into(),
            version: crate::DAEMON_VERSION.into(),
            hosts,
        })?)
        .await?;
    let first = tokio::time::timeout(Duration::from_secs(10), socket.next())
        .await
        .map_err(|_| DaemonError::configuration("control welcome timed out"))?
        .ok_or_else(|| DaemonError::configuration("control connection closed before welcome"))??;
    let welcome = parse_server_message(first)?;
    let DaemonServerMessage::Welcome {
        protocol_major,
        heartbeat_interval_ms,
        capabilities: _,
    } = welcome
    else {
        direct_tickets.revoke();
        return Err(DaemonError::configuration(
            "first control message was not welcome",
        ));
    };
    if protocol_major != PROTOCOL_MAJOR {
        return Err(DaemonError::configuration("unexpected protocol version"));
    }
    Ok((
        socket,
        Welcome {
            heartbeat_interval_ms,
        },
    ))
}

async fn connect_once(
    context: &ControlContext<'_>,
    power: tokio::sync::watch::Receiver<crate::power::Change>,
) -> DaemonResult<()> {
    connect_with_keys(context, power, None).await
}

/// One control connection that starts with `keys`. A connection learns its Host keys from the
/// Server's `KeyRecipients`, so only tests start with them.
async fn connect_with_keys(
    context: &ControlContext<'_>,
    mut power: tokio::sync::watch::Receiver<crate::power::Change>,
    keys: Option<HostKeys>,
) -> DaemonResult<()> {
    let (socket, welcome) = handshake(context).await?;
    context.direct_tickets.online(true);
    crate::telemetry::event("daemon.connection_open")
        .attr("route", "control")
        .emit();
    context
        .relays
        .enable_browser(context.config, context.credential, context.runtime_id);
    context.relays.enable(true);
    let interval = Duration::from_millis(u64::from(welcome.heartbeat_interval_ms).max(1_000));
    let (web_rtc_answers, mut web_rtc_answer_receiver) =
        tokio::sync::mpsc::channel::<(uuid::Uuid, ProtectedOutput)>(16);
    let (events, mut event_receiver) = tokio::sync::mpsc::channel::<RuntimeEvent>(32);
    let (commands, mut runtime_worker) = spawn_runtime_worker(
        Arc::clone(context.terminals),
        Arc::clone(context.agents),
        Arc::clone(context.reconcile_guard),
        events.clone(),
    );
    let _reports = spawn_reports(context, &events);
    let (maintenance, mut maintenance_results) = Maintenance::new();
    let readiness = Readiness::default();
    let mut recovery_check = tokio::time::interval(Duration::from_secs(5));
    recovery_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut connection = Connection {
        context,
        socket,
        liveness: Liveness::new(interval),
        reopen_grants: false,
        backlog: Default::default(),
        commands,
        events,
        web_rtc_answers,
        pending_offers: Default::default(),
        maintenance,
        readiness,
        recovery: tokio::task::JoinSet::new(),
        keys,
        sealed_rpcs: Default::default(),
        runtime_reports: Default::default(),
        pending_pairings: Default::default(),
    };
    let mut pairing_retry = tokio::time::interval(Duration::from_secs(1));
    pairing_retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = pairing_retry.tick(), if !connection.pending_pairings.is_empty() => {
                if let Some(hello) = connection.pending_pairings.pop_front() {
                    connection.process_pair_hello(hello).await?;
                }
            },
            _ = recovery_check.tick(), if connection.readiness.reconciled() => {
                connection.check_recovery().await?;
            },
            Some(result) = connection.recovery.join_next(), if !connection.recovery.is_empty() => {
                result.map_err(|error| DaemonError::configuration(format!("Agent recovery task: {error}")))?;
            },
            changed = power.changed() => {
                if changed.is_ok() {
                    let change = power.borrow_and_update().clone();
                    if change.sleeping {
                        connection.sleep(&change).await?;
                        return Ok(());
                    }
                }
            },
            due = connection.liveness.due() => {
                due?;
                connection.heartbeat().await?;
            }
            frame = connection.socket.next() => {
                if let Some(text) = connection.liveness.receive(context, &mut connection.socket, frame).await? {
                    connection.handle(text).await?;
                    continue;
                }
            }
            result = maintenance_results.recv() => {
                let Some(result) = result else {
                    return Err(DaemonError::configuration("maintenance result channel closed"));
                };
                let progress = connection.maintenance.finished(result);
                connection.send_maintenance(progress).await?;
            }
            answer = web_rtc_answer_receiver.recv() => match answer {
                Some((id, message)) => { connection.pending_offers.remove(&id); connection.send_protected(&message).await?; },
                None => return Err(DaemonError::configuration("WebRTC response channel closed")),
            },
            event = event_receiver.recv() => match event {
                Some(event) => connection.runtime_event(event).await?,
                None => return Err(DaemonError::configuration("runtime event channel closed")),
            },
            result = &mut runtime_worker.0 => {
                result.map_err(|error| DaemonError::configuration(format!("runtime worker task: {error}")))?;
                return Err(DaemonError::configuration("runtime worker stopped"));
            },
        }
        connection.report_readiness().await?;
    }
}

/// Starts the reports the control connection carries while it lasts.
fn spawn_reports(
    context: &ControlContext<'_>,
    events: &tokio::sync::mpsc::Sender<RuntimeEvent>,
) -> [AbortTask<()>; 7] {
    [
        AbortTask(tokio::spawn(report_terminal_commands(
            Arc::clone(context.terminals),
            events.clone(),
            TERMINAL_COMMANDS_INTERVAL,
        ))),
        AbortTask(tokio::spawn(report_terminal_directories(
            Arc::clone(context.terminals),
            events.clone(),
            TERMINAL_COMMANDS_INTERVAL,
            directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()),
        ))),
        // The Server keeps the Host's agents for its menus.
        AbortTask(tokio::spawn(report_host_agents(
            Arc::clone(context.agents),
            events.clone(),
            HOST_AGENTS_RETRY_INTERVAL,
        ))),
        AbortTask(tokio::spawn(report_host_versions(
            context.paths.clone(),
            context.config.daemon_id,
            context.automatic_agent_host,
            Arc::clone(context.agents),
            events.clone(),
        ))),
        AbortTask(tokio::spawn(report_background_tasks(
            Arc::clone(context.agents),
            events.clone(),
        ))),
        AbortTask(tokio::spawn(report_conversations(
            context.agents.subscribe_conversations(),
            events.clone(),
        ))),
        AbortTask(tokio::spawn(report_host_jobs(
            Arc::clone(context.jobs),
            events.clone(),
        ))),
    ]
}

/// When a control connection reports `Ready`: once both inventories are applied with no Agent
/// reconciliation in flight, and again whenever the number of recovering sessions changes.
#[derive(Default)]
struct Readiness {
    terminals_reconciled: bool,
    agents_reconciled: bool,
    /// Agent inventories the runtime worker has not applied yet.
    in_flight: usize,
    /// Whether this connection has sent `Ready`.
    ready: bool,
    /// The recovering sessions the last `Ready` counted.
    reported: Option<usize>,
}

impl Readiness {
    fn reconciled(&self) -> bool {
        self.agents_reconciled && self.terminals_reconciled
    }
}

/// The control connection's keepalive: heartbeats on the Welcome's schedule, and the end of a
/// connection that received nothing for 45 seconds.
struct Liveness {
    heartbeat: tokio::time::Interval,
    last_received: tokio::time::Instant,
    last_sent: tokio::time::Instant,
}

impl Liveness {
    fn new(interval: Duration) -> Self {
        let mut heartbeat = tokio::time::interval(interval);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Self {
            heartbeat,
            last_received: tokio::time::Instant::now(),
            last_sent: tokio::time::Instant::now(),
        }
    }

    /// Waits until a heartbeat is due, failing once nothing arrived for 45 seconds.
    async fn due(&mut self) -> DaemonResult<()> {
        self.heartbeat.tick().await;
        if self.last_received.elapsed() > Duration::from_secs(45) {
            return Err(DaemonError::configuration("control heartbeat timed out"));
        }
        Ok(())
    }

    /// The Ping and `Heartbeat` the Server's 45-second check waits for.
    async fn send(&mut self, socket: &mut ControlSocket) -> DaemonResult<()> {
        socket.send(Message::Ping(Vec::new().into())).await?;
        socket
            .send(json_message(&DaemonMessage::Heartbeat {
                sent_at: unix_time().to_string(),
            })?)
            .await?;
        self.last_sent = tokio::time::Instant::now();
        Ok(())
    }

    /// Takes one frame: answers a Ping, ends the connection when it closes, and returns a Server
    /// message's text.
    async fn receive(
        &mut self,
        context: &ControlContext<'_>,
        socket: &mut ControlSocket,
        frame: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>,
    ) -> DaemonResult<Option<Utf8Bytes>> {
        let Some(frame) = frame else {
            return Err(DaemonError::configuration("control connection closed"));
        };
        self.last_received = tokio::time::Instant::now();
        match frame
            .map_err(|error| DaemonError::configuration(format!("control connection: {error}")))?
        {
            Message::Text(text) => return Ok(Some(text)),
            Message::Ping(data) => socket.send(Message::Pong(data)).await?,
            Message::Close(frame) => return Err(closed(context, frame)),
            Message::Binary(_) | Message::Pong(_) | Message::Frame(_) => {}
        }
        Ok(None)
    }
}

/// Runs `work`, which can outlast the 45 seconds either side waits, while keeping control alive:
/// heartbeats go out on schedule, Pings are answered, and Server messages wait in `backlog`, in
/// order and once each, until the caller handles them after `work`.
async fn keep_alive<T>(
    context: &ControlContext<'_>,
    socket: &mut ControlSocket,
    liveness: &mut Liveness,
    backlog: &mut std::collections::VecDeque<Utf8Bytes>,
    work: impl std::future::Future<Output = DaemonResult<T>>,
) -> DaemonResult<T> {
    let mut work = std::pin::pin!(work);
    loop {
        tokio::select! {
            result = &mut work => return result,
            due = liveness.due() => {
                due?;
                liveness.send(socket).await?;
            }
            frame = socket.next() => {
                // The Server resends what it has not seen handled, so one copy waits.
                if let Some(text) = liveness.receive(context, socket, frame).await?
                    && !backlog.contains(&text)
                {
                    backlog.push_back(text);
                }
            }
        }
    }
}

/// A close ends the connection; a policy close also revokes the routes it granted.
fn closed(context: &ControlContext<'_>, frame: Option<CloseFrame>) -> DaemonError {
    crate::telemetry::event("daemon.connection_close_frame")
        .value(
            "closeCode",
            f64::from(frame.as_ref().map(|f| u16::from(f.code)).unwrap_or(1005)),
        )
        .attr("route", "control")
        .emit();
    if frame.is_some_and(|frame| frame.code == CloseCode::Policy) {
        context.direct_tickets.revoke();
        context.relays.enable(false);
    }
    DaemonError::configuration("control connection closed")
}

/// What follows a handled Server message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum After {
    /// The readiness check that follows every event.
    CheckReadiness,
    /// Nothing until the next event.
    SkipReadinessCheck,
}

/// One control connection after its `Welcome`.
struct Connection<'a> {
    context: &'a ControlContext<'a>,
    socket: ControlSocket,
    liveness: Liveness,
    /// Whether Agent route grants reopen once the held messages are handled, after a cutoff.
    reopen_grants: bool,
    /// Server messages that arrived during key work, handled in order once it ends.
    backlog: std::collections::VecDeque<Utf8Bytes>,
    /// Work for the runtime worker, which applies it in order.
    commands: tokio::sync::mpsc::Sender<RuntimeCommand>,
    /// Answers from tasks serving a request of their own.
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
    web_rtc_answers: tokio::sync::mpsc::Sender<(uuid::Uuid, ProtectedOutput)>,
    /// Offers still gathering candidates; ending the connection drops them, which stops it.
    pending_offers: std::collections::HashMap<uuid::Uuid, tokio::sync::oneshot::Sender<()>>,
    maintenance: Maintenance,
    readiness: Readiness,
    recovery: tokio::task::JoinSet<()>,
    keys: Option<HostKeys>,
    runtime_reports: std::collections::BTreeMap<&'static str, serde_json::Value>,
    sealed_rpcs: std::collections::HashMap<uuid::Uuid, stoa_protocol::HostRpcKind>,
    pending_pairings: std::collections::VecDeque<stoa_protocol::PendingPairHello>,
}

impl Connection<'_> {
    async fn send(&mut self, message: &DaemonMessage) -> DaemonResult<()> {
        self.socket.send(json_message(message)?).await
    }

    async fn send_protected(&mut self, message: &ProtectedOutput) -> DaemonResult<()> {
        let runtime = match message {
            ProtectedOutput::ConversationPaneRequest { bundle_id, pane_id } => {
                return self
                    .send(&DaemonMessage::ConversationPaneRequest {
                        bundle_id: *bundle_id,
                        pane_id: *pane_id,
                    })
                    .await;
            }
            ProtectedOutput::TerminalCommands { commands } => Some((
                "runtime.terminalCommands",
                serde_json::to_value(commands)?,
                None,
                None,
            )),
            ProtectedOutput::TerminalDirectories { directories } => Some((
                "runtime.terminalDirectories",
                serde_json::to_value(directories)?,
                None,
                None,
            )),
            ProtectedOutput::HostAgents { inventory } => Some((
                "runtime.hostAgents",
                serde_json::to_value(inventory)?,
                None,
                None,
            )),
            ProtectedOutput::ConversationEvent {
                bundle_id,
                device_id,
                event,
            } => Some((
                "runtime.conversation",
                serde_json::to_value(event)?,
                Some(*bundle_id),
                *device_id,
            )),
            _ => None,
        };
        if let Some((purpose, clear, bundle_id, device_id)) = runtime {
            if bundle_id.is_none() {
                self.runtime_reports.insert(purpose, clear.clone());
            }
            return self
                .send_runtime_report(purpose, &clear, bundle_id, device_id)
                .await;
        }
        let response_id = match message {
            ProtectedOutput::GitResult { request_id, .. }
            | ProtectedOutput::HostAgentsResult { request_id, .. }
            | ProtectedOutput::HostJobsResult { request_id, .. }
            | ProtectedOutput::AgentServersResult { request_id, .. }
            | ProtectedOutput::AgentSearchResult { request_id, .. }
            | ProtectedOutput::ConversationResult { request_id, .. }
            | ProtectedOutput::TerminalWebRtcAnswer { request_id, .. }
            | ProtectedOutput::TerminalWebRtcFailure { request_id, .. } => Some(*request_id),
            _ => None,
        };
        if let Some(request_id) = response_id
            && let Some(kind) = self.sealed_rpcs.remove(&request_id)
        {
            if let ProtectedOutput::HostAgentsResult {
                inventory: Some(inventory),
                ..
            } = message
            {
                let clear = serde_json::to_value(inventory)?;
                self.runtime_reports
                    .insert("runtime.hostAgents", clear.clone());
                self.send_runtime_report("runtime.hostAgents", &clear, None, None)
                    .await?;
            }
            let clear = match message {
                ProtectedOutput::AgentSearchResult { result, .. } => {
                    serde_json::json!({"type": "agentSearchResult", "requestId": request_id, "result": {"panes": result.panes, "sessions": []}})
                }
                _ => serde_json::to_value(message)?,
            };
            return self.respond_sealed(request_id, kind, clear).await;
        }
        Ok(())
    }

    async fn send_runtime_report(
        &mut self,
        purpose: &str,
        clear: &serde_json::Value,
        bundle_id: Option<uuid::Uuid>,
        device_id: Option<uuid::Uuid>,
    ) -> DaemonResult<()> {
        let relay = self.context.terminals.relay_key();
        let Some((generation, key)) = relay.active.filter(|_| !relay.rotating) else {
            return Ok(());
        };
        let sealed = crate::e2e::seal_value(
            &key,
            self.context.config.daemon_id,
            generation,
            purpose,
            clear,
        )
        .map_err(|error| DaemonError::configuration(error.to_string()))?;
        self.socket
            .send(json_message(&DaemonMessage::SealedRuntime {
                sealed,
                bundle_id,
                device_id,
            })?)
            .await
    }

    async fn replay_runtime_reports(&mut self) -> DaemonResult<()> {
        for (purpose, clear) in self.runtime_reports.clone() {
            self.send_runtime_report(purpose, &clear, None, None)
                .await?;
        }
        Ok(())
    }

    async fn respond_sealed(
        &mut self,
        request_id: uuid::Uuid,
        kind: stoa_protocol::HostRpcKind,
        clear: serde_json::Value,
    ) -> DaemonResult<()> {
        let relay = self.context.terminals.relay_key();
        let Some((generation, key)) = relay.active.filter(|_| !relay.rotating) else {
            return Ok(());
        };
        let sealed = crate::e2e::seal_value(
            &key,
            self.context.config.daemon_id,
            generation,
            &format!("rpc.{}.result", kind.name()),
            &clear,
        )
        .map_err(|error| DaemonError::configuration(error.to_string()))?;
        let message =
            DaemonMessage::SealedHostRpcResult(stoa_protocol::HostRpcResult { request_id, sealed });
        self.socket.send(json_message(&message)?).await
    }

    async fn dispatch_sealed(
        &mut self,
        request: stoa_protocol::HostRpcRequest,
        bundle_id: uuid::Uuid,
        device_id: uuid::Uuid,
        preview: Option<stoa_protocol::PreviewAddressPolicy>,
    ) -> DaemonResult<After> {
        use stoa_protocol::HostRpcKind;
        let relay = self.context.terminals.relay_key();
        let Some((generation, key)) = relay.active.filter(|_| !relay.rotating) else {
            return Ok(After::SkipReadinessCheck);
        };
        let purpose = format!("rpc.{}", request.kind.name());
        let Ok(mut value) = crate::e2e::open_value::<serde_json::Value>(
            &key,
            self.context.config.daemon_id,
            generation,
            &purpose,
            &request.sealed,
        ) else {
            return Ok(After::SkipReadinessCheck);
        };
        if value.get("requestId") != Some(&serde_json::json!(request.request_id)) {
            return Ok(After::SkipReadinessCheck);
        }
        let Some(body) = value.as_object_mut() else {
            return Ok(After::SkipReadinessCheck);
        };
        if matches!(
            request.kind,
            HostRpcKind::SearchAgents | HostRpcKind::SearchClosedItems
        ) {
            let Some(query) = body.get("query").and_then(serde_json::Value::as_str) else {
                return Ok(After::SkipReadinessCheck);
            };
            let query = query.trim();
            if query.chars().count() > stoa_protocol::AGENT_SEARCH_QUERY_MAX_CHARS {
                let clear = serde_json::json!({"requestId": request.request_id, "error": stoa_text::text!("daemon.search.queryTooLong")});
                self.respond_sealed(request.request_id, request.kind, clear)
                    .await?;
                return Ok(After::CheckReadiness);
            }
            body.insert("query".into(), query.into());
        }
        if request.kind == HostRpcKind::CaptureClosedContexts {
            let Some(ids) = body
                .remove("paneIds")
                .and_then(|value| serde_json::from_value::<Vec<PaneId>>(value).ok())
            else {
                return Ok(After::SkipReadinessCheck);
            };
            if ids.len() > 256 {
                return Ok(After::SkipReadinessCheck);
            }
            let mut directories = self.context.agents.recovery_contexts(&ids).await;
            let remaining = ids
                .into_iter()
                .filter(|id| !directories.contains_key(id))
                .collect::<Vec<_>>();
            if !remaining.is_empty() {
                directories.extend(self.context.terminals.recovery_contexts(remaining).await);
            }
            let mut contexts = std::collections::BTreeMap::new();
            directories.retain(|_, path| {
                !path.is_empty() && path.len() <= 4096 && !path.chars().any(char::is_control)
            });
            for (&id, path) in &directories {
                let value = crate::e2e::seal_value(
                    &key,
                    self.context.config.daemon_id,
                    generation,
                    "pane.recoveryCwd",
                    path,
                )
                .map_err(|error| DaemonError::configuration(error.to_string()))?;
                contexts.insert(id, value);
            }
            self.respond_sealed(request.request_id, request.kind,
                serde_json::json!({"requestId": request.request_id, "result": {"contexts": contexts, "directories": directories}})).await?;
            return Ok(After::CheckReadiness);
        }
        if request.kind == HostRpcKind::PreparePane {
            let Some(source) = request.pane_id else {
                return Ok(After::SkipReadinessCheck);
            };
            let Some(id) = body
                .get("newPaneId")
                .and_then(serde_json::Value::as_str)
                .and_then(|id| id.parse::<PaneId>().ok())
            else {
                return Ok(After::SkipReadinessCheck);
            };
            let Some(content) = body.remove("content").and_then(|value| {
                serde_json::from_value::<stoa_protocol::PaneCreateContent>(value).ok()
            }) else {
                return Ok(After::SkipReadinessCheck);
            };
            let prepared = prepare_stored_pane(
                self.context.agents,
                self.context.terminals,
                source,
                id,
                content,
            )
            .await;
            let fields = match prepared {
                Ok(pane) => serde_json::json!({"requestId": request.request_id, "pane": pane}),
                Err(error) => rpc_error_payload(request.request_id, &error),
            };
            self.respond_sealed(request.request_id, request.kind, fields)
                .await?;
            return Ok(After::CheckReadiness);
        }
        if request.kind == HostRpcKind::SearchClosedItems {
            let Some(query) = body.get("query").and_then(serde_json::Value::as_str) else {
                return Ok(After::SkipReadinessCheck);
            };
            let query = query.to_owned();
            let agents = Arc::clone(self.context.agents);
            let items = match agents.closed_items().await {
                Ok(items) => items,
                Err(_) => {
                    let clear = serde_json::json!({
                        "requestId": request.request_id,
                        "error": stoa_text::text!("daemon.closedItems.loadFailed")
                    });
                    self.respond_sealed(request.request_id, request.kind, clear)
                        .await?;
                    return Ok(After::CheckReadiness);
                }
            };
            let found = agents.search_conversations(query).await;
            let mut result = Vec::new();
            for item in items {
                let mut excerpts = Vec::new();
                for matched in &found.sessions {
                    if item.sessions.iter().any(|entry| {
                        entry.provider == matched.provider && entry.session_id == matched.session_id
                    }) {
                        for excerpt in &matched.excerpts {
                            if !excerpts.contains(excerpt) {
                                excerpts.push(excerpt.clone());
                            }
                        }
                    }
                }
                if !excerpts.is_empty() {
                    result.push(stoa_protocol::ClosedItemExcerpts {
                        id: item.item.id,
                        excerpts,
                    });
                }
            }
            self.respond_sealed(
                request.request_id,
                request.kind,
                serde_json::json!({
                    "requestId": request.request_id, "result": { "items": result }
                }),
            )
            .await?;
            return Ok(After::CheckReadiness);
        }
        if request.kind == HostRpcKind::PreviewAddress {
            let (Some(pane), Some(policy), Some(action)) =
                (request.pane_id, preview, body.remove("action"))
            else {
                return Ok(After::SkipReadinessCheck);
            };
            if policy.files {
                let stored = self.context.agents.stored_pane_content(pane).await;
                let authorized = matches!(stored, Ok(stoa_domain::PaneContent::Work { target, .. })
                    if crate::e2e::stored_pane::target_is_html(&target));
                if !authorized {
                    self.respond_sealed(request.request_id, request.kind,
                        serde_json::json!({"requestId": request.request_id, "error": stoa_text::text!("daemon.preview.fileNotAllowed")})).await?;
                    return Ok(After::CheckReadiness);
                }
            }
            let action = serde_json::from_value::<stoa_protocol::PreviewStateAction>(action);
            let response = crate::preview_state::apply_sealed_address(
                self.context.database,
                bundle_id,
                pane,
                policy,
                action,
            )
            .await;
            let clear = match response {
                Ok(response) => {
                    serde_json::json!({"requestId": request.request_id, "response": response})
                }
                Err(error) => rpc_error_payload(request.request_id, &error),
            };
            self.respond_sealed(request.request_id, request.kind, clear)
                .await?;
            return Ok(After::CheckReadiness);
        }
        if matches!(
            request.kind,
            HostRpcKind::OpenTerminalWebRtc | HostRpcKind::GitQuery
        ) && request.pane_id.map(|pane| serde_json::json!(pane)).as_ref() != body.get("paneId")
        {
            return Ok(After::SkipReadinessCheck);
        }
        if request.kind == HostRpcKind::OpenTerminalWebRtc
            && !body
                .get("offerSdp")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|sdp| sdp.len() <= 128 * 1024)
        {
            return Ok(After::SkipReadinessCheck);
        }
        body.insert("type".into(), request.kind.name().into());
        body.insert("bundleId".into(), serde_json::json!(bundle_id));
        body.insert("deviceId".into(), serde_json::json!(device_id));
        let Ok(command) = serde_json::from_value::<SealedCommand>(value) else {
            return Ok(After::SkipReadinessCheck);
        };
        if self.sealed_rpcs.len() >= 256 || self.sealed_rpcs.contains_key(&request.request_id) {
            return Ok(After::SkipReadinessCheck);
        }
        self.sealed_rpcs.insert(request.request_id, request.kind);
        match command {
            SealedCommand::AgentServers { request_id } => {
                let agents = Arc::clone(self.context.agents);
                self.answer_protected(async move {
                    let result = agents.listening_ports().await;
                    ProtectedOutput::AgentServersResult {
                        request_id,
                        error: result.as_ref().err().map(ToString::to_string),
                        ports: result.ok(),
                    }
                });
            }
            SealedCommand::SearchAgents { request_id, query } => {
                self.search_agents(request_id, query);
            }
            SealedCommand::HostAgents { request_id, action } => {
                self.host_agents(request_id, action);
            }
            SealedCommand::GitQuery {
                request_id,
                path,
                query,
            } => {
                self.git_query(request_id, path, query);
            }
            SealedCommand::OpenTerminalWebRtc {
                request_id,
                pane_id,
                attachment_id,
                offer_sdp,
            } => {
                self.open_terminal_web_rtc(request_id, pane_id, attachment_id, offer_sdp);
            }
            SealedCommand::HostJobs { request_id, action } => {
                self.host_jobs(request_id, action);
            }
            SealedCommand::Conversation {
                request_id,
                bundle_id,
                device_id,
                action,
            } => {
                self.conversation(request_id, bundle_id, device_id, action);
            }
        }
        Ok(After::CheckReadiness)
    }

    /// Handles a Server message, then those that arrived during key work, in order, each followed by
    /// its readiness check.
    async fn handle(&mut self, text: Utf8Bytes) -> DaemonResult<()> {
        self.backlog.push_back(text);
        while let Some(text) = self.backlog.pop_front() {
            let message = serde_json::from_str::<DaemonServerMessage>(&text)?;
            if self.dispatch(message).await? == After::CheckReadiness {
                self.report_readiness().await?;
            }
            // Held messages are handled back to back, so heartbeats go out between them.
            if !self.backlog.is_empty()
                && self.liveness.last_sent.elapsed() >= self.liveness.heartbeat.period()
            {
                self.liveness.send(&mut self.socket).await?;
            }
        }
        // Grants reopen only once the held ones were refused, as during the cutoff.
        if std::mem::take(&mut self.reopen_grants) {
            self.context.direct_tickets.online(true);
        }
        Ok(())
    }

    /// Routes one Server message to its handler and sends the handler's answer, if any.
    async fn dispatch(&mut self, message: DaemonServerMessage) -> DaemonResult<After> {
        let answer = match message {
            DaemonServerMessage::SealedHostRpc {
                request,
                bundle_id,
                device_id,
                preview,
                language,
            } => {
                // The answer and its errors take the asking device's language.
                // A tag this Daemon does not know reads in its Host's language.
                let language = stoa_text::Language::parse(&language)
                    .unwrap_or_else(stoa_text::Language::system);
                return stoa_text::scope(
                    language,
                    self.dispatch_sealed(request, bundle_id, device_id, preview),
                )
                .await;
            }
            DaemonServerMessage::MaintenanceProgressReceived { report_id } => {
                sqlx::query("DELETE FROM e2e_maintenance_reports WHERE report_id = ?")
                    .bind(report_id.to_string())
                    .execute(self.context.database)
                    .await?;
                None
            }
            DaemonServerMessage::StartKeyReset => {
                if self.keys.is_none()
                    && !self
                        .context
                        .paths
                        .config_dir
                        .join(crate::e2e::keys::HOST_KEYS_FILE)
                        .exists()
                {
                    let api = ServerApi::new(self.context.config.server_url.clone())?;
                    crate::e2e::keys::begin_reset(
                        &api,
                        self.context.config.daemon_id,
                        self.context.credential,
                        self.context.paths,
                    )
                    .await?;
                    self.check_key_reset().await?;
                }
                None
            }
            DaemonServerMessage::KeyResetCompleted { .. } => {
                self.check_key_reset().await?;
                None
            }
            DaemonServerMessage::KeyRecipients(recipients) => {
                if self.check_key_reset().await? {
                    return Ok(After::SkipReadinessCheck);
                }
                let context = self.context;
                let previous = context.terminals.relay_key().active.map(|(g, _)| g);
                // The cutoff completes before any key work, which can end with the connection.
                let cutoff = self
                    .keys
                    .as_ref()
                    .is_some_and(|keys| keys.needs_rotation(recipients.removal_revision));
                if cutoff {
                    let rotating = crate::terminal::TerminalRelayKey {
                        active: None,
                        rotating: true,
                    };
                    context.terminals.stop_member_relay(rotating).await;
                    context.agents.set_relay_key(rotating);
                    context.direct_tickets.revoke();
                }
                let keys = &mut self.keys;
                // Resealing can take minutes of requests, so control stays alive meanwhile and
                // handles the messages it receives after it.
                let key_work = async {
                    let api = ServerApi::new(context.config.server_url.clone())?;
                    let host = KeyHost {
                        api: &api,
                        daemon: context.config.daemon_id,
                        credential: context.credential,
                        database: context.database,
                    };
                    let answer = if let Some(keys) = keys.as_mut() {
                        keys.reconcile_membership(&host, &recipients).await?;
                        context.terminals.set_relay_key(keys.relay_key());
                        context.agents.set_stored_keys(keys.readable_keys());
                        context.agents.set_relay_key(keys.relay_key());
                        keys.rotate_stored_values(&host).await?;
                        None
                    } else {
                        *keys = HostKeys::establish(&host, context.paths).await?;
                        let key = keys.as_ref().map(HostKeys::relay_key).unwrap_or_default();
                        context.terminals.set_relay_key(key);
                        context.agents.set_stored_keys(
                            keys.as_ref()
                                .map(HostKeys::readable_keys)
                                .unwrap_or_default(),
                        );
                        context.agents.set_relay_key(key);
                        if let Some(keys) = keys.as_mut() {
                            keys.rotate_stored_values(&host).await?;
                        }
                        keys.is_none().then_some(DaemonMessage::KeysMissing)
                    };
                    context.agents.set_stored_keys(
                        keys.as_ref()
                            .map(HostKeys::readable_keys)
                            .unwrap_or_default(),
                    );
                    if let Some(keys) = keys.as_ref() {
                        keys.ensure_profile(&host).await?;
                    }
                    Ok(answer)
                };
                let answer = keep_alive(
                    context,
                    &mut self.socket,
                    &mut self.liveness,
                    &mut self.backlog,
                    key_work,
                )
                .await?;
                // After the held messages, Agent routes take grants again, as on a new connection.
                self.reopen_grants |= cutoff;
                if self.context.terminals.relay_key().active.map(|(g, _)| g) != previous {
                    self.replay_runtime_reports().await?;
                    self.retry_maintenance_reports().await?;
                }
                answer
            }
            DaemonServerMessage::TerminalAttachmentEnded {
                pane_id,
                attachment_id,
                client_salt,
            } => {
                self.context
                    .terminals
                    .end_relay_attachment(pane_id, attachment_id, client_salt)
                    .await;
                None
            }
            DaemonServerMessage::PairHello(hello) => {
                self.process_pair_hello(hello).await?;
                None
            }
            DaemonServerMessage::ShareKeyEnded { key_share_id } => {
                let mut tx = self.context.database.begin().await?;
                sqlx::query("INSERT OR IGNORE INTO e2e_share_key_ends (key_share_id) VALUES (?)")
                    .bind(key_share_id.to_string())
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("DELETE FROM e2e_share_keys WHERE key_share_id = ?")
                    .bind(key_share_id.to_string())
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
                Some(DaemonMessage::ShareKeyEndedAck { key_share_id })
            }
            DaemonServerMessage::HostDelivery(delivery) => {
                let Some(keys) = &self.keys else {
                    return Ok(After::SkipReadinessCheck);
                };
                let api = ServerApi::new(self.context.config.server_url.clone())?;
                match keys.delivery(&self.key_host(&api), &delivery).await {
                    Ok(DeliveryOutcome::Accepted) => {}
                    Ok(DeliveryOutcome::Rejected) => {
                        tracing::debug!(
                            code = "sealed_delivery_invalid",
                            "Host rejected a sealed delivery"
                        );
                    }
                    Ok(DeliveryOutcome::Deferred) | Err(_) => return Ok(After::SkipReadinessCheck),
                }
                Some(DaemonMessage::HostDeliveryHandled {
                    delivery_id: delivery.id,
                })
            }
            DaemonServerMessage::AuthorizeAgentRoute {
                request_id,
                ticket_hash,
                expires_at,
                origin,
            } => Some(self.authorize_agent_route(request_id, ticket_hash, expires_at, origin)),
            DaemonServerMessage::AuthorizeTerminalRoute {
                ticket_hash,
                pane_id,
                attachment_id,
                expires_at,
            } => {
                self.context
                    .tickets
                    .authorize(ticket_hash, pane_id, attachment_id, expires_at);
                None
            }

            DaemonServerMessage::OpenFileDownload {
                request_id,
                session_id,
                range,
            } => {
                self.open_file_download(request_id, session_id, range);
                None
            }
            DaemonServerMessage::StartMaintenance {
                operation_id,
                action,
                target_version,
            } => {
                return self
                    .start_maintenance(operation_id, action, target_version)
                    .await;
            }
            DaemonServerMessage::ForceMoveAgentPane {
                request_id,
                pane_id,
            } => {
                self.force_move_agent_pane(request_id, pane_id);
                None
            }
            DaemonServerMessage::JobHook {
                request_id,
                hook_id,
                method,
                headers,
                body_base64,
                url,
            } => {
                self.job_hook(request_id, hook_id, method, headers, body_base64, url);
                None
            }
            DaemonServerMessage::PreviewState {
                request_id,
                bundle_id,
                action,
            } => {
                let db = self.context.database.clone();
                self.answer_later(async move {
                    let response = crate::preview_state::apply(&db, bundle_id, action).await;
                    if response.is_err() {
                        tracing::warn!("Could not access Host preview state");
                    }
                    DaemonMessage::PreviewStateResult {
                        request_id,
                        response: response.ok(),
                    }
                });
                None
            }

            DaemonServerMessage::CloseAgent { pane_id, .. } => {
                let db = self.context.database.clone();
                tokio::spawn(async move {
                    if crate::preview_state::forget_pane(&db, pane_id)
                        .await
                        .is_err()
                    {
                        tracing::warn!(%pane_id, "Could not clear preview address for the closed Pane");
                    }
                });
                self.queue(RuntimeCommand::CloseAgent { pane_id })?;
                None
            }
            DaemonServerMessage::ReconcileStoredState {
                terminals,
                terminal_contexts,
                agents,
                inventory_sequence,
            } => {
                // Keep control connected so an owner can confirm a key reset. An unopened
                // inventory cannot replace the one the local Hosts are already running.
                if self.keys.is_none() && (!agents.is_empty() || !terminal_contexts.is_empty()) {
                    return Ok(After::SkipReadinessCheck);
                }
                let manager = self.context.agents;
                let recovery_contexts = terminal_contexts
                    .into_iter()
                    .map(|(id, cwd)| Ok((id, manager.open_stored("pane.recoveryCwd", &cwd)?)))
                    .collect::<DaemonResult<_>>()?;
                let mut inventory = Vec::new();
                for pane in agents {
                    let cwd = manager.open_optional_title("pane.recoveryCwd", pane.recovery_cwd)?;
                    let content = manager.open_pane(pane.content)?;
                    let (provider, provider_session_id, parent_pane_id, origin) = match content {
                        stoa_domain::PaneContent::RootAgent {
                            provider,
                            provider_session_id: Some(session),
                            origin,
                        } => (provider, session, None, origin),
                        stoa_domain::PaneContent::RootAgent {
                            provider_session_id: None,
                            ..
                        } => continue,
                        stoa_domain::PaneContent::SubagentProjection {
                            provider,
                            provider_subagent_id,
                            parent_pane_id,
                        } => (provider, provider_subagent_id, Some(parent_pane_id), None),
                        _ => {
                            return Err(DaemonError::configuration(
                                "invalid Agent reconciliation structure",
                            ));
                        }
                    };
                    inventory.push(crate::agent::AgentPaneInventory {
                        pane_id: pane.pane_id,
                        provider,
                        provider_session_id,
                        parent_pane_id,
                        cwd,
                        origin,
                    });
                }
                self.queue(RuntimeCommand::ReconcileTerminals {
                    pane_ids: terminals,
                    recovery_contexts,
                    inventory_sequence,
                })?;
                self.readiness.in_flight += 1;
                self.queue(RuntimeCommand::ReconcileAgents {
                    agents: inventory,
                    inventory_sequence,
                })?;
                None
            }
            DaemonServerMessage::EnsureStoredTerminal {
                request_id,
                pane_id,
                source_pane_id,
                recovery_cwd,
                rows,
                cols,
            } => {
                let fallback_cwd = self
                    .context
                    .agents
                    .open_optional_title("pane.recoveryCwd", recovery_cwd)?;
                self.queue(RuntimeCommand::EnsureTerminal {
                    request_id,
                    pane_id,
                    source_pane_id,
                    fallback_cwd,
                    rows,
                    cols,
                })?;
                None
            }
            DaemonServerMessage::CloseTerminal {
                request_id,
                pane_id,
            } => {
                self.queue(RuntimeCommand::CloseTerminal {
                    request_id,
                    pane_id,
                })?;
                None
            }
            DaemonServerMessage::Welcome { .. } => {
                return Err(DaemonError::configuration("duplicate control welcome"));
            }
        };
        if let Some(answer) = answer {
            self.send(&answer).await?;
        }
        Ok(After::CheckReadiness)
    }

    fn key_host<'a>(&'a self, api: &'a ServerApi) -> KeyHost<'a> {
        KeyHost {
            api,
            daemon: self.context.config.daemon_id,
            credential: self.context.credential,
            database: self.context.database,
        }
    }

    fn authorize_agent_route(
        &self,
        request_id: uuid::Uuid,
        ticket_hash: String,
        expires_at: u64,
        origin: String,
    ) -> DaemonMessage {
        let accepted = self
            .context
            .direct_tickets
            .authorize(ticket_hash, expires_at, origin);
        DaemonMessage::AgentRouteAuthorized {
            request_id,
            accepted,
        }
    }

    /// Answers from a task of its own, so a slow answer holds up nothing else. The answer keeps
    /// the language of the request it answers.
    fn answer_later(&self, answer: impl Future<Output = DaemonMessage> + Send + 'static) {
        let events = self.events.clone();
        tokio::spawn(stoa_text::scope(stoa_text::current(), async move {
            let _ = events.send(RuntimeEvent::Outbound(answer.await)).await;
        }));
    }

    fn answer_protected(&self, answer: impl Future<Output = ProtectedOutput> + Send + 'static) {
        let events = self.events.clone();
        tokio::spawn(stoa_text::scope(stoa_text::current(), async move {
            let _ = events.send(RuntimeEvent::Protected(answer.await)).await;
        }));
    }

    fn force_move_agent_pane(&self, request_id: uuid::Uuid, pane_id: PaneId) {
        let agents = Arc::clone(self.context.agents);
        let terminals = Arc::clone(self.context.terminals);
        self.answer_later(async move {
            match agents.force_move_pane(pane_id).await {
                Ok(()) => DaemonMessage::ForceMoveAgentPaneResult {
                    request_id,
                    ok: true,
                    failure: None,
                },
                Err(error) => DaemonMessage::ForceMoveAgentPaneResult {
                    request_id,
                    ok: false,
                    failure: Some(stoa_protocol::HostControlFailure {
                        code: stoa_protocol::HostControlErrorCode::ForceMoveFailed,
                        detail: seal_control_error(&terminals, request_id, &error),
                    }),
                },
            }
        });
    }

    fn job_hook(
        &self,
        request_id: uuid::Uuid,
        hook_id: String,
        method: String,
        headers: std::collections::BTreeMap<String, String>,
        body_base64: String,
        url: String,
    ) {
        let jobs = Arc::clone(self.context.jobs);
        self.answer_later(async move {
            let (status, body) = jobs
                .handle_webhook(&hook_id, &method, headers, &body_base64, &url)
                .await;
            DaemonMessage::JobHookResult {
                request_id,
                status,
                body,
            }
        });
    }

    fn host_jobs(&self, request_id: uuid::Uuid, action: HostJobsAction) {
        let jobs = Arc::clone(self.context.jobs);
        self.answer_protected(async move {
            let (response, error) = match jobs.handle_host_jobs(action).await {
                Ok(response) => (Some(Box::new(response)), None),
                Err(error) => (None, Some(error.user_message())),
            };
            ProtectedOutput::HostJobsResult {
                request_id,
                response,
                error,
            }
        });
    }

    fn conversation(
        &self,
        request_id: uuid::Uuid,
        bundle_id: uuid::Uuid,
        device_id: Option<uuid::Uuid>,
        action: stoa_protocol::ConversationAction,
    ) {
        let agents = Arc::clone(self.context.agents);
        self.answer_protected(async move {
            let (state, error) = match agents.conversation(bundle_id, device_id, action).await {
                Ok(state) => (Some(Box::new(state)), None),
                Err(error) => (None, Some(error.user_message())),
            };
            ProtectedOutput::ConversationResult {
                request_id,
                state,
                error,
            }
        });
    }

    fn search_agents(&self, request_id: uuid::Uuid, query: String) {
        let agents = Arc::clone(self.context.agents);
        self.answer_protected(async move {
            let result = agents.search_conversations(query).await;
            ProtectedOutput::AgentSearchResult { request_id, result }
        });
    }

    fn host_agents(&self, request_id: uuid::Uuid, action: HostAgentsAction) {
        let agents = Arc::clone(self.context.agents);
        self.answer_protected(async move {
            let update = match &action {
                HostAgentsAction::UpdateCli { id, expected } => {
                    Some((id.clone(), expected.clone()))
                }
                _ => None,
            };
            let (inventory, error) = match agents.host_agents(Some(action)).await {
                Ok(inventory) => {
                    // Publish the fresh report to every device even if the installer exited
                    // successfully without delivering the selected release.
                    let error = update.and_then(|(id, expected)| {
                        let installed = inventory
                            .agents
                            .iter()
                            .find(|agent| agent.id == id)
                            .and_then(|agent| agent.cli.as_ref()?.installed.as_deref());
                        (!cli_update_reached(&expected, installed))
                            .then(|| stoa_text::text!("daemonAgents.agents.cliMismatch"))
                    });
                    (Some(inventory), error)
                }
                Err(error) => (None, Some(error.user_message())),
            };
            ProtectedOutput::HostAgentsResult {
                request_id,
                inventory,
                error,
            }
        });
    }

    fn git_query(&self, request_id: uuid::Uuid, path: String, query: GitQuery) {
        self.answer_protected(async move {
            let result = crate::git::query(Path::new(&path), query).await;
            ProtectedOutput::GitResult { request_id, result }
        });
    }

    /// The download streams on a socket of its own.
    fn open_file_download(
        &self,
        request_id: uuid::Uuid,
        session_id: uuid::Uuid,
        range: Option<ByteRange>,
    ) {
        let context = self.context;
        tokio::spawn(stoa_text::scope(
            stoa_text::current(),
            context.agents.file_downloads().serve(
                context.config.clone(),
                context.credential.to_owned(),
                context.runtime_id,
                request_id,
                session_id,
                range,
            ),
        ));
    }

    /// The answer, or why there is none, comes back on its own channel.
    fn open_terminal_web_rtc(
        &mut self,
        request_id: uuid::Uuid,
        pane_id: PaneId,
        attachment_id: uuid::Uuid,
        offer_sdp: String,
    ) {
        let web_rtc = Arc::clone(self.context.web_rtc);
        let answers = self.web_rtc_answers.clone();
        let terminals = Arc::clone(self.context.terminals);
        let (stop, cancelled) = tokio::sync::oneshot::channel();
        self.pending_offers.insert(request_id, stop);
        tokio::spawn(stoa_text::scope(stoa_text::current(), async move {
            let message = match web_rtc
                .answer(request_id, pane_id, attachment_id, &offer_sdp, async {
                    let _ = cancelled.await;
                })
                .await
            {
                Ok(None) => return,
                Ok(Some(answer_sdp)) => ProtectedOutput::TerminalWebRtcAnswer {
                    request_id,
                    answer_sdp,
                },
                Err(error) => {
                    tracing::warn!(target: "stoa_local::process", %pane_id, %error, "WebRTC answer failed");
                    crate::telemetry::error(
                        crate::telemetry::ErrorKind::WebRtcAnswer,
                        Some(pane_id),
                    )
                    .emit();
                    ProtectedOutput::TerminalWebRtcFailure {
                        request_id,
                        code: stoa_protocol::TerminalControlError::WebrtcFailed,
                        detail: seal_control_error(&terminals, request_id, &error),
                    }
                }
            };
            let _ = answers.send((request_id, message)).await;
        }));
    }

    async fn send_maintenance(&mut self, progress: maintenance::Progress) -> DaemonResult<()> {
        // One pending report per operation. A newer phase supersedes the older pending
        // phase. Receipt by report ID cannot delete a newer phase in the outbox.
        let report_id = uuid::Uuid::now_v7();
        sqlx::query(
            "INSERT INTO e2e_maintenance_reports (operation_id, report_id, progress, created_at)
             VALUES (?, ?, ?, unixepoch()) ON CONFLICT(operation_id) DO UPDATE SET
             report_id = excluded.report_id, progress = excluded.progress,
             created_at = excluded.created_at",
        )
        .bind(progress.operation_id.to_string())
        .bind(report_id.to_string())
        .bind(serde_json::to_string(&progress)?)
        .execute(self.context.database)
        .await?;
        self.write_maintenance(progress, Some(report_id)).await
    }

    async fn write_maintenance(
        &mut self,
        progress: maintenance::Progress,
        report_id: Option<uuid::Uuid>,
    ) -> DaemonResult<()> {
        let relay = self.context.terminals.relay_key();
        // Keep the report durable until rotation gives it a valid active key. With a lost
        // key file, an upgrade can still report its typed status without content.
        if report_id.is_some() && relay.rotating {
            return Ok(());
        }
        let sealed_detail = match (progress.detail, relay.active) {
            (Some(detail), Some((generation, key))) if !relay.rotating => Some(
                crate::e2e::seal_value(
                    &key,
                    self.context.config.daemon_id,
                    generation,
                    "maintenance.detail",
                    &serde_json::json!({
                        "operationId": progress.operation_id, "localized": detail,
                    }),
                )
                .map_err(|error| DaemonError::configuration(error.to_string()))?,
            ),
            _ => None,
        };
        self.send(&DaemonMessage::MaintenanceProgress {
            operation_id: progress.operation_id,
            report_id,
            action: progress.action,
            state: progress.state,
            phase: progress.phase,
            error_code: progress.error_code,
            sealed_detail,
        })
        .await
    }

    async fn retry_maintenance_reports(&mut self) -> DaemonResult<()> {
        if self.context.terminals.relay_key().rotating {
            return Ok(());
        }
        sqlx::query("DELETE FROM e2e_maintenance_reports WHERE created_at <= unixepoch() - 3600")
            .execute(self.context.database)
            .await?;
        let reports: Vec<(String, String)> = sqlx::query_as(
            "SELECT report_id, progress FROM e2e_maintenance_reports ORDER BY report_id LIMIT 16",
        )
        .fetch_all(self.context.database)
        .await?;
        for (id, progress) in reports {
            let id = id
                .parse()
                .map_err(|_| DaemonError::configuration("invalid maintenance report ID"))?;
            self.write_maintenance(serde_json::from_str(&progress)?, Some(id))
                .await?;
        }
        Ok(())
    }

    /// Reports the request's progress before an accepted operation starts.
    async fn start_maintenance(
        &mut self,
        operation_id: uuid::Uuid,
        action: DaemonMaintenanceAction,
        target_version: Option<String>,
    ) -> DaemonResult<After> {
        match self
            .maintenance
            .answer(operation_id, action, target_version)
        {
            MaintenanceAnswer::Refused(progress) => {
                self.send_maintenance(progress).await?;
                // A refusal is answered alone; readiness waits for the next event.
                Ok(After::SkipReadinessCheck)
            }
            MaintenanceAnswer::Accepted(progress, operation) => {
                self.send_maintenance(progress).await?;
                self.maintenance
                    .run(self.context.paths, Arc::clone(self.context.jobs), operation);
                Ok(After::CheckReadiness)
            }
        }
    }

    fn queue(&self, command: RuntimeCommand) -> DaemonResult<()> {
        self.commands
            .try_send(command)
            .map_err(|_| DaemonError::configuration("runtime command queue full"))
    }

    async fn runtime_event(&mut self, event: RuntimeEvent) -> DaemonResult<()> {
        match event {
            RuntimeEvent::Outbound(message) => self.send(&message).await?,
            RuntimeEvent::Protected(message) => self.send_protected(&message).await?,
            RuntimeEvent::BackgroundTasks(clear) => {
                let purpose = "runtime.backgroundTasks";
                self.runtime_reports.insert(purpose, clear.clone());
                self.send_runtime_report(purpose, &clear, None, None)
                    .await?;
            }

            RuntimeEvent::TerminalsReconciled(result) => {
                result?;
                self.readiness.terminals_reconciled = true;
            }
            RuntimeEvent::AgentsReconciled => {
                self.readiness.in_flight = self.readiness.in_flight.saturating_sub(1);
                self.readiness.agents_reconciled = true;
            }
        }
        Ok(())
    }

    /// Retries recovering Panes and checks recorded blockers, after reconciliation.
    async fn check_recovery(&mut self) -> DaemonResult<()> {
        let pending = self.context.agents.recovery_pending_count().await;
        write_recovery_status(
            self.context.paths,
            self.context.config,
            self.readiness.ready,
            pending,
        )?;
        if self.readiness.in_flight == 0
            && self.recovery.is_empty()
            && (pending > 0 || self.context.agents.has_recovery_tick_work().await)
        {
            let agents = Arc::clone(self.context.agents);
            self.recovery
                .spawn(async move { agents.retry_recovery().await });
        }
        Ok(())
    }

    async fn process_pair_hello(
        &mut self,
        pending: stoa_protocol::PendingPairHello,
    ) -> DaemonResult<()> {
        let same_pair = |other: &stoa_protocol::PendingPairHello| {
            other.hello.invite_id == pending.hello.invite_id
                && other.hello.device_id == pending.hello.device_id
        };
        if self
            .pending_pairings
            .iter()
            .any(|other| same_pair(other) && other.removal_revision > pending.removal_revision)
        {
            return Ok(());
        }
        // A kept hello is tried again every second; it is logged when first kept.
        let kept_before = self.pending_pairings.iter().any(same_pair);
        self.pending_pairings.retain(|other| !same_pair(other));
        if pending.expires_at <= unix_time() {
            return Ok(());
        }
        let hello = &pending.hello;
        let response = match &self.keys {
            Some(keys) => {
                let api = ServerApi::new(self.context.config.server_url.clone())?;
                keys.accept(&self.key_host(&api), &pending).await
            }
            None => Ok(PairOutcome::AwaitingKey),
        };
        let device_id = hello.device_id;
        let result = match response {
            Ok(PairOutcome::Accepted(accept)) => {
                tracing::info!(%device_id, "Answering a pairing hello with PairAccept");
                DaemonMessage::PairAccept(accept)
            }
            Ok(PairOutcome::Rejected) => {
                tracing::info!(%device_id, "Rejecting a pairing hello");
                DaemonMessage::PairRejected {
                    invite_id: hello.invite_id,
                    device_id: hello.device_id,
                }
            }
            outcome @ (Ok(PairOutcome::AwaitingKey) | Err(_)) => {
                // A durable invite-key delivery can arrive after its hello. Let the
                // Server keep the hello until a definitive answer or its original expiry.
                if !kept_before {
                    match outcome {
                        Err(error) => tracing::info!(
                            %device_id,
                            %error,
                            "Keeping a pairing hello after a failed answer"
                        ),
                        _ => tracing::info!(
                            %device_id,
                            "Keeping a pairing hello until its key is ready"
                        ),
                    }
                }
                self.pending_pairings.push_back(pending);
                return Ok(());
            }
        };
        self.send(&result).await
    }

    async fn check_key_reset(&mut self) -> DaemonResult<bool> {
        if !crate::e2e::keys::reset_pending(self.context.paths) {
            return Ok(false);
        }
        let spinning = crate::terminal::TerminalRelayKey {
            active: None,
            rotating: true,
        };
        self.context.terminals.stop_member_relay(spinning).await;
        self.context.agents.set_relay_key(spinning);
        self.context.agents.set_stored_keys(Default::default());
        self.context.direct_tickets.revoke();
        self.keys = None;
        let api = ServerApi::new(self.context.config.server_url.clone())?;
        let host = self.key_host(&api);
        if crate::e2e::keys::recover_reset(&host, self.context.paths).await? {
            return Ok(true);
        }
        self.keys = HostKeys::establish(&host, self.context.paths).await?;
        let key = self
            .keys
            .as_ref()
            .map(HostKeys::relay_key)
            .unwrap_or_default();
        self.context.terminals.set_relay_key(key);
        self.context.agents.set_relay_key(key);
        if self.keys.is_none() {
            self.send(&DaemonMessage::KeysMissing).await?;
        }
        Ok(false)
    }

    async fn heartbeat(&mut self) -> DaemonResult<()> {
        self.retry_maintenance_reports().await?;
        self.check_key_reset().await?;
        self.liveness.send(&mut self.socket).await?;
        let pending = self.context.agents.recovery_pending_count().await;
        write_recovery_status(
            self.context.paths,
            self.context.config,
            self.readiness.ready,
            pending,
        )?;
        crate::telemetry::event("daemon.recovery_health")
            .value("pending", pending as f64)
            .emit();
        self.context
            .agents
            .record_recovery_state(if self.readiness.ready && pending == 0 {
                "ready"
            } else {
                "recovering"
            })
            .await;
        Ok(())
    }

    /// Before the OS sleeps: closes the relays and direct routes, telling the Server.
    async fn sleep(&mut self, change: &crate::power::Change) -> DaemonResult<()> {
        self.context.relays.enable(false);
        self.context.direct_tickets.revoke();
        let _ = tokio::time::timeout(
            Duration::from_millis(150),
            self.socket
                .send(json_message(&DaemonMessage::PowerState { sleeping: true })?),
        )
        .await;
        change.acknowledge();
        write_status(
            self.context.paths,
            self.context.config,
            false,
            Some("sleeping".into()),
        )?;
        crate::telemetry::event("daemon.power")
            .attr("state", "sleeping")
            .emit();
        Ok(())
    }

    async fn report_readiness(&mut self) -> DaemonResult<()> {
        if !self.readiness.reconciled() || self.readiness.in_flight != 0 {
            return Ok(());
        }
        // Ready describes usable control/routes, not the success of every Pane.
        let pending = self.context.agents.recovery_pending_count().await;
        if self.readiness.reported != Some(pending) {
            self.send(&DaemonMessage::Ready {
                protocol_major: PROTOCOL_MAJOR,
                recovery_pending: u32::try_from(pending).unwrap_or(u32::MAX),
            })
            .await?;
            self.readiness.ready = true;
            self.readiness.reported = Some(pending);
            write_recovery_status(self.context.paths, self.context.config, true, pending)?;
            tracing::info!(daemon_id = %self.context.config.daemon_id, pending, "control connection ready");
        }
        Ok(())
    }
}

const TERMINAL_COMMANDS_INTERVAL: Duration = Duration::from_secs(2);
const HOST_AGENTS_RETRY_INTERVAL: Duration = Duration::from_secs(30);

/// Where a new Pane beside `source_pane_id` opens: the source Agent's or Terminal's live
/// directory, then `fallback_cwd`, then home, the same order a split Terminal starts in.
async fn resolve_pane_directory(
    terminals: &TerminalManager,
    agents: &AgentManager,
    source_pane_id: Option<PaneId>,
    fallback_cwd: Option<String>,
    repository: bool,
) -> Result<String, (stoa_protocol::HostControlErrorCode, DaemonError)> {
    use stoa_protocol::HostControlErrorCode;
    let mut cwd = None;
    if let Some(source) = source_pane_id {
        cwd = agents.cwd(source).await;
        if cwd.is_none() {
            cwd = terminals
                .recovery_contexts(vec![source])
                .await
                .remove(&source)
                .map(PathBuf::from);
        }
    }
    let Some(cwd) = cwd
        .or_else(|| fallback_cwd.map(PathBuf::from))
        .filter(|path| path.is_dir())
        .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
    else {
        return Err((
            HostControlErrorCode::PaneDirectoryUnavailable,
            DaemonError::said(stoa_protocol::agent_text!("daemon.pane.directoryNotFound")),
        ));
    };
    if !repository {
        return Ok(cwd.to_string_lossy().into_owned());
    }
    crate::git::repository(&cwd).await.map_err(|error| {
        tracing::debug!(target: "stoa_local::process", %error, cwd = %cwd.display(), "No Git repository for a new Pane");
        (
            HostControlErrorCode::GitRepositoryMissing,
            DaemonError::said(stoa_protocol::agent_text!(
                "daemon.pane.gitRepositoryNotFound",
                path = cwd.display()
            )),
        )
    })
}

async fn prepare_stored_pane(
    agents: &AgentManager,
    terminals: &TerminalManager,
    source: PaneId,
    destination: PaneId,
    target: stoa_protocol::PaneCreateContent,
) -> DaemonResult<stoa_protocol::StoredPaneContent> {
    use stoa_domain::PaneContent;
    use stoa_protocol::PaneCreateContent;
    let (generation, key) = terminals
        .relay_key()
        .active
        .ok_or_else(|| DaemonError::configuration("Host key unavailable for new Pane"))?;
    let content = match target {
        PaneCreateContent::Terminal => PaneContent::Terminal,
        PaneCreateContent::HostPreview { url } => PaneContent::Browser {
            url: if url == "about:blank" {
                url
            } else {
                stoa_protocol::parse_preview_loopback(&url)
                    .map_err(DaemonError::configuration)?
                    .2
            },
            host_preview: true,
        },
        PaneCreateContent::Git | PaneCreateContent::AgentDraft { .. } => {
            let fallback = agents
                .terminal_source_directory(source)
                .await
                .map(|path| path.to_string_lossy().into_owned());
            let repository = matches!(target, PaneCreateContent::Git);
            let path =
                resolve_pane_directory(terminals, agents, Some(source), fallback, repository)
                    .await
                    .map_err(|(_, error)| error)?;
            match target {
                PaneCreateContent::Git => PaneContent::Git { path },
                PaneCreateContent::AgentDraft { provider } => {
                    if provider.len() > 64
                        || !provider
                            .bytes()
                            .next()
                            .is_some_and(|byte| byte.is_ascii_lowercase())
                        || provider.bytes().any(|byte| {
                            !(byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
                        })
                    {
                        return Err(DaemonError::said(stoa_protocol::agent_text!(
                            "daemon.pane.unknownProvider"
                        )));
                    }
                    PaneContent::Work {
                        source_pane_id: source,
                        provider,
                        cwd: path,
                        target: serde_json::json!({"kind":"draft","draftId":destination,"attachments":[],"newAgent":true}),
                    }
                }
                _ => unreachable!("directory target is Git or a draft"),
            }
        }
    };
    crate::e2e::stored_pane::seal_pane(&key, agents.relay_daemon_id(), generation, &content)
        .map_err(|error| DaemonError::configuration(error.to_string()))
}

fn cli_update_reached(expected: &stoa_protocol::HostCli, installed: Option<&str>) -> bool {
    let parse = |value: &str| semver::Version::parse(value).ok();
    let Some((actual, target)) = installed
        .and_then(parse)
        .zip(expected.latest.as_deref().and_then(parse))
    else {
        return false;
    };
    // npm installs an exact version. Native and Homebrew updaters can see a newer
    // stable release between the preflight check and the install.
    actual.pre.is_empty()
        && match actual.cmp_precedence(&target) {
            std::cmp::Ordering::Equal => true,
            std::cmp::Ordering::Greater => {
                matches!(expected.updater.as_deref(), Some("CLI" | "Homebrew"))
            }
            std::cmp::Ordering::Less => false,
        }
}

/// Reports the Host's agents once the Agent Host can answer; an Agent Host that is starting or
/// waiting to be replaced is asked again later. Later changes arrive with settings results.
async fn report_host_agents(
    agents: Arc<AgentManager>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
    retry: Duration,
) {
    loop {
        match agents.host_agents(None).await {
            Ok(inventory) => {
                let _ = events
                    .send(RuntimeEvent::Protected(ProtectedOutput::HostAgents {
                        inventory,
                    }))
                    .await;
                return;
            }
            Err(error) => tracing::debug!(%error, "Host agents are not available yet"),
        }
        tokio::time::sleep(retry).await;
    }
}

/// Forwards each person's conversation changes to the Server, which routes them to their devices.
/// Changes made while no Server is connected are not replayed: a device reads the conversation
/// again when it reconnects.
async fn report_conversations(
    mut changes: tokio::sync::broadcast::Receiver<ProtectedOutput>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
) {
    loop {
        match changes.recv().await {
            Ok(message) => {
                if events.send(RuntimeEvent::Protected(message)).await.is_err() {
                    return;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                tracing::debug!(skipped, "Conversation changes were dropped");
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// Reports the Host's job summary on connect and whenever job definitions or run states change.
async fn report_host_jobs(
    jobs: Arc<crate::jobs::JobService>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
) {
    jobs.reload_from_disk().await;
    let mut changes = jobs.subscribe_changes();
    let mut reported = None;
    loop {
        let _ = *changes.borrow_and_update();
        match jobs.host_jobs_summary().await {
            Ok(summary) if reported.as_ref() != Some(&summary) => {
                if events
                    .send(RuntimeEvent::Outbound(DaemonMessage::HostJobsSummary {
                        summary: summary.clone(),
                    }))
                    .await
                    .is_err()
                {
                    return;
                }
                reported = Some(summary);
            }
            Ok(_) => {}
            Err(error) => tracing::debug!(%error, "Host job summary failed"),
        }
        if changes.changed().await.is_err() {
            return;
        }
    }
}

/// Reports the Hosts whenever what an Agent Host update waits for changes. The first report
/// covers a change between `Hello` and this task.
async fn report_host_versions(
    paths: Paths,
    daemon_id: stoa_domain::DaemonId,
    automatic_agent_host: bool,
    agents: Arc<AgentManager>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
) {
    let mut waiting = agents.watch_host_update_wait();
    loop {
        let current = waiting.borrow_and_update().clone();
        let hosts = crate::host_upgrade::observe(
            &paths,
            &agents.current_host_endpoint(),
            daemon_id,
            automatic_agent_host,
            current,
        )
        .await;
        if events
            .send(RuntimeEvent::Outbound(DaemonMessage::HostVersions {
                hosts,
            }))
            .await
            .is_err()
            || waiting.changed().await.is_err()
        {
            return;
        }
    }
}

/// Reports the Agent background tasks when the connection starts and on each change.
async fn report_background_tasks(
    agents: Arc<AgentManager>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
) {
    let mut changes = agents.background_changes();
    let mut reported = None;
    loop {
        changes.mark_unchanged();
        let current = agents.relay_background_tasks().await;
        if reported.as_ref() != Some(&current) {
            let Ok(clear) = serde_json::to_value(&current) else {
                return;
            };
            if events
                .send(RuntimeEvent::BackgroundTasks(clear))
                .await
                .is_err()
            {
                return;
            }
            reported = Some(current);
        }
        if changes.changed().await.is_err() {
            return;
        }
    }
}

/// Reports each change in Terminal foreground commands. The first report is sent even when empty
/// so a new connection replaces whatever the Server kept from an earlier one.
async fn report_terminal_commands(
    terminals: Arc<TerminalManager>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
    period: Duration,
) {
    let mut interval = tokio::time::interval(period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut reported = None;
    loop {
        interval.tick().await;
        let current = terminals.foreground_commands().await.unwrap_or_default();
        if reported.as_ref() == Some(&current) {
            continue;
        }
        let commands = current
            .iter()
            .filter_map(|(pane_id, command)| {
                let bounded: String = command
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(stoa_protocol::TERMINAL_COMMAND_MAX_CHARS)
                    .collect();
                let command = bounded.trim();
                (!command.is_empty()).then(|| TerminalCommand {
                    pane_id: *pane_id,
                    command: command.to_owned(),
                })
            })
            .collect();
        let message = RuntimeEvent::Protected(ProtectedOutput::TerminalCommands { commands });
        if events.send(message).await.is_err() {
            return;
        }
        reported = Some(current);
    }
}

/// Reports each change in Terminal working directories, home written as `~`. Like the commands,
/// the first report is sent even when empty.
async fn report_terminal_directories(
    terminals: Arc<TerminalManager>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
    period: Duration,
    home: Option<std::path::PathBuf>,
) {
    let mut interval = tokio::time::interval(period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut reported = None;
    loop {
        interval.tick().await;
        // A failed read keeps the last report rather than clearing every title.
        let Ok(current) = terminals.current_directories().await else {
            continue;
        };
        if reported.as_ref() == Some(&current) {
            continue;
        }
        let directories = current
            .iter()
            .filter_map(|(pane_id, path)| {
                let directory = home_relative(std::path::Path::new(path), home.as_deref());
                (!directory.trim().is_empty()
                    && !directory.chars().any(char::is_control)
                    && directory.chars().count() <= stoa_protocol::TERMINAL_DIRECTORY_MAX_CHARS)
                    .then_some(TerminalDirectory {
                        pane_id: *pane_id,
                        directory,
                    })
            })
            .collect();
        let message = RuntimeEvent::Protected(ProtectedOutput::TerminalDirectories { directories });
        if events.send(message).await.is_err() {
            return;
        }
        reported = Some(current);
    }
}

/// `path` with the home directory written as `~`, as shell prompts show it.
fn home_relative(path: &std::path::Path, home: Option<&std::path::Path>) -> String {
    let Some(rest) = home.and_then(|home| path.strip_prefix(home).ok()) else {
        return path.to_string_lossy().into_owned();
    };
    if rest.as_os_str().is_empty() {
        "~".into()
    } else {
        std::path::Path::new("~")
            .join(rest)
            .to_string_lossy()
            .into_owned()
    }
}

struct ControlSocket(
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
);
impl ControlSocket {
    async fn send(&mut self, message: Message) -> DaemonResult<()> {
        tokio::time::timeout(Duration::from_secs(5), self.0.send(message))
            .await
            .map_err(|_| DaemonError::configuration("control write timed out"))??;
        Ok(())
    }
    async fn next(&mut self) -> Option<Result<Message, tokio_tungstenite::tungstenite::Error>> {
        self.0.next().await
    }
}

fn rpc_error_payload(request_id: uuid::Uuid, error: &DaemonError) -> serde_json::Value {
    serde_json::json!({"requestId": request_id, "error": error.user_message()})
}

fn seal_control_error(
    terminals: &TerminalManager,
    request_id: uuid::Uuid,
    error: &DaemonError,
) -> Option<stoa_protocol::Sealed> {
    let relay = terminals.relay_key();
    let (generation, key) = relay.active.filter(|_| !relay.rotating)?;
    crate::e2e::seal_value(
        &key,
        terminals.relay_daemon_id(),
        generation,
        "rpc.error",
        &serde_json::json!({"requestId": request_id, "message": error.user_message()}),
    )
    .ok()
}

fn terminal_error(
    terminals: &TerminalManager,
    pane_id: PaneId,
    request_id: uuid::Uuid,
    code: stoa_protocol::TerminalControlError,
    error: &DaemonError,
) -> DaemonMessage {
    DaemonMessage::TerminalError {
        request_id: Some(request_id),
        pane_id,
        code,
        detail: seal_control_error(terminals, request_id, error),
    }
}

/// Internal RPC results and reports. Only their sealed representation enters control.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum ProtectedOutput {
    GitResult {
        request_id: uuid::Uuid,
        result: stoa_protocol::GitResult,
    },
    HostAgentsResult {
        request_id: uuid::Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        inventory: Option<stoa_protocol::HostAgentInventory>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    HostJobsResult {
        request_id: uuid::Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        response: Option<Box<stoa_protocol::HostJobsResponse>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    AgentServersResult {
        request_id: uuid::Uuid,
        ports: Option<std::collections::BTreeMap<PaneId, std::collections::BTreeSet<u16>>>,
        error: Option<String>,
    },
    AgentSearchResult {
        request_id: uuid::Uuid,
        result: stoa_protocol::AgentSearchResult,
    },
    ConversationResult {
        request_id: uuid::Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<Box<stoa_protocol::ConversationState>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    ConversationEvent {
        bundle_id: uuid::Uuid,
        /// Only this device of the person, when set.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_id: Option<uuid::Uuid>,
        event: stoa_protocol::ConversationEvent,
    },
    TerminalWebRtcAnswer {
        request_id: uuid::Uuid,
        answer_sdp: String,
    },
    TerminalCommands {
        commands: Vec<TerminalCommand>,
    },
    TerminalDirectories {
        directories: Vec<TerminalDirectory>,
    },
    HostAgents {
        inventory: stoa_protocol::HostAgentInventory,
    },
    TerminalWebRtcFailure {
        request_id: uuid::Uuid,
        code: stoa_protocol::TerminalControlError,
        detail: Option<stoa_protocol::Sealed>,
    },
    ConversationPaneRequest {
        bundle_id: uuid::Uuid,
        pane_id: PaneId,
    },
}

enum RuntimeEvent {
    Outbound(DaemonMessage),
    Protected(ProtectedOutput),
    BackgroundTasks(serde_json::Value),
    TerminalsReconciled(DaemonResult<()>),
    AgentsReconciled,
}

/// A sealed Host request once opened: the fields the device sealed, with the request kind as its
/// `type` and the Server's `bundleId` and `deviceId` added.
#[derive(Deserialize)]
#[cfg_attr(test, derive(Serialize))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum SealedCommand {
    AgentServers {
        request_id: uuid::Uuid,
    },
    /// Looks for the query's words in the open Agent conversations.
    SearchAgents {
        request_id: uuid::Uuid,
        query: String,
    },
    /// Applies a settings action to the Host's agents.
    HostAgents {
        request_id: uuid::Uuid,
        action: HostAgentsAction,
    },
    GitQuery {
        request_id: uuid::Uuid,
        path: String,
        query: GitQuery,
    },
    OpenTerminalWebRtc {
        request_id: uuid::Uuid,
        pane_id: PaneId,
        attachment_id: uuid::Uuid,
        offer_sdp: String,
    },
    /// Queries or acts on the Host's jobs from the status board.
    HostJobs {
        request_id: uuid::Uuid,
        action: HostJobsAction,
    },
    /// Acts on one person's Stoa conversation.
    Conversation {
        request_id: uuid::Uuid,
        /// The person (access bundle) whose conversation this is.
        bundle_id: uuid::Uuid,
        /// The device that asked.
        #[serde(default)]
        device_id: Option<uuid::Uuid>,
        action: stoa_protocol::ConversationAction,
    },
}

/// Terminal and Agent work the control connection hands to the runtime worker.
enum RuntimeCommand {
    EnsureTerminal {
        request_id: uuid::Uuid,
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        fallback_cwd: Option<String>,
        rows: u16,
        cols: u16,
    },
    CloseTerminal {
        request_id: uuid::Uuid,
        pane_id: PaneId,
    },
    CloseAgent {
        pane_id: PaneId,
    },
    /// The Terminals of the Server's stored layout, with their recovery directories.
    ReconcileTerminals {
        pane_ids: Vec<PaneId>,
        recovery_contexts: std::collections::BTreeMap<PaneId, String>,
        /// The Server's latest change sequence when it read the layout. It only grows, so a
        /// lower value than one the Daemon saw before means an older database answered.
        inventory_sequence: stoa_domain::GlobalSequence,
    },
    /// The Agent Panes of the Server's stored layout.
    ReconcileAgents {
        agents: Vec<crate::agent::AgentPaneInventory>,
        inventory_sequence: stoa_domain::GlobalSequence,
    },
}

/// Starts the worker that runs queued commands in order and reports their outcomes on `events`.
fn spawn_runtime_worker(
    terminals: Arc<TerminalManager>,
    agents: Arc<AgentManager>,
    guard: Arc<crate::reconcile_guard::ReconcileGuard>,
    events: tokio::sync::mpsc::Sender<RuntimeEvent>,
) -> (tokio::sync::mpsc::Sender<RuntimeCommand>, AbortTask<()>) {
    let (commands, mut queue) = tokio::sync::mpsc::channel::<RuntimeCommand>(64);
    let worker = AbortTask(tokio::spawn(async move {
        while let Some(command) = queue.recv().await {
            if let Some(event) = apply(&terminals, &agents, &guard, command).await
                && events.send(event).await.is_err()
            {
                break;
            }
        }
    }));
    (commands, worker)
}

/// Applies a command queued for the runtime worker and returns what it reports back.
async fn apply(
    terminals: &TerminalManager,
    agents: &Arc<AgentManager>,
    guard: &crate::reconcile_guard::ReconcileGuard,
    command: RuntimeCommand,
) -> Option<RuntimeEvent> {
    match command {
        RuntimeCommand::EnsureTerminal {
            request_id,
            pane_id,
            source_pane_id,
            fallback_cwd,
            rows,
            cols,
        } => {
            let fallback_cwd = match source_pane_id {
                Some(source_pane_id) => agents.terminal_source_directory(source_pane_id).await,
                None => None,
            }
            .or_else(|| fallback_cwd.map(std::path::PathBuf::from));
            let message = match terminals
                .ensure_with_fallback_cwd(pane_id, source_pane_id, fallback_cwd, rows, cols)
                .await
            {
                Ok(generation_id) => DaemonMessage::TerminalReady {
                    request_id,
                    pane_id,
                    generation_id,
                },
                Err(error) => terminal_error(
                    terminals,
                    pane_id,
                    request_id,
                    stoa_protocol::TerminalControlError::PtySpawnFailed,
                    &error,
                ),
            };
            Some(RuntimeEvent::Outbound(message))
        }
        RuntimeCommand::CloseTerminal {
            request_id,
            pane_id,
        } => terminals.close(pane_id).await.err().map(|error| {
            RuntimeEvent::Outbound(terminal_error(
                terminals,
                pane_id,
                request_id,
                stoa_protocol::TerminalControlError::PtyCloseFailed,
                &error,
            ))
        }),
        RuntimeCommand::CloseAgent { pane_id } => {
            agents.close(pane_id).await;
            None
        }
        RuntimeCommand::ReconcileTerminals {
            mut pane_ids,
            recovery_contexts,
            inventory_sequence,
        } => {
            terminals.prepare_recovery(recovery_contexts).await;
            // An outdated Terminal Host keeps its PTYs and serves nothing until it is replaced,
            // as an incompatible Agent Host does; readiness does not wait for it.
            match terminals.host_outdated().await {
                Ok(true) => {
                    tracing::warn!(
                        "the Terminal Host is outdated; its Terminals wait for its replacement"
                    );
                    return Some(RuntimeEvent::TerminalsReconciled(Ok(())));
                }
                Ok(false) => {}
                Err(error) => return Some(RuntimeEvent::TerminalsReconciled(Err(error))),
            }
            let running = match terminals.reconcile_inventory().await {
                Ok(running) => running,
                Err(error) => return Some(RuntimeEvent::TerminalsReconciled(Err(error))),
            };
            let desired = pane_ids.iter().copied().collect();
            let keep = guard
                .review(
                    RuntimeKind::Terminal,
                    &desired,
                    &running,
                    inventory_sequence,
                )
                .await;
            pane_ids.extend(keep);
            Some(RuntimeEvent::TerminalsReconciled(
                terminals.reconcile(&pane_ids).await,
            ))
        }
        RuntimeCommand::ReconcileAgents {
            agents: inventory,
            inventory_sequence,
        } => {
            let desired = inventory.iter().map(|agent| agent.pane_id).collect();
            let keep = guard
                .review(
                    RuntimeKind::Agent,
                    &desired,
                    &RuntimeInventory::Inferred(agents.known_panes().await),
                    inventory_sequence,
                )
                .await;
            agents.apply_inventory(inventory, &keep).await;
            Some(RuntimeEvent::AgentsReconciled)
        }
    }
}

use stoa_transport::AbortTask;

use crate::reconcile_guard::{RuntimeInventory, RuntimeKind};

fn control_url(config: &DaemonConfig, runtime_id: uuid::Uuid) -> DaemonResult<url::Url> {
    let mut url = config
        .server_url
        .join(&format!("ws/daemon/{}", config.daemon_id))?;
    match url.scheme() {
        "https" => url
            .set_scheme("wss")
            .expect("known URL scheme is replaceable"),
        "http" => url
            .set_scheme("ws")
            .expect("known URL scheme is replaceable"),
        _ => {
            return Err(DaemonError::configuration("unsupported server URL scheme"));
        }
    }
    add_runtime_id(url, runtime_id)
}

pub(crate) fn download_url(
    config: &DaemonConfig,
    runtime_id: uuid::Uuid,
    request_id: uuid::Uuid,
) -> DaemonResult<url::Url> {
    let mut url = config.server_url.join(&format!(
        "ws/daemon/{}/downloads/{request_id}",
        config.daemon_id
    ))?;
    match url.scheme() {
        "https" => url
            .set_scheme("wss")
            .expect("known URL scheme is replaceable"),
        "http" => url
            .set_scheme("ws")
            .expect("known URL scheme is replaceable"),
        _ => return Err(DaemonError::configuration("unsupported server URL scheme")),
    }
    add_runtime_id(url, runtime_id)
}

pub(crate) fn add_runtime_id(mut url: url::Url, runtime_id: uuid::Uuid) -> DaemonResult<url::Url> {
    url.query_pairs_mut()
        .append_pair("runtimeId", &runtime_id.to_string());
    Ok(url)
}

fn json_message<T: Serialize>(value: &T) -> DaemonResult<Message> {
    Ok(Message::Text(serde_json::to_string(value)?.into()))
}

fn parse_server_message(message: Message) -> DaemonResult<DaemonServerMessage> {
    let Message::Text(text) = message else {
        return Err(DaemonError::configuration("expected text control message"));
    };
    Ok(serde_json::from_str(&text)?)
}

fn write_status(
    paths: &Paths,
    config: &DaemonConfig,
    connected: bool,
    detail: Option<String>,
) -> DaemonResult<()> {
    let value = RuntimeStatus {
        daemon_id: config.daemon_id,
        pid: std::process::id(),
        connected,
        local_ready: !matches!(detail.as_deref(), Some("starting" | "stopped")),
        recovery_pending: 0,
        updated_at: unix_time(),
        detail,
        version: Some(crate::DAEMON_VERSION.into()),
        build_commit: Some(env!("STOA_BUILD_COMMIT").into()),
    };
    atomic_write(
        &paths.status_file,
        &serde_json::to_vec_pretty(&value)?,
        false,
    )
}

fn write_recovery_status(
    paths: &Paths,
    config: &DaemonConfig,
    connected: bool,
    pending: usize,
) -> DaemonResult<()> {
    let value = RuntimeStatus {
        daemon_id: config.daemon_id,
        pid: std::process::id(),
        connected,
        local_ready: true,
        recovery_pending: pending,
        updated_at: unix_time(),
        detail: (pending > 0).then(|| format!("recovering {pending} Agent sessions")),
        version: Some(crate::DAEMON_VERSION.into()),
        build_commit: Some(env!("STOA_BUILD_COMMIT").into()),
    };
    atomic_write(
        &paths.status_file,
        &serde_json::to_vec_pretty(&value)?,
        false,
    )
}

pub fn read_status(path: &Path) -> DaemonResult<RuntimeStatus> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

pub fn unix_time() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_domain::DaemonId;

    #[cfg(unix)]
    async fn running(terminals: &TerminalManager, pane_ids: &[PaneId]) -> Vec<PaneId> {
        let contexts = terminals.recovery_contexts(pane_ids.to_vec()).await;
        pane_ids
            .iter()
            .filter(|pane_id| contexts.contains_key(pane_id))
            .copied()
            .collect()
    }

    /// A Terminal Host below the compatible generation leaves Terminals as they are and does not
    /// hold back readiness, so an upgrade finishes before the Hosts are replaced.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_outdated_terminal_host_does_not_hold_back_readiness() {
        let root = std::path::PathBuf::from(format!(
            "/tmp/stoa-outdated-terminal-host-{}",
            uuid::Uuid::now_v7().simple()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let listener =
            tokio::net::UnixListener::bind(crate::terminal_host::socket_path(&root)).unwrap();
        let serving = tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let _: serde_json::Value = crate::local_wire::read(&mut stream).await.unwrap();
                let welcome = serde_json::json!({"type":"welcome","protocol":1,
                    "foregroundCommands":false,"fileDescriptors":null,"sessions":1,
                    "exitedSessions":0,"runningPanes":[],"version":"0.2.330",
                    "generation":crate::terminal_host::COMPATIBLE_GENERATION - 1});
                crate::local_wire::write(&mut stream, &welcome)
                    .await
                    .unwrap();
            }
        });
        let pool = crate::db::test_pool().await;
        let terminals = TerminalManager::hosted(root.clone(), DaemonId::new(), pool.clone());
        let agents = AgentManager::new(
            ServerApi::new(url::Url::parse("http://127.0.0.1:9/").unwrap()).unwrap(),
            DaemonId::new(),
            "test-secret".into(),
            pool.clone(),
            root.join("uploads"),
            root.clone(),
        );
        let guard = crate::reconcile_guard::ReconcileGuard::new(pool);
        let reconciled = apply(
            &terminals,
            &agents,
            &guard,
            RuntimeCommand::ReconcileTerminals {
                pane_ids: vec![PaneId::new()],
                recovery_contexts: Default::default(),
                inventory_sequence: stoa_domain::GlobalSequence::new(1).unwrap(),
            },
        )
        .await;
        assert!(matches!(
            reconciled,
            Some(RuntimeEvent::TerminalsReconciled(Ok(())))
        ));
        serving.abort();
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A Terminal Host that accepts a connection and never answers is unavailable within the
    /// probe's bound, so it cannot hold up reconciliation.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_silent_terminal_host_is_unavailable_in_bounded_time() {
        let root = std::path::PathBuf::from(format!(
            "/tmp/stoa-silent-terminal-host-{}",
            uuid::Uuid::now_v7().simple()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let listener =
            tokio::net::UnixListener::bind(crate::terminal_host::socket_path(&root)).unwrap();
        let serving = tokio::spawn(async move {
            let mut held = Vec::new();
            loop {
                held.push(listener.accept().await.unwrap().0);
            }
        });
        let terminals =
            TerminalManager::hosted(root.clone(), DaemonId::new(), crate::db::test_pool().await);
        let probe =
            tokio::time::timeout(std::time::Duration::from_secs(5), terminals.host_outdated())
                .await
                .expect("the probe is bounded");
        assert!(probe.is_err());
        serving.abort();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_reconcile_guard_keeps_terminals_a_doubtful_list_leaves_out() {
        let temp = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "stoa-reconcile-guard-{}",
                uuid::Uuid::now_v7().simple()
            ));
        std::fs::create_dir_all(&temp).unwrap();
        let mut host = crate::terminal::tests::TerminalHostFixture::start().await;
        let terminals = host.manager();
        let agents = AgentManager::new(
            ServerApi::new(url::Url::parse("http://127.0.0.1:9/").unwrap()).unwrap(),
            DaemonId::new(),
            "test-secret".into(),
            crate::db::test_pool().await,
            temp.join("uploads"),
            temp.clone(),
        );
        let pool = crate::db::test_pool().await;
        let guard = crate::reconcile_guard::ReconcileGuard::new(pool.clone());
        let (kept, closed) = (PaneId::new(), PaneId::new());
        for pane_id in [kept, closed] {
            terminals
                .ensure_with_fallback_cwd(pane_id, None, Some(temp.clone()), 24, 80)
                .await
                .unwrap();
        }
        let list = |pane_ids: Vec<PaneId>, sequence: u64| RuntimeCommand::ReconcileTerminals {
            pane_ids,
            recovery_contexts: Default::default(),
            inventory_sequence: stoa_domain::GlobalSequence::new(sequence).unwrap(),
        };
        let both = [kept, closed];
        apply(&terminals, &agents, &guard, list(both.to_vec(), 10)).await;
        assert_eq!(running(&terminals, &both).await, both);
        // A restored, older database lists neither Terminal.
        apply(&terminals, &agents, &guard, list(Vec::new(), 5)).await;
        assert_eq!(running(&terminals, &both).await, both);
        // A held Terminal stays through a later list that still leaves it out.
        apply(&terminals, &agents, &guard, list(vec![kept], 12)).await;
        assert_eq!(running(&terminals, &both).await, both);
        // Accepting lets the next list close it, even with the restored database's sequence.
        crate::reconcile_guard::accept_next(&pool).await.unwrap();
        apply(&terminals, &agents, &guard, list(vec![kept], 3)).await;
        assert_eq!(running(&terminals, &both).await, [kept]);
        assert!(
            crate::reconcile_guard::held(&pool)
                .await
                .unwrap()
                .is_empty()
        );
        // A second doubtful list retains two shells again.
        let closed_generation = terminals
            .ensure_with_fallback_cwd(closed, None, Some(temp.clone()), 24, 80)
            .await
            .unwrap();
        let kept_generation = terminals.ensure(kept, None, 24, 80).await.unwrap();
        apply(&terminals, &agents, &guard, list(Vec::new(), 2)).await;
        assert_eq!(crate::reconcile_guard::held(&pool).await.unwrap().len(), 2);

        // End both fixture PTYs, then replace the Terminal Host and Daemon manager, keeping
        // their persisted state. Wait for the Host's exit events before replacing it.
        use stoa_protocol::{TerminalFrame, TerminalFrameKind};
        let (_, mut events) = terminals.register_route(crate::terminal::TerminalRouteTarget::All);
        for (pane_id, generation_id) in [(kept, kept_generation), (closed, closed_generation)] {
            let mut exit = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
            exit.generation_id = generation_id;
            exit.operation_id = uuid::Uuid::now_v7();
            exit.payload = b"exit\r".to_vec();
            terminals.handle(exit).await.unwrap();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut exited = std::collections::HashSet::new();
            while exited.len() < both.len() {
                let frame = events.recv().await.unwrap();
                if frame.kind == TerminalFrameKind::Exit {
                    exited.insert(frame.pane_id);
                }
            }
        })
        .await
        .expect("both fixture PTYs exited");
        drop(terminals);
        host.restart().await;
        let terminals = host.manager();
        let result = apply(&terminals, &agents, &guard, list(Vec::new(), 2)).await;
        assert!(matches!(
            result,
            Some(RuntimeEvent::TerminalsReconciled(Ok(())))
        ));
        assert!(
            crate::reconcile_guard::held(&pool)
                .await
                .unwrap()
                .is_empty(),
            "a replacement Terminal Host with no sessions cannot still be holding Panes"
        );
        std::fs::remove_dir_all(&temp).ok();
    }

    #[test]
    fn rpc_forwards_the_user_message_for_every_daemon_error_kind() {
        let io = || std::io::Error::from_raw_os_error(2);
        let request = reqwest::Client::new().get("not a URL").build().unwrap_err();
        let cases = [
            (DaemonError::AttachmentInput("Attachment is missing".into()), "Attachment is missing".into()),
            (DaemonError::configuration("Check the working directory"), "Check the working directory".into()),
            (DaemonError::HistoryUnavailable("Conversation history is missing".into()), "Conversation history is missing".into()),
            (DaemonError::AgentRecovering, "에이전트 세션에 다시 연결하는 중입니다. 잠시 후 다시 시도하세요.".into()),
            (DaemonError::remote("The provider refused the request"), "The provider refused the request".into()),
            (DaemonError::ServerResponse(stoa_protocol::ErrorResponse {
                code: "workspace_not_found".into(),
                message: "워크스페이스를 찾을 수 없습니다.".into(),
            }), "워크스페이스를 찾을 수 없습니다.".into()),
            (DaemonError::ReadinessPending, "Daemon is running; server/session recovery is still pending; the new version was retained".into()),
            (DaemonError::installation("Install the new version"), "Install the new version".into()),
            (DaemonError::Request(request), "Server 요청을 완료하지 못했습니다.".into()),
            (DaemonError::WebSocket(tokio_tungstenite::tungstenite::Error::ConnectionClosed), "연결을 완료하지 못했습니다.".into()),
            (DaemonError::Io(io()), io().to_string()),
            (DaemonError::Io(io()).during("파일을 열지 못했습니다"), format!("파일을 열지 못했습니다: {}", io())),
            (DaemonError::Json(serde_json::from_str::<String>("").unwrap_err()), "데이터를 읽지 못했습니다.".into()),
            (DaemonError::Url(url::ParseError::RelativeUrlWithoutBase), "올바른 URL이 아닙니다.".into()),
            (DaemonError::Database(sqlx::Error::PoolClosed), "로컬 데이터를 처리하지 못했습니다.".into()),
            (DaemonError::Migration(sqlx::migrate::MigrateError::VersionMissing(1)), "로컬 데이터를 처리하지 못했습니다.".into()),
        ];
        let request_id = uuid::Uuid::now_v7();
        for (error, message) in cases {
            let payload = stoa_text::sync_scope(stoa_text::Language::Ko, || {
                rpc_error_payload(request_id, &error)
            });
            assert_eq!(payload["error"], message, "{error:?}");
            assert_eq!(payload["requestId"], request_id.to_string());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn new_panes_open_in_the_source_terminal_directory_or_its_repository() {
        let temp = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("stoa-pane-directory-{}", uuid::Uuid::now_v7()));
        let repository = temp.join("repo");
        let app = repository.join("app");
        std::fs::create_dir_all(&app).unwrap();
        let status = std::process::Command::new("git")
            .args(["init", "-q"])
            .arg(&repository)
            .status()
            .unwrap();
        assert!(status.success());
        let host = crate::terminal::tests::TerminalHostFixture::start().await;
        let terminals = host.manager();
        let agents = AgentManager::new(
            ServerApi::new(url::Url::parse("http://127.0.0.1:9/").unwrap()).unwrap(),
            DaemonId::new(),
            "test-secret".into(),
            crate::db::test_pool().await,
            temp.join("uploads"),
            temp.clone(),
        );
        let source = PaneId::new();
        terminals
            .ensure_with_fallback_cwd(source, None, Some(app.clone()), 24, 80)
            .await
            .unwrap();
        let path = |value: &Path| value.to_string_lossy().into_owned();
        assert_eq!(
            resolve_pane_directory(&terminals, &agents, Some(source), None, false)
                .await
                .unwrap(),
            path(&app)
        );
        assert_eq!(
            resolve_pane_directory(&terminals, &agents, Some(source), None, true)
                .await
                .unwrap(),
            path(&repository)
        );
        // A source without a live directory uses the fallback, and a directory outside any
        // repository cannot open a Git Pane.
        let fallback = Some(temp.to_string_lossy().into_owned());
        assert_eq!(
            resolve_pane_directory(
                &terminals,
                &agents,
                Some(PaneId::new()),
                fallback.clone(),
                false
            )
            .await
            .unwrap(),
            path(&temp)
        );
        let (code, error) = stoa_text::scope(
            stoa_text::Language::Ko,
            resolve_pane_directory(&terminals, &agents, None, fallback, true),
        )
        .await
        .unwrap_err();
        assert_eq!(
            code,
            stoa_protocol::HostControlErrorCode::GitRepositoryMissing
        );
        let missing = format!("{}에서 Git 저장소를 찾지 못했습니다.", temp.display());
        assert_eq!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || error.user_message()),
            missing
        );
        let home = directories::BaseDirs::new()
            .unwrap()
            .home_dir()
            .to_path_buf();
        assert_eq!(
            resolve_pane_directory(
                &terminals,
                &agents,
                None,
                Some(temp.join("missing").to_string_lossy().into_owned()),
                false
            )
            .await
            .unwrap(),
            path(&home)
        );
        terminals.set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, AgentManager::FIXTURE_HOST_KEY)),
            rotating: false,
        });
        agents.set_fixture_host_key();
        let prepare =
            |target, new_pane| prepare_stored_pane(&agents, &terminals, source, new_pane, target);
        use stoa_domain::PaneContent;
        use stoa_protocol::PaneCreateContent;
        let git = prepare(PaneCreateContent::Git, PaneId::new())
            .await
            .unwrap();
        assert_eq!(
            agents.open_pane(git).unwrap(),
            PaneContent::Git {
                path: repository.to_string_lossy().into_owned()
            }
        );
        let outside_repo = PaneId::new();
        terminals
            .ensure_with_fallback_cwd(outside_repo, None, Some(temp.clone()), 24, 80)
            .await
            .unwrap();
        let error = stoa_text::scope(
            stoa_text::Language::Ko,
            prepare_stored_pane(
                &agents,
                &terminals,
                outside_repo,
                PaneId::new(),
                PaneCreateContent::Git,
            ),
        )
        .await
        .unwrap_err();
        // The answer is written where the request is answered, in its device's language.
        assert_eq!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || {
                rpc_error_payload(uuid::Uuid::now_v7(), &error)
            })["error"],
            missing
        );
        terminals.close(outside_repo).await.unwrap();
        let id = PaneId::new();
        let draft = prepare(
            PaneCreateContent::AgentDraft {
                provider: "grok".into(),
            },
            id,
        )
        .await
        .unwrap();
        assert_eq!(
            agents.open_pane(draft).unwrap(),
            PaneContent::Work {
                source_pane_id: source,
                provider: "grok".into(),
                cwd: app.to_string_lossy().into_owned(),
                target: serde_json::json!({"kind":"draft","draftId":id,"attachments":[],"newAgent":true}),
            }
        );
        let long = "a".repeat(65);
        for provider in [
            "",
            "acp:",
            "acp:grok",
            "Gemini",
            "1agent",
            "codex agent",
            &long,
        ] {
            assert!(
                prepare(
                    PaneCreateContent::AgentDraft {
                        provider: provider.into()
                    },
                    PaneId::new()
                )
                .await
                .is_err(),
                "{provider}"
            );
        }
        terminals.close(source).await.unwrap();
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn authorization_rejection_is_distinct_from_temporary_transport_failure() {
        for status in [401, 403] {
            let response = tokio_tungstenite::tungstenite::http::Response::builder()
                .status(status)
                .body(None)
                .unwrap();
            assert!(control_authorization_rejected(&DaemonError::WebSocket(
                tokio_tungstenite::tungstenite::Error::Http(Box::new(response))
            )));
        }
        let response = tokio_tungstenite::tungstenite::http::Response::builder()
            .status(503)
            .body(None)
            .unwrap();
        assert!(!control_authorization_rejected(&DaemonError::WebSocket(
            tokio_tungstenite::tungstenite::Error::Http(Box::new(response))
        )));
        assert!(!control_authorization_rejected(
            &DaemonError::configuration("connection lost")
        ));
    }

    #[test]
    fn control_url_uses_websocket_scheme() {
        let daemon_id = DaemonId::new();
        let runtime_id = uuid::Uuid::now_v7();
        let config = DaemonConfig {
            server_url: url::Url::parse("https://stoa.example.com/base/").unwrap(),
            daemon_id,
        };
        assert_eq!(
            control_url(&config, runtime_id).unwrap().as_str(),
            format!("wss://stoa.example.com/base/ws/daemon/{daemon_id}?runtimeId={runtime_id}")
        );
    }

    #[test]
    fn reconnects_at_the_first_interval_before_backing_off() {
        let start = tokio::time::Instant::now();
        let at = |seconds: u64| start + Duration::from_secs(seconds);
        let failed = Duration::from_millis(50);
        let mut reconnect = Reconnect::default();
        // The connection that had lasted ends; every failure in the window waits the same.
        assert_eq!(
            reconnect.next(STABLE_CONNECTION_WINDOW, at(0)),
            INITIAL_RECONNECT_DELAY
        );
        for second in 1..15 {
            assert_eq!(reconnect.next(failed, at(second)), INITIAL_RECONNECT_DELAY);
        }
        // Past the window the wait doubles up to the maximum.
        assert_eq!(reconnect.next(failed, at(15)), INITIAL_RECONNECT_DELAY);
        assert_eq!(reconnect.next(failed, at(16)), INITIAL_RECONNECT_DELAY * 2);
        assert_eq!(reconnect.next(failed, at(18)), INITIAL_RECONNECT_DELAY * 4);
        for _ in 0..8 {
            reconnect.next(failed, at(60));
        }
        assert_eq!(reconnect.next(failed, at(600)), MAX_RECONNECT_DELAY);
        // A connection that lasted starts over.
        assert_eq!(
            reconnect.next(STABLE_CONNECTION_WINDOW, at(900)),
            INITIAL_RECONNECT_DELAY
        );
        assert_eq!(reconnect.next(failed, at(901)), INITIAL_RECONNECT_DELAY);
    }

    /// A stored layout with no Panes on this Host.
    #[cfg(unix)]
    pub(super) fn empty_stored_state() -> DaemonServerMessage {
        DaemonServerMessage::ReconcileStoredState {
            terminals: Vec::new(),
            terminal_contexts: Default::default(),
            agents: Vec::new(),
            inventory_sequence: stoa_domain::GlobalSequence::default(),
        }
    }

    // Terminal reconciliation, which Ready waits for, needs the fixture Terminal Host.
    #[cfg(unix)]
    #[tokio::test]
    #[expect(clippy::result_large_err)]
    async fn control_connection_authenticates_and_reports_ready() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{
            accept_hdr_async,
            tungstenite::handshake::server::{Request, Response},
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let daemon_id = DaemonId::new();
        let runtime_id = uuid::Uuid::now_v7();
        let expected_path = format!("/ws/daemon/{daemon_id}");
        let expected_terminal_path = format!("/ws/daemon/{daemon_id}/terminal");
        let expected_agent_path = format!("/ws/daemon/{daemon_id}/agent");
        let (keepalive_observed, keepalive_confirmation) = tokio::sync::oneshot::channel();
        let (sleep_observed, sleep_confirmation) = tokio::sync::oneshot::channel();
        let (power_sender, power_receiver) =
            tokio::sync::watch::channel(crate::power::Change::default());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket =
                accept_hdr_async(stream, move |request: &Request, response: Response| {
                    assert_eq!(request.uri().path(), expected_path);
                    assert_eq!(
                        request.uri().query(),
                        Some(format!("runtimeId={runtime_id}").as_str())
                    );
                    assert_eq!(
                        request.headers()[header::AUTHORIZATION],
                        "Bearer test-secret"
                    );
                    Ok(response)
                })
                .await
                .unwrap();
            let hello = serde_json::from_str::<DaemonMessage>(
                socket.next().await.unwrap().unwrap().to_text().unwrap(),
            )
            .unwrap();
            assert!(matches!(
                &hello,
                DaemonMessage::Hello { daemon_id: claimed, .. } if *claimed == daemon_id
            ));
            socket
                .send(
                    json_message(&DaemonServerMessage::Welcome {
                        protocol_major: PROTOCOL_MAJOR,
                        heartbeat_interval_ms: 15_000,
                        capabilities: Vec::new(),
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
            // The Terminal, Agent and browser tunnel relays; the last stays open untouched.
            let mut relays = std::collections::HashMap::new();
            for _ in 0..3 {
                let (stream, _) = listener.accept().await.unwrap();
                let path = Arc::new(std::sync::Mutex::new(String::new()));
                let captured = path.clone();
                let connected =
                    accept_hdr_async(stream, move |request: &Request, response: Response| {
                        assert_eq!(
                            request.headers()[header::AUTHORIZATION],
                            "Bearer test-secret"
                        );
                        assert_eq!(
                            request.uri().query(),
                            Some(format!("runtimeId={runtime_id}").as_str())
                        );
                        *captured.lock().unwrap() = request.uri().path().to_string();
                        Ok(response)
                    })
                    .await
                    .unwrap();
                let key = path.lock().unwrap().clone();
                relays.insert(key, connected);
            }
            let mut terminal_socket = relays.remove(&expected_terminal_path).unwrap();
            let mut agent_socket = relays.remove(&expected_agent_path).unwrap();
            socket
                .send(json_message(&empty_stored_state()).unwrap())
                .await
                .unwrap();
            loop {
                let next = socket.next().await.unwrap().unwrap();
                if let Message::Ping(data) = next {
                    socket.send(Message::Pong(data)).await.unwrap();
                    continue;
                }
                let message =
                    serde_json::from_str::<DaemonMessage>(next.to_text().unwrap()).unwrap();
                if matches!(
                    message,
                    DaemonMessage::Ready { protocol_major, .. } if protocol_major == PROTOCOL_MAJOR
                ) {
                    break;
                }
            }
            let terminal_keepalive =
                tokio::time::timeout(Duration::from_secs(2), terminal_socket.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
            let agent_keepalive = tokio::time::timeout(Duration::from_secs(2), agent_socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(matches!(terminal_keepalive, Message::Ping(_)));
            assert!(matches!(agent_keepalive, Message::Ping(_)));
            // A control-only reconnect must leave the two already-authenticated data
            // sockets alive, including when an upstream imposes a connection lifetime.
            socket.close(None).await.unwrap();
            let (stream, _) = listener.accept().await.unwrap();
            let mut replacement =
                accept_hdr_async(stream, move |request: &Request, response: Response| {
                    assert_eq!(request.uri().path(), format!("/ws/daemon/{daemon_id}"));
                    Ok(response)
                })
                .await
                .unwrap();
            let hello = replacement.next().await.unwrap().unwrap();
            assert!(matches!(
                serde_json::from_str::<DaemonMessage>(hello.to_text().unwrap()).unwrap(),
                DaemonMessage::Hello { .. }
            ));
            for message in [
                DaemonServerMessage::Welcome {
                    protocol_major: PROTOCOL_MAJOR,
                    heartbeat_interval_ms: 15_000,
                    capabilities: Vec::new(),
                },
                empty_stored_state(),
            ] {
                replacement
                    .send(json_message(&message).unwrap())
                    .await
                    .unwrap();
            }
            loop {
                match replacement.next().await.unwrap().unwrap() {
                    Message::Ping(data) => replacement.send(Message::Pong(data)).await.unwrap(),
                    Message::Text(text) => {
                        if matches!(
                            serde_json::from_str::<DaemonMessage>(&text).unwrap(),
                            DaemonMessage::Ready { .. }
                        ) {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            for data in [&mut terminal_socket, &mut agent_socket] {
                data.send(Message::Ping(vec![7].into())).await.unwrap();
                loop {
                    match data.next().await.unwrap().unwrap() {
                        Message::Pong(bytes) if bytes.as_ref() == [7] => break,
                        Message::Ping(bytes) => data.send(Message::Pong(bytes)).await.unwrap(),
                        _ => {}
                    }
                }
            }
            keepalive_observed.send(()).unwrap();
            loop {
                match replacement.next().await.unwrap().unwrap() {
                    Message::Ping(bytes) => replacement.send(Message::Pong(bytes)).await.unwrap(),
                    Message::Text(text) => {
                        if matches!(
                            serde_json::from_str::<DaemonMessage>(&text).unwrap(),
                            DaemonMessage::PowerState { sleeping: true }
                        ) {
                            sleep_observed.send(()).unwrap();
                            break;
                        }
                    }
                    _ => {}
                }
            }
        });

        let root = std::env::temp_dir().join(format!("stoa-control-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let paths = Paths {
            config_dir: root.clone(),
            state_dir: root.clone(),
            log_dir: root.clone(),
            config_file: root.join("config.json"),
            credential_file: root.join("credential"),
            status_file: root.join("status.json"),
            binary: root.join("stoa"),
            agent_binary: root.join("stoa-agent-host"),
            terminal_binary: root.join("stoa-terminal-host"),
            uploads_dir: root.join("uploads"),
        };
        let config = DaemonConfig {
            server_url: url::Url::parse(&format!("http://{address}/")).unwrap(),
            daemon_id,
        };
        let terminal_host = crate::terminal::tests::TerminalHostFixture::start().await;
        let connection = tokio::spawn({
            let paths = paths.clone();
            let uploads_root = root.join("uploads");
            let provider_state_dir = root.clone();
            let terminals = Arc::new(terminal_host.manager());
            async move {
                let web_rtc = WebRtcManager::new(Arc::clone(&terminals)).unwrap();
                let agents = AgentManager::new(
                    ServerApi::new(config.server_url.clone()).unwrap(),
                    config.daemon_id,
                    "test-secret".into(),
                    crate::db::test_pool().await,
                    uploads_root,
                    provider_state_dir,
                );
                let relays = crate::relay::Relays::new(
                    &config,
                    "test-secret",
                    runtime_id,
                    terminals.clone(),
                    agents.clone(),
                );
                let (tickets, direct_tickets) =
                    (TicketStore::new(), crate::agent_direct::Tickets::default());
                let reconcile_guard = Arc::new(crate::reconcile_guard::ReconcileGuard::new(
                    crate::db::test_pool().await,
                ));
                let jobs = crate::jobs::JobService::new_for_test(
                    paths.config_dir.clone(),
                    paths.state_dir.clone(),
                    config.server_url.clone(),
                    config.daemon_id,
                    crate::db::test_pool().await,
                    Arc::clone(&agents),
                );
                let context = ControlContext {
                    config: &config,
                    credential: "test-secret",
                    paths: &paths,
                    database: &crate::db::test_pool().await,
                    runtime_id,
                    terminals: &terminals,
                    agents: &agents,
                    jobs: &jobs,
                    tickets: &tickets,
                    direct_tickets: &direct_tickets,
                    web_rtc: &web_rtc,
                    relays: &relays,
                    direct_port: None,
                    loopback_available: true,
                    automatic_agent_host: false,
                    reconcile_guard: &reconcile_guard,
                };
                for _ in 0..2 {
                    let _ = connect_once(&context, power_receiver.clone()).await;
                }
                Ok::<_, DaemonError>(())
            }
        });
        // WebRTC and provider initialization can exceed two seconds on a cold or loaded CI host.
        // Keep the readiness bound aligned with the control welcome timeout while still proving
        // that the full control, terminal, and agent reconciliation reaches Ready.
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if read_status(&paths.status_file)
                    .is_ok_and(|status| status.connected && status.daemon_id == daemon_id)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(2), keepalive_confirmation)
            .await
            .unwrap()
            .unwrap();
        power_sender.send_replace(crate::power::Change::sleeping());
        tokio::time::timeout(Duration::from_secs(2), sleep_confirmation)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), connection)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        server.await.unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn host_versions_are_reported_again_whenever_an_agent_host_update_wait_changes() {
        let root =
            std::env::temp_dir().join(format!("stoa-host-versions-{}", uuid::Uuid::now_v7()));
        let paths = Paths::from_root(root.clone()).unwrap();
        let daemon_id = DaemonId::new();
        let agents = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            crate::db::test_pool().await,
            root.join("uploads"),
            root.join("state"),
        );
        let (events, mut received) = tokio::sync::mpsc::channel(8);
        let _reporter = AbortTask(tokio::spawn(report_host_versions(
            paths,
            daemon_id,
            true,
            Arc::clone(&agents),
            events,
        )));
        let mut next = async || {
            let event = tokio::time::timeout(Duration::from_secs(10), received.recv())
                .await
                .expect("Hosts were reported")
                .expect("reporter is running");
            let RuntimeEvent::Outbound(DaemonMessage::HostVersions { hosts }) = event else {
                panic!("unexpected runtime event");
            };
            hosts
        };
        // The first report covers a change between Hello and this connection's reports.
        assert_eq!(next().await.len(), 2);
        // An older Agent Host that still runs Panes, the Panes leaving it, and new sessions
        // switching to another Agent Host are each reported.
        agents.report_host_handover(2, 0, false);
        assert_eq!(next().await.len(), 2);
        agents.report_host_handover(0, 0, false);
        assert_eq!(next().await.len(), 2);
        agents.report_host_change();
        assert_eq!(next().await.len(), 2);
        std::fs::remove_dir_all(root).ok();
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn terminal_commands_report_the_initial_set_then_each_change() {
        use stoa_protocol::{TerminalFrame, TerminalFrameKind};
        let host = crate::terminal::tests::TerminalHostFixture::start().await;
        let terminals = Arc::new(host.manager());
        let pane_id = PaneId::new();
        let generation_id = terminals.ensure(pane_id, None, 24, 80).await.unwrap();
        let (events, mut received) = tokio::sync::mpsc::channel(8);
        let _reporter = AbortTask(tokio::spawn(report_terminal_commands(
            Arc::clone(&terminals),
            events,
            Duration::from_millis(25),
        )));
        let mut next = async || {
            let event = tokio::time::timeout(Duration::from_secs(10), received.recv())
                .await
                .expect("terminal commands were reported")
                .expect("reporter is running");
            let RuntimeEvent::Protected(ProtectedOutput::TerminalCommands { commands }) = event
            else {
                panic!("unexpected runtime event");
            };
            commands
        };
        let type_input = async |payload: &[u8]| {
            let mut input = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
            input.generation_id = generation_id;
            input.attachment_id = uuid::Uuid::now_v7();
            input.operation_id = uuid::Uuid::now_v7();
            input.payload = payload.to_vec();
            terminals.handle(input).await.unwrap();
        };

        // Login-shell startup hooks can still launch short-lived commands after the first idle report.
        // Wait for the requested foreground command instead of treating a hook as the test command.
        let initial = next().await;
        assert!(initial.iter().all(|command| command.pane_id == pane_id));
        type_input(b"sleep 30\r").await;
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if next().await
                    == vec![TerminalCommand {
                        pane_id,
                        command: "sleep".into(),
                    }]
                {
                    break;
                }
            }
        })
        .await
        .expect("requested foreground command reaches reporter");
        type_input(b"\x03").await;
        assert_eq!(next().await, Vec::new());
        // Unchanged state is not repeated.
        assert!(
            tokio::time::timeout(Duration::from_millis(200), received.recv())
                .await
                .is_err()
        );
        terminals.close(pane_id).await.unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn terminal_directories_write_home_as_a_tilde() {
        let home = std::path::Path::new("/Users/me");
        let relative = |path: &str| home_relative(std::path::Path::new(path), Some(home));
        assert_eq!(relative("/Users/me"), "~");
        assert_eq!(relative("/Users/me/Develop/stoa"), "~/Develop/stoa");
        assert_eq!(relative("/Users/meg"), "/Users/meg");
        assert_eq!(relative("/tmp"), "/tmp");
        assert_eq!(home_relative(std::path::Path::new("/tmp"), None), "/tmp");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn terminal_directories_follow_the_shell() {
        use stoa_protocol::{TerminalFrame, TerminalFrameKind};
        let host = crate::terminal::tests::TerminalHostFixture::start().await;
        let terminals = Arc::new(host.manager());
        let pane_id = PaneId::new();
        let generation_id = terminals.ensure(pane_id, None, 24, 80).await.unwrap();
        let root = std::env::temp_dir().join(format!("stoa-directories-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(root.join("project")).unwrap();
        // The shell reports its resolved directory; macOS's temp directory sits behind a link.
        let home = root.canonicalize().unwrap();
        let (events, mut received) = tokio::sync::mpsc::channel(8);
        let _reporter = AbortTask(tokio::spawn(report_terminal_directories(
            Arc::clone(&terminals),
            events,
            Duration::from_millis(25),
            Some(home.clone()),
        )));
        let mut next = async || {
            let event = tokio::time::timeout(Duration::from_secs(10), received.recv())
                .await
                .expect("terminal directories were reported")
                .expect("reporter is running");
            let RuntimeEvent::Protected(ProtectedOutput::TerminalDirectories { directories }) =
                event
            else {
                panic!("unexpected runtime event");
            };
            directories
        };
        let initial = next().await;
        assert!(initial.iter().all(|entry| entry.pane_id == pane_id));
        let mut input = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
        input.generation_id = generation_id;
        input.attachment_id = uuid::Uuid::now_v7();
        input.operation_id = uuid::Uuid::now_v7();
        input.payload = format!("cd '{}/project'\r", home.display()).into_bytes();
        terminals.handle(input).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if next().await
                    == vec![TerminalDirectory {
                        pane_id,
                        directory: "~/project".into(),
                    }]
                {
                    break;
                }
            }
        })
        .await
        .expect("the new directory reaches the reporter");
        terminals.close(pane_id).await.unwrap();
        std::fs::remove_dir_all(root).ok();
    }
}

#[cfg(all(test, unix))]
mod control_tests;
#[cfg(feature = "test-support")]
pub mod test_support;
