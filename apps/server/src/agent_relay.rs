//! One authenticated Web connection carries independent Agent attachments.
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    time::{Duration, Instant},
};

use axum::{
    extract::{
        Path, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
};
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{
    AgentAdmission, AgentShareNotice, AgentShareRoute, AgentWireClient, RelayAdmissionError,
};
use tokio::{sync::mpsc, task::JoinHandle};
use uuid::Uuid;

use crate::{
    AppState,
    agent_attach_timing::AttachTiming,
    auth::require_origin,
    error::{AppError, AppResult},
    hub::AgentFrame,
    panes::agent_daemon,
    shares::{self, Guest},
};

const MAX_ATTACHMENTS: usize = 256;
const KEEPALIVE: Duration = Duration::from_secs(60);
type Key = (PaneId, Uuid);
/// Resolves once the viewer's access no longer holds.
type Ended = Pin<Box<dyn Future<Output = AppResult<()>> + Send>>;

struct Attachment {
    epoch: Option<crate::key_delivery::Epoch>,
    daemon_id: DaemonId,
    registration: Uuid,
    forwarder: JoinHandle<()>,
    timing: Option<AttachTiming>,
}

struct Outbound {
    key: Key,
    registration: Uuid,
    text: Option<AgentFrame>,
}

/// Who a socket's Agent commands come from: a registered device, which uses every Pane on its
/// Daemons, or the guest of a share link, which uses that link's Pane as its mode allows.
enum Viewer {
    Device(crate::access::Access),
    Guest(GuestSocket),
}

/// The share cookie authorizes this socket's one shared Pane.
struct GuestSocket {
    guest: Guest,
}

pub async fn upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let session = state.hub.watch_sessions();
    let access = crate::access::require_access(&state, &headers).await?;
    // Gone, or its allowed Daemons changed: the client reattaches under the new scope.
    let ended = Box::pin(session.ended(state.pool.clone(), access.clone()));
    Ok(serve(state, upgrade, Viewer::Device(access), ended))
}

/// `/ws/shares/{share_id}/agents`: a share link's guest attaches to the link's Pane. The socket
/// ends when the link expires or is revoked.
pub async fn guest_upgrade(
    State(state): State<AppState>,
    Path(share_id): Path<Uuid>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    // Before the check, so a revocation right after it still ends the socket.
    let mut revocations = state.shares.revocations();
    let guest = shares::require_guest(&state, &headers, share_id).await?;
    let expiry = tokio::time::Instant::now() + guest.remaining;
    let pool = state.pool.clone();
    let token_hash = guest.token_hash.clone();
    let ended = Box::pin(async move {
        let revoked = async {
            loop {
                match revocations.recv().await {
                    Ok(revoked) if revoked == share_id => return Ok(()),
                    Ok(_) => {}
                    // Missed revocations may include this link's: read it again.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if shares::guest_by_hash(&pool, share_id, &token_hash)
                            .await?
                            .is_none()
                        {
                            return Ok(());
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return Err(AppError::internal("share revocations stopped"));
                    }
                }
            }
        };
        tokio::select! {
            () = tokio::time::sleep_until(expiry) => Ok(()),
            result = revoked => result,
        }
    });
    let viewer = Viewer::Guest(GuestSocket { guest });
    Ok(serve(state, upgrade, viewer, ended))
}

fn serve(state: AppState, upgrade: WebSocketUpgrade, mut viewer: Viewer, ended: Ended) -> Response {
    // The socket outlives the upgrade request, so it keeps the asking device's language itself.
    let language = stoa_text::current();
    upgrade
        .max_message_size(usize::MAX)
        .max_frame_size(usize::MAX)
        .on_upgrade(move |mut socket| {
            stoa_text::scope(language, async move {
                let mut attachments = HashMap::new();
                if let Err(error) =
                    run(&state, &mut socket, &mut viewer, ended, &mut attachments).await
                {
                    tracing::debug!(%error, "shared Agent websocket closed");
                }
                for (key, attachment) in attachments {
                    detach(&state, key, attachment).await;
                }
            })
        })
}

