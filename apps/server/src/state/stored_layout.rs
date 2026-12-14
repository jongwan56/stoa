//! Loads the durable projection without interpreting any protected field.
use std::collections::{BTreeMap, HashMap};

use sqlx::{Row, SqliteConnection, sqlite::SqliteRow};
use stoa_domain::{DaemonId, PaneId, TabId, WorkspaceId};
use stoa_protocol::{
    Sealed, StoredLayout, StoredPane, StoredPaneContent, StoredTab, StoredWorkspace,
};

use super::aggregates::{domain_internal, parse_id, parse_revision};
use crate::{AppError, AppResult};

pub(crate) fn sealed_column(row: &SqliteRow, column: &str) -> AppResult<Option<Sealed>> {
    row.try_get::<Option<String>, _>(column)?
        .map(|value| {
            value
                .try_into()
                .map_err(|_| AppError::internal("invalid stored sealed value"))
        })
        .transpose()
}

pub(crate) async fn load(
    connection: &mut SqliteConnection,
    host: Option<DaemonId>,
) -> AppResult<StoredLayout> {
    let host = host.map(|id| id.to_string());
    let workspaces = sqlx::query(
        "SELECT w.id, w.daemon_id, w.sealed_name, w.forked, w.revision FROM workspaces w
         JOIN daemons d ON d.id = w.daemon_id
         WHERE (?1 IS NULL OR w.daemon_id = ?1) ORDER BY w.position, w.id",
    )
    .bind(&host)
    .fetch_all(&mut *connection)
    .await?;
    let tabs = sqlx::query(
        "SELECT t.id, t.workspace_id, t.sealed_name, t.forked, t.revision, t.layout_json FROM tabs t
         JOIN workspaces w ON w.id = t.workspace_id
         JOIN daemons d ON d.id = w.daemon_id
         WHERE (?1 IS NULL OR w.daemon_id = ?1) ORDER BY t.workspace_id, t.position, t.id",
    )
    .bind(&host)
    .fetch_all(&mut *connection)
    .await?;
    let panes = sqlx::query(
        "SELECT p.id, p.tab_id, p.structure_json, p.sealed_content, p.session_tag, p.subagent_tag
         FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
         JOIN daemons d ON d.id = w.daemon_id
         WHERE (?1 IS NULL OR w.daemon_id = ?1)",
    )
    .bind(&host)
    .fetch_all(connection)
    .await?;

    let mut panes_by_tab = HashMap::<TabId, BTreeMap<PaneId, StoredPane>>::new();
    for row in panes {
        let tab = parse_id(row.try_get("tab_id")?)?;
        let pane = pane(&row)?;
        panes_by_tab.entry(tab).or_default().insert(pane.id, pane);
    }
    let mut tabs_by_workspace = HashMap::<WorkspaceId, Vec<TabId>>::new();
    let tabs = tabs
        .into_iter()
        .map(|row| {
            let id = parse_id(row.try_get("id")?)?;
            let workspace_id = parse_id(row.try_get("workspace_id")?)?;
            tabs_by_workspace.entry(workspace_id).or_default().push(id);
            let tab = StoredTab {
                id,
                workspace_id,
                name: sealed_column(&row, "sealed_name")?,
                forked: row.try_get("forked")?,
                revision: parse_revision(row.try_get("revision")?)?,
                panes: panes_by_tab.remove(&id).unwrap_or_default(),
                layout: serde_json::from_str(row.try_get("layout_json")?)
                    .map_err(|_| AppError::internal("invalid stored Tab layout"))?,
            };
            tab.validate().map_err(domain_internal)?;
            Ok(tab)
        })
        .collect::<AppResult<_>>()?;
    let workspaces = workspaces
        .into_iter()
        .map(|row| {
            let id = parse_id(row.try_get("id")?)?;
            Ok(StoredWorkspace {
                id,
                daemon_id: parse_id(row.try_get("daemon_id")?)?,
                name: sealed_column(&row, "sealed_name")?,
                forked: row.try_get("forked")?,
                revision: parse_revision(row.try_get("revision")?)?,
                tab_ids: tabs_by_workspace.remove(&id).unwrap_or_default(),
            })
        })
        .collect::<AppResult<_>>()?;
    Ok(StoredLayout { workspaces, tabs })
}

pub(crate) fn pane(row: &SqliteRow) -> AppResult<StoredPane> {
    let tag = |column| -> AppResult<_> {
        row.try_get::<Option<String>, _>(column)?
            .map(|value| {
                value
                    .try_into()
                    .map_err(|_| AppError::internal("invalid stored Pane tag"))
            })
            .transpose()
    };
    let content = StoredPaneContent {
        structure: serde_json::from_str(row.try_get("structure_json")?)
            .map_err(|_| AppError::internal("invalid stored Pane structure"))?,
        sealed: sealed_column(row, "sealed_content")?,
        session_tag: tag("session_tag")?,
        subagent_tag: tag("subagent_tag")?,
    };
    if !content.is_valid() {
        return Err(AppError::internal("inconsistent sealed Pane"));
    }
    Ok(StoredPane {
        id: parse_id(row.try_get("id")?)?,
        content,
    })
}

pub(crate) async fn inventory(
    pool: &sqlx::SqlitePool,
    host: DaemonId,
) -> AppResult<stoa_protocol::DaemonServerMessage> {
    let mut tx = pool.begin().await?;
    let sequence = super::snapshot::current_sequence(&mut tx).await?;
    let rows = sqlx::query(
        "SELECT p.id, p.structure_json, p.sealed_content, p.session_tag, p.subagent_tag,
                p.sealed_recovery_cwd
         FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
         JOIN daemons d ON d.id = w.daemon_id
         WHERE w.daemon_id = ? AND json_extract(p.structure_json, '$.type') IN ('terminal', 'rootAgent', 'subagentProjection')
         ORDER BY w.position, t.position, p.rowid",
    )
    .bind(host.to_string()).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut terminals = Vec::new();
    let mut terminal_contexts = BTreeMap::new();
    let mut agents = Vec::new();
    for row in rows {
        let pane = pane(&row)?;
        let recovery_cwd = sealed_column(&row, "sealed_recovery_cwd")?;
        if pane.content.structure == stoa_protocol::PaneStructure::Terminal {
            terminals.push(pane.id);
            if let Some(cwd) = recovery_cwd {
                terminal_contexts.insert(pane.id, cwd);
            }
        } else {
            agents.push(stoa_protocol::StoredAgentPaneInventory {
                pane_id: pane.id,
                content: pane.content,
                recovery_cwd,
            });
        }
    }
    Ok(stoa_protocol::DaemonServerMessage::ReconcileStoredState {
        terminals,
        terminal_contexts,
        agents,
        inventory_sequence: sequence,
    })
}
