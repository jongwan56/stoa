//! What the Server's tests share: a migrated database, a durable Hub and the app state over it,
//! fixtures for Hosts, Workspaces and devices, and HTTP and WebSocket helpers.
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, header},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Serialize, de::DeserializeOwned};
use sqlx::SqlitePool;
use stoa_domain::{ClientId, DaemonId, GlobalSequence, MutationId, PaneId, TabId, WorkspaceId};
use stoa_protocol::{ClientMessage, MutationReceipt, MutationRequest, ServerMessage, VersionRange};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use url::Url;
use uuid::Uuid;

use crate::{AppState, ValidatedConfig, hub::Hub};

/// The Origin and public URL of the Server most tests run.
pub(crate) const ORIGIN: &str = "https://stoa.example.com";

pub(crate) const INVITE_PROOF: &str = "A-qqAQ0Rp9NNLlVbxr2LNtHqrSWLBFFQPfWeA_2OxMU";
pub(crate) const INVITE_VERIFIER: &str = "RHyk1W8AD7di94tSG89wiR-kYVRqaGUlideLfJnBHRw";
pub(crate) const DEVICE_KEY: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEOtOGGpViE5JRa7WT7wVYPtLlhm9ctiYKMBcjf9ibkK_Qlhx-NwdaZ5GjnGH1YpWwK20mVnthXmCqQe4cjoM4jQ";
pub(crate) const DEVICE_RING: &str = "LExPTVzwZL9v34s6WW6tPoPfKe3lV2qgnGmGOmKozghCHVg2dSQ";

/// `PROTOCOL_MAJOR` as the protocol marker browser input carries.
pub(crate) const TEST_PROTOCOL: &str = "4";

pub(crate) type WebSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// The fixture HTTP client supplies its known device alongside the cookie. Tests of
/// the device binding itself use the production router with explicit headers.
pub(crate) fn router(state: AppState) -> Router {
    let fixture = (state.pool.clone(), state.config.session_cookie());
    crate::router(state).layer(axum::middleware::from_fn_with_state(
        fixture,
        |axum::extract::State((pool, cookie)): axum::extract::State<(
            SqlitePool,
            stoa_protocol::SessionCookie,
        )>,
         mut request: axum::extract::Request,
         next: axum::middleware::Next| async move {
            const HEADER: &str = crate::access::EXPECTED_DEVICE_HEADER;
            if request.method() == axum::http::Method::POST
                && !request.headers().contains_key(HEADER)
            {
                let device = match crate::auth::session_hash(cookie, request.headers()) {
                    Some(hash) => crate::access::device_access(&pool, &hash)
                        .await
                        .expect("fixture device lookup")
                        .map(|access| access.device.id.to_string()),
                    None => None,
                };
                request
                    .headers_mut()
                    .insert(HEADER, device.as_deref().unwrap_or("none").parse().unwrap());
            }
            next.run(request).await
        },
    ))
}

/// A migrated in-memory database. It has a single connection, so every query sees the same data.
pub(crate) async fn database() -> SqlitePool {
    crate::db::test_pool().await
}

/// A new directory under the system temporary directory, removed with everything in it when this
/// is dropped.
pub(crate) struct TempDir(PathBuf);

