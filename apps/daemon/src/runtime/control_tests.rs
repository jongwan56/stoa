//! What the control connection does with each Server message, against a scripted Server.
//! `daemon_restart` in `tests/integration` covers the two inventories and `CloseAgent` against the
//! real Server.
use std::collections::{BTreeMap, HashMap, HashSet};

use super::{tests::empty_stored_state, *};
use crate::{agent_fixture::ProviderFixture, terminal::tests::TerminalHostFixture};
use serde_json::json;
use stoa_protocol::{
    ConversationState, DaemonHostKind, DaemonMaintenanceAction, DaemonMaintenanceState,
    DaemonMessage, DaemonServerMessage, FileDownloadHeader, GitQuery, HostAgentsAction,
    route_ticket_hash,
};
use stoa_transport::AbortTask;
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        http::HeaderMap,
        protocol::{CloseFrame, frame::coding::CloseCode},
    },
};
use uuid::Uuid;

const CREDENTIAL: &str = "control-secret";

type Socket = WebSocketStream<tokio::net::TcpStream>;

/// A socket the Daemon opened, other than a data relay, with the request that opened it.
struct Accepted {
    path: String,
    query: Option<String>,
    headers: HeaderMap,
    socket: Socket,
}

/// The Server side. Data relays are accepted and left alone: they take no part in control.
struct ScriptedServer {
    address: std::net::SocketAddr,
    accepted: tokio::sync::mpsc::UnboundedReceiver<Accepted>,
    _acceptor: AbortTask<()>,
    _api: Option<AbortTask<()>>,
}

/// HTTP connections the scripted Server hands to its API.
struct HandedOff(
    tokio::sync::mpsc::UnboundedReceiver<tokio::net::TcpStream>,
    std::net::SocketAddr,
);

impl axum::serve::Listener for HandedOff {
    type Io = tokio::net::TcpStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.0.recv().await {
            Some(stream) => (stream, self.1),
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(self.1)
    }
}

/// Whether the request on `stream` opens a WebSocket, read without taking it.
async fn opens_websocket(stream: &tokio::net::TcpStream) -> bool {
    let mut head = [0; 8192];
    loop {
        let read = stream.peek(&mut head).await.unwrap();
        let text = String::from_utf8_lossy(&head[..read]).to_ascii_lowercase();
        if read == 0 || read == head.len() || text.contains("\r\n\r\n") {
            return text.contains("upgrade: websocket");
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

impl ScriptedServer {
    async fn start() -> Self {
        Self::serving(None).await
    }

    /// A Server that also answers the Daemon's HTTP requests with `api`.
    async fn start_with_api(api: axum::Router) -> Self {
        Self::serving(Some(api)).await
    }

    #[expect(clippy::result_large_err)]
    async fn serving(api: Option<axum::Router>) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (sender, accepted) = tokio::sync::mpsc::unbounded_channel();
        let (http, api) = match api {
            Some(api) => {
                let (http, streams) = tokio::sync::mpsc::unbounded_channel();
                let serve = tokio::spawn(async move {
                    axum::serve(HandedOff(streams, address), api).await.unwrap();
                });
                (Some(http), Some(AbortTask(serve)))
            }
            None => (None, None),
        };
        let acceptor = tokio::spawn(async move {
            let mut relays = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                if let Some(http) = &http
                    && !opens_websocket(&stream).await
                {
                    let _ = http.send(stream);
                    continue;
                }
                let opened = Arc::new(std::sync::Mutex::new(None));
                let request_of = Arc::clone(&opened);
                let Ok(socket) =
                    accept_hdr_async(stream, move |request: &Request, response: Response| {
                        *request_of.lock().unwrap() =
                            Some((request.uri().clone(), request.headers().clone()));
                        Ok(response)
                    })
                    .await
                else {
                    continue;
                };
                let (uri, headers) = opened.lock().unwrap().take().unwrap();
                if ["/terminal", "/agent", "/browser"]
                    .iter()
                    .any(|relay| uri.path().ends_with(relay))
                {
                    relays.push(socket);
                    continue;
                }
                let _ = sender.send(Accepted {
                    path: uri.path().to_owned(),
                    query: uri.query().map(str::to_owned),
                    headers,
                    socket,
                });
            }
        });
        Self {
            address,
            accepted,
            _acceptor: AbortTask(acceptor),
            _api: api,
        }
    }

    async fn accept(&mut self) -> Accepted {
        tokio::time::timeout(Duration::from_secs(10), self.accepted.recv())
            .await
            .expect("the Daemon opens a socket")
            .expect("the scripted Server accepts sockets")
    }

    /// The next control connection and its first message.
    async fn control(&mut self) -> (Control, DaemonMessage) {
        let mut control = Control(self.accept().await.socket);
        let hello = control.next().await;
        (control, hello)
    }
}

/// The control connection, seen from the Server.
struct Control(Socket);

impl Control {
    async fn send(&mut self, message: DaemonServerMessage) {
        self.0.send(json_message(&message).unwrap()).await.unwrap();
    }

    async fn welcome(&mut self) {
        self.send(DaemonServerMessage::Welcome {
            protocol_major: PROTOCOL_MAJOR,
            heartbeat_interval_ms: 15_000,
            capabilities: Vec::new(),
        })
        .await;
    }

    /// The next message other than a heartbeat or a report the Daemon sends on its own;
    /// WebSocket pings are answered on the way.
    async fn next(&mut self) -> DaemonMessage {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match self.0.next().await {
                    Some(Ok(Message::Ping(data))) => {
                        self.0.send(Message::Pong(data)).await.unwrap();
                    }
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<DaemonMessage>(&text).unwrap() {
                            DaemonMessage::Heartbeat { .. }
                            | DaemonMessage::HostVersions { .. }
                            | DaemonMessage::HostJobsSummary { .. } => {}
                            message => return message,
                        }
                    }
                    Some(Ok(_)) => {}
                    other => panic!("the control connection ended: {other:?}"),
                }
            }
        })
        .await
        .expect("the Daemon sends a control message")
    }

    async fn next_maintenance(&mut self, seen: &mut HashSet<Uuid>) -> DaemonMessage {
        loop {
            let message = self.next().await;
            match &message {
                DaemonMessage::SealedRuntime { .. } => continue,
                DaemonMessage::MaintenanceProgress {
                    report_id: Some(report_id),
                    ..
                } => {
                    self.send(DaemonServerMessage::MaintenanceProgressReceived {
                        report_id: *report_id,
                    })
                    .await;
                    if seen.insert(*report_id) {
                        return message;
                    }
                }
                other => panic!("expected maintenance progress, got {other:?}"),
            }
        }
    }

    /// Asserts that nothing comes before the answer to a request the control connection answers
    /// itself, in order: an Agent route grant that already expired, which it refuses and keeps no
    /// trace of.
    async fn probe_control(&mut self) {
        let request_id = Uuid::now_v7();
        self.send(DaemonServerMessage::AuthorizeAgentRoute {
            request_id,
            ticket_hash: route_ticket_hash("probe"),
            expires_at: 0,
            origin: "https://stoa.example".into(),
        })
        .await;
        assert_eq!(
            self.next().await,
            DaemonMessage::AgentRouteAuthorized {
                request_id,
                accepted: false
            }
        );
    }

    /// Asserts that nothing comes before the answer to a request sent now through the runtime
    /// worker, which answers in order: a Terminal of its own, closed again at once.
    async fn probe_worker(&mut self) {
        let (request_id, pane_id) = (Uuid::now_v7(), PaneId::new());
        self.send(DaemonServerMessage::EnsureStoredTerminal {
            request_id,
            pane_id,
            source_pane_id: None,
            recovery_cwd: None,
            rows: 24,
            cols: 80,
        })
        .await;
        expect_terminal_ready(self, request_id, pane_id).await;
        self.send(DaemonServerMessage::CloseTerminal {
            request_id: Uuid::now_v7(),
            pane_id,
        })
        .await;
    }
}

