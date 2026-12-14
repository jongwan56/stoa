use crate::tests::harness::router;
use axum::{
    body::{Body, Bytes},
    http::{Method, Request, StatusCode},
};
use stoa_protocol::ErrorResponse;
use tokio_tungstenite::{connect_async, tungstenite::Error};
use tower::ServiceExt;

use super::harness::{LiveServer, TEST_PROTOCOL, config, database, response_json};
use crate::{AppState, api_routes, control_routes, protocol_guard::HEADER};

// The protocol check applies to browser fetches and the three browser data sockets.
const WRITES: &[(&str, &str, bool)] = &[
    ("/agent-routes/{daemon_id}", "POST", true),
    ("/daemons/{daemon_id}/git-panes", "POST", false),
    ("/daemons/{daemon_id}/session-picker-panes", "POST", false),
    ("/daemons/{daemon_id}/key-resets", "POST", false),
    ("/daemons/{daemon_id}/request-key-reset", "POST", true),
    ("/key-resets/{reset_id}/approve", "POST", true),
    ("/key-resets/{reset_id}/deny", "POST", true),
    ("/daemons/{daemon_id}/removals/ack", "POST", false),
    (
        "/daemons/{daemon_id}/key-generations/{generation}/activate",
        "POST",
        false,
    ),
    (
        "/daemons/{daemon_id}/key-generations/{generation}/retire",
        "POST",
        false,
    ),
    ("/daemons/{daemon_id}/sealed", "POST", false),
    ("/daemons/{daemon_id}/sealed/discard", "POST", false),
    (
        "/daemons/{daemon_id}/key-generations/abandon",
        "POST",
        false,
    ),
    ("/daemons/{daemon_id}/rpc", "POST", true),
    ("/daemons/{daemon_id}/preview", "POST", true),
    ("/daemons/{daemon_id}/preview/{id}", "DELETE", true),
    ("/daemons/{daemon_id}/maintenance", "POST", true),
    (
        "/daemons/{daemon_id}/agent-panes/{pane_id}/move-host",
        "POST",
        true,
    ),
    ("/auth/logout", "POST", true),
    ("/auth/forget-session", "POST", true),
    ("/client-installations", "POST", true),
    (
        "/client-installations/{installation_id}/revoke",
        "POST",
        true,
    ),
    ("/panes/{pane_id}/agent-outcome", "POST", true),
    ("/panes/{pane_id}/agent-outcome/read", "POST", true),
    ("/panes/{pane_id}/notifications", "POST", true),
    ("/panes/{pane_id}/personal-draft", "POST", true),
    ("/identities", "POST", true),
    ("/daemons/{daemon_id}/identities", "POST", false),
    ("/mutations", "POST", true),
    ("/otlp/v1/{signal}", "POST", false),
    ("/daemons/{daemon_id}/otlp/v1/{signal}", "POST", false),
    ("/terminal-routes/{pane_id}", "POST", true),
    ("/push-relay/messages", "POST", false),
    ("/push-relay/clients", "POST", false),
    ("/panes/{pane_id}/shares", "POST", true),
    ("/shares/open", "POST", true),
    ("/shares/{share_id}/revoke", "POST", true),
    ("/shares/{share_id}/forks/{pane_id}/open", "POST", true),
    ("/notifications/presence", "POST", true),
    ("/panes/{id}/notifications/read", "POST", true),
    ("/access/draft-keys", "POST", true),
    ("/access/activity", "POST", true),
    ("/access/invites", "POST", true),
    ("/access/redeem", "POST", true),
    ("/access/invites/preview", "POST", false),
    ("/access/devices/self", "POST", true),
    ("/access/device-messages", "POST", true),
    ("/access/device-messages/{id}/ack", "POST", true),
    ("/daemons/{daemon_id}/identity", "POST", false),
    ("/daemons/{daemon_id}/profile", "POST", true),
    ("/daemons/{daemon_id}/profile/initialize", "POST", false),
    (
        "/daemons/{daemon_id}/identities/{pane_id}/native",
        "POST",
        false,
    ),
    ("/daemons/{daemon_id}/key-generations", "POST", false),
    (
        "/daemons/{daemon_id}/key-generations/{generation}/envelopes",
        "POST",
        false,
    ),
    ("/daemons/{daemon_id}/envelopes/self", "POST", true),
    ("/daemons/{daemon_id}/pairings/{invite_id}", "POST", true),
    ("/daemons/{daemon_id}/deliveries", "POST", true),
    ("/access/devices/{device_id}/revoke", "POST", true),
    ("/daemons/{daemon_id}/invites", "POST", false),
    ("/install-sessions", "POST", false),
    ("/install-sessions/{session_id}/poll", "POST", false),
    ("/install-sessions/{user_code}/approve", "POST", true),
    ("/install-sessions/{user_code}/deny", "POST", true),
    ("/daemons/{daemon_id}/credential/revoke", "POST", false),
    ("/daemons/{daemon_id}/leave", "POST", true),
    (
        "/daemons/{daemon_id}/closed-items/{id}/restore",
        "POST",
        false,
    ),
    ("/daemons/{daemon_id}/panes/{pane_id}/read", "POST", false),
    ("/daemons/{daemon_id}/panes/{pane_id}/close", "POST", false),
    ("/daemons/{daemon_id}/agent-panes", "POST", false),
    ("/daemons/{daemon_id}/agent-panes/open", "POST", false),
    (
        "/daemons/{daemon_id}/agent-panes/{pane_id}/session",
        "POST",
        false,
    ),
    (
        "/daemons/{daemon_id}/agent-panes/{pane_id}/notifications",
        "POST",
        false,
    ),
    ("/daemons/{daemon_id}/subagent-projections", "POST", false),
    ("/daemons/{daemon_id}/agent-forks", "POST", false),
    ("/hooks/{daemon_id}/{hook_id}", "POST", false),
];

