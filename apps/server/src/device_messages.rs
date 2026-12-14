//! Messages between two remembered devices of the same person: sibling confirmations and a
//! sibling's delivery of a Host (`docs/architecture/e2e.md#verified-siblings`). The Server only
//! routes them; it can neither read a delivery nor forge either kind.

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use sqlx::Row;
use stoa_domain::DaemonId;
use stoa_protocol::{DeviceMessage, DeviceMessageKind, DeviceMessageList, DeviceMessageRequest};
use uuid::Uuid;

use crate::{
    AppState,
    access::{Access, DeviceKind},
    auth::require_origin,
    error::{AppError, AppResult},
};

/// A confirmation or a one-Host ring is far below this.
const MAX_BODY: usize = 64 * 1024;

fn require_remembered(access: &Access) -> AppResult<()> {
    if access.device.kind == DeviceKind::Temporary {
        return Err(AppError::Forbidden);
    }
    Ok(())
}

/// `POST /api/access/device-messages`: keeps a message for another remembered device of the
/// sender's person for 7 days. A delivery of a Host the person no longer has is forbidden. Any
/// other recipient is not found, which tells the sender that device is no longer one of its
/// siblings.
pub async fn send(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<DeviceMessageRequest>,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    require_remembered(&access)?;
    if request.body.is_empty()
        || request.body.len() > MAX_BODY
        || (request.kind == DeviceMessageKind::Ring) != request.daemon_id.is_some()
    {
        return Err(AppError::invalid("invalid device message"));
    }
    let kind = match request.kind {
        DeviceMessageKind::Link => "link",
        DeviceMessageKind::Ring => "ring",
    };
    let mut transaction = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO access_device_messages
             (id, from_device_id, to_device_id, kind, daemon_id, body, expires_at)
         SELECT ?1, s.id, r.id, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days')
         FROM access_devices s JOIN access_devices r ON r.bundle_id = s.bundle_id
         WHERE s.id = ?2 AND r.id = ?3 AND r.id != s.id AND s.kind = 'device' AND r.kind = 'device'
           AND (?5 IS NULL OR EXISTS (
               SELECT 1 FROM access_grants g WHERE g.bundle_id = s.bundle_id AND g.daemon_id = ?5))
         ON CONFLICT(id) DO NOTHING",
    )
    .bind(request.id.to_string())
    .bind(access.device.id.to_string())
    .bind(request.to.to_string())
    .bind(kind)
    .bind(request.daemon_id.map(|id| id.to_string()))
    .bind(&request.body)
    .execute(&mut *transaction)
    .await?;
    // Sending the same message again is accepted; another message under its ID is not.
    let Some(stored) = sqlx::query(
        "SELECT from_device_id, to_device_id, kind, daemon_id, body
         FROM access_device_messages WHERE id = ?",
    )
    .bind(request.id.to_string())
    .fetch_optional(&mut *transaction)
    .await?
    else {
        // A recipient that is still a sibling refuses only a Host the person no longer has; any
        // other recipient is not one of the person's remembered devices any more.
        let sibling: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM access_devices s JOIN access_devices r
                           ON r.bundle_id = s.bundle_id
                           WHERE s.id = ? AND r.id = ? AND r.id != s.id AND r.kind = 'device')",
        )
        .bind(access.device.id.to_string())
        .bind(request.to.to_string())
        .fetch_one(&mut *transaction)
        .await?;
        return Err(if sibling {
            AppError::Forbidden
        } else {
            AppError::NotFound
        });
    };
    if stored.try_get::<String, _>("from_device_id")? != access.device.id.to_string()
        || stored.try_get::<String, _>("to_device_id")? != request.to.to_string()
        || stored.try_get::<String, _>("kind")? != kind
        || stored.try_get::<Option<String>, _>("daemon_id")?
            != request.daemon_id.map(|id| id.to_string())
        || stored.try_get::<String, _>("body")? != request.body
    {
        return Err(AppError::Conflict("device message ID in use".into()));
    }
    transaction.commit().await?;
    // The recipient looks for its keys when the Host's keys change.
    if let Some(daemon_id) = request.daemon_id {
        state.hub.host_keys_changed(daemon_id);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/access/device-messages`: the messages waiting for this device from devices that are
/// still remembered devices of its person. Read and answered under the Host key delivery barrier,
/// as other key deliveries are, so a removal that commits meanwhile is either seen here or waits
/// until the answer has gone.
pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<axum::response::Response> {
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    require_remembered(&access)?;
    let rows = sqlx::query(
        "SELECT m.id, m.from_device_id, m.kind, m.daemon_id, m.body
         FROM access_device_messages m
         JOIN access_devices s ON s.id = m.from_device_id
         JOIN access_devices r ON r.id = m.to_device_id
         WHERE m.to_device_id = ? AND s.bundle_id = r.bundle_id AND s.kind = 'device'
           AND m.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         ORDER BY m.created_at, m.id",
    )
    .bind(access.device.id.to_string())
    .fetch_all(&state.pool)
    .await?;
    let parse = |value: String| {
        value
            .parse::<Uuid>()
            .map_err(|error| AppError::internal(format!("stored device message: {error}")))
    };
    let messages = rows
        .into_iter()
        .map(|row| {
            Ok(DeviceMessage {
                id: parse(row.try_get("id")?)?,
                from: parse(row.try_get("from_device_id")?)?,
                kind: match row.try_get::<String, _>("kind")?.as_str() {
                    "link" => DeviceMessageKind::Link,
                    "ring" => DeviceMessageKind::Ring,
                    other => {
                        return Err(AppError::internal(format!(
                            "stored device message kind: {other}"
                        )));
                    }
                },
                body: row.try_get("body")?,
                daemon_id: row
                    .try_get::<Option<String>, _>("daemon_id")?
                    .map(|id| parse(id).map(DaemonId::from_uuid))
                    .transpose()?,
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    crate::key_delivery::response(DeviceMessageList { messages }, delivery)
}

/// `POST /api/access/device-messages/{id}/ack`: the recipient has kept what it needed.
pub async fn acknowledge(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    require_remembered(&access)?;
    sqlx::query("DELETE FROM access_device_messages WHERE id = ? AND to_device_id = ?")
        .bind(id.to_string())
        .bind(access.device.id.to_string())
        .execute(&state.pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
