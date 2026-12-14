//! Static Web assets, the SPA fallback and the response headers every response carries.
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use tower::ServiceExt;

use super::harness::{TEST_PROTOCOL, TempDir, config, database};
use crate::{AppState, router};

#[tokio::test]
async fn health_does_not_require_authentication() {
    let app = router(AppState::new(database().await, config()));
    let response = app
        .oneshot(Request::get("/api/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn only_health_is_readable_from_the_desktop_start_page_origin() {
    let app = router(AppState::new(database().await, config()));
    let request = |path: &str| {
        Request::get(path)
            .header(header::ORIGIN, "tauri://localhost")
            .body(Body::empty())
            .unwrap()
    };
    let health = app.clone().oneshot(request("/api/healthz")).await.unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(health.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    let status = app.oneshot(request("/api/auth/status")).await.unwrap();
    assert!(
        status
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none()
    );
}

#[tokio::test]
async fn api_misses_stay_json_while_browser_routes_use_the_spa() {
    let root = TempDir::new();
    std::fs::write(root.path().join("index.html"), "<title>Stoa SPA</title>").unwrap();
    std::fs::write(
        root.path().join("build-info.json"),
        r#"{"version":"1.2.3","commit":"server-build","fingerprint":"web-build"}"#,
    )
    .unwrap();
    std::fs::create_dir(root.path().join("assets")).unwrap();
    std::fs::write(root.path().join("assets/app-123.js"), "export {};").unwrap();
    let mut configuration = config();
    configuration.web_root = root.path().to_owned();
    let app = router(AppState::new(database().await, configuration));

    let api = app
        .clone()
        .oneshot(Request::get("/api/missing").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(api.status(), StatusCode::NOT_FOUND);
    assert_eq!(api.headers()[crate::protocol_guard::HEADER], TEST_PROTOCOL);
    assert_eq!(api.headers()[header::CONTENT_TYPE], "application/json");

    let browser = app
        .clone()
        .oneshot(
            Request::get("/install/approve/ABCD-EFGH")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(browser.status(), StatusCode::OK);
    assert_eq!(
        browser.headers()[crate::protocol_guard::HEADER],
        TEST_PROTOCOL
    );
    assert_eq!(browser.headers()[header::CACHE_CONTROL], "no-store");
    let policy = browser.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(
        policy.contains("script-src 'self' 'wasm-unsafe-eval';"),
        "{policy}"
    );
    assert!(
        policy.contains("img-src 'self' data: blob: stoa-media: http://stoa-media.localhost;"),
        "{policy}"
    );
    assert!(
        policy.contains("media-src 'self' blob: stoa-media: http://stoa-media.localhost;"),
        "{policy}"
    );
    assert!(!policy.contains("'unsafe-eval'"), "{policy}");
    let body = to_bytes(browser.into_body(), 1024).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("Stoa SPA"));

    let rollback_reload = app
        .clone()
        .oneshot(
            Request::get("/")
                .header(header::IF_MODIFIED_SINCE, "Thu, 01 Jan 2099 00:00:00 GMT")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rollback_reload.status(), StatusCode::OK);
    assert_eq!(rollback_reload.headers()[header::CACHE_CONTROL], "no-store");
    let body = to_bytes(rollback_reload.into_body(), 1024).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("Stoa SPA"));

    // A page from a previous Web asks for code this Web no longer has: it must fail as missing,
    // never as the SPA, or the browser would keep the page under that asset's immutable URL.
    let superseded = app
        .clone()
        .oneshot(
            Request::get("/assets/app-previous.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(superseded.status(), StatusCode::NOT_FOUND);
    assert_eq!(superseded.headers()[header::CACHE_CONTROL], "no-store");

    let asset = app
        .oneshot(
            Request::get("/assets/app-123.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert_eq!(
        asset.headers()[crate::protocol_guard::HEADER],
        TEST_PROTOCOL
    );
    assert_eq!(
        asset.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
}

#[tokio::test]
async fn a_page_of_the_previous_web_keeps_writing_while_the_protocol_holds() {
    use crate::protocol_guard::HEADER;
    let root = TempDir::new();
    let install = |build: &str| {
        std::fs::write(root.path().join("index.html"), build).unwrap();
        std::fs::write(
            root.path().join("build-info.json"),
            format!(r#"{{"version":"1.0.0","commit":"server-build","fingerprint":"{build}"}}"#),
        )
        .unwrap();
    };
    install("before-build");
    let mut configuration = config();
    configuration.web_root = root.path().to_owned();
    let app = router(AppState::new(database().await, configuration));
    let page = || {
        app.clone()
            .oneshot(Request::get("/").body(Body::empty()).unwrap())
    };
    assert_eq!(page().await.unwrap().headers()[HEADER], TEST_PROTOCOL);

    install("after-build");
    let response = page().await.unwrap();
    assert_eq!(response.headers()[HEADER], TEST_PROTOCOL);
    assert_eq!(
        to_bytes(response.into_body(), 1024).await.unwrap(),
        "after-build"
    );
    let previous_major = (stoa_protocol::PROTOCOL_MAJOR - 1).to_string();
    for (marker, expected) in [
        (TEST_PROTOCOL, StatusCode::BAD_REQUEST),
        (previous_major.as_str(), StatusCode::CONFLICT),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::post("/api/mutations")
                    .header(HEADER, marker)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("invalid JSON"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()[HEADER], TEST_PROTOCOL);
    }
}

#[tokio::test]
async fn android_app_links_name_the_release_app_instead_of_the_spa() {
    let root = TempDir::new();
    std::fs::write(root.path().join("index.html"), "<title>Stoa SPA</title>").unwrap();
    let mut configuration = config();
    configuration.web_root = root.path().to_owned();
    let app = router(AppState::new(database().await, configuration));
    let response = app
        .oneshot(
            Request::get("/.well-known/assetlinks.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    drop(root);
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    let statements: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    // The distribution's Android applicationId and release certificate digests.
    assert_eq!(
        statements,
        serde_json::json!([{
            "relation": ["delegate_permission/common.handle_all_urls"],
            "target": {
                "namespace": "android_app",
                "package_name": stoa_distribution::APP_ID,
                "sha256_cert_fingerprints": stoa_distribution::ANDROID_SIGNING_CERTIFICATES,
            },
        }])
    );
}

#[tokio::test]
async fn pages_hand_links_to_the_apps_of_the_servers_own_distribution() {
    let root = TempDir::new();
    std::fs::write(root.path().join("index.html"), "<title>Stoa SPA</title>").unwrap();
    let mut configuration = config();
    configuration.web_root = root.path().to_owned();
    let app = router(AppState::new(database().await, configuration));
    let response = app
        .clone()
        .oneshot(
            Request::get("/api/app-handoff")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let handoff: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        handoff,
        serde_json::json!({
            "appLinkOrigin": stoa_distribution::APP_LINK_ORIGIN,
            "urlScheme": stoa_distribution::APP_URL_SCHEME,
        })
    );
    // Android receives invitations at `/invite` of the App Link origin; without the app installed
    // the browser shows the Web's page there, which reads nothing from the fragment.
    let response = app
        .oneshot(Request::get("/invite").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let page = to_bytes(response.into_body(), 4096).await.unwrap();
    drop(root);
    assert_eq!(&page[..], b"<title>Stoa SPA</title>");
}
