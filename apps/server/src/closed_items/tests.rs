use super::*;
use crate::tests::harness::{
    add_host, add_key, add_workspace as terminal_workspace, config_at, database, layout,
    mutate_layout, open, open_pane, replace_fixture_pane, seal, seal_pane, stored_request,
};
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use std::collections::BTreeMap;
use stoa_domain::{MutationId, Name, PaneContent};
use stoa_protocol::{
    AggregateRef, MutationReceipt, MutationRequest, RevisionPrecondition, Sealed, ServerMessage,
    StoredNameCommand,
};
use stoa_protocol::{MutationCommand, StoredClosedItem};

fn app(pool: &sqlx::SqlitePool) -> AppState {
    AppState::new(pool.clone(), config_at(crate::tests::harness::ORIGIN))
}

async fn apply(pool: &sqlx::SqlitePool, command: MutationCommand) -> MutationId {
    let state = app(pool);
    let command = match command {
        MutationCommand::TabConvertTerminalToRootAgent {
            pane_id,
            provider,
            provider_session_id,
            ..
        } => {
            let daemon = crate::panes::pane_daemon(pool, pane_id).await.unwrap();
            let _ = crate::agent_panes::create(
                State(state),
                Path(daemon),
                fixture_daemon(pool, daemon).await,
                Json(stoa_protocol::StoredAgentCreate {
                    operation_id: Uuid::now_v7(),
                    source_pane_id: pane_id,
                    retiring_tags: Vec::new(),
                    content: seal_pane(&PaneContent::RootAgent {
                        provider,
                        provider_session_id: Some(provider_session_id),
                        origin: None,
                    }),
                }),
            )
            .await
            .unwrap();
            return MutationId::new();
        }
        MutationCommand::TabConvertTerminalToGit { pane_id, path, .. } => {
            let daemon = crate::panes::pane_daemon(pool, pane_id).await.unwrap();
            let _ = crate::git::create(
                State(state),
                Path(daemon),
                fixture_daemon(pool, daemon).await,
                Json(stoa_protocol::StoredGitPaneCreate {
                    operation_id: Uuid::now_v7(),
                    source_pane_id: pane_id,
                    content: seal_pane(&PaneContent::Git { path }),
                    title: seal("identity.aiTitle", "Git"),
                    default_tab_name: None,
                }),
            )
            .await
            .unwrap();
            return MutationId::new();
        }
        MutationCommand::TabAddSubagentProjection {
            parent_pane_id,
            pane_id,
            provider,
            provider_subagent_id,
            ..
        } => {
            let daemon = crate::panes::pane_daemon(pool, parent_pane_id)
                .await
                .unwrap();
            let _ = crate::agent_panes::create_projection(
                State(state),
                Path(daemon),
                fixture_daemon(pool, daemon).await,
                Json(stoa_protocol::StoredSubagentCreate {
                    operation_id: Uuid::now_v7(),
                    parent_pane_id,
                    pane_id,
                    retiring_tags: Vec::new(),
                    content: seal_pane(&PaneContent::SubagentProjection {
                        parent_pane_id,
                        provider,
                        provider_subagent_id,
                    }),
                }),
            )
            .await
            .unwrap();
            return MutationId::new();
        }
        MutationCommand::TabSplitPane {
            tab_id,
            pane_id,
            new_pane_id,
            axis,
            ratio,
            content: stoa_protocol::PaneCreateContent::Terminal,
        } => StoredNameCommand::TabSplitPane {
            tab_id,
            pane_id,
            new_pane_id,
            axis,
            ratio,
            content: seal_pane(&PaneContent::Terminal),
        },
        MutationCommand::TabCreate {
            workspace_id,
            tab_id,
            pane_id,
            source_pane_id,
            name,
            content: stoa_protocol::PaneCreateContent::Terminal,
        } => StoredNameCommand::TabCreate {
            content: seal_pane(&PaneContent::Terminal),
            workspace_id,
            tab_id,
            pane_id,
            source_pane_id,
            name: (name.as_str() != "Terminal").then(|| seal("tab.name", name.as_str())),
        },
        MutationCommand::TabMovePaneToNewTab {
            workspace_id,
            source_tab_id,
            pane_id,
            tab_id,
            name,
        } => StoredNameCommand::TabMovePaneToNewTab {
            workspace_id,
            source_tab_id,
            pane_id,
            tab_id,
            name: Some(seal("tab.name", name.as_str())),
        },
        MutationCommand::WorkspaceDelete { workspace_id } => StoredNameCommand::WorkspaceDelete {
            workspace_id,
            summary: closed_summary(),
            contexts: BTreeMap::new(),
        },
        MutationCommand::TabDelete { tab_id } => StoredNameCommand::TabDelete {
            tab_id,
            summary: closed_summary(),
            contexts: BTreeMap::new(),
        },
        MutationCommand::TabClosePane { tab_id, pane_id } => StoredNameCommand::TabClosePane {
            tab_id,
            pane_id,
            summary: closed_summary(),
            contexts: BTreeMap::new(),
        },
        MutationCommand::TabReplaceRootAgentWithDraft {
            tab_id,
            pane_id,
            new_pane_id,
            cwd,
            target,
        } => StoredNameCommand::TabReplaceRootAgentWithDraft {
            tab_id,
            pane_id,
            new_pane_id,
            content: seal_pane(&PaneContent::Work {
                source_pane_id: new_pane_id,
                provider: "claude".into(),
                cwd,
                target,
            }),
            summary: closed_summary(),
            contexts: BTreeMap::new(),
        },
        MutationCommand::ClosedItemRestore { closed_item_id } => {
            StoredNameCommand::ClosedItemRestore { closed_item_id }
        }
        other => panic!("unsupported close fixture operation: {other:?}"),
    };
    submit(&state, stored_request(command)).await
}