impl Viewer {
    /// Whether the socket may attach to the Pane: `Err` ends the socket, `Ok(false)` refuses only
    /// this attachment.
    async fn admits(&mut self, state: &AppState, pane_id: PaneId) -> AppResult<bool> {
        match self {
            Self::Device(access) => {
                let Some(current) =
                    crate::access::reauthenticate(state, &access.session_hash).await?
                else {
                    return Err(AppError::Unauthorized);
                };
                if current.scope != access.scope {
                    return Err(AppError::Unauthorized);
                }
                Ok(access.require_pane(&state.pool, pane_id).await.is_ok())
            }
            Self::Guest(socket) => {
                socket.guest = Self::current_guest(state, &socket.guest).await?;
                Ok(pane_id == socket.guest.pane_id)
            }
        }
    }

    async fn current_guest(state: &AppState, guest: &Guest) -> AppResult<Guest> {
        shares::guest_by_hash(&state.pool, guest.share_id, &guest.token_hash)
            .await?
            .ok_or(AppError::Unauthorized)
    }

    fn share(&self) -> Option<AgentShareRoute> {
        let Self::Guest(socket) = self else {
            return None;
        };
        Some(AgentShareRoute {
            share_id: socket.guest.share_id,
            key_share_id: socket.guest.key_share_id,
            mode: socket.guest.mode,
        })
    }

    /// Host decisions are routed to the same, still-authorized guest attachment.
    async fn observe(&self, state: &AppState, key: Key, notice: AgentShareNotice) -> AppResult<()> {
        let Self::Guest(socket) = self else {
            return Err(AppError::Forbidden);
        };
        if key.0 != socket.guest.pane_id {
            return Err(AppError::Forbidden);
        }
        let guest = Self::current_guest(state, &socket.guest).await?;
        match notice {
            AgentShareNotice::ShareRequestAdmitted {
                pane_id,
                attachment_id,
            } if (pane_id, attachment_id) == key => {
                shares::record_request(&state.pool, &guest).await?
            }
            AgentShareNotice::ShareForkCreated {
                pane_id,
                attachment_id,
                fork_pane_id,
            } if (pane_id, attachment_id) == key => {
                if crate::panes::pane_daemon(&state.pool, fork_pane_id).await? != guest.daemon_id {
                    return Err(AppError::Forbidden);
                }
                shares::add_fork(&state.pool, &guest, fork_pane_id).await?;
            }
            AgentShareNotice::ShareDownloadAllowed {
                pane_id,
                attachment_id,
                session_id,
            } if (pane_id, attachment_id) == key => {
                state.shares.allow_download(guest.share_id, session_id)
            }
            _ => return Err(AppError::Forbidden),
        }
        Ok(())
    }
}

