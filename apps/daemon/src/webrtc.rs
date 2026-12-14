use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use bytes::BytesMut;
use stoa_domain::PaneId;
use stoa_protocol::{TerminalFrame, TerminalFrameKind};
use tokio::{
    sync::{Mutex, Notify, watch},
    time::Instant,
};
use uuid::Uuid;
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent},
    peer_connection::{
        MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
        RTCConfigurationBuilder, RTCIceGatheringState, RTCIceServer, RTCPeerConnectionState,
        RTCSessionDescription, Registry, register_default_interceptors,
    },
    runtime::{Runtime, Sender, channel, default_runtime},
};

use crate::{
    error::{DaemonError, DaemonResult},
    terminal::{TerminalManager, TerminalRouteTarget},
};

const DATA_CHANNEL_LABEL: &str = "stoa-terminal-v1";
/// How long a channel the Daemon closes waits for the browser to confirm.
const CHANNEL_CLOSE_WAIT: Duration = Duration::from_secs(1);

/// When an answered session ends. The Web echoes an `ack` every 2.5 seconds on its active
/// channel, so a session in use is never idle for long.
#[derive(Clone, Copy, Debug)]
struct SessionLimits {
    /// From the answer until the data channel opens.
    setup: Duration,
    /// With no frame received or sent on the open channel.
    idle: Duration,
    /// With the connection disconnected and not recovering.
    disconnected: Duration,
}

const SESSION_LIMITS: SessionLimits = SessionLimits {
    setup: Duration::from_secs(30),
    idle: Duration::from_secs(30),
    disconnected: Duration::from_secs(10),
};

/// Where a peer gathers its ICE candidates.
#[derive(Clone, Copy, Debug)]
struct Network {
    stun: Option<&'static str>,
    udp: SocketAddr,
}

impl Network {
    /// Every local interface, plus the address public STUN reflects.
    const PUBLIC: Self = Self {
        stun: Some("stun:stun.cloudflare.com:3478"),
        udp: SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
    };
}

pub struct WebRtcManager {
    terminals: Arc<TerminalManager>,
    runtime: Arc<dyn Runtime>,
    network: Network,
    limits: SessionLimits,
    sessions: Mutex<HashMap<Uuid, Arc<dyn PeerConnection>>>,
}

impl WebRtcManager {
    pub fn new(terminals: Arc<TerminalManager>) -> DaemonResult<Arc<Self>> {
        Self::with(terminals, Network::PUBLIC, SESSION_LIMITS)
    }

    fn with(
        terminals: Arc<TerminalManager>,
        network: Network,
        limits: SessionLimits,
    ) -> DaemonResult<Arc<Self>> {
        let runtime = default_runtime()
            .ok_or_else(|| DaemonError::configuration("WebRTC runtime is unavailable"))?;
        Ok(Arc::new(Self {
            terminals,
            runtime,
            network,
            limits,
            sessions: Mutex::new(HashMap::new()),
        }))
    }