async fn submit(state: &AppState, request: MutationRequest<StoredNameCommand>) -> MutationId {
    let id = request.mutation_id;
    let receipt = mutate_layout(state, request).await.unwrap();
    assert!(
        matches!(receipt, MutationReceipt::Applied { .. }),
        "{receipt:?}"
    );
    id
}

async fn fixture_daemon(pool: &sqlx::SqlitePool, daemon: DaemonId) -> HeaderMap {
    sqlx::query("UPDATE daemons SET credential_hash = ? WHERE id = ?")
        .bind(crate::crypto::token_hash("closed-fixture-daemon"))
        .bind(daemon.to_string())
        .execute(pool)
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        "Bearer closed-fixture-daemon".parse().unwrap(),
    );
    headers
}

async fn add_workspace(
    pool: &sqlx::SqlitePool,
    daemon: DaemonId,
    name: &str,
) -> (WorkspaceId, TabId, PaneId) {
    let parts = terminal_workspace(pool, daemon, name).await;
    sqlx::query("UPDATE workspaces SET sealed_name = ? WHERE id = ?")
        .bind(seal("workspace.name", name).as_str())
        .bind(parts.0.to_string())
        .execute(pool)
        .await
        .unwrap();
    parts
}

async fn workspace(pool: &sqlx::SqlitePool) -> (DaemonId, WorkspaceId, TabId, PaneId) {
    let daemon = add_host(pool).await;
    add_key(pool, daemon).await;
    let (workspace, tab, pane) = add_workspace(pool, daemon, "Work").await;
    (daemon, workspace, tab, pane)
}

#[derive(Debug)]
struct Snapshot {
    workspaces: Vec<stoa_protocol::StoredWorkspace>,
    tabs: Vec<stoa_domain::Tab>,
}

async fn snapshot(pool: &sqlx::SqlitePool) -> Snapshot {
    let layout = layout(pool).await;
    let tabs = layout
        .tabs
        .into_iter()
        .map(|tab| stoa_domain::Tab {
            forked: tab.forked,
            id: tab.id,
            workspace_id: tab.workspace_id,
            revision: tab.revision,
            layout: tab.layout,
            name: Name::new(
                tab.name
                    .as_ref()
                    .map(|name| open::<String>(name, "tab.name"))
                    .unwrap_or_else(|| "Terminal".into()),
            )
            .unwrap(),
            panes: tab
                .panes
                .into_iter()
                .map(|(id, pane)| {
                    (
                        id,
                        stoa_domain::Pane {
                            id,
                            content: open_pane(&pane.content),
                        },
                    )
                })
                .collect(),
        })
        .collect();
    Snapshot {
        workspaces: layout.workspaces,
        tabs,
    }
}

/// A sealed summary as a client would send it. The Server stores it without opening it.
fn closed_summary() -> Sealed {
    seal("closed.summary", "Closed")
}

