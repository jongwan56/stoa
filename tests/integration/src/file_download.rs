//! A Host file download from the Daemon's session through the real Server to an HTTP client.
use std::sync::Arc;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use stoa_daemon::e2e::{Key, RecordContext};

use stoa_daemon::{
    config::DaemonConfig,
    runtime::test_support::{FileDownloads, open_download_session, open_file_session},
};
use stoa_protocol::{DaemonConnectionStatus, DaemonServerMessage, FILE_DOWNLOAD_CHUNK_BYTES};
use uuid::Uuid;

use super::TempDir;

#[tokio::test]
async fn the_real_server_streams_a_session_to_an_http_client_and_resumes_it() {
    let directory = TempDir::new();
    let path = directory.path().join("clip.bin");
    let content: Vec<u8> = (0..(FILE_DOWNLOAD_CHUNK_BYTES * 3 + 5))
        .map(|index| (index % 249) as u8)
        .collect();
    std::fs::write(&path, &content).unwrap();
    let pool = stoa_server::db::connect(&format!(
        "sqlite://{}",
        directory.path().join("server.db").display()
    ))
    .await
    .unwrap();
    let daemon = stoa_domain::DaemonId::new();
    sqlx::query("INSERT INTO daemons(id,credential_hash) VALUES (?,?)")
        .bind(daemon.to_string())
        .bind(stoa_server::crypto::token_hash("fixture-secret"))
        .execute(&pool)
        .await
        .unwrap();
    let bundle = Uuid::now_v7().to_string();
    sqlx::query("INSERT INTO access_bundles(id) VALUES (?)")
        .bind(&bundle)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO access_devices(id,bundle_id,name,kind,token_hash,encryption_key) VALUES (?,?,'Browser','device',?,'key')")
        .bind(Uuid::now_v7().to_string())
        .bind(&bundle)
        .bind(stoa_server::crypto::token_hash("device"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO access_grants(bundle_id,daemon_id) VALUES (?,?)")
        .bind(&bundle)
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = stoa_server::AppState::new(
        pool,
        stoa_server::config::ServeConfig {
            listen: address,
            database_url: String::new(),
            public_url: format!("http://{address}"),
            browser_base: None,
            web_root: directory.path().to_owned(),
            host_registration: stoa_server::config::HostRegistration::Open,
            push_token_key: None,
            fcm_service_account: None,
            push_relay_url: None,
            push_relay_service: false,
            // No release files: this Server offers no downloads and starts no Daemon upgrades.
            release_dir: directory.path().join("releases"),
            releases_url: None,
            daemon_auto_update: true,
            otlp_endpoint: None,
            otlp_authorization: None,
        }
        .validate()
        .unwrap(),
    );
    let runtime_id = Uuid::now_v7();
    let (_, mut commands, _) = server
        .hub
        .register_daemon_control(daemon, runtime_id, None, DaemonConnectionStatus::Online)
        .await;
    let app = stoa_server::router(server.clone());
    let _serve = stoa_transport::AbortTask(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));
    let downloads = Arc::new(FileDownloads::default());
    let session = open_download_session(&downloads, &path, "clip.bin", "application/octet-stream")
        .await
        .unwrap();
    let config = DaemonConfig {
        server_url: format!("http://{address}").parse().unwrap(),
        daemon_id: daemon,
    };
    // The control socket's part: each request starts one stream.
    let streams = downloads.clone();
    let _control = stoa_transport::AbortTask(tokio::spawn(async move {
        while let Some(DaemonServerMessage::OpenFileDownload {
            request_id,
            session_id,
            range,
        }) = commands.recv().await
        {
            tokio::spawn(streams.clone().serve(
                config.clone(),
                "fixture-secret".into(),
                runtime_id,
                request_id,
                session_id,
                range,
            ));
        }
    }));
    let url = format!("http://{address}/api/daemons/{daemon}/downloads/{session}");
    let get = || {
        reqwest::Client::new()
            .get(&url)
            .header("cookie", "stoa_session=device")
    };
    let response = get().send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers()["content-length"],
        content.len().to_string().as_str()
    );
    assert!(
        response.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .contains("clip.bin")
    );
    assert_eq!(response.bytes().await.unwrap(), content);
    let response = get().header("range", "bytes=-100").send().await.unwrap();
    assert_eq!(response.status(), 206);
    assert_eq!(
        response.bytes().await.unwrap(),
        content[content.len() - 100..]
    );
    // A screen preview of the same file uses opaque metadata and a new record salt per read.
    let canary = "stoa-canary-preview-file";
    let preview = open_file_session(
        &downloads,
        &path,
        &format!("{canary}.png"),
        "image/png",
        true,
    )
    .await
    .unwrap();
    let preview_id: Uuid = serde_json::from_value(preview["sessionId"].clone()).unwrap();
    let key: Key = URL_SAFE_NO_PAD
        .decode(preview["previewKey"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let preview_url = format!("http://{address}/api/daemons/{daemon}/downloads/{preview_id}");
    let block = 64 * 1024 + 32;
    let get_preview = |range: String| {
        reqwest::Client::new()
            .get(&preview_url)
            .header("cookie", "stoa_session=device")
            .header("range", range)
            .send()
    };
    assert_eq!(get_preview("bytes=1-2".into()).await.unwrap().status(), 416);
    let mut salts = Vec::new();
    for _ in 0..2 {
        let response = get_preview(format!("bytes=0-{}", block - 1)).await.unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        assert!(response.headers().get("content-disposition").is_none());
        assert_eq!(
            response.headers()["etag"],
            format!("\"{preview_id}\"").as_str()
        );
        assert!(!format!("{:?}", response.headers()).contains(canary));
        let record = response.bytes().await.unwrap();
        assert_eq!(record.len(), block);
        salts.push(record[..16].to_vec());
        let context = RecordContext {
            session_id: preview_id,
            index: 0,
            plain_size: content.len() as u64,
        };
        assert_eq!(context.open(&key, &record).unwrap(), content[..64 * 1024]);
    }
    assert_ne!(salts[0], salts[1]);
    for file in ["server.db", "server.db-wal"] {
        let bytes = std::fs::read(directory.path().join(file)).unwrap();
        assert!(
            !bytes
                .windows(canary.len())
                .any(|window| window == canary.as_bytes()),
            "{file}"
        );
    }
    std::fs::write(&path, b"replaced").unwrap();
    assert_eq!(get().send().await.unwrap().status(), 410);
    assert_eq!(get().send().await.unwrap().status(), 404);
}