fn ready(recovery_pending: u32) -> DaemonMessage {
    DaemonMessage::Ready {
        protocol_major: PROTOCOL_MAJOR,
        recovery_pending,
    }
}

/// What the Daemon's own routes let it advertise in `Hello`.
#[derive(Clone, Copy, Default)]
struct Advertised {
    agent_direct_port: Option<u16>,
    terminal_loopback: bool,
}

/// Everything a control connection borrows from the Daemon.
struct Daemon {
    root: PathBuf,
    paths: Paths,
    config: DaemonConfig,
    runtime_id: Uuid,
    terminals: Arc<TerminalManager>,
    agents: Arc<AgentManager>,
    tickets: TicketStore,
    direct_tickets: crate::agent_direct::Tickets,
    relays: Arc<crate::relay::Relays>,
    web_rtc: Arc<WebRtcManager>,
    _power: tokio::sync::watch::Sender<crate::power::Change>,
    power_changes: tokio::sync::watch::Receiver<crate::power::Change>,
    _terminal_host: Option<TerminalHostFixture>,
}

impl Daemon {
    /// A Daemon on a fixture Terminal Host, with an Agent manager whose Agent Host is not running.
    async fn start(server: &ScriptedServer) -> Self {
        Self::assemble(server, None, true).await
    }