/// The rows the closed-item list gives a device allowed `daemon`, newest first.
async fn listed(pool: &sqlx::SqlitePool, daemon: DaemonId) -> Vec<StoredClosedItem> {
    use tower::ServiceExt;
    let token = Uuid::now_v7().to_string();
    let cookie = crate::tests::harness::add_device(pool, &token, &[daemon]).await;
    let response = crate::router(app(pool))
        .oneshot(crate::tests::harness::get(
            "/api/closed-items",
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    crate::tests::harness::response_json(response).await
}

async fn history_count(pool: &sqlx::SqlitePool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM closed_items")
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn workspace_close_is_one_compact_record_and_restore_has_fresh_runtime_ids() {
    let pool = database().await;
    let (_, workspace, tab, pane) = workspace(&pool).await;
    let second = PaneId::new();
    apply(
        &pool,
        MutationCommand::TabSplitPane {
            tab_id: tab,
            pane_id: pane,
            new_pane_id: second,
            axis: SplitAxis::Vertical,
            ratio: 2700,
            content: stoa_protocol::PaneCreateContent::Terminal,
        },
    )
    .await;
    apply(
        &pool,
        MutationCommand::TabConvertTerminalToGit {
            tab_id: tab,
            pane_id: second,
            path: "/repo".into(),
        },
    )
    .await;
    sqlx::query("UPDATE panes SET sealed_manual_title = ?, sealed_recovery_cwd = ? WHERE id = ?")
        .bind(seal("identity.manualTitle", "Repository").as_str())
        .bind(seal("pane.recoveryCwd", "/last/path").as_str())
        .bind(pane.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let closed = apply(
        &pool,
        MutationCommand::WorkspaceDelete {
            workspace_id: workspace,
        },
    )
    .await;
    assert_eq!(history_count(&pool).await, 1);
    assert!(snapshot(&pool).await.workspaces.is_empty());
    let json: String = sqlx::query_scalar("SELECT sealed_snapshot_json FROM closed_items")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!json.contains("layout"));
    assert!(!json.contains("2700"));
    assert!(!json.contains("/repo"));
    let archived: stoa_protocol::StoredClosedSnapshot = serde_json::from_str(&json).unwrap();
    let git = archived.tabs[0]
        .panes
        .iter()
        .find(|pane| pane.origin == second.to_string())
        .unwrap();
    assert_eq!(
        open_pane(&git.content),
        PaneContent::Git {
            path: "/repo".into()
        }
    );
    let restore = stored_request(StoredNameCommand::ClosedItemRestore {
        closed_item_id: closed.as_uuid(),
    });
    let state = app(&pool);
    submit(&state, restore.clone()).await;
    assert!(matches!(
        mutate_layout(&state, restore).await.unwrap(),
        MutationReceipt::Duplicate { .. }
    ));
    let restored = snapshot(&pool).await;
    assert_eq!(restored.tabs.len(), 1);
    assert_eq!(restored.tabs[0].panes.len(), 2);
    assert_ne!(restored.workspaces[0].id, workspace);
    assert_ne!(restored.tabs[0].id, tab);
    assert!(!restored.tabs[0].panes.contains_key(&pane));
    assert!(!restored.tabs[0].panes.contains_key(&second));
    let title: String =
        sqlx::query_scalar("SELECT sealed_manual_title FROM panes WHERE recovery_origin = ?")
            .bind(pane.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        open::<String>(&title.try_into().unwrap(), "identity.manualTitle"),
        "Repository"
    );
    let cwd: String =
        sqlx::query_scalar("SELECT sealed_recovery_cwd FROM panes WHERE recovery_origin = ?")
            .bind(pane.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        open::<String>(&cwd.try_into().unwrap(), "pane.recoveryCwd"),
        "/last/path"
    );
    assert_eq!(history_count(&pool).await, 0);
}

#[tokio::test]
async fn last_pane_restores_parent_chain_and_independent_closes_rejoin_it() {
    let pool = database().await;
    let (_, workspace, tab, pane) = workspace(&pool).await;
    let sibling = PaneId::new();
    apply(
        &pool,
        MutationCommand::TabSplitPane {
            tab_id: tab,
            pane_id: pane,
            new_pane_id: sibling,
            axis: SplitAxis::Horizontal,
            ratio: 5000,
            content: stoa_protocol::PaneCreateContent::Terminal,
        },
    )
    .await;
    let first = apply(
        &pool,
        MutationCommand::TabClosePane {
            tab_id: tab,
            pane_id: pane,
        },
    )
    .await;
    let last = apply(
        &pool,
        MutationCommand::TabClosePane {
            tab_id: tab,
            pane_id: sibling,
        },
    )
    .await;
    assert!(snapshot(&pool).await.workspaces.is_empty());
    assert_eq!(history_count(&pool).await, 2);
    // Restore in the opposite order: the earlier pane creates the missing parents.
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: first.as_uuid(),
        },
    )
    .await;
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: last.as_uuid(),
        },
    )
    .await;
    let restored = snapshot(&pool).await;
    assert_eq!(restored.workspaces.len(), 1);
    assert_eq!(restored.tabs.len(), 1);
    assert_eq!(restored.tabs[0].panes.len(), 2);
    assert_ne!(restored.workspaces[0].id, workspace);
}

