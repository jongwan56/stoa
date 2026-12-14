//! Explicit device approval is required to replace a Host identity and delete its Server state.
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use sqlx::SqliteConnection;
use stoa_domain::DaemonId;
use stoa_protocol::{
    DaemonServerMessage, KeyResetRequest, KeyResetState, KeyResetView, ServerMessage,
};
use uuid::Uuid;

use crate::{
    AppState,
    access::{DeviceKind, require_access},
    auth::{authenticate_daemon, require_origin},
    error::{AppError, AppResult},
};

pub(crate) async fn expire(connection: &mut SqliteConnection) -> AppResult<Vec<String>> {
    Ok(sqlx::query_scalar(
        "UPDATE daemon_key_resets SET state = 'expired'
         WHERE state = 'pending' AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         RETURNING daemon_id",
    )
    .fetch_all(connection)
    .await?)
}

fn notify_expired(state: &AppState, hosts: Vec<String>) -> AppResult<()> {
    for host in hosts {
        state.hub.host_keys_changed(
            host.parse()
                .map_err(|_| AppError::internal("invalid reset Host ID"))?,
        );
    }
    Ok(())
}

fn schedule_expiration(state: AppState, reset_id: String, delay_seconds: u64) {
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(delay_seconds + 1)).await;
        let expired: Result<Option<String>, _> = sqlx::query_scalar(
            "UPDATE daemon_key_resets SET state = 'expired'
             WHERE id = ? AND state = 'pending' AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             RETURNING daemon_id",
        ).bind(reset_id).fetch_optional(&state.pool).await;
        match expired {
            Ok(host) => {
                if let Err(error) = notify_expired(&state, host.into_iter().collect()) {
                    tracing::warn!(%error, "Could not deliver Host key reset expiration");
                }
            }
            Err(error) => tracing::warn!(%error, "Could not expire Host key reset"),
        }
    });
}

pub(crate) fn restore_expiration_timers(state: AppState) {
    tokio::spawn(async move {
        let pending: Result<Vec<(String, i64)>, _> = sqlx::query_as(
            "SELECT id, MAX(0, unixepoch(expires_at) - unixepoch()) FROM daemon_key_resets
             WHERE state = 'pending'",
        )
        .fetch_all(&state.pool)
        .await;
        match pending {
            Ok(rows) => {
                for (id, seconds) in rows {
                    schedule_expiration(state.clone(), id, seconds as u64);
                }
            }
            Err(error) => tracing::warn!(%error, "Could not restore Host key reset expirations"),
        }
    });
}

async fn info(
    connection: &mut SqliteConnection,
    daemon: &str,
    reset_id: Uuid,
) -> AppResult<KeyResetView> {
    let (status, next_generation, workspace_count, closed_item_count): (String, u32, u32, u32) =
        sqlx::query_as(
            "SELECT r.state, r.next_generation,
                    (SELECT COUNT(*) FROM workspaces WHERE daemon_id = ?1),
                    (SELECT COUNT(*) FROM closed_items WHERE daemon_id = ?1)
             FROM daemon_key_resets r WHERE r.daemon_id = ?1 AND r.id = ?2",
        )
        .bind(daemon)
        .bind(reset_id.to_string())
        .fetch_optional(connection)
        .await?
        .ok_or(AppError::NotFound)?;
    let state = match status.as_str() {
        "pending" => KeyResetState::Pending,
        "denied" => KeyResetState::Denied,
        "expired" => KeyResetState::Expired,
        "superseded" => KeyResetState::Superseded,
        "completed" => KeyResetState::Completed,
        _ => return Err(AppError::internal("invalid reset state")),
    };
    Ok(KeyResetView {
        reset_id,
        state,
        workspace_count,
        closed_item_count,
        next_generation,
    })
}

