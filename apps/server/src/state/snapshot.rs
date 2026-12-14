//! Global change cursors and replay batches.
use super::aggregates::parse_sequence;
use crate::error::{AppError, AppResult};
use sqlx::{Row, SqliteConnection, SqlitePool};
use stoa_domain::GlobalSequence;
use stoa_protocol::ChangeBatch;

pub async fn replay_after(pool: &SqlitePool, after: GlobalSequence) -> AppResult<Vec<ChangeBatch>> {
    let rows = sqlx::query(
        "SELECT batch_json FROM change_log WHERE sequence > ? ORDER BY sequence LIMIT 1000",
    )
    .bind(after.get() as i64)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| {
            serde_json::from_str(row.try_get::<String, _>("batch_json")?.as_str())
                .map_err(|error| AppError::internal(format!("stored change batch: {error}")))
        })
        .collect()
}

pub async fn oldest_replay_sequence(pool: &SqlitePool) -> AppResult<GlobalSequence> {
    let value: i64 = sqlx::query_scalar("SELECT COALESCE(MIN(sequence), 0) FROM change_log")
        .fetch_one(pool)
        .await?;
    parse_sequence(value)
}

pub async fn latest_sequence(pool: &SqlitePool) -> AppResult<GlobalSequence> {
    let mut connection = pool.acquire().await?;
    current_sequence(&mut connection).await
}

pub(super) async fn current_sequence(
    connection: &mut SqliteConnection,
) -> AppResult<GlobalSequence> {
    let value: i64 = sqlx::query_scalar(
        "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'change_log'), 0)",
    )
    .fetch_one(connection)
    .await?;
    parse_sequence(value)
}
