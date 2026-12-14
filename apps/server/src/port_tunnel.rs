//! Authenticated raw TCP data plane to a Host's loopback ports, used by Host web previews. The
//! Daemon connects it at `/ws/daemon/{id}/browser`.
use crate::{
    AppState,
    auth::authenticate_daemon,
    error::{AppError, AppResult},
    websocket::DaemonRuntimeQuery,
};
use axum::{
    extract::{Path, Query, State, WebSocketUpgrade, ws::Message},
    http::HeaderMap,
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use stoa_domain::DaemonId;
use stoa_protocol::{TUNNEL_HEADER_LEN, TUNNEL_MAX_PAYLOAD, TunnelFrame, TunnelKind};
use stoa_transport::{AbortTask, Routes, StreamMux};
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;
#[derive(Default)]
pub struct PortTunnel {
    routes: Routes<DaemonId, TunnelFrame>,
    pub(crate) connections: Mutex<HashMap<DaemonId, (Uuid, Arc<StreamMux>)>>,
}
impl PortTunnel {
    pub async fn native_connection(&self, daemon: DaemonId) -> Option<(Uuid, Arc<StreamMux>)> {
        self.connections.lock().await.get(&daemon).cloned()
    }
}
pub async fn daemon_upgrade(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    Query(runtime): Query<DaemonRuntimeQuery>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    let mut credential = authenticate_daemon(&state, daemon_id, &headers).await?;
    if !state
        .hub
        .is_current_runtime(daemon_id, runtime.runtime_id)
        .await
    {
        return Err(AppError::Forbidden);
    }
    Ok(upgrade.max_message_size(TUNNEL_HEADER_LEN + TUNNEL_MAX_PAYLOAD).max_frame_size(TUNNEL_HEADER_LEN + TUNNEL_MAX_PAYLOAD)
        .on_upgrade(move |socket| async move {
            if !state.hub.is_current_runtime(daemon_id, runtime.runtime_id).await { return; }
            let (registration, mut outbound, mux) = {
                let mut connections = state.port_tunnel.connections.lock().await;
                let (registration, sender, outbound) = state
                    .port_tunnel
                    .routes
                    .register_with_sender(daemon_id, 256)
                    .await;
                let mux = StreamMux::new(sender);
                if let Some((_, old)) = connections.insert(daemon_id, (registration, mux.clone())) { old.shutdown().await; }
                (registration, outbound, mux)
            };
            let (mut sink, mut incoming) = socket.split();
            let (control, mut control_rx) = mpsc::channel::<Message>(8);
            let started = Instant::now();
            let last_message = Arc::new(AtomicU64::new(0));
            let last_read = last_message.clone();
            let hub = state.hub.clone();
            let mut writer = AbortTask(tokio::spawn(async move {
                let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
                loop { tokio::select! {
                    frame = outbound.recv() => {
                        let Some(frame) = frame else { break; };
                        let Ok(bytes) = frame.encode() else { break; };
                        if sink.send(Message::Binary(bytes.into())).await.is_err() { break; }
                    },
                    Some(message) = control_rx.recv() => if sink.send(message).await.is_err() { break; },
                    _ = heartbeat.tick() => {
                        if started.elapsed().as_secs().saturating_sub(last_read.load(Ordering::Relaxed)) > 45 || !hub.is_current_runtime(daemon_id, runtime.runtime_id).await { break; }
                        if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break; }
                    },
                } }
            }));
            loop {
                tokio::select! {
                    message = incoming.next() => match message {
                        Some(Ok(Message::Binary(bytes))) => {
                            last_message.store(started.elapsed().as_secs(), Ordering::Relaxed);
                            let Ok(frame) = TunnelFrame::decode(&bytes) else { break; };
                            if frame.kind == TunnelKind::Open { break; }
                            mux.receive(frame).await;
                        }
                        Some(Ok(Message::Pong(_))) => last_message.store(started.elapsed().as_secs(), Ordering::Relaxed),
                        Some(Ok(Message::Ping(bytes))) => if control.try_send(Message::Pong(bytes)).is_err() { break; },
                        _ => break,
                    },
                    _ = &mut writer.0 => break,
                    () = credential.revoked() => break,
                }
            }
            mux.shutdown().await;
            state.port_tunnel.routes.remove_if(&daemon_id, registration).await;
            let mut connections = state.port_tunnel.connections.lock().await;
            if connections.get(&daemon_id).is_some_and(|entry| entry.0 == registration) { connections.remove(&daemon_id); }
        }))
}