#[tokio::test]
async fn pane_restore_preserves_subsequent_layout_and_moved_panes() {
    let pool = database().await;
    let (_, workspace, tab, pane) = workspace(&pool).await;
    let sibling = PaneId::new();
    apply(
        &pool,
        MutationCommand::TabSplitPane {
            tab_id: tab,
            pane_id: pane,
            new_pane_id: sibling,
            axis: SplitAxis::Vertical,
            ratio: 3000,
            content: stoa_protocol::PaneCreateContent::Terminal,
        },
    )
    .await;
    let closed = apply(
        &pool,
        MutationCommand::TabClosePane {
            tab_id: tab,
            pane_id: pane,
        },
    )
    .await;
    let new_tab = TabId::new();
    apply(
        &pool,
        MutationCommand::TabMovePaneToNewTab {
            workspace_id: workspace,
            source_tab_id: tab,
            tab_id: new_tab,
            pane_id: sibling,
            name: Name::new("Moved").unwrap(),
        },
    )
    .await;
    assert_eq!(history_count(&pool).await, 1, "moving is not closing");
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: closed.as_uuid(),
        },
    )
    .await;
    let restored = snapshot(&pool).await;
    assert_eq!(restored.tabs.len(), 2);
    assert!(
        restored
            .tabs
            .iter()
            .find(|tab| tab.id == new_tab)
            .unwrap()
            .panes
            .contains_key(&sibling)
    );
}

#[tokio::test]
async fn root_and_projection_restore_together_with_remapped_parent_and_session() {
    let pool = database().await;
    let (_, _, tab, root) = workspace(&pool).await;
    apply(
        &pool,
        MutationCommand::TabConvertTerminalToRootAgent {
            tab_id: tab,
            pane_id: root,
            provider: "codex".into(),
            provider_session_id: "saved-session".into(),
        },
    )
    .await;
    let child = PaneId::new();
    apply(
        &pool,
        MutationCommand::TabAddSubagentProjection {
            tab_id: tab,
            parent_pane_id: root,
            pane_id: child,
            provider: "codex".into(),
            provider_subagent_id: "saved-subagent".into(),
        },
    )
    .await;
    let closed = apply(
        &pool,
        MutationCommand::TabClosePane {
            tab_id: tab,
            pane_id: root,
        },
    )
    .await;
    assert_eq!(history_count(&pool).await, 1);
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: closed.as_uuid(),
        },
    )
    .await;
    let restored = snapshot(&pool).await;
    let tab = &restored.tabs[0];
    tab.validate().unwrap();
    let restored_root = tab
        .panes
        .values()
        .find(|p| matches!(p.content, PaneContent::RootAgent { .. }))
        .unwrap();
    assert!(
        matches!(&restored_root.content, PaneContent::RootAgent { provider_session_id: Some(session), .. } if session == "saved-session")
    );
    assert!(tab.panes.values().any(|p| matches!(p.content, PaneContent::SubagentProjection { parent_pane_id, .. } if parent_pane_id == restored_root.id)));
}

#[tokio::test]
async fn a_cleared_root_agent_restores_beside_the_draft_that_took_its_place() {
    let pool = database().await;
    let (_, _, tab, root) = workspace(&pool).await;
    let (child, draft) = (PaneId::new(), PaneId::new());
    for command in [
        MutationCommand::TabConvertTerminalToRootAgent {
            tab_id: tab,
            pane_id: root,
            provider: "claude".into(),
            provider_session_id: "saved-session".into(),
        },
        MutationCommand::TabAddSubagentProjection {
            tab_id: tab,
            parent_pane_id: root,
            pane_id: child,
            provider: "claude".into(),
            provider_subagent_id: "saved-subagent".into(),
        },
    ] {
        apply(&pool, command).await;
    }
    let cleared = apply(
        &pool,
        MutationCommand::TabReplaceRootAgentWithDraft {
            tab_id: tab,
            pane_id: root,
            new_pane_id: draft,
            cwd: "/repo".into(),
            target: serde_json::json!({"kind": "draft", "draftId": "fresh", "attachments": []}),
        },
    )
    .await;
    assert_eq!(history_count(&pool).await, 1);
    let panes = snapshot(&pool).await.tabs[0].panes.clone();
    assert_eq!(panes.keys().copied().collect::<Vec<_>>(), vec![draft]);
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: cleared.as_uuid(),
        },
    )
    .await;
    let restored = snapshot(&pool).await;
    let tab = &restored.tabs[0];
    tab.validate().unwrap();
    assert_eq!(tab.panes.len(), 3);
    assert!(tab.panes.contains_key(&draft));
    let restored_root = tab
        .panes
        .values()
        .find(|p| matches!(p.content, PaneContent::RootAgent { .. }))
        .unwrap();
    assert!(
        matches!(&restored_root.content, PaneContent::RootAgent { provider_session_id: Some(session), .. } if session == "saved-session")
    );
    assert!(tab.panes.values().any(|p| matches!(p.content, PaneContent::SubagentProjection { parent_pane_id, .. } if parent_pane_id == restored_root.id)));
}

