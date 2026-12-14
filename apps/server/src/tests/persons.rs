//! A person's display name, the name a new person gives when a Host invitation brings them in,
//! and a registered device joining its person with a device invitation.
use crate::tests::harness::router;
use axum::http::{StatusCode, header};
use stoa_protocol::{
    AccessDeviceList, AccessDeviceUpdate, AccessInvite, AccessInviteKind, AccessInviteRequest,
    AccessRedeemRequest, AccessRedeemResult, AgentNotificationDefault, AgentNotificationMode,
};
use tower::ServiceExt;
use uuid::Uuid;

use super::harness::{
    ORIGIN, add_host, add_invite, config, database, get, post_json, response_json,
};
use crate::AppState;

fn redeem(code: &str, device: &str, person: Option<&str>, remember: bool) -> AccessRedeemRequest {
    AccessRedeemRequest {
        intent_id: Some(crate::crypto::random_token(32)),
        redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
        encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
        code: code.into(),
        device_name: device.into(),
        remember,
        person_name: person.map(str::to_owned),
    }
}

fn cookie_of(response: &axum::response::Response) -> String {
    response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

async fn bundle_of(pool: &sqlx::SqlitePool, device: &str) -> String {
    sqlx::query_scalar("SELECT bundle_id FROM access_devices WHERE name = ?")
        .bind(device)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_new_person_names_themselves_before_the_host_invitation_is_used() {
    let pool = database().await;
    let host = add_host(&pool).await;
    add_invite(&pool, host, "AAAAA-AAAAA").await;
    let app = router(AppState::new(pool.clone(), config()));

    let asked = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem("AAAAA-AAAAA", "Mac Studio", None, true),
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(asked.status(), StatusCode::CONFLICT);
    let body: serde_json::Value = response_json(asked).await;
    assert_eq!(body["code"], "person_name_required");

    // The invitation is still unused, so the same code works with the name.
    let named = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem("AAAAA-AAAAA", "Mac Studio", Some(" 지훈 "), true),
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(named.status(), StatusCode::OK);
    let cookie = cookie_of(&named);
    let result: AccessRedeemResult = response_json(named).await;
    assert_eq!(result.person_name.as_deref(), Some("지훈"));
    assert!(!result.joined);

    let list: AccessDeviceList = response_json(
        app.clone()
            .oneshot(get(
                &format!("/api/access/devices?daemonId={host}"),
                Some(&cookie),
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(list.devices[0].person_name.as_deref(), Some("지훈"));

    // A temporary device may not rename its person; a remembered one may.
    let renamed = app
        .clone()
        .oneshot(post_json(
            "/api/access/devices/self",
            &AccessDeviceUpdate {
                person_name: Some("이지훈".into()),
                ..Default::default()
            },
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(renamed.status(), StatusCode::NO_CONTENT);
    let status: serde_json::Value = response_json(
        app.clone()
            .oneshot(get("/api/auth/status", Some(&cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status["device"]["personName"], "이지훈");
    let too_long = app
        .oneshot(post_json(
            "/api/access/devices/self",
            &AccessDeviceUpdate {
                person_name: Some("가".repeat(41)),
                ..Default::default()
            },
            Some(ORIGIN),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(too_long.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_registered_device_joins_its_person_and_brings_its_hosts_along() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let other_host = add_host(&pool).await;
    add_invite(&pool, host, "AAAAA-AAAAA").await;
    add_invite(&pool, other_host, "BBBBB-BBBBB").await;
    let app = router(AppState::new(pool.clone(), config()));

    // Two devices of the same person that came in with Host invitations, as two people.
    let phone = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem("AAAAA-AAAAA", "Fold", Some("지훈"), true),
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    let phone_cookie = cookie_of(&phone);
    let desktop = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem("BBBBB-BBBBB", "Desktop", Some("지훈"), true),
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    let desktop_cookie = cookie_of(&desktop);
    let old_bundle = bundle_of(&pool, "Desktop").await;
    let pane = Uuid::now_v7().to_string();
    sqlx::query("INSERT INTO access_pane_requesters (pane_id, bundle_id) VALUES (?, ?)")
        .bind(&pane)
        .bind(&old_bundle)
        .execute(&pool)
        .await
        .ok();
    assert_ne!(bundle_of(&pool, "Fold").await, old_bundle);

    let setting = AgentNotificationDefault {
        mode: AgentNotificationMode::Questions,
        revision: 0,
    };
    let response = app
        .clone()
        .oneshot(post_json(
            "/api/access/devices/self",
            &AccessDeviceUpdate {
                agent_notification_default: Some(setting),
                ..Default::default()
            },
            Some(ORIGIN),
            Some(&phone_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let status: serde_json::Value = response_json(
        app.clone()
            .oneshot(get("/api/auth/status", Some(&desktop_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        status["device"]["agentNotificationDefault"],
        serde_json::json!({"mode":"all","revision":0})
    );
    // The phone invites one more of its own devices; the desktop opens the link.
    let invite: AccessInvite = response_json(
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
                Some(ORIGIN),
                Some(&phone_cookie),
            ))
            .await
            .unwrap(),
    )
    .await;
    let joined = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem(&invite.code, "Desktop", None, true),
            Some(ORIGIN),
            Some(&desktop_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(joined.status(), StatusCode::OK);
    // The desktop keeps its session: no new cookie, no second device.
    assert!(joined.headers().get(header::SET_COOKIE).is_none());
    let result: AccessRedeemResult = response_json(joined).await;
    assert!(result.joined);
    assert_eq!(result.person_name.as_deref(), Some("지훈"));
    let person = bundle_of(&pool, "Fold").await;
    assert_eq!(bundle_of(&pool, "Desktop").await, person);
    let devices: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM access_devices")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(devices, 2);
    // The empty person is gone, and its Host came along.
    let old: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM access_bundles WHERE id = ?")
        .bind(&old_bundle)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(old, 0);
    let mut hosts: Vec<String> =
        sqlx::query_scalar("SELECT daemon_id FROM access_grants WHERE bundle_id = ?")
            .bind(&person)
            .fetch_all(&pool)
            .await
            .unwrap();
    hosts.sort();
    let mut expected = vec![host.to_string(), other_host.to_string()];
    expected.sort();
    assert_eq!(hosts, expected);
    assert_eq!(result.daemon_ids.len(), 2);
    let response = app
        .clone()
        .oneshot(post_json(
            "/api/access/devices/self",
            &AccessDeviceUpdate {
                agent_notification_default: Some(AgentNotificationDefault {
                    mode: AgentNotificationMode::All,
                    revision: 0,
                }),
                notify_all: Some(true),
                ..Default::default()
            },
            Some(ORIGIN),
            Some(&desktop_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let status: serde_json::Value = response_json(
        app.oneshot(get("/api/auth/status", Some(&desktop_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        status["device"]["agentNotificationDefault"],
        serde_json::json!({"mode":"questions","revision":1})
    );
    assert_eq!(status["device"]["notifyAll"], false);
}

#[tokio::test]
async fn a_temporary_device_still_gets_a_new_device_with_a_device_invitation() {
    let pool = database().await;
    let host = add_host(&pool).await;
    add_invite(&pool, host, "AAAAA-AAAAA").await;
    add_invite(&pool, host, "CCCCC-CCCCC").await;
    let app = router(AppState::new(pool.clone(), config()));
    let owner = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem("AAAAA-AAAAA", "Mac", Some("지훈"), true),
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    let owner_cookie = cookie_of(&owner);
    let cafe = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem("CCCCC-CCCCC", "Cafe", Some("손님"), false),
            Some(ORIGIN),
            None,
        ))
        .await
        .unwrap();
    let cafe_cookie = cookie_of(&cafe);
    let invite: AccessInvite = response_json(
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
                Some(ORIGIN),
                Some(&owner_cookie),
            ))
            .await
            .unwrap(),
    )
    .await;
    let again = app
        .clone()
        .oneshot(post_json(
            "/api/access/redeem",
            &redeem(&invite.code, "Cafe 2", None, false),
            Some(ORIGIN),
            Some(&cafe_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(again.status(), StatusCode::OK);
    let temporary_cookie = cookie_of(&again);
    let result: AccessRedeemResult = response_json(again).await;
    assert!(!result.joined);
    assert_eq!(
        bundle_of(&pool, "Cafe 2").await,
        bundle_of(&pool, "Mac").await
    );
    // The temporary registration stays where it was until it lapses.
    assert_ne!(
        bundle_of(&pool, "Cafe").await,
        bundle_of(&pool, "Mac").await
    );

    let response = app
        .clone()
        .oneshot(post_json(
            "/api/access/devices/self",
            &AccessDeviceUpdate {
                agent_notification_default: Some(AgentNotificationDefault {
                    mode: AgentNotificationMode::Questions,
                    revision: 0,
                }),
                ..Default::default()
            },
            Some(ORIGIN),
            Some(&temporary_cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let status: serde_json::Value = response_json(
        app.oneshot(get("/api/auth/status", Some(&owner_cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        status["device"]["agentNotificationDefault"],
        serde_json::json!({"mode":"all","revision":0})
    );
}

/// A page offering an invitation learns what it does, and from whom, only with the link's verifier;
/// any origin may ask, as the apps' bundled launcher pages do.
#[tokio::test]
async fn an_invitation_preview_names_the_inviting_person_only_with_the_proof() {
    let pool = database().await;
    let host = add_host(&pool).await;
    add_invite(&pool, host, "HOSTS-ABCDE").await;
    sqlx::query("INSERT INTO access_bundles (id, name) VALUES ('bundle', 'Jamie')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO access_invites (id, code_hash, kind, bundle_id, verifier, expires_at)
         VALUES (?, ?, 'device', 'bundle', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour'))",
    )
    .bind(Uuid::now_v7().to_string())
    .bind(crate::crypto::token_hash("DEVIC-ABCDE"))
    .bind(crate::tests::harness::INVITE_VERIFIER)
    .execute(&pool)
    .await
    .unwrap();
    let app = router(AppState::new(pool, config()));
    let preview = |code: &str, proof: &str| {
        let request = axum::http::Request::post("/api/access/invites/preview")
            .header(header::CONTENT_TYPE, "text/plain")
            .body(axum::body::Body::from(
                serde_json::to_vec(&stoa_protocol::AccessInvitePreviewRequest {
                    code: code.into(),
                    verifier: proof.into(),
                })
                .unwrap(),
            ))
            .unwrap();
        app.clone().oneshot(request)
    };
    // The verifier answers a preview; it never redeems, which needs its preimage.
    let proof = crate::tests::harness::INVITE_VERIFIER;
    let device = preview("devic-abcde", proof).await.unwrap();
    assert_eq!(device.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    let device: stoa_protocol::AccessInvitePreview = response_json(device).await;
    assert_eq!(device.kind, AccessInviteKind::Device);
    assert_eq!(device.person_name.as_deref(), Some("Jamie"));
    // A Host's own invitation (`stoa daemon pair`) names nobody.
    let host_invite: stoa_protocol::AccessInvitePreview =
        response_json(preview("HOSTS-ABCDE", proof).await.unwrap()).await;
    assert_eq!(host_invite.kind, AccessInviteKind::Daemon);
    assert_eq!(host_invite.person_name, None);
    // The code alone reveals nothing.
    let guessed = preview("DEVIC-ABCDE", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .await
        .unwrap();
    assert_eq!(guessed.status(), StatusCode::CONFLICT);
    assert_eq!(guessed.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
}
