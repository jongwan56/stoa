use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use std::collections::{BTreeMap, HashMap};
use stoa_domain::{
    DaemonId, LayoutNode, PaneContent, PaneId, Revision, SplitAxis, TabId, WorkspaceId,
};
use stoa_protocol::{
    AggregateRef, DaemonConnectionStatus, DaemonServerMessage, MutationReceipt, ServerMessage,
    StoredNameCommand, StoredPaneContent, StoredTab,
};
use uuid::Uuid;

use super::effects::RuntimeEffect;
use crate::{
    AppError, AppState,
    tests::harness::{
        DatabaseFile, add_host_with_credential, add_key, config, database, layout, mutate_layout,
        open, open_pane, replace_fixture_pane, seal, seal_pane, stored_request,
    },
};

fn app(pool: &sqlx::SqlitePool) -> AppState {
    AppState::new(pool.clone(), config())
}

async fn host(pool: &sqlx::SqlitePool) -> DaemonId {
    let host = add_host_with_credential(pool, "fixture-agent").await;
    add_key(pool, host).await;
    host
}

async fn applied(state: &AppState, command: StoredNameCommand) -> MutationReceipt {
    let receipt = mutate_layout(state, stored_request(command)).await.unwrap();
    assert!(
        matches!(receipt, MutationReceipt::Applied { .. }),
        "{receipt:?}"
    );
    receipt
}

async fn stored_tab(state: &AppState, tab: TabId) -> StoredTab {
    layout(&state.pool)
        .await
        .tabs
        .into_iter()
        .find(|entry| entry.id == tab)
        .unwrap()
}

async fn workspace(state: &AppState, daemon_id: DaemonId) -> (WorkspaceId, TabId, PaneId) {
    let (workspace_id, tab_id, pane_id) = (WorkspaceId::new(), TabId::new(), PaneId::new());
    applied(
        state,
        StoredNameCommand::WorkspaceCreate {
            daemon_id,
            workspace_id,
            tab_id,
            pane_id,
            name: Some(seal("workspace.name", "Fixture")),
        },
    )
    .await;
    (workspace_id, tab_id, pane_id)
}

fn daemon_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", "Bearer fixture-agent".parse().unwrap());
    headers
}

fn agent(provider: &str, session: &str) -> StoredPaneContent {
    seal_pane(&PaneContent::RootAgent {
        provider: provider.into(),
        provider_session_id: Some(session.into()),
        origin: None,
    })
}

async fn convert(state: &AppState, daemon: DaemonId, pane: PaneId, content: StoredPaneContent) {
    let response = crate::agent_panes::create(
        State(state.clone()),
        Path(daemon),
        daemon_headers(),
        Json(stoa_protocol::StoredAgentCreate {
            operation_id: Uuid::now_v7(),
            source_pane_id: pane,
            retiring_tags: Vec::new(),
            content,
        }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(response.pane_id, pane);
}

async fn projection(
    state: &AppState,
    daemon: DaemonId,
    parent: PaneId,
    child: PaneId,
) -> crate::AppResult<PaneId> {
    Ok(crate::agent_panes::create_projection(
        State(state.clone()),
        Path(daemon),
        daemon_headers(),
        Json(stoa_protocol::StoredSubagentCreate {
            operation_id: Uuid::now_v7(),
            parent_pane_id: parent,
            pane_id: child,
            retiring_tags: Vec::new(),
            content: seal_pane(&PaneContent::SubagentProjection {
                parent_pane_id: parent,
                provider: "codex".into(),
                provider_subagent_id: "child".into(),
            }),
        }),
    )
    .await?
    .0
    .pane_id)
}

fn split(
    tab_id: TabId,
    pane_id: PaneId,
    new_pane_id: PaneId,
    axis: SplitAxis,
    ratio: u16,
    content: PaneContent,
) -> StoredNameCommand {
    StoredNameCommand::TabSplitPane {
        tab_id,
        pane_id,
        new_pane_id,
        axis,
        ratio,
        content: seal_pane(&content),
    }
}

fn work(
    source_pane_id: PaneId,
    provider: &str,
    cwd: &str,
    target: serde_json::Value,
) -> PaneContent {
    PaneContent::Work {
        source_pane_id,
        provider: provider.into(),
        cwd: cwd.into(),
        target,
    }
}

fn open_work(
    tab_id: TabId,
    source_pane_id: PaneId,
    beside_pane_id: PaneId,
    pane_id: PaneId,
    destination: Option<(WorkspaceId, TabId)>,
    content: PaneContent,
) -> StoredNameCommand {
    StoredNameCommand::TabOpenWorkPane {
        tab_id,
        new_workspace_id: destination.map(|(id, _)| id),
        new_tab_id: destination.map(|(_, id)| id),
        source_pane_id,
        beside_pane_id,
        pane_id,
        content: seal_pane(&content),
    }
}

fn close_pane(tab_id: TabId, pane_id: PaneId) -> StoredNameCommand {
    StoredNameCommand::TabClosePane {
        tab_id,
        pane_id,
        summary: seal("closed.summary", "Pane"),
        contexts: BTreeMap::new(),
    }
}

fn close_tab(tab_id: TabId) -> StoredNameCommand {
    StoredNameCommand::TabDelete {
        tab_id,
        summary: seal("closed.summary", "Tab"),
        contexts: BTreeMap::new(),
    }
}

fn close_workspace(workspace_id: WorkspaceId) -> StoredNameCommand {
    StoredNameCommand::WorkspaceDelete {
        workspace_id,
        summary: seal("closed.summary", "Workspace"),
        contexts: BTreeMap::new(),
    }
}

fn effect_lines(effects: &[RuntimeEffect], labels: &HashMap<PaneId, &str>) -> Vec<String> {
    let mut lines = effects
        .iter()
        .map(|effect| match effect {
            RuntimeEffect::CloseTerminal { pane_id, .. } => {
                format!("closeTerminal {}", labels[pane_id])
            }
            RuntimeEffect::CloseAgent { pane_id, .. } => format!("closeAgent {}", labels[pane_id]),
            RuntimeEffect::ForgetPreview { pane_id, .. } => {
                format!("forgetPreview {}", labels[pane_id])
            }
        })
        .collect::<Vec<_>>();
    lines.sort();
    lines
}

#[tokio::test]
async fn an_agent_conversion_drops_the_terminal_generated_name_but_keeps_a_manual_one() {
    let pool = database().await;
    let host = host(&pool).await;
    let state = app(&pool);
    for manual in [None, Some("My agent")] {
        let (_, _, pane) = workspace(&state, host).await;
        sqlx::query("UPDATE panes SET sealed_ai_title = ?, sealed_ai_description = ?, sealed_manual_title = ? WHERE id = ?")
            .bind(seal("identity.aiTitle", "Terminal").as_str())
            .bind(seal("identity.aiDescription", "shell").as_str())
            .bind(manual.map(|name| seal("identity.manualTitle", name).as_str().to_owned()))
            .bind(pane.to_string()).execute(&pool).await.unwrap();
        convert(
            &state,
            host,
            pane,
            agent("claude", &format!("native-{pane}")),
        )
        .await;
        let (ai, description, kept): (Option<String>, Option<String>, Option<String>) =
            sqlx::query_as("SELECT sealed_ai_title, sealed_ai_description, sealed_manual_title FROM panes WHERE id = ?")
                .bind(pane.to_string()).fetch_one(&pool).await.unwrap();
        assert_eq!((ai, description), (None, None));
        assert_eq!(
            kept.map(|v| open::<String>(&v.try_into().unwrap(), "identity.manualTitle"))
                .as_deref(),
            manual
        );
    }
}

#[tokio::test]
async fn a_pending_root_agent_session_is_bound_once_to_the_native_one() {
    let pool = database().await;
    let host = host(&pool).await;
    let state = app(&pool);
    let (_, tab, pane) = workspace(&state, host).await;
    convert(
        &state,
        host,
        pane,
        agent(
            "claude",
            &format!("{}{}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX, pane),
        ),
    )
    .await;
    let bind = |session: &str| {
        crate::agent_panes::bind_session(
            State(state.clone()),
            Path((host, pane)),
            daemon_headers(),
            Json(stoa_protocol::StoredAgentBind {
                content: agent("claude", session),
                retiring_tags: Vec::new(),
            }),
        )
    };
    let mut updates = state.hub.subscribe();
    let Json(()) = bind("native-session").await.unwrap();
    assert!(matches!(
        updates.try_recv(),
        Ok(ServerMessage::SnapshotRequired { .. })
    ));
    let DaemonServerMessage::ReconcileStoredState { agents, .. } =
        super::stored_layout::inventory(&pool, host).await.unwrap()
    else {
        unreachable!()
    };
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].pane_id, pane);
    assert_eq!(
        open_pane(&agents[0].content),
        PaneContent::RootAgent {
            provider: "claude".into(),
            provider_session_id: Some("native-session".into()),
            origin: None,
        }
    );
    assert_eq!(
        stored_tab(&state, tab).await.panes[&pane].content,
        agents[0].content
    );
    let Json(()) = bind("native-session").await.unwrap();
    assert!(updates.try_recv().is_err());
    assert!(matches!(
        bind("other-session").await,
        Err(AppError::Conflict(_))
    ));
}

#[tokio::test]
async fn work_panes_persist_independently_and_draft_becomes_the_same_agent_pane() {
    let pool = database().await;
    let host = host(&pool).await;
    let state = app(&pool);
    let (_, tab, source) = workspace(&state, host).await;
    let (files, draft) = (PaneId::new(), PaneId::new());
    let (draft_workspace, draft_tab) = (WorkspaceId::new(), TabId::new());
    convert(&state, host, source, agent("codex", "native-source")).await;
    let file = work(
        source,
        "codex",
        "/workspace",
        serde_json::json!({"kind":"file","path":"src/readme.md","lineStart":3}),
    );
    let command = stored_request(open_work(tab, source, source, files, None, file.clone()));
    let mut updates = state.hub.subscribe();
    let MutationReceipt::Applied { sequence, .. } =
        mutate_layout(&state, command.clone()).await.unwrap()
    else {
        panic!("expected the Work Pane")
    };
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence }
    );
    assert!(
        matches!(mutate_layout(&state, command).await.unwrap(), MutationReceipt::Duplicate { sequence: found, .. } if found == sequence)
    );
    assert!(updates.try_recv().is_err());
    sqlx::query("INSERT INTO access_bundles(id, agent_notification_mode) VALUES (?, 'questions')")
        .bind(Uuid::nil().to_string())
        .execute(&pool)
        .await
        .unwrap();
    applied(&state, open_work(tab, source, source, draft, Some((draft_workspace, draft_tab)), work(source, "codex", "/workspace",
        serde_json::json!({"kind":"draft","draftId":draft,"attachments":[],"placement":"workspace"})))).await;
    applied(&state, close_pane(tab, source)).await;
    assert_eq!(
        open_pane(&stored_tab(&state, tab).await.panes[&files].content),
        file
    );
    for pane in [files, draft] {
        assert_eq!(crate::panes::agent_daemon(&pool, pane).await.unwrap(), host);
    }
    convert(&state, host, draft, agent("claude", "native-fork")).await;
    assert_eq!(
        crate::notification_ledger::pane_notification_mode(
            &mut pool.acquire().await.unwrap(),
            draft
        )
        .await
        .unwrap(),
        Some(stoa_protocol::AgentNotificationMode::Questions),
    );

    let converted = stored_tab(&state, draft_tab).await;
    let list = layout(&pool).await;
    let fork = list
        .workspaces
        .iter()
        .find(|entry| entry.id == draft_workspace)
        .unwrap();
    assert!(fork.forked && fork.name.is_none());
    assert!(converted.forked && converted.name.is_none());
    assert_eq!(converted.workspace_id, draft_workspace);
    assert_eq!(converted.panes.len(), 1);
    assert_eq!(
        converted.panes[&draft].content,
        agent("claude", "native-fork")
    );
    let next = PaneId::new();
    applied(
        &state,
        open_work(
            tab,
            files,
            files,
            next,
            None,
            work(
                files,
                "codex",
                "/workspace",
                serde_json::json!({"kind":"files"}),
            ),
        ),
    )
    .await;
    assert!(stored_tab(&state, tab).await.panes.contains_key(&next));
}

