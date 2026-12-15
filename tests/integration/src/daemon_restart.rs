//! The real Server and a Daemon whose Hosts run in this process recover Agent Panes across the
//! replacement of either runtime.
use std::time::Duration;

use stoa_daemon::runtime::test_support::HostedDaemon;
use stoa_domain::{PaneId, TabId, WorkspaceId};
use stoa_protocol::{AgentTurnState, DaemonConnectionStatus, DaemonServerMessage};
use stoa_server::{AppState, config::ServeConfig};

#[tokio::test]
async fn server_and_daemon_runtime_replacement_restore_hidden_agent_status_over_websockets() {
    runtime_recovery_scenario(false).await;
}

#[tokio::test]
async fn recovering_daemon_is_online_and_closed_panes_are_not_resurrected_by_retry() {
    runtime_recovery_scenario(true).await;
}

async fn runtime_recovery_scenario(transient_failure: bool) {
    let mut fixture = HostedDaemon::start().await;
    let pane = PaneId::new();
    let daemon = fixture.id();
    let pool = stoa_server::db::connect(&format!(
        "sqlite://{}",
        fixture.state_dir().join("server.db").display()
    ))
    .await
    .unwrap();
    let credential = "fixture-secret";
    sqlx::query("INSERT INTO daemons(id,revision,credential_hash) VALUES (?,0,?)")
        .bind(daemon.to_string())
        .bind(stoa_server::crypto::token_hash(credential))
        .execute(&pool)
        .await
        .unwrap();
    let broken = PaneId::new();
    let another_broken = PaneId::new();
    let mut agent_panes = vec![(pane, "thread")];
    if transient_failure {
        agent_panes.extend([
            (broken, "failing-thread-a"),
            (another_broken, "failing-thread-b"),
        ]);
    }
    for generation in 0..if transient_failure { 1 } else { 3 } {
        if generation == 2 {
            // Lose the Daemon runtime, retaining its database and the same Agent Host.
            fixture.restart().await;
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let config = ServeConfig {
            listen: address,
            database_url: String::new(),
            public_url: format!("http://{address}"),
            browser_base: None,
            web_root: fixture.state_dir().to_owned(),
            host_registration: stoa_server::config::HostRegistration::Open,
            push_token_key: None,
            fcm_service_account: None,
            push_relay_url: None,
            push_relay_service: false,
            // No release files: this Server offers no downloads and starts no Daemon upgrades.
            release_dir: fixture.state_dir().join("releases"),
            releases_url: None,
            daemon_auto_update: true,
            otlp_endpoint: None,
            otlp_authorization: None,
        }
        .validate()
        .unwrap();
        // Recreate the real Server, including its Hub, from the same persisted DB.
        let server = AppState::new(pool.clone(), config);
        let app = stoa_server::router(server.clone());
        let serve = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let origin = format!("http://{address}");
        let connection = fixture.connect(origin.parse().unwrap(), credential);
        let connection = if generation == 0 {
            let (generation, key) = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Some(active) = fixture.active_host_key() {
                        break active;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("Host publishes its first key");
            seed_agent_layout(&pool, daemon, generation, &key, &agent_panes).await;
            // Reconnect to load the layout written after the Host installed its first key.
            connection.close().await;
            fixture.connect(origin.parse().unwrap(), credential)
        } else {
            connection
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let online = server.hub.daemon_statuses().await.get(&daemon)
                    == Some(&DaemonConnectionStatus::Online);
                let status = server
                    .hub
                    .agent_statuses()
                    .await
                    .into_iter()
                    .find(|s| s.pane_id == pane);
                // The Daemon also reports the Host's agents to a Server that keeps them.
                let agents_reported = server
                    .hub
                    .sealed_runtime(&stoa_server::access::Scope::new(
                        [daemon].into_iter().collect(),
                    ))
                    .await
                    .iter()
                    .any(|entry| {
                        entry.daemon_id == daemon && entry.sealed.parts().1 == "runtime.hostAgents"
                    });
                if online
                    && agents_reported
                    && status.is_some_and(|s| s.state == AgentTurnState::Running)
                {
                    break;
                }
                if connection.is_finished() {
                    panic!("Daemon control exited before recovery generation {generation}");
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("real Server must recover hidden Agent status without a browser Attach");
        if transient_failure {
            // The relayed Running status can reach the Server before the healthy Pane's own
            // recovery settles, so wait for the Daemon's view rather than sampling it once.
            tokio::time::timeout(Duration::from_secs(10), async {
                while fixture.recovery_pending_count().await != 2
                    || fixture.status().map_or(true, |status| {
                        !status.connected || status.recovery_pending != 2
                    })
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("only the two failing Panes remain pending");
            // The Server has committed a close while a different Pane is still retrying.
            // Exercise the real control socket and subsequent periodic retries.
            sqlx::query("DELETE FROM panes WHERE id = ?")
                .bind(broken.to_string())
                .execute(&pool)
                .await
                .unwrap();
            assert!(
                server
                    .hub
                    .send_daemon_control(
                        daemon,
                        DaemonServerMessage::CloseAgent {
                            request_id: uuid::Uuid::now_v7(),
                            pane_id: broken,
                        }
                    )
                    .await
            );
            tokio::time::timeout(Duration::from_secs(5), async {
                while fixture.recovery_pending_count().await != 1 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            // Cover at least one periodic reconciliation of the remaining failed Pane.
            tokio::time::sleep(Duration::from_secs(6)).await;
            let diagnostics: serde_json::Value = serde_json::from_slice(
                &std::fs::read(fixture.state_dir().join("agent-recovery.json")).unwrap(),
            )
            .unwrap();
            assert!(
                !diagnostics["panes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| p["paneId"] == broken.to_string())
            );
            assert!(server.hub.online_daemons().await.contains(&daemon));
        } else {
            // A healthy Pane can publish status before its recovery record is removed.
            tokio::time::timeout(Duration::from_secs(5), async {
                while fixture.recovery_pending_count().await != 0 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("all recovery records settle");
        }
        connection.close().await;
        server.hub.disconnect_daemon(daemon);
        serve.abort();
        let _ = serve.await;
    }
    pool.close().await;
    fixture.stop().await;
}

async fn seed_agent_layout(
    pool: &sqlx::SqlitePool,
    daemon: stoa_domain::DaemonId,
    generation: u32,
    key: &stoa_daemon::e2e::Key,
    panes: &[(PaneId, &str)],
) {
    use serde_json::json;
    use stoa_daemon::e2e;

    let workspace = WorkspaceId::new();
    let tab = TabId::new();
    let leaf = |id| json!({"type":"leaf","paneId": id});
    let mut layout = leaf(panes[0].0);
    for &(id, _) in &panes[1..] {
        layout = json!({"type":"split","axis":"horizontal","ratio":5000,"first":layout,"second":leaf(id)});
    }
    sqlx::query("INSERT INTO workspaces(id,daemon_id,position,revision) VALUES (?,?,0,0)")
        .bind(workspace.to_string())
        .bind(daemon.to_string())
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO tabs(id,workspace_id,position,revision,layout_json) VALUES (?,?,0,0,?)",
    )
    .bind(tab.to_string())
    .bind(workspace.to_string())
    .bind(layout.to_string())
    .execute(pool)
    .await
    .unwrap();
    for &(id, thread) in panes {
        let content = e2e::seal_value(
            key,
            daemon,
            generation,
            "pane.content",
            &json!({"provider":"codex","providerSessionId":thread}),
        )
        .unwrap();
        let tag = e2e::sealed_tag(
            key,
            daemon,
            generation,
            "tag.session",
            &[b"codex", thread.as_bytes()],
        )
        .unwrap();
        sqlx::query("INSERT INTO panes(id,tab_id,structure_json,sealed_content,session_tag) VALUES (?,?,?,?,?)")
            .bind(id.to_string()).bind(tab.to_string())
            .bind(r#"{"type":"rootAgent","sessionBound":true}"#).bind(content.as_str())
            .bind(tag.as_str()).execute(pool).await.unwrap();
    }
}
