use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use stoa_daemon::{
    config::{DaemonConfig, Paths, read_credential},
    install::test_support::{pair_at, register_at},
};
use stoa_protocol::{AccessRedeemRequest, StoredBootstrap};
use stoa_server::{AppState, config::ServeConfig};

use super::TempDir;

/// By the default approval, the empty Server's first Host registers with its setup code.
#[tokio::test]
async fn a_new_daemon_registers_and_invites_its_first_device() {
    let directory = TempDir::new();
    let paths = Paths::from_root(directory.path().join("daemon")).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let database_url = format!("sqlite://{}", directory.path().join("server.db").display());
    let pool = stoa_server::db::connect(&database_url).await.unwrap();
    let config = ServeConfig {
        listen: address,
        database_url,
        public_url: origin.clone(),
        browser_base: None,
        web_root: directory.path().to_owned(),
        host_registration: stoa_server::config::HostRegistration::Approval,
        push_token_key: None,
        fcm_service_account: None,
        push_relay_url: None,
        push_relay_service: false,
        release_dir: directory.path().join("releases"),
        releases_url: None,
        daemon_auto_update: true,
        otlp_endpoint: None,
        otlp_authorization: None,
    }
    .validate()
    .unwrap();
    let state = AppState::new(pool.clone(), config);
    let setup_code = state.setup_code.clone();
    let app = stoa_server::router(state);
    let _server = stoa_transport::AbortTask(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));

    let refused = register_at(origin.parse().unwrap(), &paths, None)
        .await
        .unwrap_err();
    assert!(refused.to_string().contains("--setup-code"), "{refused}");
    assert!(!paths.config_file.exists());
    register_at(origin.parse().unwrap(), &paths, setup_code.current())
        .await
        .unwrap();
    let daemon = DaemonConfig::load(&paths.config_file).unwrap().daemon_id;
    let credential = read_credential(&paths.credential_file).unwrap();
    let stored_hash: String =
        sqlx::query_scalar("SELECT credential_hash FROM daemons WHERE id = ?")
            .bind(daemon.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(stored_hash, stoa_server::crypto::token_hash(&credential));
    let grants: i64 = sqlx::query_scalar("SELECT count(*) FROM access_grants WHERE daemon_id = ?")
        .bind(daemon.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(grants, 0);

    let name: Option<String> =
        sqlx::query_scalar("SELECT sealed_profile FROM daemons WHERE id = ?")
            .bind(daemon.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(name.is_none());
    let old = reqwest::Client::new()
        .post(format!("{origin}/api/daemons/{daemon}/invites"))
        .bearer_auth(&credential)
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert!(old.status().is_client_error());

    let invite = pair_at(&paths).await;
    let url = reqwest::Url::parse(&invite.url).unwrap();
    assert_eq!(url.path(), format!("/pair/{}", invite.code));
    let secret = URL_SAFE_NO_PAD
        .decode(url.fragment().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let proof = stoa_daemon::e2e::redeem_proof(&secret);
    let device = serde_json::from_str::<serde_json::Value>(include_str!(
        "../../../apps/daemon/src/e2e/vectors.json"
    ))
    .unwrap();
    let encryption_key = device["stoa"]["envelope"]["recipientSpki"]
        .as_str()
        .unwrap()
        .to_owned();
    let browser = reqwest::Client::new();
    let missing_proof = browser
        .post(format!("{origin}/api/access/redeem"))
        .header("X-Stoa-Device", "none")
        .header("Origin", &origin)
        .header("X-Stoa-Protocol", stoa_protocol::PROTOCOL_MAJOR)
        .json(&serde_json::json!({"code": invite.code, "deviceName": "Laptop", "remember": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_proof.status(), reqwest::StatusCode::CONFLICT);
    let response = browser
        .post(format!("{origin}/api/access/redeem"))
        .header("X-Stoa-Device", "none")
        .header("Origin", &origin)
        .header("X-Stoa-Protocol", stoa_protocol::PROTOCOL_MAJOR)
        .json(&AccessRedeemRequest {
            intent_id: Some(stoa_server::crypto::random_token(32)),
            code: invite.code,
            redeem_proof: Some(URL_SAFE_NO_PAD.encode(proof)),
            encryption_key: Some(encryption_key),
            device_name: "Laptop".into(),
            remember: true,
            person_name: Some("Host owner".into()),
        })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let set_cookie = response.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap();
    // WebKit drops a `Secure` cookie from plain-HTTP loopback, where this Server runs.
    assert!(
        set_cookie.starts_with("stoa_session=") && !set_cookie.contains("Secure"),
        "{set_cookie}"
    );
    let cookie = set_cookie.split(';').next().unwrap();
    let snapshot: StoredBootstrap = browser
        .get(format!("{origin}/api/bootstrap"))
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snapshot.daemons.len(), 1);
    assert_eq!(snapshot.daemons[0].id, daemon);
    assert!(snapshot.daemons[0].profile.is_none());
}

#[cfg(unix)]
const SEALED_STORAGE_MARKERS: [&str; 5] = [
    "stoa-canary-manual-workspace-name",
    "stoa-canary-manual-tab-name",
    "stoa-canary-recovery-cwd",
    "stoa-canary-generated-title",
    "stoa-canary-closed-item-name",
];

#[cfg(unix)]
#[tokio::test]
async fn pairing_resumes_after_lost_responses_and_host_envelopes_ignore_cookie_key_substitution() {
    use axum::{middleware, response::IntoResponse};
    use std::{
        os::unix::fs::PermissionsExt,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::Duration,
    };
    use stoa_daemon::{e2e, runtime::test_support::HostedDaemon};
    use stoa_protocol::{AccessRedeemResult, HostKeyView, PairAccept, PairHello};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let credential = "only-for-offline-pair-test";
    let fixture = HostedDaemon::start_with_server(origin.parse().unwrap(), credential).await;
    let daemon = fixture.id();
    let paths = fixture.paths();
    let server_log = paths.state_dir.join("server-canary.log");
    let trace_path = server_log.clone();

    let collector = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let collector_url = format!("http://{}", collector.local_addr().unwrap());
    let exports = Arc::new(std::sync::Mutex::new(Vec::new()));
    let capture = Arc::clone(&exports);
    let _collector = stoa_transport::AbortTask(tokio::spawn(async move {
        let receiver = axum::Router::new().route(
            "/v1/{signal}",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                    let capture = Arc::clone(&capture);
                    async move {
                        capture.lock().unwrap().push((headers, body));
                        axum::http::StatusCode::OK
                    }
                },
            ),
        );
        axum::serve(collector, receiver).await.unwrap();
    }));
    let database_url = format!(
        "sqlite://{}",
        paths.state_dir.join("pair-server.db").display()
    );
    let pool = stoa_server::db::connect(&database_url).await.unwrap();
    let telemetry = stoa_telemetry::Telemetry::start(stoa_telemetry::Settings {
        service_name: "stoa-daemon",
        service_version: "0.0.0".to_owned(),
        commit: None,
        environment: stoa_telemetry::Settings::build_environment(),
        endpoint: format!("{origin}/api/daemons/{daemon}/otlp"),
        headers: [
            ("Authorization".to_owned(), format!("Bearer {credential}")),
            ("X-Stoa-Telemetry".to_owned(), "1".to_owned()),
        ]
        .into(),
        attributes: Vec::new(),
    })
    .unwrap();
    use tracing_subscriber::prelude::*;
    let subscriber = tracing_subscriber::registry().with(telemetry.layer()).with(
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(move || {
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&trace_path)
                    .unwrap()
            })
            .with_filter(tracing_subscriber::EnvFilter::new("stoa_server=trace")),
    );
    let _trace = tracing::subscriber::set_default(subscriber);

    sqlx::query("INSERT INTO daemons (id, credential_hash) VALUES (?, ?)")
        .bind(daemon.to_string())
        .bind(stoa_server::crypto::token_hash(credential))
        .execute(&pool)
        .await
        .unwrap();
    let workspace = stoa_domain::WorkspaceId::new();
    let tab = stoa_domain::TabId::new();
    let terminal = stoa_domain::PaneId::new();
    sqlx::query("INSERT INTO workspaces(id, daemon_id, position, revision) VALUES (?, ?, 0, 0)")
        .bind(workspace.to_string())
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO tabs(id, workspace_id, position, revision, layout_json) VALUES (?, ?, 0, 0, ?)",
    )
    .bind(tab.to_string())
    .bind(workspace.to_string())
    .bind(serde_json::json!({"type":"leaf","paneId":terminal}).to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO panes(id, tab_id, structure_json) VALUES (?, ?, ?)")
        .bind(terminal.to_string())
        .bind(tab.to_string())
        .bind(r#"{"type":"terminal"}"#)
        .execute(&pool)
        .await
        .unwrap();
    let agent = stoa_domain::PaneId::new();
    let config = DaemonConfig {
        daemon_id: daemon,
        server_url: origin.parse().unwrap(),
    };
    std::fs::write(&paths.config_file, serde_json::to_vec(&config).unwrap()).unwrap();
    std::fs::write(&paths.credential_file, credential).unwrap();
    let config = ServeConfig {
        listen: address,
        database_url,
        public_url: origin.clone(),
        browser_base: None,
        web_root: paths.state_dir.clone(),
        host_registration: stoa_server::config::HostRegistration::Open,
        push_token_key: None,
        fcm_service_account: None,
        push_relay_url: None,
        push_relay_service: false,
        release_dir: paths.state_dir.join("releases"),
        releases_url: None,
        daemon_auto_update: true,
        otlp_endpoint: Some(collector_url),
        otlp_authorization: None,
    }
    .validate()
    .unwrap();
    let http_log = Arc::new(std::sync::Mutex::new(Vec::new()));
    let fail_key_lookup = Arc::new(AtomicBool::new(false));
    let app =
        stoa_server::router(AppState::new(pool.clone(), config)).layer(middleware::from_fn({
            let fail_key_lookup = Arc::clone(&fail_key_lookup);
            let http_log = Arc::clone(&http_log);
            move |request: axum::extract::Request, next: middleware::Next| {
                let fail_key_lookup = Arc::clone(&fail_key_lookup);
                let http_log = Arc::clone(&http_log);
                async move {
                    let (parts, body) = request.into_parts();
                    let body = axum::body::to_bytes(body, 24 * 1024 * 1024).await.unwrap();
                    http_log.lock().unwrap().push(format!(
                        "{} {} {:?} {}",
                        parts.method,
                        parts.uri,
                        parts.headers,
                        String::from_utf8_lossy(&body),
                    ));
                    let request =
                        axum::extract::Request::from_parts(parts, axum::body::Body::from(body));
                    if request.uri().path().ends_with("/key-state")
                        && fail_key_lookup.swap(false, Ordering::Relaxed)
                    {
                        return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    next.run(request).await
                }
            }
        }));
    let _server = stoa_transport::AbortTask(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));

    let invite = pair_at(paths).await;
    let url = reqwest::Url::parse(&invite.url).unwrap();
    let secret = URL_SAFE_NO_PAD
        .decode(url.fragment().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let confirmation = e2e::confirm_key(&secret);
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../apps/daemon/src/e2e/vectors.json")).unwrap();
    let envelope = &vectors["stoa"]["envelope"];
    let encryption_key = envelope["recipientSpki"].as_str().unwrap().to_owned();
    let private_key = URL_SAFE_NO_PAD
        .decode(envelope["recipientScalar"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let device_point = URL_SAFE_NO_PAD
        .decode(envelope["recipientPoint"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();

    let browser = reqwest::Client::new();
    let post = |path: &str| {
        browser
            .post(format!("{origin}{path}"))
            .header("Origin", &origin)
            .header("X-Stoa-Protocol", stoa_protocol::PROTOCOL_MAJOR)
    };
    let redemption = AccessRedeemRequest {
        intent_id: Some(URL_SAFE_NO_PAD.encode([0x73; 32])),
        code: invite.code,
        device_name: "Fixture device".into(),
        remember: true,
        person_name: Some("Owner".into()),
        encryption_key: Some(encryption_key.clone()),
        redeem_proof: Some(URL_SAFE_NO_PAD.encode(e2e::redeem_proof(&secret))),
    };
    let first = post("/api/access/redeem")
        .header("X-Stoa-Device", "none")
        .json(&redemption)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let first_cookie = first.headers()[reqwest::header::SET_COOKIE].clone();
    let first: AccessRedeemResult = first.json().await.unwrap();
    // The browser lost both the original body and Set-Cookie.
    let redeem = post("/api/access/redeem")
        .header("X-Stoa-Device", "none")
        .json(&redemption)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(redeem.headers()[reqwest::header::SET_COOKIE], first_cookie);
    let cookie = redeem.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let redeem: AccessRedeemResult = redeem.json().await.unwrap();
    assert_eq!(redeem.device_id, first.device_id);
    assert_eq!(redeem.pairing, first.pairing);
    let pairing = redeem.pairing.unwrap();
    let nonce_d = [0x91; 16];
    let transcript = e2e::PairTranscript {
        invite_id: pairing.invite_id,
        device_id: redeem.device_id,
        daemon_id: daemon,
        device_point: &device_point,
        device_nonce: &nonce_d,
    };
    let hello = PairHello {
        invite_id: pairing.invite_id,
        device_id: redeem.device_id,
        encryption_key,
        nonce_d: URL_SAFE_NO_PAD.encode(nonce_d),
        mac_d: URL_SAFE_NO_PAD.encode(transcript.mac_device(&confirmation)),
    };
    let pair_path = format!("/api/daemons/{daemon}/pairings/{}", pairing.invite_id);
    let hello_request = stoa_protocol::PairHelloRequest {
        intent_id: uuid::Uuid::now_v7(),
        hello: hello.clone(),
        refresh_after: None,
    };
    let send_hello = || {
        post(&pair_path)
            .header("Cookie", &cookie)
            .header("X-Stoa-Device", redeem.device_id.to_string())
            .json(&hello_request)
            .send()
    };

    send_hello().await.unwrap().error_for_status().unwrap();
    send_hello().await.unwrap().error_for_status().unwrap();
    let read_result = || async {
        browser
            .get(format!("{origin}{pair_path}"))
            .header("Cookie", &cookie)
            .header("X-Stoa-Device", redeem.device_id.to_string())
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Option<PairAccept>>()
            .await
            .unwrap()
    };
    assert!(read_result().await.is_none());

    let connection = fixture.connect(origin.parse().unwrap(), credential);
    let accepted = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(accepted) = read_result().await {
                break accepted;
            }
            assert!(!connection.is_finished());
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("the Daemon accepts the queued pairing");
    send_hello().await.unwrap().error_for_status().unwrap();
    assert_eq!(read_result().await, Some(accepted.clone()));
    assert_eq!(accepted.generations.len(), 1);
    let generation = &accepted.generations[0];
    let wire = URL_SAFE_NO_PAD.decode(&generation.envelope).unwrap();
    let identity_der = URL_SAFE_NO_PAD.decode(&accepted.identity_key).unwrap();
    let identity_point: [u8; 65] = identity_der[26..].try_into().unwrap();
    let nonce_h = URL_SAFE_NO_PAD
        .decode(&accepted.nonce_h)
        .unwrap()
        .try_into()
        .unwrap();
    let mac_h = URL_SAFE_NO_PAD
        .decode(&accepted.mac_h)
        .unwrap()
        .try_into()
        .unwrap();
    transcript
        .verify_host(
            &confirmation,
            &nonce_h,
            &identity_point,
            &[(1, &wire)],
            &mac_h,
        )
        .unwrap();
    let key = e2e::open_envelope(
        &private_key,
        &e2e::envelope_info(daemon, 1, redeem.device_id),
        &wire,
    )
    .unwrap();
    assert_eq!(
        URL_SAFE_NO_PAD.encode(e2e::commitment(&key, daemon, 1)),
        generation.statement.commitment
    );
    let stored_markers = SEALED_STORAGE_MARKERS;
    let recovery_cwd = paths.state_dir.join(stored_markers[2]);
    tokio::fs::create_dir(&recovery_cwd).await.unwrap();
    let seal = |purpose, value| e2e::seal_value(&key, daemon, 1, purpose, &value).unwrap();
    let packed_agent = e2e::seal_value(
        &key,
        daemon,
        1,
        "pane.content",
        &serde_json::json!({
            "provider":"codex","providerSessionId":"thread",
        }),
    )
    .unwrap();
    let tag = e2e::sealed_tag(&key, daemon, 1, "tag.session", &[b"codex", b"thread"]).unwrap();
    sqlx::query("INSERT INTO panes(id,tab_id,structure_json,sealed_content,session_tag,sealed_recovery_cwd,sealed_ai_title)
                 VALUES (?,?,?,?,?,?,?)")
        .bind(agent.to_string()).bind(tab.to_string())
        .bind(r#"{"type":"rootAgent","sessionBound":true}"#).bind(packed_agent.as_str())
        .bind(tag.as_str())
        .bind(seal("pane.recoveryCwd", recovery_cwd.to_str().unwrap()).as_str())
        .bind(seal("identity.aiTitle", stored_markers[3]).as_str())
        .execute(&pool).await.unwrap();
    sqlx::query("UPDATE tabs SET layout_json = ? WHERE id = ?")
        .bind(
            serde_json::json!({"type":"split","axis":"horizontal","ratio":5000,
            "first":{"type":"leaf","paneId":terminal},"second":{"type":"leaf","paneId":agent}})
            .to_string(),
        )
        .bind(tab.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let mutate = |command: serde_json::Value| {
        post("/api/mutations").header("Cookie", &cookie).json(
            &serde_json::json!({"clientId":redeem.device_id,"mutationId":uuid::Uuid::now_v7(),
              "preconditions":[],"command":command}),
        )
    };
    let closed_workspace = stoa_domain::WorkspaceId::new();
    let summary = fixture_closed_summary(daemon, stored_markers[4]);
    let packed_summary = e2e::seal_value(&key, daemon, 1, "closed.summary", &summary).unwrap();
    for command in [
        serde_json::json!({"type":"workspaceRename","workspaceId":workspace,
            "name":seal("workspace.name", stored_markers[0])}),
        serde_json::json!({"type":"tabRename","tabId":tab,"name":seal("tab.name", stored_markers[1])}),
        serde_json::json!({"type":"workspaceCreate","daemonId":daemon,"workspaceId":closed_workspace,
            "tabId":stoa_domain::TabId::new(),"paneId":stoa_domain::PaneId::new(),
            "name":seal("workspace.name", stored_markers[4])}),
        serde_json::json!({"type":"workspaceDelete","workspaceId":closed_workspace,
            "summary":packed_summary,"contexts":{}}),
    ] {
        let action = command["type"].clone();
        let response = mutate(command).send().await.unwrap();
        assert!(
            response.status().is_success(),
            "{action}: {}",
            response.status()
        );
        let receipt: stoa_protocol::MutationReceipt = response.json().await.unwrap();
        assert!(
            matches!(receipt, stoa_protocol::MutationReceipt::Applied { .. }),
            "{receipt:?}"
        );
    }
    for path in ["/api/bootstrap", "/api/closed-items"] {
        let body = browser
            .get(format!("{origin}{path}"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        for marker in stored_markers {
            assert!(!body.contains(marker), "{path}");
        }
    }
    let response = browser
        .get(format!("{origin}/api/daemons/{daemon}/closed-items"))
        .bearer_auth(credential)
        .send()
        .await
        .unwrap();
    let status = response.status();
    let received = response.text().await.unwrap();
    assert!(
        status.is_success(),
        "Host closed items: {status} {received}"
    );
    let received: Vec<stoa_protocol::StoredDaemonClosedItem> =
        serde_json::from_str(&received).unwrap();
    assert_eq!(received.len(), 1);
    assert_eq!(
        e2e::open_value::<stoa_protocol::ClosedItemSummary>(
            &key,
            daemon,
            1,
            "closed.summary",
            &received[0].item.summary,
        )
        .unwrap(),
        summary
    );
    connection.close().await;
    let connection = fixture.connect(origin.parse().unwrap(), credential);
    let ordinary: HostKeyView = browser
        .get(format!("{origin}/api/daemons/{daemon}/key-generations"))
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        ordinary.generations[0].envelope_source,
        Some(stoa_protocol::EnvelopeSource::Pair)
    );
    assert_ne!(
        ordinary.generations[0].envelope.as_deref(),
        Some(generation.envelope.as_str())
    );

    // A Web invite is published to the device before its sealed inviteKey reaches the Daemon.
    // The hello remains pending through that delay and through a later transient lookup error.
    let secret: [u8; 32] = URL_SAFE_NO_PAD
        .decode(vectors["stoa"]["pair"]["secret"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let intended_invite = uuid::Uuid::now_v7();
    let second: stoa_protocol::AccessInvite = post("/api/access/invites")
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&stoa_protocol::AccessInviteRequest {
            intent_id: Some(intended_invite),
            issue_token: Some(stoa_server::crypto::random_token(32)),
            kind: stoa_protocol::AccessInviteKind::Daemon,
            daemon_id: Some(daemon),
            verifier: vectors["stoa"]["pair"]["redeemVerifier"]
                .as_str()
                .unwrap()
                .into(),
            ring_host_ids: None,
            ring: None,
        })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let second: AccessRedeemResult = post("/api/access/redeem")
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&AccessRedeemRequest {
            code: second.code,
            redeem_proof: Some(URL_SAFE_NO_PAD.encode(e2e::redeem_proof(&secret))),
            intent_id: Some(stoa_server::crypto::random_token(32)),
            ..redemption.clone()
        })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let invite_id = second.pairing.unwrap().invite_id;
    let second_path = format!("/api/daemons/{daemon}/pairings/{invite_id}");
    let second_transcript = e2e::PairTranscript {
        invite_id,
        ..transcript
    };
    let second_hello = stoa_protocol::PairHelloRequest {
        intent_id: uuid::Uuid::now_v7(),
        refresh_after: None,
        hello: PairHello {
            invite_id,
            mac_d: URL_SAFE_NO_PAD.encode(second_transcript.mac_device(&e2e::confirm_key(&secret))),
            ..hello.clone()
        },
    };
    post(&second_path)
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&second_hello)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    let pending: Option<PairAccept> = browser
        .get(format!("{origin}{second_path}"))
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .expect("waiting for the invitation key is not a rejection")
        .json()
        .await
        .unwrap();
    assert!(pending.is_none());
    let sealed = e2e::seal_value(
        &key,
        daemon,
        1,
        "rpc.inviteKey",
        &serde_json::json!({
            "inviteId": invite_id,
            "confirmKey": URL_SAFE_NO_PAD.encode(e2e::confirm_key(&secret)),
        }),
    )
    .unwrap();
    fail_key_lookup.store(true, Ordering::Relaxed);
    // Commit without using the immediate forwarder, as when its control queue is full.
    sqlx::query(
        "INSERT INTO host_deliveries (id, daemon_id, device_id, bundle_id, sealed)
         SELECT ?, ?, id, bundle_id, ? FROM access_devices WHERE id = ?",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(daemon.to_string())
    .bind(sealed.as_str())
    .bind(redeem.device_id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let result: Option<PairAccept> = browser
                .get(format!("{origin}{second_path}"))
                .header("Cookie", &cookie)
                .header("X-Stoa-Device", redeem.device_id.to_string())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .expect("a transient KeyRecipients error must not reject the pairing")
                .json()
                .await
                .unwrap();
            if let Some(result) = result {
                assert_eq!(result.invite_id, invite_id);
                assert!(!fail_key_lookup.load(Ordering::Relaxed));
                break;
            }
            assert!(!connection.is_finished());
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the same Daemon retries its pending hello");
    // A cookie holder can add a sibling device. The new device's access does not enroll it for
    // Host keys, even if it supplies the public key of the device that completed the pairing.
    let sibling_invite: stoa_protocol::AccessInvite = post("/api/access/invites")
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&stoa_protocol::AccessInviteRequest {
            intent_id: None,
            issue_token: None,
            kind: stoa_protocol::AccessInviteKind::Device,
            daemon_id: None,
            verifier: vectors["stoa"]["pair"]["redeemVerifier"]
                .as_str()
                .unwrap()
                .into(),
            ring_host_ids: Some(vec![daemon]),
            ring: Some(vectors["stoa"]["pair"]["ring"].as_str().unwrap().to_owned()),
        })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let ring_redemption = AccessRedeemRequest {
        intent_id: Some(URL_SAFE_NO_PAD.encode([0x93; 32])),
        code: sibling_invite.code,
        redeem_proof: Some(
            vectors["stoa"]["pair"]["redeemProof"]
                .as_str()
                .unwrap()
                .to_owned(),
        ),
        encryption_key: Some(hello.encryption_key.clone()),
        device_name: "Sibling".into(),
        remember: true,
        person_name: None,
    };
    let temporary_token = "temporary-before-ring";
    let temporary_id = uuid::Uuid::now_v7();
    sqlx::query("INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, encryption_key)
        SELECT ?, bundle_id, 'Temporary before redeem', 'temporary', ?, encryption_key FROM access_devices WHERE id = ?")
        .bind(temporary_id.to_string())
        .bind(stoa_server::crypto::token_hash(temporary_token))
        .bind(redeem.device_id.to_string())
        .execute(&pool).await.unwrap();
    let temporary_cookie = format!("stoa_session={temporary_token}");
    let sibling_first = post("/api/access/redeem")
        .header("Cookie", &temporary_cookie)
        .header("X-Stoa-Device", temporary_id.to_string())
        .json(&ring_redemption)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let sibling_first_cookie = sibling_first.headers()[reqwest::header::SET_COOKIE].clone();
    let sibling_first: AccessRedeemResult = sibling_first.json().await.unwrap();
    let sibling = post("/api/access/redeem")
        .header("Cookie", &temporary_cookie)
        .header("X-Stoa-Device", temporary_id.to_string())
        .json(&ring_redemption)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(
        sibling.headers()[reqwest::header::SET_COOKIE],
        sibling_first_cookie
    );
    let unrelated = post("/api/access/redeem")
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&ring_redemption)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(
        unrelated.headers()[reqwest::header::SET_COOKIE],
        sibling_first_cookie
    );
    let unrelated: AccessRedeemResult = unrelated.json().await.unwrap();
    assert_eq!(unrelated, sibling_first);
    let sibling_cookie = sibling.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let sibling: AccessRedeemResult = sibling.json().await.unwrap();
    assert_eq!(sibling, sibling_first);
    assert_ne!(sibling.device_id, redeem.device_id);
    assert_eq!(sibling.daemon_ids, vec![daemon]);
    let sibling_keys: HostKeyView = browser
        .get(format!("{origin}/api/daemons/{daemon}/key-generations"))
        .header("Cookie", &sibling_cookie)
        .header("X-Stoa-Device", sibling_first.device_id.to_string())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        sibling_keys
            .generations
            .iter()
            .all(|key| key.envelope.is_none())
    );

    // A valid Host-key proof cannot substitute an encryption key on first introduction.
    let wrong_key = vectors["stoa"]["statement"]["identitySpki"]
        .as_str()
        .unwrap();
    for presented_key in [wrong_key, &hello.encryption_key] {
        let sealed = e2e::seal_value(
            &key,
            daemon,
            1,
            "rpc.introduce",
            &serde_json::json!({
                "deviceId": sibling.device_id,
                "encryptionKey": presented_key,
            }),
        )
        .unwrap();
        post(&format!("/api/daemons/{daemon}/deliveries"))
            .header("Cookie", &sibling_cookie)
            .header("X-Stoa-Device", sibling_first.device_id.to_string())
            .json(&stoa_protocol::HostDeliveryRequest {
                intent_id: uuid::Uuid::now_v7(),
                sealed,
            })
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let queued: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM host_deliveries WHERE daemon_id = ? AND device_id = ?",
                )
                .bind(daemon.to_string())
                .bind(sibling.device_id.to_string())
                .fetch_one(&pool)
                .await
                .unwrap();
                if queued == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("the Daemon handles the introduction");
        let envelope: Option<String> = sqlx::query_scalar(
            "SELECT envelope FROM host_key_envelopes WHERE daemon_id = ? AND device_id = ?",
        )
        .bind(daemon.to_string())
        .bind(sibling.device_id.to_string())
        .fetch_optional(&pool)
        .await
        .unwrap();
        if presented_key == wrong_key {
            assert!(envelope.is_none());
        } else {
            let wire = URL_SAFE_NO_PAD.decode(envelope.unwrap()).unwrap();
            assert_eq!(
                e2e::open_envelope(
                    &private_key,
                    &e2e::envelope_info(daemon, 1, sibling.device_id),
                    &wire,
                )
                .unwrap(),
                key,
            );
        }
    }

    // Search content goes through both real endpoints, with the request ID matching inside
    // the sealed payload. Only the requesting client and the Host can read the search words.
    tokio::time::timeout(Duration::from_secs(4), async {
        while !fixture.status().is_ok_and(|status| status.connected) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("control Ready before sealed RPC");
    let search_canary = "stoa-canary-search-term";
    for kind in [
        stoa_protocol::HostRpcKind::SearchAgents,
        stoa_protocol::HostRpcKind::SearchClosedItems,
    ] {
        let request_id = uuid::Uuid::now_v7();
        let purpose = format!("rpc.{}", kind.name());
        let sealed = e2e::seal_value(
            &key,
            daemon,
            1,
            &purpose,
            &serde_json::json!({
                "query": search_canary, "requestId": request_id,
            }),
        )
        .unwrap();
        let reply: stoa_protocol::HostRpcResult = post(&format!("/api/daemons/{daemon}/rpc"))
            .header("Cookie", &cookie)
            .header("X-Stoa-Device", redeem.device_id.to_string())
            .json(&stoa_protocol::HostRpcRequest {
                request_id,
                kind,
                pane_id: None,
                sealed,
            })
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(reply.request_id, request_id);
        let decoded: serde_json::Value =
            e2e::open_value(&key, daemon, 1, &format!("{purpose}.result"), &reply.sealed).unwrap();
        assert_eq!(decoded["requestId"], request_id.to_string());
        assert!(decoded["result"].is_object(), "{}: {decoded}", kind.name());
        assert!(!reply.sealed.as_str().contains(search_canary));
    }
    let conversation_canary = "stoa-canary-conversation-message";
    let request_id = uuid::Uuid::now_v7();
    let sealed = e2e::seal_value(
        &key,
        daemon,
        1,
        "rpc.conversation",
        &serde_json::json!({"requestId":request_id,"action":{
            "type":"send","text":conversation_canary,
            "agent":{"provider":"unavailable-fixture-provider","effort":"low"}
        }}),
    )
    .unwrap();
    let response: stoa_protocol::HostRpcResult = post(&format!("/api/daemons/{daemon}/rpc"))
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&stoa_protocol::HostRpcRequest {
            request_id,
            kind: stoa_protocol::HostRpcKind::Conversation,
            pane_id: None,
            sealed,
        })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let response: serde_json::Value =
        e2e::open_value(&key, daemon, 1, "rpc.conversation.result", &response.sealed).unwrap();
    assert_eq!(response["requestId"], request_id.to_string());
    assert!(
        response["error"].is_string(),
        "the unavailable fixture provider must refuse the send"
    );
    let terminal_canaries = terminal_traffic_keeps_content_on_its_endpoints(
        address, &origin, &cookie, daemon, terminal, &key,
    )
    .await;
    let agent_canaries = agent_traffic_keeps_content_on_its_endpoints(
        address, &origin, &cookie, daemon, agent, &key, &fixture, &pool, &url,
    )
    .await;
    let guest_path = guest_file_path_is_sealed_over_the_server(
        address,
        &origin,
        &cookie,
        redeem.device_id,
        daemon,
        agent,
        &key,
    )
    .await;
    let mut markers = vec![
        search_canary.to_owned(),
        conversation_canary.to_owned(),
        guest_path.to_owned(),
    ];
    markers.extend(stored_markers.map(str::to_owned));
    markers.extend(terminal_canaries.map(str::to_owned));
    markers.extend(agent_canaries);
    tokio::task::spawn_blocking(move || telemetry.shutdown())
        .await
        .unwrap();
    {
        let exports = exports.lock().unwrap();
        assert!(
            !exports.is_empty(),
            "the OTLP relay must deliver at least one export"
        );
        for (headers, body) in exports.iter() {
            use std::io::Read;
            let mut decoded = Vec::new();
            let bytes = match headers
                .get("content-encoding")
                .map(|value| value.as_bytes())
            {
                None | Some(b"identity") => body.as_ref(),
                Some(b"gzip") => {
                    flate2::read::GzDecoder::new(body.as_ref())
                        .read_to_end(&mut decoded)
                        .unwrap();
                    decoded.as_slice()
                }
                Some(other) => panic!("unexpected OTLP encoding: {other:?}"),
            };
            for marker in &markers {
                assert!(
                    !bytes
                        .windows(marker.len())
                        .any(|window| window == marker.as_bytes())
                );
            }
        }
    }
    for marker in &markers {
        assert!(
            http_log
                .lock()
                .unwrap()
                .iter()
                .all(|line| !line.contains(marker))
        );
    }
    for file in ["pair-server.db", "pair-server.db-wal", "server-canary.log"] {
        let bytes = std::fs::read(paths.state_dir.join(file)).unwrap();
        for marker in &markers {
            assert!(
                !bytes
                    .windows(marker.len())
                    .any(|window| window == marker.as_bytes()),
                "{file}"
            );
        }
    }

    let key_file = paths.config_dir.join("host-keys.json");
    assert_eq!(
        key_file.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
    connection.close().await;

    // The cookie holder can choose a verifier, but redeem cannot overwrite the enrolled key.
    let attack_invite: stoa_protocol::AccessInvite = post("/api/access/invites")
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&stoa_protocol::AccessInviteRequest {
            intent_id: Some(uuid::Uuid::now_v7()),
            issue_token: Some(stoa_server::crypto::random_token(32)),
            kind: stoa_protocol::AccessInviteKind::Daemon,
            daemon_id: Some(daemon),
            verifier: vectors["stoa"]["pair"]["redeemVerifier"]
                .as_str()
                .unwrap()
                .into(),
            ring_host_ids: None,
            ring: None,
        })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let substituted = vectors["stoa"]["statement"]["identitySpki"]
        .as_str()
        .unwrap();
    let attack = post("/api/access/redeem")
        .header("Cookie", &cookie)
        .header("X-Stoa-Device", redeem.device_id.to_string())
        .json(&AccessRedeemRequest {
            intent_id: Some(stoa_server::crypto::random_token(32)),
            code: attack_invite.code,
            redeem_proof: Some(
                vectors["stoa"]["pair"]["redeemProof"]
                    .as_str()
                    .unwrap()
                    .into(),
            ),
            encryption_key: Some(substituted.into()),
            device_name: "Substitution attempt".into(),
            remember: true,
            person_name: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(attack.status(), reqwest::StatusCode::CONFLICT);
    let recorded: String =
        sqlx::query_scalar("SELECT encryption_key FROM access_devices WHERE id = ?")
            .bind(redeem.device_id.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(recorded, hello.encryption_key);
    assert!(
        sqlx::query("UPDATE access_devices SET encryption_key = ? WHERE id = ?")
            .bind(substituted)
            .bind(redeem.device_id.to_string())
            .execute(&pool)
            .await
            .is_err()
    );
    let republish = fixture.connect(origin.parse().unwrap(), credential);
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let current: String = sqlx::query_scalar(
                "SELECT envelope FROM host_key_envelopes WHERE daemon_id = ? AND device_id = ? AND generation = 1",
            ).bind(daemon.to_string()).bind(redeem.device_id.to_string()).fetch_one(&pool).await.unwrap();
            if current != generation.envelope {
                let bytes = URL_SAFE_NO_PAD.decode(current).unwrap();
                assert_eq!(e2e::open_envelope(
                    &private_key, &e2e::envelope_info(daemon, 1, redeem.device_id), &bytes,
                ).unwrap(), key);
                break;
            }
            assert!(!republish.is_finished());
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }).await.expect("the Host republishes to its enrolled public key");
    republish.close().await;

    std::fs::remove_file(&key_file).unwrap();
    let missing = fixture.connect(origin.parse().unwrap(), credential);
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let view: HostKeyView = browser
                .get(format!("{origin}/api/daemons/{daemon}/key-generations"))
                .header("Cookie", &cookie)
                .header("X-Stoa-Device", redeem.device_id.to_string())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if view.keys_missing {
                assert_eq!(
                    view.identity_key.as_deref(),
                    Some(accepted.identity_key.as_str())
                );
                assert!(!key_file.exists());
                break;
            }
            assert!(!missing.is_finished());
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("the Daemon reports that its Host keys are missing");
    missing.close().await;
    fixture.stop().await;
}

#[cfg(unix)]
async fn terminal_traffic_keeps_content_on_its_endpoints(
    address: std::net::SocketAddr,
    origin: &str,
    cookie: &str,
    daemon: stoa_domain::DaemonId,
    pane: stoa_domain::PaneId,
    key: &stoa_daemon::e2e::Key,
) -> [&'static str; 2] {
    use futures_util::{SinkExt, StreamExt};
    use stoa_daemon::e2e::{
        StreamContext, StreamDirection, StreamKeyRef, StreamKind, StreamOpener, StreamSealer,
    };
    use stoa_protocol::{TerminalFrame, TerminalFrameKind};
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{Message, client::IntoClientRequest},
    };

    const INPUT: &str = "stoa-canary-terminal-input";
    const OUTPUT: &str = "stoa-canary-terminal-output";
    let mut request = format!(
        "ws://{address}/ws/terminals?protocol={}",
        stoa_protocol::PROTOCOL_MAJOR
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let mut socket = connect_async(request).await.unwrap().0;
    let mut attach = TerminalFrame::new(TerminalFrameKind::Attach, pane);
    attach.attachment_id = uuid::Uuid::now_v7();
    attach.rows = 25;
    attach.cols = 100;
    let client_salt = [77_u8; 16];
    attach.payload = [client_salt.as_slice(), &1u32.to_be_bytes()].concat();
    socket
        .send(Message::Binary(attach.encode().unwrap().into()))
        .await
        .unwrap();

    let mut read = None::<StreamOpener>;
    let mut write = None::<StreamSealer>;
    let mut seen = Vec::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while let Some(message) = socket.next().await {
            let Message::Binary(wire) = message.unwrap() else {
                continue;
            };
            for marker in [INPUT, OUTPUT] {
                assert!(
                    !wire
                        .windows(marker.len())
                        .any(|window| window == marker.as_bytes())
                );
            }
            let frame = TerminalFrame::decode(&wire).unwrap();
            assert_eq!(frame.attachment_id, attach.attachment_id);
            if frame.kind == TerminalFrameKind::Attached {
                let context = StreamContext {
                    kind: StreamKind::Terminal,
                    pane_id: pane,
                    attachment_id: attach.attachment_id,
                    key_ref: StreamKeyRef::Host {
                        daemon_id: daemon,
                        generation: 1,
                    },
                    client_salt,
                    host_salt: frame.payload.as_slice().try_into().unwrap(),
                };
                read = Some(StreamOpener::new(&context.key(key, StreamDirection::Down)));
                write = Some(StreamSealer::new(&context.key(key, StreamDirection::Up)));
                continue;
            }
            assert!(frame.sealed);
            let plaintext = read
                .as_mut()
                .expect("keyed terminal")
                .open(&frame.header(), &frame.payload)
                .unwrap();
            if frame.kind == TerminalFrameKind::SnapshotEnd {
                let mut input = TerminalFrame::new(TerminalFrameKind::Input, pane);
                input.attachment_id = attach.attachment_id;
                input.generation_id = frame.generation_id;
                input.operation_id = uuid::Uuid::now_v7();
                input.sealed = true;
                let command = format!("printf '%s-%s\\n' stoa-canary-terminal output #{INPUT}\n");
                input.payload = write
                    .as_mut()
                    .unwrap()
                    .seal(&input.header(), command.as_bytes())
                    .unwrap();
                let wire = input.encode().unwrap();
                assert!(
                    !wire
                        .windows(INPUT.len())
                        .any(|window| window == INPUT.as_bytes())
                );
                socket.send(Message::Binary(wire.into())).await.unwrap();
            }
            if frame.kind == TerminalFrameKind::Output {
                seen.extend_from_slice(&plaintext);
                if seen
                    .windows(OUTPUT.len())
                    .any(|window| window == OUTPUT.as_bytes())
                {
                    return;
                }
            }
        }
        panic!("Terminal relay closed before delivering output");
    })
    .await
    .expect("real PTY returned its encrypted output");
    [INPUT, OUTPUT]
}

#[cfg(unix)]
#[expect(clippy::too_many_arguments)]
async fn agent_traffic_keeps_content_on_its_endpoints(
    address: std::net::SocketAddr,
    origin: &str,
    cookie: &str,
    daemon: stoa_domain::DaemonId,
    pane: stoa_domain::PaneId,
    key: &stoa_daemon::e2e::Key,
    fixture: &stoa_daemon::runtime::test_support::HostedDaemon,
    pool: &sqlx::SqlitePool,
    invite: &reqwest::Url,
) -> Vec<String> {
    use futures_util::{SinkExt, StreamExt};
    use stoa_daemon::e2e;
    use stoa_protocol::{AgentKeyAgreement, AgentRelayMessage, AgentWireClient};
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{Message, client::IntoClientRequest},
    };
    use uuid::Uuid;

    let attachment = Uuid::now_v7();
    let mut request = format!(
        "ws://{address}/ws/agents?protocol={}",
        stoa_protocol::PROTOCOL_MAJOR
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let mut socket = connect_async(request).await.unwrap().0;
    let client_salt = [34_u8; 16];
    let attach = AgentWireClient::Attach {
        pane_id: pane,
        attachment_id: attachment,
        client_salt: URL_SAFE_NO_PAD.encode(client_salt),
        g: Some(1),
        share: None,
        language: None,
    };
    socket
        .send(Message::Text(
            serde_json::to_string(&attach).unwrap().into(),
        ))
        .await
        .unwrap();
    let host_salt = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while let Some(message) = socket.next().await {
            let Message::Text(text) = message.unwrap() else {
                continue;
            };
            let Ok(AgentRelayMessage::Event { text, .. }) = serde_json::from_str(&text) else {
                continue;
            };
            if let Ok(AgentKeyAgreement::Keyed { host_salt, .. }) = serde_json::from_str(&text) {
                return URL_SAFE_NO_PAD
                    .decode(host_salt)
                    .unwrap()
                    .try_into()
                    .unwrap();
            }
        }
        panic!("Agent relay closed before key agreement");
    })
    .await
    .unwrap();
    let context = e2e::StreamContext {
        kind: e2e::StreamKind::Agent,
        pane_id: pane,
        attachment_id: attachment,
        key_ref: e2e::StreamKeyRef::Host {
            daemon_id: daemon,
            generation: 1,
        },
        client_salt,
        host_salt,
    };
    let clear = serde_json::json!({"type":"attach","paneId":pane,"attachmentId":attachment,
        "afterSequence":0,"streamEpoch":null});
    let mut write = e2e::StreamSealer::new(&context.key(key, e2e::StreamDirection::Up));
    let sealed = write
        .seal(
            &e2e::agent_aad(pane, attachment, "command"),
            &serde_json::to_vec(&clear).unwrap(),
        )
        .unwrap();
    let command = AgentWireClient::Command {
        pane_id: pane,
        attachment_id: attachment,
        operation_id: None,
        sequence: None,
        sealed: URL_SAFE_NO_PAD.encode(sealed),
    };
    socket
        .send(Message::Text(
            serde_json::to_string(&command).unwrap().into(),
        ))
        .await
        .unwrap();

    let dialogue = "stoa-canary-agent-dialogue";
    let preview = "stoa-canary-notification-preview";
    let share_secret = URL_SAFE_NO_PAD.encode([29_u8; 32]);
    let share = format!("{origin}/s/disposable#{share_secret}");
    let text = format!("{dialogue} {invite} {share}");
    let markers = vec![
        dialogue.to_owned(),
        preview.to_owned(),
        invite.fragment().unwrap().to_owned(),
        share_secret,
    ];
    let epoch = Uuid::now_v7();
    fixture.emit_agent_event(
        serde_json::from_value(serde_json::json!({
            "type":"provider", "paneId":pane, "streamEpoch":epoch, "runtimeSequence":120,
            "envelope":{"type":"assistantText","text":text},
        }))
        .unwrap(),
    );
    fixture.emit_agent_event(
        serde_json::from_value(serde_json::json!({
            "type":"attention","paneId":pane,"streamEpoch":epoch,"runtimeSequence":121,
            "reason":"response","requestId":"notice-canary","timestamp":"2026-01-01T00:00:00Z",
            "preview":preview,
        }))
        .unwrap(),
    );

    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while let Some(message) = socket.next().await {
            let Message::Text(wire) = message.unwrap() else {
                continue;
            };
            for marker in &markers {
                assert!(!wire.contains(marker));
            }
            let Ok(AgentRelayMessage::Event { text: wire, .. }) = serde_json::from_str(&wire)
            else {
                continue;
            };
            let envelope: serde_json::Value = serde_json::from_str(&wire).unwrap();
            if envelope["type"] != "provider" || envelope.get("attachmentId").is_some() {
                continue;
            }
            let Some(value) = envelope["sealed"].as_str() else {
                continue;
            };
            let sealed = value.to_owned().try_into().unwrap();
            let decoded: serde_json::Value =
                e2e::open_value(key, daemon, 1, "runtime.provider", &sealed).unwrap();
            if decoded["envelope"]["text"] == text {
                return;
            }
        }
        panic!("Agent relay closed before delivering the protected dialogue");
    })
    .await
    .unwrap();
    let notice = tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let value: Option<String> = sqlx::query_scalar(
                "SELECT sealed FROM agent_notification_contents
                WHERE pane_id = ? AND event_key = 'response:notice-canary' AND recipient = 'host'",
            )
            .bind(pane.to_string())
            .fetch_optional(pool)
            .await
            .unwrap();
            if let Some(value) = value {
                break value;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let sealed = notice.try_into().unwrap();
    let decoded: serde_json::Value = e2e::open_value(key, daemon, 1, "notice", &sealed).unwrap();
    assert!(decoded["body"].as_str().unwrap().starts_with(preview));
    assert_eq!(decoded["workspace"], SEALED_STORAGE_MARKERS[0]);
    assert_eq!(decoded["tab"], SEALED_STORAGE_MARKERS[1]);
    assert!(
        decoded["title"]
            .as_str()
            .unwrap()
            .contains(SEALED_STORAGE_MARKERS[3])
    );
    // A newly forked layout has no sealed display metadata until somebody names it.
    // The notification must get the same fallback labels as the Web projection.
    sqlx::query(
        "UPDATE workspaces SET forked = 1, sealed_name = NULL, sealed_manual_title = NULL,
             sealed_ai_title = NULL WHERE id = (
                 SELECT t.workspace_id FROM tabs t JOIN panes p ON p.tab_id = t.id WHERE p.id = ?)",
    )
    .bind(pane.to_string())
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE tabs SET forked = 1, sealed_name = NULL, sealed_manual_title = NULL,
             sealed_ai_title = NULL WHERE id = (SELECT tab_id FROM panes WHERE id = ?)",
    )
    .bind(pane.to_string())
    .execute(pool)
    .await
    .unwrap();
    fixture.emit_agent_event(
        serde_json::from_value(serde_json::json!({
            "type":"attention","paneId":pane,"streamEpoch":epoch,"runtimeSequence":122,
            "reason":"finished","turnId":"fork-finished","timestamp":"2026-01-01T00:00:01Z",
        }))
        .unwrap(),
    );
    let fork_notice = tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let value: Option<String> = sqlx::query_scalar(
                "SELECT sealed FROM agent_notification_contents
                 WHERE pane_id = ? AND event_key = 'fork-finished' AND recipient = 'host'",
            )
            .bind(pane.to_string())
            .fetch_optional(pool)
            .await
            .unwrap();
            if let Some(value) = value {
                break value.try_into().unwrap();
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let fork: serde_json::Value = e2e::open_value(key, daemon, 1, "notice", &fork_notice).unwrap();
    assert_eq!(fork["workspace"], "Fork");
    assert_eq!(fork["tab"], "Fork");
    assert!(fork["body"].as_str().unwrap().contains("\nFork"));
    markers
}

#[cfg(unix)]
async fn guest_file_path_is_sealed_over_the_server(
    address: std::net::SocketAddr,
    origin: &str,
    member: &str,
    member_device: uuid::Uuid,
    daemon: stoa_domain::DaemonId,
    pane: stoa_domain::PaneId,
    key: &stoa_daemon::e2e::Key,
) -> &'static str {
    use futures_util::{SinkExt, StreamExt};
    use stoa_daemon::e2e;
    use stoa_protocol::{AgentAdmission, AgentKeyAgreement, AgentRelayMessage, AgentWireClient};
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{Message, client::IntoClientRequest},
    };
    use uuid::Uuid;

    let path = "stoa-canary-guest-file-path.txt";
    let browser = reqwest::Client::new();
    let post = |path: &str| {
        browser
            .post(format!("{origin}{path}"))
            .header("Origin", origin)
            .header("X-Stoa-Protocol", stoa_protocol::PROTOCOL_MAJOR)
    };
    let share: stoa_protocol::PaneShareCreated = post(&format!("/api/panes/{pane}/shares"))
        .header("Cookie", member)
        .header("X-Stoa-Device", member_device.to_string())
        .json(&serde_json::json!({
            "intentId":Uuid::now_v7(),"issueProof":stoa_server::crypto::random_token(32),
            "mode":"write","lifetime":"hour",
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let share_id = share.share.id;
    let root = [17_u8; 32];
    let sealed = e2e::seal_value(
        key,
        daemon,
        1,
        "rpc.shareKey",
        &serde_json::json!({"keyShareId":share_id,"key":URL_SAFE_NO_PAD.encode(root)}),
    )
    .unwrap();
    post(&format!("/api/daemons/{daemon}/deliveries"))
        .header("Cookie", member)
        .header("X-Stoa-Device", member_device.to_string())
        .json(&serde_json::json!({"intentId":Uuid::now_v7(),"sealed":sealed}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let url = reqwest::Url::parse(&share.url).unwrap();
    let token = url.path().strip_prefix("/s/").unwrap();
    let opened = post("/api/shares/open")
        .json(&serde_json::json!({"token":token,"guestName":"Guest"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let cookie = opened.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();

    let mut request = format!(
        "ws://{address}/ws/shares/{share_id}/agents?protocol={}",
        stoa_protocol::PROTOCOL_MAJOR
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let mut socket = connect_async(request).await.unwrap().0;
    let attachment = Uuid::now_v7();
    let client_salt = [36_u8; 16];
    let offer = AgentWireClient::Attach {
        pane_id: pane,
        attachment_id: attachment,
        client_salt: URL_SAFE_NO_PAD.encode(client_salt),
        g: None,
        share: None,
        language: None,
    };
    let offer = serde_json::to_string(&offer).unwrap();
    let next_message = async |socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >| {
        loop {
            let Message::Text(wire) = socket.next().await.expect("guest relay message").unwrap()
            else {
                continue;
            };
            assert!(!wire.contains(path));
            if let Ok(AgentRelayMessage::Event { text, .. }) = serde_json::from_str(&wire) {
                return text;
            }
        }
    };
    let host_salt = tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            socket
                .send(Message::Text(offer.clone().into()))
                .await
                .unwrap();
            let message = next_message(&mut socket).await;
            if let Ok(AgentKeyAgreement::Keyed { host_salt, .. }) = serde_json::from_str(&message) {
                return URL_SAFE_NO_PAD
                    .decode(host_salt)
                    .unwrap()
                    .try_into()
                    .unwrap();
            }
            assert!(matches!(
                serde_json::from_str::<AgentAdmission>(&message),
                Ok(AgentAdmission::Error {
                    code: stoa_protocol::RelayAdmissionError::KeysMissing,
                    ..
                })
            ));
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the guest attaches with the delivered share key");
    let context = e2e::StreamContext {
        kind: e2e::StreamKind::Agent,
        pane_id: pane,
        attachment_id: attachment,
        key_ref: e2e::StreamKeyRef::Share {
            key_share_id: share_id,
        },
        client_salt,
        host_salt,
    };
    let mut seal = e2e::StreamSealer::new(&context.key(&root, e2e::StreamDirection::Up));
    let operation = Uuid::now_v7();
    for (clear, operation_id, sequence) in [
        (
            serde_json::json!({"type":"attach","paneId":pane,"attachmentId":attachment,"afterSequence":0,"streamEpoch":null}),
            None,
            None,
        ),
        (
            serde_json::json!({"type":"providerAction","paneId":pane,"attachmentId":attachment,"operationId":operation,"sequence":1,
            "action":{"type":"provider","method":"protocol","args":[{"type":"file_explorer_request","requestId":"guest-file",
                "cwd":"/fixture","path":path,"mode":"file"}]}}),
            Some(operation),
            Some("1".to_owned()),
        ),
    ] {
        let sealed = seal
            .seal(
                &e2e::agent_aad(pane, attachment, "command"),
                &serde_json::to_vec(&clear).unwrap(),
            )
            .unwrap();
        let command = AgentWireClient::Command {
            pane_id: pane,
            attachment_id: attachment,
            operation_id,
            sequence,
            sealed: URL_SAFE_NO_PAD.encode(sealed),
        };
        let wire = serde_json::to_string(&command).unwrap();
        assert!(!wire.contains(path));
        socket.send(Message::Text(wire.into())).await.unwrap();
    }
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let text = next_message(&mut socket).await;
            let envelope: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert!(envelope.get("streamEpoch").is_none());
            assert!(envelope.get("runtimeSequence").is_none());
            if envelope["type"] == "commandReceipt"
                && envelope["operationId"] == operation.to_string()
            {
                assert_eq!(envelope["accepted"], true);
                return;
            }
        }
    })
    .await
    .expect("the real Daemon handles the encrypted guest file request");
    path
}

#[tokio::test]
async fn sealed_workspace_names_and_closed_items_survive_the_cleanup_schema() {
    use stoa_domain::{DaemonId, PaneId, TabId, WorkspaceId};
    use stoa_protocol::{MutationReceipt, StoredBootstrap};

    let directory = TempDir::new();
    let database = directory.path().join("server.db");
    let database_url = format!("sqlite://{}", database.display());
    let pool = stoa_server::db::connect(&database_url).await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let config = ServeConfig {
        listen: address,
        database_url,
        public_url: origin.clone(),
        browser_base: None,
        web_root: directory.path().to_owned(),
        host_registration: stoa_server::config::HostRegistration::Open,
        push_token_key: None,
        fcm_service_account: None,
        push_relay_url: None,
        push_relay_service: false,
        release_dir: directory.path().join("releases"),
        releases_url: None,
        daemon_auto_update: true,
        otlp_endpoint: None,
        otlp_authorization: None,
    }
    .validate()
    .unwrap();
    let app = stoa_server::router(AppState::new(pool.clone(), config));
    let _server = stoa_transport::AbortTask(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));
    let host = DaemonId::new();
    let workspace = WorkspaceId::new();
    let tab = TabId::new();
    let pane = PaneId::new();
    let bundle = uuid::Uuid::new_v4();
    let token = "cleanup-test-cookie";
    let cookie = format!("stoa_session={token}");
    sqlx::query("INSERT INTO daemons(id) VALUES (?)")
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO host_key_generations (daemon_id,generation,removal_revision,previous_active,commitment,signature,state)
                 VALUES (?,1,0,0,'fixture','fixture','active')")
        .bind(host.to_string()).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO access_bundles(id) VALUES (?)")
        .bind(bundle.to_string())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO access_grants(bundle_id,daemon_id) VALUES (?, ?)")
        .bind(bundle.to_string())
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO access_devices(id,bundle_id,name,kind,token_hash,encryption_key)
                 VALUES (?, ?, 'fixture device','device',?,'key')",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(bundle.to_string())
    .bind(stoa_server::crypto::token_hash(token))
    .execute(&pool)
    .await
    .unwrap();

    let browser = reqwest::Client::new();
    let command = |mutation: uuid::Uuid, command: serde_json::Value| {
        browser.post(format!("{origin}/api/mutations"))
            .header("Cookie", &cookie).header("Origin", &origin).header("X-Stoa-Protocol", stoa_protocol::PROTOCOL_MAJOR)
            .json(&serde_json::json!({"clientId":bundle,"mutationId":mutation,"preconditions":[],"command":command}))
    };
    let salt = [61; 32];
    let name = "cleanup-manual-workspace-canary";
    let packed = stoa_daemon::e2e::seal_value(&salt, host, 1, "workspace.name", &name).unwrap();
    let close = uuid::Uuid::new_v4();
    let summary = stoa_daemon::e2e::seal_value(
        &salt,
        host,
        1,
        "closed.summary",
        &fixture_closed_summary(host, name),
    )
    .unwrap();
    for (id, operation) in [
        (
            uuid::Uuid::new_v4(),
            serde_json::json!({"type":"workspaceCreate","daemonId":host,"workspaceId":workspace,"tabId":tab,"paneId":pane,"name":packed}),
        ),
        (
            close,
            serde_json::json!({"type":"workspaceDelete","workspaceId":workspace,"summary":summary,"contexts":{}}),
        ),
        (
            uuid::Uuid::new_v4(),
            serde_json::json!({"type":"closedItemRestore","closedItemId":close}),
        ),
    ] {
        let result: MutationReceipt = command(id, operation)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(matches!(result, MutationReceipt::Applied { .. }));
    }
    let response = browser
        .get(format!("{origin}/api/bootstrap"))
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!response.contains(name));
    let snapshot: StoredBootstrap = serde_json::from_str(&response).unwrap();
    let actual = snapshot.workspaces[0].name.as_ref().unwrap();
    assert_eq!(
        stoa_daemon::e2e::open_value::<String>(&salt, host, 1, "workspace.name", actual).unwrap(),
        name
    );
    assert_ne!(snapshot.workspaces[0].id, workspace);
    for file in [database, directory.path().join("server.db-wal")] {
        let bytes = std::fs::read(file).unwrap();
        assert!(
            !bytes
                .windows(name.len())
                .any(|window| window == name.as_bytes())
        );
    }
}

fn fixture_closed_summary(
    daemon_id: stoa_domain::DaemonId,
    name: &str,
) -> stoa_protocol::ClosedItemSummary {
    stoa_protocol::ClosedItemSummary {
        id: String::new(),
        daemon_id,
        kind: stoa_protocol::ClosedItemKind::Workspace,
        name: name.to_owned(),
        workspace_name: name.to_owned(),
        host_name: None,
        tab_name: None,
        tab_count: 1,
        pane_count: 1,
        pane: None,
        description: None,
        parts: Vec::new(),
        paths: Vec::new(),
        closed_at: String::new(),
    }
}