const SOCKETS: &[(&str, bool)] = &[
    ("/client", false),
    ("/daemon/{daemon_id}", false),
    ("/daemon/{daemon_id}/terminal", false),
    ("/daemon/{daemon_id}/agent", false),
    ("/terminals", true),
    ("/agents", true),
    ("/shares/{share_id}/agents", true),
    ("/daemon/{daemon_id}/browser", false),
    ("/daemon/{daemon_id}/downloads/{request_id}", false),
];

fn example_path(template: &str) -> String {
    let mut path = String::new();
    for segment in template.split('/').skip(1) {
        path.push('/');
        path.push_str(match segment {
            "{generation}" => "1",
            "{user_code}" => "ABCD-EFGH",
            "{signal}" => "logs",
            "{hook_id}" => "hook-test",
            field if field.starts_with('{') => "019a1234-5678-7123-8123-123456789abc",
            literal => literal,
        });
    }
    path
}

#[tokio::test]
async fn router_protocol_policy_covers_every_http_write_and_websocket() {
    let app = router(AppState::new(database().await, config()));
    let mut detected_writes = 0;
    for (template, _, _) in api_routes() {
        let path = format!("/api{}", example_path(template));
        for method in [Method::POST, Method::PUT, Method::DELETE, Method::PATCH] {
            let expected = WRITES
                .iter()
                .find(|(route, verb, _)| *route == template && *verb == method.as_str());
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri(&path)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.headers()[HEADER], TEST_PROTOCOL);
            if let Some((_, _, guarded)) = expected {
                detected_writes += 1;
                assert_ne!(
                    response.status(),
                    StatusCode::METHOD_NOT_ALLOWED,
                    "{method} {path}"
                );
                assert_eq!(
                    response.status() == StatusCode::CONFLICT,
                    *guarded,
                    "{method} {path}"
                );
                if *guarded {
                    assert_eq!(
                        response_json::<ErrorResponse>(response).await.code,
                        "reload_required"
                    );
                }
            } else {
                assert_eq!(
                    response.status(),
                    StatusCode::METHOD_NOT_ALLOWED,
                    "classify {method} {path}"
                );
            }
        }
    }
    assert_eq!(detected_writes, WRITES.len());

    let mut detected_sockets = 0;
    for (template, _, _) in control_routes() {
        let (_, guarded) = SOCKETS
            .iter()
            .find(|(route, _)| *route == template)
            .unwrap_or_else(|| panic!("classify the socket {template}"));
        detected_sockets += 1;
        let path = format!("/ws{}", example_path(template));
        let response = app
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.headers()[HEADER], TEST_PROTOCOL);
        assert_eq!(
            response.status() == StatusCode::CONFLICT,
            *guarded,
            "GET {path}"
        );
    }
    assert_eq!(detected_sockets, SOCKETS.len());
}

#[tokio::test]
async fn another_and_missing_protocol_stop_a_mutation_before_its_body_is_polled() {
    let app = router(AppState::new(database().await, config()));
    for marker in [None, Some("3"), Some("development")] {
        let mut request =
            Request::post("/api/mutations").header("content-type", "application/json");
        if let Some(marker) = marker {
            request = request.header(HEADER, marker);
        }
        let body = Body::from_stream(futures_util::stream::poll_fn(
            |_| -> std::task::Poll<Option<Result<Bytes, std::io::Error>>> {
                panic!("a stale request body was read")
            },
        ));
        let response = app
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            response_json::<ErrorResponse>(response).await.code,
            "reload_required"
        );
    }
}

#[tokio::test]
async fn another_and_missing_protocol_reject_browser_sockets_before_upgrade() {
    let server = LiveServer::start(database().await).await;
    for (template, _) in SOCKETS.iter().filter(|(_, guarded)| *guarded) {
        let path = example_path(template);
        for query in [
            "",
            "?protocol=a-previous-build",
            "?protocol=development&build=a-previous-build",
        ] {
            let url = format!("ws://{}/ws{path}{query}", server.address);
            let Error::Http(response) = connect_async(&url).await.unwrap_err() else {
                panic!("expected an HTTP reply for {url}");
            };
            assert_eq!(response.status(), StatusCode::CONFLICT);
            assert_eq!(response.headers()[HEADER], TEST_PROTOCOL);
        }
    }
}

#[test]
fn the_test_marker_is_the_protocol_major() {
    assert_eq!(TEST_PROTOCOL, stoa_protocol::PROTOCOL_MAJOR.to_string());
}