    pub async fn answer(
        self: &Arc<Self>,
        request_id: Uuid,
        pane_id: PaneId,
        attachment_id: Uuid,
        offer_sdp: &str,
        cancelled: impl Future<Output = ()>,
    ) -> DaemonResult<Option<String>> {
        let offer = serde_json::from_str::<RTCSessionDescription>(offer_sdp)
            .map_err(|error| DaemonError::configuration(format!("WebRTC offer: {error}")))?;
        let (gather_tx, mut gather_rx) = channel::<()>(1);
        let mut media = MediaEngine::default();
        media.register_default_codecs().map_err(web_rtc_error)?;
        let registry =
            register_default_interceptors(Registry::new(), &mut media).map_err(web_rtc_error)?;
        let session = Session::new(self.limits);
        let peer: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_configuration(
                    RTCConfigurationBuilder::new()
                        .with_ice_servers(
                            self.network
                                .stun
                                .map(|url| RTCIceServer {
                                    urls: vec![url.into()],
                                    ..Default::default()
                                })
                                .into_iter()
                                .collect(),
                        )
                        .build(),
                )
                .with_media_engine(media)
                .with_interceptor_registry(registry)
                .with_handler(Arc::new(TerminalPeerHandler {
                    runtime: Arc::clone(&self.runtime),
                    gather_tx,
                    terminals: Arc::clone(&self.terminals),
                    pane_id,
                    attachment_id,
                    session: Arc::clone(&session),
                }))
                .with_runtime(Arc::clone(&self.runtime))
                .with_udp_addrs(vec![self.network.udp])
                .with_data_channel_send_buffer_limit(512 * 1024)
                .build()
                .await
                .map_err(web_rtc_error)?,
        );
        let answer = async {
            peer.set_remote_description(offer)
                .await
                .map_err(web_rtc_error)?;
            let answer = peer.create_answer(None).await.map_err(web_rtc_error)?;
            peer.set_local_description(answer)
                .await
                .map_err(web_rtc_error)?;
            // Some networks never report gathering complete when STUN traffic is filtered.
            // Host candidates are still usable, so publish the bounded partial description.
            let started = Instant::now();
            let result = tokio::select! {
                biased;
                () = cancelled => "cancelled",
                outcome = tokio::time::timeout(Duration::from_millis(2_500), gather_rx.recv()) => match outcome {
                    Ok(Some(())) => "complete", Ok(None) => "closed", Err(_) => "timeout",
                },
            };
            crate::telemetry::event("daemon.terminal_ice_gather")
                .duration(started.elapsed())
                .attr("pane", pane_id.to_string())
                .attr("route", "webrtc")
                .attr("result", result)
                .emit();
            if result == "cancelled" { return Ok(None); }
            let local = peer
                .local_description()
                .await
                .ok_or_else(|| DaemonError::configuration("WebRTC answer is unavailable"))?;
            DaemonResult::Ok(Some(serde_json::to_string(&local)?))
        }
        .await;
        let answer_sdp = match answer {
            Ok(Some(answer_sdp)) => answer_sdp,
            Ok(None) => {
                let _ = peer.close().await;
                return Ok(None);
            }
            Err(error) => {
                // A built peer keeps its socket and driver until it is closed.
                let _ = peer.close().await;
                return Err(error);
            }
        };
        let session_id = Uuid::now_v7();
        self.sessions
            .lock()
            .await
            .insert(session_id, Arc::clone(&peer));
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let reason = session.ended().await;
            session.stop_channels();
            manager.sessions.lock().await.remove(&session_id);
            let _ = peer.close().await;
            tracing::debug!(%request_id, %pane_id, ?reason, "WebRTC terminal session ended");
        });
        Ok(Some(answer_sdp))
    }
}

/// Why a session ended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SessionEnd {
    /// Its terminal channel closed: the browser closed it, or a frame or send failed.
    ChannelClosed,
    /// ICE or DTLS failed, or the connection was closed.
    ConnectionFailed,
    /// The connection stayed disconnected past its grace period.
    Disconnected,
    /// The data channel never opened.
    SetupTimedOut,
    /// No frame was received or sent for the idle limit.
    Idle,
}

/// The rules that end a session, driven by its events and the clock.
#[derive(Debug)]
struct Lifecycle {
    limits: SessionLimits,
    answered_at: Instant,
    last_frame: Option<Instant>,
    disconnected_since: Option<Instant>,
    ended: Option<SessionEnd>,
}

impl Lifecycle {
    fn new(limits: SessionLimits, now: Instant) -> Self {
        Self {
            limits,
            answered_at: now,
            last_frame: None,
            disconnected_since: None,
            ended: None,
        }
    }

    /// The channel opened, or a frame was received or sent. Returns whether this was the first,
    /// which replaces the setup deadline with the idle one.
    fn activity(&mut self, now: Instant) -> bool {
        self.last_frame.replace(now).is_none()
    }

    fn connection(&mut self, state: RTCPeerConnectionState, now: Instant) {
        match state {
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                self.end(SessionEnd::ConnectionFailed);
            }
            RTCPeerConnectionState::Disconnected => {
                self.disconnected_since.get_or_insert(now);
            }
            _ => self.disconnected_since = None,
        }
    }

    fn end(&mut self, reason: SessionEnd) {
        self.ended.get_or_insert(reason);
    }

    /// Why the session must end at `now`, or the next instant at which it could.
    fn check(&self, now: Instant) -> Result<SessionEnd, Instant> {
        if let Some(reason) = self.ended {
            return Ok(reason);
        }
        let (deadline, reason) = match self.last_frame {
            None => (
                self.answered_at + self.limits.setup,
                SessionEnd::SetupTimedOut,
            ),
            Some(frame) => (frame + self.limits.idle, SessionEnd::Idle),
        };
        if now >= deadline {
            return Ok(reason);
        }
        match self
            .disconnected_since
            .map(|since| since + self.limits.disconnected)
        {
            Some(grace) if now >= grace => Ok(SessionEnd::Disconnected),
            Some(grace) => Err(deadline.min(grace)),
            None => Err(deadline),
        }
    }
}

