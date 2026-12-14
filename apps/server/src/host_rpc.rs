//! The Server authorizes and routes a Host RPC by its readable envelope. Only the Host
//! and the requesting device have the payload key.
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use stoa_domain::DaemonId;
use stoa_protocol::{HostRpcKind, HostRpcRequest, PreviewAddressPolicy};

use crate::{
    AppState,
    access::require_access,
    auth::require_origin,
    error::{AppError, AppResult},
};

pub async fn call(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<HostRpcRequest>,
) -> AppResult<axum::response::Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = require_access(&state, &headers).await?;
    access.require_daemon(daemon)?;
    let (generation, purpose, _) = request.sealed.parts();
    if purpose != format!("rpc.{}", request.kind.name()) {
        return Err(AppError::invalid(
            "Host RPC purpose does not match its kind",
        ));
    }
    let admitted = state
        .hub
        .key_delivery
        .read(&state.pool)
        .await
        .require(daemon, generation)
        .await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let still_allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM access_grants a
         JOIN access_devices d ON d.bundle_id = a.bundle_id
         WHERE a.daemon_id = ? AND d.id = ? AND d.bundle_id = ?)",
    )
    .bind(daemon.to_string())
    .bind(access.device.id.to_string())
    .bind(access.device.bundle_id.to_string())
    .fetch_one(&mut *tx)
    .await?;
    if !still_allowed {
        return Err(AppError::NotFound);
    }
    crate::host_keys::require_active_generation(&mut tx, daemon, generation).await?;
    let preview = match (request.kind, request.pane_id) {
        (HostRpcKind::PreviewAddress, Some(pane)) => Some(PreviewAddressPolicy {
            files: crate::preview_state::authorize(&mut *tx, daemon, pane).await?,
            gateway_host: state
                .config
                .browser_base
                .as_ref()
                .and_then(url::Url::host_str)
                .map(str::to_owned),
        }),
        (HostRpcKind::PreparePane, Some(pane)) => {
            if !crate::panes::PaneLocation::load(&mut *tx, pane)
                .await?
                .is_on(daemon)
            {
                return Err(AppError::NotFound);
            }
            None
        }
        (HostRpcKind::GitQuery, Some(pane)) => {
            let location = crate::panes::PaneLocation::load(&mut *tx, pane).await?;
            if !location.is_on(daemon) {
                return Err(AppError::NotFound);
            }
            if !matches!(location.structure()?, stoa_protocol::PaneStructure::Git) {
                return Err(AppError::invalid(stoa_text::text!(
                    "server.hosts.notGitPane"
                )));
            }
            None
        }
        (HostRpcKind::OpenTerminalWebRtc, Some(pane)) => {
            if crate::panes::terminal_daemon(&mut *tx, pane).await? != daemon {
                return Err(AppError::NotFound);
            }
            None
        }
        (
            HostRpcKind::PreviewAddress
            | HostRpcKind::OpenTerminalWebRtc
            | HostRpcKind::GitQuery
            | HostRpcKind::PreparePane,
            None,
        )
        | (_, Some(_)) => {
            return Err(AppError::invalid("Host RPC has an invalid Pane scope"));
        }
        (_, None) => None,
    };
    let relay_timeout = std::time::Duration::from_secs(20);
    let timeout = if request.kind == HostRpcKind::GitQuery
        && headers
            .get("X-Stoa-Git-Transfer")
            .is_some_and(|value| value == "1")
    {
        stoa_protocol::GIT_TRANSFER_OPERATION_TIMEOUT + relay_timeout
    } else if request.kind == HostRpcKind::HostAgents
        && headers
            .get("X-Stoa-Cli-Update")
            .is_some_and(|value| value == "1")
    {
        std::time::Duration::from_secs(300) + relay_timeout
    } else {
        relay_timeout
    };
    let id = request.request_id;
    let result_purpose = format!("rpc.{}.result", request.kind.name());
    let unavailable = || AppError::Conflict(stoa_text::text!("server.hosts.noResponse"));
    let pending = state
        .hub
        .enqueue_sealed_rpc(
            daemon,
            request,
            &access.device,
            timeout,
            preview,
            stoa_text::current(),
        )
        .await
        .ok_or_else(unavailable)?;
    tx.commit().await?;
    let result = pending.await.ok().flatten().ok_or_else(unavailable)?;
    if result.request_id != id || result.sealed.parts().1 != result_purpose {
        return Err(AppError::invalid("invalid sealed Host reply"));
    }
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let sealed = delivery
        .check(daemon, result.sealed, Some(admitted))
        .await?;
    crate::key_delivery::response(
        stoa_protocol::HostRpcResult {
            request_id: id,
            sealed,
        },
        delivery,
    )
}