    async fn assemble(
        server: &ScriptedServer,
        agents: Option<Arc<AgentManager>>,
        terminal_host: bool,
    ) -> Self {
        // Host sockets live here; the platform temporary directory can exceed SUN_LEN.
        let root = std::fs::canonicalize("/tmp")
            .unwrap()
            .join(format!("stoa-control-{}", Uuid::now_v7().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let daemon_id = agents
            .as_ref()
            .map_or_else(stoa_domain::DaemonId::new, |agents| {
                agents.daemon_id_for_test()
            });
        let config = DaemonConfig {
            server_url: format!("http://{}/", server.address).parse().unwrap(),
            daemon_id,
        };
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
        let terminal_host = if terminal_host {
            Some(TerminalHostFixture::start().await)
        } else {
            None
        };
        let terminals = Arc::new(match &terminal_host {
            Some(host) => host.manager(),
            None => crate::terminal::tests::manager_without_host().await,
        });
        let agents = match agents {
            Some(agents) => agents,
            None => AgentManager::new(
                ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
                daemon_id,
                CREDENTIAL.into(),
                crate::db::test_pool().await,
                root.join("uploads"),
                root.clone(),
            ),
        };
        let runtime_id = Uuid::now_v7();
        let relays = Arc::new(crate::relay::Relays::new(
            &config,
            CREDENTIAL,
            runtime_id,
            Arc::clone(&terminals),
            Arc::clone(&agents),
        ));
        let web_rtc = WebRtcManager::new(Arc::clone(&terminals)).unwrap();
        let (power, power_changes) = tokio::sync::watch::channel(crate::power::Change::default());
        Self {
            root,
            paths,
            config,
            runtime_id,
            terminals,
            agents,
            tickets: TicketStore::new(),
            direct_tickets: crate::agent_direct::Tickets::default(),
            relays,
            web_rtc,
            _power: power,
            power_changes,
            _terminal_host: terminal_host,
        }
    }

    fn connect(&self, advertised: Advertised) -> tokio::task::JoinHandle<DaemonResult<()>> {
        self.connect_holding_keys(advertised, None)
    }

    /// Connects as a Host that already holds `keys`, so it opens a sealed inventory.
    fn connect_holding_keys(
        &self,
        advertised: Advertised,
        keys: Option<fn(stoa_domain::DaemonId) -> HostKeys>,
    ) -> tokio::task::JoinHandle<DaemonResult<()>> {
        let (config, paths, runtime_id) =
            (self.config.clone(), self.paths.clone(), self.runtime_id);
        let (terminals, agents) = (Arc::clone(&self.terminals), Arc::clone(&self.agents));
        let (tickets, direct_tickets) = (self.tickets.clone(), self.direct_tickets.clone());
        let (relays, web_rtc) = (Arc::clone(&self.relays), Arc::clone(&self.web_rtc));
        let power = self.power_changes.clone();
        tokio::spawn(async move {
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
                database: &crate::db::test_pool().await,
                config: &config,
                credential: CREDENTIAL,
                paths: &paths,
                runtime_id,
                terminals: &terminals,
                agents: &agents,
                jobs: &jobs,
                tickets: &tickets,
                direct_tickets: &direct_tickets,
                web_rtc: &web_rtc,
                relays: &relays,
                direct_port: advertised.agent_direct_port,
                loopback_available: advertised.terminal_loopback,
                automatic_agent_host: false,
                reconcile_guard: &reconcile_guard,
            };
            let keys = keys.map(|keys| keys(config.daemon_id));
            connect_with_keys(&context, power, keys).await
        })
    }

    /// Whether the direct Agent route takes new tickets.
    fn agent_route_open(&self) -> bool {
        self.direct_tickets.authorize(
            route_ticket_hash(&Uuid::now_v7().to_string()),
            unix_time() + 30,
            "https://stoa.example".into(),
        )
    }

    fn directory(&self, name: &str) -> String {
        let path = self.root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        path.to_string_lossy().into_owned()
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// The error a control connection ended with.
async fn ended(connection: tokio::task::JoinHandle<DaemonResult<()>>) -> String {
    tokio::time::timeout(Duration::from_secs(10), connection)
        .await
        .expect("the control connection ends")
        .unwrap()
        .expect_err("the control connection fails")
        .to_string()
}

#[tokio::test]
async fn hello_lists_the_capabilities_and_only_a_current_welcome_opens_control() {
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::start(&server).await;
    daemon.direct_tickets.online(true);

    let connection = daemon.connect(Advertised {
        agent_direct_port: Some(43_210),
        terminal_loopback: true,
    });
    let accepted = server.accept().await;
    assert_eq!(
        accepted.path,
        format!("/ws/daemon/{}", daemon.config.daemon_id)
    );
    assert_eq!(
        accepted.query,
        Some(format!("runtimeId={}", daemon.runtime_id))
    );
    assert_eq!(
        accepted.headers[header::AUTHORIZATION],
        format!("Bearer {CREDENTIAL}")
    );
    assert_eq!(accepted.headers[header::USER_AGENT], crate::USER_AGENT);
    let mut control = Control(accepted.socket);
    let DaemonMessage::Hello {
        daemon_id,
        versions,
        capabilities,
        platform,
        version,
        hosts,
    } = control.next().await
    else {
        panic!("the first message is Hello");
    };
    assert_eq!(daemon_id, daemon.config.daemon_id);
    assert_eq!(versions, VersionRange::default());
    assert_eq!(
        capabilities,
        ["agentLoopbackV1:43210", "terminalLoopback:57324"]
    );
    assert_eq!(platform, std::env::consts::OS);
    assert_eq!(version, crate::DAEMON_VERSION);
    assert_eq!(
        hosts.iter().map(|host| host.kind).collect::<Vec<_>>(),
        [DaemonHostKind::Agent, DaemonHostKind::Terminal]
    );
    // Another protocol major ends the connection and leaves direct routes alone.
    control
        .send(DaemonServerMessage::Welcome {
            protocol_major: PROTOCOL_MAJOR + 1,
            heartbeat_interval_ms: 15_000,
            capabilities: Vec::new(),
        })
        .await;
    assert_eq!(
        ended(connection).await,
        "configuration error: unexpected protocol version"
    );
    assert!(daemon.agent_route_open());

    // Without loopback listeners, Hello lists no capability.
    let connection = daemon.connect(Advertised::default());
    let (mut control, hello) = server.control().await;
    let DaemonMessage::Hello { capabilities, .. } = hello else {
        panic!("the first message is Hello");
    };
    assert!(capabilities.is_empty());
    // Any other first message ends the connection and revokes direct Agent routes.
    control.send(empty_stored_state()).await;
    assert_eq!(
        ended(connection).await,
        "configuration error: first control message was not welcome"
    );
    assert!(!daemon.agent_route_open());

    // A close before the Welcome is not a message at all and revokes nothing.
    daemon.direct_tickets.online(true);
    let connection = daemon.connect(Advertised::default());
    let (mut control, _) = server.control().await;
    control.0.close(None).await.unwrap();
    assert_eq!(
        ended(connection).await,
        "configuration error: expected text control message"
    );
    assert!(daemon.agent_route_open());
}

#[tokio::test]
async fn ready_follows_the_stored_layout_and_is_not_repeated() {
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::start(&server).await;
    // Each connection reports Ready once both of its own inventories are applied.
    for _ in 0..2 {
        let connection = daemon.connect(Advertised::default());
        let (mut control, _) = server.control().await;
        control.welcome().await;
        control.send(empty_stored_state()).await;
        assert_eq!(control.next().await, ready(0));
        control.probe_worker().await;
        let status = read_status(&daemon.paths.status_file).unwrap();
        assert!(status.connected && status.local_ready, "{status:?}");
        assert_eq!(status.recovery_pending, 0);
        // A later layout leaves nothing new to report.
        control.send(empty_stored_state()).await;
        control.probe_worker().await;
        connection.abort();
        let _ = connection.await;
    }
}

#[tokio::test]
async fn ready_counts_recovering_panes() {
    use std::sync::atomic::Ordering;
    let fixture = crate::agent::recovery::tests::Fixture::new().await;
    // The initial Ready reports the pending Pane while its first resume and retry run.
    fixture.script.failures.store(1, Ordering::SeqCst);
    fixture.manager.set_fixture_host_key();
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::assemble(&server, Some(Arc::clone(&fixture.manager)), true).await;
    let connection = daemon.connect_holding_keys(Advertised::default(), Some(HostKeys::fixture));
    let (mut control, _) = server.control().await;
    control.welcome().await;
    let content = crate::e2e::stored_pane::seal_pane(
        &AgentManager::FIXTURE_HOST_KEY,
        daemon.config.daemon_id,
        1,
        &stoa_domain::PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: Some("thread".into()),
            origin: None,
        },
    )
    .unwrap();
    control
        .send(DaemonServerMessage::ReconcileStoredState {
            terminals: Vec::new(),
            terminal_contexts: BTreeMap::new(),
            agents: vec![stoa_protocol::StoredAgentPaneInventory {
                pane_id: PaneId::new(),
                content,
                recovery_cwd: None,
            }],
            inventory_sequence: stoa_domain::GlobalSequence::default(),
        })
        .await;
    assert_eq!(control.next().await, ready(1));
    assert_eq!(control.next().await, ready(0));
    assert_eq!(fixture.script.opens.load(Ordering::SeqCst), 2);
    connection.abort();
    let _ = connection.await;
    drop(daemon);
    fixture.stop().await;
}

#[tokio::test]
async fn requests_are_answered_with_their_request_ids() {
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::start(&server).await;
    let _agent_host = AbortTask(crate::agent_host::serve_fixture(
        &daemon.root,
        ProviderFixture::fixture_results(|method, args| {
            assert_eq!(method, "agents");
            if args[0]["type"] == "remove" {
                return Err(DaemonError::configuration("no such agent"));
            }
            Ok(json!([{"id": "codex", "label": "Codex", "enabled": false, "available": true}]))
        }),
    ));
    let connection = daemon.connect(Advertised::default());
    let (mut control, _) = server.control().await;
    control.welcome().await;

    // Answered on the control connection itself, in order.
    control.probe_control().await;
    for (ticket, expires_at, accepted) in [
        ("agent-ticket", unix_time() + 30, true),
        ("expired-ticket", unix_time() - 1, false),
    ] {
        let request_id = Uuid::now_v7();
        control
            .send(DaemonServerMessage::AuthorizeAgentRoute {
                request_id,
                ticket_hash: route_ticket_hash(ticket),
                expires_at,
                origin: "https://stoa.example".into(),
            })
            .await;
        assert_eq!(
            control.next().await,
            DaemonMessage::AgentRouteAuthorized {
                request_id,
                accepted
            }
        );
    }
    // A Terminal route grant has no answer; the probe after it shows it was taken.
    let (pane, attachment) = (PaneId::new(), Uuid::now_v7());
    control
        .send(DaemonServerMessage::AuthorizeTerminalRoute {
            ticket_hash: route_ticket_hash("terminal-ticket"),
            pane_id: pane,
            attachment_id: attachment,
            expires_at: unix_time() + 30,
        })
        .await;
    control.probe_control().await;
    assert!(daemon.tickets.redeem("terminal-ticket", pane, attachment));

    let root = [89; 32];
    daemon
        .terminals
        .set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, root)),
            rotating: false,
        });
    use stoa_protocol::HostRpcKind;
    // Answered by tasks of their own, in any order.
    let plain = daemon.directory("plain");
    let ids: [Uuid; 8] = std::array::from_fn(|_| Uuid::now_v7());
    let [
        agents_set,
        agents_failed,
        git,
        web_rtc,
        search,
        conversation_read,
        conversation_empty,
        servers,
    ] = ids;
    let person = Uuid::now_v7();
    for command in [
        SealedCommand::Conversation {
            request_id: conversation_read,
            bundle_id: person,
            device_id: None,
            action: stoa_protocol::ConversationAction::Read,
        },
        SealedCommand::Conversation {
            request_id: conversation_empty,
            bundle_id: person,
            device_id: None,
            action: stoa_protocol::ConversationAction::Send {
                text: " ".into(),
                view: None,
                agent: None,
            },
        },
        SealedCommand::AgentServers {
            request_id: servers,
        },
        SealedCommand::SearchAgents {
            request_id: search,
            query: "ingress".into(),
        },
        SealedCommand::HostAgents {
            request_id: agents_set,
            action: HostAgentsAction::SetEnabled {
                id: "codex".into(),
                enabled: false,
            },
        },
        SealedCommand::HostAgents {
            request_id: agents_failed,
            action: HostAgentsAction::Remove {
                id: "missing".into(),
            },
        },
        SealedCommand::GitQuery {
            request_id: git,
            path: plain.clone(),
            query: GitQuery::Changes,
        },
        SealedCommand::OpenTerminalWebRtc {
            request_id: web_rtc,
            pane_id: pane,
            attachment_id: attachment,
            offer_sdp: "not an offer".into(),
        },
    ] {
        let (kind, request_id) = match &command {
            SealedCommand::Conversation { request_id, .. } => {
                (HostRpcKind::Conversation, *request_id)
            }
            SealedCommand::SearchAgents { request_id, .. } => {
                (HostRpcKind::SearchAgents, *request_id)
            }
            SealedCommand::HostAgents { request_id, .. } => (HostRpcKind::HostAgents, *request_id),
            SealedCommand::GitQuery { request_id, .. } => (HostRpcKind::GitQuery, *request_id),
            SealedCommand::OpenTerminalWebRtc { request_id, .. } => {
                (HostRpcKind::OpenTerminalWebRtc, *request_id)
            }
            SealedCommand::AgentServers { request_id } => (HostRpcKind::AgentServers, *request_id),
            SealedCommand::HostJobs { .. } => unreachable!(),
        };
        let mut clear = serde_json::to_value(&command).unwrap();
        let pane_id = matches!(
            kind,
            HostRpcKind::GitQuery | HostRpcKind::OpenTerminalWebRtc
        )
        .then_some(pane);
        if let Some(pane_id) = pane_id {
            clear["paneId"] = json!(pane_id);
        }
        let sealed = crate::e2e::seal_value(
            &root,
            daemon.config.daemon_id,
            1,
            &format!("rpc.{}", kind.name()),
            &clear,
        )
        .unwrap();
        control
            .send(DaemonServerMessage::SealedHostRpc {
                request: stoa_protocol::HostRpcRequest {
                    kind,
                    request_id,
                    pane_id,
                    sealed,
                },
                bundle_id: person,
                device_id: Uuid::now_v7(),
                preview: None,
                // The asking device reads Korean, as the expectations below do.
                language: "ko".into(),
            })
            .await;
    }
    let mut answers = HashMap::<Uuid, ProtectedOutput>::new();
    while answers.len() < ids.len() {
        match control.next().await {
            DaemonMessage::SealedRuntime { .. } => {}
            DaemonMessage::SealedHostRpcResult(result) => {
                let (generation, purpose, _) = result.sealed.parts();
                let clear: serde_json::Value = crate::e2e::open_value(
                    &root,
                    daemon.config.daemon_id,
                    generation,
                    purpose,
                    &result.sealed,
                )
                .unwrap();
                assert_eq!(clear["requestId"], json!(result.request_id));
                answers.insert(result.request_id, serde_json::from_value(clear).unwrap());
            }
            other => panic!("unexpected answer {other:?}"),
        }
    }
    assert!(
        matches!(&answers[&servers], ProtectedOutput::AgentServersResult {ports:Some(ports),error:None,..} if ports.is_empty())
    );
    // A person's conversation starts empty; an empty message is refused.
    let ProtectedOutput::ConversationResult {
        request_id,
        state: Some(state),
        error: None,
    } = &answers[&conversation_read]
    else {
        panic!(
            "unexpected conversation answer {:?}",
            answers[&conversation_read]
        );
    };
    assert_eq!(*request_id, conversation_read);
    assert!(state.conversation_id.is_some());
    assert_eq!(
        **state,
        ConversationState {
            conversation_id: state.conversation_id,
            ..Default::default()
        }
    );
    let ProtectedOutput::ConversationResult {
        state: None,
        error: Some(error),
        ..
    } = &answers[&conversation_empty]
    else {
        panic!("{:?}", answers[&conversation_empty]);
    };
    assert!(error.contains("보낼 내용"), "{error}");
    // No Agent Pane is open, so no conversation holds the word.
    assert_eq!(
        answers[&search],
        ProtectedOutput::AgentSearchResult {
            request_id: search,
            result: stoa_protocol::AgentSearchResult::default(),
        }
    );
    let ProtectedOutput::HostAgentsResult {
        inventory: Some(inventory),
        error: None,
        ..
    } = &answers[&agents_set]
    else {
        panic!("{:?}", answers[&agents_set]);
    };
    let codex_agent = inventory
        .agents
        .iter()
        .find(|agent| agent.id == "codex")
        .expect("codex entry in Daemon registry");
    assert_eq!(codex_agent.label, "Codex");
    assert!(!codex_agent.enabled);
    assert!(!codex_agent.custom);
    let ProtectedOutput::HostAgentsResult {
        inventory: None,
        error: Some(error),
        ..
    } = &answers[&agents_failed]
    else {
        panic!("{:?}", answers[&agents_failed]);
    };
    assert!(error.contains("missing"), "{error}");
    assert!(
        matches!(
            &answers[&git],
            ProtectedOutput::GitResult {
                result: stoa_protocol::GitResult::Error { .. },
                ..
            }
        ),
        "{:?}",
        answers[&git]
    );
    let ProtectedOutput::TerminalWebRtcFailure { code, detail, .. } = &answers[&web_rtc] else {
        unreachable!("expected WebRTC failure")
    };
    assert_eq!(*code, stoa_protocol::TerminalControlError::WebrtcFailed);
    assert!(detail.is_some());

    // A download streams on a socket of its own; an unknown session is not found.
    let request_id = Uuid::now_v7();
    control
        .send(DaemonServerMessage::OpenFileDownload {
            request_id,
            session_id: Uuid::now_v7(),
            range: None,
        })
        .await;
    let mut download = server.accept().await;
    assert_eq!(
        download.path,
        format!(
            "/ws/daemon/{}/downloads/{request_id}",
            daemon.config.daemon_id
        )
    );
    assert_eq!(
        download.query,
        Some(format!("runtimeId={}", daemon.runtime_id))
    );
    assert_eq!(
        download.headers[header::AUTHORIZATION],
        format!("Bearer {CREDENTIAL}")
    );
    let first = tokio::time::timeout(Duration::from_secs(10), download.socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<FileDownloadHeader>(first.to_text().unwrap()).unwrap(),
        FileDownloadHeader::NotFound
    );
    connection.abort();
}

