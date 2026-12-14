//! Daemon install sessions and credentials.
use crate::tests::harness::router;
use axum::{
    body::Body,
    http::{Request, StatusCode, header},
};
use stoa_protocol::{
    InstallSessionCreated, InstallSessionPollRequest, InstallSessionPollResponse,
    InstallSessionRequest, InstallSessionSummary, ServerMessage,
};
use tower::ServiceExt;

use super::harness::{
    DEVICE_KEY, INVITE_PROOF, INVITE_VERIFIER, ORIGIN, add_device, add_session, config, database,
    get, post_empty, post_json, response_json,
};
use crate::AppState;

#[tokio::test]
async fn install_credentials_are_one_time_relinkable_and_revocable() {
    let pool = database().await;
    let session_cookie = add_session(&pool, "device").await;
    let state = AppState::new(pool.clone(), config());
    let mut updates = state.hub.subscribe();
    let app = router(state);

    let started = app
        .clone()
        .oneshot(post_json(
            "/api/install-sessions",
            &InstallSessionRequest {
                hostname: Some("studio".into()),
                platform: "linux".into(),
                architecture: "x86_64".into(),
                daemon_version: "0.1.0".into(),
                existing_daemon_id: None,
                setup_code: None,
                verifier: None,
            },
            None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(started.status(), StatusCode::OK);
    let created: InstallSessionCreated = response_json(started).await;
    assert!(updates.try_recv().is_err());
    for action in ["approve", "deny"] {
        let response = app
            .clone()
            .oneshot(post_empty(
                &format!("/api/install-sessions/{}/{action}", created.user_code),
                Some(ORIGIN),
                Some(&session_cookie),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    let poll_path = format!("/api/install-sessions/{}/poll", created.session_id);
    let poll_request = InstallSessionPollRequest {
        polling_secret: created.polling_secret,
    };
    let delivered = app
        .clone()
        .oneshot(post_json(&poll_path, &poll_request, None, None))
        .await
        .unwrap();
    assert_eq!(delivered.status(), StatusCode::OK);
    let response: InstallSessionPollResponse = response_json(delivered).await;
    let (original_id, old_credential) = match response {
        InstallSessionPollResponse::Approved {
            daemon_id,
            credential,
            ..
        } => (daemon_id, credential),
        other => panic!("unexpected install response: {other:?}"),
    };

    tokio::time::sleep(std::time::Duration::from_millis(1_100)).await;
    let repeated = app
        .clone()
        .oneshot(post_json(&poll_path, &poll_request, None, None))
        .await
        .unwrap();
    assert_eq!(repeated.status(), StatusCode::CONFLICT);

    let relinked = app
        .clone()
        .oneshot(post_json(
            "/api/install-sessions",
            &InstallSessionRequest {
                hostname: Some("studio".into()),
                platform: "linux".into(),
                architecture: "x86_64".into(),
                daemon_version: "0.1.0".into(),
                existing_daemon_id: Some(original_id),
                setup_code: None,
                verifier: None,
            },
            None,
            None,
        ))
        .await
        .unwrap();
    let relink: InstallSessionCreated = response_json(relinked).await;
    assert!(
        relink
            .verification_url
            .ends_with(&format!("/install/approve/{}", relink.user_code))
    );
    assert!(
        matches!(updates.try_recv().unwrap(), ServerMessage::PendingInstallsChanged { daemon_id } if daemon_id == Some(original_id))
    );
    let owner_cookie = add_device(&pool, "owner", &[original_id]).await;
    for (cookie, codes) in [
        (&session_cookie, vec![]),
        (&owner_cookie, vec![&relink.user_code]),
    ] {
        let pending: Vec<InstallSessionSummary> = response_json(
            app.clone()
                .oneshot(get("/api/install-sessions/pending", Some(cookie)))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(
            pending
                .iter()
                .map(|session| &session.user_code)
                .collect::<Vec<_>>(),
            codes
        );
    }
    let approve_path = format!("/api/install-sessions/{}/approve", relink.user_code);
    let forbidden = app
        .clone()
        .oneshot(post_empty(
            &approve_path,
            Some(ORIGIN),
            Some(&session_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::NOT_FOUND);
    let approved = app
        .clone()
        .oneshot(post_empty(&approve_path, Some(ORIGIN), Some(&owner_cookie)))
        .await
        .unwrap();
    assert_eq!(approved.status(), StatusCode::OK);
    let metadata: (String, String, String) = sqlx::query_as(
        "SELECT hostname, platform, status FROM daemon_install_sessions WHERE id = ?",
    )
    .bind(relink.session_id.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(metadata, (String::new(), String::new(), "approved".into()));
    assert!(
        matches!(updates.try_recv().unwrap(), ServerMessage::PendingInstallsChanged { daemon_id } if daemon_id == Some(original_id))
    );
    // An invitation the old credential issued ends with it.
    let earlier_invite: stoa_protocol::AccessInvite = response_json(
        app.clone()
            .oneshot(
                Request::post(format!("/api/daemons/{original_id}/invites"))
                    .header(header::AUTHORIZATION, format!("Bearer {old_credential}"))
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
    .await;
    let delivered = app
        .clone()
        .oneshot(post_json(
            &format!("/api/install-sessions/{}/poll", relink.session_id),
            &InstallSessionPollRequest {
                polling_secret: relink.polling_secret,
            },
            None,
            None,
        ))
        .await
        .unwrap();
    let new_credential = match response_json::<InstallSessionPollResponse>(delivered).await {
        InstallSessionPollResponse::Approved {
            daemon_id,
            credential,
            name,
            pairing: None,
        } => {
            assert_eq!(daemon_id, original_id);
            assert_eq!(
                name.as_str(),
                stoa_text::text_in(stoa_text::Language::En, "server.hosts.unnamed", &[])
            );
            credential
        }
        other => panic!("unexpected relink response: {other:?}"),
    };
    assert_ne!(new_credential, old_credential);
    let old_invite = app
        .clone()
        .oneshot(
            Request::post(format!("/api/daemons/{original_id}/invites"))
                .header(header::AUTHORIZATION, format!("Bearer {old_credential}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({"verifier": crate::tests::harness::INVITE_VERIFIER})
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(old_invite.status(), StatusCode::UNAUTHORIZED);
    let redeemed = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &stoa_protocol::AccessRedeemRequest {
                intent_id: Some(crate::crypto::random_token(32)),
                redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
                encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
                code: earlier_invite.code,
                device_name: "Phone".into(),
                remember: true,
                person_name: Some("Owner".into()),
            },
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(redeemed.status(), StatusCode::CONFLICT);

    let revoked = app
        .clone()
        .oneshot(
            Request::post(format!("/api/daemons/{original_id}/credential/revoke"))
                .header(header::AUTHORIZATION, format!("Bearer {new_credential}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
    // Purging via the Daemon's own credential removes the Host record and notifies clients.
    let boundary = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            match updates.recv().await.unwrap() {
                ServerMessage::SnapshotRequired { sequence } => break sequence,
                ServerMessage::HostKeysChanged { daemon_id } => assert_eq!(daemon_id, original_id),
                ServerMessage::VersionsChanged { daemon_id } => {
                    assert_eq!(daemon_id, Some(original_id))
                }
                message => panic!("unexpected notification {message:?}"),
            }
        }
    })
    .await
    .unwrap();
    let snapshot: stoa_protocol::StoredBootstrap = response_json(
        app.oneshot(super::harness::get("/api/bootstrap", Some(&session_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(snapshot.sequence, boundary);
    assert!(snapshot.daemons.is_empty());
}

#[tokio::test]
async fn purge_removes_host_workspaces_relink_sessions_closed_items_and_shares() {
    let pool = database().await;
    let session_cookie = add_session(&pool, "device").await;
    let host = super::harness::add_host(&pool).await;
    let keep = super::harness::add_host(&pool).await;
    let credential = "purge-daemon-credential";
    sqlx::query("UPDATE daemons SET credential_hash = ? WHERE id = ?")
        .bind(crate::crypto::token_hash(credential))
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let (workspace_a, _, _) = super::harness::add_workspace(&pool, host, "Old Work").await;
    let (workspace_b, _, _) = super::harness::add_workspace(&pool, host, "Closed Work").await;
    let (kept_ws, _, _) = super::harness::add_workspace(&pool, keep, "Kept Work").await;
    // Create a closed item belonging to the Host that will be purged.
    super::harness::add_key(&pool, host).await;
    let state = AppState::new(pool.clone(), config());
    let receipt = super::harness::mutate_layout(
        &state,
        super::harness::stored_request(stoa_protocol::StoredNameCommand::WorkspaceDelete {
            workspace_id: workspace_b,
            summary: super::harness::seal("closed.summary", "Closed Work"),
            contexts: Default::default(),
        }),
    )
    .await
    .unwrap();
    assert!(matches!(
        receipt,
        stoa_protocol::MutationReceipt::Applied { .. }
    ));
    let mut updates = state.hub.subscribe();
    let mut share_revocations = state.shares.revocations();
    // Create an active share link on a Pane belonging to `host`; purging `host` must revoke it.
    let share_id = uuid::Uuid::now_v7();
    let pane_id: String = sqlx::query_scalar(
        "SELECT p.id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE t.workspace_id = ? LIMIT 1",
    )
    .bind(workspace_a.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO pane_shares (id, pane_id, token_hash, hint, mode, expires_at)
         VALUES (?, ?, 'share-hash', 'hint', 'read', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour'))",
    )
    .bind(share_id.to_string())
    .bind(&pane_id)
    .execute(&pool)
    .await
    .unwrap();
    let app = router(state);

    // A pending relink install session references the Host via FK; purging the Host must clear it.
    let relink = app
        .clone()
        .oneshot(post_json(
            "/api/install-sessions",
            &InstallSessionRequest {
                hostname: Some("old-mac".into()),
                platform: "macos".into(),
                architecture: "aarch64".into(),
                daemon_version: "0.2.250".into(),
                existing_daemon_id: Some(host),
                setup_code: None,
                verifier: None,
            },
            None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(relink.status(), StatusCode::OK);
    let _ = updates.try_recv();

    // Devices cannot delete a Host directly from the Server.
    let no_device_delete = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{host}/delete"),
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&session_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(no_device_delete.status(), StatusCode::NOT_FOUND);

    let purged = app
        .clone()
        .oneshot(
            Request::builder()
                .method(axum::http::Method::POST)
                .uri(format!("/api/daemons/{host}/credential/revoke"))
                .header(header::AUTHORIZATION, format!("Bearer {credential}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(purged.status(), StatusCode::NO_CONTENT);
    assert_eq!(share_revocations.try_recv().unwrap(), share_id);
    let sequence = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            match updates.recv().await.unwrap() {
                ServerMessage::SnapshotRequired { sequence } => break sequence,
                ServerMessage::HostKeysChanged { daemon_id } => assert_eq!(daemon_id, host),
                ServerMessage::VersionsChanged { daemon_id } => {
                    assert_eq!(daemon_id, Some(host))
                }
                message => panic!("unexpected notification {message:?}"),
            }
        }
    })
    .await
    .unwrap();
    let snapshot: stoa_protocol::StoredBootstrap = response_json(
        app.clone()
            .oneshot(super::harness::get("/api/bootstrap", Some(&session_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        snapshot.daemons.iter().map(|d| d.id).collect::<Vec<_>>(),
        [keep]
    );
    assert_eq!(snapshot.sequence, sequence);
    assert_eq!(snapshot.workspace_index.workspace_ids, [kept_ws]);
    assert!(
        !snapshot
            .workspaces
            .iter()
            .any(|workspace| workspace.id == workspace_a)
    );
    let closed_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM closed_items")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(closed_count, 0);
    let relink_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM daemon_install_sessions WHERE requested_daemon_id = ?",
    )
    .bind(host.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(relink_count, 0);
}

#[tokio::test]
async fn remembered_devices_can_leave_shared_or_solo_hosts_and_temporary_devices_cannot() {
    let pool = database().await;
    let owner_cookie = add_session(&pool, "owner").await;
    let host = super::harness::add_host(&pool).await;
    let (workspace_id, _, _) = super::harness::add_workspace(&pool, host, "Shared Work").await;
    let state = AppState::new(pool.clone(), config());
    let app = router(state);

    // Missing Origin is refused.
    let no_origin = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{host}/leave"),
            &serde_json::json!({}),
            None,
            Some(&owner_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(no_origin.status(), StatusCode::FORBIDDEN);

    // Invite a teammate (remembered device) and a temporary device to the same Host.
    let invite: stoa_protocol::AccessInvite = response_json(
        app.clone()
            .oneshot(post_json(
                "/api/access/invites",
                &stoa_protocol::AccessInviteRequest {
                    intent_id: Some(uuid::Uuid::now_v7()),
                    issue_token: Some(crate::crypto::random_token(32)),
                    verifier: crate::tests::harness::INVITE_VERIFIER.into(),
                    ring_host_ids: None,
                    ring: None,
                    kind: stoa_protocol::AccessInviteKind::Daemon,
                    daemon_id: Some(host),
                },
                Some(ORIGIN),
                Some(&owner_cookie),
            ))
            .await
            .unwrap(),
    )
    .await;
    let teammate_res = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &stoa_protocol::AccessRedeemRequest {
                intent_id: Some(crate::crypto::random_token(32)),
                redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
                encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
                code: invite.code,
                device_name: "Teammate".into(),
                remember: true,
                person_name: Some("Teammate".into()),
            },
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(teammate_res.status(), StatusCode::OK);
    let teammate_cookie = teammate_res.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();

    let temp_invite: stoa_protocol::AccessInvite = response_json(
        app.clone()
            .oneshot(post_json(
                "/api/access/invites",
                &stoa_protocol::AccessInviteRequest {
                    intent_id: Some(uuid::Uuid::now_v7()),
                    issue_token: Some(crate::crypto::random_token(32)),
                    verifier: crate::tests::harness::INVITE_VERIFIER.into(),
                    ring_host_ids: None,
                    ring: None,
                    kind: stoa_protocol::AccessInviteKind::Daemon,
                    daemon_id: Some(host),
                },
                Some(ORIGIN),
                Some(&owner_cookie),
            ))
            .await
            .unwrap(),
    )
    .await;
    let temp_res = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &stoa_protocol::AccessRedeemRequest {
                intent_id: Some(crate::crypto::random_token(32)),
                redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
                encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
                code: temp_invite.code,
                device_name: "Cafe".into(),
                remember: false,
                person_name: Some("Guest".into()),
            },
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    let temp_cookie = temp_res.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();

    // Temporary device cannot leave a Host.
    let forbidden = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{host}/leave"),
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&temp_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    // Teammate leaves the shared Host.
    let left = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{host}/leave"),
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&teammate_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(left.status(), StatusCode::NO_CONTENT);

    // Teammate no longer sees the Host, while owner still sees the Host and Workspace intact.
    let teammate_snapshot: stoa_protocol::StoredBootstrap = response_json(
        app.clone()
            .oneshot(super::harness::get(
                "/api/bootstrap",
                Some(&teammate_cookie),
            ))
            .await
            .unwrap(),
    )
    .await;
    assert!(teammate_snapshot.daemons.is_empty());
    let owner_snapshot: stoa_protocol::StoredBootstrap = response_json(
        app.clone()
            .oneshot(super::harness::get("/api/bootstrap", Some(&owner_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        owner_snapshot
            .daemons
            .iter()
            .map(|d| d.id)
            .collect::<Vec<_>>(),
        [host]
    );
    assert_eq!(owner_snapshot.workspace_index.workspace_ids, [workspace_id]);

    // Owner can also leave the now-solo Host; it disappears from owner's app but stays on the
    // Server so `stoa daemon pair` can re-attach it later.
    let owner_left = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{host}/leave"),
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&owner_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(owner_left.status(), StatusCode::NO_CONTENT);
    let owner_after: stoa_protocol::StoredBootstrap = response_json(
        app.clone()
            .oneshot(super::harness::get("/api/bootstrap", Some(&owner_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert!(owner_after.daemons.is_empty());
    let still_stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM daemons WHERE id = ?")
        .bind(host.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(still_stored, 1);

    // Leaving again fails as Not Found.
    let again = app
        .oneshot(post_json(
            &format!("/api/daemons/{host}/leave"),
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&owner_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(again.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn orphan_offline_hosts_are_swept_after_14_days_while_active_or_recent_hosts_stay() {
    let pool = database().await;
    let session_cookie = add_session(&pool, "owner").await;
    let stale_orphan = super::harness::add_host(&pool).await;
    let recent_orphan = super::harness::add_host(&pool).await;
    let granted_stale = super::harness::add_host(&pool).await;
    let invited_orphan = super::harness::add_host(&pool).await;
    let relinking_orphan = super::harness::add_host(&pool).await;
    let online_orphan = super::harness::add_host(&pool).await;

    let (stale_ws, _, _) = super::harness::add_workspace(&pool, stale_orphan, "Stale").await;
    let stale_pane: String = sqlx::query_scalar(
        "SELECT p.id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE t.workspace_id = ? LIMIT 1",
    )
    .bind(stale_ws.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    let share_id = uuid::Uuid::now_v7();
    sqlx::query(
        "INSERT INTO pane_shares (id, pane_id, token_hash, hint, mode, expires_at)
         VALUES (?, ?, 'orphan-share-hash', 'hint', 'read', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour'))",
    )
    .bind(share_id.to_string())
    .bind(&stale_pane)
    .execute(&pool)
    .await
    .unwrap();

    // Remove all grants except for `granted_stale`.
    for daemon in [
        stale_orphan,
        recent_orphan,
        invited_orphan,
        relinking_orphan,
        online_orphan,
    ] {
        sqlx::query("DELETE FROM access_grants WHERE daemon_id = ?")
            .bind(daemon.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }
    // Age `last_seen_at` on the stale hosts; keep `recent_orphan` under 14 days.
    for daemon in [
        stale_orphan,
        granted_stale,
        invited_orphan,
        relinking_orphan,
        online_orphan,
    ] {
        sqlx::query(
            "UPDATE daemons SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 days')
             WHERE id = ?",
        )
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query(
        "UPDATE daemons SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-13 days')
         WHERE id = ?",
    )
    .bind(recent_orphan.to_string())
    .execute(&pool)
    .await
    .unwrap();

    // Active invitation protects `invited_orphan`.
    sqlx::query(
        "INSERT INTO access_invites (id, code_hash, kind, daemon_id, expires_at)
         VALUES (?, 'invite-hash', 'daemon', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 minutes'))",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(invited_orphan.to_string())
    .execute(&pool)
    .await
    .unwrap();

    // Active pending relink session protects `relinking_orphan`.
    sqlx::query(
        "INSERT INTO daemon_install_sessions (
             id, user_code, polling_secret_hash, hostname, platform, architecture, daemon_version,
             requested_daemon_id, status, created_at, expires_at
         ) VALUES (?, 'AAAA-BBBB', 'poll-hash', 'mac', 'macos', 'aarch64', '0.2.250',
                   ?, 'pending', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                   strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 minutes'))",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(relinking_orphan.to_string())
    .execute(&pool)
    .await
    .unwrap();

    let state = AppState::new(pool.clone(), config());
    let mut share_revocations = state.shares.revocations();
    // Active connection protects `online_orphan` even if its stored `last_seen_at` were old.
    let _online = state
        .hub
        .register_daemon_control_with(
            online_orphan,
            uuid::Uuid::now_v7(),
            stoa_protocol::DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;

    let removed = crate::state::sweep_orphan_daemons(&state).await.unwrap();
    assert_eq!(removed, 1);
    assert_eq!(share_revocations.try_recv().unwrap(), share_id);

    let remaining: Vec<String> = sqlx::query_scalar("SELECT id FROM daemons")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert!(!remaining.contains(&stale_orphan.to_string()));
    for kept in [
        recent_orphan,
        granted_stale,
        invited_orphan,
        relinking_orphan,
        online_orphan,
    ] {
        assert!(
            remaining.contains(&kept.to_string()),
            "expected {kept} to survive sweep"
        );
    }

    // `granted_stale` is still visible to its registered device.
    let app = router(state);
    let snapshot: stoa_protocol::StoredBootstrap = response_json(
        app.oneshot(super::harness::get("/api/bootstrap", Some(&session_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        snapshot.daemons.iter().map(|d| d.id).collect::<Vec<_>>(),
        [granted_stale]
    );
}

fn new_host(hostname: Option<&str>) -> InstallSessionRequest {
    InstallSessionRequest {
        hostname: hostname.map(Into::into),
        platform: "macos".into(),
        architecture: "aarch64".into(),
        daemon_version: "0.2.330".into(),
        existing_daemon_id: None,
        setup_code: None,
        // As the install sends for the approval link it prints.
        verifier: Some(INVITE_VERIFIER.into()),
    }
}

fn with_setup_code(request: InstallSessionRequest, code: Option<String>) -> InstallSessionRequest {
    InstallSessionRequest {
        setup_code: Some(code.expect("a setup code while the Server is empty")),
        ..request
    }
}

/// As the Host's Daemon does when it first connects with its credential.
async fn connect_host(pool: &sqlx::SqlitePool, daemon_id: stoa_domain::DaemonId) {
    sqlx::query(
        "UPDATE daemons SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
    )
    .bind(daemon_id.to_string())
    .execute(pool)
    .await
    .unwrap();
}

async fn poll(app: &axum::Router, created: &InstallSessionCreated) -> InstallSessionPollResponse {
    let response = app
        .clone()
        .oneshot(post_json(
            &format!("/api/install-sessions/{}/poll", created.session_id),
            &InstallSessionPollRequest {
                polling_secret: created.polling_secret.clone(),
            },
            None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response_json(response).await
}

#[tokio::test]
async fn by_approval_a_new_host_waits_for_a_remembered_device_once_the_server_is_not_empty() {
    let pool = database().await;
    let mut configuration = config();
    configuration.host_registration = crate::config::HostRegistration::Approval;
    let state = AppState::new(pool.clone(), configuration);
    let setup_code = state.setup_code.clone();
    let mut updates = state.hub.subscribe();
    let app = router(state);
    let start = |request: InstallSessionRequest| {
        app.clone()
            .oneshot(post_json("/api/install-sessions", &request, None, None))
    };

    // Nobody could approve the first Host of an empty Server, so it registers at once with the
    // setup code the Server printed.
    let refused = start(new_host(Some("first"))).await.unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let first: InstallSessionCreated = response_json(
        start(with_setup_code(
            new_host(Some("first")),
            setup_code.current(),
        ))
        .await
        .unwrap(),
    )
    .await;
    let InstallSessionPollResponse::Approved {
        daemon_id: first_id,
        ..
    } = poll(&app, &first).await
    else {
        panic!("the first Host registers at once");
    };
    connect_host(&pool, first_id).await;

    let waiting: InstallSessionCreated =
        response_json(start(new_host(Some("team-mac"))).await.unwrap()).await;
    assert!(matches!(
        updates.try_recv().unwrap(),
        ServerMessage::PendingInstallsChanged { daemon_id: None }
    ));
    assert_eq!(
        poll(&app, &waiting).await,
        InstallSessionPollResponse::Pending
    );

    // A Daemon that names no hostname for a new Host predates approval and cannot wait for it.
    let unsupported = start(new_host(None)).await.unwrap();
    assert_eq!(unsupported.status(), StatusCode::CONFLICT);
    let error: stoa_protocol::ErrorResponse = response_json(unsupported).await;
    assert_eq!(error.code, "host_approval_unsupported");
    // Nor can one whose install prints no approval link.
    let unlinked = start(InstallSessionRequest {
        verifier: None,
        ..new_host(Some("team-mac"))
    })
    .await
    .unwrap();
    assert_eq!(unlinked.status(), StatusCode::CONFLICT);
    let error: stoa_protocol::ErrorResponse = response_json(unlinked).await;
    assert_eq!(error.code, "host_approval_unsupported");

    // Any remembered device on this Server, with or without that Host, sees and approves it.
    let member = add_device(&pool, "member", &[]).await;
    let pending: Vec<InstallSessionSummary> = response_json(
        app.clone()
            .oneshot(get("/api/install-sessions/pending", Some(&member)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].hostname, "team-mac");
    assert_eq!(pending[0].existing_daemon_id, None);
    let approved = app
        .clone()
        .oneshot(post_json(
            &format!("/api/install-sessions/{}/approve", waiting.user_code),
            &stoa_protocol::InstallApprovalRequest {
                redeem_proof: INVITE_PROOF.into(),
                invite_id: uuid::Uuid::now_v7(),
            },
            Some(ORIGIN),
            Some(&member),
        ))
        .await
        .unwrap();
    assert_eq!(approved.status(), StatusCode::OK);
    tokio::time::sleep(std::time::Duration::from_millis(1_100)).await;
    let InstallSessionPollResponse::Approved { daemon_id, .. } = poll(&app, &waiting).await else {
        panic!("the approved Host registers");
    };
    assert_ne!(daemon_id, first_id);
    let stored: String =
        sqlx::query_scalar("SELECT hostname FROM daemon_install_sessions WHERE user_code = ?")
            .bind(&waiting.user_code)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(stored, "", "a decided request keeps no hostname");
    let kept: (String, String) = sqlx::query_as(
        "SELECT platform, architecture FROM daemon_install_sessions WHERE user_code = ?",
    )
    .bind(&waiting.user_code)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(kept, (String::new(), String::new()), "nor its machine");

    // Without Hosts the Server is not empty while a remembered device could still approve.
    sqlx::query("DELETE FROM daemons")
        .execute(&pool)
        .await
        .unwrap();
    let after_removal: InstallSessionCreated =
        response_json(start(new_host(Some("next-mac"))).await.unwrap()).await;
    assert_eq!(
        poll(&app, &after_removal).await,
        InstallSessionPollResponse::Pending
    );

    // A remembered device that has lapsed approves nothing, so the Server is empty again.
    sqlx::query(
        "UPDATE access_devices
         SET last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 days')",
    )
    .execute(&pool)
    .await
    .unwrap();
    // A request without a code finds it so and prints a code before the next sweep would.
    let refused = start(new_host(Some("later-mac"))).await.unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let after_lapse: InstallSessionCreated = response_json(
        start(with_setup_code(
            new_host(Some("later-mac")),
            setup_code.current(),
        ))
        .await
        .unwrap(),
    )
    .await;
    assert!(matches!(
        poll(&app, &after_lapse).await,
        InstallSessionPollResponse::Approved { .. }
    ));
}

/// A new Host whose install sent a verifier is approved only with the proof from its link, and the
/// approval grants it to the approving person and pairs the approving device.
#[tokio::test]
async fn approving_a_new_host_from_its_link_pairs_the_approving_device() {
    let pool = database().await;
    let mut configuration = config();
    configuration.host_registration = crate::config::HostRegistration::Approval;
    let state = AppState::new(pool.clone(), configuration);
    let app = router(state);
    // A remembered device makes the Server non-empty, so a new Host waits.
    let member = add_device(&pool, "member", &[]).await;
    let other = add_device(&pool, "other", &[]).await;
    let waiting: InstallSessionCreated = response_json(
        app.clone()
            .oneshot(post_json(
                "/api/install-sessions",
                &new_host(Some("team-mac")),
                None,
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    let pending: Vec<InstallSessionSummary> = response_json(
        app.clone()
            .oneshot(get("/api/install-sessions/pending", Some(&member)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(pending[0].hostname, "team-mac");

    let approve_path = format!("/api/install-sessions/{}/approve", waiting.user_code);
    let invite_id = uuid::Uuid::now_v7();
    let approve = |cookie: &str, proof: &str| {
        app.clone().oneshot(post_json(
            &approve_path,
            &stoa_protocol::InstallApprovalRequest {
                redeem_proof: proof.into(),
                invite_id,
            },
            Some(ORIGIN),
            Some(cookie),
        ))
    };
    // The banner has no secret, and a wrong secret is no better.
    let without = app
        .clone()
        .oneshot(post_empty(&approve_path, Some(ORIGIN), Some(&member)))
        .await
        .unwrap();
    assert_eq!(without.status(), StatusCode::CONFLICT);
    let wrong = approve(&member, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .await
        .unwrap();
    assert_eq!(wrong.status(), StatusCode::CONFLICT);

    let approved: stoa_protocol::InstallApproval =
        response_json(approve(&member, INVITE_PROOF).await.unwrap()).await;
    let pairing = approved
        .pairing
        .expect("the link pairs the approving device");
    assert_eq!(pairing.invite_id, invite_id);
    // A retry by the same device gets the same pairing; another device gets nothing.
    let retried: stoa_protocol::InstallApproval =
        response_json(approve(&member, INVITE_PROOF).await.unwrap()).await;
    assert_eq!(retried.pairing, Some(pairing.clone()));
    assert_eq!(
        approve(&other, INVITE_PROOF).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );

    let (device_id, device_name): (String, String) =
        sqlx::query_as("SELECT id, name FROM access_devices WHERE token_hash = ?")
            .bind(crate::crypto::token_hash("member"))
            .fetch_one(&pool)
            .await
            .unwrap();
    let granted: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM access_grants g JOIN access_devices d ON d.bundle_id = g.bundle_id
         WHERE d.id = ? AND g.daemon_id = ?)",
    )
    .bind(&device_id)
    .bind(pairing.daemon_id.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(granted, "the approving person gets the Host");
    let requested: String = sqlx::query_scalar(
        "SELECT requested_key FROM pending_pairings WHERE invite_id = ? AND daemon_id = ? AND device_id = ?",
    )
    .bind(invite_id.to_string())
    .bind(pairing.daemon_id.to_string())
    .bind(&device_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(requested, DEVICE_KEY);

    // The install learns which device to wait for, and confirms it with the link's secret.
    let InstallSessionPollResponse::Approved {
        daemon_id,
        pairing: Some(install),
        ..
    } = poll(&app, &waiting).await
    else {
        panic!("the Host is approved with a pairing");
    };
    assert_eq!(daemon_id, pairing.daemon_id);
    assert_eq!(install.invite_id, invite_id);
    assert_eq!(install.device_id.to_string(), device_id);
    assert_eq!(install.device_name, device_name);
}

/// Devices list a waiting request until the Server says it expired, on the Server's clock.
#[tokio::test]
async fn a_waiting_request_is_announced_again_when_it_expires() {
    let pool = database().await;
    let mut configuration = config();
    configuration.host_registration = crate::config::HostRegistration::Approval;
    let state = AppState::new(pool.clone(), configuration);
    let setup_code = state.setup_code.clone();
    let mut updates = state.hub.subscribe();
    let app = router(state);
    let start = |request: InstallSessionRequest| {
        app.clone()
            .oneshot(post_json("/api/install-sessions", &request, None, None))
    };
    // The first attempt without one makes the Server print its setup code.
    let refused = start(new_host(Some("first"))).await.unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let first: InstallSessionCreated = response_json(
        start(with_setup_code(
            new_host(Some("first")),
            setup_code.current(),
        ))
        .await
        .unwrap(),
    )
    .await;
    let InstallSessionPollResponse::Approved { daemon_id, .. } = poll(&app, &first).await else {
        panic!("the first Host registers at once");
    };
    connect_host(&pool, daemon_id).await;
    while updates.try_recv().is_ok() {}
    let _waiting: InstallSessionCreated =
        response_json(start(new_host(Some("team-mac"))).await.unwrap()).await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ServerMessage::PendingInstallsChanged { daemon_id: None }
    ));
    // Paused only now: a paused clock would let the database's own waits time out.
    tokio::time::pause();
    // Margins either side cover the moments the request took before the clock paused.
    tokio::time::advance(std::time::Duration::from_secs(10 * 60 - 30)).await;
    assert!(updates.try_recv().is_err());
    tokio::time::advance(std::time::Duration::from_secs(60)).await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ServerMessage::PendingInstallsChanged { daemon_id: None }
    ));
}

#[tokio::test]
async fn an_empty_servers_first_host_needs_its_setup_code_once_and_a_restart_makes_a_new_one() {
    let pool = database().await;
    let approval = || {
        let mut configuration = config();
        configuration.host_registration = crate::config::HostRegistration::Approval;
        AppState::new(pool.clone(), configuration)
    };
    let start = |app: &axum::Router, code: Option<&str>| {
        let request = InstallSessionRequest {
            setup_code: code.map(Into::into),
            ..new_host(Some("first-mac"))
        };
        app.clone()
            .oneshot(post_json("/api/install-sessions", &request, None, None))
    };
    let refusal = async |response: axum::response::Response| {
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        response_json::<stoa_protocol::ErrorResponse>(response)
            .await
            .code
    };

    // The Server keeps a code from its start while it is empty.
    let state = approval();
    crate::install::refresh_setup_code(&state).await.unwrap();
    let setup_code = state.setup_code.clone();
    let first_code = setup_code.current().unwrap();
    let app = router(state);
    assert_eq!(
        refusal(start(&app, None).await.unwrap()).await,
        "setup_code_required",
        "an older Daemon, which sends no code, is refused"
    );
    assert_eq!(
        refusal(start(&app, Some("ABCD-EFGH-JKLM-NPQR")).await.unwrap()).await,
        "setup_code_invalid"
    );
    assert_eq!(
        setup_code.current().as_ref(),
        Some(&first_code),
        "a wrong guess spends nothing"
    );

    // A Server restarted while still empty makes a new code, and the old one stops working.
    let state = approval();
    crate::install::refresh_setup_code(&state).await.unwrap();
    let setup_code = state.setup_code.clone();
    let code = setup_code.current().unwrap();
    assert_ne!(code, first_code);
    let handle = state.clone();
    let app = router(state);
    assert_eq!(
        refusal(start(&app, Some(&first_code)).await.unwrap()).await,
        "setup_code_invalid"
    );
    assert_eq!(
        refusal(
            start(&app, Some(&format!("{code}{}", " ".repeat(64))))
                .await
                .unwrap()
        )
        .await,
        "setup_code_invalid",
        "a code too long to be typed is a wrong one, which the installer asks again for"
    );
    let registered: InstallSessionCreated =
        response_json(start(&app, Some(&code.to_lowercase())).await.unwrap()).await;
    assert_eq!(setup_code.current(), None, "a used code is spent");

    // An installer that never collected its credential, or never started with it, leaves the
    // Server empty, so its retry takes the new code the Server printed for it, and the Host the
    // earlier code registered is no longer the first.
    assert_eq!(
        refusal(start(&app, Some(&code)).await.unwrap()).await,
        "setup_code_invalid"
    );
    let retry = setup_code.current().unwrap();
    assert_ne!(retry, code);
    let second: InstallSessionCreated =
        response_json(start(&app, Some(&retry)).await.unwrap()).await;
    assert_eq!(
        poll(&app, &registered).await,
        InstallSessionPollResponse::Denied,
        "the earlier Host's credential is never issued"
    );
    let InstallSessionPollResponse::Approved {
        daemon_id: second_id,
        credential: second_credential,
        ..
    } = poll(&app, &second).await
    else {
        panic!("the retry registers the first Host at once");
    };

    // So too once its credential was collected but its Daemon never connected, with the device
    // invitations it issued and a grant a temporary device took from one.
    let pair = async || -> stoa_protocol::AccessInvite {
        response_json(
            app.clone()
                .oneshot(
                    Request::post(format!("/api/daemons/{second_id}/invites"))
                        .header(header::AUTHORIZATION, format!("Bearer {second_credential}"))
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(
                            serde_json::json!({"verifier": super::harness::INVITE_VERIFIER})
                                .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await
    };
    let request = |code: &str, remember: bool| stoa_protocol::AccessRedeemRequest {
        intent_id: Some(crate::crypto::random_token(32)),
        redeem_proof: Some(super::harness::INVITE_PROOF.into()),
        encryption_key: Some(super::harness::DEVICE_KEY.into()),
        code: code.into(),
        device_name: "Phone".into(),
        remember,
        person_name: Some("Owner".into()),
    };
    let send = |request: &stoa_protocol::AccessRedeemRequest| {
        app.clone()
            .oneshot(post_json("/api/access/redeem", request, Some(ORIGIN), None))
    };
    let redeem = |code: &str, remember: bool| send(&request(code, remember));
    let taken = pair().await;
    let unused = pair().await;
    let temporary = request(&taken.code, false);
    assert_eq!(
        send(&temporary).await.unwrap().status(),
        StatusCode::OK,
        "a temporary device leaves the Server empty"
    );
    assert_eq!(
        send(&temporary).await.unwrap().status(),
        StatusCode::OK,
        "a retried redemption reads its receipt"
    );
    let grants = async || -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM access_grants WHERE daemon_id = ?")
            .bind(second_id.to_string())
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    assert_eq!(grants().await, 1);
    assert_eq!(
        refusal(start(&app, Some(&retry)).await.unwrap()).await,
        "setup_code_invalid"
    );
    let retry = setup_code.current().unwrap();
    let created: InstallSessionCreated =
        response_json(start(&app, Some(&retry)).await.unwrap()).await;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {second_credential}").parse().unwrap(),
    );
    assert!(matches!(
        crate::auth::authenticate_daemon(&handle, second_id, &headers).await,
        Err(crate::error::AppError::Unauthorized)
    ));
    assert_eq!(
        redeem(&unused.code, true).await.unwrap().status(),
        StatusCode::CONFLICT,
        "the superseded Host's invitation is gone"
    );
    assert_eq!(grants().await, 0, "and so is the grant taken from it");
    let retried = send(&temporary).await.unwrap();
    assert_eq!(retried.status(), StatusCode::GONE);
    assert_eq!(
        response_json::<stoa_protocol::ErrorResponse>(retried)
            .await
            .code,
        "redemption_invalidated",
        "with the receipt of the redemption that took it"
    );
    // An invitation of a Host without a credential is never redeemed.
    sqlx::query(
        "INSERT INTO access_invites (id, code_hash, kind, daemon_id, verifier, expires_at)
         VALUES (?, ?, 'daemon', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour'))",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(crate::crypto::token_hash("BBBBB-BBBBB"))
    .bind(second_id.to_string())
    .bind(super::harness::INVITE_VERIFIER)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        redeem("BBBBB-BBBBB", true).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    // With no grant left, the orphan sweep removes the superseded Host once it is old enough (and
    // the invitation this test wrote has gone).
    sqlx::query("DELETE FROM access_invites WHERE daemon_id = ?")
        .bind(second_id.to_string())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE daemons SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 days')
         WHERE id = ?",
    )
    .bind(second_id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    crate::state::sweep_orphan_daemons(&handle).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM daemons WHERE id = ?")
        .bind(second_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
    let InstallSessionPollResponse::Approved { daemon_id, .. } = poll(&app, &created).await else {
        panic!("the second retry registers the first Host at once");
    };
    // Once that Host has connected the Server is not empty, and a new Host waits for approval.
    connect_host(&pool, daemon_id).await;
    let waiting: InstallSessionCreated =
        response_json(start(&app, Some(&retry)).await.unwrap()).await;
    assert_eq!(
        poll(&app, &waiting).await,
        InstallSessionPollResponse::Pending
    );

    // The code is spent: once the Server is empty again it takes only a new one.
    sqlx::query("DELETE FROM daemons")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        refusal(start(&app, Some(&retry)).await.unwrap()).await,
        "setup_code_invalid"
    );
    let next = setup_code.current().unwrap();
    assert_ne!(next, retry);
    let created: InstallSessionCreated =
        response_json(start(&app, Some(&next)).await.unwrap()).await;
    assert!(matches!(
        poll(&app, &created).await,
        InstallSessionPollResponse::Approved { .. }
    ));

    // An open Server asks for no code, empty or not.
    sqlx::query("DELETE FROM daemons")
        .execute(&pool)
        .await
        .unwrap();
    let open = router(AppState::new(pool.clone(), config()));
    let created: InstallSessionCreated = response_json(start(&open, None).await.unwrap()).await;
    assert!(matches!(
        poll(&open, &created).await,
        InstallSessionPollResponse::Approved { .. }
    ));
}

#[tokio::test]
async fn a_setup_code_refresh_finds_the_server_as_a_host_removal_in_progress_leaves_it() {
    let database = super::harness::DatabaseFile::new().await;
    let pool = database.pool.clone();
    let daemon_id = super::harness::add_host(&pool).await;
    connect_host(&pool, daemon_id).await;
    let mut configuration = config();
    configuration.host_registration = crate::config::HostRegistration::Approval;
    let state = AppState::new(pool.clone(), configuration);

    // A sweep refreshes the code while the last Host's removal is being written.
    let mut removal = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("DELETE FROM daemons")
        .execute(&mut *removal)
        .await
        .unwrap();
    let refresh = tokio::spawn({
        let state = state.clone();
        async move { crate::install::refresh_setup_code(&state).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(
        !refresh.is_finished(),
        "the refresh waits for the removal rather than acting on what it saw before"
    );
    removal.commit().await.unwrap();
    refresh.await.unwrap().unwrap();
    assert!(
        state.setup_code.current().is_some(),
        "the Server the removal emptied keeps a code"
    );
}

#[tokio::test]
async fn a_closed_server_registers_no_new_host_and_one_address_starts_only_ten_an_hour() {
    let pool = database().await;
    let mut configuration = config();
    configuration.host_registration = crate::config::HostRegistration::Closed;
    let closed = router(AppState::new(pool.clone(), configuration));
    let refused = closed
        .oneshot(post_json(
            "/api/install-sessions",
            &new_host(Some("mac")),
            None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let error: stoa_protocol::ErrorResponse = response_json(refused).await;
    assert_eq!(error.code, "host_registration_closed");

    let open = router(AppState::new(pool, config()));
    for _ in 0..10 {
        let response = open
            .clone()
            .oneshot(post_json(
                "/api/install-sessions",
                &new_host(Some("mac")),
                None,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    let limited = open
        .oneshot(post_json(
            "/api/install-sessions",
            &new_host(Some("mac")),
            None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(limited.headers().contains_key(header::RETRY_AFTER));
}
