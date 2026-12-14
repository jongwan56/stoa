//! Each Daemon's control socket: its capabilities, the reconcile it gets on connecting, its
//! messages and the grace before a disconnected Daemon shows offline.
use std::{ops::ControlFlow, time::Duration};

use axum::{
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
};
use sqlx::Row;
use stoa_domain::DaemonId;
use stoa_protocol::{
    DaemonConnectionStatus, DaemonMessage, DaemonServerMessage, PROTOCOL_MAJOR, ServerMessage,
};
use uuid::Uuid;

use super::{DaemonRuntimeQuery, parse_text, send_json};
use crate::{
    AppState,
    auth::authenticate_daemon,
    error::{AppError, AppResult},
    hub::{DaemonCapabilities, DaemonCredential},
};

const DAEMON_OFFLINE_GRACE: Duration = Duration::from_secs(15);

pub async fn daemon_upgrade(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    Query(runtime): Query<DaemonRuntimeQuery>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    let credential = authenticate_daemon(&state, daemon_id, &headers).await?;
    Ok(upgrade.on_upgrade(move |socket| {
        daemon_socket(state, daemon_id, runtime.runtime_id, credential, socket)
    }))
}

async fn daemon_socket(
    state: AppState,
    daemon_id: DaemonId,
    runtime_id: Uuid,
    mut credential: DaemonCredential,
    mut socket: WebSocket,
) {
    if let Err(error) =
        run_daemon_socket(&state, daemon_id, runtime_id, &mut credential, &mut socket).await
    {
        tracing::debug!(%error, %daemon_id, %runtime_id, "daemon websocket closed");
    }
}

async fn run_daemon_socket(
    state: &AppState,
    daemon_id: DaemonId,
    runtime_id: Uuid,
    credential: &mut DaemonCredential,
    socket: &mut WebSocket,
) -> AppResult<()> {
    let connected_at = tokio::time::Instant::now();
    let first = tokio::time::timeout(Duration::from_secs(10), socket.recv())
        .await
        .map_err(|_| AppError::invalid("hello timeout"))?
        .ok_or_else(|| AppError::invalid("missing hello"))?
        .map_err(|error| AppError::invalid(format!("websocket: {error}")))?;
    let hello: DaemonMessage = parse_text(first)?;
    let DaemonMessage::Hello {
        daemon_id: claimed,
        versions,
        capabilities,
        version,
        hosts,
        ..
    } = hello
    else {
        return Err(AppError::invalid("first message must be hello"));
    };
    if claimed != daemon_id {
        return Err(AppError::Forbidden);
    }
    if versions.minimum > PROTOCOL_MAJOR || versions.maximum < PROTOCOL_MAJOR {
        return Err(AppError::invalid("no common protocol version"));
    }
    let capabilities = DaemonCapabilities::from_hello(&capabilities);
    let (registration, mut control_messages, seamless_handover) = state
        .hub
        .register_daemon_control_with(
            daemon_id,
            runtime_id,
            DaemonConnectionStatus::Reconnecting,
            capabilities,
        )
        .await;
    state
        .hub
        .set_daemon_version(daemon_id, registration, version.clone())
        .await;
    state
        .hub
        .set_daemon_hosts(daemon_id, registration, hosts)
        .await;
    tracing::info!(
        %daemon_id,
        %registration,
        %runtime_id,
        %version,
        seamless_handover,
        "Daemon control registered"
    );
    let result = async {
        crate::install::mark_connected(state, daemon_id).await?;
        state.hub.host_keys_changed(daemon_id);
        if !seamless_handover {
            state.hub.send(ServerMessage::DaemonStatus {
                daemon_id,
                status: DaemonConnectionStatus::Reconnecting,
                sleeping: false,
                last_seen_at: None,
            });
        }
        send_json(
            socket,
            &DaemonServerMessage::Welcome {
                protocol_major: PROTOCOL_MAJOR,
                heartbeat_interval_ms: 15_000,
                capabilities: Vec::new(),
            },
        )
        .await?;
        replay_key_control(state, daemon_id, socket, true).await?;
        let inventory = crate::state::stored_layout::inventory(&state.pool, daemon_id).await?;
        send_json(socket, &inventory).await?;
        daemon_message_loop(
            state,
            daemon_id,
            registration,
            socket,
            credential,
            &mut control_messages,
        )
        .await
    }
    .await;
    let was_current = state
        .hub
        .unregister_daemon_control(daemon_id, registration)
        .await;
    if was_current {
        let last_seen = mark_daemon_seen(&state.pool, daemon_id).await.ok();
        let sleeping = state.hub.daemon_sleeping(daemon_id).await;
        state.hub.send(ServerMessage::DaemonStatus {
            daemon_id,
            status: if sleeping {
                DaemonConnectionStatus::Offline
            } else {
                DaemonConnectionStatus::Reconnecting
            },
            sleeping,
            last_seen_at: last_seen.clone(),
        });
        let hub = state.hub.clone();
        tokio::spawn(async move {
            tokio::time::sleep(DAEMON_OFFLINE_GRACE).await;
            if hub
                .mark_daemon_offline_if_current(daemon_id, registration)
                .await
            {
                hub.send(ServerMessage::DaemonStatus {
                    daemon_id,
                    status: DaemonConnectionStatus::Offline,
                    sleeping: false,
                    last_seen_at: last_seen,
                });
            }
        });
    }
    tracing::info!(
        %daemon_id,
        %registration,
        elapsed_ms = connected_at.elapsed().as_millis(),
        was_current,
        error = ?result.as_ref().err(),
        "Daemon control disconnected"
    );
    result
}

