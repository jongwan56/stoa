//! The browser Terminal socket: one per client, carrying every Terminal attachment it opens.
use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};

use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
};
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{DaemonServerMessage, RelayAdmissionError, TerminalFrame, TerminalFrameKind};
use uuid::Uuid;

use crate::{
    AppState,
    auth::require_origin,
    error::{AppError, AppResult},
    panes::terminal_daemon,
};

const RECENTLY_CLOSED_LIMIT: usize = 64;
const KEEPALIVE: Duration = Duration::from_secs(60);
type AttachmentKey = (PaneId, Uuid);

pub async fn terminal_clients_upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let session = state.hub.watch_sessions();
    let access = crate::access::require_access(&state, &headers).await?;
    Ok(upgrade
        .max_message_size(128 * 1024)
        .max_frame_size(128 * 1024)
        .on_upgrade(move |socket| terminal_clients_socket(state, socket, session, access)))
}

struct SharedTerminalSession {
    epoch: crate::key_delivery::Epoch,
    daemon_id: DaemonId,
    client_salt: [u8; 16],
    registration: Uuid,
    forwarder: tokio::task::JoinHandle<()>,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum TerminalRelayControl {
    Close {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
}

enum SharedTerminalOutbound {
    Frame {
        key: AttachmentKey,
        registration: Uuid,
        bytes: Vec<u8>,
    },
    Closed {
        key: AttachmentKey,
        registration: Uuid,
    },
    Disconnected {
        key: AttachmentKey,
        registration: Uuid,
    },
}

async fn terminal_clients_socket(
    state: AppState,
    mut socket: WebSocket,
    session: crate::access::SessionWatch,
    access: crate::access::Access,
) {
    // Gone, or its allowed Daemons changed: the client reattaches under the new scope.
    let ended = session.ended(state.pool.clone(), access.clone());
    if let Err(error) = run_terminal_clients(&state, &mut socket, &access, ended).await {
        tracing::debug!(%error, "shared terminal client websocket closed");
    }
    let _ = socket.send(Message::Close(None)).await;
}

async fn run_terminal_clients(
    state: &AppState,
    socket: &mut WebSocket,
    access: &crate::access::Access,
    ended: impl Future<Output = AppResult<()>>,
) -> AppResult<()> {
    let mut sessions = HashMap::<AttachmentKey, SharedTerminalSession>::new();
    let result = run_terminal_clients_loop(state, socket, access, ended, &mut sessions).await;
    for (key, session) in sessions {
        close_shared_terminal(state, key, session).await;
    }
    result
}

async fn run_terminal_clients_loop(
    state: &AppState,
    socket: &mut WebSocket,
    access: &crate::access::Access,
    ended: impl Future<Output = AppResult<()>>,
    sessions: &mut HashMap<AttachmentKey, SharedTerminalSession>,
) -> AppResult<()> {
    let mut ended = std::pin::pin!(ended);
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::channel::<SharedTerminalOutbound>(256);
    let mut recently_closed = VecDeque::<AttachmentKey>::new();
    // Only for proxies that close quiet connections: `ended` follows the session itself.
    let mut keepalive =
        tokio::time::interval_at(tokio::time::Instant::now() + KEEPALIVE, KEEPALIVE);
    loop {
        tokio::select! {
            message = socket.recv() => {
                let Some(message) = message else { break Ok(()); };
                match message.map_err(|error| AppError::invalid(format!("terminal websocket: {error}")))? {
                    Message::Binary(bytes) => {
                        let frame = TerminalFrame::decode(&bytes)
                            .map_err(|error| AppError::invalid(format!("terminal frame: {error}")))?;
                        if frame.attachment_id.is_nil() {
                            break Err(AppError::invalid("terminal attachment is required"));
                        }
                        let key = (frame.pane_id, frame.attachment_id);
                        match frame.kind {
                            TerminalFrameKind::Attach => {
                                recently_closed.retain(|closed| *closed != key);
                                if let Some(previous) = sessions.remove(&key) {
                                    close_shared_terminal(state, key, previous).await;
                                    remember_closed(&mut recently_closed, key);
                                    send_closed(socket, key).await?;
                                    continue;
                                }
                                if crate::access::reauthenticate(state, &access.session_hash).await?
                                    .is_none_or(|current| current.scope != access.scope)
                                {
                                    break Err(AppError::Unauthorized);
                                }
                                let daemon_id = terminal_daemon(&state.pool, frame.pane_id).await?;
                                if !access.scope.allows(daemon_id) { break Err(AppError::NotFound); }
                                let offer = frame.stream_offer();
                                let rejection = match offer {
                                    Ok((_, generation)) => crate::host_keys::relay_admission(state, daemon_id, generation).await?,
                                    Err(_) => Some(RelayAdmissionError::InvalidAttach),
                                };
                                if let Some(code) = rejection {
                                    let rejected = TerminalFrame::rejected(key.0, key.1, code)
                                        .encode().map_err(|error| AppError::internal(error.to_string()))?;
                                    socket.send(Message::Binary(rejected.into())).await
                                        .map_err(|error| AppError::internal(format!("terminal websocket send: {error}")))?;
                                    remember_closed(&mut recently_closed, key);
                                    continue;
                                }
                                let (client_salt, generation) = offer.expect("validated terminal offer");
                                let delivery = state.hub.key_delivery.read(&state.pool).await;
                                let epoch = match delivery.require(daemon_id, generation).await {
                                    Ok(epoch) => epoch,
                                    Err(_) => {
                                        let rejected = TerminalFrame::rejected(key.0, key.1, RelayAdmissionError::KeyGenerationStale)
                                            .encode().map_err(|error| AppError::internal(error.to_string()))?;
                                        socket.send(Message::Binary(rejected.into())).await
                                            .map_err(|error| AppError::internal(error.to_string()))?;
                                        continue;
                                    }
                                };
                                let session = open_shared_terminal(
                                    state, daemon_id, key, client_salt, bytes.to_vec(), outbound_tx.clone(), epoch,
                                ).await?;
                                sessions.insert(key, session);
                            }
                            TerminalFrameKind::Input
                            | TerminalFrameKind::ResizeClaim
                            | TerminalFrameKind::ResizeUpdate if frame.sealed => {
                                let Some(session) = sessions.get(&key) else {
                                    if recently_closed.contains(&key) {
                                        continue;
                                    }
                                    break Err(AppError::invalid("terminal attachment is not open"));
                                };
                                let delivery = state.hub.key_delivery.read(&state.pool).await;
                                if delivery.epoch(session.daemon_id).await.ok() != Some(session.epoch) {
                                    if let Some(session) = sessions.remove(&key) {
                                        close_shared_terminal(state, key, session).await;
                                    }
                                    remember_closed(&mut recently_closed, key);
                                    send_closed(socket, key).await?;
                                    continue;
                                }
                                if !state.hub.send_terminal_to_daemon(session.daemon_id, bytes.to_vec(), Some(session.epoch)).await {
                                    break Err(AppError::Conflict(stoa_text::text!("server.terminals.relayLost")));
                                }
                            }
                            _ => break Err(AppError::invalid("invalid terminal client frame")),
                        }
                    }
                    Message::Ping(data) => socket.send(Message::Pong(data)).await
                        .map_err(|error| AppError::internal(format!("terminal websocket send: {error}")))?,
                    Message::Close(_) => break Ok(()),
                    Message::Text(message) => {
                        let TerminalRelayControl::Close { pane_id, attachment_id } =
                            serde_json::from_str(&message).map_err(|_| AppError::invalid("invalid Terminal relay control"))?;
                        let key = (pane_id, attachment_id);
                        if let Some(session) = sessions.remove(&key) {
                            close_shared_terminal(state, key, session).await;
                        }
                        remember_closed(&mut recently_closed, key);
                    }
                    Message::Pong(_) => {}
                }
            }
            outbound = outbound_rx.recv() => match outbound {
                Some(SharedTerminalOutbound::Frame { key, registration, bytes }) => {
                    if !sessions.get(&key).is_some_and(|session| session.registration == registration) {
                        continue;
                    }
                    let delivery = state.hub.key_delivery.read(&state.pool).await;
                    let session = &sessions[&key];
                    if delivery.epoch(session.daemon_id).await.ok() != Some(session.epoch) {
                        if let Some(session) = sessions.remove(&key) {
                            close_shared_terminal(state, key, session).await;
                        }
                        remember_closed(&mut recently_closed, key);
                        send_closed(socket, key).await?;
                        continue;
                    }
                    super::send_frame(socket, Message::Binary(bytes.into())).await
                        ?;
                }
                Some(SharedTerminalOutbound::Closed { key, registration }) => {
                    if !sessions.get(&key).is_some_and(|session| session.registration == registration) {
                        continue;
                    }
                    if let Some(session) = sessions.remove(&key) {
                        session.forwarder.abort();
                    }
                    remember_closed(&mut recently_closed, key);
                }
                Some(SharedTerminalOutbound::Disconnected { key, registration }) => {
                    let Some(session) = sessions.get(&key).filter(|session| session.registration == registration) else {
                        continue;
                    };
                    let delivery = state.hub.key_delivery.read(&state.pool).await;
                    if delivery.current(session.daemon_id, Some(session.epoch)).await {
                        break Ok(());
                    }
                    if let Some(session) = sessions.remove(&key) {
                        close_shared_terminal(state, key, session).await;
                    }
                    remember_closed(&mut recently_closed, key);
                    send_closed(socket, key).await?;
                }
                None => break Ok(()),
            },
            result = &mut ended => {
                result?;
                break Err(AppError::Unauthorized);
            }
            _ = keepalive.tick() => {
                socket.send(Message::Ping(Vec::new().into())).await
                    .map_err(|error| AppError::internal(format!("terminal keepalive: {error}")))?;
            }
        }
    }
}

async fn send_closed(
    socket: &mut WebSocket,
    (pane_id, attachment_id): AttachmentKey,
) -> AppResult<()> {
    super::send_json(
        socket,
        &TerminalRelayControl::Close {
            pane_id,
            attachment_id,
        },
    )
    .await
}

fn remember_closed(recently_closed: &mut VecDeque<AttachmentKey>, key: AttachmentKey) {
    recently_closed.retain(|closed| *closed != key);
    if recently_closed.len() >= RECENTLY_CLOSED_LIMIT {
        recently_closed.pop_front();
    }
    recently_closed.push_back(key);
}

async fn open_shared_terminal(
    state: &AppState,
    daemon_id: DaemonId,
    key: AttachmentKey,
    client_salt: [u8; 16],
    bytes: Vec<u8>,
    outbound: tokio::sync::mpsc::Sender<SharedTerminalOutbound>,
    epoch: crate::key_delivery::Epoch,
) -> AppResult<SharedTerminalSession> {
    let mut handle = state.hub.register_terminal_client(key.0, key.1).await;
    let registration = handle.registration;
    if !state
        .hub
        .send_terminal_to_daemon(daemon_id, bytes, Some(epoch))
        .await
    {
        state
            .hub
            .unregister_terminal_client(key.0, key.1, registration)
            .await;
        return Err(AppError::Conflict(stoa_text::text!(
            "server.terminals.relayNotConnected"
        )));
    }
    let forwarder = tokio::spawn(async move {
        while let Some(bytes) = handle.frames.recv().await {
            if outbound
                .send(SharedTerminalOutbound::Frame {
                    key,
                    registration,
                    bytes,
                })
                .await
                .is_err()
            {
                return;
            }
        }
        let event = if handle.was_closed() {
            SharedTerminalOutbound::Closed { key, registration }
        } else {
            SharedTerminalOutbound::Disconnected { key, registration }
        };
        let _ = outbound.send(event).await;
    });
    Ok(SharedTerminalSession {
        epoch,
        daemon_id,
        client_salt,
        registration,
        forwarder,
    })
}

async fn close_shared_terminal(
    state: &AppState,
    (pane_id, attachment_id): AttachmentKey,
    session: SharedTerminalSession,
) {
    session.forwarder.abort();
    let removed = state
        .hub
        .unregister_terminal_client(pane_id, attachment_id, session.registration)
        .await;
    if !removed {
        return;
    }
    state
        .hub
        .send_daemon_control(
            session.daemon_id,
            DaemonServerMessage::TerminalAttachmentEnded {
                pane_id,
                attachment_id,
                client_salt: session.client_salt,
            },
        )
        .await;
}
