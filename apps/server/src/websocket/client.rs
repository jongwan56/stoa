//! The Web client's `/ws/client` socket: Server changes and runtime status for one session.
use std::time::Duration;

use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
};
use stoa_domain::GlobalSequence;
use stoa_protocol::{ClientMessage, PROTOCOL_MAJOR, ServerMessage};

use super::{parse_text, send_json};
use crate::{
    AppState,
    access::{Access, SessionWatch},
    auth::require_origin,
    error::{AppError, AppResult},
    state::{latest_sequence, oldest_replay_sequence, replay_after},
    visibility::View,
};

const KEEPALIVE: Duration = Duration::from_secs(60);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckedRuntime {
    #[serde(rename = "type")]
    kind: &'static str,
    daemon_id: stoa_domain::DaemonId,
    sealed: crate::key_delivery::CheckedActiveSealed,
    #[serde(skip_serializing_if = "Option::is_none")]
    bundle_id: Option<uuid::Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<uuid::Uuid>,
}

pub async fn client_upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let session = state.hub.watch_sessions();
    let access = crate::access::require_access(&state, &headers).await?;
    // The socket outlives the upgrade request, so it keeps the asking device's language itself.
    let language = stoa_text::current();
    Ok(upgrade
        .max_message_size(256 * 1024)
        .max_frame_size(256 * 1024)
        .on_upgrade(move |socket| {
            stoa_text::scope(language, client_socket(state, socket, session, access))
        }))
}

async fn client_socket(
    state: AppState,
    mut socket: WebSocket,
    session: SessionWatch,
    access: Access,
) {
    if let Err(error) = run_client_socket(&state, &mut socket, session, access).await {
        tracing::debug!(%error, "client websocket closed");
        let _ = send_json(
            &mut socket,
            &ServerMessage::Error {
                code: "connection_error".into(),
                message: stoa_text::text!("server.websocket.connectionLost"),
            },
        )
        .await;
    }
}

