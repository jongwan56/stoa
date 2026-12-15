//! What the Server sends a device: only its Daemons' Workspaces, Tabs, Panes and runtime state.

use std::collections::HashSet;

use sqlx::{Row, SqlitePool};
use stoa_domain::{DaemonId, PaneId, WorkspaceId};
use stoa_protocol::{
    AggregateChange, AggregateRef, AggregateValue, BootstrapSnapshot, ChangeBatch, MutationCommand,
    ServerMessage,
};

use crate::{
    access::Scope,
    error::{AppError, AppResult},
};

pub struct View<'a> {
    pool: &'a SqlitePool,
    scope: &'a Scope,
    bundle: uuid::Uuid,
}

impl<'a> View<'a> {
    pub fn new(pool: &'a SqlitePool, scope: &'a Scope, bundle: uuid::Uuid) -> Self {
        Self {
            pool,
            scope,
            bundle,
        }
    }

    pub fn snapshot<S>(&self, snapshot: &mut BootstrapSnapshot<S>) {
        let scope = self.scope;
        snapshot.daemons.retain(|daemon| scope.allows(daemon.id));
        snapshot
            .workspaces
            .retain(|workspace| scope.allows(workspace.daemon_id));
        let workspaces = snapshot
            .workspaces
            .iter()
            .map(|workspace| workspace.id)
            .collect::<HashSet<_>>();
        snapshot
            .tabs
            .retain(|tab| workspaces.contains(&tab.workspace_id));
        snapshot
            .workspace_index
            .workspace_ids
            .retain(|id| workspaces.contains(id));
        let panes = snapshot
            .tabs
            .iter()
            .flat_map(|tab| tab.panes.keys().copied())
            .collect::<HashSet<_>>();
        snapshot
            .agent_statuses
            .retain(|status| panes.contains(&status.pane_id));
        snapshot
            .terminal_commands
            .retain(|entry| scope.allows(entry.daemon_id));
        snapshot
            .terminal_directories
            .retain(|entry| scope.allows(entry.daemon_id));
        snapshot
            .host_agents
            .retain(|entry| scope.allows(entry.daemon_id));
        snapshot
            .host_jobs
            .retain(|entry| scope.allows(entry.daemon_id));
    }

    /// The batch without the changes of other Daemons. It keeps its sequence even when nothing
    /// is left, so the client sees no gap and does not fetch a snapshot again.
    pub async fn batch(&self, mut batch: ChangeBatch) -> AppResult<ChangeBatch> {
        let stored: Option<String> =
            sqlx::query_scalar("SELECT change_daemons FROM change_log WHERE sequence = ?")
                .bind(i64::try_from(batch.sequence.get()).unwrap_or(i64::MAX))
                .fetch_optional(self.pool)
                .await?
                .flatten();
        // Batches written before the column, or already pruned, belong to no Daemon.
        let owners: Vec<Option<DaemonId>> = match stored {
            Some(value) => serde_json::from_str(&value)
                .map_err(|error| AppError::internal(format!("stored change Daemons: {error}")))?,
            None => Vec::new(),
        };
        let visible = self.visible_workspaces().await?;
        let changes = std::mem::take(&mut batch.changes);
        for (index, change) in changes.into_iter().enumerate() {
            let owner = owners.get(index).copied().flatten();
            match change {
                AggregateChange::Replace {
                    aggregate: AggregateRef::WorkspaceIndex,
                    revision,
                    value: AggregateValue::WorkspaceIndex { mut value },
                } => {
                    value.workspace_ids.retain(|id| visible.contains(id));
                    batch.changes.push(AggregateChange::Replace {
                        aggregate: AggregateRef::WorkspaceIndex,
                        revision,
                        value: AggregateValue::WorkspaceIndex { value },
                    });
                }
                AggregateChange::Delete {
                    aggregate: AggregateRef::WorkspaceIndex,
                    ..
                } => batch.changes.push(change),
                change if owner.is_some_and(|owner| self.scope.allows(owner)) => {
                    batch.changes.push(change)
                }
                _ => {}
            }
        }
        Ok(batch)
    }