/// Asserts that the next message reports `pane_id` running for `request_id`.
async fn expect_terminal_ready(control: &mut Control, request_id: Uuid, pane_id: PaneId) {
    let message = control.next().await;
    assert!(
        matches!(
            message,
            DaemonMessage::TerminalReady { request_id: answered, pane_id: pane, .. }
                if answered == request_id && pane == pane_id
        ),
        "{message:?}"
    );
}

#[tokio::test]
async fn terminal_requests_are_answered_in_order_by_the_runtime_worker() {
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::start(&server).await;
    daemon.agents.set_fixture_host_key();
    let connection = daemon.connect_holding_keys(Advertised::default(), Some(HostKeys::fixture));
    let (mut control, _) = server.control().await;
    control.welcome().await;
    let first_cwd = daemon.directory("first");
    let prepared_cwd = daemon.directory("prepared");
    let agent_cwd = daemon.directory("agent");
    let agent = PaneId::new();
    let [first, prepared, beside_agent, beside_first] = std::array::from_fn(|_| PaneId::new());
    let ids: [Uuid; 6] = std::array::from_fn(|_| Uuid::now_v7());
    let seal = |cwd: &str| {
        crate::e2e::seal_value(
            &AgentManager::FIXTURE_HOST_KEY,
            daemon.config.daemon_id,
            1,
            "pane.recoveryCwd",
            &cwd,
        )
        .unwrap()
    };
    let ensure = |request_id, pane_id, source_pane_id, recovery_cwd: Option<&str>| {
        DaemonServerMessage::EnsureStoredTerminal {
            request_id,
            pane_id,
            source_pane_id,
            recovery_cwd: recovery_cwd.map(seal),
            rows: 24,
            cols: 80,
        }
    };
    // The stored layout prepares the directory of a Terminal that has none running.
    control
        .send(DaemonServerMessage::ReconcileStoredState {
            terminals: vec![prepared],
            terminal_contexts: BTreeMap::from([(prepared, seal(&prepared_cwd))]),
            agents: Vec::new(),
            inventory_sequence: stoa_domain::GlobalSequence::default(),
        })
        .await;
    assert_eq!(control.next().await, ready(0));
    // Opened after the layout, which closes every Agent Pane it does not list.
    daemon.agents.insert_idle_pane(agent, &agent_cwd).await;
    for message in [
        ensure(ids[0], first, None, Some(&first_cwd)),
        // Without a directory of its own, a Terminal starts in the one prepared for it.
        ensure(ids[1], prepared, None, None),
        // A source Agent's directory comes before the fallback, and so does a source Terminal's.
        ensure(ids[2], beside_agent, Some(agent), Some(&prepared_cwd)),
        ensure(ids[3], beside_first, Some(first), Some(&prepared_cwd)),
        // Closing answers only a failure; an unknown Pane has nothing to close.
        DaemonServerMessage::CloseTerminal {
            request_id: ids[4],
            pane_id: beside_first,
        },
        DaemonServerMessage::CloseTerminal {
            request_id: ids[5],
            pane_id: PaneId::new(),
        },
    ] {
        control.send(message).await;
    }
    expect_terminal_ready(&mut control, ids[0], first).await;
    expect_terminal_ready(&mut control, ids[1], prepared).await;
    expect_terminal_ready(&mut control, ids[2], beside_agent).await;
    expect_terminal_ready(&mut control, ids[3], beside_first).await;
    control.probe_worker().await;
    assert_eq!(
        daemon
            .terminals
            .recovery_contexts(vec![first, prepared, beside_agent, beside_first])
            .await,
        BTreeMap::from([
            (first, first_cwd),
            (prepared, prepared_cwd),
            (beside_agent, agent_cwd),
        ])
    );
    connection.abort();
    for pane_id in [first, prepared, beside_agent] {
        daemon.terminals.close(pane_id).await.unwrap();
    }
}

