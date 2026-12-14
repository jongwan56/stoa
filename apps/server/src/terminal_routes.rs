use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use stoa_domain::PaneId;
use stoa_protocol::{
    DaemonServerMessage, TerminalLoopbackRoute, TerminalRouteDescriptor, TerminalRouteRequest,
};

use crate::{
    AppState, auth::require_origin, crypto::random_token, error::AppResult, hub::unix_time,
    panes::terminal_daemon,
};

use stoa_protocol::ROUTE_TICKET_LIFETIME_SECONDS;

pub async fn negotiate(
    State(state): State<AppState>,
    Path(pane_id): Path<PaneId>,
    headers: HeaderMap,
    Json(request): Json<TerminalRouteRequest>,
) -> AppResult<Json<TerminalRouteDescriptor>> {
    let started = std::time::Instant::now();
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    let daemon_id = terminal_daemon(&state.pool, pane_id).await?;
    access.require_daemon(daemon_id)?;
    if let Some(cwd) = crate::closed_items::stored_terminal_cwd(&state.pool, pane_id).await?
        && !crate::state::ensure_stored_terminal(&state.hub, daemon_id, pane_id, None, Some(cwd))
            .await
    {
        return Err(crate::AppError::Conflict(stoa_text::text!(
            "server.terminals.restoredNotReady"
        )));
    }
    let ticket = random_token(32);
    let expires_at = unix_time().saturating_add(ROUTE_TICKET_LIFETIME_SECONDS);
    let loopback_port = state.hub.daemon_loopback_port(daemon_id).await;
    let authorized = if loopback_port.is_some() {
        state
            .hub
            .send_daemon_control(
                daemon_id,
                DaemonServerMessage::AuthorizeTerminalRoute {
                    ticket_hash: stoa_protocol::route_ticket_hash(&ticket),
                    pane_id,
                    attachment_id: request.attachment_id,
                    expires_at,
                },
            )
            .await
    } else {
        false
    };
    stoa_telemetry::event("server.terminal_route")
        .duration(started.elapsed())
        .attr("pane", pane_id.to_string())
        .attr("route", "loopback")
        .attr(
            "result",
            if authorized {
                "available"
            } else {
                "unavailable"
            },
        )
        .emit();
    Ok(Json(TerminalRouteDescriptor {
        loopback: authorized.then(|| TerminalLoopbackRoute {
            url: format!(
                "ws://127.0.0.1:{}/terminal",
                loopback_port.expect("authorized loopback has a port")
            ),
            ticket,
            expires_at,
        }),
    }))
}

