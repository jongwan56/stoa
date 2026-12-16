//! Requests the Server forwards to a Host, and how it answers when the Host cannot serve them.
use crate::tests::harness::router;
use axum::{
    body::Body,
    http::{Request, StatusCode, header},
};
use stoa_domain::{DaemonId, PaneContent, PaneId, SplitAxis};
use stoa_protocol::{MutationReceipt, StoredNameCommand};
use tower::ServiceExt;
use uuid::Uuid;

use super::harness::{
    ORIGIN, add_host, add_host_with_credential, add_session, add_workspace, config, database,
    mutate_layout, open, open_pane, post_json, replace_fixture_pane, response_json, seal,
    seal_pane, stored_request,
};
use crate::AppState;

#[tokio::test]
async fn requests_the_host_cannot_serve_conflict_while_bad_input_is_invalid() {
    let pool = database().await;
    let cookie = add_session(&pool, "device-session").await;
    let daemon_id = add_host(&pool).await;
    let (_, tab_id, terminal) = add_workspace(&pool, daemon_id, "Work").await;
    let git = PaneId::new();
    let setup = AppState::new(pool.clone(), config());
    let split = mutate_layout(
        &setup,
        stored_request(StoredNameCommand::TabSplitPane {
            tab_id,
            pane_id: terminal,
            new_pane_id: git,
            axis: SplitAxis::Horizontal,
            ratio: 5000,
            content: seal_pane(&PaneContent::Terminal),
        }),
    )
    .await
    .unwrap();
    assert!(matches!(split, MutationReceipt::Applied { .. }));
    replace_fixture_pane(
        &pool,
        git,
        PaneContent::Git {
            path: "/repo".into(),
        },
    )
    .await;
    active_generation(&pool, daemon_id).await;
    let app = router(AppState::new(pool, config()));
    let cookie = Some(cookie.as_str());
    let origin = Some(ORIGIN);
    let split = |content| {
        stored_request(StoredNameCommand::TabSplitPane {
            tab_id,
            pane_id: terminal,
            new_pane_id: PaneId::new(),
            axis: SplitAxis::Horizontal,
            ratio: 5_000,
            content,
        })
    };
    let path = format!("/api/daemons/{daemon_id}/rpc");
    let git_query = |pane| sealed_request("gitQuery", Some(pane), Uuid::now_v7());
    // A request that names no language is answered in English.
    let no_response = stoa_text::text_in(stoa_text::Language::En, "server.hosts.noResponse", &[]);
    let not_git = stoa_text::text_in(stoa_text::Language::En, "server.hosts.notGitPane", &[]);
    let cases = [
        (
            post_json(&path, &git_query(git), origin, cookie),
            StatusCode::CONFLICT,
            no_response.as_str(),
        ),
        (
            post_json(&path, &git_query(terminal), origin, cookie),
            StatusCode::BAD_REQUEST,
            not_git.as_str(),
        ),
        (
            post_json(
                &path,
                &sealed_request("preparePane", Some(terminal), Uuid::now_v7()),
                origin,
                cookie,
            ),
            StatusCode::CONFLICT,
            no_response.as_str(),
        ),
        (
            post_json(
                "/api/mutations",
                &split(stoa_protocol::StoredPaneContent {
                    structure: stoa_protocol::PaneStructure::Git,
                    sealed: None,
                    session_tag: None,
                    subagent_tag: None,
                }),
                origin,
                cookie,
            ),
            StatusCode::BAD_REQUEST,
            "invalid split Pane content",
        ),
    ];
    for (request, status, message) in cases {
        let path = request.uri().path().to_owned();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status, "{path}");
        let body: stoa_protocol::ErrorResponse = response_json(response).await;
        let code = if status == StatusCode::CONFLICT {
            "conflict"
        } else {
            "invalid_request"
        };
        assert_eq!((body.code.as_str(), body.message.as_str()), (code, message));
    }
}