#[tokio::test]
async fn projection_only_close_reuses_live_parent_or_restores_missing_parent_once() {
    let pool = database().await;
    let (_, workspace, tab, root) = workspace(&pool).await;
    apply(
        &pool,
        MutationCommand::TabConvertTerminalToRootAgent {
            tab_id: tab,
            pane_id: root,
            provider: "codex".into(),
            provider_session_id: "session".into(),
        },
    )
    .await;
    let child = PaneId::new();
    apply(
        &pool,
        MutationCommand::TabAddSubagentProjection {
            tab_id: tab,
            parent_pane_id: root,
            pane_id: child,
            provider: "codex".into(),
            provider_subagent_id: "sub".into(),
        },
    )
    .await;
    let child_closed = apply(
        &pool,
        MutationCommand::TabClosePane {
            tab_id: tab,
            pane_id: child,
        },
    )
    .await;
    let parent_closed = apply(
        &pool,
        MutationCommand::WorkspaceDelete {
            workspace_id: workspace,
        },
    )
    .await;
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: child_closed.as_uuid(),
        },
    )
    .await;
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: parent_closed.as_uuid(),
        },
    )
    .await;
    let restored = snapshot(&pool).await;
    assert_eq!(restored.tabs.len(), 1);
    assert_eq!(restored.tabs[0].panes.len(), 2);
    restored.tabs[0].validate().unwrap();
}

#[tokio::test]
async fn failed_close_or_restore_never_loses_history_or_creates_partial_parents() {
    let pool = database().await;
    let (daemon, workspace, tab, _) = workspace(&pool).await;
    let state = app(&pool);
    let mut close = stored_request(StoredNameCommand::TabDelete {
        tab_id: tab,
        summary: closed_summary(),
        contexts: BTreeMap::new(),
    });
    close.preconditions.push(RevisionPrecondition {
        aggregate: AggregateRef::Tab { id: tab },
        expected_revision: stoa_domain::Revision::new(999).unwrap(),
    });
    assert!(matches!(
        mutate_layout(&state, close).await.unwrap(),
        MutationReceipt::Conflict { .. }
    ));
    assert_eq!(history_count(&pool).await, 0);
    let closed = apply(
        &pool,
        MutationCommand::WorkspaceDelete {
            workspace_id: workspace,
        },
    )
    .await;
    sqlx::query("DELETE FROM daemons WHERE id = ?")
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        mutate_layout(
            &state,
            stored_request(StoredNameCommand::ClosedItemRestore {
                closed_item_id: closed.as_uuid()
            })
        )
        .await
        .is_err()
    );
    assert_eq!(history_count(&pool).await, 1);
    assert!(snapshot(&pool).await.workspaces.is_empty());
}

#[tokio::test]
async fn history_retains_the_most_recent_close_actions_up_to_the_limit() {
    let pool = database().await;
    let daemon = add_host(&pool).await;
    add_key(&pool, daemon).await;
    let mut first = None;
    for index in 0..=HISTORY_LIMIT {
        let (id, _, _) = add_workspace(&pool, daemon, &format!("Work {index}")).await;
        let closed = apply(&pool, MutationCommand::WorkspaceDelete { workspace_id: id }).await;
        if index == 0 {
            first = Some(closed);
        }
        if index == 1 {
            sqlx::query("UPDATE closed_items SET closed_at = '2000-01-01T00:00:00Z'")
                .execute(&pool)
                .await
                .unwrap();
        }
    }
    assert_eq!(history_count(&pool).await, HISTORY_LIMIT);
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM closed_items WHERE id = ?)")
        .bind(first.unwrap().to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!exists);
    let old: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM closed_items WHERE closed_at LIKE '2000%'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(old, 1, "old dates have no expiry");
}

