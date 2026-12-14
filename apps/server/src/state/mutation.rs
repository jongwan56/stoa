//! SQLite mutation receipts, revision preconditions and structural Host deletion.
use super::{
    aggregates::{parse_revision, parse_sequence},
    commands::{DeletedDaemon, delete_daemon},
};
use crate::error::{AppError, AppResult};
use sqlx::{Row, Sqlite, SqliteConnection, SqlitePool, Transaction};
use stoa_domain::{DaemonId, GlobalSequence, Revision};
use stoa_protocol::{
    AggregateRef, ChangeBatch, MutationReceipt, MutationRequest, RevisionConflict,
};

/// How long an offline Host with no access grants lasts before the sweep deletes it.
pub(super) const ORPHAN_DAEMON_OFFLINE: &str = "-14 days";

/// Removes a Host and records the deletion in `change_log` inside one transaction.
pub(super) async fn delete_daemon_tx(
    pool: &SqlitePool,
    daemon_id: DaemonId,
    hub: &crate::hub::Hub,
) -> AppResult<(GlobalSequence, DeletedDaemon)> {
    let (key_change, transaction) = hub.key_delivery.begin(pool).await?;
    finish_delete_daemon_tx(transaction, daemon_id, hub, key_change).await
}

/// Re-checks inside the write transaction that `daemon_id` still has no access grants, no active
/// invitation or pending relink session, and has been offline for at least 14 days, then deletes
/// it.
pub(super) async fn delete_orphan_daemon_tx(
    pool: &SqlitePool,
    daemon_id: DaemonId,
    hub: &crate::hub::Hub,
) -> AppResult<Option<(GlobalSequence, DeletedDaemon)>> {
    let (key_change, mut transaction) = hub.key_delivery.begin(pool).await?;
    let eligible: bool = sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM daemons d
             WHERE d.id = ?1
               AND COALESCE(d.last_seen_at, d.created_at)
                   <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?2)
               AND NOT EXISTS (SELECT 1 FROM access_grants g WHERE g.daemon_id = d.id)
               AND NOT EXISTS (
                   SELECT 1 FROM access_invites i
                   WHERE i.daemon_id = d.id
                     AND i.redeemed_at IS NULL
                     AND i.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
               )
               AND NOT EXISTS (
                   SELECT 1 FROM daemon_install_sessions s
                   WHERE s.requested_daemon_id = d.id
                     AND s.status = 'pending'
                     AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
               )
         )",
    )
    .bind(daemon_id.to_string())
    .bind(ORPHAN_DAEMON_OFFLINE)
    .fetch_one(&mut *transaction)
    .await?;
    if !eligible {
        return Ok(None);
    }
    finish_delete_daemon_tx(transaction, daemon_id, hub, key_change)
        .await
        .map(Some)
}

async fn finish_delete_daemon_tx(
    mut transaction: Transaction<'static, Sqlite>,
    daemon_id: DaemonId,
    hub: &crate::hub::Hub,
    key_change: crate::key_delivery::Write,
) -> AppResult<(GlobalSequence, DeletedDaemon)> {
    let removed = sqlx::query_as(
        "SELECT g.daemon_id, d.id FROM access_grants g
         JOIN access_devices d ON d.bundle_id = g.bundle_id WHERE g.daemon_id = ?",
    )
    .bind(daemon_id.to_string())
    .fetch_all(&mut *transaction)
    .await?;
    crate::host_membership::record(&mut transaction, removed).await?;
    let owners = super::ownership::Owners::load(&mut transaction).await?;
    let mut deleted = delete_daemon(&mut transaction, daemon_id).await?;
    let change_daemons = serde_json::to_string(&owners.of(&deleted.changes))
        .map_err(|error| AppError::internal(format!("serialize change Daemons: {error}")))?;
    let sequence_value = sqlx::query(
        "INSERT INTO change_log(mutation_id, batch_json) VALUES (NULL, '{}') RETURNING sequence",
    )
    .fetch_one(&mut *transaction)
    .await?
    .try_get::<i64, _>("sequence")?;
    let sequence = parse_sequence(sequence_value)?;
    let batch = ChangeBatch {
        sequence,
        mutation_id: None,
        changes: std::mem::take(&mut deleted.changes),
    };
    let batch_json = serde_json::to_string(&batch)
        .map_err(|error| AppError::internal(format!("serialize batch: {error}")))?;
    sqlx::query("UPDATE change_log SET batch_json = ?, change_daemons = ? WHERE sequence = ?")
        .bind(batch_json)
        .bind(change_daemons)
        .bind(sequence_value)
        .execute(&mut *transaction)
        .await?;
    prune_replay_state(&mut transaction, sequence_value).await?;
    key_change
        .commit(hub, transaction, &[daemon_id], None)
        .await?;
    Ok((sequence, deleted))
}

