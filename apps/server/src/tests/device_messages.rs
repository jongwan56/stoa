//! Sibling confirmations and deliveries between a person's remembered devices.
use axum::http::StatusCode;
use stoa_domain::DaemonId;
use stoa_protocol::{DeviceMessageKind, DeviceMessageList, DeviceMessageRequest};
use tower::ServiceExt;
use uuid::Uuid;

use super::harness::{
    DEVICE_KEY, ORIGIN, add_device, add_host, config, database, get, post_empty, post_json,
    response_json, router, session_cookie,
};
use crate::AppState;

/// Adds a device of `kind` for `token` to the person `of` belongs to, and returns its ID.
async fn add_sibling(pool: &sqlx::SqlitePool, of: &str, token: &str, kind: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, encryption_key)
         SELECT ?, bundle_id, 'Sibling', ?, ?, ? FROM access_devices WHERE token_hash = ?",
    )
    .bind(id.to_string())
    .bind(kind)
    .bind(crate::crypto::token_hash(token))
    .bind(DEVICE_KEY)
    .bind(crate::crypto::token_hash(of))
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn device_id(pool: &sqlx::SqlitePool, token: &str) -> Uuid {
    sqlx::query_scalar::<_, String>("SELECT id FROM access_devices WHERE token_hash = ?")
        .bind(crate::crypto::token_hash(token))
        .fetch_one(pool)
        .await
        .unwrap()
        .parse()
        .unwrap()
}

fn ring(to: Uuid, host: DaemonId, body: &str) -> DeviceMessageRequest {
    DeviceMessageRequest {
        id: Uuid::now_v7(),
        to,
        kind: DeviceMessageKind::Ring,
        body: body.into(),
        daemon_id: Some(host),
    }
}

#[tokio::test]
async fn a_person_s_remembered_devices_reach_each_other_and_no_one_else() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let other_host = add_host(&pool).await;
    let sender = add_device(&pool, "sender", &[host]).await;
    let recipient = add_sibling(&pool, "sender", "recipient", "device").await;
    let temporary = add_sibling(&pool, "sender", "temporary", "temporary").await;
    add_device(&pool, "stranger", &[host]).await;
    let stranger = device_id(&pool, "stranger").await;
    let state = AppState::new(pool.clone(), config());
    let mut updates = state.hub.subscribe();
    let app = router(state);
    let send = |cookie: &str, message: &DeviceMessageRequest| {
        app.clone().oneshot(post_json(
            "/api/access/device-messages",
            message,
            Some(ORIGIN),
            Some(cookie),
        ))
    };
    let list = |token: &str| {
        let app = app.clone();
        let cookie = session_cookie(token);
        async move {
            response_json::<DeviceMessageList>(
                app.oneshot(get("/api/access/device-messages", Some(&cookie)))
                    .await
                    .unwrap(),
            )
            .await
            .messages
        }
    };

    let delivery = ring(recipient, host, "sealed");
    assert_eq!(
        send(&sender, &delivery).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    // The recipient looks for the Host's keys.
    assert!(matches!(
        updates.try_recv().unwrap(),
        stoa_protocol::ServerMessage::HostKeysChanged { daemon_id } if daemon_id == host
    ));
    // The same message again is accepted; another one under its ID is not.
    assert_eq!(
        send(&sender, &delivery).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let altered = DeviceMessageRequest {
        body: "other".into(),
        ..delivery.clone()
    };
    assert_eq!(
        send(&sender, &altered).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let waiting = list("recipient").await;
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].id, delivery.id);
    assert_eq!(waiting[0].from, device_id(&pool, "sender").await);
    assert_eq!(waiting[0].daemon_id, Some(host));

    // Nobody outside the person and no temporary device: not one of the sender's siblings.
    for refused in [
        ring(stranger, host, "sealed"),
        ring(temporary, host, "sealed"),
    ] {
        assert_eq!(
            send(&sender, &refused).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
    // A Host the person lacks is refused, but the recipient stays a sibling.
    assert_eq!(
        send(&sender, &ring(recipient, other_host, "sealed"))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send(
            &session_cookie("temporary"),
            &ring(recipient, host, "sealed")
        )
        .await
        .unwrap()
        .status(),
        StatusCode::FORBIDDEN
    );
    assert!(list("stranger").await.is_empty());

    // Acknowledging removes it.
    let acknowledged = app
        .clone()
        .oneshot(post_empty(
            &format!("/api/access/device-messages/{}/ack", delivery.id),
            Some(ORIGIN),
            Some(&session_cookie("recipient")),
        ))
        .await
        .unwrap();
    assert_eq!(acknowledged.status(), StatusCode::NO_CONTENT);
    assert!(list("recipient").await.is_empty());

    // Losing the Host drops its deliveries; removing the sender drops what it sent.
    send(&sender, &ring(recipient, host, "sealed"))
        .await
        .unwrap();
    let confirmation = DeviceMessageRequest {
        id: Uuid::now_v7(),
        to: recipient,
        kind: DeviceMessageKind::Link,
        body: "{}".into(),
        daemon_id: None,
    };
    send(&sender, &confirmation).await.unwrap();
    let left = app
        .clone()
        .oneshot(post_empty(
            &format!("/api/daemons/{host}/leave"),
            Some(ORIGIN),
            Some(&sender),
        ))
        .await
        .unwrap();
    assert_eq!(left.status(), StatusCode::NO_CONTENT);
    let waiting = list("recipient").await;
    assert_eq!(
        waiting
            .iter()
            .map(|message| message.kind)
            .collect::<Vec<_>>(),
        [DeviceMessageKind::Link]
    );
    let revoked = app
        .clone()
        .oneshot(post_empty(
            &format!(
                "/api/access/devices/{}/revoke",
                device_id(&pool, "sender").await
            ),
            Some(ORIGIN),
            Some(&session_cookie("recipient")),
        ))
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
    assert!(list("recipient").await.is_empty());
}
