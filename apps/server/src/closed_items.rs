//! Bounded close history with sealed summaries and Pane recovery context.
use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use sqlx::{Row, Sqlite, SqliteConnection, Transaction};
use stoa_domain::{DaemonId, LayoutNode, PaneId, SplitAxis, TabId, WorkspaceId};
use stoa_protocol::{
    ClosedItemKind, DaemonClosedItemRestoreRequest, DaemonClosedItemRestoreResponse,
};
use uuid::Uuid;

use crate::{AppError, AppResult, AppState, state};

pub(crate) const HISTORY_LIMIT: i64 = 2_000;

pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<axum::response::Response> {
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    let stored = delivery.stored(&access.session_hash).await?;
    let rows = sqlx::query(
        "SELECT id, daemon_id, kind, pane_count, closed_at, sealed_summary
         FROM closed_items WHERE sealed_summary IS NOT NULL AND pane_count > 0
         ORDER BY sequence DESC LIMIT ?",
    )
    .bind(HISTORY_LIMIT)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for row in rows {
        let opened = (|| {
            let daemon = parse(&row.try_get::<String, _>("daemon_id")?)?;
            if !access.allows(daemon) {
                return Ok(None);
            }
            let value = crate::state::stored_layout::sealed_column(&row, "sealed_summary")?
                .ok_or_else(|| AppError::internal("missing closed-item summary"))?;
            stored_item(
                &row,
                daemon,
                stored.check(
                    daemon,
                    crate::sealed_sites::ClientSite::ClosedSummary,
                    value,
                )?,
            )
            .map(Some)
        })();
        match opened {
            Ok(Some(item)) => items.push(item),
            Ok(None) => {}
            Err(_) => warn_closed_item(&row),
        }
    }
    crate::key_delivery::response(items, delivery)
}

fn stored_item<S>(
    row: &sqlx::sqlite::SqliteRow,
    daemon_id: DaemonId,
    summary: S,
) -> AppResult<stoa_protocol::StoredClosedItem<S>> {
    Ok(stoa_protocol::StoredClosedItem {
        id: row.try_get("id")?,
        daemon_id,
        kind: closed_item_kind(row.try_get("kind")?)?,
        pane_count: row.try_get("pane_count")?,
        closed_at: row.try_get("closed_at")?,
        summary,
    })
}