#[tokio::test]
async fn a_forked_root_agent_opens_beside_its_source_or_in_a_fork_workspace() {
    use stoa_protocol::AgentForkPlacement;
    let pool = database().await;
    let host = host(&pool).await;
    let state = app(&pool);
    let (original, tab, source) = workspace(&state, host).await;
    convert(&state, host, source, agent("codex", "native-source")).await;
    let fork = |source_pane_id, pane_id, session, placement| {
        crate::agent_panes::create_fork(
            State(state.clone()),
            Path(host),
            daemon_headers(),
            Json(stoa_protocol::StoredAgentFork {
                operation_id: Uuid::now_v7(),
                source_pane_id,
                pane_id,
                content: agent("codex", session),
                retiring_tags: Vec::new(),
                placement,
            }),
        )
    };
    let (beside, elsewhere) = (PaneId::new(), PaneId::new());
    assert_eq!(
        fork(source, beside, "native-beside", AgentForkPlacement::Beside)
            .await
            .unwrap()
            .0
            .pane_id,
        beside
    );
    assert_eq!(
        fork(
            source,
            elsewhere,
            "native-elsewhere",
            AgentForkPlacement::Workspace
        )
        .await
        .unwrap()
        .0
        .pane_id,
        elsewhere
    );
    let source_tab = stored_tab(&state, tab).await;
    assert!(
        matches!(&source_tab.layout, LayoutNode::Split { first,second,.. }
        if **first == LayoutNode::Leaf { pane_id: source } && **second == LayoutNode::Leaf { pane_id: beside })
    );
    let snapshot = layout(&pool).await;
    let fork_tab = snapshot
        .tabs
        .iter()
        .find(|tab| tab.panes.contains_key(&elsewhere))
        .unwrap();
    assert_ne!(fork_tab.workspace_id, original);
    assert_eq!(fork_tab.panes.len(), 1);
    let fork_workspace = snapshot
        .workspaces
        .iter()
        .find(|item| item.id == fork_tab.workspace_id)
        .unwrap();
    assert_eq!(fork_workspace.daemon_id, host);
    assert!(
        fork_workspace.name.is_none(),
        "the device supplies the default display name"
    );
    assert!(fork_workspace.forked);
    assert!(fork_tab.forked);

    let DaemonServerMessage::ReconcileStoredState { agents, .. } =
        super::stored_layout::inventory(&pool, host).await.unwrap()
    else {
        unreachable!()
    };
    let identities: HashMap<_, _> = agents
        .into_iter()
        .map(|item| (item.pane_id, item.content))
        .collect();
    assert_eq!(
        identities,
        HashMap::from([
            (source, agent("codex", "native-source")),
            (beside, agent("codex", "native-beside")),
            (elsewhere, agent("codex", "native-elsewhere"))
        ])
    );
    assert!(matches!(
        fork(
            source,
            PaneId::new(),
            "stoa-pending:fork",
            AgentForkPlacement::Beside
        )
        .await,
        Err(AppError::InvalidRequest(_))
    ));
    assert!(matches!(
        fork(
            beside,
            beside,
            "native-duplicate",
            AgentForkPlacement::Beside
        )
        .await,
        Err(AppError::InvalidRequest(_))
    ));
    assert!(matches!(
        fork(
            PaneId::new(),
            PaneId::new(),
            "missing",
            AgentForkPlacement::Workspace
        )
        .await,
        Err(AppError::NotFound)
    ));
    assert_eq!(layout(&pool).await, snapshot);
    let close = stored_request(close_workspace(fork_workspace.id));
    let archive = close.mutation_id.as_uuid();
    mutate_layout(&state, close).await.unwrap();
    applied(
        &state,
        StoredNameCommand::ClosedItemRestore {
            closed_item_id: archive,
        },
    )
    .await;
    let layout = layout(&pool).await;
    let restored = layout
        .workspaces
        .iter()
        .find(|item| item.id != original)
        .unwrap();
    assert_ne!(restored.id, fork_workspace.id);
    assert!(restored.forked && restored.name.is_none());
    let restored_tab = layout
        .tabs
        .iter()
        .find(|item| item.workspace_id == restored.id)
        .unwrap();
    assert!(restored_tab.forked && restored_tab.name.is_none());
}