#[tokio::test]
async fn a_pty_failure_contains_only_a_code_and_sealed_detail() {
    let daemon = Daemon::start(&ScriptedServer::start().await).await;
    let root = [71; 32];
    let request_id = Uuid::now_v7();
    let pane = PaneId::new();
    let marker = "stoa-canary-pty-start-error";
    daemon
        .terminals
        .set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, root)),
            rotating: false,
        });
    let error = DaemonError::configuration(marker);
    let message = terminal_error(
        &daemon.terminals,
        pane,
        request_id,
        stoa_protocol::TerminalControlError::PtySpawnFailed,
        &error,
    );
    let wire = serde_json::to_string(&message).unwrap();
    assert!(!wire.contains(marker));
    assert!(wire.contains("pty_spawn_failed"));
    let DaemonMessage::TerminalError {
        detail: Some(detail),
        ..
    } = message
    else {
        panic!("missing sealed PTY error")
    };
    let opened: serde_json::Value = crate::e2e::open_value(
        &root,
        daemon.terminals.relay_daemon_id(),
        1,
        "rpc.error",
        &detail,
    )
    .unwrap();
    assert_eq!(opened["requestId"], request_id.to_string());
    assert!(opened["message"].as_str().unwrap().contains(marker));
}

#[tokio::test]
async fn terminal_failures_are_answered_until_the_terminal_inventory_fails() {
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::assemble(&server, None, false).await;
    let connection = daemon.connect(Advertised::default());
    let (mut control, _) = server.control().await;
    control.welcome().await;
    let pane = PaneId::new();
    let (ensure, close) = (Uuid::now_v7(), Uuid::now_v7());
    control
        .send(DaemonServerMessage::EnsureStoredTerminal {
            request_id: ensure,
            pane_id: pane,
            source_pane_id: None,
            recovery_cwd: None,
            rows: 24,
            cols: 80,
        })
        .await;
    control
        .send(DaemonServerMessage::CloseTerminal {
            request_id: close,
            pane_id: pane,
        })
        .await;
    for (request_id, expected) in [
        (ensure, stoa_protocol::TerminalControlError::PtySpawnFailed),
        (close, stoa_protocol::TerminalControlError::PtyCloseFailed),
    ] {
        let DaemonMessage::TerminalError {
            request_id: answered,
            pane_id,
            code,
            detail,
        } = control.next().await
        else {
            panic!("expected a Terminal error");
        };
        assert_eq!(
            (answered, pane_id, code),
            (Some(request_id), pane, expected)
        );
        assert!(detail.is_none());
    }
    // Control stays usable until the Terminal inventory cannot be applied.
    control.probe_control().await;
    control.send(empty_stored_state()).await;
    let error = ended(connection).await;
    assert!(error.starts_with("I/O error:"), "{error}");
}

