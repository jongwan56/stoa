//! Structural ordering and deletion.
use super::aggregates::{
    bump_workspace_index, domain_internal, ensure_affected, parse_id, parse_revision, replace_index,
};
use crate::error::{AppError, AppResult};
use sqlx::{Row, Sqlite, Transaction};
use std::collections::HashSet;
use stoa_domain::{DaemonId, PaneId, Revision, TabId, WorkspaceId};
use stoa_protocol::{AggregateChange, AggregateRef};
use uuid::Uuid;

pub(super) struct DeletedDaemon {
    pub changes: Vec<AggregateChange>,
    pub pane_ids: HashSet<PaneId>,
    pub share_ids: Vec<Uuid>,
    pub had_pending_installs: bool,
}

/// Permanently removes a Host with its Workspaces, Tabs, Panes, closed items, relink sessions and
/// grants, returning the aggregate changes and runtime references to tear down after commit.
pub(super) async fn delete_daemon(
    transaction: &mut Transaction<'_, Sqlite>,
    daemon_id: DaemonId,
) -> AppResult<DeletedDaemon> {
    let daemon_key = daemon_id.to_string();
    let daemon_revision = parse_revision(
        sqlx::query_scalar("SELECT revision FROM daemons WHERE id = ?")
            .bind(&daemon_key)
            .fetch_optional(&mut **transaction)
            .await?
            .ok_or(AppError::NotFound)?,
    )?;
    let workspace_rows =
        sqlx::query("SELECT id FROM workspaces WHERE daemon_id = ? ORDER BY position, id")
            .bind(&daemon_key)
            .fetch_all(&mut **transaction)
            .await?;
    let workspace_ids = workspace_rows
        .into_iter()
        .map(|row| parse_id::<WorkspaceId>(row.try_get::<String, _>("id")?))
        .collect::<AppResult<Vec<_>>>()?;
    let pane_ids = sqlx::query_scalar::<_, String>(
        "SELECT p.id FROM panes p
         JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id
         WHERE w.daemon_id = ?",
    )
    .bind(&daemon_key)
    .fetch_all(&mut **transaction)
    .await?
    .into_iter()
    .map(parse_id::<PaneId>)
    .collect::<AppResult<HashSet<_>>>()?;
    let share_ids = sqlx::query_scalar::<_, String>(
        "SELECT s.id FROM pane_shares s
         JOIN panes p ON p.id = s.pane_id
         JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id
         WHERE w.daemon_id = ?",
    )
    .bind(&daemon_key)
    .fetch_all(&mut **transaction)
    .await?
    .into_iter()
    .map(|id| {
        id.parse::<Uuid>()
            .map_err(|error| AppError::internal(format!("stored share ID: {error}")))
    })
    .collect::<AppResult<Vec<_>>>()?;

    let mut deleted_workspaces = Vec::with_capacity(workspace_ids.len());
    let mut deleted_tabs = Vec::new();
    for workspace_id in &workspace_ids {
        let revision = parse_revision(
            sqlx::query_scalar("SELECT revision FROM workspaces WHERE id = ?")
                .bind(workspace_id.to_string())
                .fetch_one(&mut **transaction)
                .await?,
        )?;
        deleted_workspaces.push((*workspace_id, revision));
        deleted_tabs.extend(load_tab_revisions(transaction, *workspace_id).await?);
    }

    let had_pending_installs = sqlx::query(
        "DELETE FROM daemon_install_sessions
         WHERE requested_daemon_id = ? AND status = 'pending'",
    )
    .bind(&daemon_key)
    .execute(&mut **transaction)
    .await?
    .rows_affected()
        > 0;
    sqlx::query("DELETE FROM daemon_install_sessions WHERE requested_daemon_id = ?")
        .bind(&daemon_key)
        .execute(&mut **transaction)
        .await?;
    sqlx::query("DELETE FROM closed_items WHERE daemon_id = ?")
        .bind(&daemon_key)
        .execute(&mut **transaction)
        .await?;
    sqlx::query("DELETE FROM workspaces WHERE daemon_id = ?")
        .bind(&daemon_key)
        .execute(&mut **transaction)
        .await?;

    let mut changes = Vec::new();
    if !deleted_workspaces.is_empty() {
        normalize_workspace_positions(transaction).await?;
        bump_workspace_index(transaction).await?;
        changes.push(replace_index(transaction).await?);
        for (tab_id, revision) in deleted_tabs {
            changes.push(AggregateChange::Delete {
                aggregate: AggregateRef::Tab { id: tab_id },
                revision: revision.next().map_err(domain_internal)?,
            });
        }
        for (workspace, revision) in deleted_workspaces {
            changes.push(AggregateChange::Delete {
                aggregate: AggregateRef::Workspace { id: workspace },
                revision: revision.next().map_err(domain_internal)?,
            });
        }
    }

    let result = sqlx::query("DELETE FROM daemons WHERE id = ?")
        .bind(&daemon_key)
        .execute(&mut **transaction)
        .await?;
    ensure_affected(result.rows_affected())?;
    changes.push(AggregateChange::Delete {
        aggregate: AggregateRef::Daemon { id: daemon_id },
        revision: daemon_revision.next().map_err(domain_internal)?,
    });

    Ok(DeletedDaemon {
        changes,
        pane_ids,
        share_ids,
        had_pending_installs,
    })
}