/// Each closed item carries its sealed history and a layout the owning Host can open.
pub async fn daemon_list(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Json<Vec<stoa_protocol::StoredDaemonClosedItem>>> {
    crate::auth::authenticate_daemon(&state, daemon_id, &headers).await?;
    let rows = sqlx::query(
        "SELECT id, kind, pane_count, closed_at, sealed_summary, sealed_snapshot_json
         FROM closed_items WHERE daemon_id = ? AND sealed_summary IS NOT NULL AND pane_count > 0
         ORDER BY sequence DESC LIMIT ?",
    )
    .bind(daemon_id.to_string())
    .bind(HISTORY_LIMIT)
    .fetch_all(&state.pool)
    .await?;
    let mut result = Vec::new();
    for row in &rows {
        let decoded = (|| -> AppResult<_> {
            let summary = crate::state::stored_layout::sealed_column(row, "sealed_summary")?
                .ok_or_else(|| AppError::internal("missing closed-item summary"))?;
            let layout = serde_json::from_str(row.try_get("sealed_snapshot_json")?)
                .map_err(|_| AppError::internal("invalid sealed closed-item layout"))?;
            Ok(stoa_protocol::StoredDaemonClosedItem {
                item: stored_item(row, daemon_id, summary)?,
                layout,
            })
        })();
        match decoded {
            Ok(item) => result.push(item),
            Err(_) => warn_closed_item(row),
        }
    }
    Ok(Json(result))
}

fn warn_closed_item(row: &sqlx::sqlite::SqliteRow) {
    tracing::warn!(
        closed_item_id = row.try_get::<&str, _>("id").unwrap_or("unknown"),
        "Could not read a closed item",
    );
}

/// `POST /api/daemons/{daemon_id}/closed-items/{id}/restore`: restores this Host's closed item
/// through the same mutation as a person's `closedItemRestore`, and names the Panes it reopened.
pub async fn daemon_restore(
    State(state): State<AppState>,
    Path((daemon_id, id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
    Json(request): Json<DaemonClosedItemRestoreRequest>,
) -> AppResult<Json<DaemonClosedItemRestoreResponse>> {
    crate::auth::authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let json: String = sqlx::query_scalar(
        "SELECT sealed_snapshot_json FROM closed_items WHERE id = ? AND daemon_id = ?",
    )
    .bind(id.to_string())
    .bind(daemon_id.to_string())
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(gone)?;
    let saved: stoa_protocol::StoredClosedSnapshot = serde_json::from_str(&json)
        .map_err(|_| AppError::internal("invalid sealed closed-item layout"))?;
    let _operation = request.operation_id;
    let (_, restored_modes) = restore_sealed(&mut tx, id).await?;
    let mut pane_ids = Vec::new();
    for pane in saved.tabs.iter().flat_map(|tab| &tab.panes) {
        if let Some(pane_id) = find_origin(&mut tx, "panes", &pane.origin).await? {
            pane_ids.push(parse(&pane_id)?);
        }
    }
    crate::stored_agents::publish(&state, tx).await?;
    if state.hub.daemon_connected(daemon_id).await {
        let inventory = crate::state::stored_layout::inventory(&state.pool, daemon_id).await?;
        state.hub.send_daemon_control(daemon_id, inventory).await;
    }
    state
        .hub
        .send(stoa_protocol::ServerMessage::IdentitiesChanged);
    for pane in restored_modes {
        state.hub.receipts_changed(pane).await?;
    }
    Ok(Json(DaemonClosedItemRestoreResponse { pane_ids }))
}

/// The kind a closed item row stores; the table's CHECK allows only these three.
fn closed_item_kind(stored: String) -> AppResult<ClosedItemKind> {
    match stored.as_str() {
        "workspace" => Ok(ClosedItemKind::Workspace),
        "tab" => Ok(ClosedItemKind::Tab),
        "pane" => Ok(ClosedItemKind::Pane),
        other => Err(AppError::internal(format!(
            "stored closed item kind: {other}"
        ))),
    }
}

fn gone() -> AppError {
    AppError::Conflict(stoa_text::text!("server.closedItems.gone"))
}

pub(crate) async fn restore_sealed(
    tx: &mut Transaction<'_, Sqlite>,
    id: Uuid,
) -> AppResult<(Vec<stoa_protocol::AggregateRef>, Vec<PaneId>)> {
    use stoa_protocol::{AggregateRef, PaneStructure, SealedTag, StoredClosedSnapshot};
    let json: String =
        sqlx::query_scalar("SELECT sealed_snapshot_json FROM closed_items WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(gone)?;
    let saved: StoredClosedSnapshot = serde_json::from_str(&json)
        .map_err(|_| AppError::internal("invalid sealed closed layout"))?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM daemons WHERE id = ?)")
        .bind(saved.daemon_id.to_string())
        .fetch_one(&mut **tx)
        .await?;
    if !exists {
        return Err(gone());
    }
    // The saved Workspace, recreated only when a Tab has to be placed in it again.
    let mut workspace_id: Option<WorkspaceId> = find_origin(tx, "workspaces", &saved.origin)
        .await?
        .as_deref()
        .map(parse)
        .transpose()?;
    // A Tab that still exists may have moved to another Workspace since the close; its Panes
    // return to it there. Only a Workspace that receives something changes.
    let saved_workspace = workspace_id;
    let mut receiving: Vec<WorkspaceId> = Vec::new();
    let mut changed = Vec::new();
    let mut restored_modes = Vec::new();
    for tab in saved.tabs {
        let existing_tab = find_origin(tx, "tabs", &tab.origin).await?;
        let tab_id: TabId = existing_tab
            .as_deref()
            .map(parse)
            .transpose()?
            .unwrap_or_else(TabId::new);
        let mut ids = HashMap::new();
        let mut additions = Vec::new();
        for pane in tab.panes {
            if let Some(id) = find_origin(tx, "panes", &pane.origin).await? {
                ids.insert(pane.origin, parse::<PaneId>(&id)?);
                continue;
            }
            if crate::stored_agents::existing(tx, saved.daemon_id, &pane.content)
                .await?
                .is_some()
            {
                return Err(AppError::Conflict(stoa_text::text!(
                    "server.closedItems.sessionOpen"
                )));
            }
            let id = PaneId::new();
            ids.insert(pane.origin.clone(), id);
            additions.push((id, pane));
        }
        if additions.is_empty() {
            continue;
        }
        let added_ids: Vec<_> = additions.iter().map(|(id, _)| *id).collect();
        let mut layout = default_layout(&added_ids);
        if existing_tab.is_some() {
            let (encoded, owner): (String, String) =
                sqlx::query_as("SELECT layout_json, workspace_id FROM tabs WHERE id = ?")
                    .bind(tab_id.to_string())
                    .fetch_one(&mut **tx)
                    .await?;
            let owner: WorkspaceId = parse(&owner)?;
            if !receiving.contains(&owner) {
                receiving.push(owner);
            }
            let old = serde_json::from_str(&encoded)
                .map_err(|_| AppError::internal("invalid stored Tab layout"))?;
            layout = LayoutNode::Split {
                axis: SplitAxis::Horizontal,
                ratio: 5000,
                first: Box::new(old),
                second: Box::new(layout),
            };
            sqlx::query("UPDATE tabs SET layout_json = ?, revision = revision + 1 WHERE id = ?")
                .bind(serde_json::to_string(&layout).map_err(internal)?)
                .bind(tab_id.to_string())
                .execute(&mut **tx)
                .await?;
        } else {
            let workspace_id = match workspace_id {
                Some(id) => {
                    if !receiving.contains(&id) {
                        receiving.push(id);
                    }
                    id
                }
                None => {
                    let id = WorkspaceId::new();
                    sqlx::query(
                        "INSERT INTO workspaces (id, daemon_id, sealed_name, sealed_ai_title, sealed_ai_description,
                             sealed_manual_title, recovery_origin, position, revision, forked)
                         VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COUNT(*) FROM workspaces), 0, ?)",
                    ).bind(id.to_string()).bind(saved.daemon_id.to_string()).bind(saved.name.clone().map(String::from))
                        .bind(saved.identity.ai_title.clone().map(String::from)).bind(saved.identity.ai_description.clone().map(String::from))
                        .bind(saved.identity.manual_title.clone().map(String::from)).bind(&saved.origin).bind(saved.forked).execute(&mut **tx).await?;
                    state::bump_workspace_index(tx).await?;
                    changed.push(AggregateRef::WorkspaceIndex);
                    workspace_id = Some(id);
                    receiving.push(id);
                    id
                }
            };
            crate::state::tab_presentation::TabPresentation::from_archive(
                tab.name,
                tab.identity,
                tab.forked,
            )
            .insert(tx, workspace_id, tab_id, &layout, Some(&tab.origin))
            .await?;
        }
        for (id, mut pane) in additions {
            if let PaneStructure::SubagentProjection { parent_pane_id } =
                &mut pane.content.structure
            {
                *parent_pane_id =
                    ids.get(&parent_pane_id.to_string())
                        .copied()
                        .ok_or_else(|| {
                            AppError::invalid(stoa_text::text!("server.closedItems.parentMissing"))
                        })?;
                let parent_tab: Option<String> =
                    sqlx::query_scalar("SELECT tab_id FROM panes WHERE id = ?")
                        .bind(parent_pane_id.to_string())
                        .fetch_optional(&mut **tx)
                        .await?;
                if parent_tab.is_some_and(|parent| parent != tab_id.to_string()) {
                    return Err(AppError::Conflict(stoa_text::text!(
                        "server.closedItems.parentMoved"
                    )));
                }
            }
            if matches!(pane.content.structure, PaneStructure::RootAgent { .. })
                && !pane.notifications.is_default()
            {
                restored_modes.push(id);
            }
            let tag = |value: Option<SealedTag>| value.map(String::from);
            sqlx::query(
                "INSERT INTO panes (id, tab_id, structure_json, sealed_content, session_tag,
                     subagent_tag, sealed_ai_title, sealed_ai_description, sealed_manual_title, sealed_native_title,
                     native_title_named, sealed_recovery_cwd, recovery_origin, notification_mode)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ).bind(id.to_string()).bind(tab_id.to_string())
                .bind(serde_json::to_string(&pane.content.structure).map_err(internal)?)
                .bind(pane.content.sealed.map(String::from)).bind(tag(pane.content.session_tag)).bind(tag(pane.content.subagent_tag))
                .bind(pane.identity.ai_title.map(String::from)).bind(pane.identity.ai_description.map(String::from))
                .bind(pane.identity.manual_title.map(String::from)).bind(pane.identity.native_title.map(String::from))
                .bind(pane.identity.native_title_named).bind(pane.recovery_cwd.map(String::from))
                .bind(pane.origin).bind(crate::sql_text::text(pane.notifications)).execute(&mut **tx).await?;
        }
        changed.push(AggregateRef::Tab { id: tab_id });
    }
    // Everything already open: the saved Workspace, when it still exists, takes the no-op.
    if receiving.is_empty() {
        receiving.extend(saved_workspace);
    }
    if receiving.is_empty() {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.closedItems.nothingToRestore"
        )));
    }
    for workspace_id in receiving {
        state::bump_workspace(tx, workspace_id).await?;
        changed.push(AggregateRef::Workspace { id: workspace_id });
    }
    sqlx::query("DELETE FROM closed_items WHERE id = ?")
        .bind(id.to_string())
        .execute(&mut **tx)
        .await?;
    Ok((changed, restored_modes))
}