#[tokio::test]
async fn new_tabs_and_splits_open_host_prepared_panes_without_starting_terminals() {
    let pool = database().await;
    let host = host(&pool).await;
    let state = app(&pool);
    let (workspace, tab, source) = workspace(&state, host).await;
    sqlx::query("INSERT INTO access_bundles(id, agent_notification_mode) VALUES (?, 'questions')")
        .bind(Uuid::nil().to_string())
        .execute(&pool)
        .await
        .unwrap();
    let (_, mut events, _) = state
        .hub
        .register_daemon_control_with(
            host,
            Uuid::now_v7(),
            DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let git = PaneId::new();
    let draft = PaneId::new();
    let expected = [
        (
            git,
            PaneContent::Git {
                path: "/repo".into(),
            },
        ),
        (
            draft,
            work(
                source,
                "grok",
                "/repo/app",
                serde_json::json!({
                    "kind":"draft","draftId":draft,"attachments":[],"newAgent":true
                }),
            ),
        ),
    ];
    let mut agent_drafts = Vec::new();
    for (pane, content) in &expected {
        let new_tab = TabId::new();
        let new_pane = PaneId::new();
        let create_tab = |source_pane_id, content| StoredNameCommand::TabCreate {
            workspace_id: workspace,
            tab_id: new_tab,
            pane_id: new_pane,
            name: Some(seal("tab.name", "New Tab")),
            source_pane_id,
            content,
        };
        let mut invalid = seal_pane(content);
        invalid.sealed = None;
        for rejected in [
            create_tab(None, seal_pane(content)),
            create_tab(Some(source), invalid),
        ] {
            assert!(matches!(
                mutate_layout(&state, stored_request(rejected)).await,
                Err(AppError::InvalidRequest(_))
            ));
        }
        assert!(!layout(&pool).await.tabs.iter().any(|tab| tab.id == new_tab));
        applied(&state, create_tab(Some(source), seal_pane(content))).await;
        let created = stored_tab(&state, new_tab).await;
        assert_eq!(created.layout, LayoutNode::Leaf { pane_id: new_pane });
        assert_eq!(open_pane(&created.panes[&new_pane].content), *content);
        if *pane == draft {
            agent_drafts.extend([new_pane, *pane]);
        } else {
            assert_eq!(
                crate::notification_ledger::pane_notification_mode(
                    &mut pool.acquire().await.unwrap(),
                    new_pane
                )
                .await
                .unwrap(),
                Some(stoa_protocol::AgentNotificationMode::All),
            );
        }

        let mut invalid = seal_pane(content);
        invalid.sealed = None;
        let request = stored_request(StoredNameCommand::TabSplitPane {
            tab_id: tab,
            pane_id: source,
            new_pane_id: *pane,
            axis: SplitAxis::Horizontal,
            ratio: 5000,
            content: invalid,
        });
        assert!(matches!(
            mutate_layout(&state, request).await,
            Err(AppError::InvalidRequest(_))
        ));
        assert!(!stored_tab(&state, tab).await.panes.contains_key(pane));
        applied(
            &state,
            split(
                tab,
                source,
                *pane,
                SplitAxis::Horizontal,
                5000,
                content.clone(),
            ),
        )
        .await;
    }
    assert!(
        events.try_recv().is_err(),
        "Git and draft do not start a Terminal"
    );
    let value = stored_tab(&state, tab).await;
    for (id, content) in expected {
        assert_eq!(open_pane(&value.panes[&id].content), content);
    }
    assert!(
        state
            .hub
            .agent_statuses()
            .await
            .iter()
            .all(|status| !agent_drafts.contains(&status.pane_id)),
        "a Work draft does not report an Agent notification mode until it becomes a Root Agent"
    );
    sqlx::query("UPDATE access_bundles SET agent_notification_mode = 'all' WHERE id = ?")
        .bind(Uuid::nil().to_string())
        .execute(&pool)
        .await
        .unwrap();
    for pane in agent_drafts {
        convert(&state, host, pane, agent("codex", &pane.to_string())).await;
        let statuses = state.hub.agent_statuses().await;
        assert_eq!(
            statuses
                .iter()
                .find(|status| status.pane_id == pane)
                .map(|status| status.notifications),
            Some(stoa_protocol::AgentNotificationMode::Questions),
            "promotion uses the account default from the time the Pane was opened",
        );
    }
}

#[tokio::test]
async fn terminal_inherits_context_for_every_pane_kind_on_create_and_split() {
    let pool = database().await;
    let daemon = host(&pool).await;
    let foreign = host(&pool).await;
    let state = app(&pool);
    let (workspace, tab, parent) = workspace(&state, daemon).await;
    let (_, _, foreign_pane) =
        crate::tests::harness::add_workspace(&pool, foreign, "Foreign").await;
    let source = PaneId::new();
    applied(
        &state,
        split(
            tab,
            parent,
            source,
            SplitAxis::Horizontal,
            5000,
            PaneContent::Terminal,
        ),
    )
    .await;
    let (_, mut commands, _) = state
        .hub
        .register_daemon_control_with(
            daemon,
            Uuid::now_v7(),
            DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let cases = [
        PaneContent::Terminal,
        PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: None,
            origin: None,
        },
        PaneContent::SubagentProjection {
            parent_pane_id: parent,
            provider: "codex".into(),
            provider_subagent_id: "child".into(),
        },
        PaneContent::Git {
            path: "/repo/git".into(),
        },
        PaneContent::Browser {
            host_preview: true,
            url: "http://localhost:3000/".into(),
        },
        work(
            parent,
            "codex",
            "/repo/work",
            serde_json::json!({"kind":"file"}),
        ),
        work(
            parent,
            "codex",
            "/repo/work",
            serde_json::json!({"kind":"files"}),
        ),
        work(
            parent,
            "codex",
            "/repo/work",
            serde_json::json!({"kind":"draft"}),
        ),
    ];
    let tab_create = |source| StoredNameCommand::TabCreate {
        content: seal_pane(&PaneContent::Terminal),
        workspace_id: workspace,
        tab_id: TabId::new(),
        pane_id: PaneId::new(),
        name: None,
        source_pane_id: source,
    };
    {
        let command = tab_create(None);
        let app = state.clone();
        let pending = tokio::spawn(async move { applied(&app, command).await });
        let DaemonServerMessage::EnsureStoredTerminal {
            request_id,
            source_pane_id: actual,
            recovery_cwd,
            ..
        } = commands.recv().await.unwrap()
        else {
            panic!("expected Terminal creation")
        };
        assert_eq!(actual, None);
        assert!(recovery_cwd.is_none());
        state
            .hub
            .resolve_terminal_ensure(daemon, request_id, true)
            .await;
        pending.await.unwrap();
    }
    for content in cases {
        replace_fixture_pane(&pool, source, content.clone()).await;
        for command in [
            tab_create(Some(source)),
            split(
                tab,
                source,
                PaneId::new(),
                SplitAxis::Horizontal,
                5000,
                PaneContent::Terminal,
            ),
        ] {
            let app = state.clone();
            let pending = tokio::spawn(async move { applied(&app, command).await });
            let DaemonServerMessage::EnsureStoredTerminal {
                request_id,
                source_pane_id,
                recovery_cwd,
                ..
            } = commands.recv().await.unwrap()
            else {
                panic!("expected Terminal creation")
            };
            assert_eq!(source_pane_id, Some(source), "{content:?}");
            assert!(
                recovery_cwd.is_none(),
                "source directories open on the Daemon"
            );
            assert!(!pending.is_finished());
            state
                .hub
                .resolve_terminal_ensure(daemon, request_id, true)
                .await;
            pending.await.unwrap();
        }
    }
    for wrong in [foreign_pane, PaneId::new()] {
        assert!(matches!(
            mutate_layout(&state, stored_request(tab_create(Some(wrong)))).await,
            Err(AppError::NotFound)
        ));
    }
    assert!(commands.try_recv().is_err());
}

#[tokio::test]
async fn terminal_runtime_publication_waits_for_the_matching_ready_response() {
    let (_pool, hub) = crate::tests::harness::hub().await;
    let daemon = DaemonId::new();
    let pane = PaneId::new();
    let (_, mut commands, _) = hub
        .register_daemon_control_with(
            daemon,
            Uuid::now_v7(),
            DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let waiting_hub = hub.clone();
    let path = seal("pane.recoveryCwd", "/repo/work");
    let packed = path.clone();
    let waiting = tokio::spawn(async move {
        super::ensure_stored_terminal(&waiting_hub, daemon, pane, None, Some(packed)).await
    });
    let DaemonServerMessage::EnsureStoredTerminal {
        request_id,
        pane_id,
        recovery_cwd,
        ..
    } = commands.recv().await.unwrap()
    else {
        panic!("expected sealed Terminal creation")
    };
    assert_eq!(pane_id, pane);
    assert_eq!(recovery_cwd, Some(path));
    hub.resolve_terminal_ensure(DaemonId::new(), request_id, true)
        .await;
    assert!(!waiting.is_finished());
    hub.resolve_terminal_ensure(daemon, request_id, true).await;
    assert!(waiting.await.unwrap());
}

#[tokio::test]
async fn concurrent_mutation_retries_share_one_durable_receipt_under_sqlite_contention() {
    let db = DatabaseFile::new().await;
    let pool = db.pool.clone();
    let daemon_id = host(&pool).await;
    let state = app(&pool);
    let mut stale = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM daemons")
        .fetch_all(&mut *stale)
        .await
        .unwrap();
    sqlx::query("UPDATE daemons SET revision = revision + 1 WHERE id = ?")
        .bind(daemon_id.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let error = sqlx::query("UPDATE daemons SET revision = revision + 1 WHERE id = ?")
        .bind(daemon_id.to_string())
        .execute(&mut *stale)
        .await
        .unwrap_err();
    assert_eq!(
        crate::error::database_error_kind(&error),
        "sqliteBusySnapshot"
    );
    stale.rollback().await.unwrap();
    let request = stored_request(StoredNameCommand::WorkspaceCreate {
        workspace_id: WorkspaceId::new(),
        daemon_id,
        name: Some(seal("workspace.name", "Concurrent")),
        tab_id: TabId::new(),
        pane_id: PaneId::new(),
    });
    let mut events = state.hub.subscribe();
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(8));
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let state = state.clone();
        let request = request.clone();
        let barrier = barrier.clone();
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            mutate_layout(&state, request).await
        }));
    }
    let mut applied = 0;
    let mut sequences = Vec::new();
    for task in tasks {
        match task.await.unwrap().unwrap() {
            MutationReceipt::Applied { sequence, .. } => {
                applied += 1;
                sequences.push(sequence);
            }
            MutationReceipt::Duplicate { sequence, .. } => sequences.push(sequence),
            result => panic!("unexpected receipt {result:?}"),
        }
    }
    assert_eq!(applied, 1);
    assert_eq!(sequences, vec![sequences[0]; 8]);
    assert_eq!(
        events.try_recv().unwrap(),
        ServerMessage::SnapshotRequired {
            sequence: sequences[0]
        }
    );
    assert!(events.try_recv().is_err());
    for sql in [
        "SELECT COUNT(*) FROM workspaces",
        "SELECT COUNT(*) FROM mutation_receipts",
    ] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>(sql)
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
    }
    pool.close().await;
}