async fn prune_replay_state(
    transaction: &mut Transaction<'_, Sqlite>,
    latest_sequence: i64,
) -> AppResult<()> {
    sqlx::query(
        "DELETE FROM change_log
         WHERE sequence <= ? OR created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')",
    )
    .bind(latest_sequence.saturating_sub(10_000))
    .execute(&mut **transaction)
    .await?;
    sqlx::query(
        "DELETE FROM mutation_receipts
         WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')",
    )
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

pub(super) async fn check_preconditions<C>(
    transaction: &mut Transaction<'_, Sqlite>,
    request: &MutationRequest<C>,
) -> AppResult<Vec<RevisionConflict>> {
    let mut conflicts = Vec::new();
    for precondition in &request.preconditions {
        let actual = aggregate_revision(transaction, &precondition.aggregate).await?;
        if actual != precondition.expected_revision {
            conflicts.push(RevisionConflict {
                aggregate: precondition.aggregate.clone(),
                expected: precondition.expected_revision,
                actual,
            });
        }
    }
    Ok(conflicts)
}

pub(super) async fn aggregate_revision(
    connection: &mut SqliteConnection,
    aggregate: &AggregateRef,
) -> AppResult<Revision> {
    let value: i64 = match aggregate {
        AggregateRef::WorkspaceIndex => {
            sqlx::query_scalar("SELECT revision FROM workspace_index WHERE id = 1")
                .fetch_one(connection)
                .await?
        }
        AggregateRef::Daemon { id } => {
            sqlx::query_scalar("SELECT revision FROM daemons WHERE id = ?")
                .bind(id.to_string())
                .fetch_optional(connection)
                .await?
                .ok_or(AppError::NotFound)?
        }
        AggregateRef::Workspace { id } => {
            sqlx::query_scalar("SELECT revision FROM workspaces WHERE id = ?")
                .bind(id.to_string())
                .fetch_optional(connection)
                .await?
                .ok_or(AppError::NotFound)?
        }
        AggregateRef::Tab { id } => sqlx::query_scalar("SELECT revision FROM tabs WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(connection)
            .await?
            .ok_or(AppError::NotFound)?,
    };
    parse_revision(value)
}

pub(super) async fn existing_receipt<C>(
    connection: &mut sqlx::SqliteConnection,
    request: &MutationRequest<C>,
    device_id: Option<uuid::Uuid>,
) -> AppResult<Option<MutationReceipt>> {
    let value: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT receipt_json, client_id, device_id FROM mutation_receipts WHERE mutation_id = ?",
    )
    .bind(request.mutation_id.to_string())
    .fetch_optional(connection)
    .await?;
    value
        .map(|(json, client, device)| {
            if client != request.client_id.to_string()
                || device != device_id.map(|id| id.to_string())
            {
                return Err(AppError::NotFound);
            }
            serde_json::from_str(&json)
                .map_err(|error| AppError::internal(format!("stored receipt: {error}")))
        })
        .transpose()
}

pub(super) async fn store_receipt<C>(
    transaction: &mut Transaction<'_, Sqlite>,
    request: &MutationRequest<C>,
    receipt: &MutationReceipt,
    device_id: Option<uuid::Uuid>,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO mutation_receipts(mutation_id, client_id, receipt_json, device_id) VALUES (?, ?, ?, ?)",
    )
    .bind(request.mutation_id.to_string())
    .bind(request.client_id.to_string())
    .bind(serde_json::to_string(receipt).unwrap())
    .bind(device_id.map(|id| id.to_string()))
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

pub(super) fn to_duplicate(receipt: MutationReceipt) -> MutationReceipt {
    match receipt {
        MutationReceipt::Applied {
            sequence,
            revisions,
        }
        | MutationReceipt::Duplicate {
            sequence,
            revisions,
        } => MutationReceipt::Duplicate {
            sequence,
            revisions,
        },
        other => other,
    }
}