async fn daemon_message_loop(
    state: &AppState,
    daemon_id: DaemonId,
    registration: Uuid,
    socket: &mut WebSocket,
    credential: &mut DaemonCredential,
    control_messages: &mut tokio::sync::mpsc::Receiver<DaemonServerMessage>,
) -> AppResult<()> {
    let ready_started = tokio::time::Instant::now();
    let mut last_heartbeat = tokio::time::Instant::now();
    let mut watchdog = tokio::time::interval(Duration::from_secs(5));
    watchdog.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            message = socket.recv() => {
                let Some(message) = message else { return Ok(()); };
                match message.map_err(|error| AppError::invalid(format!("websocket: {error}")))? {
                    Message::Text(text) => {
                        if handle_daemon_message(
                            state,
                            daemon_id,
                            registration,
                            ready_started,
                            &mut last_heartbeat,
                            &text,
                        )
                        .await?
                        .is_break()
                        {
                            return Ok(());
                        }
                    }
                    Message::Close(_) => return Ok(()),
                    Message::Ping(data) => socket
                        .send(Message::Pong(data))
                        .await
                        .map_err(|error| AppError::internal(format!("websocket send: {error}")))?,
                    Message::Pong(_) | Message::Binary(_) => {}
                }
            },
            () = credential.revoked() => return Err(AppError::Unauthorized),
            outbound = control_messages.recv() => match outbound {
                Some(message) => send_host_control(state, daemon_id, socket, message).await?,
                None => return Ok(()),
            },
            _ = watchdog.tick() => {
                if last_heartbeat.elapsed() > Duration::from_secs(45) {
                    return Err(AppError::invalid("daemon heartbeat timed out"));
                }
                replay_key_control(state, daemon_id, socket, false).await?;
            }
        }
    }
}

async fn replay_key_control(
    state: &AppState,
    host: DaemonId,
    socket: &mut WebSocket,
    connected: bool,
) -> AppResult<()> {
    for message in crate::key_reset::pending_controls(&state.pool, host).await? {
        send_host_control(state, host, socket, message).await?;
    }
    if connected || crate::host_keys::recipients_due(&state.pool, host).await? {
        send_host_control(
            state,
            host,
            socket,
            DaemonServerMessage::KeyRecipients(
                crate::host_keys::recipients(&mut *state.pool.acquire().await?, host).await?,
            ),
        )
        .await?;
    }
    for message in crate::host_keys::queued(state, host).await? {
        if !state.hub.daemon_keys_missing(host).await
            || matches!(message, DaemonServerMessage::ShareKeyEnded { .. })
        {
            send_host_control(state, host, socket, message).await?;
        }
    }
    Ok(())
}

async fn send_host_control(
    state: &AppState,
    host: DaemonId,
    socket: &mut WebSocket,
    mut message: DaemonServerMessage,
) -> AppResult<()> {
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    match &mut message {
        DaemonServerMessage::StartKeyReset if !state.hub.daemon_keys_missing(host).await => {
            return Ok(());
        }
        DaemonServerMessage::PairHello(pending) => {
            let epoch = delivery.epoch(host).await?;
            if !epoch.active()
                || !delivery
                    .pairing_exists(host, pending.hello.invite_id, pending.hello.device_id)
                    .await?
            {
                return Ok(());
            }
            pending.removal_revision = epoch.revision();
        }
        DaemonServerMessage::HostDelivery(record) => {
            let Ok(epoch) = delivery.require(host, record.sealed.parts().0).await else {
                return Ok(());
            };
            record.removal_revision = epoch.revision();
            let current: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM host_deliveries WHERE daemon_id = ? AND id = ? AND sealed = ?)",
            ).bind(host.to_string()).bind(record.id.to_string()).bind(record.sealed.as_str())
                .fetch_one(&state.pool).await?;
            if !current {
                return Ok(());
            }
        }
        DaemonServerMessage::SealedHostRpc { request, .. } => {
            if delivery
                .require(host, request.sealed.parts().0)
                .await
                .is_err()
            {
                return Ok(());
            }
        }
        _ => drop(delivery),
    }
    send_json(socket, &message).await
}