#[tokio::test]
async fn mutation_is_idempotent_and_closes_workspace_cascade() {
    let pool = database().await;
    let daemon_id = host(&pool).await;
    let state = app(&pool);
    let (workspace_id, tab_id, pane) = (WorkspaceId::new(), TabId::new(), PaneId::new());
    let command = stored_request(StoredNameCommand::WorkspaceCreate {
        workspace_id,
        daemon_id,
        tab_id,
        pane_id: pane,
        name: Some(seal("workspace.name", "Work")),
    });
    let mut changes = state.hub.subscribe();
    let MutationReceipt::Applied { sequence, .. } =
        mutate_layout(&state, command.clone()).await.unwrap()
    else {
        panic!("expected workspace creation")
    };
    assert!(
        matches!(mutate_layout(&state,command).await.unwrap(), MutationReceipt::Duplicate { sequence: found, .. } if found == sequence)
    );
    assert_eq!(
        changes.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence }
    );
    assert!(changes.try_recv().is_err());
    assert_eq!(stored_tab(&state, tab_id).await.workspace_id, workspace_id);
    let MutationReceipt::Applied {
        sequence: deleted, ..
    } = applied(&state, close_tab(tab_id)).await
    else {
        unreachable!()
    };
    assert_eq!(deleted.get(), sequence.get() + 1);
    assert_eq!(
        changes.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence: deleted }
    );
    let snapshot = layout(&pool).await;
    assert!(snapshot.workspaces.is_empty());
    assert!(snapshot.tabs.is_empty());
    assert!(matches!(
        crate::panes::pane_daemon(&pool, pane).await,
        Err(AppError::NotFound)
    ));
}