async fn run_client_socket(
    state: &AppState,
    socket: &mut WebSocket,
    mut session: SessionWatch,
    mut access: Access,
) -> AppResult<()> {
    let first = tokio::time::timeout(Duration::from_secs(10), socket.recv())
        .await
        .map_err(|_| AppError::invalid("hello timeout"))?
        .ok_or_else(|| AppError::invalid("missing hello"))?
        .map_err(|error| AppError::invalid(format!("websocket: {error}")))?;
    let hello: ClientMessage = parse_text(first)?;
    let ClientMessage::Hello {
        versions,
        resume_after,
        ..
    } = hello
    else {
        return Err(AppError::invalid("first message must be hello"));
    };
    if versions.minimum > PROTOCOL_MAJOR || versions.maximum < PROTOCOL_MAJOR {
        return Err(AppError::invalid("no common protocol version"));
    }
    // The session may have ended or changed before the Hello came; the first state goes out
    // under the access that holds now.
    if session.is_stale(&access) {
        refresh_view(state, &mut session, &mut access).await?;
    }

    let mut receiver = state.hub.subscribe();
    let current = latest_sequence(&state.pool).await?;
    let oldest = oldest_replay_sequence(&state.pool).await?;
    send_json(
        socket,
        &ServerMessage::Welcome {
            protocol_major: PROTOCOL_MAJOR,
            sequence: current,
            oldest_replay_sequence: oldest,
        },
    )
    .await?;
    if let Some(message) = View::new(&state.pool, &access.scope, access.device.bundle_id)
        .message(ServerMessage::AgentStatuses {
            statuses: state.hub.agent_statuses().await,
        })
        .await?
    {
        send_json(socket, &message).await?;
    }
    for entry in state.hub.host_jobs_summaries().await {
        if !access.allows(entry.daemon_id) {
            continue;
        }
        send_json(
            socket,
            &ServerMessage::HostJobsSummary {
                daemon_id: entry.daemon_id,
                summary: entry.summary,
            },
        )
        .await?;
    }

    replay_or_snapshot(state, socket, &access, resume_after, current).await?;

    // Only for proxies that close quiet connections: `session` follows the session itself.
    let mut keepalive =
        tokio::time::interval_at(tokio::time::Instant::now() + KEEPALIVE, KEEPALIVE);
    loop {
        tokio::select! {
            message = socket.recv() => {
                let Some(message) = message else { return Ok(()); };
                match message.map_err(|error| AppError::invalid(format!("websocket: {error}")))? {
                    Message::Text(text) => match serde_json::from_str::<ClientMessage>(&text) {
                        Ok(ClientMessage::Ping { nonce, after_sequence }) => {
                            if let Some(after) = after_sequence {
                                let changed = refresh_view(state, &mut session, &mut access).await?;
                                let sequence = latest_sequence(&state.pool).await?;
                                if changed {
                                    send_json(socket, &ServerMessage::SnapshotRequired { sequence }).await?;
                                } else if after != sequence {
                                    replay_or_snapshot(state, socket, &access, after, sequence).await?;
                                }
                            }
                            send_json(socket, &ServerMessage::Pong { nonce }).await?;
                        }
                        Ok(ClientMessage::Hello { .. }) => return Err(AppError::invalid("duplicate hello")),
                        Err(error) => return Err(AppError::invalid(format!("client message: {error}"))),
                    },
                    Message::Close(_) => return Ok(()),
                    Message::Ping(data) => socket.send(Message::Pong(data)).await
                        .map_err(|error| AppError::internal(format!("websocket send: {error}")))?,
                    Message::Pong(_) | Message::Binary(_) => {}
                }
            }
            message = receiver.recv() => match message {
                Ok(message) => {
                    // The new snapshot must reflect any grants or memberships that changed. A key
                    // change can be the only news that this device lost or gained a Host, and the
                    // projection it shows no longer matches then.
                    match message {
                        ServerMessage::SnapshotRequired { .. } => {
                            refresh_view(state, &mut session, &mut access).await?;
                        }
                        ServerMessage::HostKeysChanged { .. }
                            if refresh_view(state, &mut session, &mut access).await? =>
                        {
                            let sequence = latest_sequence(&state.pool).await?;
                            send_json(socket, &ServerMessage::SnapshotRequired { sequence }).await?;
                        }
                        _ => {}
                    }
                    let wanted = match message {
                        ServerMessage::HostKeysChanged { daemon_id } => access.allows(daemon_id),
                        ServerMessage::PendingInstallsChanged { daemon_id } =>
                            access.device.kind == crate::access::DeviceKind::Device
                                && daemon_id.is_none_or(|daemon_id| access.allows(daemon_id)),
                        ServerMessage::SealedRuntime { daemon_id, bundle_id, device_id, .. } =>
                            access.allows(daemon_id)
                                && bundle_id.is_none_or(|id| id == access.device.bundle_id)
                                && device_id.is_none_or(|id| id == access.device.id),
                        _ => true,
                    };
                    if wanted
                        && let Some(message) =
                            View::new(&state.pool, &access.scope,access.device.bundle_id).message(message).await?
                    {
                        match message {
                            ServerMessage::SealedRuntime { daemon_id, sealed, bundle_id, device_id } => {
                                let delivery = state.hub.key_delivery.read(&state.pool).await;
                                if let Ok(sealed) = delivery.check(daemon_id, sealed, None).await {
                                    send_json(socket, &CheckedRuntime { kind: "sealedRuntime", daemon_id, sealed, bundle_id, device_id }).await?;
                                }
                            }
                            clear @ (ServerMessage::Welcome { .. }
                            | ServerMessage::ChangeBatch { .. }
                            | ServerMessage::SnapshotRequired { .. }
                            | ServerMessage::DaemonStatus { .. }
                            | ServerMessage::AgentStatuses { .. }
                            | ServerMessage::AgentStatus { .. }
                            | ServerMessage::HostJobsSummary { .. }
                            | ServerMessage::IdentitiesChanged
                            | ServerMessage::HostKeysChanged { .. }
                            | ServerMessage::PendingInstallsChanged { .. }
                            | ServerMessage::VersionsChanged { .. }
                            | ServerMessage::Pong { .. }
                            | ServerMessage::Error { .. }) => send_json(socket, &clear).await?,
                        }
                    }
                },
                // A missed key change cannot be replayed: the client reconnects and reads again.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return Ok(()),
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
            },
            result = session.changed(&access) => {
                result?;
                if refresh_view(state, &mut session, &mut access).await? {
                    let sequence = latest_sequence(&state.pool).await?;
                    send_json(socket, &ServerMessage::SnapshotRequired { sequence }).await?;
                }
            }
            _ = keepalive.tick() => {
                socket.send(Message::Ping(Vec::new().into())).await
                    .map_err(|error| AppError::internal(format!("websocket keepalive: {error}")))?;
            },
        }
    }
}

