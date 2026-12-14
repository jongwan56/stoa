use super::*;
use crate::tests::harness;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::WebSocketUpgrade,
    http::{Request, StatusCode, header},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use std::net::SocketAddr;
use stoa_protocol::{
    DaemonServerMessage, PreviewCookie, PreviewStateAction, PreviewStateResponse, TunnelFrame,
    TunnelKind,
};
use stoa_transport::{AbortTask, StreamMux};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message as ClientWsMessage, client::IntoClientRequest},
};
use tower::ServiceExt;

const DEVICE: &str = "host-preview-device";
const OTHER_DEVICE: &str = "host-preview-other-device";

struct Fixture {
    address: SocketAddr,
    origin: String,
    state: AppState,
    daemon: DaemonId,
    _serve: AbortTask<()>,
    _tunnel: AbortTask<()>,
    _preview_state: AbortTask<()>,
}

async fn fixture(with_base: bool) -> Fixture {
    let pool = harness::database().await;
    harness::add_session(&pool, DEVICE).await;
    let daemon = harness::add_host_with_credential(&pool, "host-preview-daemon").await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("https://stoa.example.com:{}", address.port());
    let mut config = harness::config_at(&origin);
    if with_base {
        config.browser_base = Some(Url::parse(&origin).unwrap());
    }
    let state = AppState::new(pool, config);
    let (_, control, _) = state
        .hub
        .register_daemon_control(
            daemon,
            Uuid::new_v4(),
            None,
            stoa_protocol::DaemonConnectionStatus::Online,
        )
        .await;
    let preview_state = keep_preview_state(&state, daemon, control);
    let tunnel = connect_test_tunnel(&state, daemon, |port| port).await;
    let app = crate::router(state.clone());
    let serve = AbortTask(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));
    Fixture {
        address,
        origin,
        state,
        daemon,
        _serve: serve,
        _tunnel: tunnel,
        _preview_state: preview_state,
    }
}

/// Answers the preview state requests on a Daemon control connection, keeping each person's
/// cookies the way the Daemon does.
fn keep_preview_state(
    state: &AppState,
    daemon: DaemonId,
    mut requests: mpsc::Receiver<DaemonServerMessage>,
) -> AbortTask<()> {
    let hub = state.hub.clone();
    AbortTask(tokio::spawn(async move {
        let mut vault = HashMap::<Uuid, Vec<PreviewCookie>>::new();
        while let Some(message) = requests.recv().await {
            let DaemonServerMessage::PreviewState {
                request_id,
                bundle_id,
                action,
            } = message
            else {
                continue;
            };
            let cookies = vault.entry(bundle_id).or_default();
            match action {
                PreviewStateAction::UpdateCookies { cookies: changes } => {
                    for change in changes {
                        cookies.retain(|value| {
                            (value.port, &value.name, &value.path)
                                != (change.port, &change.name, &change.path)
                        });
                        if change.expires_at > crate::hub::unix_time() as i64 {
                            cookies.push(change);
                        }
                    }
                }
                PreviewStateAction::GetCookies => {}
                _ => panic!("unexpected preview address request"),
            }
            hub.resolve_preview_state(
                daemon,
                request_id,
                Some(PreviewStateResponse::Cookies {
                    cookies: cookies.clone(),
                }),
            )
            .await;
        }
    }))
}

async fn connect_test_tunnel(
    state: &AppState,
    daemon: DaemonId,
    destination: impl Fn(u16) -> u16 + Send + 'static,
) -> AbortTask<()> {
    let (server_tx, mut server_rx) = mpsc::channel::<TunnelFrame>(32);
    let (daemon_tx, mut daemon_rx) = mpsc::channel(32);
    let server_side = StreamMux::new(server_tx);
    let daemon_side = StreamMux::new(daemon_tx);
    state
        .port_tunnel
        .connections
        .lock()
        .await
        .insert(daemon, (Uuid::now_v7(), server_side.clone()));
    AbortTask(tokio::spawn(async move {
        loop {
            tokio::select! {
                Some(mut frame) = server_rx.recv() => if frame.kind == TunnelKind::Open {
                    frame.port = destination(frame.port);
                    daemon_side.accept_loopback(frame).await;
                } else {
                    daemon_side.receive(frame).await;
                },
                Some(frame) = daemon_rx.recv() => server_side.receive(frame).await,
                else => break,
            }
        }
    }))
}