async fn find_origin(
    connection: &mut SqliteConnection,
    table: &str,
    origin: &str,
) -> AppResult<Option<String>> {
    let sql = match table {
        "workspaces" => "SELECT id FROM workspaces WHERE id = ? OR recovery_origin = ?",
        "tabs" => "SELECT id FROM tabs WHERE id = ? OR recovery_origin = ?",
        "panes" => "SELECT id FROM panes WHERE id = ? OR recovery_origin = ?",
        _ => return Err(AppError::internal("invalid recovery table")),
    };
    Ok(sqlx::query_scalar(sql)
        .bind(origin)
        .bind(origin)
        .fetch_optional(connection)
        .await?)
}

fn default_layout(ids: &[PaneId]) -> LayoutNode {
    if ids.len() == 1 {
        return LayoutNode::Leaf { pane_id: ids[0] };
    }
    let middle = ids.len() / 2;
    LayoutNode::Split {
        axis: SplitAxis::Horizontal,
        ratio: 5000,
        first: Box::new(default_layout(&ids[..middle])),
        second: Box::new(default_layout(&ids[middle..])),
    }
}

fn internal(error: impl std::fmt::Display) -> AppError {
    AppError::internal(format!("closed item: {error}"))
}
fn parse<T: std::str::FromStr>(value: &str) -> AppResult<T>
where
    T::Err: std::fmt::Display,
{
    value.parse().map_err(internal)
}

#[cfg(test)]
mod tests;

pub(crate) async fn stored_terminal_cwd(
    pool: &sqlx::SqlitePool,
    pane: PaneId,
) -> AppResult<Option<stoa_protocol::Sealed>> {
    let row = sqlx::query("SELECT sealed_recovery_cwd FROM panes WHERE id = ?")
        .bind(pane.to_string())
        .fetch_optional(pool)
        .await?;
    row.as_ref()
        .map(|row| crate::state::stored_layout::sealed_column(row, "sealed_recovery_cwd"))
        .transpose()
        .map(Option::flatten)
}