#[cfg(test)]
mod tests {
    use crate::{AppState, crypto::token_hash, tests::harness};
    use futures_util::{SinkExt, StreamExt};
    use stoa_domain::DaemonId;
    use stoa_protocol::{DaemonMessage, DaemonServerMessage, VersionRange};
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{Message, client::IntoClientRequest},
    };
    use uuid::Uuid;

    type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    async fn send(socket: &mut Socket, message: &DaemonMessage) {
        socket
            .send(Message::Text(
                serde_json::to_string(message).unwrap().into(),
            ))
            .await
            .unwrap();
    }

    async fn ready_daemon(address: std::net::SocketAddr, daemon_id: DaemonId) -> Socket {
        let mut request = format!(
            "ws://{address}/ws/daemon/{daemon_id}?runtimeId={}",
            Uuid::now_v7()
        )
        .into_client_request()
        .unwrap();
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {daemon_id}").parse().unwrap(),
        );
        let mut socket = connect_async(request).await.unwrap().0;
        let hello = DaemonMessage::Hello {
            daemon_id,
            versions: VersionRange::default(),
            capabilities: Vec::new(),
            platform: "linux".into(),
            version: "0.0.0".into(),
            hosts: Vec::new(),
        };
        send(&mut socket, &hello).await;
        let ready = DaemonMessage::Ready {
            protocol_major: stoa_protocol::PROTOCOL_MAJOR,
            recovery_pending: 0,
        };
        send(&mut socket, &ready).await;
        socket
    }

    async fn next_request(socket: &mut Socket) -> DaemonServerMessage {
        loop {
            let message = tokio::time::timeout(std::time::Duration::from_secs(3), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let Message::Text(text) = message else {
                continue;
            };
            let message = serde_json::from_str(&text).unwrap();
            if matches!(
                message,
                DaemonServerMessage::EnsureStoredTerminal { .. }
                    | DaemonServerMessage::SealedHostRpc { .. }
            ) {
                return message;
            }
        }
    }

    #[tokio::test]
    async fn terminal_route_ignores_other_hosts_and_rejects_plaintext_sdp() {
        let pool = crate::tests::harness::database().await;
        let (owner, other) = (DaemonId::new(), DaemonId::new());
        for daemon in [owner, other] {
            sqlx::query("INSERT INTO daemons(id, revision, credential_hash) VALUES (?, 0, ?)")
                .bind(daemon.to_string())
                .bind(token_hash(&daemon.to_string()))
                .execute(&pool)
                .await
                .unwrap();
        }
        let cookie = harness::add_session(&pool, "device-session").await;
        let (_, _, pane) = harness::add_workspace(&pool, owner, "Work").await;
        // A restored Terminal must be ready before any route is offered.
        let recovery = "e1.1.pane.recoveryCwd.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        sqlx::query("UPDATE panes SET sealed_recovery_cwd = ? WHERE id = ?")
            .bind(recovery)
            .bind(pane.to_string())
            .execute(&pool)
            .await
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let config = crate::tests::harness::config_at(crate::tests::harness::ORIGIN);
        let origin = config.allowed_origin.clone();
        let state = AppState::new(pool.clone(), config);
        let app = crate::router(state.clone());
        let _server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        }));
        let mut owning = ready_daemon(address, owner).await;
        let mut foreign = ready_daemon(address, other).await;
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let statuses = state.hub.daemon_statuses().await;
                if [owner, other].iter().all(|id| {
                    statuses.get(id) == Some(&stoa_protocol::DaemonConnectionStatus::Online)
                }) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("both Daemons completed readiness after key recipients");

        let negotiate = |offer_sdp: Option<&str>| {
            reqwest::Client::new()
                .post(format!("http://{address}/api/terminal-routes/{pane}"))
                .header(
                    crate::protocol_guard::HEADER,
                    crate::tests::harness::TEST_PROTOCOL,
                )
                .header("origin", &origin)
                .header("cookie", &cookie)
                .json(&match offer_sdp {
                    Some(offer) => {
                        serde_json::json!({"attachmentId": Uuid::now_v7(), "offerSdp": offer})
                    }
                    None => serde_json::json!({"attachmentId": Uuid::now_v7()}),
                })
                .send()
        };

        let route = tokio::spawn(negotiate(None));
        let DaemonServerMessage::EnsureStoredTerminal {
            request_id,
            recovery_cwd,
            ..
        } = next_request(&mut owning).await
        else {
            panic!("ensure expected");
        };
        assert_eq!(recovery_cwd.unwrap().as_str(), recovery);
        let foreign_ready = DaemonMessage::TerminalReady {
            request_id,
            pane_id: pane,
            generation_id: Uuid::now_v7(),
        };
        send(&mut foreign, &foreign_ready).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let failed = DaemonMessage::TerminalError {
            request_id: Some(request_id),
            pane_id: pane,
            code: stoa_protocol::TerminalControlError::PtySpawnFailed,
            detail: None,
        };
        send(&mut owning, &failed).await;
        assert_eq!(
            route.await.unwrap().unwrap().status(),
            reqwest::StatusCode::CONFLICT
        );

        sqlx::query("UPDATE panes SET sealed_recovery_cwd = NULL WHERE id = ?")
            .bind(pane.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            negotiate(Some("stoa-canary-sdp")).await.unwrap().status(),
            reqwest::StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
