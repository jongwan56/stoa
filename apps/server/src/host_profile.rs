use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use stoa_domain::DaemonId;
use stoa_protocol::{HostProfileUpdate, Sealed, ServerMessage};

use crate::{AppError, AppResult, AppState};

async fn write(
    state: &AppState,
    host: DaemonId,
    profile: &Sealed,
    expected_revision: Option<u64>,
) -> AppResult<StatusCode> {
    let (generation, purpose, _) = profile.parts();
    if purpose != "host.profile" || profile.as_str().len() > 4096 {
        return Err(AppError::invalid("invalid sealed Host profile"));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::host_keys::require_active_generation(&mut tx, host, generation).await?;
    let revision = expected_revision
        .map(i64::try_from)
        .transpose()
        .map_err(|_| AppError::invalid("invalid Host revision"))?;
    let changed = sqlx::query(
        "UPDATE daemons SET sealed_profile = ?1, revision = revision + 1
         WHERE id = ?2
           AND ((?3 IS NULL AND sealed_profile IS NULL) OR revision = ?3)",
    )
    .bind(profile.as_str())
    .bind(host.to_string())
    .bind(revision)
    .execute(&mut *tx)
    .await?;
    let applied = changed.rows_affected() != 0;
    if !applied && revision.is_some() {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.hosts.profileChanged"
        )));
    }
    let sequence = if applied {
        Some(crate::state::stored_names::snapshot_boundary(&mut tx).await?)
    } else {
        None
    };
    tx.commit().await?;
    if let Some(sequence) = sequence {
        state.hub.send(ServerMessage::SnapshotRequired { sequence });
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn update(
    State(state): State<AppState>,
    Path(host): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<HostProfileUpdate>,
) -> AppResult<StatusCode> {
    crate::auth::require_origin(&headers, &state.config.allowed_origin)?;
    let _permit = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    access.require_daemon(host)?;
    write(
        &state,
        host,
        &request.profile,
        Some(request.expected_revision.get()),
    )
    .await
}

pub(crate) async fn initialize(
    State(state): State<AppState>,
    Path(host): Path<DaemonId>,
    headers: HeaderMap,
    Json(profile): Json<Sealed>,
) -> AppResult<StatusCode> {
    crate::auth::authenticate_daemon(&state, host, &headers).await?;
    write(&state, host, &profile, None).await
}
