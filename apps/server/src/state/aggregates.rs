//! SQL aggregate identifiers, revisions and their parsing helpers.
use sqlx::{Row, Sqlite, SqliteConnection, Transaction};
use stoa_domain::{GlobalSequence, Name, Revision, WorkspaceId};
use stoa_protocol::{AggregateChange, AggregateRef, AggregateValue, WorkspaceIndex};

use crate::error::{AppError, AppResult};

pub(super) async fn load_workspace_index(
    connection: &mut SqliteConnection,
) -> AppResult<WorkspaceIndex> {
    let revision: i64 = sqlx::query_scalar("SELECT revision FROM workspace_index WHERE id = 1")
        .fetch_one(&mut *connection)
        .await?;
    let rows = sqlx::query("SELECT id FROM workspaces ORDER BY position, id")
        .fetch_all(connection)
        .await?;
    let workspace_ids = rows
        .into_iter()
        .map(|row| parse_id(row.try_get::<String, _>("id")?))
        .collect::<AppResult<Vec<_>>>()?;
    Ok(WorkspaceIndex {
        revision: parse_revision(revision)?,
        workspace_ids,
    })
}

pub(crate) fn host_display_name(name: Option<String>) -> AppResult<Name> {
    match name {
        Some(name) => parse_name(name),
        None => {
            Ok(Name::new(stoa_text::text!("server.hosts.unnamed")).expect("valid display name"))
        }
    }
}

pub(crate) async fn replace_index(
    transaction: &mut Transaction<'_, Sqlite>,
) -> AppResult<AggregateChange> {
    let value = load_workspace_index(transaction).await?;
    Ok(AggregateChange::Replace {
        aggregate: AggregateRef::WorkspaceIndex,
        revision: value.revision,
        value: AggregateValue::WorkspaceIndex { value },
    })
}

pub(crate) async fn bump_workspace_index(
    transaction: &mut Transaction<'_, Sqlite>,
) -> AppResult<()> {
    sqlx::query("UPDATE workspace_index SET revision = revision + 1 WHERE id = 1")
        .execute(&mut **transaction)
        .await?;
    Ok(())
}

pub(crate) async fn bump_workspace(
    transaction: &mut Transaction<'_, Sqlite>,
    id: WorkspaceId,
) -> AppResult<()> {
    let result = sqlx::query("UPDATE workspaces SET revision = revision + 1 WHERE id = ?")
        .bind(id.to_string())
        .execute(&mut **transaction)
        .await?;
    ensure_affected(result.rows_affected())
}

pub(super) fn parse_name(value: String) -> AppResult<Name> {
    Name::new(value).map_err(domain_internal)
}

pub(super) fn parse_revision(value: i64) -> AppResult<Revision> {
    let value = u64::try_from(value).map_err(|_| AppError::internal("negative revision"))?;
    Revision::new(value).map_err(domain_internal)
}

pub(super) fn parse_sequence(value: i64) -> AppResult<GlobalSequence> {
    let value = u64::try_from(value).map_err(|_| AppError::internal("negative sequence"))?;
    GlobalSequence::new(value).map_err(domain_internal)
}

pub(super) fn parse_id<T>(value: String) -> AppResult<T>
where
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
{
    value
        .parse()
        .map_err(|error| AppError::internal(format!("stored ID: {error}")))
}

pub(super) fn domain_internal(error: stoa_domain::DomainError) -> AppError {
    AppError::internal(error.to_string())
}

pub(super) fn ensure_affected(rows: u64) -> AppResult<()> {
    if rows == 0 {
        Err(AppError::NotFound)
    } else {
        Ok(())
    }
}