async fn run(
    state: &AppState,
    socket: &mut WebSocket,
    viewer: &mut Viewer,
    mut ended: Ended,
    attachments: &mut HashMap<Key, Attachment>,
) -> AppResult<()> {
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Outbound>(256);
    // Only for proxies that close quiet connections: `ended` follows the session itself.
    let mut keepalive =
        tokio::time::interval_at(tokio::time::Instant::now() + KEEPALIVE, KEEPALIVE);
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(incoming) = incoming else { return Ok(()); };
                match incoming.map_err(|error| AppError::invalid(format!("Agent websocket: {error}")))? {
                    Message::Text(text) => {
                        let wire: AgentWireClient = serde_json::from_str(&text)
                            .map_err(|_| AppError::invalid("invalid Agent transport envelope"))?;
                        let key = wire.address();
                        if key.1.is_nil() { return Err(AppError::invalid("Agent attachment is required")); }
                        match wire {
                            AgentWireClient::Attach { client_salt, g, share: None, .. } => {
                                let started = Instant::now();
                                if let Some(previous) = attachments.remove(&key) {
                                    detach(state, key, previous).await;
                                    send(socket, &RelayOutput::Closed { pane_id: key.0, attachment_id: key.1 }).await?;
                                    continue;
                                }
                                if attachments.len() >= MAX_ATTACHMENTS { return Err(AppError::invalid("too many Agent attachments")); }
                                let admitted = viewer.admits(state, key.0).await?;
                                let share = viewer.share();
                                let result = async {
                                    if !admitted { return Err(RelayAdmissionError::AttachmentUnavailable); }
                                    let daemon = agent_daemon(&state.pool, key.0).await
                                        .map_err(|_| RelayAdmissionError::AttachmentUnavailable)?;
                                    let delivery = state.hub.key_delivery.read(&state.pool).await;
                                    let epoch = if share.is_none() {
                                        let generation = g.ok_or(RelayAdmissionError::InvalidAttach)?;
                                        if let Some(rejection) = crate::host_keys::relay_admission(state, daemon, generation).await
                                            .map_err(|_| RelayAdmissionError::AttachmentUnavailable)? { return Err(rejection); }
                                        Some(delivery.require(daemon, generation).await.map_err(|_| RelayAdmissionError::KeyGenerationStale)?)
                                    } else {
                                        if g.is_some() { return Err(RelayAdmissionError::InvalidAttach); }
                                        None
                                    };
                                    // The Daemon answers this attachment in the viewer's language.
                                    let language = Some(stoa_text::current().tag().to_owned());
                                    let forward = serde_json::to_string(&AgentWireClient::Attach {
                                        pane_id: key.0, attachment_id: key.1, client_salt, g, share, language,
                                    }).map_err(|_| RelayAdmissionError::InvalidAttach)?;
                                    Ok(attach(state, daemon, key, forward, outbound_tx.clone(), started, epoch).await)
                                }.await;
                                match result {
                                    Ok(Some(attachment)) => { attachments.insert(key, attachment); }
                                    Ok(None) => {
                                        // With no subscription the Web cannot observe recovery. Close just this
                                        // channel so it retries even if the Daemon reconnects after the Web.
                                        AttachTiming::new(started, Instant::now()).finish(key, "closed");
                                        send(socket, &RelayOutput::Closed { pane_id: key.0, attachment_id: key.1 }).await?;
                                    }
                                    Err(code) => {
                                        AttachTiming::new(started, Instant::now()).finish(key, "unavailable");
                                        let rejection = AgentAdmission::Error { pane_id: key.0, attachment_id: key.1, code };
                                        send(socket, &RelayOutput::Event { pane_id: key.0, attachment_id: key.1, text: RelayText::Admission(rejection) }).await?;
                                    }
                                }
                            }
                            AgentWireClient::Attach { share: Some(_), .. } => return Err(AppError::Forbidden),
                            AgentWireClient::Detach { .. } => {
                                if let Some(attachment) = attachments.remove(&key) { detach(state, key, attachment).await; }
                            }
                            AgentWireClient::Command { sealed, .. } => {
                                if !stoa_protocol::valid_agent_stream_payload(&sealed) {
                                    if let Some(attachment) = attachments.remove(&key) { detach(state, key, attachment).await; }
                                    send(socket, &RelayOutput::Closed { pane_id: key.0, attachment_id: key.1 }).await?;
                                    continue;
                                }
                                let Some(attachment) = attachments.get(&key) else { continue; };
                                let delivery = state.hub.key_delivery.read(&state.pool).await;
                                if let Some(epoch) = attachment.epoch
                                    && delivery.epoch(attachment.daemon_id).await.ok() != Some(epoch)
                                {
                                    if let Some(attachment) = attachments.remove(&key) { detach(state, key, attachment).await; }
                                    send(socket, &RelayOutput::Closed { pane_id: key.0, attachment_id: key.1 }).await?;
                                    continue;
                                }
                                if !state.hub.send_agent_to_daemon(attachment.daemon_id, text.to_string(), attachment.epoch).await {
                                    if let Some(attachment) = attachments.remove(&key) { detach(state, key, attachment).await; }
                                    send(socket, &RelayOutput::Closed { pane_id: key.0, attachment_id: key.1 }).await?;
                                }
                            }
                        }
                    }
                    Message::Close(_) => return Ok(()),
                    Message::Ping(data) => socket.send(Message::Pong(data)).await.map_err(|error| AppError::internal(error.to_string()))?,
                    Message::Binary(_) => return Err(AppError::invalid("Agent messages must be text")),
                    Message::Pong(_) => {}
                }
            }
            outbound = outbound_rx.recv() => {
                let Some(outbound) = outbound else { return Ok(()); };
                if !attachments.get(&outbound.key).is_some_and(|a| a.registration == outbound.registration) { continue; }
                let (pane_id, attachment_id) = outbound.key;
                if let Some(text) = outbound.text {
                    if let Ok(notice) = serde_json::from_str::<AgentShareNotice>(&text.text) {
                        viewer.observe(state, outbound.key, notice).await?;
                        continue;
                    }
                    let delivery = state.hub.key_delivery.read(&state.pool).await;
                    let (host, epoch) = {
                        let attachment = &attachments[&outbound.key];
                        (attachment.daemon_id, attachment.epoch)
                    };
                    if !delivery.current(host, epoch).await {
                        if let Some(attachment) = attachments.remove(&outbound.key) { detach(state, outbound.key, attachment).await; }
                        send(socket, &RelayOutput::Closed { pane_id, attachment_id }).await?;
                        continue;
                    }
                    let timing = attachments.get_mut(&outbound.key).and_then(|a| a.timing.as_mut());
                    let outcome = timing.and_then(|t| t.observe(&text, Instant::now(), attachment_id));
                    let write_started = Instant::now();
                    let Ok(frame) = delivery.agent_frame(host, epoch, text.text).await else { continue; };
                    send(socket, &RelayOutput::Event { pane_id, attachment_id, text: RelayText::Frame(frame) }).await?;
                    if let Some(timing) = attachments.get_mut(&outbound.key).and_then(|a| a.timing.as_mut()) {
                        timing.wrote(write_started, Instant::now());
                    }
                    if let Some(result) = outcome
                        && let Some(timing) = attachments.get_mut(&outbound.key).and_then(|a| a.timing.take()) {
                        timing.finish(outbound.key, result);
                    }
                } else {
                    if let Some(attachment) = attachments.remove(&outbound.key) { detach(state, outbound.key, attachment).await; }
                    send(socket, &RelayOutput::Closed { pane_id, attachment_id }).await?;
                }
            }
            result = &mut ended => {
                result?;
                return Err(AppError::Unauthorized);
            }
            _ = keepalive.tick() => {
                socket.send(Message::Ping(Vec::new().into())).await.map_err(|error| AppError::internal(error.to_string()))?;
            }
        }
    }
}