#[tokio::test]
async fn pane_moves_between_existing_and_new_tabs_without_restarting_its_identity() {
    let pool = database().await;
    let daemon = host(&pool).await;
    let state = app(&pool);
    let (workspace_id, source_tab_id, source_pane_id) = workspace(&state, daemon).await;
    use tower::ServiceExt;
    let base = seal("tab.name", "Original Tab");
    applied(
        &state,
        StoredNameCommand::TabRename {
            tab_id: source_tab_id,
            name: Some(base.clone()),
        },
    )
    .await;
    let manual = seal("identity.manualTitle", "Manually named");
    let ai = seal("identity.aiTitle", "Generated earlier");
    let description = seal("identity.aiDescription", "Generated description");
    sqlx::query("UPDATE tabs SET sealed_ai_title = ?, sealed_ai_description = ? WHERE id = ?")
        .bind(ai.as_str())
        .bind(description.as_str())
        .bind(source_tab_id.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let cookie = crate::tests::harness::add_device(&pool, "tab-title-owner", &[daemon]).await;
    let rename = crate::tests::harness::post_json(
        "/api/identities",
        &stoa_protocol::IdentityRename {
            id: source_tab_id.as_uuid(),
            title: Some(manual.clone()),
            expected_revision: 0,
        },
        Some(crate::tests::harness::ORIGIN),
        Some(&cookie),
    );
    assert_eq!(
        crate::router(state.clone())
            .oneshot(rename)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let (sibling, target_tab_id, target) = (PaneId::new(), TabId::new(), PaneId::new());
    applied(
        &state,
        split(
            source_tab_id,
            source_pane_id,
            sibling,
            SplitAxis::Horizontal,
            5000,
            PaneContent::Terminal,
        ),
    )
    .await;
    convert(
        &state,
        daemon,
        source_pane_id,
        agent("codex", "keep-identity"),
    )
    .await;
    applied(
        &state,
        StoredNameCommand::TabCreate {
            content: seal_pane(&PaneContent::Terminal),
            workspace_id,
            tab_id: target_tab_id,
            pane_id: target,
            name: Some(seal("tab.name", "Target")),
            source_pane_id: None,
        },
    )
    .await;
    applied(
        &state,
        StoredNameCommand::TabMovePane {
            workspace_id,
            source_tab_id,
            target_tab_id,
            pane_id: source_pane_id,
            target_pane_id: target,
            axis: SplitAxis::Vertical,
            before: true,
        },
    )
    .await;
    assert_eq!(
        stored_tab(&state, source_tab_id)
            .await
            .panes
            .keys()
            .copied()
            .collect::<Vec<_>>(),
        [sibling]
    );
    let moved = stored_tab(&state, target_tab_id).await;
    assert_eq!(
        moved.panes[&source_pane_id].content,
        agent("codex", "keep-identity")
    );
    assert!(
        matches!(&moved.layout, LayoutNode::Split {axis:SplitAxis::Vertical, first, second, ..}
        if **first == LayoutNode::Leaf {pane_id:source_pane_id} && **second == LayoutNode::Leaf {pane_id:target})
    );
    assert_eq!(
        moved.name.as_ref().unwrap().as_str(),
        seal("tab.name", "Target").as_str()
    );
    let assert_titles = |presentation: super::tab_presentation::TabPresentation| {
        assert_eq!(presentation.name, Some(base.clone()));
        assert_eq!(presentation.manual_title, Some(manual.clone()));
        assert_eq!(presentation.ai_title, Some(ai.clone()));
        assert_eq!(presentation.ai_description, Some(description.clone()));
    };
    assert_titles(
        super::tab_presentation::TabPresentation::load(
            &mut pool.acquire().await.unwrap(),
            source_tab_id,
        )
        .await
        .unwrap(),
    );
    let mut messages = state.hub.subscribe();
    let new_tab = TabId::new();
    applied(
        &state,
        StoredNameCommand::TabMovePaneToNewTab {
            workspace_id,
            source_tab_id,
            tab_id: new_tab,
            pane_id: sibling,
            name: Some(seal("tab.name", "Moved")),
        },
    )
    .await;
    let snapshot = layout(&pool).await;
    assert_eq!(snapshot.workspaces[0].tab_ids, [target_tab_id, new_tab]);
    assert!(snapshot.tabs.iter().all(|tab| tab.id != source_tab_id));
    assert_titles(
        super::tab_presentation::TabPresentation::load(&mut pool.acquire().await.unwrap(), new_tab)
            .await
            .unwrap(),
    );
    assert!(matches!(
        messages.try_recv(),
        Ok(ServerMessage::SnapshotRequired { .. })
    ));
    assert_eq!(
        messages.try_recv().unwrap(),
        ServerMessage::IdentitiesChanged
    );

    assert!(
        stored_tab(&state, new_tab)
            .await
            .panes
            .contains_key(&sibling)
    );
}

#[tokio::test]
async fn tabs_move_with_their_panes_between_workspaces_of_one_host() {
    use AggregateRef::{Tab, Workspace, WorkspaceIndex};
    let pool = database().await;
    let daemon = host(&pool).await;
    let state = app(&pool);
    let (source, first, _) = workspace(&state, daemon).await;
    let (target, kept, _) = workspace(&state, daemon).await;
    let (moved, moved_pane) = (TabId::new(), PaneId::new());
    applied(
        &state,
        StoredNameCommand::TabCreate {
            content: seal_pane(&PaneContent::Terminal),
            workspace_id: source,
            tab_id: moved,
            pane_id: moved_pane,
            name: Some(seal("tab.name", "Moved")),
            source_pane_id: None,
        },
    )
    .await;
    convert(&state, daemon, moved_pane, agent("codex", "moving")).await;
    let revisions = |receipt: MutationReceipt| {
        let MutationReceipt::Applied { revisions, .. } = receipt else {
            unreachable!()
        };
        revisions
            .into_iter()
            .map(|r| (r.aggregate, r.revision.get()))
            .collect::<Vec<_>>()
    };
    let move_to = |tab_id, workspace_id, target_workspace_id, position| {
        StoredNameCommand::TabMoveToWorkspace {
            workspace_id,
            tab_id,
            target_workspace_id,
            position,
        }
    };

    let mut updates = state.hub.subscribe();
    assert_eq!(
        revisions(applied(&state, move_to(moved, source, target, 0)).await),
        [
            (Workspace { id: source }, 2),
            (Workspace { id: target }, 1),
            (Tab { id: moved }, 2)
        ]
    );
    assert!(matches!(
        updates.try_recv(),
        Ok(ServerMessage::SnapshotRequired { .. })
    ));
    assert!(updates.try_recv().is_err());
    let snapshot = layout(&pool).await;
    let tabs_of = |id| {
        snapshot
            .workspaces
            .iter()
            .find(|entry| entry.id == id)
            .unwrap()
            .tab_ids
            .clone()
    };
    assert_eq!(tabs_of(source), [first]);
    assert_eq!(tabs_of(target), [moved, kept]);
    let carried = stored_tab(&state, moved).await;
    assert_eq!(carried.workspace_id, target);
    assert_eq!(
        carried.name.as_ref().unwrap().as_str(),
        seal("tab.name", "Moved").as_str()
    );
    assert_eq!(carried.panes[&moved_pane].content, agent("codex", "moving"));

    let (foreign, _, _) = {
        let other = crate::tests::harness::add_host(&pool).await;
        add_key(&pool, other).await;
        workspace(&state, other).await
    };
    for refused in [
        move_to(moved, target, target, 0),
        move_to(moved, source, target, 0),
        move_to(first, source, foreign, 0),
        StoredNameCommand::TabMoveToNewWorkspace {
            workspace_id: source,
            tab_id: first,
            new_workspace_id: WorkspaceId::new(),
            name: None,
        },
    ] {
        assert!(matches!(
            mutate_layout(&state, stored_request(refused)).await,
            Err(AppError::InvalidRequest(_))
        ));
    }

    // The last Tab takes its Workspace along; a position past the end appends.
    assert_eq!(
        revisions(applied(&state, move_to(first, source, target, 9)).await),
        [
            (WorkspaceIndex, 4),
            (Workspace { id: target }, 2),
            (Tab { id: first }, 1)
        ]
    );
    let snapshot = layout(&pool).await;
    assert!(snapshot.workspaces.iter().all(|entry| entry.id != source));
    assert_eq!(
        snapshot.workspaces[0].tab_ids,
        [moved, kept, first],
        "{:?}",
        snapshot.workspaces
    );

    let split = WorkspaceId::new();
    assert_eq!(
        revisions(
            applied(
                &state,
                StoredNameCommand::TabMoveToNewWorkspace {
                    workspace_id: target,
                    tab_id: kept,
                    new_workspace_id: split,
                    name: Some(seal("workspace.name", "Split")),
                },
            )
            .await
        ),
        [
            (Workspace { id: target }, 3),
            (WorkspaceIndex, 5),
            (Workspace { id: split }, 0),
            (Tab { id: kept }, 1)
        ]
    );
    let snapshot = layout(&pool).await;
    let last = snapshot.workspaces.last().unwrap();
    assert_eq!(
        (last.id, last.tab_ids.as_slice()),
        (split, [kept].as_slice())
    );
    assert_eq!(
        last.name.as_ref().unwrap().as_str(),
        seal("workspace.name", "Split").as_str()
    );
    assert_eq!(snapshot.workspaces[0].tab_ids, [moved, first]);
}

#[tokio::test]
async fn a_closed_pane_reopens_in_its_tab_wherever_the_tab_moved() {
    use AggregateRef::{Tab, Workspace};
    // Whether the Tab leaves its Workspace empty, deleting it, or leaves another Tab behind.
    for leaves_a_tab in [false, true] {
        let pool = database().await;
        let daemon = host(&pool).await;
        let state = app(&pool);
        let (source, tab, kept) = workspace(&state, daemon).await;
        let (target, _, _) = workspace(&state, daemon).await;
        if leaves_a_tab {
            applied(
                &state,
                StoredNameCommand::TabCreate {
                    content: seal_pane(&PaneContent::Terminal),
                    workspace_id: source,
                    tab_id: TabId::new(),
                    pane_id: PaneId::new(),
                    name: None,
                    source_pane_id: None,
                },
            )
            .await;
        }
        let closed = PaneId::new();
        applied(
            &state,
            split(
                tab,
                kept,
                closed,
                SplitAxis::Horizontal,
                5000,
                PaneContent::Terminal,
            ),
        )
        .await;
        let close = stored_request(close_pane(tab, closed));
        let closed_item_id = close.mutation_id.as_uuid();
        mutate_layout(&state, close).await.unwrap();
        applied(
            &state,
            StoredNameCommand::TabMoveToWorkspace {
                workspace_id: source,
                tab_id: tab,
                target_workspace_id: target,
                position: 1,
            },
        )
        .await;

        let MutationReceipt::Applied { revisions, .. } = applied(
            &state,
            StoredNameCommand::ClosedItemRestore { closed_item_id },
        )
        .await
        else {
            unreachable!()
        };
        assert_eq!(
            revisions
                .into_iter()
                .map(|r| r.aggregate)
                .collect::<Vec<_>>(),
            [Tab { id: tab }, Workspace { id: target }]
        );
        let snapshot = layout(&pool).await;
        assert_eq!(
            snapshot.workspaces.len(),
            if leaves_a_tab { 2 } else { 1 },
            "{:?}",
            snapshot.workspaces
        );
        let restored = stored_tab(&state, tab).await;
        assert_eq!(restored.workspace_id, target);
        assert_eq!(restored.panes.len(), 2);
    }
}

#[tokio::test]
async fn agent_projection_close_is_atomic() {
    let pool = database().await;
    let daemon = host(&pool).await;
    let state = app(&pool);
    let (_, tab, terminal) = workspace(&state, daemon).await;
    let (root, child) = (PaneId::new(), PaneId::new());
    applied(
        &state,
        split(
            tab,
            terminal,
            root,
            SplitAxis::Vertical,
            5000,
            PaneContent::Terminal,
        ),
    )
    .await;
    convert(&state, daemon, root, agent("codex", "parent")).await;
    assert_eq!(
        projection(&state, daemon, root, child).await.unwrap(),
        child
    );
    let mut updates = state.hub.subscribe();
    let MutationReceipt::Applied { sequence, .. } = applied(&state, close_pane(tab, root)).await
    else {
        unreachable!()
    };
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence }
    );
    assert!(updates.try_recv().is_err());
    let tab = stored_tab(&state, tab).await;
    assert_eq!(tab.panes.keys().copied().collect::<Vec<_>>(), [terminal]);
    let archive: String = sqlx::query_scalar("SELECT sealed_snapshot_json FROM closed_items")
        .fetch_one(&pool)
        .await
        .unwrap();
    let archive: stoa_protocol::StoredClosedSnapshot = serde_json::from_str(&archive).unwrap();
    assert_eq!(archive.tabs[0].panes.len(), 2);
    assert!(
        archive.tabs[0]
            .panes
            .iter()
            .any(|pane| pane.origin == root.to_string())
    );
    assert!(
        archive.tabs[0]
            .panes
            .iter()
            .any(|pane| pane.origin == child.to_string())
    );
}

