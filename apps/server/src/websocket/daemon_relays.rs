//! Each Daemon's Terminal and Agent relay sockets.
use std::time::{Duration, Instant};

use axum::{
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue},
    response::Response,
};
use stoa_domain::DaemonId;
use stoa_protocol::{
    AGENT_PENDING_QUESTION_HEADER, AgentAdmission, AgentDaemonHeader, AgentDaemonMessage,
    AgentKeyAgreement, AgentShareNotice, Sealed, TerminalFrame, TerminalFrameKind,
    valid_agent_stream_payload,
};
use uuid::Uuid;

use super::DaemonRuntimeQuery;
use crate::{
    AppState,
    auth::authenticate_daemon,
    error::{AppError, AppResult},
    hub::DaemonCredential,
    panes::{agent_relay_pane_ids, pane_daemon, terminal_panes_for_daemon},
};

pub async fn daemon_terminal_upgrade(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    Query(runtime): Query<DaemonRuntimeQuery>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    let credential = authenticate_daemon(&state, daemon_id, &headers).await?;
    if !state
        .hub
        .runtime_connected(daemon_id, runtime.runtime_id)
        .await
    {
        return Err(AppError::Forbidden);
    }
    Ok(upgrade
        .max_message_size(128 * 1024)
        .max_frame_size(128 * 1024)
        .on_upgrade(move |socket| {
            daemon_terminal_socket(state, daemon_id, runtime.runtime_id, credential, socket)
        }))
}

async fn daemon_terminal_socket(
    state: AppState,
    daemon_id: DaemonId,
    runtime_id: Uuid,
    mut credential: DaemonCredential,
    mut socket: WebSocket,
) {
    let connected_at = tokio::time::Instant::now();
    let (registration, mut outbound, same_runtime) = state
        .hub
        .register_daemon_terminal(daemon_id, runtime_id)
        .await;
    tracing::info!(%daemon_id, %registration, %runtime_id, same_runtime, "Daemon terminal relay connected");
    // This relay owns its replay cursor. Force only its Terminal clients to obtain
    // a fresh snapshot after reconnection; Agent/control connections remain live.
    if let Ok(pane_ids) = terminal_panes_for_daemon(&state.pool, daemon_id).await {
        state
            .hub
            .disconnect_terminal_clients(&pane_ids.into_iter().collect())
            .await;
    }
    loop {
        tokio::select! {
            message = socket.recv() => {
                let Some(message) = message else { break; };
                match message {
                    Ok(Message::Binary(bytes)) => {
                        let Ok(frame) = TerminalFrame::decode(&bytes) else { break; };
                        // A Terminal -> Agent conversion commits Pane content before the
                        // Terminal Host's final Exit frame can arrive. The Daemon relay is
                        // global, so validate ownership without requiring the Pane to still
                        // have Terminal content; stale frames then have no Browser target and
                        // are discarded without dropping every Terminal and Agent transport.
                        match pane_daemon(&state.pool, frame.pane_id).await {
                            Ok(owner) if owner == daemon_id => {}
                            Ok(_) => break,
                            Err(AppError::NotFound) => continue,
                            Err(_) => break,
                        }
                        if frame.attachment_id.is_nil()
                            || !(frame.sealed && frame.kind.requires_stream_seal()
                                || frame.kind == TerminalFrameKind::Attached && !frame.sealed && frame.payload.len() == 16
                                || frame.admission_error().is_some())
                        {
                            break;
                        }
                        if !state.hub.route_terminal_from_daemon(bytes.to_vec()).await {
                            tracing::trace!(pane_id = %frame.pane_id, "terminal frame had no active client");
                        }
                    }
                    Ok(Message::Ping(data)) => { let _ = socket.send(Message::Pong(data)).await; }
                    Ok(Message::Close(_)) | Err(_) => break,
                    Ok(Message::Text(_) | Message::Pong(_)) => {}
                }
            }
            message = outbound.recv() => match message {
                Some(queued) => {
                    let delivery = state.hub.key_delivery.read(&state.pool).await;
                    if delivery.current(daemon_id, queued.epoch).await
                        && super::send_frame(&mut socket, Message::Binary(queued.frame.into())).await.is_err()
                    { break; }
                },
                None => break,
            },
            () = credential.revoked() => break,
        }
    }
    state
        .hub
        .unregister_daemon_terminal(daemon_id, registration)
        .await;
    tracing::info!(
        %daemon_id,
        %registration,
        elapsed_ms = connected_at.elapsed().as_millis(),
        "Daemon terminal relay disconnected"
    );
}