/// An answered offer: its lifecycle, and the signal that stops its channel loops.
struct Session {
    lifecycle: std::sync::Mutex<Lifecycle>,
    changed: Notify,
    stopped: watch::Sender<bool>,
}

impl Session {
    fn new(limits: SessionLimits) -> Arc<Self> {
        Arc::new(Self {
            lifecycle: std::sync::Mutex::new(Lifecycle::new(limits, Instant::now())),
            changed: Notify::new(),
            stopped: watch::Sender::new(false),
        })
    }

    fn lifecycle(&self) -> std::sync::MutexGuard<'_, Lifecycle> {
        self.lifecycle
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Later frames only move the idle deadline later, so only the first wakes the supervisor.
    fn activity(&self) {
        if self.lifecycle().activity(Instant::now()) {
            self.changed.notify_one();
        }
    }

    fn connection(&self, state: RTCPeerConnectionState) {
        self.lifecycle().connection(state, Instant::now());
        self.changed.notify_one();
    }

    fn channel_closed(&self) {
        self.lifecycle().end(SessionEnd::ChannelClosed);
        self.changed.notify_one();
    }

    /// Resolves with the reason once a rule ends the session.
    async fn ended(&self) -> SessionEnd {
        loop {
            let next = match self.lifecycle().check(Instant::now()) {
                Ok(reason) => return reason,
                Err(next) => next,
            };
            tokio::select! {
                () = tokio::time::sleep_until(next) => {}
                () = self.changed.notified() => {}
            }
        }
    }

    /// A closed peer may never report its channel closed, so its loops are told directly.
    fn stop_channels(&self) {
        self.stopped.send_replace(true);
    }
}

#[derive(Clone)]
struct TerminalPeerHandler {
    runtime: Arc<dyn Runtime>,
    gather_tx: Sender<()>,
    terminals: Arc<TerminalManager>,
    pane_id: PaneId,
    attachment_id: Uuid,
    session: Arc<Session>,
}

#[async_trait]
impl PeerConnectionEventHandler for TerminalPeerHandler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gather_tx.try_send(());
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        self.session.connection(state);
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        if channel.label().await.as_deref() != Ok(DATA_CHANNEL_LABEL) {
            let _ = channel.close().await;
            return;
        }
        let terminals = Arc::clone(&self.terminals);
        let pane_id = self.pane_id;
        let attachment_id = self.attachment_id;
        let session = Arc::clone(&self.session);
        self.runtime.spawn(Box::pin(async move {
            serve_data_channel(channel, terminals, pane_id, attachment_id, session).await;
        }));
    }
}

/// How a channel loop ended.
enum ChannelExit {
    /// The session ended and its peer is being closed.
    Stopped,
    /// The browser closed the channel or the connection.
    ClosedByPeer,
    /// A frame, the terminal or a send failed, or the route was dropped as too slow.
    Failed,
}

async fn serve_data_channel(
    channel: Arc<dyn DataChannel>,
    terminals: Arc<TerminalManager>,
    pane_id: PaneId,
    attachment_id: Uuid,
    session: Arc<Session>,
) {
    let (route_id, mut outbound) = terminals.register_wire_route(TerminalRouteTarget::Attachment {
        pane_id,
        attachment_id,
    });
    let mut stopped = session.stopped.subscribe();
    let mut opened = false;
    let exit = loop {
        tokio::select! {
            () = async {
                let _ = stopped.wait_for(|stopped| *stopped).await;
            } => break ChannelExit::Stopped,
            event = channel.poll() => match event {
                Some(DataChannelEvent::OnOpen) => {
                    opened = true;
                    session.activity();
                }
                Some(DataChannelEvent::OnMessage(message)) => {
                    session.activity();
                    let Ok(frame) = TerminalFrame::decode(&message.data) else {
                        break ChannelExit::Failed;
                    };
                    if frame.pane_id != pane_id
                        || frame.attachment_id != attachment_id
                        || !matches!(frame.kind, TerminalFrameKind::Attach
                            | TerminalFrameKind::Input
                            | TerminalFrameKind::ResizeClaim
                            | TerminalFrameKind::ResizeUpdate
                            | TerminalFrameKind::Ack)
                    {
                        break ChannelExit::Failed;
                    }
                    if terminals.handle_wire(route_id, frame).await.is_err() {
                        break ChannelExit::Failed;
                    }
                }
                Some(DataChannelEvent::OnClose) | None => break ChannelExit::ClosedByPeer,
                _ => {}
            },
            frame = outbound.recv(), if opened => match frame {
                Some(frame) => match frame.encode() {
                    Ok(bytes) if channel.send(BytesMut::from(bytes.as_slice())).await.is_ok() => {
                        session.activity();
                    }
                    _ => break ChannelExit::Failed,
                },
                None => break ChannelExit::Failed,
            }
        }
    };
    terminals.unregister_route(route_id);
    // Closing the peer sends nothing, so close the channel first and give the browser a moment
    // to confirm: it then returns to the relay at once instead of when its heartbeat notices.
    if matches!(exit, ChannelExit::Failed) && channel.close().await.is_ok() {
        let _ = tokio::time::timeout(CHANNEL_CLOSE_WAIT, async {
            while !matches!(channel.poll().await, Some(DataChannelEvent::OnClose) | None) {}
        })
        .await;
    }
    session.channel_closed();
}