#[tokio::test]
async fn restore_announces_saved_titles_after_the_snapshot_boundary() {
    let pool = database().await;
    let (_, workspace, _, pane) = workspace(&pool).await;
    sqlx::query("UPDATE panes SET sealed_manual_title = ? WHERE id = ?")
        .bind(seal("identity.manualTitle", "Repository").as_str())
        .bind(pane.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let state = app(&pool);
    let mut updates = state.hub.subscribe();
    let close = stored_request(StoredNameCommand::WorkspaceDelete {
        workspace_id: workspace,
        summary: closed_summary(),
        contexts: BTreeMap::new(),
    });
    let closed = close.mutation_id.as_uuid();
    submit(&state, close).await;
    submit(
        &state,
        stored_request(StoredNameCommand::ClosedItemRestore {
            closed_item_id: closed,
        }),
    )
    .await;
    let first = updates.try_recv().unwrap();
    let second = updates.try_recv().unwrap();
    assert!(matches!((first, second),
        (ServerMessage::SnapshotRequired { sequence: close }, ServerMessage::SnapshotRequired { sequence: restore })
            if restore.get() == close.get() + 1));
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::IdentitiesChanged
    );
    assert!(updates.try_recv().is_err());
    assert_eq!(
        titles(&pool, "panes", pane).await[1].as_deref(),
        Some("Repository")
    );
}

async fn titles(
    pool: &sqlx::SqlitePool,
    table: &str,
    origin: impl ToString,
) -> [Option<String>; 3] {
    let sql = match table {
        "workspaces" => {
            "SELECT sealed_name, sealed_manual_title, sealed_ai_title FROM workspaces WHERE recovery_origin = ?"
        }
        "tabs" => {
            "SELECT sealed_name, sealed_manual_title, sealed_ai_title FROM tabs WHERE recovery_origin = ?"
        }
        _ => {
            "SELECT NULL, sealed_manual_title, sealed_ai_title FROM panes WHERE recovery_origin = ?"
        }
    };
    let (name, manual, ai): (Option<String>, Option<String>, Option<String>) = sqlx::query_as(sql)
        .bind(origin.to_string())
        .fetch_one(pool)
        .await
        .unwrap();
    let decrypt = |value: Option<String>, purpose| {
        value.map(|value| open(&value.try_into().unwrap(), purpose))
    };
    [
        decrypt(
            name,
            if table == "workspaces" {
                "workspace.name"
            } else {
                "tab.name"
            },
        ),
        decrypt(manual, "identity.manualTitle"),
        decrypt(ai, "identity.aiTitle"),
    ]
}

#[tokio::test]
async fn restore_keeps_ai_and_default_titles_unpinned_and_manual_titles_pinned() {
    let pool = database().await;
    let (_, workspace, tab, pane) = workspace(&pool).await;
    let second = PaneId::new();
    apply(
        &pool,
        MutationCommand::TabSplitPane {
            tab_id: tab,
            pane_id: pane,
            new_pane_id: second,
            axis: SplitAxis::Vertical,
            ratio: 5000,
            content: stoa_protocol::PaneCreateContent::Terminal,
        },
    )
    .await;
    let (default_tab, default_pane) = (TabId::new(), PaneId::new());
    apply(
        &pool,
        MutationCommand::TabCreate {
            content: stoa_protocol::PaneCreateContent::Terminal,
            workspace_id: workspace,
            tab_id: default_tab,
            pane_id: default_pane,
            name: Name::new("Terminal").unwrap(),
            source_pane_id: None,
        },
    )
    .await;
    for (table, id, ai, manual) in [
        ("workspaces", workspace.to_string(), "Server work", None),
        ("tabs", tab.to_string(), "Login fixes", None),
        ("panes", pane.to_string(), "Cargo tests", None),
        ("panes", second.to_string(), "Shell", Some("Release")),
    ] {
        let sql = match table {
            "workspaces" => {
                "UPDATE workspaces SET sealed_ai_title = ?, sealed_manual_title = ? WHERE id = ?"
            }
            "tabs" => "UPDATE tabs SET sealed_ai_title = ?, sealed_manual_title = ? WHERE id = ?",
            _ => "UPDATE panes SET sealed_ai_title = ?, sealed_manual_title = ? WHERE id = ?",
        };
        sqlx::query(sql)
            .bind(seal("identity.aiTitle", ai).as_str())
            .bind(manual.map(|v| String::from(seal("identity.manualTitle", v))))
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    }
    let closed = apply(
        &pool,
        MutationCommand::WorkspaceDelete {
            workspace_id: workspace,
        },
    )
    .await;
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: closed.as_uuid(),
        },
    )
    .await;
    let some = |value: &str| Some(value.to_owned());
    assert_eq!(
        titles(&pool, "workspaces", workspace).await,
        [some("Work"), None, some("Server work")]
    );
    assert_eq!(
        titles(&pool, "tabs", tab).await,
        [None, None, some("Login fixes")]
    );
    assert_eq!(titles(&pool, "tabs", default_tab).await, [None, None, None]);
    assert_eq!(
        titles(&pool, "panes", pane).await,
        [None, None, some("Cargo tests")]
    );
    assert_eq!(
        titles(&pool, "panes", second).await,
        [None, some("Release"), some("Shell")]
    );
    assert_eq!(
        titles(&pool, "panes", default_pane).await,
        [None, None, None]
    );
}

