//! Registering a device and the HTTP API a registered device uses.
use crate::tests::harness::router;
use axum::http::{StatusCode, header};
use stoa_protocol::AccessRedeemRequest;
use tower::ServiceExt;
use uuid::Uuid;

use super::harness::{
    ORIGIN, add_host, add_invite, add_session, config, database, get, post_json, response_json,
};
use crate::AppState;

#[tokio::test]
async fn redeeming_requires_exact_origin_and_sets_host_cookie() {
    let pool = database().await;
    let daemon = add_host(&pool).await;
    add_invite(&pool, daemon, "AAAAA-AAAAA").await;
    let app = router(AppState::new(pool, config()));
    let request = AccessRedeemRequest {
        intent_id: Some(crate::crypto::random_token(32)),
        redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
        encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
        code: "aaaaa aaaaa".into(),
        device_name: "Phone".into(),
        remember: true,
        person_name: Some("Owner".into()),
    };

    let response = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &request,
            Some("https://evil.example"),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let response = app
        .oneshot(post_json(
            "/api/access/redeem",
            &request,
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let cookie = response
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cookie.starts_with("__Host-stoa_session="));
    assert!(cookie.contains("HttpOnly"));
    assert!(cookie.contains("SameSite=Strict"));
    assert!(cookie.contains("Secure"));
    assert!(cookie.contains("Max-Age=1209600"));
}

#[tokio::test]
async fn versions_need_a_device_and_are_not_cached() {
    let pool = database().await;
    let id = add_host(&pool).await;
    let cookie = add_session(&pool, "device").await;
    let state = AppState::new(pool, config());
    let (registration, _, _) = state
        .hub
        .register_daemon_control(
            id,
            Uuid::now_v7(),
            None,
            stoa_protocol::DaemonConnectionStatus::Online,
        )
        .await;
    state
        .hub
        .set_daemon_version(id, registration, "0.1.0".into())
        .await;
    state
        .hub
        .set_daemon_hosts(
            id,
            registration,
            vec![stoa_protocol::DaemonHostVersion {
                kind: stoa_protocol::DaemonHostKind::Agent,
                version: Some("0.1.0".into()),
                generation: Some(1),
                target_generation: 2,
                compatible_generation: None,
                update: stoa_protocol::DaemonHostUpdate::Automatic,
                waiting: Some(stoa_protocol::DaemonHostWait {
                    reason: stoa_protocol::DaemonHostWaitReason::Turn,
                    pane_id: None,
                    pane_count: None,
                    since: 1_700_000_000,
                }),
            }],
        )
        .await;
    let app = router(state);
    let anonymous = app
        .clone()
        .oneshot(get("/api/versions", None))
        .await
        .unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    let result = app
        .oneshot(get("/api/versions", Some(&cookie)))
        .await
        .unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
    let value: serde_json::Value = response_json(result).await;
    assert_eq!(value["daemons"][id.to_string()]["version"], "0.1.0");
    assert_eq!(
        value["daemons"][id.to_string()]["hosts"],
        serde_json::json!([{
            "kind":"agent","version":"0.1.0","generation":1,
            "targetGeneration":2,"update":"automatic",
            "waiting":{"reason":"turn","since":1_700_000_000}
        }])
    );
    assert!(value["latestDaemon"].is_null());
    assert!(value["latestAndroid"].is_null());
    assert!(value["web"].is_null());
}

#[tokio::test]
async fn lost_key_signout_invalidates_the_cookie_but_preserves_the_device_and_its_grants() {
    let pool = database().await;
    let daemon = add_host(&pool).await;
    let cookie = super::harness::add_device(&pool, "lost-key-device", &[daemon]).await;
    let app = router(AppState::new(pool.clone(), config()));
    let status: stoa_protocol::AuthStatus = response_json(
        app.clone()
            .oneshot(get("/api/auth/status", Some(&cookie)))
            .await
            .unwrap(),
    )
    .await;
    let old_device = status.device.unwrap();
    let response = app
        .clone()
        .oneshot(post_json(
            "/api/auth/forget-session",
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    let stale: stoa_protocol::AuthStatus = response_json(
        app.oneshot(get("/api/auth/status", Some(&cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert!(!stale.authenticated);
    let keep: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM access_devices d JOIN access_grants g ON g.bundle_id = d.bundle_id WHERE d.id = ? AND g.daemon_id = ?)",
    ).bind(old_device.id.to_string()).bind(daemon.to_string()).fetch_one(&pool).await.unwrap();
    assert!(keep);
}

#[tokio::test]
async fn host_registration_intents_survive_delivery_and_generation_changes() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

    let pool = database().await;
    let host = add_host(&pool).await;
    let cookie = super::harness::add_device(&pool, "host-registration-intents", &[host]).await;
    sqlx::query(
        "INSERT INTO host_key_generations
         (daemon_id, generation, removal_revision, previous_active, commitment, signature, state)
         VALUES (?, 1, 0, 0, 'commitment', 'signature', 'active')",
    )
    .bind(host.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let state = AppState::new(pool.clone(), config());
    let (_, mut control, _) = state
        .hub
        .register_daemon_control_with(
            host,
            Uuid::now_v7(),
            stoa_protocol::DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let app = router(state);
    let delivery_path = format!("/api/daemons/{host}/deliveries");
    let envelope_path = format!("/api/daemons/{host}/envelopes/self");
    let mut intro = stoa_protocol::HostDeliveryRequest {
        intent_id: Uuid::now_v7(),
        sealed: format!("e1.1.rpc.introduce.{}", URL_SAFE_NO_PAD.encode([0; 32]))
            .try_into()
            .unwrap(),
    };
    let mut envelope_bytes = [0; 113];
    envelope_bytes[0] = 4;
    let envelope = stoa_protocol::SelfKeyEnvelope {
        intent_id: Uuid::now_v7(),
        g: 1,
        envelope: URL_SAFE_NO_PAD.encode(envelope_bytes),
    };
    for (path, request, status) in [
        (
            &delivery_path,
            serde_json::to_value(&intro).unwrap(),
            StatusCode::ACCEPTED,
        ),
        (
            &envelope_path,
            serde_json::to_value(&envelope).unwrap(),
            StatusCode::NO_CONTENT,
        ),
    ] {
        let response = app
            .clone()
            .oneshot(post_json(path, &request, Some(ORIGIN), Some(&cookie)))
            .await
            .unwrap();
        assert_eq!(response.status(), status);
    }

    let stoa_protocol::DaemonServerMessage::HostDelivery(first) = control.try_recv().unwrap()
    else {
        panic!("expected the original delivery")
    };
    let response = app
        .clone()
        .oneshot(post_json(
            &delivery_path,
            &intro,
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let stoa_protocol::DaemonServerMessage::HostDelivery(retry) = control.try_recv().unwrap()
    else {
        panic!("expected the same outstanding delivery")
    };
    assert_eq!(retry, first);

    let drained = sqlx::query("DELETE FROM host_deliveries")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(drained.rows_affected(), 1);
    sqlx::query("UPDATE host_key_envelopes SET source = 'pair', envelope = 'daemon-envelope'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE host_key_generations SET state = 'retired'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE daemons SET rotation_pending = 1")
        .execute(&pool)
        .await
        .unwrap();

    for (path, request, status) in [
        (
            &delivery_path,
            serde_json::to_value(&intro).unwrap(),
            StatusCode::ACCEPTED,
        ),
        (
            &envelope_path,
            serde_json::to_value(&envelope).unwrap(),
            StatusCode::NO_CONTENT,
        ),
    ] {
        let response = app
            .clone()
            .oneshot(post_json(path, &request, Some(ORIGIN), Some(&cookie)))
            .await
            .unwrap();
        assert_eq!(response.status(), status);
    }
    let queued: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM host_deliveries")
        .fetch_one(&pool)
        .await
        .unwrap();
    let saved: String = sqlx::query_scalar("SELECT envelope FROM host_key_envelopes")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(queued, 0);
    assert!(control.try_recv().is_err());
    assert_eq!(saved, "daemon-envelope");

    intro.sealed = format!("e1.1.rpc.introduce.{}", URL_SAFE_NO_PAD.encode([1; 32]))
        .try_into()
        .unwrap();
    let response = app
        .oneshot(post_json(
            &delivery_path,
            &intro,
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn host_invitation_issuance_replays_one_link_and_ends_at_expiry() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let cookie = super::harness::add_device(&pool, "issuer", &[host]).await;
    let other_cookie = super::harness::add_device(&pool, "other-issuer", &[host]).await;
    let app = router(AppState::new(pool.clone(), config()));
    let request = stoa_protocol::AccessInviteRequest {
        kind: stoa_protocol::AccessInviteKind::Daemon,
        intent_id: Some(Uuid::now_v7()),
        issue_token: Some(crate::crypto::random_token(32)),
        daemon_id: Some(host),
        verifier: super::harness::INVITE_VERIFIER.into(),
        ring_host_ids: None,
        ring: None,
    };
    let path = "/api/access/invites";
    let send = |cookie: &str, payload: &stoa_protocol::AccessInviteRequest| {
        app.clone()
            .oneshot(post_json(path, payload, Some(ORIGIN), Some(cookie)))
    };
    let first: stoa_protocol::AccessInvite =
        response_json(send(&cookie, &request).await.unwrap()).await;
    let replay: stoa_protocol::AccessInvite =
        response_json(send(&cookie, &request).await.unwrap()).await;
    assert_eq!(replay, first);
    assert_eq!(Some(first.invite_id), request.intent_id);
    assert_eq!(
        send(&other_cookie, &request).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let substituted = stoa_protocol::AccessInviteRequest {
        issue_token: Some(crate::crypto::random_token(32)),
        ..request.clone()
    };
    assert_eq!(
        send(&cookie, &substituted).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let (stored_code, stored_token, count): (String, String, i64) =
        sqlx::query_as("SELECT code_hash, issue_token_hash, COUNT(*) FROM access_invites")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(count, 1);
    assert_eq!(stored_code, crate::crypto::token_hash(&first.code));
    assert_eq!(
        stored_token,
        crate::crypto::token_hash(request.issue_token.as_deref().unwrap())
    );
    sqlx::query("UPDATE access_invites SET expires_at = '2000-01-01T00:00:00Z'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        send(&cookie, &request).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let new_request = stoa_protocol::AccessInviteRequest {
        intent_id: Some(Uuid::now_v7()),
        ..request
    };
    assert_eq!(
        send(&cookie, &new_request).await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn membership_changes_are_committed_with_one_revision_and_old_envelopes_removed() {
    let pool = database().await;
    let daemon = add_host(&pool).await;
    let other = add_host(&pool).await;
    let keeper = super::harness::add_device(&pool, "retained-membership", &[daemon, other]).await;
    let mut expired_ids = Vec::new();
    for (index, kind) in ["temporary", "device"].into_iter().enumerate() {
        let token = format!("expired-membership-{index}");
        super::harness::add_device(&pool, &token, &[daemon]).await;
        let id: String = sqlx::query_scalar(
            "UPDATE access_devices SET kind = ?, last_active_at = '2000-01-01T01:00:00Z'
             WHERE token_hash = ? RETURNING id",
        )
        .bind(kind)
        .bind(crate::crypto::token_hash(&token))
        .fetch_one(&pool)
        .await
        .unwrap();
        expired_ids.push(id);
    }
    sqlx::query(
        "INSERT INTO host_key_generations
            (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
         VALUES (?, 1, 'active', 0, 0, 'commitment', 'signature')",
    )
    .bind(daemon.to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO host_key_envelopes (daemon_id, generation, device_id, source, envelope)
         SELECT ?, 1, id, 'pair', 'example' FROM access_devices",
    )
    .bind(daemon.to_string())
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(crate::access_api::sweep(&pool).await.unwrap(), 2);
    let (revision, pending): (i64, bool) =
        sqlx::query_as("SELECT removal_revision, rotation_pending FROM daemons WHERE id = ?")
            .bind(daemon.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((revision, pending), (1, true));
    let (revision, removed): (i64, String) =
        sqlx::query_as("SELECT removal_revision, device_ids FROM host_removals")
            .fetch_one(&pool)
            .await
            .unwrap();
    let mut recorded: Vec<String> = serde_json::from_str(&removed).unwrap();
    recorded.sort();
    expired_ids.sort();
    assert_eq!((revision, recorded), (1, expired_ids));
    let keeper_id: String = sqlx::query_scalar("SELECT id FROM access_devices")
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO pending_pairings (invite_id, daemon_id, device_id, requested_key, expires_at)
         VALUES (?, ?, ?, 'fixture', '2999-01-01T00:00:00.000Z')",
    )
    .bind(Uuid::now_v7().to_string())
    .bind(daemon.to_string())
    .bind(&keeper_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO access_redemption_intents (intent_hash, request_hash, device_id, result_json, remember, expires_at)
         VALUES ('fixture', 'fixture', ?, ?, 1, '2999-01-01T00:00:00.000Z')",
    )
    .bind(&keeper_id).bind(serde_json::json!({"pairing":{"daemonId":daemon}}).to_string())
    .execute(&pool).await.unwrap();
    let redeem = AccessRedeemRequest {
        intent_id: Some(crate::crypto::random_token(32)),
        code: "ABCDE-FGHJK".into(),
        redeem_proof: None,
        encryption_key: None,
        device_name: "Test".into(),
        remember: true,
        person_name: None,
    };
    let hash = crate::crypto::token_hash(redeem.intent_id.as_deref().unwrap());
    sqlx::query("UPDATE access_redemption_intents SET intent_hash = ?, request_hash = ?, result_json = ?, cookie_salt = 'cookie-fixture'")
        .bind(&hash).bind(crate::crypto::token_hash(&serde_json::to_string(&redeem).unwrap()))
        .bind(serde_json::json!({"deviceId":keeper_id,"daemonIds":[daemon,other],"ring":"opaque-ring"}).to_string())
        .execute(&pool).await.unwrap();
    for host in [daemon, other] {
        sqlx::query("INSERT INTO access_redemption_hosts(intent_hash, daemon_id) VALUES (?, ?)")
            .bind(&hash)
            .bind(host.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }
    let app = router(AppState::new(pool.clone(), config()));
    let replay = app
        .clone()
        .oneshot(post_json("/api/access/redeem", &redeem, Some(ORIGIN), None))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::OK);
    assert!(replay.headers().contains_key(header::SET_COOKIE));
    let first: serde_json::Value = response_json(replay).await;
    assert_eq!(first["ring"], "opaque-ring");
    let response = app
        .clone()
        .oneshot(post_json(
            &format!("/api/daemons/{daemon}/leave"),
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&keeper),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let (revision, remaining): (i64, i64) = sqlx::query_as(
        "SELECT removal_revision, (SELECT COUNT(*) FROM host_key_envelopes) FROM daemons WHERE id = ?",
    )
    .bind(daemon.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((revision, remaining), (2, 0));
    let remaining_registration: i64 = sqlx::query_scalar(
        "SELECT (SELECT COUNT(*) FROM pending_pairings) + (SELECT COUNT(*) FROM access_redemption_intents WHERE NOT invalidated)",
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(
        remaining_registration, 0,
        "leaving removes pairing state even though the device survives"
    );
    let replay = app
        .oneshot(post_json("/api/access/redeem", &redeem, Some(ORIGIN), None))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::GONE);
    assert!(!replay.headers().contains_key(header::SET_COOKIE));
    let body: serde_json::Value = response_json(replay).await;
    assert_eq!(body["code"], "redemption_invalidated");
    assert!(!body.to_string().contains("opaque-ring"));
}

#[tokio::test]
async fn rejected_and_unacknowledged_prepares_reserve_abandoned_generations() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use stoa_protocol::{KeyGenerationStatement, PrepareKeyGeneration};
    let pool = database().await;
    let host = super::harness::add_host_with_credential(&pool, "rotation-credential").await;
    sqlx::query("UPDATE daemons SET identity_key = ?, removal_revision = 1 WHERE id = ?")
        .bind(super::harness::DEVICE_KEY)
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let app = router(AppState::new(pool.clone(), config()));
    let statement = |g, removal_revision| KeyGenerationStatement {
        g,
        removal_revision,
        previous_active: 0,
        commitment: URL_SAFE_NO_PAD.encode([g as u8; 32]),
        signature: URL_SAFE_NO_PAD.encode([g as u8; 64]),
    };
    let request = |route: &str, json: serde_json::Value| {
        let mut request = post_json(
            &format!("/api/daemons/{host}/key-generations{route}"),
            &json,
            None,
            None,
        );
        request.headers_mut().insert(
            header::AUTHORIZATION,
            "Bearer rotation-credential".parse().unwrap(),
        );
        app.clone().oneshot(request)
    };
    let sent = |statement| {
        serde_json::to_value(PrepareKeyGeneration {
            statement,
            envelopes: vec![],
        })
        .unwrap()
    };
    assert_eq!(
        request("", sent(statement(1, 0))).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        request("", sent(statement(2, 1))).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    for original in [statement(1, 0), statement(2, 1)] {
        let g = original.g;
        let abandon = serde_json::to_value(original).unwrap();
        for _ in 0..2 {
            assert_eq!(
                request("/abandon", abandon.clone()).await.unwrap().status(),
                StatusCode::NO_CONTENT
            );
        }
        assert_eq!(
            request("", sent(statement(g, 1))).await.unwrap().status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            request(&format!("/{g}/activate"), serde_json::json!(null))
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
    }
    assert_eq!(
        request("", sent(statement(3, 1))).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request("/3/activate", serde_json::json!(null))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    let generations: Vec<(u32, String)> = sqlx::query_as(
        "SELECT generation, state FROM host_key_generations WHERE daemon_id = ? ORDER BY generation",
    ).bind(host.to_string()).fetch_all(&pool).await.unwrap();
    assert_eq!(
        generations,
        vec![
            (1, "abandoned".into()),
            (2, "abandoned".into()),
            (3, "active".into())
        ]
    );
}

#[tokio::test]
async fn saturated_control_queue_leaves_recipients_due_until_activation() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let state = AppState::new(pool.clone(), config());
    let (_, mut queue, _) = state
        .hub
        .register_daemon_control_with(
            host,
            Uuid::now_v7(),
            stoa_protocol::DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    for _ in 0..queue.max_capacity() {
        assert!(
            state
                .hub
                .send_daemon_control(host, stoa_protocol::DaemonServerMessage::StartKeyReset)
                .await
        );
    }
    let device = Uuid::now_v7().to_string();
    let mut tx = pool.begin().await.unwrap();
    crate::host_membership::record(&mut tx, vec![(host.to_string(), device)])
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(
        crate::host_keys::send_recipients(&state, host)
            .await
            .is_err()
    );
    assert!(crate::host_keys::recipients_due(&pool, host).await.unwrap());
    sqlx::query("DELETE FROM host_removals WHERE daemon_id = ?")
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    assert!(crate::host_keys::recipients_due(&pool, host).await.unwrap());
    sqlx::query("UPDATE daemons SET rotation_pending = 0 WHERE id = ?")
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    assert!(!crate::host_keys::recipients_due(&pool, host).await.unwrap());
    assert!(queue.try_recv().is_ok());
}

#[tokio::test]
async fn stale_device_expectations_never_act_on_a_replaced_cookie() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let fresh = super::harness::add_device(&pool, "replacement-cookie", &[host]).await;
    let device: String = sqlx::query_scalar("SELECT id FROM access_devices")
        .fetch_one(&pool)
        .await
        .unwrap();
    let stale_device = Uuid::now_v7().to_string();
    let app = crate::router(AppState::new(pool.clone(), config()));
    for (path, body) in [
        ("/api/auth/logout".to_owned(), serde_json::json!({})),
        ("/api/auth/forget-session".to_owned(), serde_json::json!({})),
        (
            "/api/access/devices/self".to_owned(),
            serde_json::json!({"name":"old-tab"}),
        ),
        ("/api/access/activity".to_owned(), serde_json::json!({})),
        (format!("/api/daemons/{host}/leave"), serde_json::json!({})),
        (
            format!("/api/access/devices/{device}/revoke"),
            serde_json::json!({}),
        ),
    ] {
        let mut request = post_json(&path, &body, Some(ORIGIN), Some(&fresh));
        request.headers_mut().insert(
            crate::access::EXPECTED_DEVICE_HEADER,
            stale_device.parse().unwrap(),
        );
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT, "{path}");
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        let body: serde_json::Value = response_json(response).await;
        assert_eq!(body["code"], "device_changed", "{path}");
    }
    let unaffected: (String, i64) = sqlx::query_as(
        "SELECT token_hash, (SELECT COUNT(*) FROM access_grants)
         FROM access_devices WHERE id = ?",
    )
    .bind(&device)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        unaffected,
        (crate::crypto::token_hash("replacement-cookie"), 1)
    );
    let missing = app
        .oneshot(post_json(
            "/api/auth/logout",
            &serde_json::json!({}),
            Some(ORIGIN),
            Some(&fresh),
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
}