fn web_rtc_error(error: impl std::fmt::Display) -> DaemonError {
    DaemonError::configuration(format!("WebRTC: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::tests::manager_without_host;

    const LOOPBACK: Network = Network {
        stun: None,
        udp: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    };

    #[test]
    fn a_session_in_use_has_no_fixed_lifetime() {
        let start = Instant::now();
        let mut lifecycle = Lifecycle::new(SESSION_LIMITS, start);
        let mut now = start + Duration::from_secs(1);
        // Only the opening frame can bring the deadline forward.
        assert!(lifecycle.activity(now));
        // An hour of the Web's 2.5-second heartbeat, far past any fixed lifetime.
        for _ in 0..1_440 {
            now += Duration::from_millis(2_500);
            assert!(lifecycle.check(now).is_err());
            assert!(!lifecycle.activity(now));
        }
        assert_eq!(
            lifecycle.check(now + SESSION_LIMITS.idle - Duration::from_millis(1)),
            Err(now + SESSION_LIMITS.idle)
        );
        assert_eq!(
            lifecycle.check(now + SESSION_LIMITS.idle),
            Ok(SessionEnd::Idle)
        );
    }

    #[test]
    fn unopened_failed_and_lasting_disconnected_sessions_end() {
        let start = Instant::now();
        let unopened = Lifecycle::new(SESSION_LIMITS, start);
        assert_eq!(unopened.check(start), Err(start + SESSION_LIMITS.setup));
        assert_eq!(
            unopened.check(start + SESSION_LIMITS.setup),
            Ok(SessionEnd::SetupTimedOut)
        );

        let mut lifecycle = Lifecycle::new(SESSION_LIMITS, start);
        lifecycle.activity(start);
        let lost = start + Duration::from_secs(1);
        lifecycle.connection(RTCPeerConnectionState::Disconnected, lost);
        assert_eq!(
            lifecycle.check(lost),
            Err(lost + SESSION_LIMITS.disconnected)
        );
        // Recovering within the grace period keeps the session.
        let recovered = lost + Duration::from_secs(2);
        lifecycle.connection(RTCPeerConnectionState::Connected, recovered);
        lifecycle.activity(recovered);
        assert!(lifecycle.check(lost + SESSION_LIMITS.disconnected).is_err());
        let lost = recovered + Duration::from_secs(1);
        lifecycle.connection(RTCPeerConnectionState::Disconnected, lost);
        lifecycle.activity(lost + Duration::from_secs(1));
        // A repeated report does not restart the grace period.
        lifecycle.connection(
            RTCPeerConnectionState::Disconnected,
            lost + Duration::from_secs(5),
        );
        assert_eq!(
            lifecycle.check(lost + SESSION_LIMITS.disconnected),
            Ok(SessionEnd::Disconnected)
        );

        for state in [
            RTCPeerConnectionState::Failed,
            RTCPeerConnectionState::Closed,
        ] {
            let mut lifecycle = Lifecycle::new(SESSION_LIMITS, start);
            lifecycle.activity(start);
            lifecycle.connection(state, start);
            assert_eq!(lifecycle.check(start), Ok(SessionEnd::ConnectionFailed));
        }
        let mut lifecycle = Lifecycle::new(SESSION_LIMITS, start);
        lifecycle.end(SessionEnd::ChannelClosed);
        lifecycle.connection(RTCPeerConnectionState::Failed, start);
        assert_eq!(lifecycle.check(start), Ok(SessionEnd::ChannelClosed));
    }

    #[derive(Clone)]
    struct Gathered(Sender<()>);

    #[async_trait]
    impl PeerConnectionEventHandler for Gathered {
        async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
            if state == RTCIceGatheringState::Complete {
                let _ = self.0.try_send(());
            }
        }
    }

    /// A browser-side peer with the Web's terminal channel and its non-trickle offer.
    async fn browser_offer() -> (Arc<dyn PeerConnection>, Arc<dyn DataChannel>, String) {
        let (gathered, mut complete) = channel::<()>(1);
        let peer: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_configuration(RTCConfigurationBuilder::new().build())
                .with_handler(Arc::new(Gathered(gathered)))
                .with_udp_addrs(vec![LOOPBACK.udp])
                .build()
                .await
                .unwrap(),
        );
        let channel = peer
            .create_data_channel(DATA_CHANNEL_LABEL, None)
            .await
            .unwrap();
        let offer = peer.create_offer(None).await.unwrap();
        peer.set_local_description(offer).await.unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(5), complete.recv()).await;
        let offer = serde_json::to_string(&peer.local_description().await.unwrap()).unwrap();
        (peer, channel, offer)
    }

    async fn open(
        manager: &Arc<WebRtcManager>,
        pane_id: PaneId,
        attachment_id: Uuid,
    ) -> (Arc<dyn PeerConnection>, Arc<dyn DataChannel>) {
        let (peer, channel, offer) = browser_offer().await;
        let answer = manager
            .answer(
                Uuid::now_v7(),
                pane_id,
                attachment_id,
                &offer,
                std::future::pending(),
            )
            .await
            .unwrap();
        peer.set_remote_description(serde_json::from_str(&answer.unwrap()).unwrap())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match channel.poll().await {
                    Some(DataChannelEvent::OnOpen) => break,
                    Some(_) => {}
                    None => panic!("the channel closed before it opened"),
                }
            }
        })
        .await
        .expect("the data channel opens");
        (peer, channel)
    }

    async fn sessions(manager: &WebRtcManager) -> usize {
        manager.sessions.lock().await.len()
    }

    async fn all_sessions_end(manager: &WebRtcManager, within: Duration) -> bool {
        tokio::time::timeout(within, async {
            while sessions(manager).await > 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .is_ok()
    }

    fn ack(pane_id: PaneId, attachment_id: Uuid) -> BytesMut {
        let mut frame = TerminalFrame::new(TerminalFrameKind::Ack, pane_id);
        frame.attachment_id = attachment_id;
        BytesMut::from(frame.encode().unwrap().as_slice())
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_busy_channel_stays_open_until_it_falls_idle() {
        use crate::e2e::{
            StreamContext, StreamDirection, StreamKeyRef, StreamKind, StreamOpener, StreamSealer,
        };

        let limits = SessionLimits {
            setup: Duration::from_secs(10),
            idle: Duration::from_secs(1),
            disconnected: Duration::from_secs(10),
        };
        let host = crate::terminal::tests::TerminalHostFixture::start().await;
        let terminals = host.manager();
        let root = [99; 32];
        terminals.set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, root)),
            rotating: false,
        });
        let daemon_id = host.daemon_id;
        let manager = WebRtcManager::with(Arc::new(terminals), LOOPBACK, limits).unwrap();
        let (pane_id, attachment_id) = (PaneId::new(), Uuid::now_v7());
        let (peer, channel) = open(&manager, pane_id, attachment_id).await;
        let client_salt = [3; 16];
        let mut offer = TerminalFrame::new(TerminalFrameKind::Attach, pane_id);
        offer.attachment_id = attachment_id;
        offer.rows = 24;
        offer.cols = 80;
        offer.payload = [client_salt.as_slice(), &1_u32.to_be_bytes()].concat();
        channel
            .send(BytesMut::from(offer.encode().unwrap().as_slice()))
            .await
            .unwrap();
        async fn next(channel: &Arc<dyn DataChannel>) -> TerminalFrame {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    match channel.poll().await {
                        Some(DataChannelEvent::OnMessage(message)) => {
                            break TerminalFrame::decode(&message.data).unwrap();
                        }
                        Some(_) => {}
                        None => panic!("the channel closed while in use"),
                    }
                }
            })
            .await
            .unwrap()
        }
        let attached = next(&channel).await;
        assert_eq!(attached.kind, TerminalFrameKind::Attached);
        let context = StreamContext {
            kind: StreamKind::Terminal,
            pane_id,
            attachment_id,
            client_salt,
            key_ref: StreamKeyRef::Host {
                daemon_id,
                generation: 1,
            },
            host_salt: attached.payload.as_slice().try_into().unwrap(),
        };
        let mut seal = StreamSealer::new(&context.key(&root, StreamDirection::Up));
        let mut decrypt = StreamOpener::new(&context.key(&root, StreamDirection::Down));
        loop {
            let frame = next(&channel).await;
            assert!(decrypt.open(&frame.header(), &frame.payload).is_ok());
            if frame.kind == TerminalFrameKind::SnapshotEnd {
                break;
            }
        }
        // Three idle limits of sealed heartbeats, each echoed as the Web expects.
        for _ in 0..15 {
            let mut frame = TerminalFrame::new(TerminalFrameKind::Ack, pane_id);
            frame.attachment_id = attachment_id;
            frame.sealed = true;
            frame.payload = seal.seal(&frame.header(), b"").unwrap();
            channel
                .send(BytesMut::from(frame.encode().unwrap().as_slice()))
                .await
                .unwrap();
            loop {
                let echo = next(&channel).await;
                assert!(decrypt.open(&echo.header(), &echo.payload).is_ok());
                if echo.kind == TerminalFrameKind::Ack {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert_eq!(sessions(&manager).await, 1);
        assert!(all_sessions_end(&manager, Duration::from_secs(5)).await);
        let _ = peer.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_channel_the_browser_closes_ends_its_session() {
        let limits = SessionLimits {
            setup: Duration::from_secs(10),
            idle: Duration::from_secs(60),
            disconnected: Duration::from_secs(60),
        };
        let manager =
            WebRtcManager::with(Arc::new(manager_without_host().await), LOOPBACK, limits).unwrap();
        let (peer, channel) = open(&manager, PaneId::new(), Uuid::now_v7()).await;
        assert_eq!(sessions(&manager).await, 1);
        channel.close().await.unwrap();
        // Long before the session could fall idle.
        assert!(all_sessions_end(&manager, Duration::from_secs(5)).await);
        let _ = peer.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_channel_the_daemon_rejects_closes_for_the_browser_first() {
        let limits = SessionLimits {
            setup: Duration::from_secs(10),
            idle: Duration::from_secs(60),
            disconnected: Duration::from_secs(60),
        };
        let manager =
            WebRtcManager::with(Arc::new(manager_without_host().await), LOOPBACK, limits).unwrap();
        let pane_id = PaneId::new();
        let (peer, channel) = open(&manager, pane_id, Uuid::now_v7()).await;
        // A frame for another attachment fails the channel.
        channel.send(ack(pane_id, Uuid::now_v7())).await.unwrap();
        // The browser sees the close itself, so it can return to the relay at once.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match channel.poll().await {
                    Some(DataChannelEvent::OnClose) => break,
                    Some(_) => {}
                    None => panic!("the channel ended without a close"),
                }
            }
        })
        .await
        .expect("the browser's channel closes");
        assert!(all_sessions_end(&manager, Duration::from_secs(5)).await);
        let _ = peer.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_the_browser_never_applies_is_dropped() {
        let limits = SessionLimits {
            setup: Duration::from_millis(500),
            idle: Duration::from_secs(60),
            disconnected: Duration::from_secs(60),
        };
        let manager =
            WebRtcManager::with(Arc::new(manager_without_host().await), LOOPBACK, limits).unwrap();
        let (peer, _channel, offer) = browser_offer().await;
        let cancelled = manager
            .answer(
                Uuid::now_v7(),
                PaneId::new(),
                Uuid::now_v7(),
                &offer,
                std::future::ready(()),
            )
            .await
            .unwrap();
        assert!(cancelled.is_none());
        assert_eq!(sessions(&manager).await, 0);
        manager
            .answer(
                Uuid::now_v7(),
                PaneId::new(),
                Uuid::now_v7(),
                &offer,
                std::future::pending(),
            )
            .await
            .unwrap();
        assert_eq!(sessions(&manager).await, 1);
        assert!(all_sessions_end(&manager, Duration::from_secs(5)).await);
        let _ = peer.close().await;
    }
}
