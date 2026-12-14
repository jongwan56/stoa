//! Independent, bounded relay recovery. A data socket never owns the control connection.
use crate::agent_queue::AgentQueue;
use crate::agent_sealed::{AgentSealedRoute, Incoming};
use crate::{
    agent::AgentManager,
    config::DaemonConfig,
    error::{DaemonError, DaemonResult},
    terminal::{TerminalManager, TerminalRouteTarget},
};
use futures_util::{SinkExt, StreamExt};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use stoa_protocol::{
    AGENT_PENDING_QUESTION_HEADER, AgentClientMessage, AgentDaemonMessage, TerminalFrame,
};
use stoa_transport::AbortTask;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest, http::header};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const PING_INTERVAL: Duration = Duration::from_secs(15);
const SILENCE_TIMEOUT: Duration = Duration::from_secs(45);
type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

#[derive(Clone)]
struct Commands {
    agent: AgentQueue,
    terminal: mpsc::Sender<(uuid::Uuid, TerminalFrame)>,
}
pub struct Relays {
    enabled: watch::Sender<bool>,
    /// Counts the times the control connection became ready, which is when a relay that is
    /// waiting to retry can reach the Server again.
    server_reached: watch::Sender<u64>,
    _tasks: Vec<AbortTask<()>>,
    browser: std::sync::Mutex<Option<AbortTask<()>>>,
}
impl Relays {
    pub fn new(
        config: &DaemonConfig,
        credential: &str,
        runtime: uuid::Uuid,
        terminals: Arc<TerminalManager>,
        agents: Arc<AgentManager>,
    ) -> Self {
        let (enabled, _) = watch::channel(false);
        let (server_reached, _) = watch::channel(0u64);
        let mut tasks = Vec::new();
        let (agent, worker) = AgentQueue::new(agents.clone(), "shared");
        tasks.push(AbortTask(tokio::spawn(worker)));
        let (terminal, mut terminal_requests) = mpsc::channel::<(uuid::Uuid, TerminalFrame)>(64);
        let manager = terminals.clone();
        tasks.push(AbortTask(tokio::spawn(async move {
            while let Some((route_id, frame)) = terminal_requests.recv().await {
                if let Err(error) = manager.handle_wire(route_id, frame).await {
                    tracing::debug!(%error, "Terminal attachment frame rejected");
                }
            }
        })));
        // The bounded queues survive socket replacement. A reconnect
        // cannot reorder accepted commands or create additional draining workers.
        let commands = Commands { agent, terminal };
        for channel in ["terminal", "agent"] {
            let config = config.clone();
            let credential = credential.to_owned();
            let mut active = enabled.subscribe();
            let mut reached = server_reached.subscribe();
            let terminals = terminals.clone();
            let agents = agents.clone();
            let commands = commands.clone();
            tasks.push(AbortTask(tokio::spawn(async move {
                let mut delay=Duration::from_secs(1);
                loop {
                    while !*active.borrow_and_update() {
                        if active.changed().await.is_err() {return;}
                    }
                    // Only a control connection that becomes ready from here on is news.
                    reached.borrow_and_update();
                    let started=tokio::time::Instant::now();
                    let result=tokio::select! {
                        result=serve(&config,&credential,runtime,channel,&terminals,&agents,&commands)=>result,
                        _=active.changed()=>continue,
                    };
                    let reason=result.as_ref().err().map(classify).unwrap_or("closed");
                    tracing::warn!(
                        channel,
                        reason,
                        daemon_id = %config.daemon_id,
                        %runtime,
                        server_origin = %config.server_url.origin().ascii_serialization(),
                        elapsed_ms=started.elapsed().as_millis(),
                        error=?result.err(),
                        "Daemon relay reconnecting"
                    );
                    crate::telemetry::event("daemon.connection_closed").duration(started.elapsed()).attr("route",channel).attr("reason",reason).emit();
                    if started.elapsed()>=Duration::from_secs(30) {delay=Duration::from_secs(1);}
                    tokio::select! {
                        _=tokio::time::sleep(delay)=>{delay=(delay*2).min(Duration::from_secs(10));},
                        _=active.changed()=>{},
                        // The Server answered the control connection, so it answers this one.
                        _=reached.changed()=>{delay=Duration::from_secs(1);},
                    }
                }
            })));
        }
        Self {
            enabled,
            server_reached,
            _tasks: tasks,
            browser: std::sync::Mutex::new(None),
        }
    }
    /// Opens the browser tunnel relay unless it already runs.
    pub fn enable_browser(&self, config: &DaemonConfig, credential: &str, runtime: uuid::Uuid) {
        let mut browser = self.browser.lock().expect("browser relay lock");
        if browser.is_none() {
            *browser = Some(AbortTask(tokio::spawn(crate::browser::run(
                config.clone(),
                credential.to_owned(),
                runtime,
                self.server_reached.subscribe(),
            ))));
        }
    }
    pub fn enable(&self, enabled: bool) {
        if !enabled {
            self.browser.lock().expect("browser relay lock").take();
        } else {
            self.server_reached
                .send_modify(|count| *count = count.wrapping_add(1));
        }
        self.enabled.send_if_modified(|old| {
            if *old == enabled {
                false
            } else {
                *old = enabled;
                true
            }
        });
    }
}
pub(crate) fn classify(error: &DaemonError) -> &'static str {
    match error {
        DaemonError::WebSocket(tokio_tungstenite::tungstenite::Error::Http(r))
            if matches!(r.status().as_u16(), 401 | 403) =>
        {
            "unauthorized"
        }
        DaemonError::WebSocket(_) => "transport",
        DaemonError::Configuration(s) if s.contains("heartbeat") => "heartbeatTimeout",
        DaemonError::Configuration(s) if s.contains("timed out") => "timeout",
        DaemonError::Configuration(s) if s.contains("lagged") => "lagged",
        _ => "closed",
    }
}
async fn serve(
    config: &DaemonConfig,
    credential: &str,
    runtime: uuid::Uuid,
    channel: &str,
    terminals: &Arc<TerminalManager>,
    agents: &Arc<AgentManager>,
    commands: &Commands,
) -> DaemonResult<()> {
    let url = if channel == "terminal" {
        terminal_url(config, runtime)?
    } else {
        agent_url(config, runtime)?
    };
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {credential}")
            .parse()
            .map_err(|_| DaemonError::configuration("invalid credential header"))?,
    );
    let (socket, response) = tokio::time::timeout(
        CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async_with_config(
            request,
            Some(
                tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
                    .max_message_size(None)
                    .max_frame_size(None),
            ),
            false,
        ),
    )
    .await
    .map_err(|_| DaemonError::configuration("relay connect timed out"))??;
    crate::telemetry::event("daemon.connection_open")
        .attr("route", channel)
        .emit();
    if channel == "terminal" {
        terminal(socket, terminals, &commands.terminal).await
    } else {
        let api = crate::api::ServerApi::new(config.server_url.clone())?;
        let route = AgentSealedRoute::shared(
            response
                .headers()
                .get(AGENT_PENDING_QUESTION_HEADER)
                .is_some_and(|value| value == "1"),
        );
        agent(
            socket,
            agents,
            &commands.agent,
            api,
            credential.to_owned(),
            route,
        )
        .await
    }
}
pub(crate) async fn write<S>(sink: &mut S, message: Message) -> DaemonResult<()>
where
    S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    tokio::time::timeout(WRITE_TIMEOUT, sink.send(message))
        .await
        .map_err(|_| DaemonError::configuration("relay write timed out"))??;
    Ok(())
}
async fn terminal(
    socket: Socket,
    terminals: &Arc<TerminalManager>,
    commands: &mpsc::Sender<(uuid::Uuid, TerminalFrame)>,
) -> DaemonResult<()> {
    let (mut sink, mut stream) = socket.split();
    let (id, mut events) = terminals.register_wire_route(TerminalRouteTarget::All);
    let _route = TerminalRouteGuard {
        manager: terminals.clone(),
        id,
    };
    let (send, mut responses) = mpsc::channel(16);
    let mut writer = AbortTask(tokio::spawn(async move {
        loop {
            tokio::select! {
                event=events.recv()=>match event {Some(frame)=>write(&mut sink,Message::Binary(frame.encode().map_err(|e|DaemonError::configuration(e.to_string()))?.into())).await?,None=>return Ok::<_,DaemonError>(())},
                message=responses.recv()=>match message {Some(message)=>write(&mut sink,message).await?,None=>return Ok(())}
            }
        }
    }));
    read(&mut stream, &send, &mut writer, "terminal", |message| {
        if let Message::Binary(bytes) = message {
            let frame = TerminalFrame::decode(&bytes)
                .map_err(|e| DaemonError::configuration(e.to_string()))?;
            commands
                .try_send((id, frame))
                .map_err(|_| DaemonError::configuration("terminal command queue full"))?;
        }
        Ok(())
    })
    .await
}
async fn agent(
    socket: Socket,
    agents: &Arc<AgentManager>,
    commands: &AgentQueue,
    api: crate::api::ServerApi,
    credential: String,
    mut route: AgentSealedRoute,
) -> DaemonResult<()> {
    let (mut sink, mut stream) = socket.split();
    let mut events = agents.subscribe();
    for event in agents.replay_statuses().await {
        let notice = crate::e2e::notices::notice(agents, &event, &api, &credential)
            .await
            .ok()
            .flatten();
        for text in route
            .events(event, agents, true, notice.as_ref())
            .map_err(|()| agent_encoding_failed())?
        {
            write(&mut sink, Message::Text(text.into())).await?;
        }
    }
    let (send, mut responses) = mpsc::channel(16);
    let route = Arc::new(tokio::sync::Mutex::new(route));
    let writer_route = route.clone();
    let writer_agents = agents.clone();
    let (incoming, mut received) = mpsc::channel::<String>(64);
    let driver_route = route.clone();
    let driver_agents = agents.clone();
    let driver_queue = commands.clone();
    let reply = send.clone();
    // A command that cannot be queued ends the relay: every client then reattaches and resends
    // what it still waits for, instead of waiting on a receipt that will never come.
    let driver = async move {
        while let Some(text) = received.recv().await {
            let response = driver_route
                .lock()
                .await
                .receive(&text, &driver_agents, true)
                .await;
            match response {
                Ok(Incoming::Reply(text)) => {
                    if reply.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Ok(Incoming::Command(command, notice, language)) => {
                    if let Some(notice) = notice {
                        let text =
                            serde_json::to_string(&notice).expect("Agent notice is serializable");
                        if reply.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    let attach = matches!(command, AgentClientMessage::Attach { .. })
                        .then(|| (command.pane_id(), command.attachment_id()));
                    if driver_queue.submit(command, language).is_err() {
                        if let Some(address) = attach {
                            driver_route.lock().await.attach_refused(address);
                        }
                        return Err(DaemonError::configuration("Agent command queue is full"));
                    }
                }
                Ok(Incoming::Close(_, detach, text)) => {
                    if let Some(detach) = detach
                        && driver_queue.detach(detach).is_err()
                    {
                        return Err(DaemonError::configuration("Agent command queue closed"));
                    }
                    if let Some(text) = text
                        && reply.send(Message::Text(text.into())).await.is_err()
                    {
                        break;
                    }
                }
                Ok(Incoming::Ignore) => {}
                Err(()) => tracing::debug!("Rejected invalid Agent stream frame"),
            }
        }
        Ok(())
    };
    let writer = async move {
        loop {
            tokio::select! {
                biased;
                message=responses.recv()=>match message {Some(message)=>write(&mut sink,message).await?,None=>return Ok(())},
                event=events.recv()=>match event {
                    Ok(event)=>{
                        let trace = match &event {
                            AgentDaemonMessage::Snapshot { pane_id, attachment_id, .. } =>
                                Some((*pane_id, *attachment_id)),
                            _ => None,
                        };
                        let started = Instant::now();
                        let notice = crate::e2e::notices::notice(&writer_agents, &event, &api, &credential).await.ok().flatten();
                        let frames = writer_route.lock().await.events(event, &writer_agents, true, notice.as_ref())
                            .map_err(|()| agent_encoding_failed())?;
                        let encode_ms = started.elapsed().as_secs_f64() * 1_000.0;
                        let bytes = frames.iter().map(String::len).sum::<usize>();
                        let chunks = frames.len();
                        let result = async {
                            for text in frames {
                                write(&mut sink, Message::Text(text.into())).await?;
                            }
                            Ok::<(), DaemonError>(())
                        }.await;
                        if let Some((pane, trace)) = trace {
                            if started.elapsed() >= Duration::from_secs(3) || result.is_err() {
                                tracing::warn!(%pane, %trace, elapsed_ms = started.elapsed().as_millis(),
                                    bytes, chunks, "Agent snapshot relay write slow or failed");
                            }
                            crate::telemetry::event("daemon.agent_snapshot_write")
                                .duration(started.elapsed())
                                .value("encodeMs", encode_ms)
                                .value("bytes", bytes as f64)
                                .value("chunks", chunks as f64)
                                .attr("pane", pane.to_string())
                                .attr("result", if result.is_ok() { "sent" } else { "writeFailed" })
                                .trace(trace.as_u128())
                                .emit();
                        }
                        result?;
                    },
                    Err(_)=>return Err(DaemonError::configuration("agent event stream lagged or closed")),
                },
            }
        }
    };
    let mut writer = AbortTask(tokio::spawn(async move {
        tokio::select! {
            result = writer => result,
            result = driver => result,
        }
    }));
    let result = read(&mut stream, &send, &mut writer, "agent", |message| {
        if let Message::Text(text) = message {
            incoming
                .try_send(text.to_string())
                .map_err(|_| DaemonError::configuration("Agent ciphertext queue full"))?;
        }
        Ok(())
    })
    .await;
    // The driver stops before the route is emptied, so no attach is submitted after its
    // attachment's detach and no refusal is left uncleared.
    if !writer.0.is_finished() {
        writer.0.abort();
        let _ = (&mut writer.0).await;
    }
    let remaining = std::mem::take(&mut *route.lock().await);
    // The queue may be the reason this relay ended; detaches need no room in it.
    for detach in remaining.close() {
        if commands.detach(detach).is_err() {
            tracing::error!("Agent queue closed before an ended relay's detaches");
            break;
        }
    }
    result
}

fn agent_encoding_failed() -> DaemonError {
    DaemonError::configuration("Agent relay encoding failed")
}

async fn read<F>(
    stream: &mut futures_util::stream::SplitStream<Socket>,
    send: &mpsc::Sender<Message>,
    writer: &mut AbortTask<DaemonResult<()>>,
    channel: &'static str,
    mut handle: F,
) -> DaemonResult<()>
where
    F: FnMut(Message) -> DaemonResult<()>,
{
    let mut heartbeat = tokio::time::interval(PING_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_received = tokio::time::Instant::now();
    loop {
        tokio::select! {
            incoming=stream.next()=>{
                let message=incoming.ok_or_else(||DaemonError::configuration("relay closed"))??;
                last_received=tokio::time::Instant::now();
                match message {
                    Message::Ping(data)=>send.try_send(Message::Pong(data)).map_err(|_|DaemonError::configuration("relay writer full"))?,
                    Message::Pong(_)=>{},
                    Message::Close(frame)=>{crate::telemetry::event("daemon.connection_close_frame").value("closeCode",f64::from(frame.as_ref().map(|f|u16::from(f.code)).unwrap_or(1005))).attr("route",channel).emit();tracing::info!(code=frame.as_ref().map(|f|u16::from(f.code)),"Relay close frame");return Err(DaemonError::configuration("relay closed"));},
                    message=>handle(message)?,
                }
            },
            _=heartbeat.tick()=>{
                if last_received.elapsed()>SILENCE_TIMEOUT {return Err(DaemonError::configuration("relay heartbeat timed out"));}
                send.try_send(Message::Ping(Vec::new().into())).map_err(|_|DaemonError::configuration("relay writer full"))?;
            },
            result=&mut writer.0=>return result.map_err(|e|DaemonError::configuration(format!("relay writer task: {e}")))?,
        }
    }
}

struct TerminalRouteGuard {
    manager: Arc<TerminalManager>,
    id: uuid::Uuid,
}

impl Drop for TerminalRouteGuard {
    fn drop(&mut self) {
        self.manager.unregister_route(self.id);
    }
}

fn terminal_url(config: &DaemonConfig, runtime_id: uuid::Uuid) -> DaemonResult<url::Url> {
    let mut url = config
        .server_url
        .join(&format!("ws/daemon/{}/terminal", config.daemon_id))?;
    match url.scheme() {
        "https" => url
            .set_scheme("wss")
            .expect("known URL scheme is replaceable"),
        "http" => url
            .set_scheme("ws")
            .expect("known URL scheme is replaceable"),
        _ => return Err(DaemonError::configuration("unsupported server URL scheme")),
    }
    crate::runtime::add_runtime_id(url, runtime_id)
}

fn agent_url(config: &DaemonConfig, runtime_id: uuid::Uuid) -> DaemonResult<url::Url> {
    let mut url = config
        .server_url
        .join(&format!("ws/daemon/{}/agent", config.daemon_id))?;
    match url.scheme() {
        "https" => url
            .set_scheme("wss")
            .expect("known URL scheme is replaceable"),
        "http" => url
            .set_scheme("ws")
            .expect("known URL scheme is replaceable"),
        _ => return Err(DaemonError::configuration("unsupported server URL scheme")),
    }
    crate::runtime::add_runtime_id(url, runtime_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{Request, Response},
    };
    #[cfg(unix)]
    impl Relays {
        /// Whether the data relays are meant to be connected.
        pub(crate) fn is_enabled(&self) -> bool {
            *self.enabled.borrow()
        }
    }
    #[tokio::test]
    async fn a_failed_relay_reconnects_without_replacing_its_sibling() {
        exercise_reconnect("terminal").await;
        exercise_reconnect("agent").await;
    }
    #[expect(clippy::result_large_err)]
    async fn exercise_reconnect(failed: &'static str) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let config = DaemonConfig {
            server_url: format!("http://{address}/").parse().unwrap(),
            daemon_id: stoa_domain::DaemonId::new(),
        };
        let root = std::env::temp_dir().join(format!("stoa-relay-test-{}", uuid::Uuid::now_v7()));
        let agents = AgentManager::new(
            crate::api::ServerApi::new(config.server_url.clone()).unwrap(),
            config.daemon_id,
            "test-secret".into(),
            crate::db::test_pool().await,
            root.join("uploads"),
            root,
        );
        let relays = Relays::new(
            &config,
            "test-secret",
            uuid::Uuid::now_v7(),
            Arc::new(crate::terminal::tests::manager_without_host().await),
            agents,
        );
        relays.enable(true);
        let mut sockets = std::collections::HashMap::new();
        for _ in 0..2 {
            let (stream, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let key = Arc::new(std::sync::Mutex::new(String::new()));
            let copy = key.clone();
            let socket = accept_hdr_async(stream, move |r: &Request, response: Response| {
                assert_eq!(r.headers()[header::AUTHORIZATION], "Bearer test-secret");
                *copy.lock().unwrap() = r.uri().path().rsplit('/').next().unwrap().into();
                Ok(response)
            })
            .await
            .unwrap();
            sockets.insert(key.lock().unwrap().clone(), socket);
        }
        let healthy = if failed == "terminal" {
            "agent"
        } else {
            "terminal"
        };
        let mut agent = sockets.remove(healthy).unwrap();
        drop(sockets.remove(failed).unwrap());
        let (stream, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let _replacement = accept_hdr_async(stream, move |r: &Request, response: Response| {
            assert!(r.uri().path().ends_with(&format!("/{failed}")));
            Ok(response)
        })
        .await
        .unwrap();
        agent.send(Message::Ping(vec![42].into())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match agent.next().await.unwrap().unwrap() {
                    Message::Pong(data) if data.as_ref() == [42] => break,
                    Message::Ping(data) => agent.send(Message::Pong(data)).await.unwrap(),
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        relays.enable(false);
        assert!(
            tokio::time::timeout(Duration::from_secs(2), agent.next())
                .await
                .is_ok()
        );
    }
}