/// Follows a revoked session or changed membership, returning whether what the client sees
/// changed: its allowed Daemons, or the person it belongs to after joining someone.
async fn refresh_view(
    state: &AppState,
    session: &mut SessionWatch,
    access: &mut Access,
) -> AppResult<bool> {
    let Some(current) = session
        .reauthenticate(&state.pool, &access.session_hash)
        .await?
    else {
        return Err(AppError::Unauthorized);
    };
    let changed =
        current.scope != access.scope || current.device.bundle_id != access.device.bundle_id;
    *access = current;
    Ok(changed)
}

/// Recheck coverage on the rows we actually read: pruning can advance during a handshake.
async fn replay_or_snapshot(
    state: &AppState,
    socket: &mut WebSocket,
    access: &crate::access::Access,
    after: GlobalSequence,
    current: GlobalSequence,
) -> AppResult<()> {
    if after == current {
        return Ok(());
    }
    if after.get() < current.get() && current.get() - after.get() <= 1000 {
        let batches = replay_after(&state.pool, after).await?;
        let deletes_daemon = batches.iter().any(|batch| {
            batch.changes.iter().any(|change| {
                matches!(
                    change,
                    stoa_protocol::AggregateChange::Delete {
                        aggregate: stoa_protocol::AggregateRef::Daemon { .. },
                        ..
                    }
                )
            })
        });
        if !deletes_daemon
            && batches
                .last()
                .is_some_and(|b| b.sequence.get() >= current.get())
            && batches
                .iter()
                .enumerate()
                .all(|(i, b)| b.sequence.get() == after.get() + i as u64 + 1)
        {
            let view = View::new(&state.pool, &access.scope, access.device.bundle_id);
            for batch in batches {
                send_json(
                    socket,
                    &ServerMessage::ChangeBatch {
                        batch: view.batch(batch).await?,
                    },
                )
                .await?;
            }
            return Ok(());
        }
    }
    send_json(
        socket,
        &ServerMessage::SnapshotRequired { sequence: current },
    )
    .await
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn a_committed_key_change_reaches_only_allowed_control_clients() {
        use crate::tests::harness::{self, LiveServer};
        use futures_util::{SinkExt, StreamExt};
        use stoa_domain::GlobalSequence;
        use stoa_protocol::ServerMessage;

        let pool = harness::database().await;
        let host = harness::add_host_with_credential(&pool, "key-event-credential").await;
        let other = harness::add_host(&pool).await;
        harness::add_device(&pool, "key-event-allowed", &[host]).await;
        harness::add_device(&pool, "key-event-unrelated", &[other]).await;
        sqlx::query(
            "INSERT INTO host_key_generations
                (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
             VALUES (?, 1, 'prepared', 0, 0, 'fixture', 'fixture')",
        ).bind(host.to_string()).execute(&pool).await.unwrap();
        let server = LiveServer::start(pool.clone()).await;
        let mut allowed = server.client("key-event-allowed").await;
        let mut unrelated = server.client("key-event-unrelated").await;
        for socket in [&mut allowed, &mut unrelated] {
            socket
                .send(harness::hello(GlobalSequence::default()))
                .await
                .unwrap();
            harness::receive_welcome(socket).await;
        }
        let changed = reqwest::Client::new()
            .post(format!(
                "http://{}/api/daemons/{host}/key-generations/1/activate",
                server.address
            ))
            .bearer_auth("key-event-credential")
            .send()
            .await
            .unwrap();
        assert_eq!(changed.status(), reqwest::StatusCode::NO_CONTENT);
        assert!(matches!(harness::receive_server(&mut allowed).await,
            ServerMessage::HostKeysChanged { daemon_id } if daemon_id == host));
        let generation: String =
            sqlx::query_scalar("SELECT state FROM host_key_generations WHERE daemon_id = ?")
                .bind(host.to_string())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(generation, "active");
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), unrelated.next())
                .await
                .is_err()
        );
    }

    /// Reads `socket` until it closes, failing if that takes longer than `within`.
    async fn closes(socket: &mut crate::tests::harness::WebSocket, within: std::time::Duration) {
        use futures_util::StreamExt;
        tokio::time::timeout(within, async {
            while let Some(Ok(message)) = socket.next().await {
                if message.is_close() {
                    return;
                }
            }
        })
        .await
        .expect("the socket stays open");
    }

    #[tokio::test]
    async fn a_session_that_ends_closes_its_sockets_at_once_and_spares_others() {
        use crate::tests::harness::{self, LiveServer};
        use futures_util::{SinkExt, StreamExt};
        use std::time::Duration;
        use stoa_domain::GlobalSequence;
        use stoa_protocol::ServerMessage;
        use tower::ServiceExt;

        let pool = harness::database().await;
        let host = harness::add_host(&pool).await;
        let cookie = harness::add_device(&pool, "forgotten", &[host]).await;
        harness::add_device(&pool, "kept", &[host]).await;
        harness::add_device(&pool, "lapsing", &[host]).await;
        sqlx::query(
            "UPDATE access_devices SET kind = 'temporary',
                 last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours', '+2 seconds')
             WHERE token_hash = ?",
        )
        .bind(crate::crypto::token_hash("lapsing"))
        .execute(&pool)
        .await
        .unwrap();
        let server = LiveServer::start(pool).await;
        let mut control = server.client("forgotten").await;
        control
            .send(harness::hello(GlobalSequence::default()))
            .await
            .unwrap();
        harness::receive_welcome(&mut control).await;
        let mut terminals = server.websocket("forgotten", "/ws/terminals").await;
        let mut agents = server.websocket("forgotten", "/ws/agents").await;
        let mut kept = server.websocket("kept", "/ws/agents").await;
        let mut lapsing = server.websocket("lapsing", "/ws/terminals").await;
        // Upgraded, but its Hello comes only after the session ends.
        let mut unwelcomed = server.client("forgotten").await;

        let forgotten = server
            .app()
            .oneshot(harness::post_json(
                "/api/auth/forget-session",
                &serde_json::json!({}),
                Some(&server.origin),
                Some(&cookie),
            ))
            .await
            .unwrap();
        assert_eq!(forgotten.status(), axum::http::StatusCode::OK);
        for socket in [&mut control, &mut terminals, &mut agents] {
            closes(socket, Duration::from_secs(2)).await;
        }
        unwelcomed
            .send(harness::hello(GlobalSequence::default()))
            .await
            .unwrap();
        assert!(matches!(
            harness::receive_server(&mut unwelcomed).await,
            ServerMessage::Error { .. }
        ));
        closes(&mut unwelcomed, Duration::from_secs(2)).await;
        // A temporary device's sockets close when it reaches two idle hours.
        closes(&mut lapsing, Duration::from_secs(5)).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(100), kept.next())
                .await
                .is_err()
        );
    }
}