impl TempDir {
    pub(crate) fn new() -> Self {
        let path = std::env::temp_dir().join(format!("stoa-server-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A migrated database file that several connections share, as in production. It is removed
/// when this is dropped.
pub(crate) struct DatabaseFile {
    pub(crate) pool: SqlitePool,
    _directory: TempDir,
}

impl DatabaseFile {
    pub(crate) async fn new() -> Self {
        let directory = TempDir::new();
        let pool = crate::db::connect(&format!(
            "sqlite://{}",
            directory.path().join("server.db").display()
        ))
        .await
        .unwrap();
        Self {
            pool,
            _directory: directory,
        }
    }
}

/// A Hub over a fresh database, as the Server runs it.
pub(crate) async fn hub() -> (SqlitePool, Hub) {
    let pool = database().await;
    let hub = Hub::new(pool.clone());
    (pool, hub)
}

/// Registers a Host named `Host` without a credential.
pub(crate) async fn add_host(pool: &SqlitePool) -> DaemonId {
    let id = DaemonId::new();
    sqlx::query("INSERT INTO daemons(id, revision) VALUES (?, 0)")
        .bind(id.to_string())
        .execute(pool)
        .await
        .unwrap();
    grant_every_host(pool, id).await;
    id
}

/// Lets the devices [`add_session`] made use the Host `id`.
async fn grant_every_host(pool: &SqlitePool, id: DaemonId) {
    sqlx::query(
        "INSERT INTO access_grants (bundle_id, daemon_id)
         SELECT id, ? FROM access_bundles WHERE id LIKE '00000000-%'",
    )
    .bind(id.to_string())
    .execute(pool)
    .await
    .unwrap();
}

/// Registers a Host named `Host` whose Daemon authenticates with `credential`.
pub(crate) async fn add_host_with_credential(pool: &SqlitePool, credential: &str) -> DaemonId {
    let id = DaemonId::new();
    sqlx::query("INSERT INTO daemons(id, revision, credential_hash) VALUES (?, 0, ?)")
        .bind(id.to_string())
        .bind(crate::crypto::token_hash(credential))
        .execute(pool)
        .await
        .unwrap();
    grant_every_host(pool, id).await;
    id
}

/// A deterministic authenticated test ciphertext. Test endpoints use this key to inspect the
/// values after the Server has stored, forwarded or restored them.
pub(crate) fn seal(purpose: &str, value: impl Serialize) -> stoa_protocol::Sealed {
    seal_generation(1, purpose, value)
}

pub(crate) fn seal_generation(
    generation: u32,
    purpose: &str,
    value: impl Serialize,
) -> stoa_protocol::Sealed {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use chacha20poly1305::{
        KeyInit, XChaCha20Poly1305,
        aead::{Aead, Payload},
    };
    use sha2::{Digest, Sha256};
    let value = serde_json::to_vec(&value).unwrap();
    let nonce = Sha256::new()
        .chain_update(generation.to_be_bytes())
        .chain_update(purpose)
        .chain_update(&value)
        .finalize();
    let nonce = &nonce[..24];
    let ciphertext = XChaCha20Poly1305::new((&[42; 32]).into())
        .encrypt(
            nonce.into(),
            Payload {
                msg: &value,
                aad: purpose.as_bytes(),
            },
        )
        .unwrap();
    format!(
        "e1.{generation}.{purpose}.{}",
        URL_SAFE_NO_PAD.encode([nonce, &ciphertext].concat())
    )
    .try_into()
    .unwrap()
}

pub(crate) fn open<T: DeserializeOwned>(sealed: &stoa_protocol::Sealed, purpose: &str) -> T {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use chacha20poly1305::{
        KeyInit, XChaCha20Poly1305,
        aead::{Aead, Payload},
    };
    let (_, actual, ciphertext) = sealed.parts();
    assert_eq!(actual, purpose);
    let bytes = URL_SAFE_NO_PAD.decode(ciphertext).unwrap();
    let (nonce, ciphertext) = bytes.split_at(24);
    let clear = XChaCha20Poly1305::new((&[42; 32]).into())
        .decrypt(
            nonce.into(),
            Payload {
                msg: ciphertext,
                aad: purpose.as_bytes(),
            },
        )
        .unwrap();
    serde_json::from_slice(&clear).unwrap()
}

pub(crate) fn tag(
    generation: u32,
    purpose: &str,
    identity: impl Serialize,
) -> stoa_protocol::SealedTag {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let digest = Sha256::new()
        .chain_update(generation.to_be_bytes())
        .chain_update(purpose)
        .chain_update(serde_json::to_vec(&identity).unwrap())
        .finalize();
    format!("t1.{generation}.{}", URL_SAFE_NO_PAD.encode(&digest[..16]))
        .try_into()
        .unwrap()
}

pub(crate) async fn add_key(pool: &SqlitePool, host: DaemonId) {
    sqlx::query("INSERT INTO host_key_generations (daemon_id,generation,removal_revision,previous_active,commitment,signature,state)
                 VALUES (?,1,0,0,'fixture','fixture','active')")
        .bind(host.to_string()).execute(pool).await.unwrap();
}

pub(crate) fn stored_request(
    command: stoa_protocol::StoredNameCommand,
) -> MutationRequest<stoa_protocol::StoredNameCommand> {
    MutationRequest {
        client_id: ClientId::new(),
        mutation_id: MutationId::new(),
        preconditions: Vec::new(),
        command,
    }
}

pub(crate) fn seal_pane(content: &stoa_domain::PaneContent) -> stoa_protocol::StoredPaneContent {
    use serde_json::json;
    use stoa_domain::PaneContent;
    use stoa_protocol::{PaneStructure, StoredPaneContent};

    let (structure, session_tag, subagent_tag) = match content {
        PaneContent::Terminal => (PaneStructure::Terminal, None, None),
        PaneContent::Git { .. } => (PaneStructure::Git, None, None),
        PaneContent::Browser { host_preview, .. } => (
            PaneStructure::Browser {
                host_preview: *host_preview,
            },
            None,
            None,
        ),
        PaneContent::Work {
            source_pane_id,
            target,
            ..
        } => (
            PaneStructure::Work {
                source_pane_id: *source_pane_id,
                host_preview: target["kind"] == "html",
            },
            None,
            None,
        ),
        PaneContent::RootAgent {
            provider,
            provider_session_id,
            ..
        } => {
            let bound = provider_session_id
                .as_ref()
                .filter(|id| !id.starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX))
                .map(|id| tag(1, "session", (provider, id)));
            (
                PaneStructure::RootAgent {
                    session_bound: bound.is_some(),
                },
                bound,
                None,
            )
        }
        PaneContent::SubagentProjection {
            parent_pane_id,
            provider,
            provider_subagent_id,
        } => (
            PaneStructure::SubagentProjection {
                parent_pane_id: *parent_pane_id,
            },
            None,
            Some(tag(
                1,
                "subagent",
                (parent_pane_id, provider, provider_subagent_id),
            )),
        ),
    };
    let clear = match content {
        PaneContent::Terminal => None,
        PaneContent::Git { path } => Some(json!({ "path": path })),
        PaneContent::Browser { url, .. } => Some(json!({ "url": url })),
        PaneContent::Work {
            provider,
            cwd,
            target,
            ..
        } => Some(json!({"provider":provider,"cwd":cwd,"target":target})),
        PaneContent::RootAgent {
            provider,
            provider_session_id,
            origin,
        } => {
            let mut protected = serde_json::Map::new();
            protected.insert("provider".into(), json!(provider));
            protected.insert("providerSessionId".into(), json!(provider_session_id));
            if let Some(origin) = origin {
                protected.insert("origin".into(), json!(origin));
            }
            Some(serde_json::Value::Object(protected))
        }
        PaneContent::SubagentProjection {
            provider,
            provider_subagent_id,
            ..
        } => Some(json!({"provider":provider,"providerSubagentId":provider_subagent_id})),
    };
    StoredPaneContent {
        structure,
        session_tag,
        subagent_tag,
        sealed: clear.map(|value| seal("pane.content", value)),
    }
}

pub(crate) fn open_pane(content: &stoa_protocol::StoredPaneContent) -> stoa_domain::PaneContent {
    let mut fields = serde_json::to_value(content.structure).unwrap();
    if let Some(sealed) = &content.sealed {
        for (key, value) in
            open::<serde_json::Map<String, serde_json::Value>>(sealed, "pane.content")
        {
            fields.as_object_mut().unwrap().entry(key).or_insert(value);
        }
    }
    serde_json::from_value(fields).unwrap()
}

pub(crate) async fn replace_fixture_pane(
    pool: &SqlitePool,
    pane: PaneId,
    replacement: stoa_domain::PaneContent,
) {
    let mut db = pool.acquire().await.unwrap();
    let current = crate::panes::PaneLocation::load(&mut *db, pane)
        .await
        .unwrap()
        .structure()
        .unwrap();
    crate::stored_agents::replace(&mut db, pane, current, &seal_pane(&replacement), false)
        .await
        .unwrap();
}

pub(crate) async fn layout(pool: &SqlitePool) -> stoa_protocol::StoredLayout {
    let mut db = pool.acquire().await.unwrap();
    crate::state::stored_layout::load(&mut db, None)
        .await
        .unwrap()
}

pub(crate) async fn mutate_layout(
    state: &AppState,
    request: MutationRequest<stoa_protocol::StoredNameCommand>,
) -> crate::AppResult<MutationReceipt> {
    use crate::access::{Access, DeviceAccess, DeviceKind, Scope};
    let hosts: Vec<String> = sqlx::query_scalar("SELECT id FROM daemons")
        .fetch_all(&state.pool)
        .await
        .unwrap();
    let access = Access {
        session_hash: String::new(),
        scope: Scope::new(hosts.into_iter().map(|id| id.parse().unwrap()).collect()),
        device: DeviceAccess {
            id: Uuid::nil(),
            bundle_id: Uuid::nil(),
            kind: DeviceKind::Device,
        },
        lapses_at: tokio::time::Instant::now() + std::time::Duration::from_secs(3600),
    };
    crate::state::stored_names::apply(state, request, &access).await
}

/// Creates a Workspace on `daemon` with its first Terminal Tab and Pane.
pub(crate) async fn add_workspace(
    pool: &SqlitePool,
    daemon: DaemonId,
    _name: &str,
) -> (WorkspaceId, TabId, PaneId) {
    let (workspace, tab, pane) = (WorkspaceId::new(), TabId::new(), PaneId::new());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("INSERT INTO workspaces(id,daemon_id,position) VALUES (?, ?, (SELECT COUNT(*) FROM workspaces))")
        .bind(workspace.to_string()).bind(daemon.to_string()).execute(&mut *tx).await.unwrap();
    crate::stored_agents::new_tab(
        &mut tx,
        workspace,
        tab,
        pane,
        &stoa_protocol::StoredPaneContent {
            structure: stoa_protocol::PaneStructure::Terminal,
            sealed: None,
            session_tag: None,
            subagent_tag: None,
        },
    )
    .await
    .unwrap();
    crate::state::bump_workspace_index(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    (workspace, tab, pane)
}

/// A Hub over a database holding one Host with a Workspace `Workspace`, a Tab `Tab` and a Codex
/// Root Agent Pane.
pub(crate) async fn agent_pane() -> (SqlitePool, Hub, DaemonId, PaneId) {
    let (pool, hub) = hub().await;
    let (daemon_id, pane_id) = add_agent_pane(&pool).await;
    (pool, hub, daemon_id, pane_id)
}

/// Adds a Host with a Workspace `Workspace`, a Tab `Tab` and a Codex Root Agent Pane.
pub(crate) async fn add_agent_pane(pool: &SqlitePool) -> (DaemonId, PaneId) {
    let daemon_id = add_host(pool).await;
    let (_, _, pane_id) = add_workspace(pool, daemon_id, "Workspace").await;
    sqlx::query(
        "UPDATE panes SET structure_json = ?, sealed_content = ?, session_tag = ? WHERE id = ?",
    )
    .bind(r#"{"type":"rootAgent","sessionBound":true}"#)
    .bind("e1.1.pane.content.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
    .bind("t1.1.AAAAAAAAAAAAAAAAAAAAAA")
    .bind(pane_id.to_string())
    .execute(pool)
    .await
    .unwrap();
    (daemon_id, pane_id)
}

/// Registers a device for `token` that uses every Host, including those the helpers here add
/// later, and returns its `Cookie` header value.
pub(crate) async fn add_session(pool: &SqlitePool, token: &str) -> String {
    let daemons = sqlx::query_scalar::<_, String>("SELECT id FROM daemons")
        .fetch_all(pool)
        .await
        .unwrap()
        .iter()
        .map(|id| id.parse().unwrap())
        .collect::<Vec<DaemonId>>();
    // Such a bundle's ID starts with zeros, which a time-ordered ID never does.
    let bundle = format!("00000000{}", &Uuid::now_v7().to_string()[8..]);
    add_device_in(pool, &bundle, token, &daemons).await
}

/// Registers a device for `token` in a new bundle allowed `daemons`, and returns its `Cookie`
/// header value.
pub(crate) async fn add_device(pool: &SqlitePool, token: &str, daemons: &[DaemonId]) -> String {
    add_device_in(pool, &Uuid::now_v7().to_string(), token, daemons).await
}

async fn add_device_in(
    pool: &SqlitePool,
    bundle: &str,
    token: &str,
    daemons: &[DaemonId],
) -> String {
    sqlx::query("INSERT INTO access_bundles (id) VALUES (?)")
        .bind(bundle)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, encryption_key)
         VALUES (?, ?, 'Device', 'device', ?, ?)",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(bundle)
    .bind(crate::crypto::token_hash(token))
    .bind(DEVICE_KEY)
    .execute(pool)
    .await
    .unwrap();
    for daemon in daemons {
        sqlx::query("INSERT INTO access_grants (bundle_id, daemon_id) VALUES (?, ?)")
            .bind(bundle)
            .bind(daemon.to_string())
            .execute(pool)
            .await
            .unwrap();
    }
    session_cookie(token)
}

/// Adds an invitation `code` to `daemon` that a new device redeems within the hour, as the Host
/// issues it with its credential, which it gets if it has none.
pub(crate) async fn add_invite(pool: &SqlitePool, daemon: DaemonId, code: &str) {
    sqlx::query(
        "UPDATE daemons SET credential_hash = COALESCE(credential_hash, 'issuing-credential')
         WHERE id = ?",
    )
    .bind(daemon.to_string())
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO access_invites (id, code_hash, kind, daemon_id, verifier, expires_at)
         VALUES (?, ?, 'daemon', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour'))",
    )
    .bind(Uuid::now_v7().to_string())
    .bind(crate::crypto::token_hash(code))
    .bind(daemon.to_string())
    .bind(INVITE_VERIFIER)
    .execute(pool)
    .await
    .unwrap();
}

/// The `Cookie` header value that presents the web session `token`.
pub(crate) fn session_cookie(token: &str) -> String {
    format!("__Host-stoa_session={token}")
}

/// A Server at [`ORIGIN`] that encrypts Push tokens but has no FCM account.
pub(crate) fn config() -> ValidatedConfig {
    ValidatedConfig {
        listen: "127.0.0.1:0".parse().unwrap(),
        database_url: "sqlite::memory:".into(),
        public_url: Url::parse(ORIGIN).unwrap(),
        allowed_origin: ORIGIN.into(),
        browser_base: None,
        web_root: "/nonexistent".into(),
        host_registration: crate::config::HostRegistration::Open,
        push_token_key: Some([7; 32]),
        fcm_service_account: None,
        push_relay: None,
        push_relay_service: false,
        release_dir: "/nonexistent".into(),
        releases_url: None,
        daemon_auto_update: true,
        otlp: None,
    }
}

/// A Server at `public_url` configured as the command line would, without Push.
pub(crate) fn config_at(public_url: &str) -> ValidatedConfig {
    crate::config::ServeConfig {
        listen: "127.0.0.1:0".parse().unwrap(),
        database_url: "sqlite::memory:".into(),
        public_url: public_url.into(),
        browser_base: None,
        web_root: "/nonexistent".into(),
        host_registration: crate::config::HostRegistration::Open,
        push_token_key: None,
        fcm_service_account: None,
        push_relay_url: None,
        push_relay_service: false,
        release_dir: "/nonexistent".into(),
        releases_url: None,
        daemon_auto_update: true,
        otlp_endpoint: None,
        otlp_authorization: None,
    }
    .validate()
    .unwrap()
}

/// A Server listening on a loopback port, so tests can open real sockets to it, as it does behind
/// the TLS proxy of its public URL [`ORIGIN`]. It stops when dropped.
pub(crate) struct LiveServer {
    pub(crate) address: SocketAddr,
    /// [`ORIGIN`]: the Origin it accepts.
    pub(crate) origin: String,
    pub(crate) state: AppState,
    _serve: stoa_transport::AbortTask<()>,
}

impl LiveServer {
    /// Serves [`config`] at a loopback address over `pool`.
    pub(crate) async fn start(pool: SqlitePool) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let origin = ORIGIN.to_owned();
        let state = AppState::new(pool, config());
        let app = router(state.clone());
        let serve = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap()
        }));
        Self {
            address,
            origin,
            state,
            _serve: serve,
        }
    }

    /// The router over this Server's state, for requests that need no socket.
    pub(crate) fn app(&self) -> Router {
        router(self.state.clone())
    }

    /// Opens the client control WebSocket with the web session `token`.
    pub(crate) async fn client(&self, token: &str) -> WebSocket {
        connect_websocket(self.address, &self.origin, token, "/ws/client").await
    }

    /// Opens the WebSocket at `path` with the web session `token`.
    pub(crate) async fn websocket(&self, token: &str, path: &str) -> WebSocket {
        connect_websocket(self.address, &self.origin, token, path).await
    }
}

pub(crate) async fn connect_websocket(
    address: SocketAddr,
    origin: &str,
    token: &str,
    path: &str,
) -> WebSocket {
    let suffix = if matches!(path, "/ws/agents" | "/ws/terminals") {
        format!("?protocol={TEST_PROTOCOL}")
    } else {
        String::new()
    };
    let mut request = format!("ws://{address}{path}{suffix}")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert(header::ORIGIN, origin.parse().unwrap());
    request
        .headers_mut()
        .insert(header::COOKIE, session_cookie(token).parse().unwrap());
    connect_async(request).await.unwrap().0
}

/// The client Hello, resuming after `resume_after`.
pub(crate) fn hello(resume_after: GlobalSequence) -> Message {
    Message::Text(
        serde_json::to_string(&ClientMessage::Hello {
            client_id: ClientId::new(),
            versions: VersionRange::default(),
            capabilities: Vec::new(),
            resume_after,
        })
        .unwrap()
        .into(),
    )
}

pub(crate) async fn send_hello(socket: &mut WebSocket, resume_after: GlobalSequence) {
    socket.send(hello(resume_after)).await.unwrap();
}

/// The next client control message, waiting at most two seconds.
pub(crate) async fn receive_server(socket: &mut WebSocket) -> ServerMessage {
    let message = tokio::time::timeout(std::time::Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

/// Reads the `Welcome` and the Agent states that follow it, as every control client gets them.
pub(crate) async fn receive_welcome(socket: &mut WebSocket) {
    assert!(matches!(
        receive_server(socket).await,
        ServerMessage::Welcome { .. }
    ));
    assert!(matches!(
        receive_server(socket).await,
        ServerMessage::AgentStatuses { .. }
    ));
}

/// The next Agent relay message, waiting at most two seconds.
pub(crate) async fn receive_agent_relay(
    socket: &mut WebSocket,
) -> stoa_protocol::AgentRelayMessage {
    let message = tokio::time::timeout(std::time::Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

pub(crate) fn post_json<T: Serialize>(
    uri: &str,
    value: &T,
    origin: Option<&str>,
    cookie: Option<&str>,
) -> Request<Body> {
    let mut request = Request::post(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header(crate::protocol_guard::HEADER, TEST_PROTOCOL);
    if let Some(origin) = origin {
        request = request.header(header::ORIGIN, origin);
    }
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie);
    }
    request
        .body(Body::from(serde_json::to_vec(value).unwrap()))
        .unwrap()
}

/// A POST of `uri` without a body, as the Web approves a relink or a Host's older install.
pub(crate) fn post_empty(uri: &str, origin: Option<&str>, cookie: Option<&str>) -> Request<Body> {
    let mut request = Request::post(uri).header(crate::protocol_guard::HEADER, TEST_PROTOCOL);
    if let Some(origin) = origin {
        request = request.header(header::ORIGIN, origin);
    }
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie);
    }
    request.body(Body::empty()).unwrap()
}

/// A GET of `uri` presenting `cookie`.
pub(crate) fn get(uri: &str, cookie: Option<&str>) -> Request<Body> {
    let mut request = Request::get(uri);
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie);
    }
    request.body(Body::empty()).unwrap()
}

pub(crate) async fn response_json<T: DeserializeOwned>(response: Response) -> T {
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}