/// Keep the helper's writable state outside the macOS app bundle. Removing
/// the fixture on a failed assertion must release the waiting helper too.
fn maintenance_helper(root: &std::path::Path) -> String {
    format!(
        r#"#!/bin/sh
set -eu
directory='{}'
printf '%s\n' "$*" >> "$directory/calls"
case "$*" in
  "daemon restart")
    while [ -e "$directory/hold" ]; do
      kill -0 {} || exit 1
      sleep 0.05
    done ;;
  "daemon restart --all-hosts") echo "every Host stayed up" >&2; exit 3 ;;
esac
"#,
        root.to_str().unwrap().replace('\'', "'\\''"),
        std::process::id()
    )
}

const MAINTENANCE_TEST_KEY: crate::e2e::Key = [101; 32];

fn progress<'a>(
    operation_id: Uuid,
    action: DaemonMaintenanceAction,
    state: DaemonMaintenanceState,
    phase: &str,
    detail: &'a str,
) -> (DaemonMessage, &'a str) {
    use stoa_protocol::{MaintenanceErrorCode, MaintenancePhase};
    let phase: MaintenancePhase = serde_json::from_value(serde_json::json!(phase)).unwrap();
    let error_code = match phase {
        MaintenancePhase::Busy => Some(MaintenanceErrorCode::MaintenanceBusy),
        MaintenancePhase::Failed => Some(MaintenanceErrorCode::MaintenanceFailed),
        _ => None,
    };
    (
        DaemonMessage::MaintenanceProgress {
            operation_id,
            report_id: None,
            action,
            state,
            phase,
            error_code,
            sealed_detail: None,
        },
        detail,
    )
}

fn assert_maintenance_progress(
    mut actual: DaemonMessage,
    (expected, detail): (DaemonMessage, &str),
    daemon: stoa_domain::DaemonId,
) {
    let DaemonMessage::MaintenanceProgress {
        operation_id,
        report_id,
        sealed_detail,
        ..
    } = &mut actual
    else {
        panic!("expected maintenance progress")
    };
    assert!(report_id.take().is_some(), "durable maintenance report");
    let sealed = sealed_detail.take().expect("sealed maintenance detail");
    assert!(!sealed.as_str().contains(detail));
    let opened: serde_json::Value = crate::e2e::open_value(
        &MAINTENANCE_TEST_KEY,
        daemon,
        1,
        "maintenance.detail",
        &sealed,
    )
    .unwrap();
    assert_eq!(opened["operationId"], serde_json::json!(operation_id));
    assert_eq!(opened["localized"]["text"], detail);
    assert!(opened.get("message").is_none());
    assert_eq!(actual, expected);
}

