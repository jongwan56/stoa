//! The OTLP relay from the Web and Daemons to the collector.
use std::net::SocketAddr;

use axum::{
    Router,
    body::{Body, Bytes},
    http::{HeaderMap, Request, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use stoa_domain::DaemonId;
use tokio::sync::mpsc;
use tower::ServiceExt;

use super::harness::{ORIGIN, add_host_with_credential, add_session, config, database};
use crate::{
    AppState,
    config::{OtlpCollector, ValidatedConfig},
    otlp_relay::MAX_BODY_BYTES,
    router,
};

const COLLECTOR_AUTHORIZATION: &str = "Bearer collector-secret";
const DAEMON_CREDENTIAL: &str = "daemon-credential";

/// What the mock collector received.
struct Received {
    path: String,
    headers: HeaderMap,
    body: Bytes,
}

/// A collector on a loopback port that answers every export with `status` and reports what it
/// received.
async fn collector(status: StatusCode) -> (SocketAddr, mpsc::UnboundedReceiver<Received>) {
    let (sender, receiver) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/{signal}",
        post(move |request: Request<Body>| {
            let sender = sender.clone();
            async move {
                let (parts, body) = request.into_parts();
                let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
                let _ = sender.send(Received {
                    path: parts.uri.path().to_owned(),
                    headers: parts.headers,
                    body,
                });
                (
                    status,
                    [(header::CONTENT_TYPE, "application/x-protobuf")],
                    "collector-answer",
                )
                    .into_response()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (address, receiver)
}

struct Fixture {
    app: Router,
    cookie: String,
    daemon: DaemonId,
}

async fn fixture(endpoint: Option<String>) -> Fixture {
    let pool = database().await;
    let daemon = add_host_with_credential(&pool, DAEMON_CREDENTIAL).await;
    let cookie = add_session(&pool, "device").await;
    let state = AppState::new(
        pool,
        ValidatedConfig {
            otlp: endpoint.map(|endpoint| OtlpCollector {
                endpoint,
                authorization: Some(COLLECTOR_AUTHORIZATION.into()),
            }),
            ..config()
        },
    );
    Fixture {
        app: router(state),
        cookie,
        daemon,
    }
}

fn export(uri: &str, headers: &[(&str, &str)], body: impl Into<Body>) -> Request<Body> {
    let mut request = Request::post(uri)
        .header(header::CONTENT_TYPE, "application/x-protobuf")
        .header(header::CONTENT_ENCODING, "gzip")
        .header(crate::otlp_relay::TELEMETRY_HEADER, "1");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request.body(body.into()).unwrap()
}

async fn status(app: &Router, request: Request<Body>) -> StatusCode {
    app.clone().oneshot(request).await.unwrap().status()
}

#[tokio::test]
async fn unmarked_exports_are_rejected_before_polling_either_body() {
    let (address, mut received) = collector(StatusCode::OK).await;
    let fixture = fixture(Some(format!("http://{address}"))).await;
    let body = || {
        Body::from_stream(futures_util::stream::poll_fn(
            |_| -> std::task::Poll<Option<Result<axum::body::Bytes, std::io::Error>>> {
                panic!("unmarked OTLP body was polled")
            },
        ))
    };
    let web = Request::post("/api/otlp/v1/logs")
        .header(header::ORIGIN, ORIGIN)
        .header(header::COOKIE, &fixture.cookie);
    let daemon = Request::post(format!("/api/daemons/{}/otlp/v1/logs", fixture.daemon))
        .header(header::AUTHORIZATION, format!("Bearer {DAEMON_CREDENTIAL}"))
        .header(crate::otlp_relay::TELEMETRY_HEADER, "0");
    for request in [web, daemon] {
        let request = request
            .header(header::CONTENT_TYPE, "application/x-protobuf")
            .body(body())
            .unwrap();
        assert_eq!(status(&fixture.app, request).await, StatusCode::BAD_REQUEST);
    }
    assert!(received.try_recv().is_err());
}

#[tokio::test]
async fn only_a_registered_same_origin_page_or_the_daemon_may_export() {
    let (address, mut received) = collector(StatusCode::OK).await;
    let fixture = fixture(Some(format!("http://{address}"))).await;
    let web = "/api/otlp/v1/logs";
    let cookie = fixture.cookie.as_str();
    for (headers, expected) in [
        (vec![("origin", ORIGIN)], StatusCode::UNAUTHORIZED),
        (
            vec![("origin", "https://evil.example"), ("cookie", cookie)],
            StatusCode::FORBIDDEN,
        ),
        // A cross-site form or beacon is refused whatever Sec-Fetch-Site claims.
        (
            vec![
                ("origin", "https://evil.example"),
                ("sec-fetch-site", "same-origin"),
                ("cookie", cookie),
            ],
            StatusCode::FORBIDDEN,
        ),
        (vec![("cookie", cookie)], StatusCode::FORBIDDEN),
        (
            vec![
                ("origin", "null"),
                ("sec-fetch-site", "cross-site"),
                ("cookie", cookie),
            ],
            StatusCode::FORBIDDEN,
        ),
        (
            vec![("sec-fetch-site", "same-site"), ("cookie", cookie)],
            StatusCode::FORBIDDEN,
        ),
    ] {
        assert_eq!(
            status(&fixture.app, export(web, &headers, "x")).await,
            expected,
            "{headers:?}"
        );
    }
    let daemon = format!("/api/daemons/{}/otlp/v1/logs", fixture.daemon);
    assert_eq!(
        status(&fixture.app, export(&daemon, &[], "x")).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        status(
            &fixture.app,
            export(&daemon, &[("authorization", "Bearer wrong")], "x")
        )
        .await,
        StatusCode::UNAUTHORIZED
    );
    // A device cookie is no Daemon credential.
    assert_eq!(
        status(
            &fixture.app,
            export(&daemon, &[("origin", ORIGIN), ("cookie", cookie)], "x")
        )
        .await,
        StatusCode::UNAUTHORIZED
    );
    assert!(
        received.try_recv().is_err(),
        "nothing reached the collector"
    );

    // A beacon in no-cors mode carries `Origin: null` under no-referrer, or no Origin at all.
    for headers in [
        vec![
            ("origin", "null"),
            ("sec-fetch-site", "same-origin"),
            ("cookie", cookie),
        ],
        vec![("sec-fetch-site", "same-origin"), ("cookie", cookie)],
    ] {
        assert_eq!(
            status(&fixture.app, export(web, &headers, "beacon")).await,
            StatusCode::OK,
            "{headers:?}"
        );
        assert_eq!(received.recv().await.unwrap().body, "beacon");
    }
}

#[tokio::test]
async fn exports_reach_the_collector_unchanged_with_the_servers_authorization() {
    let (address, mut received) = collector(StatusCode::OK).await;
    let fixture = fixture(Some(format!("http://{address}/"))).await;
    let body = vec![0x1f, 0x8b, 0, 1, 2, 3];

    let response = fixture
        .app
        .clone()
        .oneshot(export(
            "/api/otlp/v1/traces",
            &[("origin", ORIGIN), ("cookie", &fixture.cookie)],
            body.clone(),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/x-protobuf"
    );
    assert_eq!(
        axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap(),
        "collector-answer"
    );
    let web = received.recv().await.unwrap();
    assert_eq!(web.path, "/v1/traces");
    assert_eq!(web.headers[header::CONTENT_TYPE], "application/x-protobuf");
    assert_eq!(web.headers[header::CONTENT_ENCODING], "gzip");
    assert_eq!(web.headers[header::AUTHORIZATION], COLLECTOR_AUTHORIZATION);
    assert!(!web.headers.contains_key(header::COOKIE));
    assert_eq!(web.body, body);

    let response = fixture
        .app
        .clone()
        .oneshot(
            Request::post(format!("/api/daemons/{}/otlp/v1/metrics", fixture.daemon))
                .header(crate::otlp_relay::TELEMETRY_HEADER, "1")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {DAEMON_CREDENTIAL}"))
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let daemon = received.recv().await.unwrap();
    assert_eq!(daemon.path, "/v1/metrics");
    assert_eq!(daemon.headers[header::CONTENT_TYPE], "application/json");
    assert!(!daemon.headers.contains_key(header::CONTENT_ENCODING));
    // The Daemon's credential stays with the Server.
    assert_eq!(
        daemon.headers[header::AUTHORIZATION],
        COLLECTOR_AUTHORIZATION
    );
    assert_eq!(daemon.body, "{}");

    assert_eq!(
        status(
            &fixture.app,
            export(
                "/api/otlp/v1/profiles",
                &[("origin", ORIGIN), ("cookie", &fixture.cookie)],
                "x"
            )
        )
        .await,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn collector_failures_are_retryable_and_rejections_are_not() {
    let daemon_export = |daemon: DaemonId| {
        export(
            &format!("/api/daemons/{daemon}/otlp/v1/logs"),
            &[("authorization", &format!("Bearer {DAEMON_CREDENTIAL}"))],
            "x",
        )
    };
    for (answer, expected) in [
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (StatusCode::BAD_REQUEST, StatusCode::BAD_REQUEST),
        (StatusCode::UNAUTHORIZED, StatusCode::BAD_REQUEST),
    ] {
        let (address, _received) = collector(answer).await;
        let fixture = fixture(Some(format!("http://{address}"))).await;
        assert_eq!(
            status(&fixture.app, daemon_export(fixture.daemon)).await,
            expected,
            "{answer}"
        );
    }
    // Nothing listens on a port just released.
    let unreachable = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let fixture = fixture(Some(format!("http://{unreachable}"))).await;
    assert_eq!(
        status(&fixture.app, daemon_export(fixture.daemon)).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[tokio::test]
async fn without_a_collector_exports_are_accepted_and_discarded() {
    let fixture = fixture(None).await;
    assert_eq!(
        status(
            &fixture.app,
            export(
                "/api/otlp/v1/logs",
                &[("origin", ORIGIN), ("cookie", &fixture.cookie)],
                "x"
            )
        )
        .await,
        StatusCode::NO_CONTENT
    );
    // Still only for those allowed to export.
    assert_eq!(
        status(
            &fixture.app,
            export("/api/otlp/v1/logs", &[("origin", ORIGIN)], "x")
        )
        .await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn exports_up_to_two_mebibytes_pass_and_larger_ones_are_refused() {
    let (address, mut received) = collector(StatusCode::OK).await;
    let fixture = fixture(Some(format!("http://{address}"))).await;
    let web = "/api/otlp/v1/logs";
    let headers = [("origin", ORIGIN), ("cookie", fixture.cookie.as_str())];
    // Far above the 256 KiB other routes accept.
    assert_eq!(
        status(
            &fixture.app,
            export(web, &headers, vec![7u8; MAX_BODY_BYTES])
        )
        .await,
        StatusCode::OK
    );
    assert_eq!(received.recv().await.unwrap().body.len(), MAX_BODY_BYTES);
    // Refused by its declared length and, without one, while reading.
    let length = (MAX_BODY_BYTES + 1).to_string();
    let declared = [
        ("origin", ORIGIN),
        ("cookie", fixture.cookie.as_str()),
        ("content-length", length.as_str()),
    ];
    assert_eq!(
        status(
            &fixture.app,
            export(web, &declared, vec![7u8; MAX_BODY_BYTES + 1])
        )
        .await,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        status(
            &fixture.app,
            export(web, &headers, vec![7u8; MAX_BODY_BYTES + 1])
        )
        .await,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert!(received.try_recv().is_err());
}

#[tokio::test]
async fn a_busy_relay_asks_exporters_to_retry() {
    // A collector that holds every export until released.
    let release = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    let (arrived, mut arrivals) = mpsc::unbounded_channel();
    let held = release.clone();
    let app = Router::new().route(
        "/v1/{signal}",
        post(move || {
            let held = held.clone();
            let arrived = arrived.clone();
            async move {
                let _ = arrived.send(());
                let _ = held.acquire().await.unwrap();
                StatusCode::OK
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let fixture = fixture(Some(format!("http://{address}"))).await;
    let authorization = format!("Bearer {DAEMON_CREDENTIAL}");
    let request = || {
        export(
            &format!("/api/daemons/{}/otlp/v1/logs", fixture.daemon),
            &[("authorization", &authorization)],
            "x",
        )
    };
    let mut pending = Vec::new();
    for _ in 0..8 {
        pending.push(tokio::spawn(fixture.app.clone().oneshot(request())));
        arrivals.recv().await.unwrap();
    }
    assert_eq!(
        status(&fixture.app, request()).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    release.add_permits(8);
    for response in pending {
        assert_eq!(response.await.unwrap().unwrap().status(), StatusCode::OK);
    }
    assert_eq!(status(&fixture.app, request()).await, StatusCode::OK);
}

#[tokio::test]
async fn only_otlp_media_types_and_encodings_are_relayed() {
    let (address, mut received) = collector(StatusCode::OK).await;
    let fixture = fixture(Some(format!("http://{address}"))).await;
    let authorization = format!("Bearer {DAEMON_CREDENTIAL}");
    let uri = format!("/api/daemons/{}/otlp/v1/logs", fixture.daemon);
    let request = |content_type: &str, encoding: Option<&str>| {
        let mut request = Request::post(&uri)
            .header(crate::otlp_relay::TELEMETRY_HEADER, "1")
            .header(header::AUTHORIZATION, &authorization)
            .header(header::CONTENT_TYPE, content_type);
        if let Some(encoding) = encoding {
            request = request.header(header::CONTENT_ENCODING, encoding);
        }
        request.body(Body::from("x")).unwrap()
    };
    for (content_type, encoding, expected) in [
        ("application/json", None, StatusCode::OK),
        (
            "application/json; charset=utf-8",
            Some("gzip"),
            StatusCode::OK,
        ),
        (
            "application/x-protobuf",
            Some("br"),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
        ("text/plain", None, StatusCode::UNSUPPORTED_MEDIA_TYPE),
    ] {
        assert_eq!(
            status(&fixture.app, request(content_type, encoding)).await,
            expected,
            "{content_type} {encoding:?}"
        );
    }
    assert!(received.recv().await.is_some());
    assert!(received.recv().await.is_some());
    assert!(received.try_recv().is_err());
}

#[tokio::test]
async fn a_stalled_upload_is_cut_off_without_holding_the_relay() {
    let (address, _received) = collector(StatusCode::OK).await;
    let fixture = fixture(Some(format!("http://{address}"))).await;
    let authorization = format!("Bearer {DAEMON_CREDENTIAL}");
    let uri = format!("/api/daemons/{}/otlp/v1/logs", fixture.daemon);
    let stalled = Body::from_stream(futures_util::stream::pending::<
        Result<Vec<u8>, std::io::Error>,
    >());
    let response =
        fixture
            .app
            .clone()
            .oneshot(export(&uri, &[("authorization", &authorization)], stalled));
    assert_eq!(
        response.await.unwrap().status(),
        StatusCode::REQUEST_TIMEOUT
    );
    assert_eq!(
        status(
            &fixture.app,
            export(&uri, &[("authorization", &authorization)], "x")
        )
        .await,
        StatusCode::OK
    );
}