pub async fn start(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<KeyResetRequest>,
) -> AppResult<Json<KeyResetView>> {
    authenticate_daemon(&state, daemon, &headers).await?;
    crate::host_keys::validate_public_key(&request.identity_key)?;
    let host = daemon.to_string();
    let (key_change, mut tx) = state.hub.key_delivery.begin(&state.pool).await?;
    let expired = expire(&mut tx).await?;
    let existing: Option<(String, String)> =
        sqlx::query_as("SELECT daemon_id, identity_key FROM daemon_key_resets WHERE id = ?")
            .bind(request.reset_id.to_string())
            .fetch_optional(&mut *tx)
            .await?;
    let fresh = existing.is_none();
    if let Some((owner, identity)) = existing {
        if owner != host || identity != request.identity_key {
            return Err(AppError::Conflict(
                "Key reset intent has a different payload".into(),
            ));
        }
    } else {
        sqlx::query("UPDATE daemon_key_resets SET state = 'superseded' WHERE daemon_id = ? AND state = 'pending'")
            .bind(&host).execute(&mut *tx).await?;
        sqlx::query(
            "INSERT INTO daemon_key_resets (id, daemon_id, identity_key, state, expires_at)
             VALUES (?, ?, ?, 'pending', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 minutes'))",
        )
        .bind(request.reset_id.to_string())
        .bind(&host)
        .bind(&request.identity_key)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("UPDATE daemons SET key_reset_requested_at = NULL WHERE id = ?")
        .bind(&host)
        .execute(&mut *tx)
        .await?;
    let response = info(&mut tx, &host, request.reset_id).await?;
    key_change.commit(&state.hub, tx, &[daemon], None).await?;
    notify_expired(&state, expired)?;
    if fresh {
        schedule_expiration(state.clone(), request.reset_id.to_string(), 10 * 60);
        crate::host_membership::changed(&state, [daemon]).await;
    }
    Ok(Json(response))
}

pub async fn daemon_status(
    State(state): State<AppState>,
    Path((daemon, reset_id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
) -> AppResult<Json<KeyResetView>> {
    authenticate_daemon(&state, daemon, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let expired = expire(&mut tx).await?;
    let data = info(&mut tx, &daemon.to_string(), reset_id).await?;
    tx.commit().await?;
    notify_expired(&state, expired)?;
    Ok(Json(data))
}

pub async fn view(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Json<Option<KeyResetView>>> {
    let session = require_access(&state, &headers).await?;
    session.require_daemon(daemon)?;
    if session.device.kind != DeviceKind::Device {
        return Ok(Json(None));
    }
    let host = daemon.to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let expired = expire(&mut tx).await?;
    let pending: Option<String> = sqlx::query_scalar(
        "SELECT id FROM daemon_key_resets WHERE daemon_id = ? AND state = 'pending'",
    )
    .bind(&host)
    .fetch_optional(&mut *tx)
    .await?;
    let response = if let Some(pending) = pending {
        let pending =
            Uuid::parse_str(&pending).map_err(|_| AppError::internal("invalid reset ID"))?;
        Some(info(&mut tx, &host, pending).await?)
    } else {
        None
    };
    tx.commit().await?;
    notify_expired(&state, expired)?;
    Ok(Json(response))
}

pub async fn request(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let session = crate::access::require_device(&state, &headers).await?;
    session.require_daemon(daemon)?;
    if session.device.kind != DeviceKind::Device || !state.hub.daemon_keys_missing(daemon).await {
        return Err(AppError::Forbidden);
    }
    let result = sqlx::query(
        "UPDATE daemons SET key_reset_requested_at = unixepoch()
         WHERE id = ? AND EXISTS (SELECT 1 FROM access_devices d JOIN access_grants g ON g.bundle_id = d.bundle_id
                                  WHERE g.daemon_id = daemons.id AND d.id = ? AND d.kind = 'device')",
    ).bind(daemon.to_string()).bind(session.device.id.to_string()).execute(&state.pool).await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    state
        .hub
        .send_daemon_control(daemon, DaemonServerMessage::StartKeyReset)
        .await;
    Ok(StatusCode::ACCEPTED)
}

pub(crate) async fn pending_controls(
    pool: &sqlx::SqlitePool,
    host: DaemonId,
) -> AppResult<Vec<DaemonServerMessage>> {
    let (requested, completed): (bool, Option<String>) = sqlx::query_as(
        "SELECT COALESCE(key_reset_requested_at > unixepoch() - 600, false),
                (SELECT r.id FROM daemon_key_resets r
                 WHERE r.daemon_id = d.id AND r.state = 'completed'
                   AND NOT EXISTS (SELECT 1 FROM host_key_generations g WHERE g.daemon_id = d.id AND g.state = 'active')
                 ORDER BY r.completed_at DESC LIMIT 1)
         FROM daemons d WHERE d.id = ?",
    ).bind(host.to_string()).fetch_one(pool).await?;
    let mut controls = Vec::new();
    if requested {
        controls.push(DaemonServerMessage::StartKeyReset);
    }
    if let Some(reset_id) = completed {
        controls.push(DaemonServerMessage::KeyResetCompleted {
            reset_id: Uuid::parse_str(&reset_id)
                .map_err(|_| AppError::internal("invalid reset ID"))?,
        });
    }
    Ok(controls)
}

pub async fn approve(
    State(state): State<AppState>,
    Path(reset_id): Path<Uuid>,
    headers: HeaderMap,
) -> AppResult<Json<KeyResetView>> {
    decide(state, headers, reset_id, true).await
}

pub async fn deny(
    State(state): State<AppState>,
    Path(reset_id): Path<Uuid>,
    headers: HeaderMap,
) -> AppResult<Json<KeyResetView>> {
    decide(state, headers, reset_id, false).await
}

async fn decide(
    state: AppState,
    headers: HeaderMap,
    reset_id: Uuid,
    approve: bool,
) -> AppResult<Json<KeyResetView>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let session = crate::access::require_device(&state, &headers).await?;
    if session.device.kind != DeviceKind::Device {
        return Err(AppError::Forbidden);
    }
    let (key_change, mut tx) = state.hub.key_delivery.begin(&state.pool).await?;
    let expired = expire(&mut tx).await?;
    let (host, identity): (String, String) = sqlx::query_as(
        "SELECT r.daemon_id, r.identity_key FROM daemon_key_resets r
         JOIN access_grants g ON g.daemon_id = r.daemon_id
         JOIN access_devices d ON d.bundle_id = g.bundle_id
         WHERE r.id = ? AND d.id = ? AND d.kind = 'device'",
    )
    .bind(reset_id.to_string())
    .bind(session.device.id.to_string())
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(AppError::NotFound)?;
    let daemon = DaemonId::from_uuid(
        Uuid::parse_str(&host).map_err(|_| AppError::internal("invalid Host ID"))?,
    );
    let current = info(&mut tx, &host, reset_id).await?;
    if current.state == KeyResetState::Completed && approve
        || current.state == KeyResetState::Denied && !approve
    {
        return Ok(Json(current));
    }
    if current.state != KeyResetState::Pending {
        tx.commit().await?;
        notify_expired(&state, expired)?;
        return Err(AppError::Conflict(stoa_text::text!(
            "server.keyReset.finished"
        )));
    }
    if approve {
        let floor: u32 = sqlx::query_scalar(
            "SELECT MAX(d.key_generation_floor, COALESCE((SELECT MAX(generation) FROM host_key_generations WHERE daemon_id = d.id), 0))
             FROM daemons d WHERE d.id = ?",
        ).bind(&host).fetch_one(&mut *tx).await?;
        let next = floor
            .checked_add(1)
            .ok_or_else(|| AppError::invalid("Host key generation exhausted"))?;
        crate::sealed_sites::reset_values(&mut tx, &host).await?;
        for sql in [
            "DELETE FROM workspaces WHERE daemon_id = ?",
            "DELETE FROM host_key_generations WHERE daemon_id = ?",
            "DELETE FROM pane_tag_aliases WHERE daemon_id = ?",
            "DELETE FROM host_removals WHERE daemon_id = ?",
            "DELETE FROM pending_pairings WHERE daemon_id = ?",
            "DELETE FROM access_invites WHERE daemon_id = ?",
            "DELETE FROM access_invite_ring_hosts WHERE daemon_id = ?",
            "DELETE FROM access_redemption_hosts WHERE daemon_id = ?",
            "DELETE FROM host_registration_intents WHERE daemon_id = ?",
        ] {
            sqlx::query(sql).bind(&host).execute(&mut *tx).await?;
        }
        // An old in-flight bootstrap must not tie the first post-reset snapshot.
        sqlx::query("UPDATE sqlite_sequence SET seq = seq + 1 WHERE name = 'change_log'")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO sqlite_sequence(name, seq) SELECT 'change_log', 1
                     WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name = 'change_log')",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE daemons SET identity_key = ?, key_generation_floor = ?, rotation_pending = 0 WHERE id = ?",
        ).bind(identity).bind(floor).bind(&host).execute(&mut *tx).await?;
        sqlx::query(
            "UPDATE daemon_key_resets SET state = 'completed', next_generation = ?, approved_by = ?,
               completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
        ).bind(next).bind(session.device.id.to_string()).bind(reset_id.to_string())
            .execute(&mut *tx).await?;
    } else {
        sqlx::query("UPDATE daemon_key_resets SET state = 'denied' WHERE id = ?")
            .bind(reset_id.to_string())
            .execute(&mut *tx)
            .await?;
    }
    let result = info(&mut tx, &host, reset_id).await?;
    key_change
        .commit(&state.hub, tx, &[daemon], approve.then_some(daemon))
        .await?;
    notify_expired(&state, expired)?;
    if approve {
        state
            .hub
            .send_daemon_control(daemon, DaemonServerMessage::KeyResetCompleted { reset_id })
            .await;
        if state.hub.daemon_connected(daemon).await {
            let inventory = crate::state::stored_layout::inventory(&state.pool, daemon).await?;
            state.hub.send_daemon_control(daemon, inventory).await;
        }
        let sequence = crate::state::latest_sequence(&state.pool).await?;
        state.hub.send(ServerMessage::SnapshotRequired { sequence });
    }
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, header};
    use tower::ServiceExt;

    use super::*;
    use crate::tests::harness;

    #[tokio::test]
    async fn reset_expiry_approval_and_replay_are_scoped_to_the_host_and_remembered_device() {
        let pool = harness::database().await;
        let daemon = harness::add_host_with_credential(&pool, "reset-fixture").await;
        let other = harness::add_host(&pool).await;
        harness::add_workspace(&pool, daemon, "Reset workspace").await;
        harness::add_workspace(&pool, other, "Other workspace").await;
        let owner = harness::add_device(&pool, "reset-owner", &[daemon]).await;
        let temporary = harness::add_device(&pool, "reset-temp", &[daemon]).await;
        sqlx::query("UPDATE access_devices SET kind = 'temporary' WHERE token_hash = ?")
            .bind(crate::crypto::token_hash("reset-temp"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO host_key_generations
            (daemon_id, generation, removal_revision, previous_active, commitment, signature, state)
            VALUES (?, 4, 0, 0, 'commitment', 'signature', 'active')",
        )
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
        let state = AppState::new(pool.clone(), harness::config());
        let (registration, mut control, _) = state
            .hub
            .register_daemon_control_with(
                daemon,
                Uuid::now_v7(),
                stoa_protocol::DaemonConnectionStatus::Online,
                crate::hub::DaemonCapabilities::default(),
            )
            .await;
        state
            .hub
            .mark_daemon_keys_missing(daemon, registration)
            .await;
        assert!(state.hub.daemon_keys_missing(daemon).await);
        let snapshot_before_reset = crate::state::latest_sequence(&pool).await.unwrap();
        let app = crate::tests::harness::router(state.clone());
        let host_path = format!("/api/daemons/{daemon}/key-resets");
        let start = |reset_id| {
            let mut req = harness::post_json(
                &host_path,
                &KeyResetRequest {
                    reset_id,
                    identity_key: harness::DEVICE_KEY.to_owned(),
                },
                None,
                None,
            );
            req.headers_mut().insert(
                header::AUTHORIZATION,
                "Bearer reset-fixture".parse().unwrap(),
            );
            app.clone().oneshot(req)
        };
        let first = Uuid::now_v7();
        let pending: KeyResetView = harness::response_json(start(first).await.unwrap()).await;
        assert_eq!(pending.state, KeyResetState::Pending);
        assert_eq!(pending.workspace_count, 1);
        let second = Uuid::now_v7();
        let pending: KeyResetView = harness::response_json(start(second).await.unwrap()).await;
        assert_eq!(pending.state, KeyResetState::Pending);
        let first_again: KeyResetView = harness::response_json(start(first).await.unwrap()).await;
        assert_eq!(first_again.state, KeyResetState::Superseded);
        sqlx::query(
            "UPDATE daemon_key_resets SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
        )
        .bind(second.to_string())
        .execute(&pool)
        .await
        .unwrap();
        let expired: KeyResetView = harness::response_json(start(second).await.unwrap()).await;
        assert_eq!(expired.state, KeyResetState::Expired);

        let third = Uuid::now_v7();
        assert_eq!(start(third).await.unwrap().status(), StatusCode::OK);
        let approve = |cookie: &str| {
            app.clone().oneshot(harness::post_json(
                &format!("/api/key-resets/{third}/approve"),
                &serde_json::json!({}),
                Some(harness::ORIGIN),
                Some(cookie),
            ))
        };
        assert_eq!(
            approve(&temporary).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        let completed: KeyResetView = harness::response_json(approve(&owner).await.unwrap()).await;
        assert_eq!(completed.state, KeyResetState::Completed);
        assert_eq!(completed.workspace_count, 0);
        assert_eq!(completed.next_generation, 5);
        assert!(!state.hub.daemon_keys_missing(daemon).await);
        assert_eq!(
            pending_controls(&pool, daemon).await.unwrap(),
            [DaemonServerMessage::KeyResetCompleted { reset_id: third }]
        );
        let hello = DaemonServerMessage::PairHello(stoa_protocol::PendingPairHello {
            hello: stoa_protocol::PairHello {
                invite_id: Uuid::now_v7(),
                device_id: Uuid::now_v7(),
                encryption_key: harness::DEVICE_KEY.into(),
                nonce_d: String::new(),
                mac_d: String::new(),
            },
            removal_revision: 0,
            expires_at: crate::hub::unix_time() + 600,
        });
        assert!(state.hub.send_daemon_control(daemon, hello.clone()).await);
        assert_eq!(
            control.recv().await,
            Some(DaemonServerMessage::KeyResetCompleted { reset_id: third })
        );
        // The approved reset sends the stored layout again, sealed with the new key.
        assert!(matches!(
            control.recv().await,
            Some(DaemonServerMessage::ReconcileStoredState { .. })
        ));
        assert_eq!(control.recv().await, Some(hello));
        assert!(
            crate::state::latest_sequence(&pool).await.unwrap().get() > snapshot_before_reset.get()
        );
        assert_eq!(
            harness::response_json::<KeyResetView>(approve(&owner).await.unwrap()).await,
            completed
        );
        let recovered = app
            .clone()
            .oneshot(
                Request::get(format!("{host_path}/{third}"))
                    .header(header::AUTHORIZATION, "Bearer reset-fixture")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            harness::response_json::<KeyResetView>(recovered).await,
            completed
        );
        let identity: String = sqlx::query_scalar("SELECT identity_key FROM daemons WHERE id = ?")
            .bind(daemon.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(identity, harness::DEVICE_KEY);
        let owners: Vec<String> = sqlx::query_scalar("SELECT daemon_id FROM workspaces")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(owners, vec![other.to_string()]);
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM host_key_generations")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }
}