#[tokio::test]
async fn maintenance_reports_its_progress_and_runs_one_operation_at_a_time() {
    use DaemonMaintenanceAction::{
        RestartAgentHosts, RestartAllHosts, RestartDaemon, RestartTerminalHost, Upgrade,
    };
    use DaemonMaintenanceState::{Failed, Running, Succeeded};
    use std::os::unix::fs::PermissionsExt;
    // Maintenance the Server starts is no device's request: it speaks this computer's language,
    // as the expectations here do.
    let building = stoa_text::text!("daemon.maintenance.running.upgrade");
    let restarting_daemon = stoa_text::text!("daemon.maintenance.running.restartDaemon");
    let restarting_all = stoa_text::text!("daemon.maintenance.running.restartAllHosts");
    let restarting_agent = stoa_text::text!("daemon.maintenance.running.restartAgentHosts");
    let restarting_terminal = stoa_text::text!("daemon.maintenance.running.restartTerminalHost");
    let complete = stoa_text::text!("daemon.maintenance.complete");
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::start(&server).await;
    daemon
        .terminals
        .set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, MAINTENANCE_TEST_KEY)),
            rotating: false,
        });
    let helper = daemon.paths.daemon_program();
    let hold = daemon.root.join("hold");
    std::fs::write(&hold, b"").unwrap();
    std::fs::create_dir_all(helper.parent().unwrap()).unwrap();
    std::fs::write(&helper, maintenance_helper(&daemon.root)).unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let connection = daemon.connect(Advertised::default());
    let (mut control, _) = server.control().await;
    control.welcome().await;
    let start = |operation_id, action, target_version: Option<&str>| {
        DaemonServerMessage::StartMaintenance {
            operation_id,
            action,
            target_version: target_version.map(str::to_owned),
        }
    };

    let mut seen = HashSet::new();
    let restart = Uuid::now_v7();
    control.send(start(restart, RestartDaemon, None)).await;
    assert_maintenance_progress(
        control.next_maintenance(&mut seen).await,
        progress(
            restart,
            RestartDaemon,
            Running,
            "restarting",
            &restarting_daemon,
        ),
        daemon.config.daemon_id,
    );
    // A second operation is refused while one runs.
    let refused = Uuid::now_v7();
    control.send(start(refused, Upgrade, Some("9.9.9"))).await;
    assert_maintenance_progress(
        control.next_maintenance(&mut seen).await,
        progress(
            refused,
            Upgrade,
            Failed,
            "busy",
            &stoa_text::text!("daemon.maintenance.busy"),
        ),
        daemon.config.daemon_id,
    );
    std::fs::remove_file(hold).unwrap();
    assert_maintenance_progress(
        control.next_maintenance(&mut seen).await,
        progress(restart, RestartDaemon, Succeeded, "complete", &complete),
        daemon.config.daemon_id,
    );

    // Each later operation reports how its helper ended.
    let all_hosts = Uuid::now_v7();
    control.send(start(all_hosts, RestartAllHosts, None)).await;
    assert_maintenance_progress(
        control.next_maintenance(&mut seen).await,
        progress(
            all_hosts,
            RestartAllHosts,
            Running,
            "restarting",
            &restarting_all,
        ),
        daemon.config.daemon_id,
    );
    assert_maintenance_progress(
        control.next_maintenance(&mut seen).await,
        progress(
            all_hosts,
            RestartAllHosts,
            Failed,
            "failed",
            &stoa_text::text!(
                "daemon.maintenance.failed.restartAllHosts.exitCode",
                code = 3,
                detail = ": every Host stayed up"
            ),
        ),
        daemon.config.daemon_id,
    );
    for (target, failure) in [
        (Some("1.2.3"), None),
        (None, Some("upgrade request omitted the target version")),
        (
            Some("latest"),
            Some("upgrade request had an invalid target version"),
        ),
    ] {
        let upgrade = Uuid::now_v7();
        control.send(start(upgrade, Upgrade, target)).await;
        assert_maintenance_progress(
            control.next_maintenance(&mut seen).await,
            progress(upgrade, Upgrade, Running, "building", &building),
            daemon.config.daemon_id,
        );
        let finished = match failure {
            None => progress(upgrade, Upgrade, Succeeded, "complete", &complete),
            Some(error) => progress(upgrade, Upgrade, Failed, "failed", error),
        };
        assert_maintenance_progress(
            control.next_maintenance(&mut seen).await,
            finished,
            daemon.config.daemon_id,
        );
    }
    for (action, expected_detail) in [
        (RestartAgentHosts, restarting_agent.as_str()),
        (RestartTerminalHost, restarting_terminal.as_str()),
    ] {
        let id = Uuid::now_v7();
        control.send(start(id, action, None)).await;
        assert_maintenance_progress(
            control.next_maintenance(&mut seen).await,
            progress(id, action, Running, "restarting", expected_detail),
            daemon.config.daemon_id,
        );
        assert_maintenance_progress(
            control.next_maintenance(&mut seen).await,
            progress(id, action, Succeeded, "complete", &complete),
            daemon.config.daemon_id,
        );
    }
    // Only well-formed requests reach the helper, as `stoa daemon` arguments.
    assert_eq!(
        std::fs::read_to_string(daemon.root.join("calls")).unwrap(),
        "daemon restart\ndaemon restart --all-hosts\ndaemon upgrade --version 1.2.3 --json\ndaemon restart --agent-hosts\ndaemon restart --terminal-host\n"
    );
    connection.abort();
}

/// How a scripted Server ends a control connection after its Welcome.
#[derive(Clone, Copy, Debug)]
enum Ending {
    DuplicateWelcome,
    PolicyClose,
    NormalClose,
    UnknownMessage,
}