pub async fn daemon_agent_upgrade(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    Query(runtime): Query<DaemonRuntimeQuery>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    let credential = authenticate_daemon(&state, daemon_id, &headers).await?;
    if !state
        .hub
        .runtime_connected(daemon_id, runtime.runtime_id)
        .await
    {
        return Err(AppError::Forbidden);
    }
    let mut response = upgrade
        .max_message_size(usize::MAX)
        .max_frame_size(usize::MAX)
        .on_upgrade(move |socket| {
            daemon_agent_socket(state, daemon_id, runtime.runtime_id, credential, socket)
        });
    response
        .headers_mut()
        .insert(AGENT_PENDING_QUESTION_HEADER, HeaderValue::from_static("1"));
    Ok(response)
}

/// Read only the documented metadata. Agent content is never decoded on the Server.
fn agent_public_metadata(
    header: &AgentDaemonHeader,
    text: &str,
) -> Result<
    (
        Option<AgentDaemonMessage>,
        Option<stoa_protocol::AgentNotice>,
    ),
    (),
> {
    if serde_json::from_str::<AgentKeyAgreement>(text).is_ok()
        || serde_json::from_str::<AgentAdmission>(text).is_ok()
        || serde_json::from_str::<AgentShareNotice>(text).is_ok()
    {
        return Ok((None, None));
    }

    let mut event: serde_json::Value = serde_json::from_str(text).map_err(|_| ())?;
    let fields = event.as_object_mut().ok_or(())?;
    let notice: Option<stoa_protocol::AgentNotice> = fields
        .remove("notice")
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| ())?;
    if notice.as_ref().is_some_and(|notice| {
        header.kind != "attention"
            || header.attachment_id.is_some()
            || notice.pane_id != header.pane_id
    }) {
        return Err(());
    }
    let opaque = fields.remove("sealed").ok_or(())?;
    let inner = opaque.as_str().ok_or(())?;
    if header.attachment_id.is_some() {
        if !valid_agent_stream_payload(inner) {
            return Err(());
        }
    } else {
        let sealed: Sealed = inner.to_owned().try_into().map_err(|_| ())?;
        if sealed.parts().1 != format!("runtime.{}", header.kind) {
            return Err(());
        }
    }
    let public: &[&str] = match header.kind.as_str() {
        "snapshot" => &["chunkIndex", "chunkCount"],
        "turnState" => &["streamEpoch", "runtimeSequence", "turnId", "state"],
        "statusSnapshot" => &[
            "streamEpoch",
            "runtimeSequence",
            "turnId",
            "state",
            "pendingQuestion",
            "hostUpdate",
        ],
        "attention" => &[
            "streamEpoch",
            "runtimeSequence",
            "reason",
            "turnId",
            "requestId",
            "timestamp",
        ],
        "attentionCleared" => &["streamEpoch", "runtimeSequence"],
        "attentionResolved" => &["streamEpoch", "runtimeSequence", "requestId"],
        "commandReceipt" => &["operationId", "accepted", "code"],
        "projectionCreated" => &["projectionPaneId"],
        "forkCreated" => &["forkPaneId"],
        _ => &[],
    };
    if fields.keys().any(|field| {
        !matches!(field.as_str(), "type" | "paneId" | "attachmentId")
            && !public.contains(&field.as_str())
    }) {
        return Err(());
    }
    // Attach-addressed copies, including guests' copies, are rendered by the recipient only.
    if header.attachment_id.is_some() {
        return Ok((None, None));
    }
    if !matches!(
        header.kind.as_str(),
        "turnState" | "statusSnapshot" | "attention" | "attentionCleared" | "attentionResolved"
    ) {
        return Ok((None, None));
    }
    let sequence = fields
        .get("runtimeSequence")
        .and_then(|seq| seq.as_str())
        .ok_or(())?
        .parse::<u64>()
        .map_err(|_| ())?;
    fields.insert("runtimeSequence".into(), sequence.into());
    serde_json::from_value(event)
        .map(|event| (Some(event), notice))
        .map_err(|_| ())
}

