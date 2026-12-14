//! Share links of Agent Panes: making, listing, opening and revoking them, and what a guest's
//! Agent socket may do.
use axum::{
    Router,
    http::{StatusCode, header},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use stoa_domain::PaneId;
use stoa_protocol::{
    AgentRelayMessage, PaneShareCreateRequest, PaneShareCreated, PaneShareLifetime, PaneShareList,
    PaneShareMode, ShareForkOpened, ShareOpenRequest, ShareOpenResult, ShareView,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use tower::ServiceExt;
use uuid::Uuid;

use super::harness::{
    LiveServer, ORIGIN, TempDir, WebSocket, add_agent_pane, add_device, config, database, get,
    post_json, receive_agent_relay, response_json,
};
use crate::AppState;

async fn send(app: &Router, request: axum::http::Request<axum::body::Body>) -> Response {
    app.clone().oneshot(request).await.unwrap()
}

async fn make_share(
    app: &Router,
    origin: &str,
    cookie: &str,
    pane: PaneId,
    mode: PaneShareMode,
) -> PaneShareCreated {
    let response = send(
        app,
        post_json(
            &format!("/api/panes/{pane}/shares"),
            &PaneShareCreateRequest {
                mode,
                intent_id: Uuid::now_v7(),
                issue_proof: crate::crypto::random_token(32),
                lifetime: PaneShareLifetime::Week,
            },
            Some(origin),
            Some(cookie),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    response_json(response).await
}

fn link_token(created: &PaneShareCreated) -> String {
    created.url.rsplit('/').next().unwrap().to_owned()
}

/// Opens a share link as a guest and returns the guest's `Cookie` header value.
async fn open_as_guest(app: &Router, origin: &str, token: &str, name: Option<&str>) -> String {
    let response = send(
        app,
        post_json(
            "/api/shares/open",
            &ShareOpenRequest {
                token: token.into(),
                guest_name: name.map(Into::into),
            },
            Some(origin),
            None,
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let set_cookie = response
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let ShareOpenResult::Opened { share_id } = response_json(response).await else {
        panic!("the link did not open");
    };
    assert!(set_cookie.starts_with(&format!("__Host-stoa_share_{share_id}=")));
    assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("Secure"));
    assert!(!set_cookie.contains("Max-Age"));
    set_cookie.split(';').next().unwrap().to_owned()
}

async fn requester(pool: &SqlitePool, pane: PaneId) -> Option<String> {
    sqlx::query_scalar("SELECT bundle_id FROM access_pane_requesters WHERE pane_id = ?")
        .bind(pane.to_string())
        .fetch_optional(pool)
        .await
        .unwrap()
}

async fn bundle_of(pool: &SqlitePool, token: &str) -> String {
    sqlx::query_scalar("SELECT bundle_id FROM access_devices WHERE token_hash = ?")
        .bind(crate::crypto::token_hash(token))
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn members_share_a_pane_that_guests_open_until_it_ends() {
    let pool = database().await;
    let (daemon, pane) = add_agent_pane(&pool).await;
    let member = add_device(&pool, "member", &[daemon]).await;
    let stranger = add_device(&pool, "stranger", &[]).await;
    let root = TempDir::new();
    std::fs::write(
        root.path().join("index.html"),
        "<title>Shared conversation</title>",
    )
    .unwrap();
    let mut configuration = config();
    configuration.web_root = root.path().to_owned();
    let app = crate::tests::harness::router(AppState::new(pool.clone(), configuration));

    let created = make_share(&app, ORIGIN, &member, pane, PaneShareMode::Read).await;
    let token = link_token(&created);
    assert!(created.url.starts_with(&format!("{ORIGIN}/s/")));
    assert_eq!(created.share.hint, token[token.len() - 4..]);
    assert_eq!(created.share.pane_id, pane);
    for (origin, cookie, expected) in [
        (
            "https://elsewhere.example",
            member.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (ORIGIN, stranger.as_str(), StatusCode::NOT_FOUND),
    ] {
        let response = send(
            &app,
            post_json(
                &format!("/api/panes/{pane}/shares"),
                &PaneShareCreateRequest {
                    intent_id: Uuid::now_v7(),
                    issue_proof: crate::crypto::random_token(32),
                    mode: PaneShareMode::Write,
                    lifetime: PaneShareLifetime::Hour,
                },
                Some(origin),
                Some(cookie),
            ),
        )
        .await;
        assert_eq!(response.status(), expected);
    }
    // A temporary device makes no links.
    sqlx::query("UPDATE access_devices SET kind = 'temporary' WHERE token_hash = ?")
        .bind(crate::crypto::token_hash("member"))
        .execute(&pool)
        .await
        .unwrap();
    let response = send(
        &app,
        post_json(
            &format!("/api/panes/{pane}/shares"),
            &PaneShareCreateRequest {
                intent_id: Uuid::now_v7(),
                issue_proof: crate::crypto::random_token(32),
                mode: PaneShareMode::Read,
                lifetime: PaneShareLifetime::Hour,
            },
            Some(ORIGIN),
            Some(&member),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    sqlx::query("UPDATE access_devices SET kind = 'device' WHERE token_hash = ?")
        .bind(crate::crypto::token_hash("member"))
        .execute(&pool)
        .await
        .unwrap();

    // Opening: wrong links and foreign origins learn nothing.
    for (origin, token, expected) in [
        (
            "https://elsewhere.example",
            token.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (ORIGIN, "not-a-link", StatusCode::NOT_FOUND),
    ] {
        let response = send(
            &app,
            post_json(
                "/api/shares/open",
                &ShareOpenRequest {
                    token: token.into(),
                    guest_name: None,
                },
                Some(origin),
                None,
            ),
        )
        .await;
        assert_eq!(response.status(), expected);
    }
    let guest = open_as_guest(&app, ORIGIN, &token, None).await;
    let opaque_page = format!("/shares/{}/open/abcdefghijklmnopqrstuv", created.share.id);
    for cookie in [None, Some(member.as_str())] {
        assert_eq!(
            send(&app, get(&opaque_page, cookie)).await.status(),
            StatusCode::NOT_FOUND
        );
    }
    let response = send(&app, get(&opaque_page, Some(&guest))).await;
    assert_eq!(response.status(), StatusCode::OK);
    let old_page = format!(
        "/shares/{}/files?cwd=/private&path=/private/file",
        created.share.id
    );
    let response = send(&app, get(&old_page, Some(&guest))).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap(),
        "<title>Shared conversation</title>"
    );
    assert_eq!(
        crate::request_log_uri(&old_page.parse().unwrap()),
        format!("/shares/{}/…", created.share.id)
    );
    let view: ShareView = response_json(
        send(
            &app,
            get(&format!("/api/shares/{}", created.share.id), Some(&guest)),
        )
        .await,
    )
    .await;
    assert_eq!(
        (view.pane_id, view.mode, view.key_share_id, view.host_online),
        (pane, PaneShareMode::Read, created.share.id, false)
    );
    for cookie in [None, Some(member.as_str())] {
        let response = send(
            &app,
            get(&format!("/api/shares/{}", created.share.id), cookie),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    // A write link asks its guest's name first, and the member sees who opened it.
    let write = make_share(&app, ORIGIN, &member, pane, PaneShareMode::Write).await;
    let response = send(
        &app,
        post_json(
            "/api/shares/open",
            &ShareOpenRequest {
                token: link_token(&write),
                guest_name: Some("   ".into()),
            },
            Some(ORIGIN),
            None,
        ),
    )
    .await;
    assert_eq!(
        response_json::<ShareOpenResult>(response).await,
        ShareOpenResult::NameRequired
    );
    open_as_guest(&app, ORIGIN, &link_token(&write), Some(" 김팀원 ")).await;
    let list: PaneShareList = response_json(
        send(
            &app,
            get(&format!("/api/panes/{pane}/shares"), Some(&member)),
        )
        .await,
    )
    .await;
    assert_eq!(list.shares.len(), 2);
    assert_eq!(list.shares[0].id, write.share.id);
    assert_eq!(list.shares[0].guests[0].name.as_deref(), Some("김팀원"));
    assert_eq!(list.shares[1].guests[0].name, None);
    let by_host: PaneShareList = response_json(
        send(
            &app,
            get(&format!("/api/daemons/{daemon}/shares"), Some(&member)),
        )
        .await,
    )
    .await;
    assert_eq!(by_host.shares.len(), 2);
    for path in [
        format!("/api/panes/{pane}/shares"),
        format!("/api/daemons/{daemon}/shares"),
    ] {
        let response = send(&app, get(&path, Some(&stranger))).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    // Revoking ends the link for its guests; strangers may not revoke.
    let revoke = format!("/api/shares/{}/revoke", created.share.id);
    let response = send(
        &app,
        post_json(&revoke, &json!({}), Some(ORIGIN), Some(&stranger)),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = send(
        &app,
        post_json(&revoke, &json!({}), Some(ORIGIN), Some(&member)),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let response = send(
        &app,
        get(&format!("/api/shares/{}", created.share.id), Some(&guest)),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // An expired link neither opens nor lists, and the sweep removes it.
    sqlx::query("UPDATE pane_shares SET expires_at = '2000-01-01T00:00:00.000Z'")
        .execute(&pool)
        .await
        .unwrap();
    let response = send(
        &app,
        post_json(
            "/api/shares/open",
            &ShareOpenRequest {
                token: link_token(&write),
                guest_name: Some("김팀원".into()),
            },
            Some(ORIGIN),
            None,
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let list: PaneShareList = response_json(
        send(
            &app,
            get(&format!("/api/panes/{pane}/shares"), Some(&member)),
        )
        .await,
    )
    .await;
    assert!(list.shares.is_empty());
    crate::access_api::sweep(&pool).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pane_shares")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn links_end_with_their_pane_and_only_root_agents_are_shared() {
    let pool = database().await;
    let (daemon, pane) = add_agent_pane(&pool).await;
    let member = add_device(&pool, "member", &[daemon]).await;
    let app = crate::tests::harness::router(AppState::new(pool.clone(), config()));
    let created = make_share(&app, ORIGIN, &member, pane, PaneShareMode::Read).await;
    let guest = open_as_guest(&app, ORIGIN, &link_token(&created), None).await;

    // A Pane that is no longer a conversation is not shared.
    super::harness::replace_fixture_pane(&pool, pane, stoa_domain::PaneContent::Terminal).await;
    let response = send(
        &app,
        get(&format!("/api/shares/{}", created.share.id), Some(&guest)),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = send(
        &app,
        post_json(
            &format!("/api/panes/{pane}/shares"),
            &PaneShareCreateRequest {
                intent_id: Uuid::now_v7(),
                issue_proof: crate::crypto::random_token(32),
                mode: PaneShareMode::Read,
                lifetime: PaneShareLifetime::Day,
            },
            Some(ORIGIN),
            Some(&member),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    sqlx::query("DELETE FROM panes WHERE id = ?")
        .bind(pane.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pane_share_guests")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn wrong_links_are_throttled_per_client() {
    let pool = database().await;
    let app = crate::tests::harness::router(AppState::new(pool, config()));
    let mut statuses = Vec::new();
    for _ in 0..7 {
        let response = send(
            &app,
            post_json(
                "/api/shares/open",
                &ShareOpenRequest {
                    token: "guess".into(),
                    guest_name: None,
                },
                Some(ORIGIN),
                None,
            ),
        )
        .await;
        statuses.push(response.status());
    }
    assert_eq!(statuses[..5], [StatusCode::NOT_FOUND; 5]);
    assert_eq!(statuses[6], StatusCode::TOO_MANY_REQUESTS);
}

async fn guest_socket(server: &LiveServer, share: Uuid, cookie: &str) -> WebSocket {
    let mut request = format!(
        "ws://{}/ws/shares/{share}/agents?protocol={}",
        server.address,
        super::harness::TEST_PROTOCOL
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert(header::ORIGIN, server.origin.parse().unwrap());
    request
        .headers_mut()
        .insert(header::COOKIE, cookie.parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn send_command(socket: &mut WebSocket, command: &Value) {
    socket
        .send(Message::Text(command.to_string().into()))
        .await
        .unwrap();
}

async fn next_daemon_command(
    receiver: &mut tokio::sync::mpsc::Receiver<crate::key_delivery::Queued<String>>,
) -> Value {
    let text = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&text.frame).unwrap()
}

fn opaque_command(pane: PaneId, attachment: Uuid) -> Value {
    json!({
        "type": "command", "paneId": pane, "attachmentId": attachment,
        "operationId": Uuid::now_v7(), "sequence": "1",
        "sealed": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    })
}

async fn attach(
    socket: &mut WebSocket,
    receiver: &mut tokio::sync::mpsc::Receiver<crate::key_delivery::Queued<String>>,
    pane: PaneId,
) -> Uuid {
    let attachment = Uuid::now_v7();
    send_command(
        socket,
        &json!({"type": "attach", "paneId": pane, "attachmentId": attachment, "clientSalt": "AAAAAAAAAAAAAAAAAAAAAA"}),
    )
    .await;
    assert_eq!(next_daemon_command(receiver).await["type"], "attach");
    attachment
}

#[tokio::test]
async fn the_guest_relay_admits_only_its_pane_and_keeps_commands_opaque() {
    let pool = database().await;
    let (daemon, pane) = add_agent_pane(&pool).await;
    let (_, other_pane) = add_agent_pane(&pool).await;
    let member = add_device(&pool, "member", &[daemon]).await;
    let server = LiveServer::start(pool.clone()).await;
    let app = server.app();
    let (_, mut host, _) = server
        .state
        .hub
        .register_daemon_agent(daemon, Uuid::now_v7())
        .await;
    let created = make_share(&app, &server.origin, &member, pane, PaneShareMode::Read).await;
    let guest = open_as_guest(&app, &server.origin, &link_token(&created), None).await;
    let mut socket = guest_socket(&server, created.share.id, &guest).await;

    let elsewhere = Uuid::now_v7();
    send_command(
        &mut socket,
        &json!({"type": "attach", "paneId": other_pane, "attachmentId": elsewhere, "clientSalt": "AAAAAAAAAAAAAAAAAAAAAA"}),
    )
    .await;
    let AgentRelayMessage::Event { text, .. } = receive_agent_relay(&mut socket).await else {
        panic!("expected an admission rejection");
    };
    let error: stoa_protocol::AgentAdmission = serde_json::from_str(&text).unwrap();
    assert_eq!(
        error,
        stoa_protocol::AgentAdmission::Error {
            pane_id: other_pane,
            attachment_id: elsewhere,
            code: stoa_protocol::RelayAdmissionError::AttachmentUnavailable,
        }
    );
    let attachment = attach(&mut socket, &mut host, pane).await;
    let encrypted = opaque_command(pane, attachment);
    send_command(&mut socket, &encrypted).await;
    assert_eq!(next_daemon_command(&mut host).await, encrypted);
    assert_eq!(requester(&pool, pane).await, None);

    let session = Uuid::now_v7();
    server
        .state
        .hub
        .route_agent_from_daemon(
            serde_json::to_string(&stoa_protocol::AgentShareNotice::ShareDownloadAllowed {
                pane_id: pane,
                attachment_id: attachment,
                session_id: session,
            })
            .unwrap(),
        )
        .await;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while !server
            .state
            .shares
            .download_allowed(created.share.id, session)
        {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        !server
            .state
            .shares
            .download_allowed(created.share.id, Uuid::now_v7())
    );

    // Revoking closes the guest's socket at once.
    let response = send(
        &app,
        post_json(
            &format!("/api/shares/{}/revoke", created.share.id),
            &json!({}),
            Some(&server.origin),
            Some(&member),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let closed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            match socket.next().await {
                None | Some(Err(_) | Ok(Message::Close(_))) => return,
                Some(Ok(_)) => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "the guest socket stayed open");
}

#[tokio::test]
async fn write_guests_work_in_the_pane_and_fork_beside_it() {
    let pool = database().await;
    let (daemon, pane) = add_agent_pane(&pool).await;
    let member = add_device(&pool, "member", &[daemon]).await;
    let server = LiveServer::start(pool.clone()).await;
    let app = server.app();
    let (_, mut host, _) = server
        .state
        .hub
        .register_daemon_agent(daemon, Uuid::now_v7())
        .await;
    let created = make_share(&app, &server.origin, &member, pane, PaneShareMode::Write).await;
    let guest = open_as_guest(&app, &server.origin, &link_token(&created), Some("김팀원")).await;
    let mut socket = guest_socket(&server, created.share.id, &guest).await;
    let attachment = attach(&mut socket, &mut host, pane).await;

    let encrypted = opaque_command(pane, attachment);
    send_command(&mut socket, &encrypted).await;
    assert_eq!(next_daemon_command(&mut host).await, encrypted);
    let (_, fork_pane) = add_agent_pane(&pool).await;
    // In this harness a new Pane starts on another Host. Move the fixture to the
    // source's Host just as a real Daemon's fork does.
    sqlx::query(
        "UPDATE workspaces SET daemon_id = ?
         WHERE id = (SELECT t.workspace_id FROM tabs t JOIN panes p ON p.tab_id = t.id WHERE p.id = ?)",
    )
    .bind(daemon.to_string()).bind(fork_pane.to_string()).execute(&pool).await.unwrap();
    for notice in [
        stoa_protocol::AgentShareNotice::ShareRequestAdmitted {
            pane_id: pane,
            attachment_id: attachment,
        },
        stoa_protocol::AgentShareNotice::ShareForkCreated {
            pane_id: pane,
            attachment_id: attachment,
            fork_pane_id: fork_pane,
        },
    ] {
        server
            .state
            .hub
            .route_agent_from_daemon(serde_json::to_string(&notice).unwrap())
            .await;
    }
    let open_fork = format!("/api/shares/{}/forks/{fork_pane}/open", created.share.id);
    let mut opened = None;
    for _ in 0..20 {
        let response = send(
            &app,
            post_json(&open_fork, &json!({}), Some(&server.origin), Some(&guest)),
        )
        .await;
        if response.status() == StatusCode::OK {
            opened = Some(response);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let opened = opened.expect("the fork was not shared");
    assert_eq!(
        requester(&pool, pane).await,
        Some(bundle_of(&pool, "member").await)
    );

    let fork_cookie = opened
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let ShareForkOpened { share_id, .. } = response_json(opened).await;
    let view: ShareView = response_json(
        send(
            &app,
            get(&format!("/api/shares/{share_id}"), Some(&fork_cookie)),
        )
        .await,
    )
    .await;
    assert_eq!(view.key_share_id, created.share.id);
    assert_eq!(
        (view.pane_id, view.mode, view.guest_name.as_deref()),
        (fork_pane, PaneShareMode::Write, Some("김팀원"))
    );
    let (_, nested_pane) = add_agent_pane(&pool).await;
    sqlx::query(
        "UPDATE workspaces SET daemon_id = ?
         WHERE id = (SELECT t.workspace_id FROM tabs t JOIN panes p ON p.tab_id = t.id WHERE p.id = ?)",
    ).bind(daemon.to_string()).bind(nested_pane.to_string()).execute(&pool).await.unwrap();
    let mut nested_parent = guest_socket(&server, share_id, &fork_cookie).await;
    let fork_attachment = attach(&mut nested_parent, &mut host, fork_pane).await;
    let notice = stoa_protocol::AgentShareNotice::ShareForkCreated {
        pane_id: fork_pane,
        attachment_id: fork_attachment,
        fork_pane_id: nested_pane,
    };
    server
        .state
        .hub
        .route_agent_from_daemon(serde_json::to_string(&notice).unwrap())
        .await;
    let path = format!("/api/shares/{share_id}/forks/{nested_pane}/open");
    let nested = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let response = send(
                &app,
                post_json(&path, &json!({}), Some(&server.origin), Some(&fork_cookie)),
            )
            .await;
            if response.status() == StatusCode::OK {
                return response;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the fork of a fork was shared");
    let nested_cookie = nested
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let nested: ShareForkOpened = response_json(nested).await;
    let nested: ShareView = response_json(
        send(
            &app,
            get(
                &format!("/api/shares/{}", nested.share_id),
                Some(&nested_cookie),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(nested.pane_id, nested_pane);
    assert_eq!(nested.key_share_id, created.share.id);
    // Someone else's fork of the Pane is not the guest's.
    let response = send(
        &app,
        post_json(
            &format!("/api/shares/{}/forks/{pane}/open", created.share.id),
            &json!({}),
            Some(&server.origin),
            Some(&guest),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}