#[tokio::test]
async fn policy_closes_revoke_routes_while_other_endings_keep_them() {
    let mut server = ScriptedServer::start().await;
    let daemon = Daemon::start(&server).await;
    for (ending, error, revokes) in [
        (
            Ending::DuplicateWelcome,
            "configuration error: duplicate control welcome",
            false,
        ),
        (
            Ending::PolicyClose,
            "configuration error: control connection closed",
            true,
        ),
        (
            Ending::NormalClose,
            "configuration error: control connection closed",
            false,
        ),
        (
            Ending::UnknownMessage,
            "invalid stored data: unknown variant `fromANewerServer`",
            false,
        ),
    ] {
        let connection = daemon.connect(Advertised::default());
        let (mut control, _) = server.control().await;
        control.welcome().await;
        // A binary frame means nothing on control.
        control
            .0
            .send(Message::Binary(vec![1, 2, 3].into()))
            .await
            .unwrap();
        control.probe_control().await;
        assert!(daemon.relays.is_enabled() && daemon.agent_route_open());
        match ending {
            Ending::DuplicateWelcome => control.welcome().await,
            Ending::PolicyClose => control
                .0
                .close(Some(CloseFrame {
                    code: CloseCode::Policy,
                    reason: "replaced".into(),
                }))
                .await
                .unwrap(),
            Ending::NormalClose => control.0.close(None).await.unwrap(),
            Ending::UnknownMessage => control
                .0
                .send(Message::Text(r#"{"type":"fromANewerServer"}"#.into()))
                .await
                .unwrap(),
        }
        let ended_with = ended(connection).await;
        assert!(ended_with.starts_with(error), "{ending:?}: {ended_with}");
        assert_eq!(daemon.relays.is_enabled(), !revokes, "{ending:?}");
        assert_eq!(daemon.agent_route_open(), !revokes, "{ending:?}");
    }
}

#[tokio::test]
async fn control_stays_alive_during_key_work_and_then_handles_what_arrived_in_order() {
    use axum::response::IntoResponse;
    let (entered, mut held) = tokio::sync::mpsc::unbounded_channel();
    let release = Arc::new(tokio::sync::Notify::new());
    let api = axum::Router::new().fallback({
        let release = Arc::clone(&release);
        move |request: axum::extract::Request| {
            let (entered, release) = (entered.clone(), Arc::clone(&release));
            async move {
                let path = request.uri().path();
                if path.ends_with("/key-state") {
                    let daemon = path.split('/').nth(3).unwrap().parse().unwrap();
                    return axum::Json(stoa_protocol::HostKeyState {
                        view: HostKeys::rotating_fixture(daemon).1,
                        recipients: stoa_protocol::KeyRecipients {
                            devices: vec![],
                            removal_revision: 0,
                            removals: vec![],
                        },
                    })
                    .into_response();
                }
                if request.method() == axum::http::Method::GET && path.ends_with("/sealed") {
                    // The reseal's page request is held until the test releases it.
                    entered.send(()).unwrap();
                    release.notified().await;
                    return axum::Json(Vec::<stoa_protocol::HostSealedRecord>::new())
                        .into_response();
                }
                axum::http::StatusCode::NO_CONTENT.into_response()
            }
        }
    });
    let mut server = ScriptedServer::start_with_api(api).await;
    let daemon = Daemon::start(&server).await;
    let connection = daemon.connect_holding_keys(
        Advertised::default(),
        Some(|daemon| HostKeys::rotating_fixture(daemon).0),
    );
    let (mut control, _) = server.control().await;
    control
        .send(DaemonServerMessage::Welcome {
            protocol_major: PROTOCOL_MAJOR,
            heartbeat_interval_ms: 1_000,
            capabilities: Vec::new(),
        })
        .await;
    // A removal the active generation predates cuts off Agent routes first.
    control
        .send(DaemonServerMessage::KeyRecipients(
            stoa_protocol::KeyRecipients {
                devices: vec![],
                removal_revision: 1,
                removals: vec![],
            },
        ))
        .await;
    tokio::time::timeout(Duration::from_secs(10), held.recv())
        .await
        .expect("the reseal asks for a page")
        .unwrap();
    assert!(!daemon.agent_route_open());
    // Grants the Daemon refuses, answering each in the order it handles them: expired ones, and a
    // current one held since before the cutoff.
    let requests = [Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7()];
    let grant = |request_id, expires_at| DaemonServerMessage::AuthorizeAgentRoute {
        request_id,
        ticket_hash: route_ticket_hash(&request_id.to_string()),
        expires_at,
        origin: "https://stoa.example".into(),
    };
    let current = grant(requests[1], unix_time() + 30);
    control.send(grant(requests[0], 0)).await;
    control.send(current.clone()).await;
    // A resend of a message still waiting is handled once.
    control.send(current).await;
    control
        .0
        .send(Message::Ping(b"server".to_vec().into()))
        .await
        .unwrap();
    // One heartbeat may have been sent before the key work.
    let (mut heartbeats, mut pong) = (0, false);
    tokio::time::timeout(Duration::from_secs(5), async {
        while heartbeats < 3 || !pong {
            match control.0.next().await {
                Some(Ok(Message::Text(text))) => {
                    match serde_json::from_str::<DaemonMessage>(&text).unwrap() {
                        DaemonMessage::Heartbeat { .. } => heartbeats += 1,
                        DaemonMessage::AgentRouteAuthorized { .. } => {
                            panic!("a request was handled before the key work ended")
                        }
                        _ => {}
                    }
                }
                Some(Ok(Message::Pong(data))) => pong = &data[..] == b"server",
                Some(Ok(Message::Ping(data))) => control.0.send(Message::Pong(data)).await.unwrap(),
                Some(Ok(_)) => {}
                other => panic!("the control connection ended: {other:?}"),
            }
        }
    })
    .await
    .expect("control sends heartbeats and answers Pings during key work");
    assert!(!connection.is_finished());
    release.notify_one();
    control.send(grant(requests[2], 0)).await;
    for request_id in requests {
        loop {
            if let DaemonMessage::AgentRouteAuthorized {
                request_id: answered,
                accepted,
            } = control.next().await
            {
                assert_eq!((answered, accepted), (request_id, false));
                break;
            }
        }
    }
    // The key work ended, so Agent routes take grants again.
    assert!(daemon.agent_route_open());
}

#[test]
fn cli_updates_check_release_precedence_and_only_allow_unpinned_updaters_to_move_ahead() {
    let mut expected = stoa_protocol::HostCli {
        path: "/opt/bin/codex".into(),
        installed: Some("1.2.3".into()),
        latest: Some("1.3.0".into()),
        outdated: true,
        updater: Some("npm".into()),
    };
    assert!(cli_update_reached(&expected, Some("1.3.0+build.2")));
    assert!(!cli_update_reached(&expected, Some("1.3.1")));
    for updater in ["Homebrew", "CLI"] {
        expected.updater = Some(updater.into());
        assert!(cli_update_reached(&expected, Some("1.3.1")));
        assert!(!cli_update_reached(&expected, Some("1.3.1-beta.1")));
        assert!(!cli_update_reached(&expected, Some("1.2.3")));
        assert!(!cli_update_reached(&expected, None));
    }
}
