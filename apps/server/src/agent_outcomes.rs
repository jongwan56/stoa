//! The user's own mark on an Agent Pane's finished turn: done with it, or still to do. the Host's
//! attention says only whether the user saw it.
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use stoa_domain::PaneId;
use stoa_protocol::{
    AgentOutcomeHandle, AgentOutcomeRead, AgentPaneNotificationsUpdate, AgentPaneStatus,
};

use crate::{
    AppState,
    auth::require_origin,
    error::{AppError, AppResult},
    panes::PaneLocation,
};

/// `POST /api/panes/{id}/agent-outcome`
pub async fn handle(
    State(state): State<AppState>,
    Path(pane_id): Path<PaneId>,
    headers: HeaderMap,
    Json(request): Json<AgentOutcomeHandle>,
) -> AppResult<Json<AgentPaneStatus>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    access.require_pane(&state.pool, pane_id).await?;
    let mut status = state
        .hub
        .handle_agent_outcome(
            pane_id,
            &request.completion_key,
            request.handled,
            Some(access.device.bundle_id),
        )
        .await?
        .ok_or_else(|| AppError::Conflict(stoa_text::text!("server.agents.completionNotShown")))?;
    crate::visibility::View::new(&state.pool, &access.scope, access.device.bundle_id)
        .personalize(std::slice::from_mut(&mut status))
        .await?;
    Ok(Json(status))
}

/// `POST /api/panes/{id}/agent-outcome/read`
pub async fn set_read(
    State(state): State<AppState>,
    Path(pane_id): Path<PaneId>,
    headers: HeaderMap,
    Json(request): Json<AgentOutcomeRead>,
) -> AppResult<Json<AgentPaneStatus>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    access.require_pane(&state.pool, pane_id).await?;
    let mut status = state
        .hub
        .set_agent_outcome_read(
            pane_id,
            &request.completion_key,
            request.read,
            access.device.bundle_id,
        )
        .await?
        .ok_or_else(|| AppError::Conflict(stoa_text::text!("server.agents.completionNotShown")))?;
    crate::visibility::View::new(&state.pool, &access.scope, access.device.bundle_id)
        .personalize(std::slice::from_mut(&mut status))
        .await?;
    Ok(Json(status))
}

/// Records only the notifications this person could have seen in the displayed Pane.
pub async fn read(
    State(state): State<AppState>,
    Path(pane): Path<PaneId>,
    headers: HeaderMap,
    Json(through): Json<i64>,
) -> AppResult<axum::http::StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    access.require_pane(&state.pool, pane).await?;
    let mut conn = state.pool.acquire().await?;
    let changed =
        crate::notification_ledger::acknowledge(&mut conn, pane, access.device.bundle_id, through)
            .await?;
    drop(conn);
    if changed {
        state.hub.receipts_changed(pane).await?;
    }
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `POST /api/panes/{id}/notifications`
pub async fn notifications(
    State(state): State<AppState>,
    Path(pane_id): Path<PaneId>,
    headers: HeaderMap,
    Json(request): Json<AgentPaneNotificationsUpdate>,
) -> AppResult<Json<AgentPaneStatus>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    access.require_pane(&state.pool, pane_id).await?;
    let pane = PaneLocation::load(&state.pool, pane_id).await?;
    if !matches!(
        pane.structure()?,
        stoa_protocol::PaneStructure::RootAgent { .. }
    ) {
        return Err(AppError::invalid(stoa_text::text!(
            "server.agents.notificationsAgentOnly"
        )));
    }
    let mut status = state
        .hub
        .set_pane_notifications(pane_id, request.notifications)
        .await?
        .ok_or(AppError::NotFound)?;
    crate::visibility::View::new(&state.pool, &access.scope, access.device.bundle_id)
        .personalize(std::slice::from_mut(&mut status))
        .await?;
    Ok(Json(status))
}