async fn start_upstream(router: Router) -> (u16, AbortTask<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = AbortTask(tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    }));
    (port, task)
}

async fn open_preview(
    fixture: &Fixture,
    token: &str,
    daemon: DaemonId,
    url: &str,
) -> (StatusCode, serde_json::Value) {
    let request = harness::post_json(
        &format!("/api/daemons/{daemon}/preview"),
        &HostPreviewOpenRequest {
            url: url.to_owned(),
            embedded: false,
            native_pane: false,
        },
        Some(&fixture.origin),
        Some(&harness::session_cookie(token)),
    );
    let response = crate::router(fixture.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn exchange_grant(fixture: &Fixture, session: &HostPreviewSession) -> String {
    let grant = session.url.split('#').nth(1).unwrap();
    let host = Url::parse(&session.origin)
        .unwrap()
        .host_str()
        .unwrap()
        .to_owned();
    let host_header = format!("{host}:{}", fixture.address.port());
    let response = crate::router(fixture.state.clone())
        .oneshot(
            Request::post("/_stoa/auth")
                .header(header::HOST, &host_header)
                .header(header::ORIGIN, &session.origin)
                .body(Body::from(grant.to_owned()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|value| value.to_str().unwrap().split(';').next().unwrap())
        .collect::<Vec<_>>()
        .join("; ")
}

#[test]
fn target_accepts_only_loopback_http_destinations() {
    assert_eq!(
        stoa_protocol::parse_preview_loopback("localhost:5173/a?b=1#c")
            .unwrap()
            .0,
        5173
    );
    assert_eq!(
        stoa_protocol::parse_preview_loopback("http://127.0.0.1:3000")
            .unwrap()
            .0,
        3000
    );
    assert_eq!(
        stoa_protocol::parse_preview_loopback("http://[::1]:8080/x")
            .unwrap()
            .0,
        8080
    );
    for bad in [
        "",
        "http://example.com",
        "http://localhost.evil:3000",
        "https://localhost:3000",
        "file:///etc/passwd",
        "http://user:pass@localhost:3000",
        "http://localhost:0/",
    ] {
        assert!(stoa_protocol::parse_preview_loopback(bad).is_err(), "{bad}");
    }
}

#[test]
fn upstream_headers_strip_stoa_cookies_and_rewrite_origin_and_referer() {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        "__Host-stoa_preview=secret; stoa_preview=secret; __Host-stoa_session=secret; stoa_session=secret; __Host-stoa_preview_site=secret; stoa_preview_site=secret; app=ok"
            .parse()
            .unwrap(),
    );
    headers.insert(
        header::ORIGIN,
        "https://b-1.preview.example".parse().unwrap(),
    );
    headers.insert(
        header::REFERER,
        "https://b-1.preview.example/_stoa/p/3000/docs?x=1"
            .parse()
            .unwrap(),
    );
    headers.insert(header::ACCEPT_ENCODING, "gzip, br".parse().unwrap());
    prepare_request_headers(
        &mut headers,
        "https://b-1.preview.example",
        "http://localhost:5173",
        5173,
        3000,
        false,
    );
    assert_eq!(headers[header::COOKIE], "app=ok");
    assert_eq!(headers[header::HOST], "localhost:3000");
    assert_eq!(headers[header::ORIGIN], "http://localhost:5173");
    assert_eq!(headers[header::REFERER], "http://localhost:3000/docs?x=1");
    assert_eq!(headers[header::ACCEPT_ENCODING], "identity");
}

#[test]
fn response_headers_rewrite_redirects_cors_and_strip_reserved_cookies() {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::LOCATION,
        "http://127.0.0.1:4000/next?a=1".parse().unwrap(),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        "http://localhost:5173".parse().unwrap(),
    );
    headers.append(
        header::SET_COOKIE,
        "__Host-stoa_preview=evil; Path=/".parse().unwrap(),
    );
    headers.append(
        header::SET_COOKIE,
        "stoa_session=evil; Path=/".parse().unwrap(),
    );
    headers.append(
        header::SET_COOKIE,
        "app=ok; Domain=localhost; Path=/; HttpOnly"
            .parse()
            .unwrap(),
    );
    clean_response_headers(
        &mut headers,
        "https://b-1.preview.example",
        5173,
        3000,
        true,
        false,
    );
    assert_eq!(
        headers[header::LOCATION],
        "https://b-1.preview.example/_stoa/p/4000/next?a=1"
    );
    assert_eq!(
        headers[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://b-1.preview.example"
    );
    assert_eq!(headers.get_all(header::SET_COOKIE).iter().count(), 1);
    assert!(
        !headers[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Domain")
    );

    // Root-relative redirect from a secondary port keeps the secondary port prefix.
    assert_eq!(
        rewrite_location_to_preview("/login", "https://b-1.preview.example", 5173, 3000).as_deref(),
        Some("https://b-1.preview.example/_stoa/p/3000/login")
    );
    // Redirect back to the primary port drops the prefix.
    assert_eq!(
        rewrite_location_to_preview(
            "http://localhost:5173/home",
            "https://b-1.preview.example",
            5173,
            3000
        )
        .as_deref(),
        Some("https://b-1.preview.example/home")
    );
}

#[test]
fn html_injection_preserves_doctype_and_rewrites_csp_loopback_sources() {
    let injected = String::from_utf8(inject_html_shim(
        b"<!DOCTYPE html><html><head><title>App</title></head><body>ok</body></html>",
        "nonce123",
        "/*shim*/",
    ))
    .unwrap();
    assert!(injected.starts_with(
        r#"<!DOCTYPE html><html><head><script nonce="nonce123">/*shim*/</script><title>App</title>"#
    ));

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "default-src 'self'; script-src 'none'; connect-src 'self' http://localhost:3000 ws://127.0.0.1:8080; object-src 'none'"
            .parse()
            .unwrap(),
    );
    rewrite_csp(&mut headers, "nonce123");
    let value = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(value.contains("'nonce-nonce123'"));
    assert!(value.contains("object-src 'none'"));
    assert!(!value.contains("http://localhost:3000"));
    assert!(!value.contains("ws://127.0.0.1:8080"));
    assert!(value.contains("connect-src 'self'"));
}

#[test]
fn framing_policy_preserves_upstream_xfo_and_csp() {
    let app = "https://stoa.example.com";
    for (xfo, expected) in [
        ("DENY", "frame-ancestors 'none'"),
        ("SAMEORIGIN", "frame-ancestors 'self'"),
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(header::X_FRAME_OPTIONS, xfo.parse().unwrap());
        restrict_frame_ancestors(&mut headers, Some(app));
        assert_eq!(headers[header::CONTENT_SECURITY_POLICY], expected);
    }
    let mut headers = HeaderMap::new();
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'self'; frame-ancestors https://stoa.example.com"),
    );
    restrict_frame_ancestors(&mut headers, Some(app));
    let policies: Vec<_> = headers
        .get_all(header::CONTENT_SECURITY_POLICY)
        .iter()
        .collect();
    assert_eq!(
        policies[0],
        "default-src 'self'; frame-ancestors https://stoa.example.com"
    );
    assert_eq!(
        policies[1],
        "frame-ancestors 'self' https://stoa.example.com"
    );
}

#[tokio::test]
async fn disabled_when_browser_base_is_not_configured_and_requires_daemon_grant() {
    let unconfigured = fixture(false).await;
    let (status, _) =
        open_preview(&unconfigured, DEVICE, unconfigured.daemon, "localhost:5173").await;
    assert_eq!(status, StatusCode::CONFLICT);

    let configured = fixture(true).await;
    // Device registered without access to this Host gets 404.
    let other_host = harness::add_host(&configured.state.pool).await;
    harness::add_device(&configured.state.pool, OTHER_DEVICE, &[other_host]).await;
    let (status, _) = open_preview(
        &configured,
        OTHER_DEVICE,
        configured.daemon,
        "localhost:5173",
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_same_address_on_two_hosts_uses_two_independent_sessions() {
    let (first_port, _first) =
        start_upstream(Router::new().route("/", get(|| async { "first" }))).await;
    let (second_port, _second) =
        start_upstream(Router::new().route("/", get(|| async { "second" }))).await;
    let fixture = fixture(true).await;
    let other =
        harness::add_host_with_credential(&fixture.state.pool, "second-preview-daemon").await;
    harness::add_device(&fixture.state.pool, OTHER_DEVICE, &[fixture.daemon, other]).await;
    let (_, other_control, _) = fixture
        .state
        .hub
        .register_daemon_control(
            other,
            Uuid::new_v4(),
            None,
            stoa_protocol::DaemonConnectionStatus::Online,
        )
        .await;
    let _other_preview_state = keep_preview_state(&fixture.state, other, other_control);
    let _tunnel = connect_test_tunnel(&fixture.state, other, move |port| {
        assert_eq!(port, first_port);
        second_port
    })
    .await;
    let address = format!("http://localhost:{first_port}/");
    let mut sessions = Vec::new();
    for (host, expected) in [(fixture.daemon, "first"), (other, "second")] {
        let (status, body) = open_preview(&fixture, OTHER_DEVICE, host, &address).await;
        assert_eq!(status, StatusCode::OK);
        let session: HostPreviewSession = serde_json::from_value(body).unwrap();
        let cookie = exchange_grant(&fixture, &session).await;
        let authority = session.origin.split("://").nth(1).unwrap();
        let app = crate::router(fixture.state.clone());
        let response = app
            .oneshot(
                Request::get("/")
                    .header(header::HOST, authority)
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(to_bytes(response.into_body(), 32).await.unwrap(), expected);
        sessions.push((session, cookie));
    }
    let [(first, cookie), (second, _)] = sessions.as_slice() else {
        unreachable!()
    };
    assert_ne!(first.origin, second.origin);
    let response = crate::router(fixture.state.clone())
        .oneshot(
            Request::get("/")
                .header(header::HOST, second.origin.split("://").nth(1).unwrap())
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn pane_reload_can_check_its_own_live_session_and_detect_expiry() {
    check_pane_lease(fixture(true).await, true).await;
}

#[tokio::test]
async fn native_pane_can_manage_its_lease_across_sites() {
    let mut fixture = fixture(true).await;
    Arc::make_mut(&mut fixture.state.config).browser_base =
        Some(Url::parse("https://preview.example.net").unwrap());
    assert!(!fixture.state.config.can_embed_host_preview());
    check_pane_lease(fixture, false).await;
}

async fn check_pane_lease(fixture: Fixture, embedded: bool) {
    harness::add_device(&fixture.state.pool, OTHER_DEVICE, &[fixture.daemon]).await;
    let request = harness::post_json(
        &format!("/api/daemons/{}/preview", fixture.daemon),
        &HostPreviewOpenRequest {
            url: "http://localhost:5173/".to_owned(),
            embedded,
            native_pane: !embedded,
        },
        Some(&fixture.origin),
        Some(&harness::session_cookie(DEVICE)),
    );
    let response = crate::router(fixture.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    let session: HostPreviewSession = serde_json::from_slice(&body).unwrap();
    let resource = format!("/api/daemons/{}/preview/{}", fixture.daemon, session.id);
    let status = |token: &str| {
        let request = Request::get(&resource)
            .header(header::COOKIE, harness::session_cookie(token))
            .body(Body::empty())
            .unwrap();
        crate::router(fixture.state.clone()).oneshot(request)
    };
    assert_eq!(
        status(DEVICE).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );

    assert_eq!(
        status(OTHER_DEVICE).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    if embedded {
        fixture
            .state
            .host_previews
            .sessions
            .lock()
            .await
            .get_mut(&session.id)
            .unwrap()
            .touched -= IDLE_LIFETIME;
    } else {
        let close = |token: &str| {
            let request = Request::delete(&resource)
                .header(crate::protocol_guard::HEADER, harness::TEST_PROTOCOL)
                .header(header::ORIGIN, &fixture.origin)
                .header(header::COOKIE, harness::session_cookie(token))
                .body(Body::empty())
                .unwrap();
            crate::router(fixture.state.clone()).oneshot(request)
        };
        assert_eq!(
            close(OTHER_DEVICE).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            status(DEVICE).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            close(DEVICE).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
    }
    assert_eq!(
        status(DEVICE).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn proxies_primary_and_secondary_ports_with_sw_shim_and_websockets() {
    let (primary_port, _primary_server) = start_upstream(
        Router::new()
            .route(
                "/",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                        "<!DOCTYPE html><html><head><title>Front</title></head><body>front</body></html>",
                    )
                }),
            )
            .route(
                "/worker.js",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
                        "postMessage('worker-ready');",
                    )
                }),
            )
            .route(
                "/ws",
                get(|upgrade: WebSocketUpgrade| async move {
                    upgrade.on_upgrade(|mut socket| async move {
                        while let Some(Ok(message)) = socket.recv().await {
                            let _ = socket.send(message).await;
                        }
                    })
                }),
            ),
    )
    .await;

    let (api_port, _api_server) = start_upstream(
        Router::new()
            .route(
                "/api/hello",
                get(move |headers: HeaderMap| async move {
                    let host = headers
                        .get(header::HOST)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    let origin = headers
                        .get(header::ORIGIN)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    (
                        [
                            (header::CONTENT_TYPE, "application/json".to_owned()),
                            (
                                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                                format!("http://localhost:{primary_port}"),
                            ),
                        ],
                        serde_json::json!({ "host": host, "origin": origin }).to_string(),
                    )
                }),
            )
            .route(
                "/ws",
                get(|upgrade: WebSocketUpgrade| async move {
                    upgrade.on_upgrade(|mut socket| async move {
                        while let Some(Ok(message)) = socket.recv().await {
                            let _ = socket.send(message).await;
                        }
                    })
                }),
            ),
    )
    .await;

    let fixture = fixture(true).await;
    let request = harness::post_json(
        &format!("/api/daemons/{}/preview", fixture.daemon),
        &HostPreviewOpenRequest {
            url: format!("http://localhost:{primary_port}/"),
            embedded: true,
            native_pane: false,
        },
        Some(&fixture.origin),
        Some(&harness::session_cookie(DEVICE)),
    );
    let response = crate::router(fixture.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    let session: HostPreviewSession = serde_json::from_slice(&body).unwrap();
    let host_header = format!(
        "{}:{}",
        Url::parse(&session.origin).unwrap().host_str().unwrap(),
        fixture.address.port()
    );

    // Unauthenticated requests to proxied paths and SW are rejected.
    let unauth = crate::router(fixture.state.clone())
        .oneshot(
            Request::get("/_stoa/sw.js")
                .header(header::HOST, &host_header)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Exchange one-time grant for preview cookie; replaying the grant fails.
    let preview_cookie = exchange_grant(&fixture, &session).await;
    let grant = session.url.split('#').nth(1).unwrap();
    let replay = crate::router(fixture.state.clone())
        .oneshot(
            Request::post("/_stoa/auth")
                .header(header::HOST, &host_header)
                .header(header::ORIGIN, &session.origin)
                .body(Body::from(grant.to_owned()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::FORBIDDEN);

    // Service worker is served with root scope permission and primary port baked in.
    let sw = crate::router(fixture.state.clone())
        .oneshot(
            Request::get("/_stoa/sw.js")
                .header(header::HOST, &host_header)
                .header(header::COOKIE, &preview_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sw.status(), StatusCode::OK);
    assert_eq!(sw.headers()["service-worker-allowed"], "/");
    let sw_body =
        String::from_utf8(to_bytes(sw.into_body(), 64 * 1024).await.unwrap().to_vec()).unwrap();
    assert!(sw_body.contains(&format!("const PRIMARY={primary_port};")));

    // Primary port HTML gets the document-start runtime shim injected.
    let html = crate::router(fixture.state.clone())
        .oneshot(
            Request::get("/")
                .header(header::HOST, &host_header)
                .header(header::COOKIE, &preview_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(html.status(), StatusCode::OK);
    assert!(
        html.headers()
            .get_all(header::CONTENT_SECURITY_POLICY)
            .iter()
            .any(|policy| policy == format!("frame-ancestors 'self' {}", fixture.origin).as_str())
    );
    let html_body = String::from_utf8(
        to_bytes(html.into_body(), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(html_body.contains("__stoaPreviewShim"));
    assert!(html_body.contains("<body>front</body>"));

    assert!(html_body.contains("stoa:preview-location"));
    assert!(html_body.contains(&format!("const parentOrigin=\"{}\";", fixture.origin)));

    // Worker script gets the runtime shim prepended so Worker WebSockets also rewrite localhost.
    let worker = crate::router(fixture.state.clone())
        .oneshot(
            Request::get("/worker.js")
                .header(header::HOST, &host_header)
                .header(header::COOKIE, &preview_cookie)
                .header("sec-fetch-dest", "worker")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(worker.status(), StatusCode::OK);
    let worker_body = String::from_utf8(
        to_bytes(worker.into_body(), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(worker_body.contains("__stoaPreviewShim"));
    assert!(worker_body.contains("postMessage('worker-ready');"));

    // Secondary port request via `/_stoa/p/{api_port}/api/hello` reaches the second server with
    // rewritten Host, Origin, and Access-Control-Allow-Origin.
    let secondary = crate::router(fixture.state.clone())
        .oneshot(
            Request::get(format!("/_stoa/p/{api_port}/api/hello"))
                .header(header::HOST, &host_header)
                .header(header::ORIGIN, &session.origin)
                .header(header::COOKIE, &preview_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(secondary.status(), StatusCode::OK);
    assert_eq!(
        secondary.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        session.origin
    );
    let secondary_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(secondary.into_body(), 8192).await.unwrap()).unwrap();
    assert_eq!(secondary_json["host"], format!("localhost:{api_port}"));
    assert_eq!(
        secondary_json["origin"],
        format!("http://localhost:{primary_port}")
    );

    // WebSockets echo cleanly on both the primary port and secondary port through the live server.
    for ws_path in ["/ws".to_owned(), format!("/_stoa/p/{api_port}/ws")] {
        let mut ws_req = format!("ws://{}{}", fixture.address, ws_path)
            .into_client_request()
            .unwrap();
        ws_req
            .headers_mut()
            .insert(header::HOST, host_header.parse().unwrap());
        ws_req
            .headers_mut()
            .insert(header::ORIGIN, session.origin.parse().unwrap());
        ws_req
            .headers_mut()
            .insert(header::COOKIE, preview_cookie.parse().unwrap());
        let (mut socket, _) = connect_async(ws_req).await.unwrap();
        socket
            .send(ClientWsMessage::Text("ping-host".into()))
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(reply.to_text().unwrap(), "ping-host");
    }

    // Revoking the Stoa device immediately invalidates its preview session.
    crate::access::remove_device_by_hash(
        &fixture.state.pool,
        &crate::crypto::token_hash(DEVICE),
        &fixture.state.hub,
    )
    .await
    .unwrap();
    let revoked = crate::router(fixture.state.clone())
        .oneshot(
            Request::get("/")
                .header(header::HOST, &host_header)
                .header(header::COOKIE, &preview_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn concurrent_burst_exceeding_mux_limit_succeeds_and_reuses_keep_alive_connections() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct CountingListener {
        inner: TcpListener,
        accepted: Arc<AtomicUsize>,
    }

    impl axum::serve::Listener for CountingListener {
        type Io = tokio::net::TcpStream;
        type Addr = SocketAddr;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            loop {
                if let Ok(conn) = self.inner.accept().await {
                    self.accepted.fetch_add(1, Ordering::Relaxed);
                    return conn;
                }
            }
        }

        fn local_addr(&self) -> std::io::Result<Self::Addr> {
            self.inner.local_addr()
        }
    }

    let accepted = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    let counting = CountingListener {
        inner: listener,
        accepted: Arc::clone(&accepted),
    };
    let app = Router::new().route(
        "/src/mod-{id}",
        get(|Path(id): Path<String>| async move {
            tokio::time::sleep(Duration::from_millis(8)).await;
            (
                [(header::CONTENT_TYPE, "application/javascript")],
                format!("export const id = '{id}';"),
            )
        }),
    );
    let _upstream = AbortTask(tokio::spawn(async move {
        axum::serve(counting, app).await.unwrap();
    }));

    let fixture = fixture(true).await;
    let (status, body) = open_preview(
        &fixture,
        DEVICE,
        fixture.daemon,
        &format!("http://localhost:{upstream_port}/"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let session: HostPreviewSession = serde_json::from_value(body).unwrap();
    let preview_cookie = exchange_grant(&fixture, &session).await;
    let host_header = format!(
        "{}:{}",
        Url::parse(&session.origin).unwrap().host_str().unwrap(),
        fixture.address.port()
    );

    // Fire 120 simultaneous module fetches (nearly 2x the 64-stream StreamMux ceiling),
    // matching a Vite ESM dependency burst over HTTP/2.
    let mut handles = Vec::with_capacity(120);
    for i in 0..120 {
        let state = fixture.state.clone();
        let host_header = host_header.clone();
        let preview_cookie = preview_cookie.clone();
        handles.push(tokio::spawn(async move {
            let response = crate::router(state)
                .oneshot(
                    Request::get(format!("/src/mod-{i}"))
                        .header(header::HOST, &host_header)
                        .header(header::COOKIE, &preview_cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            (i, status, String::from_utf8(bytes.to_vec()).unwrap())
        }));
    }

    for handle in handles {
        let (i, status, text) = handle.await.unwrap();
        assert_eq!(status, StatusCode::OK, "module {i} failed: {text}");
        assert_eq!(text, format!("export const id = '{i}';"));
    }

    let total_connections = accepted.load(Ordering::Relaxed);
    assert!(
        total_connections > 0 && total_connections <= MAX_HTTP_STREAMS_PER_DAEMON,
        "expected keep-alive reuse within {MAX_HTTP_STREAMS_PER_DAEMON} streams, got {total_connections}"
    );

    // Verify stale keep-alive recovery: server closes connection #1 after replying, then accepts #2.
    let raw_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let raw_port = raw_listener.local_addr().unwrap().port();
    let _raw_upstream = AbortTask(tokio::spawn(async move {
        for reply in ["first-ok", "second-ok"] {
            let (mut socket, _) = raw_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = socket.read(&mut buf).await;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\r\n{}",
                reply.len(),
                reply
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            // Drop socket immediately without `Connection: close`, simulating Node keep-alive timeout.
            drop(socket);
        }
    }));

    for expected in ["first-ok", "second-ok"] {
        let response = crate::router(fixture.state.clone())
            .oneshot(
                Request::get(format!("/_stoa/p/{raw_port}/check"))
                    .header(header::HOST, &host_header)
                    .header(header::COOKIE, &preview_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let text = String::from_utf8(to_bytes(response.into_body(), 1024).await.unwrap().to_vec())
            .unwrap();
        assert_eq!(text, expected);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn preview_login_continues_on_another_device_without_leaking_to_a_person_or_port() {
    const SECOND_DEVICE: &str = "same-preview-person";
    let fixture = fixture(true).await;
    harness::add_device(&fixture.state.pool, OTHER_DEVICE, &[fixture.daemon]).await;
    sqlx::query(
        "INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, encryption_key)
         SELECT ?, bundle_id, 'Same person', 'device', ?, encryption_key
         FROM access_devices WHERE token_hash = ?",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(crate::crypto::token_hash(SECOND_DEVICE))
    .bind(crate::crypto::token_hash(DEVICE))
    .execute(&fixture.state.pool)
    .await
    .unwrap();

    let echo = |headers: HeaderMap| async move {
        headers
            .get(header::COOKIE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_owned()
    };
    let (port, _origin) = start_upstream(
        Router::new()
            .route("/check", get(echo))
            .route(
                "/login",
                get(|| async {
                    (
                        [(
                            header::SET_COOKIE,
                            "demo=private; HttpOnly; SameSite=Strict; Path=/",
                        )],
                        "logged in",
                    )
                }),
            )
            .route(
                "/logout",
                get(|| async {
                    (
                        [(header::SET_COOKIE, "demo=; Max-Age=0; Path=/")],
                        "logged out",
                    )
                }),
            ),
    )
    .await;
    let (other_port, _other_origin) =
        start_upstream(Router::new().route("/check", get(echo))).await;
    let address = format!("http://localhost:{port}/check");
    let open = |device: &'static str| {
        let fixture = &fixture;
        let address = &address;
        async move {
            let (status, response) = open_preview(fixture, device, fixture.daemon, address).await;
            assert_eq!(status, StatusCode::OK);
            let session: HostPreviewSession = serde_json::from_value(response).unwrap();
            let cookie = exchange_grant(fixture, &session).await;
            (session, cookie)
        }
    };
    let get = |session: &HostPreviewSession, cookie: &str, path: &str, site: &str| {
        let mut request = Request::get(path)
            .header(header::HOST, session.origin.split("://").nth(1).unwrap())
            .header(header::COOKIE, cookie);
        if !site.is_empty() {
            request = request.header("sec-fetch-site", site);
        }
        crate::router(fixture.state.clone()).oneshot(request.body(Body::empty()).unwrap())
    };
    let (first, first_cookie) = open(DEVICE).await;
    let login = get(&first, &first_cookie, "/login", "same-origin")
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::OK);
    assert!(!login.headers().contains_key(header::SET_COOKIE));
    fixture
        .state
        .host_previews
        .sessions
        .lock()
        .await
        .remove(&first.id);

    let (second, second_cookie) = open(SECOND_DEVICE).await;
    let (other, other_cookie) = open(OTHER_DEVICE).await;
    let check = get(&second, &second_cookie, "/check", "same-origin")
        .await
        .unwrap();
    assert_eq!(
        to_bytes(check.into_body(), 128).await.unwrap(),
        "demo=private"
    );
    let without_metadata = get(&second, &second_cookie, "/check", "").await.unwrap();
    assert_eq!(
        to_bytes(without_metadata.into_body(), 128).await.unwrap(),
        "demo=private"
    );
    let no_proof = get(
        &second,
        second_cookie.split(';').next().unwrap(),
        "/check",
        "",
    )
    .await
    .unwrap();
    assert!(
        to_bytes(no_proof.into_body(), 128)
            .await
            .unwrap()
            .is_empty()
    );
    for (session, cookie, path, site) in [
        (&other, &other_cookie, "/check".to_owned(), "same-origin"),
        (
            &second,
            &second_cookie,
            format!("/_stoa/p/{other_port}/check"),
            "same-origin",
        ),
        (&second, &second_cookie, "/check".to_owned(), "cross-site"),
    ] {
        let absent = get(session, cookie, &path, site).await.unwrap();
        assert_eq!(absent.status(), StatusCode::OK);
        assert!(to_bytes(absent.into_body(), 128).await.unwrap().is_empty());
    }

    let (reopened, reopened_cookie) = open(DEVICE).await;
    let logout = get(&reopened, &reopened_cookie, "/logout", "same-origin")
        .await
        .unwrap();
    assert_eq!(logout.status(), StatusCode::OK);
    let after = get(&second, &second_cookie, "/check", "same-origin")
        .await
        .unwrap();
    assert!(to_bytes(after.into_body(), 128).await.unwrap().is_empty());
    let login = get(&reopened, &reopened_cookie, "/login", "same-origin")
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::OK);
    sqlx::query(
        "UPDATE access_devices SET bundle_id =
            (SELECT bundle_id FROM access_devices WHERE token_hash = ?) WHERE token_hash = ?",
    )
    .bind(crate::crypto::token_hash(OTHER_DEVICE))
    .bind(crate::crypto::token_hash(SECOND_DEVICE))
    .execute(&fixture.state.pool)
    .await
    .unwrap();
    let revoked = get(&second, &second_cookie, "/check", "same-origin")
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
}