    /// The message as this session may see it, or `None`.
    pub async fn message(&self, message: ServerMessage) -> AppResult<Option<ServerMessage>> {
        Ok(match message {
            ServerMessage::ChangeBatch { batch } => Some(ServerMessage::ChangeBatch {
                batch: self.batch(batch).await?,
            }),
            ServerMessage::DaemonStatus { daemon_id, .. }
            | ServerMessage::HostKeysChanged { daemon_id }
            | ServerMessage::HostJobsSummary { daemon_id, .. }
            | ServerMessage::VersionsChanged {
                daemon_id: Some(daemon_id),
            } => self.scope.allows(daemon_id).then_some(message),
            ServerMessage::AgentStatus { mut status } => {
                if !self.pane_visible(status.pane_id).await? {
                    return Ok(None);
                }
                self.personalize(std::slice::from_mut(&mut status)).await?;
                Some(ServerMessage::AgentStatus { status })
            }
            ServerMessage::AgentStatuses { statuses } if statuses.is_empty() => {
                Some(ServerMessage::AgentStatuses { statuses })
            }
            ServerMessage::AgentStatuses { statuses } => {
                let ids = statuses.iter().map(|s| s.pane_id).collect::<Vec<_>>();
                let allowed = sqlx::query_scalar::<_, String>(
                    "SELECT p.id FROM panes p JOIN tabs t ON t.id = p.tab_id
                     JOIN workspaces w ON w.id = t.workspace_id
                     WHERE p.id IN (SELECT value FROM json_each(?))
                       AND w.daemon_id IN (SELECT value FROM json_each(?))",
                )
                .bind(serde_json::to_string(&ids).expect("Pane ids serialize"))
                .bind(serde_json::to_string(self.scope.daemons()).expect("Daemon ids serialize"))
                .fetch_all(self.pool)
                .await?
                .into_iter()
                .collect::<HashSet<_>>();
                let mut statuses: Vec<_> = statuses
                    .into_iter()
                    .filter(|s| allowed.contains(&s.pane_id.to_string()))
                    .collect();
                self.personalize(&mut statuses).await?;
                Some(ServerMessage::AgentStatuses { statuses })
            }
            other => Some(other),
        })
    }

    pub async fn personalize(
        &self,
        statuses: &mut [stoa_protocol::AgentPaneStatus],
    ) -> AppResult<()> {
        let panes: Vec<_> = statuses.iter().map(|s| s.pane_id).collect();
        let rows = sqlx::query(
            "SELECT
            (SELECT MAX(id) FROM notification_receipts WHERE bundle_id=?1 AND pane_id=p.value AND read_at IS NULL) AS cursor,
            (SELECT MIN(r.bundle_id!=?1 OR r.read_at IS NOT NULL) FROM notification_receipts r
             JOIN agent_outcomes o USING(pane_id,event_key)
             WHERE r.pane_id=p.value AND r.outcome) AS outcome_read,
            (SELECT MIN(r.read_at IS NOT NULL OR r.id IS NULL)
             FROM agent_completion_events e JOIN agent_outcomes o ON o.pane_id=e.pane_id
             LEFT JOIN notification_receipts r ON r.pane_id=e.pane_id AND r.event_key=e.event_key AND r.bundle_id=?1 AND NOT r.outcome
             WHERE e.pane_id=p.value AND e.has_attention AND e.event_key NOT LIKE 'question:%'
               AND (e.event_key=o.event_key OR e.turn_id=o.turn_id OR e.created_at>=o.updated_at)) AS personal_read
            FROM json_each(?2) p ORDER BY p.key",
        )
        .bind(self.bundle.to_string())
        .bind(serde_json::to_string(&panes).expect("pane ids serialize"))
        .fetch_all(self.pool)
        .await?;
        for (status, row) in statuses.iter_mut().zip(rows) {
            status.notification_cursor = row.try_get("cursor")?;
            if status.completion_key.is_some() {
                let outcome: Option<bool> = row.try_get("outcome_read")?;
                let events: Option<bool> = row.try_get("personal_read")?;
                if outcome.is_some() || events.is_some() {
                    status.read = outcome.unwrap_or(true) && events.unwrap_or(true);
                }
            }
        }
        Ok(())
    }

    async fn pane_visible(&self, pane_id: PaneId) -> AppResult<bool> {
        match crate::panes::pane_daemon(self.pool, pane_id).await {
            Ok(daemon_id) => Ok(self.scope.allows(daemon_id)),
            Err(AppError::NotFound) => Ok(false),
            Err(error) => Err(error),
        }
    }

    async fn visible_workspaces(&self) -> AppResult<HashSet<WorkspaceId>> {
        let mut visible = HashSet::new();
        for row in sqlx::query(
            "SELECT w.id, w.daemon_id FROM workspaces w
             JOIN daemons d ON d.id = w.daemon_id",
        )
        .fetch_all(self.pool)
        .await?
        {
            let daemon = row
                .try_get::<String, _>("daemon_id")?
                .parse()
                .map_err(|_| AppError::internal("Workspace Daemon"))?;
            if self.scope.allows(daemon) {
                visible.insert(
                    row.try_get::<String, _>("id")?
                        .parse()
                        .map_err(|_| AppError::internal("Workspace ID"))?,
                );
            }
        }
        Ok(visible)
    }