#[tokio::test]
async fn a_cleared_root_agent_gives_its_place_to_a_draft() {
    let pool = database().await;
    let daemon = host(&pool).await;
    let state = app(&pool);
    let (_, tab, terminal) = workspace(&state, daemon).await;
    let (root, child, draft) = (PaneId::new(), PaneId::new(), PaneId::new());
    applied(
        &state,
        split(
            tab,
            terminal,
            root,
            SplitAxis::Vertical,
            3000,
            PaneContent::Terminal,
        ),
    )
    .await;
    convert(&state, daemon, root, agent("claude", "native")).await;
    state
        .hub
        .set_pane_notifications(root, stoa_protocol::AgentNotificationMode::Questions)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projection(&state, daemon, root, child).await.unwrap(),
        child
    );
    let target = serde_json::json!({"kind":"draft","draftId":"fresh","attachments":[],"newAgent":true,
        "setup":{"provider":"claude","cwd":"/repo","model":"opus"}});
    let draft_content = work(root, "claude", "/repo", target);
    let clear = |pane_id, content: &PaneContent| StoredNameCommand::TabReplaceRootAgentWithDraft {
        tab_id: tab,
        pane_id,
        new_pane_id: draft,
        content: seal_pane(content),
        summary: seal("closed.summary", "Root"),
        contexts: BTreeMap::new(),
    };
    for (pane, content) in [
        (terminal, draft_content.clone()),
        (child, draft_content.clone()),
        (root, PaneContent::Terminal),
    ] {
        assert!(matches!(
            mutate_layout(&state, stored_request(clear(pane, &content))).await,
            Err(AppError::InvalidRequest(_))
        ));
    }
    let mut tx = pool.begin().await.unwrap();
    let (_, effects) = super::stored_names::close_sealed(
        &mut tx,
        daemon,
        &stored_request(clear(root, &draft_content)),
    )
    .await
    .unwrap();
    let labels = HashMap::from([(root, "root"), (child, "projection")]);
    assert_eq!(
        effect_lines(&effects, &labels),
        ["closeAgent projection", "closeAgent root"]
    );
    tx.rollback().await.unwrap();
    sqlx::query("INSERT INTO access_bundles(id) VALUES (?)")
        .bind(Uuid::nil().to_string())
        .execute(&pool)
        .await
        .unwrap();
    let mut updates = state.hub.subscribe();
    let MutationReceipt::Applied {
        sequence,
        revisions,
    } = applied(&state, clear(root, &draft_content)).await
    else {
        unreachable!()
    };
    assert_eq!(revisions.len(), 1);
    assert_eq!(revisions[0].aggregate, AggregateRef::Tab { id: tab });
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence }
    );
    let tab = stored_tab(&state, tab).await;
    assert_eq!(revisions[0].revision, tab.revision);
    assert_eq!(
        tab.layout,
        LayoutNode::Split {
            axis: SplitAxis::Vertical,
            ratio: 3000,
            first: Box::new(LayoutNode::Leaf { pane_id: terminal }),
            second: Box::new(LayoutNode::Leaf { pane_id: draft })
        }
    );
    assert_eq!(open_pane(&tab.panes[&draft].content), draft_content);
    assert_eq!(tab.panes.len(), 2);
    convert(&state, daemon, draft, agent("claude", "after-clear")).await;
    assert_eq!(
        crate::notification_ledger::pane_notification_mode(
            &mut pool.acquire().await.unwrap(),
            draft
        )
        .await
        .unwrap(),
        Some(stoa_protocol::AgentNotificationMode::Questions),
    );
}

#[tokio::test]
async fn daemon_metadata_updates_replace_the_host() {
    let pool = database().await;
    let daemon_id = host(&pool).await;
    let state = app(&pool);
    let (_, _, _) = workspace(&state, daemon_id).await;
    let cookie = crate::tests::harness::add_device(&pool, "studio", &[daemon_id]).await;
    let mut headers = HeaderMap::new();
    headers.insert("origin", crate::tests::harness::ORIGIN.parse().unwrap());
    headers.insert("cookie", cookie.parse().unwrap());
    let profile = stoa_protocol::HostProfile {
        name: "Studio".into(),
    };
    let packed = seal("host.profile", &profile);
    let mut updates = state.hub.subscribe();
    let before = crate::state::latest_sequence(&pool).await.unwrap();
    let request = stoa_protocol::HostProfileUpdate {
        profile: packed.clone(),
        expected_revision: Revision::default(),
    };
    assert_eq!(
        crate::host_profile::update(
            State(state.clone()),
            Path(daemon_id),
            headers.clone(),
            Json(request.clone())
        )
        .await
        .unwrap(),
        StatusCode::NO_CONTENT
    );
    let sequence = crate::state::latest_sequence(&pool).await.unwrap();
    assert_eq!(sequence.get(), before.get() + 1);
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence }
    );
    assert!(matches!(
        crate::host_profile::update(
            State(state.clone()),
            Path(daemon_id),
            headers,
            Json(request)
        )
        .await,
        Err(AppError::Conflict(_))
    ));
    assert!(updates.try_recv().is_err());
    let (stored, revision): (String, i64) =
        sqlx::query_as("SELECT sealed_profile,revision FROM daemons WHERE id=?")
            .bind(daemon_id.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(revision, 1);
    assert_eq!(stored, packed.as_str());
    assert_eq!(
        open::<stoa_protocol::HostProfile>(&stored.try_into().unwrap(), "host.profile"),
        profile
    );
}