#[tokio::test]
async fn only_matching_git_transfer_and_cli_update_headers_extend_the_relay_wait() {
    use std::time::Duration;
    use stoa_protocol::{
        DaemonConnectionStatus, DaemonServerMessage, GIT_TRANSFER_OPERATION_TIMEOUT, HostRpcResult,
    };

    let pool = database().await;
    let daemon = add_host(&pool).await;
    let cookie = add_session(&pool, "device").await;
    let (_, _, pane) = add_workspace(&pool, daemon, "repo").await;
    replace_fixture_pane(
        &pool,
        pane,
        PaneContent::Git {
            path: "/repo".into(),
        },
    )
    .await;
    active_generation(&pool, daemon).await;
    let state = AppState::new(pool, config());
    let (registration, mut commands, _) = state
        .hub
        .register_daemon_control(daemon, Uuid::now_v7(), None, DaemonConnectionStatus::Online)
        .await;
    let app = router(state.clone());
    let path = format!("/api/daemons/{daemon}/rpc");
    let git = ("gitQuery", Some(pane));
    let after_normal_wait = Duration::from_secs(21);
    let operation = GIT_TRANSFER_OPERATION_TIMEOUT;
    let transfer = Some("X-Stoa-Git-Transfer");
    let update = Some("X-Stoa-Cli-Update");
    let agents = ("hostAgents", None);
    for ((kind, pane), marked, delay, expected) in [
        (git, transfer, operation, StatusCode::OK),
        (
            git,
            transfer,
            operation + after_normal_wait,
            StatusCode::CONFLICT,
        ),
        (git, None, after_normal_wait, StatusCode::CONFLICT),
        (git, update, after_normal_wait, StatusCode::CONFLICT),
        (agents, transfer, after_normal_wait, StatusCode::CONFLICT),
        (agents, None, after_normal_wait, StatusCode::CONFLICT),
        (agents, update, Duration::from_secs(300), StatusCode::OK),
        (
            agents,
            update,
            Duration::from_secs(321),
            StatusCode::CONFLICT,
        ),
    ] {
        let request_id = Uuid::now_v7();
        let mut request = post_json(
            &path,
            &sealed_request(kind, pane, request_id),
            Some(ORIGIN),
            Some(&cookie),
        );
        if let Some(header) = marked {
            request.headers_mut().insert(header, "1".parse().unwrap());
        }
        let pending = tokio::spawn(app.clone().oneshot(request));
        let Some(DaemonServerMessage::SealedHostRpc { request, .. }) =
            tokio::time::timeout(Duration::from_secs(3), commands.recv())
                .await
                .expect("request was dispatched")
        else {
            panic!("expected sealed Host RPC");
        };
        assert_eq!(request.request_id, request_id);
        tokio::time::pause();
        tokio::time::sleep(delay).await;
        tokio::time::resume();
        let reply = HostRpcResult {
            request_id,
            sealed: opaque(&format!("rpc.{kind}.result")),
        };
        state
            .hub
            .answer_sealed_rpc(daemon, registration, reply.clone())
            .await;
        let response = pending.await.unwrap().unwrap();
        assert_eq!(
            response.status(),
            expected,
            "{kind}, marked={marked:?}, delay={delay:?}"
        );
        if expected == StatusCode::OK {
            assert_eq!(response_json::<HostRpcResult>(response).await, reply);
        } else {
            let error: stoa_protocol::ErrorResponse = response_json(response).await;
            assert_eq!(
                error.message,
                stoa_text::text_in(stoa_text::Language::En, "server.hosts.noResponse", &[])
            );
        }
    }
}

