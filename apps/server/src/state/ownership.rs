//! The Daemon each change of a batch belongs to, so a device gets only its Daemons' changes, live
//! and in replay.

use std::collections::HashMap;

use sqlx::{Row, SqliteConnection};
use stoa_domain::{DaemonId, TabId, WorkspaceId};
use stoa_protocol::{AggregateChange, AggregateRef, AggregateValue};

use crate::error::{AppError, AppResult};

/// Every Workspace's Daemon and every Tab's Workspace as they stood before a command ran, so
/// the changes that delete them can still be placed.
pub(super) struct Owners {
    workspaces: HashMap<WorkspaceId, DaemonId>,
    tabs: HashMap<TabId, WorkspaceId>,
}

impl Owners {
    pub(super) async fn load(connection: &mut SqliteConnection) -> AppResult<Self> {
        let workspaces = sqlx::query("SELECT id, daemon_id FROM workspaces")
            .fetch_all(&mut *connection)
            .await?
            .iter()
            .map(|row| {
                Ok((
                    WorkspaceId::from_uuid(parse(&row.try_get::<String, _>("id")?)?),
                    DaemonId::from_uuid(parse(&row.try_get::<String, _>("daemon_id")?)?),
                ))
            })
            .collect::<AppResult<_>>()?;
        let tabs = sqlx::query("SELECT id, workspace_id FROM tabs")
            .fetch_all(&mut *connection)
            .await?
            .iter()
            .map(|row| {
                Ok((
                    TabId::from_uuid(parse(&row.try_get::<String, _>("id")?)?),
                    WorkspaceId::from_uuid(parse(&row.try_get::<String, _>("workspace_id")?)?),
                ))
            })
            .collect::<AppResult<_>>()?;
        Ok(Self { workspaces, tabs })
    }

    /// The Daemon of each change, in order; `None` for the Workspace index, which no Daemon owns.
    pub(super) fn of(&self, changes: &[AggregateChange]) -> Vec<Option<DaemonId>> {
        let mut workspaces = self.workspaces.clone();
        let mut tabs = self.tabs.clone();
        for change in changes {
            if let AggregateChange::Replace { value, .. } = change {
                match value {
                    AggregateValue::Workspace { value } => {
                        workspaces.insert(value.id, value.daemon_id);
                    }
                    AggregateValue::Tab { value } => {
                        tabs.insert(value.id, value.workspace_id);
                    }
                    _ => {}
                }
            }
        }
        let workspace_daemon = |id: &WorkspaceId| workspaces.get(id).copied();
        changes
            .iter()
            .map(|change| {
                let aggregate = match change {
                    AggregateChange::Replace { aggregate, .. }
                    | AggregateChange::Delete { aggregate, .. } => aggregate,
                };
                match aggregate {
                    AggregateRef::WorkspaceIndex => None,
                    AggregateRef::Daemon { id } => Some(*id),
                    AggregateRef::Workspace { id } => workspace_daemon(id),
                    AggregateRef::Tab { id } => tabs.get(id).and_then(workspace_daemon),
                }
            })
            .collect()
    }
}

fn parse(value: &str) -> AppResult<uuid::Uuid> {
    value
        .parse()
        .map_err(|error| AppError::internal(format!("stored aggregate ID: {error}")))
}

#[cfg(test)]
mod tests {
    use crate::tests::harness::{
        LiveServer, add_device, add_host, add_key, add_workspace, database, get, hello,
        mutate_layout, receive_server, receive_welcome, response_json, seal, stored_request,
    };
    use futures_util::SinkExt;
    use stoa_protocol::{MutationReceipt, ServerMessage, StoredBootstrap, StoredNameCommand};
    use tower::ServiceExt;

    #[tokio::test]
    async fn a_deleted_workspace_and_its_tab_do_not_leak_across_a_snapshot_boundary() {
        let pool = database().await;
        let daemon = add_host(&pool).await;
        let other = add_host(&pool).await;
        add_key(&pool, daemon).await;
        let (workspace, tab, _) = add_workspace(&pool, daemon, "Private").await;
        let (unrelated, _, _) = add_workspace(&pool, other, "Other").await;
        let owner = add_device(&pool, "owner", &[daemon]).await;
        let stranger = add_device(&pool, "stranger", &[other]).await;
        let server = LiveServer::start(pool.clone()).await;
        let mut socket = server.client("stranger").await;
        let before = crate::state::latest_sequence(&pool).await.unwrap();
        socket.send(hello(before)).await.unwrap();
        receive_welcome(&mut socket).await;
        for command in [
            StoredNameCommand::WorkspaceRename {
                workspace_id: workspace,
                name: Some(seal("workspace.name", "Private rename")),
            },
            StoredNameCommand::WorkspaceDelete {
                workspace_id: workspace,
                summary: seal("closed.summary", "Private rename"),
                contexts: Default::default(),
            },
        ] {
            let MutationReceipt::Applied { sequence, .. } =
                mutate_layout(&server.state, stored_request(command))
                    .await
                    .unwrap()
            else {
                unreachable!()
            };
            assert_eq!(
                receive_server(&mut socket).await,
                ServerMessage::SnapshotRequired { sequence }
            );
            let scoped: StoredBootstrap = response_json(
                server
                    .app()
                    .oneshot(get("/api/bootstrap", Some(&stranger)))
                    .await
                    .unwrap(),
            )
            .await;
            assert_eq!(scoped.sequence, sequence);
            assert_eq!(scoped.workspace_index.workspace_ids, [unrelated]);
            assert!(
                scoped
                    .tabs
                    .iter()
                    .all(|entry| entry.id != tab && entry.workspace_id == unrelated)
            );
        }
        let scoped: StoredBootstrap = response_json(
            server
                .app()
                .oneshot(get("/api/bootstrap", Some(&owner)))
                .await
                .unwrap(),
        )
        .await;
        assert!(scoped.workspace_index.workspace_ids.is_empty());
        assert!(scoped.tabs.is_empty());
        assert!(
            crate::state::replay_after(&pool, before)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