/// Acts on one text message from the Daemon. `Break` ends the connection without an error: the
/// Daemon is going to sleep.
async fn handle_daemon_message(
    state: &AppState,
    daemon_id: DaemonId,
    registration: Uuid,
    ready_started: tokio::time::Instant,
    last_heartbeat: &mut tokio::time::Instant,
    text: &str,
) -> AppResult<ControlFlow<()>> {
    match serde_json::from_str::<DaemonMessage>(text) {
        Ok(DaemonMessage::KeysMissing) => {
            state
                .hub
                .mark_daemon_keys_missing(daemon_id, registration)
                .await
        }
        Ok(DaemonMessage::PairAccept(accept)) => {
            crate::host_keys::accept_pair(state, daemon_id, accept).await?
        }
        Ok(DaemonMessage::PairRejected {
            invite_id,
            device_id,
        }) => {
            crate::host_keys::reject_pair(state, daemon_id, invite_id, device_id).await?;
        }
        Ok(DaemonMessage::SealedRuntime {
            sealed,
            bundle_id,
            device_id,
        }) => {
            let (generation, purpose, _) = sealed.parts();
            let permitted = match purpose {
                "runtime.conversation" => bundle_id.is_some(),
                "runtime.terminalCommands"
                | "runtime.terminalDirectories"
                | "runtime.hostAgents"
                | "runtime.backgroundTasks" => bundle_id.is_none() && device_id.is_none(),
                _ => false,
            };
            if !permitted {
                return Err(AppError::invalid("invalid sealed runtime purpose"));
            }
            let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
            if crate::host_keys::require_active_generation(&mut tx, daemon_id, generation)
                .await
                .is_ok()
            {
                state
                    .hub
                    .set_sealed_runtime(daemon_id, sealed, bundle_id, device_id)
                    .await;
            }
            tx.commit().await?;
        }
        Ok(DaemonMessage::SealedHostRpcResult(result)) => {
            state
                .hub
                .answer_sealed_rpc(daemon_id, registration, result)
                .await;
        }
        Ok(DaemonMessage::ShareKeyEndedAck { key_share_id }) => {
            sqlx::query(
                "DELETE FROM share_key_hosts WHERE key_share_id = ? AND daemon_id = ? AND ended",
            )
            .bind(key_share_id.to_string())
            .bind(daemon_id.to_string())
            .execute(&state.pool)
            .await?;
        }
        Ok(DaemonMessage::HostDeliveryHandled { delivery_id }) => {
            crate::host_keys::acknowledge_delivery(state, daemon_id, delivery_id).await?;
        }
        Ok(DaemonMessage::PowerState { sleeping: true }) => {
            if state
                .hub
                .mark_daemon_sleeping(daemon_id, registration)
                .await
            {
                state.hub.send(ServerMessage::DaemonStatus {
                    daemon_id,
                    status: DaemonConnectionStatus::Offline,
                    sleeping: true,
                    last_seen_at: mark_daemon_seen(&state.pool, daemon_id).await.ok(),
                });
            }
            return Ok(ControlFlow::Break(()));
        }
        Ok(DaemonMessage::PowerState { sleeping: false }) => {}
        Ok(DaemonMessage::ForceMoveAgentPaneResult {
            request_id,
            ok,
            failure,
        }) => {
            let result = if ok {
                Ok(())
            } else {
                Err(failure.unwrap_or(stoa_protocol::HostControlFailure {
                    code: stoa_protocol::HostControlErrorCode::ForceMoveFailed,
                    detail: None,
                }))
            };
            state
                .hub
                .resolve_force_move_agent_pane(daemon_id, request_id, result)
                .await;
        }
        Ok(DaemonMessage::JobHookResult {
            request_id,
            status,
            body,
        }) => {
            state
                .hub
                .resolve_job_hook(
                    daemon_id,
                    request_id,
                    crate::hub::JobHookDelivery { status, body },
                )
                .await;
        }
        Ok(DaemonMessage::HostJobsSummary { summary }) => {
            state
                .hub
                .set_host_jobs_summary(daemon_id, registration, summary)
                .await;
        }
        Ok(DaemonMessage::ConversationPaneRequest { bundle_id, pane_id }) => {
            // A Pane that is gone or on another Host is not this person's request.
            if crate::panes::pane_daemon(&state.pool, pane_id)
                .await
                .is_ok_and(|owner| owner == daemon_id)
                && let Err(error) = crate::notification_ledger::request(
                    &state.pool,
                    pane_id,
                    Some(&bundle_id.to_string()),
                )
                .await
            {
                tracing::warn!(%pane_id, ?error, "Could not record the conversation's Pane request");
            }
        }
        Ok(DaemonMessage::PreviewStateResult {
            request_id,
            response,
        }) => {
            state
                .hub
                .resolve_preview_state(daemon_id, request_id, response)
                .await;
        }
        Ok(DaemonMessage::AgentRouteAuthorized {
            request_id,
            accepted,
        }) => {
            state
                .hub
                .complete_agent_route(daemon_id, request_id, accepted)
                .await;
        }
        Ok(DaemonMessage::Heartbeat { .. }) => {
            *last_heartbeat = tokio::time::Instant::now();
            mark_daemon_seen(&state.pool, daemon_id).await?;
        }
        Ok(DaemonMessage::Ready {
            protocol_major,
            recovery_pending,
        }) => {
            if protocol_major != PROTOCOL_MAJOR {
                return Err(AppError::invalid("invalid daemon readiness"));
            }
            if state
                .hub
                .mark_daemon_ready(daemon_id, registration, recovery_pending)
                .await
            {
                tracing::info!(
                    %daemon_id,
                    %registration,
                    ready_ms = ready_started.elapsed().as_millis(),
                    "Daemon control ready"
                );
                state.hub.send(ServerMessage::DaemonStatus {
                    daemon_id,
                    status: DaemonConnectionStatus::Online,
                    sleeping: false,
                    last_seen_at: None,
                });
            }
        }
        // What an Agent Host update waits for changes while the Daemon stays connected.
        Ok(DaemonMessage::HostVersions { hosts }) => {
            state
                .hub
                .set_daemon_hosts(daemon_id, registration, hosts)
                .await;
        }
        Ok(DaemonMessage::MaintenanceProgress {
            operation_id,
            report_id,
            action,
            state: maintenance_state,
            phase,
            error_code,
            sealed_detail,
        }) => {
            match state
                .hub
                .update_daemon_maintenance(
                    daemon_id,
                    registration,
                    operation_id,
                    action,
                    maintenance_state,
                    phase,
                    error_code,
                    sealed_detail,
                    report_id,
                )
                .await
            {
                Ok(()) => {
                    if let Some(report_id) = report_id {
                        state
                            .hub
                            .send_daemon_control(
                                daemon_id,
                                DaemonServerMessage::MaintenanceProgressReceived { report_id },
                            )
                            .await;
                    }
                }
                Err(AppError::KeyRotating | AppError::KeyGenerationStale) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(DaemonMessage::TerminalReady { request_id, .. }) => {
            state
                .hub
                .resolve_terminal_ensure(daemon_id, request_id, true)
                .await;
        }
        Ok(DaemonMessage::TerminalError {
            request_id: Some(request_id),
            ..
        }) => {
            state
                .hub
                .resolve_terminal_ensure(daemon_id, request_id, false)
                .await;
        }
        Ok(DaemonMessage::TerminalError {
            request_id: None, ..
        }) => {}
        Ok(DaemonMessage::Hello { .. }) => {
            return Err(AppError::invalid("duplicate hello"));
        }
        Err(error) => return Err(AppError::invalid(format!("daemon message: {error}"))),
    }
    Ok(ControlFlow::Continue(()))
}

/// Updates when a Host that has connected was last seen. One whose connection was refused before
/// it first connected stays never seen ([`crate::install::mark_connected`]).
async fn mark_daemon_seen(pool: &sqlx::SqlitePool, daemon_id: DaemonId) -> AppResult<String> {
    let row = sqlx::query(
        "UPDATE daemons
         SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND last_seen_at IS NOT NULL RETURNING last_seen_at",
    )
    .bind(daemon_id.to_string())
    .fetch_one(pool)
    .await?;
    Ok(row.try_get("last_seen_at")?)
}