async fn attach(
    state: &AppState,
    daemon_id: DaemonId,
    key: Key,
    text: String,
    outbound: mpsc::Sender<Outbound>,
    started: Instant,
    epoch: Option<crate::key_delivery::Epoch>,
) -> Option<Attachment> {
    let (registration, mut receiver) = state
        .hub
        .register_agent_viewer(key.0, key.1, text.clone(), epoch.is_none())
        .await;
    if !state.hub.send_agent_to_daemon(daemon_id, text, epoch).await {
        state
            .hub
            .unregister_agent_client(key.0, key.1, registration)
            .await;
        return None;
    }
    let timing = AttachTiming::new(started, Instant::now());
    let forwarder = tokio::spawn(async move {
        while let Some(text) = receiver.recv().await {
            if outbound
                .send(Outbound {
                    key,
                    registration,
                    text: Some(text),
                })
                .await
                .is_err()
            {
                return;
            }
        }
        let _ = outbound
            .send(Outbound {
                key,
                registration,
                text: None,
            })
            .await;
    });
    Some(Attachment {
        epoch,
        daemon_id,
        registration,
        forwarder,
        timing: Some(timing),
    })
}

async fn detach(state: &AppState, key: Key, mut attachment: Attachment) {
    if let Some(timing) = attachment.timing.take() {
        timing.finish(key, "closed");
    }
    attachment.forwarder.abort();
    if state
        .hub
        .unregister_agent_client(key.0, key.1, attachment.registration)
        .await
    {
        let message = AgentWireClient::Detach {
            pane_id: key.0,
            attachment_id: key.1,
        };
        if let Ok(text) = serde_json::to_string(&message) {
            let _ = state
                .hub
                .send_agent_to_daemon(attachment.daemon_id, text, None)
                .await;
        }
    }
}

#[derive(serde::Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum RelayOutput {
    Event {
        pane_id: PaneId,
        attachment_id: Uuid,
        text: RelayText,
    },
    Closed {
        pane_id: PaneId,
        attachment_id: Uuid,
    },
}

#[derive(serde::Serialize)]
#[serde(untagged)]
enum RelayText {
    Admission(#[serde(serialize_with = "serialize_admission")] AgentAdmission),
    Frame(crate::key_delivery::CheckedAgentFrame),
}

fn serialize_admission<S: serde::Serializer>(
    admission: &AgentAdmission,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let text = serde_json::to_string(admission).map_err(serde::ser::Error::custom)?;
    serializer.serialize_str(&text)
}

async fn send(socket: &mut WebSocket, message: &RelayOutput) -> AppResult<()> {
    let text =
        serde_json::to_string(message).map_err(|error| AppError::internal(error.to_string()))?;
    crate::websocket::send_frame(socket, Message::Text(text.into())).await
}
