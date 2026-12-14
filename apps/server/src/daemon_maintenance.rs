use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use std::collections::HashMap;
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{
    DaemonConnectionStatus, DaemonMaintenance, DaemonMaintenanceAction, DaemonMaintenanceRequest,
    DaemonMaintenanceState, DaemonUpdateState,
};
use uuid::Uuid;

use crate::{
    AppError, AppResult, AppState,
    auth::require_origin,
    hub::{
        DaemonMaintenanceRecord, DaemonRuntimeInfo, ForceMoveAgentPaneError, Hub,
        StartDaemonMaintenanceError,
    },
    panes::PaneLocation,
    versions::{latest_daemon_release, update_status},
};

/// A failed upgrade to the same release is retried after this long.
const FAILED_RETRY_SECONDS: u64 = 60 * 60;

pub async fn upgrade_outdated(hub: &Hub, latest: Option<&str>, now: u64) -> Vec<DaemonId> {
    let Some(latest) = latest else {
        return Vec::new();
    };
    let due = due_for_upgrade(
        &hub.daemon_runtime_info().await,
        &hub.daemon_maintenance().await,
        latest,
        now,
    );
    let mut started = Vec::new();
    for daemon_id in due {
        match hub
            .start_daemon_maintenance(
                daemon_id,
                Uuid::now_v7(),
                DaemonMaintenanceAction::Upgrade,
                Some(latest.to_owned()),
            )
            .await
        {
            Ok(_) => {
                tracing::info!(%daemon_id, version = latest, "Automatic Daemon upgrade started");
                started.push(daemon_id);
            }
            Err(error) => {
                tracing::debug!(%daemon_id, ?error, "Automatic Daemon upgrade not started")
            }
        }
    }
    started
}

/// When a Host whose upgrade to `latest` failed may try it again.
pub(crate) fn next_retry(
    maintenance: &HashMap<DaemonId, DaemonMaintenanceRecord>,
    latest: &str,
    now: u64,
) -> Option<u64> {
    maintenance
        .values()
        .filter(|record| {
            record.state == DaemonMaintenanceState::Failed
                && record.target_version.as_deref() == Some(latest)
        })
        .filter_map(|record| record.updated_at.checked_add(FAILED_RETRY_SECONDS))
        .filter(|at| *at > now)
        .min()
}

fn due_for_upgrade(
    runtime: &HashMap<DaemonId, DaemonRuntimeInfo>,
    maintenance: &HashMap<DaemonId, DaemonMaintenanceRecord>,
    latest: &str,
    now: u64,
) -> Vec<DaemonId> {
    let mut due = runtime
        .iter()
        .filter(|(_, info)| {
            info.status == DaemonConnectionStatus::Online
                && update_status(info.version.as_deref(), Some(latest))
                    == DaemonUpdateState::Available
        })
        .filter(|(id, _)| {
            maintenance.get(id).is_none_or(|record| {
                record.state != DaemonMaintenanceState::Running
                    && !(record.state == DaemonMaintenanceState::Failed
                        && record.target_version.as_deref() == Some(latest)
                        && now.saturating_sub(record.updated_at) < FAILED_RETRY_SECONDS)
            })
        })
        .map(|(id, _)| *id)
        .collect::<Vec<_>>();
    due.sort_by_key(ToString::to_string);
    due
}

pub async fn start(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<DaemonMaintenanceRequest>,
) -> AppResult<(
    StatusCode,
    Json<DaemonMaintenance<crate::key_delivery::CheckedActiveSealed>>,
)> {
    require_origin(&headers, &state.config.allowed_origin)?;
    crate::access::require_access(&state, &headers)
        .await?
        .require_daemon(daemon_id)?;
    let target_version = if request.action == DaemonMaintenanceAction::Upgrade {
        latest_daemon_release(&state)
            .await
            .and_then(|release| release.version)
            .ok_or_else(|| AppError::Conflict(stoa_text::text!("server.maintenance.noUpdate")))?
            .into()
    } else {
        None
    };
    // The request can be canceled once the operation is stored; it must still reach the Daemon
    // and be announced.
    let hub = state.hub.clone();
    let action = request.action;
    let record = tokio::spawn(async move {
        hub.start_daemon_maintenance(daemon_id, Uuid::now_v7(), action, target_version)
            .await
    })
    .await
    .map_err(|_| AppError::internal("starting Daemon maintenance stopped"))?
    .map_err(|error| match error {
        StartDaemonMaintenanceError::Offline => {
            AppError::Conflict(stoa_text::text!("server.maintenance.hostOffline"))
        }
        StartDaemonMaintenanceError::Busy => {
            AppError::Conflict(stoa_text::text!("server.maintenance.busy"))
        }
        StartDaemonMaintenanceError::Persistence(message) => {
            AppError::internal(format!("Daemon maintenance persistence: {message}"))
        }
    })?;
    Ok((
        StatusCode::ACCEPTED,
        Json(record.view(None::<crate::key_delivery::CheckedActiveSealed>)),
    ))
}

