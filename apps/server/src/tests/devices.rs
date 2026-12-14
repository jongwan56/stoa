//! Device access: a device sees and changes only the Daemons allowed to its bundle.
use axum::http::{StatusCode, header};
use stoa_domain::WorkspaceId;
use stoa_protocol::{MutationReceipt, ServerMessage, StoredBootstrap, StoredNameCommand};
use tower::ServiceExt;

use super::harness::{
    LiveServer, add_device, add_host, add_key, add_workspace, database, get, open, post_json,
    receive_server, receive_welcome, response_json, seal, send_hello, stored_request,
};

fn rename(
    workspace_id: WorkspaceId,
    name: &str,
) -> stoa_protocol::MutationRequest<StoredNameCommand> {
    stored_request(StoredNameCommand::WorkspaceRename {
        workspace_id,
        name: Some(seal("workspace.name", name)),
    })
}

async fn post(
    server: &LiveServer,
    cookie: &str,
    mutation: &stoa_protocol::MutationRequest<StoredNameCommand>,
) -> StatusCode {
    server
        .app()
        .oneshot(post_json(
            "/api/mutations",
            mutation,
            Some(&server.origin),
            Some(cookie),
        ))
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn a_device_sees_and_changes_only_its_daemons() {
    let pool = database().await;
    let mine = add_host(&pool).await;
    let theirs = add_host(&pool).await;
    let (my_workspace, _, _) = add_workspace(&pool, mine, "Mine").await;
    let (their_workspace, _, _) = add_workspace(&pool, theirs, "Theirs").await;
    let my_cookie = add_device(&pool, "my-device", &[mine]).await;
    let their_cookie = add_device(&pool, "their-device", &[theirs]).await;
    let server = LiveServer::start(pool).await;

    let snapshot: StoredBootstrap = response_json(
        server
            .app()
            .oneshot(get("/api/bootstrap", Some(&my_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        snapshot.daemons.iter().map(|d| d.id).collect::<Vec<_>>(),
        [mine]
    );
    assert_eq!(
        snapshot.workspaces.iter().map(|w| w.id).collect::<Vec<_>>(),
        [my_workspace]
    );
    assert!(
        snapshot
            .tabs
            .iter()
            .all(|tab| tab.workspace_id == my_workspace)
    );
    assert_eq!(snapshot.workspace_index.workspace_ids, [my_workspace]);
    // Nothing works without a device.
    assert_eq!(
        server
            .app()
            .oneshot(get("/api/bootstrap", None))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let mut socket = server.client("my-device").await;
    send_hello(&mut socket, snapshot.sequence).await;
    receive_welcome(&mut socket).await;
    for host in [mine, theirs] {
        add_key(&server.state.pool, host).await;
    }
    // A boundary can be global, but the refreshed projection is always scoped to this device.
    for (cookie, target, title) in [
        (&their_cookie, their_workspace, "Theirs 2"),
        (&my_cookie, my_workspace, "Mine 2"),
    ] {
        assert_eq!(
            post(&server, cookie, &rename(target, title)).await,
            StatusCode::OK
        );
        let ServerMessage::SnapshotRequired { sequence } = receive_server(&mut socket).await else {
            panic!("expected the snapshot boundary");
        };
        let refreshed: StoredBootstrap = response_json(
            server
                .app()
                .oneshot(get("/api/bootstrap", Some(&my_cookie)))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(refreshed.sequence, sequence);
        assert_eq!(
            refreshed
                .workspaces
                .iter()
                .map(|work| work.id)
                .collect::<Vec<_>>(),
            [my_workspace]
        );
        let visible = refreshed.workspaces[0]
            .name
            .as_ref()
            .map(|name| open::<String>(name, "workspace.name"));
        assert_eq!(
            visible.as_deref(),
            (target == my_workspace).then_some(title)
        );
    }
    assert_eq!(
        post(&server, &my_cookie, &rename(their_workspace, "Taken")).await,
        StatusCode::NOT_FOUND
    );

    let mut replay = server.client("my-device").await;
    send_hello(&mut replay, snapshot.sequence).await;
    receive_welcome(&mut replay).await;
    assert!(matches!(receive_server(&mut replay).await,
        ServerMessage::SnapshotRequired { sequence } if sequence.get() == snapshot.sequence.get() + 2));
    let replayed: StoredBootstrap = response_json(
        server
            .app()
            .oneshot(get("/api/bootstrap", Some(&my_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        replayed
            .workspaces
            .iter()
            .map(|work| work.id)
            .collect::<Vec<_>>(),
        [my_workspace]
    );
    assert_eq!(
        open::<String>(
            replayed.workspaces[0].name.as_ref().unwrap(),
            "workspace.name"
        ),
        "Mine 2"
    );
}

#[tokio::test]
async fn a_device_reorders_among_the_workspaces_it_sees() {
    let pool = database().await;
    let mine = add_host(&pool).await;
    let theirs = add_host(&pool).await;
    let (first, _, _) = add_workspace(&pool, mine, "First").await;
    let (hidden, _, _) = add_workspace(&pool, theirs, "Hidden").await;
    let (second, _, _) = add_workspace(&pool, mine, "Second").await;
    let cookie = add_device(&pool, "reordering-device", &[mine]).await;
    let server = LiveServer::start(pool.clone()).await;
    // The device sees [first, second] and moves second to the front.
    assert_eq!(
        post(
            &server,
            &cookie,
            &stored_request(StoredNameCommand::WorkspaceReorder {
                workspace_id: second,
                position: 0,
            })
        )
        .await,
        StatusCode::OK
    );
    assert_eq!(
        crate::state::workspace_order(&pool).await.unwrap(),
        [second, first, hidden]
    );
}

mod registration {
    use axum::{
        body::Body,
        http::{Request, StatusCode, header},
    };
    use stoa_domain::DaemonId;
    use stoa_protocol::{
        AccessDeviceKind, AccessDeviceList, AccessInvite, AccessInviteKind, AccessInviteRequest,
        AccessRedeemRequest, AccessRedeemResult, AuthStatus, InstallSessionCreated,
        InstallSessionPollRequest, InstallSessionPollResponse, InstallSessionRequest,
        ServerMessage, StoredBootstrap,
    };
    use tower::ServiceExt;

    use super::super::harness::{
        LiveServer, database, get, post_json, receive_server, receive_welcome, response_json,
        send_hello,
    };

    fn install() -> InstallSessionRequest {
        InstallSessionRequest {
            hostname: None,
            platform: "macos".into(),
            architecture: "aarch64".into(),
            daemon_version: "0.2.160".into(),
            existing_daemon_id: None,
            setup_code: None,
            verifier: None,
        }
    }

    /// Registers a Host and consumes its credential on the first poll.
    async fn register(app: &axum::Router, request: &impl serde::Serialize) -> (DaemonId, String) {
        let created: InstallSessionCreated = response_json(
            app.clone()
                .oneshot(post_json("/api/install-sessions", request, None, None))
                .await
                .unwrap(),
        )
        .await;
        let InstallSessionPollResponse::Approved {
            daemon_id,
            credential,
            ..
        } = response_json(
            app.clone()
                .oneshot(post_json(
                    &format!("/api/install-sessions/{}/poll", created.session_id),
                    &InstallSessionPollRequest {
                        polling_secret: created.polling_secret,
                    },
                    None,
                    None,
                ))
                .await
                .unwrap(),
        )
        .await
        else {
            panic!("a new install is approved");
        };
        (daemon_id, credential)
    }

    async fn pair(app: &axum::Router, daemon_id: DaemonId, credential: &str) -> AccessInvite {
        response_json(
            app.clone()
                .oneshot(
                    Request::post(format!("/api/daemons/{daemon_id}/invites"))
                        .header(header::AUTHORIZATION, format!("Bearer {credential}"))
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(
                            serde_json::json!({"verifier": crate::tests::harness::INVITE_VERIFIER})
                                .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await
    }

    /// The cookie a redemption set, ready for a `Cookie` header, and whether it outlives the
    /// browser.
    fn cookie(response: &axum::response::Response) -> (String, bool) {
        let value = response.headers()[header::SET_COOKIE].to_str().unwrap();
        (
            value.split(';').next().unwrap().to_owned(),
            value.contains("Max-Age"),
        )
    }

    async fn redeem(
        server: &LiveServer,
        code: &str,
        name: &str,
        remember: bool,
        cookie: Option<&str>,
    ) -> axum::response::Response {
        server
            .app()
            .oneshot(post_json(
                "/api/access/redeem",
                &AccessRedeemRequest {
                    intent_id: Some(crate::crypto::random_token(32)),
                    redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
                    encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
                    code: code.into(),
                    device_name: name.into(),
                    remember,
                    person_name: Some("Tester".into()),
                },
                Some(&server.origin),
                cookie,
            ))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn new_daemons_register_without_approval_or_access_grants() {
        let pool = database().await;
        let server = LiveServer::start(pool.clone()).await;
        let app = server.app();
        let (daemon_id, credential) = register(&app, &install()).await;

        let grants: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM access_grants")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(grants, 0);

        // `stoa daemon pair` invites a browser, which registers temporarily.
        let invite = pair(&app, daemon_id, &credential).await;
        assert!(invite.url.ends_with(&format!("/pair/{}", invite.code)));
        let temporary = redeem(&server, &invite.code.to_lowercase(), "Cafe PC", false, None).await;
        assert_eq!(temporary.status(), StatusCode::OK);
        let (temporary_cookie, kept) = cookie(&temporary);
        assert!(!kept, "a temporary device's cookie ends with the browser");
        // The code works once.
        let reused = redeem(&server, &invite.code, "Other", false, None).await;
        assert_eq!(reused.status(), StatusCode::CONFLICT);
        // A temporary device may not invite.
        let forbidden = app
            .clone()
            .oneshot(post_json(
                "/api/access/invites",
                &AccessInviteRequest {
                    intent_id: None,
                    issue_token: None,
                    verifier: crate::tests::harness::INVITE_VERIFIER.into(),
                    ring_host_ids: Some(vec![]),
                    ring: Some(crate::tests::harness::DEVICE_RING.into()),
                    kind: AccessInviteKind::Device,
                    daemon_id: None,
                },
                Some(&server.origin),
                Some(&temporary_cookie),
            ))
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

        // A remembered device registers with a second Host invitation and invites its phone.
        let second = pair(&app, daemon_id, &credential).await;
        let laptop = redeem(&server, &second.code, "Laptop", true, None).await;
        let (laptop_cookie, kept) = cookie(&laptop);
        assert!(kept);
        let registered: AccessRedeemResult = response_json(laptop).await;
        assert_eq!(registered.daemon_ids, [daemon_id]);
        let device_invite: AccessInvite = response_json(
            app.clone()
                .oneshot(post_json(
                    "/api/access/invites",
                    &AccessInviteRequest {
                        intent_id: None,
                        issue_token: None,
                        verifier: crate::tests::harness::INVITE_VERIFIER.into(),
                        ring_host_ids: Some(vec![]),
                        ring: Some(crate::tests::harness::DEVICE_RING.into()),
                        kind: AccessInviteKind::Device,
                        daemon_id: None,
                    },
                    Some(&server.origin),
                    Some(&laptop_cookie),
                ))
                .await
                .unwrap(),
        )
        .await;
        let phone = redeem(&server, &device_invite.code, "Phone", true, None).await;
        let (phone_cookie, _) = cookie(&phone);
        let _: AccessRedeemResult = response_json(phone).await;
        let snapshot: StoredBootstrap = response_json(
            app.clone()
                .oneshot(get("/api/bootstrap", Some(&phone_cookie)))
                .await
                .unwrap(),
        )
        .await;
        // The other token-installed Host stays out of sight until it invites a device.
        assert_eq!(
            snapshot.daemons.iter().map(|d| d.id).collect::<Vec<_>>(),
            [daemon_id]
        );
        // The app learns which device it is.
        let status: AuthStatus = response_json(
            app.clone()
                .oneshot(get("/api/auth/status", Some(&phone_cookie)))
                .await
                .unwrap(),
        )
        .await;
        let device = status.device.expect("a registered device");
        assert!(status.authenticated && device.current && device.own);
        assert_eq!(
            (device.name.as_str(), device.kind),
            ("Phone", AccessDeviceKind::Device)
        );

        let list: AccessDeviceList = response_json(
            app.clone()
                .oneshot(get(
                    &format!("/api/access/devices?daemonId={daemon_id}"),
                    Some(&laptop_cookie),
                ))
                .await
                .unwrap(),
        )
        .await;
        let names = |list: &AccessDeviceList| {
            list.devices
                .iter()
                .map(|device| device.name.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(names(&list), ["Cafe PC", "Laptop", "Phone"]);
        let laptop_entry = list.devices.iter().find(|d| d.name == "Laptop").unwrap();
        assert!(laptop_entry.current && laptop_entry.own);
        let cafe = list.devices.iter().find(|d| d.name == "Cafe PC").unwrap();
        assert!(!cafe.own);
        // The laptop ends the forgotten temporary access.
        let revoked = app
            .clone()
            .oneshot(post_json(
                &format!("/api/access/devices/{}/revoke", cafe.id),
                &serde_json::json!({}),
                Some(&server.origin),
                Some(&laptop_cookie),
            ))
            .await
            .unwrap();
        assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
        let gone = app
            .clone()
            .oneshot(get("/api/bootstrap", Some(&temporary_cookie)))
            .await
            .unwrap();
        assert_eq!(gone.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_remembered_device_may_use_the_host_it_pairs_with() {
        let pool = database().await;
        let first = super::super::harness::add_host(&pool).await;
        let cookie = super::super::harness::add_device(&pool, "paired-device", &[first]).await;

        let server = LiveServer::start(pool).await;
        let app = server.app();
        let (team, credential) = register(&app, &install()).await;
        let before: StoredBootstrap = response_json(
            app.clone()
                .oneshot(get("/api/bootstrap", Some(&cookie)))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(
            before
                .daemons
                .iter()
                .map(|daemon| daemon.id)
                .collect::<Vec<_>>(),
            [first]
        );
        let invite = pair(&app, team, &credential).await;
        let redeemed = redeem(&server, &invite.code, "Laptop", true, Some(&cookie)).await;
        assert_eq!(redeemed.status(), StatusCode::OK);
        let snapshot: StoredBootstrap = response_json(
            app.clone()
                .oneshot(get("/api/bootstrap", Some(&cookie)))
                .await
                .unwrap(),
        )
        .await;
        assert!(snapshot.daemons.iter().any(|daemon| daemon.id == team));
        let mut socket = server.client("paired-device").await;
        send_hello(&mut socket, snapshot.sequence).await;
        receive_welcome(&mut socket).await;
        super::add_key(&server.state.pool, team).await;
        let workspace_id = stoa_domain::WorkspaceId::new();
        let created = app
            .clone()
            .oneshot(post_json(
                "/api/mutations",
                &super::stored_request(super::StoredNameCommand::WorkspaceCreate {
                    workspace_id,
                    daemon_id: team,
                    name: Some(super::seal("workspace.name", "Team")),
                    tab_id: stoa_domain::TabId::new(),
                    pane_id: stoa_domain::PaneId::new(),
                }),
                Some(&server.origin),
                Some(&cookie),
            ))
            .await
            .unwrap();
        assert_eq!(created.status(), StatusCode::OK);
        let super::MutationReceipt::Applied { sequence, .. } = response_json(created).await else {
            panic!("expected workspace creation");
        };
        assert_eq!(
            receive_server(&mut socket).await,
            ServerMessage::SnapshotRequired { sequence }
        );
        let snapshot: StoredBootstrap = response_json(
            app.oneshot(get("/api/bootstrap", Some(&cookie)))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(snapshot.daemons.len(), 2);
        assert_eq!(snapshot.sequence, sequence);
        assert_eq!(snapshot.workspace_index.workspace_ids, [workspace_id]);
        assert_eq!(
            super::open::<String>(
                snapshot.workspaces[0].name.as_ref().unwrap(),
                "workspace.name"
            ),
            "Team"
        );
    }
}

#[tokio::test]
async fn activity_keeps_a_device_and_names_the_panes_it_asked() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let (_, _, pane) = add_workspace(&pool, host, "Work").await;
    let cookie = add_device(&pool, "active-device", &[host]).await;
    let _lapsing = add_device(&pool, "lapsing-device", &[host]).await;
    sqlx::query(
        "UPDATE access_devices SET kind = 'temporary',
             last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours')
         WHERE token_hash = ?",
    )
    .bind(crate::crypto::token_hash("lapsing-device"))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE access_devices SET last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-13 days')
         WHERE token_hash = ?",
    )
    .bind(crate::crypto::token_hash("active-device"))
    .execute(&pool)
    .await
    .unwrap();
    let server = LiveServer::start(pool.clone()).await;
    let response = server
        .app()
        .oneshot(post_json(
            "/api/access/activity",
            &stoa_protocol::AccessActivity {
                pane_id: Some(pane),
            },
            Some(&server.origin),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let renewed = response
        .headers()
        .get(header::SET_COOKIE)
        .expect("activity renews a remembered device's session cookie")
        .to_str()
        .unwrap();
    assert!(renewed.starts_with("__Host-stoa_session=active-device;"));
    assert!(renewed.contains("HttpOnly"));
    assert!(renewed.contains("SameSite=Strict"));
    assert!(renewed.contains("Secure"));
    assert!(renewed.contains("Path=/"));
    assert!(renewed.contains("Max-Age=1209600"));

    // A temporary device keeps its browser-session cookie without a Max-Age renewal.
    let temporary_cookie = add_device(&pool, "temp-device", &[host]).await;
    sqlx::query("UPDATE access_devices SET kind = 'temporary' WHERE token_hash = ?")
        .bind(crate::crypto::token_hash("temp-device"))
        .execute(&pool)
        .await
        .unwrap();
    let temporary_response = server
        .app()
        .oneshot(post_json(
            "/api/access/activity",
            &stoa_protocol::AccessActivity { pane_id: None },
            Some(&server.origin),
            Some(&temporary_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(temporary_response.status(), StatusCode::NO_CONTENT);
    assert!(
        temporary_response
            .headers()
            .get(header::SET_COOKIE)
            .is_none(),
        "a temporary device's cookie must stay a browser-session cookie"
    );

    let (fresh, requester): (bool, bool) = sqlx::query_as(
        "SELECT d.last_active_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute'),
                EXISTS(SELECT 1 FROM access_pane_requesters r WHERE r.pane_id = ? AND r.bundle_id = d.bundle_id)
         FROM access_devices d WHERE d.token_hash = ?",
    )
    .bind(pane.to_string())
    .bind(crate::crypto::token_hash("active-device"))
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(fresh && requester);
    assert_eq!(crate::access_api::sweep(&pool).await.unwrap(), 1);
    let bundles: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM access_bundles")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(bundles, 2, "only the lapsed device's bundle went with it");
}

/// Two people share a Host: an Agent's turns reach the person who asked for the work, and the
/// device that wants every notification.
#[tokio::test]
async fn notifications_go_to_the_requester_and_devices_that_want_all() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let (_, _, pane) = add_workspace(&pool, host, "Shared").await;
    add_device(&pool, "asker", &[host]).await;
    add_device(&pool, "teammate", &[host]).await;
    add_device(&pool, "watcher", &[host]).await;
    let device = |token: &'static str| {
        let pool = pool.clone();
        async move {
            sqlx::query_scalar::<_, String>("SELECT id FROM access_devices WHERE token_hash = ?")
                .bind(crate::crypto::token_hash(token))
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let (asker, teammate, watcher) = (
        device("asker").await,
        device("teammate").await,
        device("watcher").await,
    );
    sqlx::query("UPDATE access_devices SET notify_all = 1 WHERE id = ?")
        .bind(&watcher)
        .execute(&pool)
        .await
        .unwrap();
    for (installation, device) in [
        ("i-asker", &asker),
        ("i-teammate", &teammate),
        ("i-watcher", &watcher),
    ] {
        sqlx::query(
            "INSERT INTO client_installations
                (id, platform, shell_version, push_provider, token_hash, token_nonce, token_ciphertext, device_id, language)
             VALUES (?, 'android', '1', 'fcm', ?, zeroblob(24), x'00', ?, 'en')",
        )
        .bind(installation)
        .bind(format!("token-{installation}"))
        .bind(device)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO access_pane_requesters (pane_id, bundle_id)
         SELECT ?, bundle_id FROM access_devices WHERE id = ?",
    )
    .bind(pane.to_string())
    .bind(&asker)
    .execute(&pool)
    .await
    .unwrap();
    let mut connection = pool.acquire().await.unwrap();
    assert!(
        crate::notification_ledger::record(&mut connection, pane, "turn-1", Some("turn-1"), false)
            .await
            .unwrap()
    );
    drop(connection);
    let mut targets: Vec<String> =
        sqlx::query_scalar("SELECT installation_id FROM agent_completion_deliveries ORDER BY 1")
            .fetch_all(&pool)
            .await
            .unwrap();
    targets.sort();
    assert_eq!(targets, ["i-asker", "i-watcher"]);
    for (device, notified) in [(&asker, true), (&teammate, false), (&watcher, true)] {
        assert_eq!(
            crate::access::notifies(&pool, pane, device.parse().unwrap())
                .await
                .unwrap(),
            notified
        );
    }
}

#[tokio::test]
async fn shared_turns_suppress_mobile_while_a_desktop_is_active_and_keep_independent_receipts() {
    use crate::{notification_ledger as ledger, visibility::View};
    use sqlx::SqlitePool;

    async fn due(pool: &SqlitePool, key: &str) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT installation_id FROM notification_push_state
             WHERE event_key=? AND read_at IS NULL ORDER BY installation_id",
        )
        .bind(key)
        .fetch_all(pool)
        .await
        .unwrap()
    }
    async fn desktops(pool: &SqlitePool, key: &str) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT device_id FROM notification_targets WHERE event_key=? AND desktop ORDER BY device_id",
        )
        .bind(key)
        .fetch_all(pool)
        .await
        .unwrap()
    }
    let (pool, hub, host, pane) = super::harness::agent_pane().await;
    for name in ["mac", "pc", "phone1", "phone2", "colleague", "visitor"] {
        add_device(&pool, name, &[host]).await;
    }
    let access = |name| {
        let pool = pool.clone();
        async move {
            crate::access::device_access(&pool, &crate::crypto::token_hash(name))
                .await
                .unwrap()
                .unwrap()
        }
    };
    let mac = access("mac").await;
    let pc = access("pc").await;
    let colleague = access("colleague").await;
    for name in ["pc", "phone1", "phone2"] {
        sqlx::query("UPDATE access_devices SET bundle_id=? WHERE token_hash=?")
            .bind(mac.device.bundle_id.to_string())
            .bind(crate::crypto::token_hash(name))
            .execute(&pool)
            .await
            .unwrap();
    }
    for name in ["phone1", "phone2", "colleague", "visitor"] {
        sqlx::query("INSERT INTO client_installations(id,platform,shell_version,push_provider,token_hash,token_nonce,token_ciphertext,device_id,language)
            SELECT ?1,'android','1','fcm',?1,zeroblob(24),x'00',id,'en' FROM access_devices WHERE token_hash=?2")
            .bind(name).bind(crate::crypto::token_hash(name)).execute(&pool).await.unwrap();
    }
    for (device, age) in [(&pc, "-9 seconds"), (&mac, "-1 second")] {
        sqlx::query(
            "INSERT INTO desktop_notification_presence(device_id,feed_id,input_at,reported_at)
             VALUES(?,'feed',strftime('%Y-%m-%dT%H:%M:%fZ','now',?),strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        )
        .bind(device.device.id.to_string())
        .bind(age)
        .execute(&pool)
        .await
        .unwrap();
    }
    for member in [&mac, &colleague] {
        ledger::request(&pool, pane, Some(&member.device.bundle_id.to_string()))
            .await
            .unwrap();
    }
    let send = |seq, mut value: serde_json::Value| {
        value["paneId"] = serde_json::json!(pane);
        value["streamEpoch"] = serde_json::json!(uuid::Uuid::nil());
        value["runtimeSequence"] = serde_json::json!(seq);
        hub.route_agent_from_daemon(value.to_string())
    };
    send(
        1,
        serde_json::json!({"type":"turnState","turnId":"t","state":"running"}),
    )
    .await;
    send(
        2,
        serde_json::json!({"type":"attention","reason":"permission","turnId":"t","requestId":"ask","timestamp":"t"}),
    )
    .await;
    let question = ledger::question_key("t", "ask");
    // While Mac is active, this person's phones are completely suppressed (no delivery jobs at all),
    // and only the most recently active Desktop receives it. Colleague (no active Desktop) gets Push.
    assert_eq!(due(&pool, &question).await, ["colleague"]);
    let mac_delivery_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM agent_completion_deliveries WHERE event_key=? AND installation_id IN ('phone1','phone2')",
    )
    .bind(&question)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(mac_delivery_count, 0);
    assert_eq!(
        desktops(&pool, &question).await,
        [mac.device.id.to_string(), colleague.device.id.to_string()]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>()
    );
    // Even after time passes or Mac later goes idle, an event created while Mac was active never
    // escalates to the phones.
    sqlx::query(
        "UPDATE agent_completion_events SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-120 seconds') WHERE event_key=?",
    )
    .bind(&question)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(due(&pool, &question).await, ["colleague"]);
    ledger::acknowledge(
        &mut pool.acquire().await.unwrap(),
        pane,
        mac.device.bundle_id,
        i64::MAX,
    )
    .await
    .unwrap();
    assert_eq!(due(&pool, &question).await, ["colleague"]);
    send(
        3,
        serde_json::json!({"type":"attentionResolved","requestId":"ask"}),
    )
    .await;
    assert!(due(&pool, &question).await.is_empty());

    // Now Mac goes idle (>60s) and PC has a stale heartbeat (>25s): no Desktop is active.
    sqlx::query(
        "UPDATE desktop_notification_presence
         SET input_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-61 seconds') WHERE device_id=?",
    )
    .bind(mac.device.id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE desktop_notification_presence
         SET reported_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-26 seconds') WHERE device_id=?",
    )
    .bind(pc.device.id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    send(
        4,
        serde_json::json!({"type":"turnState","turnId":"t","state":"completed"}),
    )
    .await;
    // A new request overtakes the old turn's attention. The old audience still receives it.
    ledger::request(&pool, pane, Some(&colleague.device.bundle_id.to_string()))
        .await
        .unwrap();
    send(
        5,
        serde_json::json!({"type":"attention","reason":"finished","turnId":"t","timestamp":"t"}),
    )
    .await;
    // With no active Desktop, phones receive Push immediately AND connected Desktops still stay eligible
    // (recalled once read on any device).
    assert_eq!(due(&pool, "t").await, ["colleague", "phone1", "phone2"]);
    let t_desktops = desktops(&pool, "t").await;
    assert!(t_desktops.contains(&mac.device.id.to_string()));
    assert!(t_desktops.contains(&pc.device.id.to_string()));
    hub.handle_agent_outcome(pane, "t", true, Some(mac.device.bundle_id))
        .await
        .unwrap();
    let states = hub.agent_statuses().await;
    for (person, read) in [(&mac, true), (&colleague, false)] {
        let mut shown = states.clone();
        View::new(&pool, &person.scope, person.device.bundle_id)
            .personalize(&mut shown)
            .await
            .unwrap();
        assert!(shown[0].handled);
        assert_eq!(shown[0].read, read);
        assert_eq!(shown[0].notification_cursor.is_none(), read);
    }
    assert_eq!(due(&pool, "t").await, ["colleague"]);
    send(
        6,
        serde_json::json!({"type":"turnState","turnId":"next","state":"running"}),
    )
    .await;
    send(
        7,
        serde_json::json!({"type":"attention","reason":"finished","turnId":"next","timestamp":"n"}),
    )
    .await;
    assert_eq!(due(&pool, "next").await, ["colleague"]);
}

#[tokio::test]
async fn outcome_read_toggles_personally_with_fresh_cursor_and_without_renotifying() {
    use crate::{notification_ledger as ledger, visibility::View};
    use sqlx::SqlitePool;

    async fn due(pool: &SqlitePool, key: &str) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT installation_id FROM notification_push_state
             WHERE event_key=? AND read_at IS NULL ORDER BY installation_id",
        )
        .bind(key)
        .fetch_all(pool)
        .await
        .unwrap()
    }

    let (pool, hub, host, pane) = super::harness::agent_pane().await;
    for name in ["mac", "phone", "colleague"] {
        add_device(&pool, name, &[host]).await;
    }
    let access = |name| {
        let pool = pool.clone();
        async move {
            crate::access::device_access(&pool, &crate::crypto::token_hash(name))
                .await
                .unwrap()
                .unwrap()
        }
    };
    let mac = access("mac").await;
    let colleague = access("colleague").await;
    sqlx::query("UPDATE access_devices SET bundle_id=? WHERE token_hash=?")
        .bind(mac.device.bundle_id.to_string())
        .bind(crate::crypto::token_hash("phone"))
        .execute(&pool)
        .await
        .unwrap();
    for name in ["phone", "colleague"] {
        sqlx::query(
            "INSERT INTO client_installations(id,platform,shell_version,push_provider,token_hash,token_nonce,token_ciphertext,device_id,language)
             SELECT ?1,'android','1','fcm',?1,zeroblob(24),x'00',id,'en' FROM access_devices WHERE token_hash=?2",
        )
        .bind(name)
        .bind(crate::crypto::token_hash(name))
        .execute(&pool)
        .await
        .unwrap();
    }
    let send = |seq: u64, mut value: serde_json::Value| {
        value["paneId"] = serde_json::json!(pane);
        value["streamEpoch"] = serde_json::json!(uuid::Uuid::nil());
        value["runtimeSequence"] = serde_json::json!(seq);
        hub.route_agent_from_daemon(value.to_string())
    };
    send(
        1,
        serde_json::json!({"type":"turnState","turnId":"t1","state":"completed"}),
    )
    .await;
    send(
        2,
        serde_json::json!({"type":"attention","reason":"finished","turnId":"t1","timestamp":"t1"}),
    )
    .await;

    let personalize = |person: &crate::access::Access| {
        let hub = hub.clone();
        let pool = pool.clone();
        let scope = person.scope.clone();
        let bundle = person.device.bundle_id;
        async move {
            let mut shown = hub.agent_statuses().await;
            View::new(&pool, &scope, bundle)
                .personalize(&mut shown)
                .await
                .unwrap();
            shown.into_iter().find(|s| s.pane_id == pane).unwrap()
        }
    };

    let initial = personalize(&mac).await;
    assert!(!initial.read);
    assert!(!initial.handled);
    let initial_cursor = initial.notification_cursor.expect("initial unread cursor");
    assert_eq!(due(&pool, "t1").await, ["colleague", "phone"]);

    // Marking read acknowledges receipts and recalls Push for Mac while leaving Colleague unread.
    let mut completions = hub.subscribe_completions();
    completions.borrow_and_update();
    assert!(
        hub.set_agent_outcome_read(pane, "t1", true, mac.device.bundle_id)
            .await
            .unwrap()
            .is_some()
    );
    assert!(completions.has_changed().unwrap());
    let after_read = personalize(&mac).await;
    assert!(after_read.read);
    assert!(!after_read.handled);
    assert!(after_read.notification_cursor.is_none());
    assert_eq!(due(&pool, "t1").await, ["colleague"]);
    assert!(!personalize(&colleague).await.read);

    // Handle it, then mark unread: clears handled, assigns a strictly larger cursor, and never
    // re-enqueues push or desktop notifications.
    hub.handle_agent_outcome(pane, "t1", true, Some(mac.device.bundle_id))
        .await
        .unwrap();
    assert!(personalize(&mac).await.handled);
    completions.borrow_and_update();
    assert!(
        hub.set_agent_outcome_read(pane, "t1", false, mac.device.bundle_id)
            .await
            .unwrap()
            .is_some()
    );
    assert!(!completions.has_changed().unwrap());
    let after_unread = personalize(&mac).await;
    assert!(!after_unread.read);
    assert!(!after_unread.handled);
    let fresh_cursor = after_unread
        .notification_cursor
        .expect("fresh unread cursor");
    assert!(fresh_cursor > initial_cursor);
    assert_eq!(due(&pool, "t1").await, ["colleague"]);

    // A delayed read for the old cursor cannot clear the newer unread mark.
    let changed = ledger::acknowledge(
        &mut pool.acquire().await.unwrap(),
        pane,
        mac.device.bundle_id,
        initial_cursor,
    )
    .await
    .unwrap();
    assert!(!changed);
    assert!(!personalize(&mac).await.read);

    // Reading through the fresh cursor clears it cleanly.
    let changed = ledger::acknowledge(
        &mut pool.acquire().await.unwrap(),
        pane,
        mac.device.bundle_id,
        fresh_cursor,
    )
    .await
    .unwrap();
    assert!(changed);
    assert!(personalize(&mac).await.read);

    // A stale completion key is rejected.
    assert!(
        hub.set_agent_outcome_read(pane, "stale", false, mac.device.bundle_id)
            .await
            .unwrap()
            .is_none()
    );

    let (_, _, opener) = super::harness::add_workspace(&pool, host, "Caller").await;
    let delegated = |turn: &str| {
        let pool = pool.clone();
        let request = stoa_protocol::DaemonPaneReadRequest {
            opener: Some(opener),
            turn_id: turn.to_owned(),
        };
        async move {
            let mut tx = pool.begin().await.unwrap();
            let applied = ledger::read_delegated_turn(&mut tx, host, pane, &request)
                .await
                .unwrap();
            tx.commit().await.unwrap();
            applied
        }
    };
    assert!(!delegated("t1").await, "no unique requester");
    ledger::request(&pool, opener, Some(&mac.device.bundle_id.to_string()))
        .await
        .unwrap();
    assert!(delegated("t2").await);
    send(
        3,
        serde_json::json!({"type":"turnState","turnId":"t2","state":"completed"}),
    )
    .await;
    send(
        4,
        serde_json::json!({"type":"attention","reason":"finished","turnId":"t2","timestamp":"t2"}),
    )
    .await;
    assert!(personalize(&mac).await.read, "read before the relay");
    assert!(!personalize(&colleague).await.read);
    send(
        5,
        serde_json::json!({"type":"turnState","turnId":"t3","state":"completed"}),
    )
    .await;
    send(
        6,
        serde_json::json!({"type":"attention","reason":"finished","turnId":"t3","timestamp":"t3"}),
    )
    .await;
    assert!(delegated("t2").await);
    assert!(!personalize(&mac).await.read, "newer turn is untouched");
    assert!(delegated("t3").await);
    assert!(personalize(&mac).await.read);
    assert!(!personalize(&mac).await.handled);
    assert!(!personalize(&colleague).await.read);
}