pub(super) async fn reorder_workspaces(
    transaction: &mut Transaction<'_, Sqlite>,
    id: WorkspaceId,
    position: usize,
) -> AppResult<()> {
    let rows = sqlx::query("SELECT id FROM workspaces ORDER BY position, id")
        .fetch_all(&mut **transaction)
        .await?;
    let mut ids = rows
        .into_iter()
        .map(|row| row.try_get::<String, _>("id"))
        .collect::<Result<Vec<_>, _>>()?;
    move_id(&mut ids, &id.to_string(), position)?;
    persist_positions(transaction, "workspaces", None, &ids).await
}

pub(super) async fn reorder_tabs(
    transaction: &mut Transaction<'_, Sqlite>,
    workspace_id: WorkspaceId,
    id: TabId,
    position: usize,
) -> AppResult<()> {
    let rows = sqlx::query("SELECT id FROM tabs WHERE workspace_id = ? ORDER BY position, id")
        .bind(workspace_id.to_string())
        .fetch_all(&mut **transaction)
        .await?;
    let mut ids = rows
        .into_iter()
        .map(|row| row.try_get::<String, _>("id"))
        .collect::<Result<Vec<_>, _>>()?;
    move_id(&mut ids, &id.to_string(), position)?;
    persist_positions(transaction, "tabs", Some(workspace_id), &ids).await
}

fn move_id(ids: &mut Vec<String>, id: &str, position: usize) -> AppResult<()> {
    let current = ids
        .iter()
        .position(|value| value == id)
        .ok_or(AppError::NotFound)?;
    let value = ids.remove(current);
    let position = position.min(ids.len());
    ids.insert(position, value);
    Ok(())
}

async fn persist_positions(
    transaction: &mut Transaction<'_, Sqlite>,
    table: &str,
    workspace_id: Option<WorkspaceId>,
    ids: &[String],
) -> AppResult<()> {
    for (position, id) in ids.iter().enumerate() {
        match table {
            "workspaces" => {
                sqlx::query("UPDATE workspaces SET position = ? WHERE id = ?")
                    .bind(position as i64)
                    .bind(id)
                    .execute(&mut **transaction)
                    .await?;
            }
            "tabs" => {
                sqlx::query("UPDATE tabs SET position = ? WHERE id = ?")
                    .bind(position as i64)
                    .bind(id)
                    .execute(&mut **transaction)
                    .await?;
            }
            _ => return Err(AppError::internal("invalid position table")),
        }
    }
    if let Some(workspace_id) = workspace_id {
        normalize_tab_positions(transaction, workspace_id).await?;
    }
    Ok(())
}

pub(super) async fn normalize_workspace_positions(
    transaction: &mut Transaction<'_, Sqlite>,
) -> AppResult<()> {
    let rows = sqlx::query("SELECT id FROM workspaces ORDER BY position, id")
        .fetch_all(&mut **transaction)
        .await?;
    let ids = rows
        .into_iter()
        .map(|row| row.try_get::<String, _>("id"))
        .collect::<Result<Vec<_>, _>>()?;
    persist_positions(transaction, "workspaces", None, &ids).await
}

pub(super) async fn normalize_tab_positions(
    transaction: &mut Transaction<'_, Sqlite>,
    workspace_id: WorkspaceId,
) -> AppResult<()> {
    let rows = sqlx::query("SELECT id FROM tabs WHERE workspace_id = ? ORDER BY position, id")
        .bind(workspace_id.to_string())
        .fetch_all(&mut **transaction)
        .await?;
    for (position, row) in rows.into_iter().enumerate() {
        sqlx::query("UPDATE tabs SET position = ? WHERE id = ?")
            .bind(position as i64)
            .bind(row.try_get::<String, _>("id")?)
            .execute(&mut **transaction)
            .await?;
    }
    Ok(())
}

async fn load_tab_revisions(
    transaction: &mut Transaction<'_, Sqlite>,
    workspace_id: WorkspaceId,
) -> AppResult<Vec<(TabId, Revision)>> {
    let rows = sqlx::query("SELECT id, revision FROM tabs WHERE workspace_id = ?")
        .bind(workspace_id.to_string())
        .fetch_all(&mut **transaction)
        .await?;
    rows.into_iter()
        .map(|row| {
            Ok((
                parse_id(row.try_get::<String, _>("id")?)?,
                parse_revision(row.try_get("revision")?)?,
            ))
        })
        .collect()
}