#[tokio::test]
async fn host_settings_require_a_device_and_origin_before_dispatch() {
    let pool = database().await;
    let daemon = add_host(&pool).await;
    let cookie = &add_session(&pool, "device").await;
    active_generation(&pool, daemon).await;
    let state = AppState::new(pool, config());
    let app = router(state);
    let path = format!("/api/daemons/{daemon}/rpc");
    for kind in ["hostAgents", "hostJobs"] {
        let body = sealed_request(kind, None, Uuid::now_v7());
        for (origin, session) in [
            (Some("https://evil.example.com"), Some(cookie.as_str())),
            (Some(ORIGIN), None),
        ] {
            let response = app
                .clone()
                .oneshot(post_json(&path, &body, origin, session))
                .await
                .unwrap();
            assert!(matches!(
                response.status(),
                StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED
            ));
        }
        // An offline Host refuses after authorization.
        let response = app
            .clone()
            .oneshot(post_json(&path, &body, Some(ORIGIN), Some(cookie)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
    }
}

#[tokio::test]
async fn a_daemon_opens_one_fork_pane_per_operation_for_its_own_root_agent() {
    let pool = database().await;
    let daemon_id = add_host_with_credential(&pool, "fork-credential").await;
    let other = add_host_with_credential(&pool, "other-credential").await;
    let (_, tab_id, source) = add_workspace(&pool, daemon_id, "Work").await;
    active_generation(&pool, daemon_id).await;
    active_generation(&pool, other).await;
    replace_fixture_pane(
        &pool,
        source,
        PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: Some("native-source".into()),
            origin: None,
        },
    )
    .await;
    let app = router(AppState::new(pool.clone(), config()));
    let fork = stoa_protocol::StoredAgentFork {
        operation_id: Uuid::now_v7(),
        source_pane_id: source,
        pane_id: PaneId::new(),
        content: agent_content("codex", "native-fork"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::AgentForkPlacement::Beside,
    };
    let post = |daemon: DaemonId, credential: &str| {
        Request::post(format!("/api/daemons/{daemon}/agent-forks"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, format!("Bearer {credential}"))
            .body(Body::from(serde_json::to_vec(&fork).unwrap()))
            .unwrap()
    };

    for _ in 0..2 {
        let response = app
            .clone()
            .oneshot(post(daemon_id, "fork-credential"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let created: stoa_protocol::DaemonAgentForkCreateResponse = response_json(response).await;
        assert_eq!(created.pane_id, fork.pane_id);
    }
    let panes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM panes WHERE tab_id = ?")
        .bind(tab_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(panes, 2);
    let foreign = app
        .clone()
        .oneshot(post(other, "other-credential"))
        .await
        .unwrap();
    assert_eq!(foreign.status(), StatusCode::NOT_FOUND);
    let unauthenticated = app
        .oneshot(post(daemon_id, "other-credential"))
        .await
        .unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_daemon_lists_its_layout_opens_root_agents_at_each_placement_and_closes_its_panes() {
    let pool = database().await;
    let daemon_id = add_host_with_credential(&pool, "cli-credential").await;
    let other_daemon = add_host_with_credential(&pool, "other-cli-credential").await;
    let (workspace_id, tab_id, terminal_pane) = add_workspace(&pool, daemon_id, "Main").await;
    let (other_workspace, _, other_pane) = add_workspace(&pool, other_daemon, "Foreign").await;
    active_generation(&pool, daemon_id).await;
    active_generation(&pool, other_daemon).await;
    let state = AppState::new(pool.clone(), config());
    let (_registration, mut commands, _) = state
        .hub
        .register_daemon_control(
            daemon_id,
            Uuid::now_v7(),
            None,
            stoa_protocol::DaemonConnectionStatus::Online,
        )
        .await;
    let app = router(state);

    let open_post = |daemon: DaemonId, credential: &str, body: &stoa_protocol::StoredAgentOpen| {
        Request::post(format!("/api/daemons/{daemon}/agent-panes/open"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, format!("Bearer {credential}"))
            .body(Body::from(serde_json::to_vec(body).unwrap()))
            .unwrap()
    };

    // 1. NewTab in existing workspace (and idempotent retry).
    let new_tab_req = stoa_protocol::StoredAgentOpen {
        operation_id: Uuid::now_v7(),
        pane_id: PaneId::new(),
        content: agent_content("codex", "thread-new-tab"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::DaemonAgentPanePlacement::NewTab { workspace_id },
        notifications: None,
    };
    let missing_workspace_req = stoa_protocol::StoredAgentOpen {
        placement: stoa_protocol::DaemonAgentPanePlacement::NewTab {
            workspace_id: stoa_domain::WorkspaceId::new(),
        },
        ..new_tab_req.clone()
    };
    let missing_workspace = app
        .clone()
        .oneshot(open_post(
            daemon_id,
            "cli-credential",
            &missing_workspace_req,
        ))
        .await
        .unwrap();
    assert_eq!(missing_workspace.status(), StatusCode::NOT_FOUND);
    let error: stoa_protocol::ErrorResponse = response_json(missing_workspace).await;
    assert_eq!(error.code, "workspace_not_found");
    assert_eq!(
        error.message,
        stoa_text::text_in(
            stoa_text::Language::En,
            "server.errors.workspaceNotFound",
            &[]
        )
    );
    let mut new_tab_id = None;
    for _ in 0..2 {
        let response = app
            .clone()
            .oneshot(open_post(daemon_id, "cli-credential", &new_tab_req))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let opened: stoa_protocol::DaemonRootAgentPaneOpenResponse = response_json(response).await;
        assert_eq!(opened.daemon_id, daemon_id);
        assert_eq!(opened.workspace_id, workspace_id);
        assert_eq!(opened.pane_id, new_tab_req.pane_id);
        assert_ne!(opened.tab_id, tab_id);
        new_tab_id = Some(opened.tab_id);
    }
    let new_tab_id = new_tab_id.unwrap();

    // 2. Beside an existing Pane (with questions-only notification mode).
    let beside_req = stoa_protocol::StoredAgentOpen {
        operation_id: Uuid::now_v7(),
        pane_id: PaneId::new(),
        content: agent_content("claude", "stoa-pending:beside"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::DaemonAgentPanePlacement::Beside {
            pane_id: terminal_pane,
        },
        notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
    };
    let response = app
        .clone()
        .oneshot(open_post(daemon_id, "cli-credential", &beside_req))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let beside: stoa_protocol::DaemonRootAgentPaneOpenResponse = response_json(response).await;
    assert_eq!(beside.workspace_id, workspace_id);
    assert_eq!(beside.tab_id, tab_id);
    assert_eq!(beside.pane_id, beside_req.pane_id);
    assert_eq!(
        beside.notifications,
        stoa_protocol::AgentNotificationMode::Questions
    );

    // 2b. Below an existing Pane splits vertically in the same Tab.
    let below_req = stoa_protocol::StoredAgentOpen {
        operation_id: Uuid::now_v7(),
        pane_id: PaneId::new(),
        content: agent_content("antigravity", "agy-below"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::DaemonAgentPanePlacement::Below {
            pane_id: beside.pane_id,
        },
        notifications: None,
    };
    let response = app
        .clone()
        .oneshot(open_post(daemon_id, "cli-credential", &below_req))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let below: stoa_protocol::DaemonRootAgentPaneOpenResponse = response_json(response).await;
    assert_eq!(below.workspace_id, workspace_id);
    assert_eq!(below.tab_id, tab_id);
    assert_eq!(below.pane_id, below_req.pane_id);

    // 3. InTab appends to the target Tab.
    let in_tab_req = stoa_protocol::StoredAgentOpen {
        operation_id: Uuid::now_v7(),
        pane_id: PaneId::new(),
        content: agent_content("antigravity", "agy-in-tab"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::DaemonAgentPanePlacement::InTab { tab_id: new_tab_id },
        notifications: None,
    };
    let response = app
        .clone()
        .oneshot(open_post(daemon_id, "cli-credential", &in_tab_req))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let in_tab: stoa_protocol::DaemonRootAgentPaneOpenResponse = response_json(response).await;
    assert_eq!(in_tab.tab_id, new_tab_id);

    // 4. NewWorkspace creates a new Workspace on this Host with an optional name.
    let new_ws_req = stoa_protocol::StoredAgentOpen {
        operation_id: Uuid::now_v7(),
        pane_id: PaneId::new(),
        content: agent_content("codex", "thread-new-ws"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::DaemonAgentPanePlacement::NewWorkspace {
            name: Some(seal("workspace.name", "Jobs")),
        },
        notifications: None,
    };
    let response = app
        .clone()
        .oneshot(open_post(daemon_id, "cli-credential", &new_ws_req))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let new_ws: stoa_protocol::DaemonRootAgentPaneOpenResponse = response_json(response).await;
    assert_ne!(new_ws.workspace_id, workspace_id);

    // Foreign workspace placement is forbidden.
    let foreign_req = stoa_protocol::StoredAgentOpen {
        operation_id: Uuid::now_v7(),
        pane_id: PaneId::new(),
        content: agent_content("codex", "thread-foreign"),
        retiring_tags: Vec::new(),
        placement: stoa_protocol::DaemonAgentPanePlacement::NewTab {
            workspace_id: other_workspace,
        },
        notifications: None,
    };
    let response = app
        .clone()
        .oneshot(open_post(daemon_id, "cli-credential", &foreign_req))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // Layout lists only this Daemon's Workspaces, Tabs, Panes and identities.
    let layout_resp = app
        .clone()
        .oneshot(
            Request::get(format!("/api/daemons/{daemon_id}/layout"))
                .header(header::AUTHORIZATION, "Bearer cli-credential")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(layout_resp.status(), StatusCode::OK);
    let layout: stoa_protocol::StoredDaemonLayout = response_json(layout_resp).await;
    assert_eq!(layout.layout.workspaces.len(), 2);
    assert!(
        layout
            .layout
            .workspaces
            .iter()
            .all(|w| w.daemon_id == daemon_id)
    );
    assert!(
        layout
            .layout
            .workspaces
            .iter()
            .any(|w| w.id == new_ws.workspace_id
                && open::<String>(w.name.as_ref().unwrap(), "workspace.name") == "Jobs")
    );
    assert_eq!(layout.layout.tabs.len(), 3);
    assert!(layout.layout.tabs.iter().any(|t| t.id == new_tab_id
        && t.panes.contains_key(&new_tab_req.pane_id)
        && t.panes.contains_key(&in_tab_req.pane_id)));
    let original_tab = layout.layout.tabs.iter().find(|t| t.id == tab_id).unwrap();
    assert!(original_tab.panes.contains_key(&below.pane_id));
    assert!(
        matches!(
            &original_tab.layout,
            stoa_domain::LayoutNode::Split {
                axis: stoa_domain::SplitAxis::Horizontal,
                second,
                ..
            } if matches!(
                second.as_ref(),
                stoa_domain::LayoutNode::Split {
                    axis: stoa_domain::SplitAxis::Vertical,
                    first,
                    second,
                    ..
                } if matches!(first.as_ref(), stoa_domain::LayoutNode::Leaf { pane_id } if *pane_id == beside.pane_id)
                    && matches!(second.as_ref(), stoa_domain::LayoutNode::Leaf { pane_id } if *pane_id == below.pane_id)
            )
        ),
        "expected vertical split for Below placement, got {:?}",
        original_tab.layout
    );

    assert_eq!(
        layout.pane_notifications.get(&beside.pane_id),
        Some(&stoa_protocol::AgentNotificationMode::Questions)
    );
    assert!(!layout.pane_notifications.contains_key(&below.pane_id));

    // Daemon notification endpoint toggles RootAgent Panes and rejects non-Agent or foreign Panes.
    let daemon_notify = |daemon: DaemonId,
                         pane: PaneId,
                         credential: &str,
                         mode: stoa_protocol::AgentNotificationMode| {
        Request::post(format!(
            "/api/daemons/{daemon}/agent-panes/{pane}/notifications"
        ))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {credential}"))
        .body(Body::from(
            serde_json::to_vec(&stoa_protocol::AgentPaneNotificationsUpdate {
                notifications: mode,
            })
            .unwrap(),
        ))
        .unwrap()
    };
    let response = app
        .clone()
        .oneshot(daemon_notify(
            daemon_id,
            beside.pane_id,
            "cli-credential",
            stoa_protocol::AgentNotificationMode::All,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let updated: stoa_protocol::AgentPaneNotificationsUpdate = response_json(response).await;
    assert_eq!(
        updated.notifications,
        stoa_protocol::AgentNotificationMode::All
    );
    let response = app
        .clone()
        .oneshot(daemon_notify(
            daemon_id,
            terminal_pane,
            "cli-credential",
            stoa_protocol::AgentNotificationMode::Questions,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = app
        .clone()
        .oneshot(daemon_notify(
            other_daemon,
            beside.pane_id,
            "other-cli-credential",
            stoa_protocol::AgentNotificationMode::Questions,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    // Web notification endpoint updates RootAgent Panes and rejects Terminal Panes.
    let session_cookie = add_session(&pool, "device-session").await;
    let web_notify = |pane: PaneId, mode: stoa_protocol::AgentNotificationMode| {
        Request::post(format!("/api/panes/{pane}/notifications"))
            .header(crate::protocol_guard::HEADER, super::harness::TEST_PROTOCOL)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ORIGIN)
            .header(header::COOKIE, &session_cookie)
            .body(Body::from(
                serde_json::to_vec(&stoa_protocol::AgentPaneNotificationsUpdate {
                    notifications: mode,
                })
                .unwrap(),
            ))
            .unwrap()
    };
    let response = app
        .clone()
        .oneshot(web_notify(
            below.pane_id,
            stoa_protocol::AgentNotificationMode::Questions,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let status: stoa_protocol::AgentPaneStatus = response_json(response).await;
    assert_eq!(status.pane_id, below.pane_id);
    assert_eq!(
        status.notifications,
        stoa_protocol::AgentNotificationMode::Questions
    );
    let response = app
        .clone()
        .oneshot(web_notify(
            terminal_pane,
            stoa_protocol::AgentNotificationMode::Questions,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    // Close own Pane triggers CloseAgent and is idempotent on repeat; closing another Host's Pane is forbidden.
    let close_req = |daemon: DaemonId, pane: PaneId, credential: &str| {
        Request::post(format!("/api/daemons/{daemon}/panes/{pane}/close"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, format!("Bearer {credential}"))
            .body(Body::from(
                serde_json::to_vec(&stoa_protocol::StoredDaemonClose {
                    operation_id: Uuid::now_v7(),
                    summary: seal("closed.summary", "Jobs"),
                    contexts: Default::default(),
                })
                .unwrap(),
            ))
            .unwrap()
    };
    let forbidden_close = app
        .clone()
        .oneshot(close_req(daemon_id, other_pane, "cli-credential"))
        .await
        .unwrap();
    assert_eq!(forbidden_close.status(), StatusCode::NOT_FOUND);

    let closed_resp = app
        .clone()
        .oneshot(close_req(daemon_id, new_ws_req.pane_id, "cli-credential"))
        .await
        .unwrap();
    assert_eq!(closed_resp.status(), StatusCode::OK);
    let closed: stoa_protocol::DaemonPaneCloseResponse = response_json(closed_resp).await;
    assert_eq!(closed.pane_id, new_ws_req.pane_id);
    assert!(closed.closed);
    assert!(matches!(
        commands.recv().await,
        Some(stoa_protocol::DaemonServerMessage::CloseAgent { pane_id, .. })
            if pane_id == new_ws_req.pane_id
    ));
    let second_close = app
        .clone()
        .oneshot(close_req(daemon_id, new_ws_req.pane_id, "cli-credential"))
        .await
        .unwrap();
    assert_eq!(second_close.status(), StatusCode::OK);
    let second: stoa_protocol::DaemonPaneCloseResponse = response_json(second_close).await;
    assert!(!second.closed);

    // The closed Pane is listed to its own Host with its session, and only that Host restores it.
    let list_closed = |daemon: DaemonId, credential: &str| {
        Request::get(format!("/api/daemons/{daemon}/closed-items"))
            .header(header::AUTHORIZATION, format!("Bearer {credential}"))
            .body(Body::empty())
            .unwrap()
    };
    let response = app
        .clone()
        .oneshot(list_closed(daemon_id, "cli-credential"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let listed: Vec<stoa_protocol::StoredDaemonClosedItem> = response_json(response).await;
    let closed_item = listed
        .iter()
        .find(|closed| {
            closed
                .layout
                .tabs
                .iter()
                .flat_map(|tab| &tab.panes)
                .any(|pane| {
                    open_pane(&pane.content)
                        == PaneContent::RootAgent {
                            provider: "codex".into(),
                            provider_session_id: Some("thread-new-ws".into()),
                            origin: None,
                        }
                })
        })
        .expect("the closed Pane is listed with its session");
    let closed_id: Uuid = closed_item.item.id.parse().unwrap();
    let response = app
        .clone()
        .oneshot(list_closed(other_daemon, "other-cli-credential"))
        .await
        .unwrap();
    let foreign: Vec<stoa_protocol::StoredDaemonClosedItem> = response_json(response).await;
    assert!(foreign.is_empty());
    let restore = |daemon: DaemonId, credential: &str| {
        Request::post(format!(
            "/api/daemons/{daemon}/closed-items/{closed_id}/restore"
        ))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {credential}"))
        .body(Body::from(
            serde_json::to_vec(&stoa_protocol::DaemonClosedItemRestoreRequest {
                operation_id: Uuid::now_v7(),
            })
            .unwrap(),
        ))
        .unwrap()
    };
    let response = app
        .clone()
        .oneshot(restore(other_daemon, "other-cli-credential"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let response = app
        .clone()
        .oneshot(restore(daemon_id, "cli-credential"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let restored: stoa_protocol::DaemonClosedItemRestoreResponse = response_json(response).await;
    assert_eq!(restored.pane_ids.len(), 1);
    assert_ne!(restored.pane_ids[0], new_ws_req.pane_id);
    let response = app
        .oneshot(restore(daemon_id, "cli-credential"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn daemon_maintenance_requires_a_device_origin_and_routes_one_typed_command() {
    let pool = database().await;
    let id = add_host(&pool).await;
    let cookie = add_session(&pool, "device").await;
    let state = AppState::new(pool, config());
    let (_registration, mut commands, _) = state
        .hub
        .register_daemon_control(
            id,
            Uuid::now_v7(),
            None,
            stoa_protocol::DaemonConnectionStatus::Online,
        )
        .await;
    let app = router(state);

    let response = app
        .oneshot(post_json(
            &format!("/api/daemons/{id}/maintenance"),
            &serde_json::json!({"action":"restartDaemon"}),
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert!(matches!(
        commands.recv().await,
        Some(stoa_protocol::DaemonServerMessage::StartMaintenance {
            action: stoa_protocol::DaemonMaintenanceAction::RestartDaemon,
            target_version: None,
            ..
        })
    ));
}

#[tokio::test]
async fn conversation_search_and_preview_only_route_opaque_host_messages() {
    use stoa_protocol::{DaemonConnectionStatus, DaemonServerMessage, HostRpcResult};
    let pool = database().await;
    let (daemon, pane) = super::harness::add_agent_pane(&pool).await;
    let other = add_host(&pool).await;
    let cookie = super::harness::add_device(&pool, "sealed-rpc-device", &[daemon, other]).await;
    active_generation(&pool, daemon).await;
    active_generation(&pool, other).await;
    replace_fixture_pane(
        &pool,
        pane,
        PaneContent::Browser {
            url: "http://localhost:5173/".into(),
            host_preview: true,
        },
    )
    .await;
    let state = AppState::new(pool.clone(), config());
    let app = router(state.clone());
    let (registration, mut requests, _) = state
        .hub
        .register_daemon_control_with(
            daemon,
            Uuid::now_v7(),
            DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let path = format!("/api/daemons/{daemon}/rpc");
    let ask = |kind, pane, id| {
        post_json(
            &path,
            &sealed_request(kind, pane, id),
            Some(ORIGIN),
            Some(&cookie),
        )
    };
    for (kind, pane_id) in [
        ("agentServers", None),
        ("searchAgents", None),
        ("searchClosedItems", None),
        ("previewAddress", Some(pane)),
    ] {
        let request_id = Uuid::now_v7();
        let request = tokio::spawn(app.clone().oneshot(ask(kind, pane_id, request_id)));
        let Some(DaemonServerMessage::SealedHostRpc {
            request: received,
            preview,
            ..
        }) = tokio::time::timeout(std::time::Duration::from_secs(3), requests.recv())
            .await
            .unwrap()
        else {
            panic!("expected sealed Host RPC")
        };
        assert_eq!(received.request_id, request_id);
        assert_eq!(received.pane_id, pane_id);
        assert_eq!(received.sealed.parts().1, format!("rpc.{kind}"));
        assert_eq!(preview.map(|value| value.files), pane_id.map(|_| false));
        let response = HostRpcResult {
            request_id,
            sealed: opaque(&format!("rpc.{kind}.result")),
        };
        state
            .hub
            .answer_sealed_rpc(daemon, Uuid::now_v7(), response.clone())
            .await;
        assert!(!request.is_finished());
        state
            .hub
            .answer_sealed_rpc(daemon, registration, response.clone())
            .await;
        let reply = request.await.unwrap().unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        assert_eq!(response_json::<HostRpcResult>(reply).await, response);
    }
    let wrong = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{other}/rpc"),
            &sealed_request("previewAddress", Some(pane), Uuid::now_v7()),
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(wrong.status(), StatusCode::NOT_FOUND);
    let plaintext = app.clone().oneshot(post_json(
        &path, &serde_json::json!({"kind":"searchAgents", "query":"private", "requestId":Uuid::now_v7()}),
        Some(ORIGIN), Some(&cookie),
    )).await.unwrap();
    assert_eq!(plaintext.status(), StatusCode::UNPROCESSABLE_ENTITY);
    sqlx::query("UPDATE daemons SET rotation_pending = 1 WHERE id = ?")
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let rotating = app
        .clone()
        .oneshot(ask("searchAgents", None, Uuid::now_v7()))
        .await
        .unwrap();
    assert_eq!(rotating.status(), StatusCode::CONFLICT);
    let error: stoa_protocol::ErrorResponse = response_json(rotating).await;
    assert_eq!(error.code, "key_rotating");
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn job_webhook_endpoint_validates_rate_limits_and_relays_to_daemon() {
    use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
    let pool = database().await;
    let daemon_id = add_host(&pool).await;
    let unknown_daemon = DaemonId::new();
    let state = AppState::new(pool, config());
    let app = router(state.clone());

    // Unknown daemon -> 404.
    let res = app
        .clone()
        .oneshot(
            Request::post(format!("/api/hooks/{unknown_daemon}/hook-abc"))
                .body(Body::from(r#"{"ok":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // Invalid hook id -> 404.
    let res = app
        .clone()
        .oneshot(
            Request::post(format!("/api/hooks/{daemon_id}/bad.hook!"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // Offline known daemon -> 503 with Retry-After.
    let res = app
        .clone()
        .oneshot(
            Request::post(format!("/api/hooks/{daemon_id}/hook-abc"))
                .body(Body::from(r#"{"ok":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "300");

    // Payload exceeding 256 KiB -> 413.
    let huge = vec![b'a'; crate::hooks::MAX_BODY_BYTES + 1];
    let res = app
        .clone()
        .oneshot(
            Request::post(format!("/api/hooks/{daemon_id}/hook-size"))
                .body(Body::from(huge))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // An online Daemon receives headers (excluding Cookie), base64 body and URL,
    // and its status + JSON body are forwarded verbatim.
    let (_reg, mut commands, _) = state
        .hub
        .register_daemon_control_with(
            daemon_id,
            Uuid::now_v7(),
            stoa_protocol::DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let hub = state.hub.clone();
    let responder = tokio::spawn(async move {
        let Some(stoa_protocol::DaemonServerMessage::JobHook {
            request_id,
            hook_id,
            method,
            headers,
            body_base64,
            url,
        }) = commands.recv().await
        else {
            panic!("expected JobHook message");
        };
        assert_eq!(hook_id, "hook-live");
        assert_eq!(method, "POST");
        assert_eq!(
            headers.get("x-hub-signature-256").map(String::as_str),
            Some("sha256=deadbeef")
        );
        assert!(!headers.contains_key("cookie"));
        assert_eq!(BASE64.decode(&body_base64).unwrap(), br#"{"ref":"main"}"#);
        assert!(url.ends_with(&format!("/api/hooks/{daemon_id}/hook-live?src=gh")));
        hub.resolve_job_hook(
            daemon_id,
            request_id,
            crate::hub::JobHookDelivery {
                status: 202,
                body: serde_json::json!({"accepted": true, "runId": "r-1"}),
            },
        )
        .await;
    });
    let res = app
        .clone()
        .oneshot(
            Request::post(format!("/api/hooks/{daemon_id}/hook-live?src=gh"))
                .header("X-Hub-Signature-256", "sha256=deadbeef")
                .header(header::COOKIE, "session=secret")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"ref":"main"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    responder.await.unwrap();
    assert_eq!(res.status(), StatusCode::ACCEPTED);
    let body: serde_json::Value = response_json(res).await;
    assert_eq!(body, serde_json::json!({"accepted": true, "runId": "r-1"}));

    // Per-hook rate limit (30/min) returns 429 on the 31st request, also while the Daemon is
    // not ready to take deliveries.
    let (_reg2, _commands2, _) = state
        .hub
        .register_daemon_control(
            daemon_id,
            Uuid::now_v7(),
            None,
            stoa_protocol::DaemonConnectionStatus::Reconnecting,
        )
        .await;
    for i in 0..31 {
        let res = app
            .clone()
            .oneshot(
                Request::post(format!("/api/hooks/{daemon_id}/hook-rl"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        if i < 30 {
            assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        } else {
            assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "60");
        }
    }
}

#[tokio::test]
async fn host_jobs_http_route_and_bootstrap_summaries_follow_access_and_daemon_rpc() {
    let pool = database().await;
    let daemon_id = add_host(&pool).await;
    let cookie = add_session(&pool, "device").await;
    active_generation(&pool, daemon_id).await;
    let state = AppState::new(pool, config());
    let app = router(state.clone());

    let (reg, mut commands, _) = state
        .hub
        .register_daemon_control_with(
            daemon_id,
            Uuid::now_v7(),
            stoa_protocol::DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    state
        .hub
        .set_host_jobs_summary(
            daemon_id,
            reg,
            stoa_protocol::HostJobsSummary {
                total: 2,
                enabled: 1,
                running: 1,
                failed: 0,
                invalid: 0,
            },
        )
        .await;

    // Bootstrap includes the daemon's live job summary.
    let bootstrap_res = app
        .clone()
        .oneshot(
            Request::get("/api/bootstrap")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bootstrap_res.status(), StatusCode::OK);
    let snapshot: stoa_protocol::StoredBootstrap = response_json(bootstrap_res).await;
    assert_eq!(snapshot.host_jobs.len(), 1);
    assert_eq!(snapshot.host_jobs[0].daemon_id, daemon_id);
    assert_eq!(snapshot.host_jobs[0].summary.running, 1);

    let request_id = Uuid::now_v7();
    let hub = state.hub.clone();
    let sealed = opaque("rpc.hostJobs.result");
    let result = stoa_protocol::HostRpcResult { request_id, sealed };
    let reply = result.clone();
    let responder = tokio::spawn(async move {
        let Some(stoa_protocol::DaemonServerMessage::SealedHostRpc { request, .. }) =
            commands.recv().await
        else {
            panic!("expected sealed Host RPC")
        };
        assert_eq!(request.kind, stoa_protocol::HostRpcKind::HostJobs);
        hub.answer_sealed_rpc(daemon_id, reg, reply).await;
    });
    let res = app
        .oneshot(post_json(
            &format!("/api/daemons/{daemon_id}/rpc"),
            &sealed_request("hostJobs", None, request_id),
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    responder.await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        response_json::<stoa_protocol::HostRpcResult>(res).await,
        result
    );
}

fn agent_content(provider: &str, session: &str) -> stoa_protocol::StoredPaneContent {
    seal_pane(&PaneContent::RootAgent {
        provider: provider.into(),
        provider_session_id: Some(session.into()),
        origin: None,
    })
}

fn opaque(purpose: &str) -> stoa_protocol::Sealed {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    format!("e1.1.{purpose}.{}", URL_SAFE_NO_PAD.encode([9_u8; 56]))
        .try_into()
        .unwrap()
}

fn sealed_request(kind: &str, pane: Option<PaneId>, id: Uuid) -> serde_json::Value {
    serde_json::json!({"kind": kind, "paneId": pane, "requestId": id, "sealed": opaque(&format!("rpc.{kind}"))})
}

async fn active_generation(pool: &sqlx::SqlitePool, daemon: DaemonId) {
    sqlx::query("INSERT INTO host_key_generations (daemon_id, generation, removal_revision, previous_active, commitment, signature, state)
        VALUES (?, 1, 0, 0, 'commitment', 'signature', 'active')")
        .bind(daemon.to_string()).execute(pool).await.unwrap();
}