async fn daemon_agent_socket(
    state: AppState,
    daemon_id: DaemonId,
    runtime_id: Uuid,
    mut credential: DaemonCredential,
    mut socket: WebSocket,
) {
    let connected_at = tokio::time::Instant::now();
    let Some((registration, mut outbound, same_runtime)) = state
        .hub
        .register_current_daemon_agent(daemon_id, runtime_id)
        .await
    else {
        tracing::warn!(%daemon_id, %runtime_id, "Rejected superseded Agent runtime");
        return;
    };
    tracing::info!(%daemon_id, %registration, %runtime_id, same_runtime, "Daemon Agent relay connected");
    if let Ok(agents) = agent_relay_pane_ids(&state.pool, daemon_id).await {
        let pane_ids = agents.into_iter().collect::<std::collections::HashSet<_>>();
        let Some(_guard) = state.hub.current_agent_relay(daemon_id, registration).await else {
            return;
        };
        // A fresh transport needs fresh attachments rather than a replay of a prior offer.
        state.hub.disconnect_agent_clients(&pane_ids).await;
    }
    loop {
        tokio::select! {
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    let received_at = Instant::now();
                    let text = text.to_string();
                    let Ok(header) = serde_json::from_str::<AgentDaemonHeader>(&text) else {
                        continue;
                    };
                    // Agent runtime metadata can be emitted after the Daemon has prepared
                    // a runtime but before the Terminal -> Agent projection commits. The
                    // relay is global, so authorize by Workspace ownership and let routing
                    // discard messages that do not have a Browser attachment yet.
                    match pane_daemon(&state.pool, header.pane_id).await {
                        Ok(owner) if owner == daemon_id => {}
                        Ok(_) => break,
                        Err(AppError::NotFound) => continue,
                        Err(error) => {
                            tracing::warn!(%daemon_id, %error, "Agent Pane ownership check failed");
                            break;
                        }
                    }
                    let Ok((message, notice)) = agent_public_metadata(&header, &text) else {
                        if let Some(attachment) = header.attachment_id {
                            state.hub.reject_agent_attachment(header.pane_id, attachment).await;
                        }
                        continue;
                    };
                    if let Some(generation) = super::agent_global_generation(&text) {
                        let delivery = state.hub.key_delivery.read(&state.pool).await;
                        if delivery.require(daemon_id, generation).await.is_err() {
                            continue;
                        }
                    }
                    if let Some(notice) = notice
                        && state.hub.current_agent_relay(daemon_id, registration).await.is_some()
                        && let Err(error) = crate::notification_content::store(&state, daemon_id, &notice).await
                    {
                        tracing::debug!(%error, "Agent notice rejected");
                    }
                    let mut outcome = state.hub.route_registered_agent(daemon_id, registration, text.clone(), &header, message.as_ref(), received_at).await;
                    // Retain this exact frame while retrying. Never publish or accept a later
                    // state after a failed durable write. Prolonged failure reconnects the relay
                    // so the Daemon replays its authoritative snapshots and pending questions.
                    for delay_ms in [100, 250, 500] {
                        if !outcome.retry_required { break; }
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        outcome = state.hub.route_registered_agent(daemon_id, registration, text.clone(), &header, message.as_ref(), received_at).await;
                    }
                    if outcome.retry_required { break; }
                    if (outcome.completed_pane_id.is_some() || outcome.question_created)
                        && let (Some(push), Some(token_key)) = (
                            state.push_notifications.clone(),
                            state.config.push_token_key,
                        )
                    {
                        let pool = state.pool.clone();
                        let hub = state.hub.clone();
                        tokio::spawn(async move {
                            if let Err(error) = push.deliver_pending(&pool, &hub, token_key).await {
                                tracing::warn!(%error, "Agent completion Push dispatch failed");
                            }
                        });
                    }
                }
                Some(Ok(Message::Ping(data))) => if socket.send(Message::Pong(data)).await.is_err() { break; },
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(error)) => {
                    tracing::warn!(%daemon_id, %error, "Daemon Agent relay read failed");
                    break;
                }
                Some(Ok(Message::Binary(_) | Message::Pong(_))) => {}
            },
            message = outbound.recv() => match message {
                Some(queued) => {
                    let delivery = state.hub.key_delivery.read(&state.pool).await;
                    if delivery.current(daemon_id, queued.epoch).await
                        && super::send_frame(&mut socket, Message::Text(queued.frame.into())).await.is_err()
                    { break; }
                },
                None => break,
            },
            () = credential.revoked() => break,
        }
    }
    state
        .hub
        .unregister_daemon_agent(daemon_id, registration)
        .await;
    tracing::info!(
        %daemon_id,
        %registration,
        elapsed_ms = connected_at.elapsed().as_millis(),
        "Daemon Agent relay disconnected"
    );
}