pub async fn move_agent_pane(
    State(state): State<AppState>,
    Path((daemon_id, pane_id)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    crate::access::require_access(&state, &headers)
        .await?
        .require_daemon(daemon_id)?;
    let pane = PaneLocation::load(&state.pool, pane_id).await?;
    if pane.daemon_id()? != daemon_id {
        return Err(AppError::Forbidden);
    }
    if !matches!(
        pane.structure()?,
        stoa_protocol::PaneStructure::RootAgent { .. }
    ) {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.maintenance.rootAgentOnly"
        )));
    }
    let result = state.hub.force_move_agent_pane(daemon_id, pane_id).await;
    if let Err(error) = result {
        return Err(match error {
            ForceMoveAgentPaneError::Offline => {
                AppError::Conflict(stoa_text::text!("server.maintenance.hostOffline"))
            }
            ForceMoveAgentPaneError::Busy => {
                AppError::Conflict(stoa_text::text!("server.maintenance.moveBusy"))
            }
            ForceMoveAgentPaneError::TimedOut => {
                AppError::Conflict(stoa_text::text!("server.maintenance.moveTimedOut"))
            }
            ForceMoveAgentPaneError::Failed(request_id, failure) => {
                crate::key_delivery::host_failure(
                    &state.hub,
                    &state.pool,
                    daemon_id,
                    request_id,
                    failure,
                )
                .await
            }
        });
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_protocol::DaemonServerMessage;

    fn info(version: &str, status: DaemonConnectionStatus) -> DaemonRuntimeInfo {
        DaemonRuntimeInfo {
            version: Some(version.into()),
            hosts: Vec::new(),
            status,
        }
    }

    fn record(
        state: DaemonMaintenanceState,
        target: &str,
        updated_at: u64,
    ) -> DaemonMaintenanceRecord {
        DaemonMaintenanceRecord {
            operation_id: Uuid::now_v7(),
            action: DaemonMaintenanceAction::Upgrade,
            state,
            phase: "building".into(),
            detail: None,
            error_code: None,
            progress_report_id: None,
            target_version: Some(target.into()),
            started_at: updated_at,
            updated_at,
            started_runtime_id: Uuid::now_v7(),
        }
    }

    #[test]
    fn only_online_outdated_daemons_are_due() {
        let [behind, current, ahead, offline, running, failed, retry] =
            std::array::from_fn(|_| DaemonId::new());
        let runtime = HashMap::from([
            (behind, info("0.2.97", DaemonConnectionStatus::Online)),
            (current, info("0.2.98", DaemonConnectionStatus::Online)),
            (ahead, info("0.3.0", DaemonConnectionStatus::Online)),
            (offline, info("0.2.90", DaemonConnectionStatus::Offline)),
            (running, info("0.2.97", DaemonConnectionStatus::Online)),
            (failed, info("0.2.97", DaemonConnectionStatus::Online)),
            (retry, info("0.2.97", DaemonConnectionStatus::Online)),
        ]);
        let now = 10_000;
        let maintenance = HashMap::from([
            (
                running,
                record(DaemonMaintenanceState::Running, "0.2.98", now),
            ),
            (
                failed,
                record(DaemonMaintenanceState::Failed, "0.2.98", now - 60),
            ),
            (
                retry,
                record(
                    DaemonMaintenanceState::Failed,
                    "0.2.98",
                    now - FAILED_RETRY_SECONDS,
                ),
            ),
        ]);
        let mut expected = vec![behind, retry];
        expected.sort_by_key(ToString::to_string);
        assert_eq!(
            due_for_upgrade(&runtime, &maintenance, "0.2.98", now),
            expected
        );
    }

    #[tokio::test]
    async fn an_outdated_daemon_receives_the_upgrade_once() {
        // The operation is persisted, so its Host must exist.
        let (pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = crate::tests::harness::add_host(&pool).await;
        let (registration, mut commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        hub.set_daemon_version(daemon_id, registration, "0.2.96".into())
            .await;
        assert!(upgrade_outdated(&hub, None, 100).await.is_empty());
        assert_eq!(
            upgrade_outdated(&hub, Some("0.2.98"), 100).await,
            vec![daemon_id]
        );
        assert!(matches!(
            commands.recv().await,
            Some(DaemonServerMessage::StartMaintenance {
                action: DaemonMaintenanceAction::Upgrade,
                target_version: Some(target),
                ..
            }) if target == "0.2.98"
        ));
        // The running upgrade is single-flight; the next tick leaves it alone.
        assert!(upgrade_outdated(&hub, Some("0.2.98"), 130).await.is_empty());
    }
}