#[tokio::test]
async fn each_pane_kind_closes_its_own_runtime_whatever_closes_it() {
    let pool = database().await;
    let daemon = host(&pool).await;
    let state = app(&pool);
    let (workspace, tab, terminal) = workspace(&state, daemon).await;
    let [git, root, child, work_pane, preview, other] = [(); 6].map(|_| PaneId::new());
    for (pane, content) in [
        (
            git,
            PaneContent::Git {
                path: "/repo".into(),
            },
        ),
        (root, PaneContent::Terminal),
        (
            work_pane,
            work(
                terminal,
                "codex",
                "/repo",
                serde_json::json!({"kind":"files"}),
            ),
        ),
        (
            preview,
            PaneContent::Browser {
                url: "http://localhost:8000/".into(),
                host_preview: true,
            },
        ),
    ] {
        applied(
            &state,
            split(tab, terminal, pane, SplitAxis::Horizontal, 5000, content),
        )
        .await;
    }
    convert(&state, daemon, root, agent("codex", "thread")).await;
    assert_eq!(
        projection(&state, daemon, root, child).await.unwrap(),
        child
    );
    let other_tab = TabId::new();
    applied(
        &state,
        StoredNameCommand::TabCreate {
            content: seal_pane(&PaneContent::Terminal),
            workspace_id: workspace,
            tab_id: other_tab,
            pane_id: other,
            name: None,
            source_pane_id: None,
        },
    )
    .await;
    let labels = HashMap::from([
        (terminal, "terminal"),
        (git, "git"),
        (root, "root"),
        (child, "projection"),
        (work_pane, "work"),
        (other, "other"),
        (preview, "preview"),
    ]);
    let whole = vec![
        "closeAgent projection",
        "closeAgent root",
        "closeAgent work",
        "closeTerminal git",
        "closeTerminal terminal",
        "forgetPreview preview",
    ];
    let mut all = whole.clone();
    all.push("closeTerminal other");
    all.sort();
    for (command, expected) in [
        (close_workspace(workspace), all),
        (close_tab(tab), whole),
        (close_tab(other_tab), vec!["closeTerminal other"]),
        (
            close_pane(tab, root),
            vec!["closeAgent projection", "closeAgent root"],
        ),
        (close_pane(tab, terminal), vec!["closeTerminal terminal"]),
        (close_pane(tab, git), vec!["closeTerminal git"]),
        (close_pane(tab, child), vec!["closeAgent projection"]),
        (close_pane(tab, work_pane), vec!["closeAgent work"]),
        (close_pane(tab, preview), vec!["forgetPreview preview"]),
    ] {
        let mut tx = pool.begin().await.unwrap();
        let (_, effects) =
            super::stored_names::close_sealed(&mut tx, daemon, &stored_request(command.clone()))
                .await
                .unwrap();
        for effect in &effects {
            let (RuntimeEffect::CloseTerminal { daemon_id, .. }
            | RuntimeEffect::CloseAgent { daemon_id, .. }
            | RuntimeEffect::ForgetPreview { daemon_id, .. }) = effect;
            assert_eq!(*daemon_id, daemon);
        }
        assert_eq!(effect_lines(&effects, &labels), expected, "{command:?}");
        tx.rollback().await.unwrap();
    }
}

