use crate::{AppState, auth::require_origin, crypto::random_token, error::AppResult};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use stoa_domain::DaemonId;
use stoa_protocol::{AGENT_DIRECT_LEASE_SECONDS, AgentDirectRoute};

pub async fn negotiate(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    crate::access::require_access(&state, &headers)
        .await?
        .require_daemon(daemon_id)?;
    let ticket = random_token(32);
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
        + AGENT_DIRECT_LEASE_SECONDS;
    let route = state
        .hub
        .authorize_agent_route(
            daemon_id,
            stoa_protocol::route_ticket_hash(&ticket),
            expires_at,
            state.config.allowed_origin.clone(),
        )
        .await
        .map(|port| AgentDirectRoute {
            daemon_id,
            port,
            ticket,
            expires_at,
        });
    let mut response = Json(route).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hub::DaemonCapabilities;
    use crate::tests::harness;
    use axum::body::to_bytes;
    use stoa_protocol::{DaemonConnectionStatus, DaemonServerMessage};
    use uuid::Uuid;
    #[tokio::test]
    async fn device_origin_capability_and_target_daemon_ack_are_required() {
        let pool = harness::database().await;
        let daemon = harness::add_host(&pool).await;
        let cookie = harness::add_session(&pool, "route-device").await;
        let state = AppState::new(pool, harness::config_at(harness::ORIGIN));
        let (_, mut control, _) = state
            .hub
            .register_daemon_control(daemon, Uuid::now_v7(), None, DaemonConnectionStatus::Online)
            .await;
        let mut headers = HeaderMap::new();
        headers.insert("origin", "https://stoa.example.com".parse().unwrap());
        assert!(
            negotiate(State(state.clone()), Path(daemon), headers.clone())
                .await
                .is_err()
        );
        headers.insert("cookie", cookie.parse().unwrap());
        let no_capability = negotiate(State(state.clone()), Path(daemon), headers.clone())
            .await
            .unwrap();
        assert_eq!(
            to_bytes(no_capability.into_body(), 4096).await.unwrap(),
            "null"
        );
        assert!(control.try_recv().is_err());
        let (_, mut control, _) = state
            .hub
            .register_daemon_control_with(
                daemon,
                Uuid::now_v7(),
                DaemonConnectionStatus::Online,
                DaemonCapabilities {
                    agent_direct: Some(57325),
                    ..DaemonCapabilities::default()
                },
            )
            .await;
        let mut wrong = headers.clone();
        wrong.insert("origin", "https://foreign.example".parse().unwrap());
        assert!(
            negotiate(State(state.clone()), Path(daemon), wrong)
                .await
                .is_err()
        );
        let request_state = state.clone();
        let request_headers = headers.clone();
        let request = tokio::spawn(async move {
            negotiate(State(request_state), Path(daemon), request_headers)
                .await
                .unwrap()
        });
        let DaemonServerMessage::AuthorizeAgentRoute {
            request_id,
            ticket_hash,
            expires_at,
            origin,
        } = control.recv().await.unwrap()
        else {
            panic!("expected authorization");
        };
        assert_eq!(origin, "https://stoa.example.com");
        state
            .hub
            .complete_agent_route(DaemonId::new(), request_id, true)
            .await;
        tokio::task::yield_now().await;
        assert!(!request.is_finished());
        state
            .hub
            .complete_agent_route(daemon, request_id, true)
            .await;
        let response = request.await.unwrap();
        assert_eq!(response.headers()["cache-control"], "no-store");
        let route: AgentDirectRoute =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(route.daemon_id, daemon);
        assert_eq!(route.port, 57325);
        assert_eq!(route.expires_at, expires_at);
        assert_eq!(stoa_protocol::route_ticket_hash(&route.ticket), ticket_hash);
        sqlx::query("DELETE FROM access_devices")
            .execute(&state.pool)
            .await
            .unwrap();
        assert!(
            negotiate(State(state), Path(daemon), headers)
                .await
                .is_err()
        );
    }
}
