//! Recent OS-wide user input on a connected Desktop notification feed.
use crate::{AppResult, AppState, auth::require_origin};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use serde::Deserialize;
use sqlx::SqlitePool;
use uuid::Uuid;

/// Maximum age of OS-wide keyboard/pointer input for a Desktop to count as actively used.
pub(crate) const ACTIVE_INPUT_WINDOW_SECS: i64 = 60;
/// Maximum age of a presence heartbeat before a sleeping or crashed Desktop stops counting as active.
pub(crate) const PRESENCE_LEASE_SECS: i64 = 25;

pub(crate) struct FeedLease {
    pool: SqlitePool,
    device: Uuid,
    feed: Uuid,
}

impl FeedLease {
    pub(crate) async fn open(pool: &SqlitePool, device: Uuid, feed: Uuid) -> AppResult<Self> {
        sqlx::query(
            "INSERT INTO desktop_notification_presence(device_id,feed_id,sequence,input_at,reported_at)
             VALUES(?,?,0,NULL,NULL)
             ON CONFLICT(device_id) DO UPDATE SET
               feed_id=excluded.feed_id,sequence=0,input_at=NULL,reported_at=NULL",
        )
        .bind(device.to_string())
        .bind(feed.to_string())
        .execute(pool)
        .await?;
        Ok(Self {
            pool: pool.clone(),
            device,
            feed,
        })
    }
}

impl Drop for FeedLease {
    fn drop(&mut self) {
        let pool = self.pool.clone();
        let (device, feed) = (self.device.to_string(), self.feed.to_string());
        tokio::spawn(async move {
            let _ = sqlx::query(
                "DELETE FROM desktop_notification_presence WHERE device_id=? AND feed_id=?",
            )
            .bind(device)
            .bind(feed)
            .execute(&pool)
            .await;
        });
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    feed: Uuid,
    active: bool,
    #[serde(default)]
    idle_ms: Option<u64>,
    sequence: u64,
}

pub(crate) async fn record_input(
    pool: &SqlitePool,
    device: Uuid,
    input: Input,
) -> Result<(), sqlx::Error> {
    let sequence = i64::try_from(input.sequence).unwrap_or(i64::MAX);
    let max_idle_ms = (ACTIVE_INPUT_WINDOW_SECS as u64) * 1_000;
    let idle_ms = input.idle_ms.unwrap_or(0);
    let active = input.active && idle_ms < max_idle_ms;
    let offset = format!(
        "-{:.3} seconds",
        (idle_ms.min(max_idle_ms) as f64) / 1_000.0
    );
    sqlx::query(
        "UPDATE desktop_notification_presence
         SET input_at=CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now',?) END,
             reported_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
             sequence=?
         WHERE device_id=? AND feed_id=? AND sequence<?",
    )
    .bind(active)
    .bind(&offset)
    .bind(sequence)
    .bind(device.to_string())
    .bind(input.feed.to_string())
    .bind(sequence)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn input(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Input>,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    record_input(&state.pool, access.device.id, input).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::harness;

    #[tokio::test]
    async fn presence_records_os_idle_offset_and_ignores_stale_or_out_of_order_updates() {
        let pool = harness::database().await;
        harness::add_session(&pool, "desktop").await;
        let device: Uuid = sqlx::query_scalar::<_, String>("SELECT id FROM access_devices")
            .fetch_one(&pool)
            .await
            .unwrap()
            .parse()
            .unwrap();
        let feed = Uuid::now_v7();
        let _lease = FeedLease::open(&pool, device, feed).await.unwrap();

        record_input(
            &pool,
            device,
            Input {
                feed,
                active: true,
                idle_ms: Some(15_000),
                sequence: 2,
            },
        )
        .await
        .unwrap();
        let active: bool = sqlx::query_scalar(
            "SELECT input_at IS NOT NULL
                    AND input_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-14 seconds')
                    AND input_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-60 seconds')
                    AND reported_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-25 seconds')
             FROM desktop_notification_presence WHERE device_id=?",
        )
        .bind(device.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(active);

        // An older sequence number cannot overwrite a newer presence state.
        record_input(
            &pool,
            device,
            Input {
                feed,
                active: false,
                idle_ms: None,
                sequence: 1,
            },
        )
        .await
        .unwrap();
        let still_active: bool = sqlx::query_scalar(
            "SELECT input_at IS NOT NULL FROM desktop_notification_presence WHERE device_id=?",
        )
        .bind(device.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(still_active);

        // Idle at or past the threshold clears input_at immediately.
        record_input(
            &pool,
            device,
            Input {
                feed,
                active: true,
                idle_ms: Some((ACTIVE_INPUT_WINDOW_SECS as u64) * 1_000),
                sequence: 3,
            },
        )
        .await
        .unwrap();
        let cleared: bool = sqlx::query_scalar(
            "SELECT input_at IS NULL AND reported_at IS NOT NULL
             FROM desktop_notification_presence WHERE device_id=?",
        )
        .bind(device.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(cleared);
    }
}
