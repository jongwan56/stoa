//! This Host's closed items, which the Server keeps (`docs/architecture/closed-items.md`), for
//! finding and reopening them from the Host.
use super::*;
use stoa_protocol::{DaemonClosedItem, DaemonClosedItemRestoreRequest};

impl AgentManager {
    /// This Host's closed items, newest first, each with the agent sessions it held. The
    /// conversations of those sessions the Daemon keeps no copy of yet start being read for later
    /// searches.
    pub(crate) async fn closed_items(self: &Arc<Self>) -> DaemonResult<Vec<DaemonClosedItem>> {
        let items = self
            .api
            .closed_items(self.daemon_id, &self.credential)
            .await?;
        let items = items
            .into_iter()
            .filter_map(|stored| self.open_closed_item(stored))
            .collect::<Vec<_>>();
        Arc::clone(self).keep_closed_sessions(
            items
                .iter()
                .flat_map(|item| item.sessions.iter().cloned())
                .collect(),
        );
        Ok(items)
    }

    fn open_closed_item(
        &self,
        stored: stoa_protocol::StoredDaemonClosedItem,
    ) -> Option<DaemonClosedItem> {
        let mut item = match self
            .open_stored::<stoa_protocol::ClosedItemSummary>("closed.summary", &stored.item.summary)
        {
            Ok(item) => item,
            Err(_) => {
                tracing::warn!(closed_item_id = %stored.item.id, "Could not open closed item summary");
                return None;
            }
        };
        item.id = stored.item.id;
        item.daemon_id = stored.item.daemon_id;
        item.closed_at = stored.item.closed_at;
        item.kind = stored.item.kind;
        item.pane_count = stored.item.pane_count;
        let sessions = stored
            .layout
            .tabs
            .into_iter()
            .flat_map(|tab| tab.panes)
            .filter_map(|pane| match self.open_pane(pane.content) {
                Ok(stoa_domain::PaneContent::RootAgent {
                    provider,
                    provider_session_id: Some(session_id),
                    ..
                }) => Some(stoa_protocol::AgentSessionRef {
                    provider,
                    session_id,
                }),
                Ok(_) => None,
                Err(_) => {
                    tracing::warn!(closed_item_id = %item.id, "Could not open closed Pane");
                    None
                }
            })
            .collect();
        Some(DaemonClosedItem { item, sessions })
    }

    /// Reopens one of this Host's closed items where it was, and names its Panes as they are open
    /// now.
    pub(crate) async fn restore_closed_item(&self, id: Uuid) -> DaemonResult<Vec<PaneId>> {
        Ok(self
            .api
            .restore_closed_item(
                self.daemon_id,
                &self.credential,
                id,
                &DaemonClosedItemRestoreRequest {
                    operation_id: Uuid::now_v7(),
                },
            )
            .await?
            .pane_ids)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_protocol::{
        ClosedItemKind, ClosedItemSummary, StoredClosedItem, StoredClosedSnapshot,
        StoredDaemonClosedItem,
    };

    #[tokio::test]
    async fn a_closed_summary_uses_server_time_and_rejects_only_its_own_bad_envelope() {
        let manager = crate::agent::tests::test_manager().await;
        manager.set_fixture_host_key();
        let host = manager.daemon_id;
        let summary = ClosedItemSummary {
            id: String::new(),
            daemon_id: host,
            kind: ClosedItemKind::Workspace,
            name: "Closed".into(),
            workspace_name: "Closed".into(),
            host_name: None,
            tab_name: None,
            tab_count: 1,
            pane_count: 1,
            pane: None,
            description: None,
            parts: Vec::new(),
            paths: Vec::new(),
            closed_at: String::new(),
        };
        let seal = |purpose| {
            crate::e2e::seal_value(&AgentManager::FIXTURE_HOST_KEY, host, 1, purpose, &summary)
                .unwrap()
        };
        let record = |sealed| StoredDaemonClosedItem {
            item: StoredClosedItem {
                id: "history".into(),
                daemon_id: host,
                kind: ClosedItemKind::Workspace,
                pane_count: 1,
                closed_at: "2026-12-03T02:00:00Z".into(),
                summary: sealed,
            },
            layout: StoredClosedSnapshot {
                daemon_id: host,
                origin: "fixture".into(),
                name: None,
                forked: false,
                tabs: Vec::new(),
                identity: stoa_protocol::StoredIdentity {
                    ai_title: None,
                    ai_description: None,
                    manual_title: None,
                    native_title: None,
                    native_title_named: false,
                },
            },
        };
        let items = [
            record(seal("workspace.name")),
            record(seal("closed.summary")),
        ]
        .into_iter()
        .filter_map(|stored| manager.open_closed_item(stored))
        .collect::<Vec<_>>();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].item.id, "history");
        assert_eq!(items[0].item.closed_at, "2026-12-03T02:00:00Z");
    }
}