#[tokio::test]
async fn every_command_reports_the_aggregates_it_changes() {
    use AggregateRef::{Tab, Workspace, WorkspaceIndex};
    let pool = database().await;
    let host = host(&pool).await;
    let state = app(&pool);
    let (w1, w2) = (WorkspaceId::new(), WorkspaceId::new());
    let (t1, t2, t3, t4) = (TabId::new(), TabId::new(), TabId::new(), TabId::new());
    let [p1, p2, p3, p4, p5, p6] = [(); 6].map(|_| PaneId::new());
    let check = |sequence, previous: stoa_domain::GlobalSequence| {
        assert_eq!(
            sequence,
            stoa_domain::GlobalSequence::new(previous.get() + 1).unwrap()
        )
    };
    let commands = [
        (
            StoredNameCommand::WorkspaceCreate {
                daemon_id: host,
                workspace_id: w1,
                tab_id: t1,
                pane_id: p1,
                name: Some(seal("workspace.name", "Work")),
            },
            vec![
                (WorkspaceIndex, 1),
                (Workspace { id: w1 }, 0),
                (Tab { id: t1 }, 0),
            ],
        ),
        (
            StoredNameCommand::WorkspaceRename {
                workspace_id: w1,
                name: Some(seal("workspace.name", "Renamed")),
            },
            vec![(Workspace { id: w1 }, 1)],
        ),
        (
            StoredNameCommand::WorkspaceReorder {
                workspace_id: w1,
                position: 0,
            },
            vec![(WorkspaceIndex, 2)],
        ),
        (
            StoredNameCommand::TabCreate {
                content: seal_pane(&PaneContent::Terminal),
                workspace_id: w1,
                tab_id: t2,
                pane_id: p2,
                name: None,
                source_pane_id: None,
            },
            vec![(Workspace { id: w1 }, 2), (Tab { id: t2 }, 0)],
        ),
        (
            StoredNameCommand::TabRename {
                tab_id: t2,
                name: Some(seal("tab.name", "Renamed")),
            },
            vec![(Tab { id: t2 }, 1)],
        ),
        (
            StoredNameCommand::TabReorder {
                workspace_id: w1,
                tab_id: t2,
                position: 0,
            },
            vec![(Workspace { id: w1 }, 3)],
        ),
        (
            split(
                t1,
                p1,
                p3,
                SplitAxis::Vertical,
                3000,
                PaneContent::Git {
                    path: "/repo".into(),
                },
            ),
            vec![(Tab { id: t1 }, 1)],
        ),
    ];
    let mut previous = crate::state::latest_sequence(&pool).await.unwrap();
    let mut updates = state.hub.subscribe();
    for (command, expected) in commands {
        let MutationReceipt::Applied {
            sequence,
            revisions,
        } = applied(&state, command).await
        else {
            unreachable!()
        };
        check(sequence, previous);
        previous = sequence;
        assert_eq!(
            updates.try_recv().unwrap(),
            ServerMessage::SnapshotRequired { sequence }
        );
        assert_eq!(
            revisions
                .into_iter()
                .map(|r| (r.aggregate, r.revision.get()))
                .collect::<Vec<_>>(),
            expected
        );
    }

    // Daemon endpoints report their writes through the same sequenced snapshot boundary.
    let pending = format!("{}{p1}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX);
    convert(&state, host, p1, agent("claude", &pending)).await;
    let Json(()) = crate::agent_panes::bind_session(
        State(state.clone()),
        Path((host, p1)),
        daemon_headers(),
        Json(stoa_protocol::StoredAgentBind {
            content: agent("claude", "native"),
            retiring_tags: Vec::new(),
        }),
    )
    .await
    .unwrap();
    assert_eq!(projection(&state, host, p1, p4).await.unwrap(), p4);
    let daemon_tab = stored_tab(&state, t1).await;
    assert_eq!(daemon_tab.revision.get(), 4);
    assert_eq!(daemon_tab.panes[&p1].content, agent("claude", "native"));
    assert!(daemon_tab.panes.contains_key(&p4));
    let mut daemon_events = Vec::new();
    while let Ok(event) = updates.try_recv() {
        if let ServerMessage::SnapshotRequired { sequence } = event {
            daemon_events.push(sequence);
        }
    }
    assert_eq!(daemon_events.len(), 3);
    for sequence in daemon_events {
        check(sequence, previous);
        previous = sequence;
    }

    let commands = [
        (
            open_work(
                t1,
                p1,
                p1,
                p5,
                None,
                work(
                    p1,
                    "claude",
                    "/repo",
                    serde_json::json!({"kind":"file","path":"readme.md"}),
                ),
            ),
            vec![(Tab { id: t1 }, 5)],
        ),
        (
            open_work(
                t1,
                p1,
                p1,
                p6,
                Some((w2, t3)),
                work(
                    p1,
                    "claude",
                    "/repo",
                    serde_json::json!({"kind":"draft","draftId":"1","attachments":[]}),
                ),
            ),
            vec![
                (WorkspaceIndex, 3),
                (Workspace { id: w2 }, 0),
                (Tab { id: t3 }, 0),
            ],
        ),
    ];
    for (command, expected) in commands {
        let MutationReceipt::Applied {
            sequence,
            revisions,
        } = applied(&state, command).await
        else {
            unreachable!()
        };
        check(sequence, previous);
        previous = sequence;
        assert_eq!(
            updates.try_recv().unwrap(),
            ServerMessage::SnapshotRequired { sequence }
        );
        assert_eq!(
            revisions
                .into_iter()
                .map(|r| (r.aggregate, r.revision.get()))
                .collect::<Vec<_>>(),
            expected
        );
    }
    let mut expanded = stored_tab(&state, t1).await.layout;
    if let LayoutNode::Split { ratio, .. } = &mut expanded {
        *ratio = 6000;
    }
    for (command, expected) in [
        (
            StoredNameCommand::TabResizeSplit {
                tab_id: t1,
                layout: expanded,
            },
            vec![(Tab { id: t1 }, 6)],
        ),
        (
            StoredNameCommand::TabMovePane {
                workspace_id: w1,
                source_tab_id: t1,
                target_tab_id: t2,
                pane_id: p5,
                target_pane_id: p2,
                axis: SplitAxis::Vertical,
                before: false,
            },
            vec![(Tab { id: t1 }, 7), (Tab { id: t2 }, 2)],
        ),
        (
            StoredNameCommand::TabMovePaneToNewTab {
                workspace_id: w1,
                source_tab_id: t2,
                tab_id: t4,
                pane_id: p2,
                name: None,
            },
            vec![
                (Tab { id: t2 }, 3),
                (Workspace { id: w1 }, 4),
                (Tab { id: t4 }, 0),
            ],
        ),
        (close_pane(t1, p1), vec![(Tab { id: t1 }, 9)]),
        (close_tab(t4), vec![(Workspace { id: w1 }, 5)]),
    ] {
        let MutationReceipt::Applied {
            sequence,
            revisions,
        } = applied(&state, command).await
        else {
            unreachable!()
        };
        check(sequence, previous);
        previous = sequence;
        assert_eq!(
            updates.try_recv().unwrap(),
            ServerMessage::SnapshotRequired { sequence }
        );
        assert_eq!(
            revisions
                .into_iter()
                .map(|r| (r.aggregate, r.revision.get()))
                .collect::<Vec<_>>(),
            expected
        );
    }
    let archived = stored_request(close_workspace(w2));
    let id = archived.mutation_id.as_uuid();
    let MutationReceipt::Applied {
        sequence,
        revisions,
    } = mutate_layout(&state, archived).await.unwrap()
    else {
        unreachable!()
    };
    check(sequence, previous);
    assert_eq!(revisions[0].aggregate, WorkspaceIndex);
    assert_eq!(revisions[0].revision.get(), 4);
    let after_close = layout(&pool).await;
    assert!(after_close.workspaces.iter().all(|w| w.id != w2));
    assert!(
        after_close
            .tabs
            .iter()
            .all(|tab| tab.id != t3 && tab.id != t4)
    );
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::SnapshotRequired { sequence }
    );
    let MutationReceipt::Applied {
        sequence: restored_sequence,
        revisions,
    } = applied(
        &state,
        StoredNameCommand::ClosedItemRestore { closed_item_id: id },
    )
    .await
    else {
        unreachable!()
    };
    check(restored_sequence, sequence);
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::SnapshotRequired {
            sequence: restored_sequence
        }
    );
    assert_eq!(
        updates.try_recv().unwrap(),
        ServerMessage::IdentitiesChanged
    );
    let restored = layout(&pool).await;
    let new = restored.workspaces.iter().find(|w| w.id != w1).unwrap();
    assert_ne!(new.id, w2);
    assert_eq!(
        revisions
            .into_iter()
            .map(|r| (r.aggregate, r.revision.get()))
            .collect::<Vec<_>>(),
        [
            (WorkspaceIndex, 5),
            (Tab { id: new.tab_ids[0] }, 0),
            (Workspace { id: new.id }, 1)
        ]
    );
    assert!(
        super::replay_after(&pool, stoa_domain::GlobalSequence::default())
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn splits_put_the_new_pane_after_its_source_with_its_content() {
    use SplitAxis::{Horizontal, Vertical};
    let pool = database().await;
    let daemon = host(&pool).await;
    let state = app(&pool);
    let (_, tab, p1) = workspace(&state, daemon).await;
    let [p2, p3, p4, p5, p6] = [(); 5].map(|_| PaneId::new());
    let git = PaneContent::Git {
        path: "/repo".into(),
    };
    let draft = work(
        p1,
        "grok",
        "/repo/app",
        serde_json::json!({"kind":"draft","draftId":p4,"attachments":[],"newAgent":true}),
    );
    let files = work(p4, "grok", "/repo", serde_json::json!({"kind":"files"}));
    let mut messages = state.hub.subscribe();
    for command in [
        split(tab, p1, p2, Vertical, 3000, PaneContent::Terminal),
        split(tab, p2, p3, Horizontal, 2000, git.clone()),
        split(tab, p1, p4, Vertical, 7000, draft.clone()),
        open_work(tab, p4, p3, p5, None, files.clone()),
    ] {
        let MutationReceipt::Applied { sequence, .. } = applied(&state, command).await else {
            unreachable!()
        };
        assert_eq!(
            messages.try_recv().unwrap(),
            ServerMessage::SnapshotRequired { sequence }
        );
    }
    convert(&state, daemon, p1, agent("codex", "thread")).await;
    assert_eq!(projection(&state, daemon, p1, p6).await.unwrap(), p6);
    let leaf = |pane_id| LayoutNode::Leaf { pane_id };
    let node = |axis, ratio, first, second| LayoutNode::Split {
        axis,
        ratio,
        first: Box::new(first),
        second: Box::new(second),
    };
    let before = stored_tab(&state, tab).await;
    assert_eq!(before.revision.get(), 6);
    assert_eq!(
        before.layout,
        node(
            Vertical,
            3000,
            node(
                Vertical,
                7000,
                node(Horizontal, 5000, leaf(p1), leaf(p6)),
                leaf(p4)
            ),
            node(
                Horizontal,
                2000,
                leaf(p2),
                node(Horizontal, 5000, leaf(p3), leaf(p5))
            )
        )
    );
    assert_eq!(before.panes.len(), 6);
    for (id, expected) in [
        (p2, PaneContent::Terminal),
        (p3, git),
        (p4, draft),
        (p5, files),
    ] {
        assert_eq!(open_pane(&before.panes[&id].content), expected);
    }
    assert_eq!(before.panes[&p1].content, agent("codex", "thread"));
    assert_eq!(
        open_pane(&before.panes[&p6].content),
        PaneContent::SubagentProjection {
            parent_pane_id: p1,
            provider: "codex".into(),
            provider_subagent_id: "child".into()
        }
    );
    for (command, message) in [
        (
            split(tab, p1, PaneId::new(), Vertical, 0, PaneContent::Terminal),
            "split ratio must be between 1 and 9999",
        ),
        (
            split(
                tab,
                PaneId::new(),
                PaneId::new(),
                Vertical,
                0,
                PaneContent::Terminal,
            ),
            "split ratio must be between 1 and 9999",
        ),
        (
            split(
                tab,
                PaneId::new(),
                PaneId::new(),
                Vertical,
                10,
                PaneContent::Terminal,
            ),
            "pane does not exist",
        ),
        (
            split(tab, p1, p2, Vertical, 10, PaneContent::Terminal),
            "pane already exists",
        ),
        (
            open_work(
                tab,
                p4,
                p3,
                p2,
                None,
                work(p4, "grok", "/repo", serde_json::json!({"kind":"files"})),
            ),
            "pane already exists",
        ),
    ] {
        assert!(
            matches!(mutate_layout(&state,stored_request(command)).await, Err(AppError::InvalidRequest(found)) if found==message)
        );
    }
    assert!(matches!(
        projection(&state, daemon, PaneId::new(), PaneId::new()).await,
        Err(AppError::NotFound)
    ));
    let collision = crate::agent_panes::create_projection(
        State(state.clone()),
        Path(daemon),
        daemon_headers(),
        Json(stoa_protocol::StoredSubagentCreate {
            operation_id: Uuid::now_v7(),
            parent_pane_id: p1,
            pane_id: p5,
            retiring_tags: Vec::new(),
            content: seal_pane(&PaneContent::SubagentProjection {
                parent_pane_id: p1,
                provider: "codex".into(),
                provider_subagent_id: "other".into(),
            }),
        }),
    );
    assert!(matches!(collision.await, Err(AppError::InvalidRequest(_))));
    assert_eq!(stored_tab(&state, tab).await, before);
}