#[tokio::test]
async fn items_closed_without_title_sources_restore_their_visible_titles_as_manual() {
    let pool = database().await;
    let (_, workspace, tab, pane) = workspace(&pool).await;
    let closed = apply(
        &pool,
        MutationCommand::WorkspaceDelete {
            workspace_id: workspace,
        },
    )
    .await;
    let json: String = sqlx::query_scalar("SELECT sealed_snapshot_json FROM closed_items")
        .fetch_one(&pool)
        .await
        .unwrap();
    let mut converted: stoa_protocol::StoredClosedSnapshot = serde_json::from_str(&json).unwrap();
    converted.identity.manual_title = Some(seal("identity.manualTitle", "Work"));
    converted.tabs[0].name = Some(seal("tab.name", "Terminal"));
    converted.tabs[0].identity.manual_title = Some(seal("identity.manualTitle", "Terminal"));
    converted.tabs[0].panes[0].identity.manual_title =
        Some(seal("identity.manualTitle", "Cargo tests"));
    sqlx::query("UPDATE closed_items SET sealed_snapshot_json = ?")
        .bind(serde_json::to_string(&converted).unwrap())
        .execute(&pool)
        .await
        .unwrap();
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: closed.as_uuid(),
        },
    )
    .await;
    let some = |value: &str| Some(value.to_owned());
    assert_eq!(
        titles(&pool, "workspaces", workspace).await,
        [some("Work"), some("Work"), None]
    );
    assert_eq!(
        titles(&pool, "tabs", tab).await,
        [some("Terminal"), some("Terminal"), None]
    );
    assert_eq!(
        titles(&pool, "panes", pane).await,
        [None, some("Cargo tests"), None]
    );
}

#[tokio::test]
async fn closing_or_clearing_a_root_agent_preserves_its_sealed_cwd_for_reconciliation() {
    use crate::hub::DaemonCapabilities;
    use stoa_protocol::{AgentNotificationMode, DaemonConnectionStatus, DaemonServerMessage};
    let pool = database().await;
    let (daemon, workspace, tab, root) = workspace(&pool).await;
    let identity = PaneContent::RootAgent {
        provider: "antigravity".into(),
        provider_session_id: Some("agy-session".into()),
        origin: None,
    };
    replace_fixture_pane(&pool, root, identity.clone()).await;
    let state = app(&pool);
    let (_, mut commands, _) = state
        .hub
        .register_daemon_control_with(
            daemon,
            Uuid::now_v7(),
            DaemonConnectionStatus::Online,
            DaemonCapabilities::default(),
        )
        .await;
    state
        .hub
        .set_pane_notifications(root, AgentNotificationMode::Questions)
        .await
        .unwrap()
        .unwrap();
    let mut broadcasts = state.hub.subscribe();
    let context = seal("pane.recoveryCwd", "/Users/me/예비군");
    let close = stored_request(StoredNameCommand::WorkspaceDelete {
        workspace_id: workspace,
        summary: closed_summary(),
        contexts: BTreeMap::from([(root, context.clone())]),
    });
    let mut source = root;
    let mut request = close;
    for attempt in 0..2 {
        let closed_id = request.mutation_id.as_uuid();
        submit(&state, request.clone()).await;
        assert!(matches!(commands.recv().await.unwrap(),
            DaemonServerMessage::CloseAgent { pane_id, .. } if pane_id == source));
        submit(
            &state,
            stored_request(StoredNameCommand::ClosedItemRestore {
                closed_item_id: closed_id,
            }),
        )
        .await;
        let DaemonServerMessage::ReconcileStoredState { agents, .. } =
            commands.recv().await.unwrap()
        else {
            panic!("expected the sealed reconciliation inventory");
        };
        assert_eq!(agents.len(), 1);
        assert_eq!(open_pane(&agents[0].content), identity);
        assert_eq!(agents[0].recovery_cwd.as_ref(), Some(&context));
        assert_eq!(
            open::<String>(agents[0].recovery_cwd.as_ref().unwrap(), "pane.recoveryCwd"),
            "/Users/me/예비군"
        );
        assert_ne!(agents[0].pane_id, source);
        source = agents[0].pane_id;
        let mut restored = false;
        while let Ok(message) = broadcasts.try_recv() {
            assert!(
                !matches!(message, ServerMessage::AgentStatuses { .. }),
                "{message:?}"
            );
            if let ServerMessage::AgentStatus { status } = message
                && status.pane_id == source
            {
                assert_eq!(status.notifications, AgentNotificationMode::Questions);
                restored = true;
            }
        }
        assert!(
            restored,
            "a restored muted agent needs its individual status"
        );
        if attempt == 0 {
            let current_tab = snapshot(&pool).await.tabs[0].id;
            assert_ne!(current_tab, tab);
            let new_pane_id = PaneId::new();
            request = stored_request(StoredNameCommand::TabReplaceRootAgentWithDraft {
                tab_id: current_tab,
                pane_id: source,
                new_pane_id,
                content: seal_pane(&PaneContent::Work {
                    source_pane_id: new_pane_id,
                    provider: "antigravity".into(),
                    cwd: "/Users/me/예비군".into(),
                    target: serde_json::json!({"kind":"draft","draftId":"fresh","attachments":[]}),
                }),
                summary: closed_summary(),
                contexts: BTreeMap::from([(source, context.clone())]),
            });
        }
    }
}