    /// Fails as Not Found when a device's command names a Workspace, Tab, Pane, Host or closed
    /// item of another Daemon.
    pub async fn require_command(&self, command: &MutationCommand) -> AppResult<()> {
        let value = serde_json::to_value(command)
            .map_err(|error| AppError::internal(format!("command: {error}")))?;
        let mut ids = HashSet::new();
        collect_ids(&value, &mut ids);
        for id in ids {
            let owners = sqlx::query(OWNER_OF_ID)
                .bind(id.to_string())
                .fetch_all(self.pool)
                .await?;
            for row in owners {
                let daemon = row
                    .try_get::<String, _>("daemon_id")?
                    .parse()
                    .map_err(|_| AppError::internal("owner Daemon"))?;
                if !self.scope.allows(daemon) {
                    return Err(AppError::NotFound);
                }
            }
        }
        Ok(())
    }

    /// A device moves a Workspace among the Workspaces it sees; place it before the one that
    /// follows it there in the Server's full order, so other Workspaces keep their places.
    pub async fn reorder_position(
        &self,
        workspace_id: WorkspaceId,
        position: u32,
    ) -> AppResult<u32> {
        let full = crate::state::workspace_order(self.pool).await?;
        let visible = self.visible_workspaces().await?;
        let others = full
            .iter()
            .copied()
            .filter(|id| *id != workspace_id)
            .collect::<Vec<_>>();
        let seen = others
            .iter()
            .copied()
            .filter(|id| visible.contains(id))
            .collect::<Vec<_>>();
        let target = match seen.get(position as usize) {
            Some(anchor) => others.iter().position(|id| id == anchor),
            None => seen
                .last()
                .and_then(|last| others.iter().position(|id| id == last))
                .map(|index| index + 1),
        }
        .unwrap_or(0);
        u32::try_from(target).map_err(|_| AppError::internal("Workspace position"))
    }
}

/// Every Daemon that owns the thing with ID `?1`: the Host itself, or the Host of a Workspace,
/// Tab, Pane or closed item.
const OWNER_OF_ID: &str = "SELECT d.id AS daemon_id
 FROM daemons d JOIN (
    SELECT id AS daemon_id FROM daemons WHERE id = ?1
    UNION ALL SELECT daemon_id FROM workspaces WHERE id = ?1
    UNION ALL SELECT w.daemon_id FROM tabs t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?1
    UNION ALL SELECT w.daemon_id FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id WHERE p.id = ?1
    UNION ALL SELECT daemon_id FROM closed_items WHERE id = ?1
 ) owned ON owned.daemon_id = d.id";

/// Every UUID string anywhere in a command, keys and nested values included.
fn collect_ids(value: &serde_json::Value, ids: &mut HashSet<uuid::Uuid>) {
    match value {
        serde_json::Value::String(text) => {
            if let Ok(id) = text.parse() {
                ids.insert(id);
            }
        }
        serde_json::Value::Array(values) => {
            for value in values {
                collect_ids(value, ids);
            }
        }
        serde_json::Value::Object(map) => {
            for (key, value) in map {
                if let Ok(id) = key.parse() {
                    ids.insert(id);
                }
                collect_ids(value, ids);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod status_tests {
    use super::*;
    use crate::tests::harness::{add_agent_pane, add_workspace, agent_pane};
    use stoa_protocol::{AgentNotificationMode, AgentPaneStatus, AgentTurnState};

    #[tokio::test]
    async fn status_list_keeps_visible_panes_in_order_and_omits_missing_ones() {
        let (pool, _, host, first) = agent_pane().await;
        let (_, _, second) = add_workspace(&pool, host, "next").await;
        let (_, other) = add_agent_pane(&pool).await;
        let statuses = [second, other, PaneId::new(), first]
            .map(|pane_id| AgentPaneStatus {
                notification_cursor: None,
                pane_id,
                state: AgentTurnState::Running,
                pending_question: false,
                running_since: None,
                pending_question_since: None,
                completion_key: None,
                completion_turn_id: None,
                completed_at: None,
                read: false,
                handled: false,
                notifications: AgentNotificationMode::All,
                background_tasks: vec![],
                host_update: None,
            })
            .to_vec();
        let scope = Scope::new([host].into());
        let Some(ServerMessage::AgentStatuses { statuses }) =
            View::new(&pool, &scope, uuid::Uuid::nil())
                .message(ServerMessage::AgentStatuses { statuses })
                .await
                .unwrap()
        else {
            panic!("missing status list")
        };
        assert_eq!(
            statuses.into_iter().map(|s| s.pane_id).collect::<Vec<_>>(),
            [second, first]
        );
    }
}