#[tokio::test]
async fn each_row_counts_the_panes_its_close_archived() {
    let pool = database().await;
    let (daemon, _, tab, root) = workspace(&pool).await;
    let (first, second) = (PaneId::new(), PaneId::new());
    apply(
        &pool,
        MutationCommand::TabConvertTerminalToRootAgent {
            tab_id: tab,
            pane_id: root,
            provider: "codex".into(),
            provider_session_id: "session".into(),
        },
    )
    .await;
    let projection = |pane_id| MutationCommand::TabAddSubagentProjection {
        tab_id: tab,
        parent_pane_id: root,
        pane_id,
        provider: "codex".into(),
        provider_subagent_id: pane_id.to_string(),
    };
    let close = |pane_id| MutationCommand::TabClosePane {
        tab_id: tab,
        pane_id,
    };
    // A projection alone, then the Root Agent with the projection it still has.
    apply(&pool, projection(first)).await;
    apply(&pool, close(first)).await;
    apply(&pool, projection(second)).await;
    apply(&pool, close(root)).await;

    let (_, split, terminal) = add_workspace(&pool, daemon, "Split").await;
    apply(
        &pool,
        MutationCommand::TabSplitPane {
            tab_id: split,
            pane_id: terminal,
            new_pane_id: PaneId::new(),
            axis: SplitAxis::Vertical,
            ratio: 5000,
            content: stoa_protocol::PaneCreateContent::Terminal,
        },
    )
    .await;
    apply(&pool, MutationCommand::TabDelete { tab_id: split }).await;
    let (_, single, _) = add_workspace(&pool, daemon, "Single").await;
    apply(&pool, MutationCommand::TabDelete { tab_id: single }).await;
    let (whole, _, _) = add_workspace(&pool, daemon, "Whole").await;
    apply(
        &pool,
        MutationCommand::WorkspaceDelete {
            workspace_id: whole,
        },
    )
    .await;

    let rows: Vec<_> = listed(&pool, daemon)
        .await
        .into_iter()
        .rev()
        .map(|row| (row.kind, row.pane_count))
        .collect();
    let (pane, tab, workspace) = (
        ClosedItemKind::Pane,
        ClosedItemKind::Tab,
        ClosedItemKind::Workspace,
    );
    // The projection alone; the Root Agent with its projection; the split Tab; the single Tab;
    // the Workspace.
    assert_eq!(
        rows,
        [(pane, 1), (pane, 2), (tab, 2), (tab, 1), (workspace, 1)]
    );
    assert!(listed(&pool, add_host(&pool).await).await.is_empty());
}

#[tokio::test]
async fn a_closed_pane_restores_its_description() {
    let pool = database().await;
    let (_, _, tab, pane) = workspace(&pool).await;
    sqlx::query("UPDATE panes SET sealed_ai_title = ?, sealed_ai_description = ? WHERE id = ?")
        .bind(seal("identity.aiTitle", "배포 확인").as_str())
        .bind(seal("identity.aiDescription", "배포 로그를 본다").as_str())
        .bind(pane.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let closed_pane = apply(
        &pool,
        MutationCommand::TabClosePane {
            tab_id: tab,
            pane_id: pane,
        },
    )
    .await;
    apply(
        &pool,
        MutationCommand::ClosedItemRestore {
            closed_item_id: closed_pane.as_uuid(),
        },
    )
    .await;
    let restored: Option<String> =
        sqlx::query_scalar("SELECT sealed_ai_description FROM panes WHERE sealed_ai_title = ?")
            .bind(seal("identity.aiTitle", "배포 확인").as_str())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        open::<String>(
            &restored.unwrap().try_into().unwrap(),
            "identity.aiDescription"
        ),
        "배포 로그를 본다"
    );
}
