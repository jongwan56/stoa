//! The Stoa app's Push relay (`STOA_PUSH_RELAY_SERVICE`). The app trusts one Firebase project, so
//! only the Server holding that project's FCM account can reach phones. Another Server, such as a
//! self-hosted one, registers here once (`push_relay_client`) and then sends its Agent
//! notifications with its key, as Bitwarden's relay does for self-hosted servers.
//!
//! A Server registers by proving it serves its origin: it names the origin and a secret, and this
//! Server reads the secret's hash back from `{origin}/.well-known/stoa-push-relay`, reaching only
//! public addresses. The origin serves only the hash, so reading it does not let anyone else
//! register in the origin's name. A relayed message is rebuilt from the fields an Agent notification uses and names
//! the registered origin as its `origin`, so a key cannot send anything else or pose as another
//! Server. Each origin has a message budget, and an operator can block one
//! (`stoa-server push-relay block`).

use std::{
    net::{IpAddr, SocketAddr},
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value};
use sqlx::SqlitePool;
use url::Url;

use crate::{
    AppState,
    crypto::{random_token, token_hash},
    error::{AppError, AppResult},
    notifications::RelayError,
    push_relay_client::{PROOF_PATH, Registered, RegistrationRequest},
    rate_limit::WindowLimit,
};

/// FCM refuses messages above 4 KiB; a relayed one stays well within twice that.
const MAX_MESSAGE_BYTES: usize = 8 * 1024;
const MAX_DATA_FIELDS: usize = 16;
const MAX_PROOF_BYTES: usize = 1024;
const PROOF_TIMEOUT: Duration = Duration::from_secs(10);

/// What the relay allows each client address and each registered Server.
pub struct RelayService {
    /// Registrations one client address may ask for.
    registrations: WindowLimit<IpAddr>,
    /// Messages one registered origin may send per minute and per day.
    per_minute: WindowLimit<String>,
    per_day: WindowLimit<String>,
    /// Tests serve origins over HTTP on loopback; a real relay reads proofs only from HTTPS
    /// origins on public addresses.
    pub(crate) local_origins: bool,
}

impl Default for RelayService {
    fn default() -> Self {
        Self {
            registrations: WindowLimit::new(5, Duration::from_secs(60 * 60), 4096),
            per_minute: WindowLimit::new(120, Duration::from_secs(60), 4096),
            per_day: WindowLimit::new(10_000, Duration::from_secs(24 * 60 * 60), 4096),
            local_origins: false,
        }
    }
}

/// `POST /api/push-relay/clients` with `{origin, secret}` while `{origin}/.well-known/stoa-push-relay`
/// serves the secret's `token_hash`: 201 `{key}`, replacing any key that origin had.
pub async fn register(
    State(state): State<AppState>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(request): Json<RegistrationRequest>,
) -> AppResult<Response> {
    let service = state.push_relay_service.clone().ok_or(AppError::NotFound)?;
    let client = crate::auth::login_client(
        peer.map(|Extension(ConnectInfo(address))| address),
        &headers,
    );
    service
        .registrations
        .take(&client, Instant::now())
        .map_err(|retry_after| AppError::TooManyRequests { retry_after })?;
    let origin = client_origin(&request.origin, service.local_origins)?;
    let name = origin.origin().ascii_serialization();
    if name == state.config.allowed_origin {
        return Err(AppError::invalid("this Server does not relay for itself"));
    }
    let secret_valid = (32..=128).contains(&request.secret.len())
        && request
            .secret
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !secret_valid {
        return Err(AppError::invalid(
            "the secret must be 32 to 128 base64url characters",
        ));
    }
    if is_blocked(&state.pool, &name).await? {
        return Err(AppError::Forbidden);
    }
    let served = read_proof(&origin, service.local_origins)
        .await
        .map_err(|error| AppError::invalid(format!("{name}{PROOF_PATH}: {error}")))?;
    if served.trim() != token_hash(&request.secret) {
        return Err(AppError::invalid(format!(
            "{name}{PROOF_PATH} does not serve this secret's hash"
        )));
    }
    let key = random_token(32);
    let stored = sqlx::query(
        "INSERT INTO push_relay_clients(origin, key_hash, registered_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(origin) DO UPDATE
         SET key_hash = excluded.key_hash, registered_at = excluded.registered_at
         WHERE blocked_at IS NULL",
    )
    .bind(&name)
    .bind(token_hash(&key))
    .execute(&state.pool)
    .await?;
    if stored.rows_affected() == 0 {
        return Err(AppError::Forbidden);
    }
    tracing::info!(origin = %name, "Push relay client registered");
    Ok((StatusCode::CREATED, Json(Registered { key })).into_response())
}

/// `POST /api/push-relay/messages` with `Authorization: Bearer <relay key>` and an FCM `message`.
/// 204 sent, 410 the token is gone, 429 over the origin's budget, 502 FCM could not be reached
/// or refused it.
pub async fn send(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(message): Json<Value>,
) -> AppResult<Response> {
    let service = state.push_relay_service.clone().ok_or(AppError::NotFound)?;
    let push = state
        .push_notifications
        .clone()
        .filter(|push| push.sends_directly())
        .ok_or(AppError::NotFound)?;
    let key = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(AppError::Unauthorized)?;
    let (origin, blocked): (String, bool) = sqlx::query_as(
        "SELECT origin, blocked_at IS NOT NULL FROM push_relay_clients WHERE key_hash = ?",
    )
    .bind(token_hash(key))
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::Unauthorized)?;
    if blocked {
        return Err(AppError::Forbidden);
    }
    let now = Instant::now();
    for budget in [&service.per_minute, &service.per_day] {
        budget
            .take(&origin, now)
            .map_err(|retry_after| AppError::TooManyRequests { retry_after })?;
    }
    let message = relayed_message(&message, &origin)?;
    Ok(match push.send_relayed(message).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(RelayError::InvalidToken) => StatusCode::GONE.into_response(),
        Err(RelayError::Unavailable(error)) => {
            tracing::warn!(%origin, %error, "Relayed Push delivery failed");
            (StatusCode::BAD_GATEWAY, "Push could not be delivered").into_response()
        }
    })
}

/// A registering Server's origin: HTTPS on a domain name, with nothing but scheme, host and port.
/// A name ending in a dot reaches the same Server as the name without it, so it is refused rather
/// than kept as another origin, which would escape the first one's block and budget.
fn client_origin(value: &str, local: bool) -> AppResult<Url> {
    let invalid = || AppError::invalid("the origin must be an HTTPS origin on a domain name");
    let url = Url::parse(value.trim()).map_err(|_| invalid())?;
    let domain = matches!(url.host(), Some(url::Host::Domain(name)) if !name.ends_with('.'));
    let scheme = url.scheme() == "https" || (local && url.scheme() == "http");
    if !(domain || local)
        || !scheme
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

/// Reads the proof `origin` serves, connecting only to the public addresses its name resolves to
/// and following no redirect, so a registration cannot make this Server reach its own network.
async fn read_proof(origin: &Url, local: bool) -> Result<String, String> {
    let host = origin.host_str().ok_or("no host")?;
    let port = origin.port_or_known_default().ok_or("no port")?;
    let addresses: Vec<SocketAddr> =
        tokio::time::timeout(PROOF_TIMEOUT, tokio::net::lookup_host((host, port)))
            .await
            .map_err(|_| "its name did not resolve in time".to_owned())?
            .map_err(|error| {
                tracing::debug!(%error, "Push relay origin did not resolve");
                "its name did not resolve".to_owned()
            })?
            .collect();
    if addresses.is_empty() {
        return Err("its name has no address".into());
    }
    if !local && !addresses.iter().all(|address| public_address(address.ip())) {
        return Err("its name resolves to an address that is not public".into());
    }
    // A proxy would resolve the name itself, past the addresses checked above.
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PROOF_TIMEOUT)
        .resolve_to_addrs(host, &addresses)
        .build()
        .map_err(|error| error.to_string())?;
    let url = origin
        .join(PROOF_PATH.trim_start_matches('/'))
        .map_err(|error| error.to_string())?;
    let mut response = http.get(url).send().await.map_err(unreadable)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("answered {}", response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(unreadable)? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_PROOF_BYTES {
            return Err("the proof is too large".into());
        }
    }
    String::from_utf8(body).map_err(|_| "the proof is not text".into())
}

/// Why the proof could not be read, told to the caller only as coarsely as a browser would show
/// it, so that the relay does not describe other hosts' ports and TLS to whoever asks.
fn unreadable(error: reqwest::Error) -> String {
    tracing::debug!(%error, "Push relay proof could not be read");
    if error.is_timeout() {
        "it did not answer in time"
    } else if error.is_connect() {
        "it could not be reached"
    } else {
        "it could not be read"
    }
    .into()
}

/// Whether `address` is on the public internet: not loopback, private, link-local, shared,
/// documentation, benchmarking, reserved, multicast or unspecified. An IPv6 address must be global
/// unicast (`2000::/3`) outside the special-purpose blocks within it.
fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || a == 0
                || (a == 100 && (64..128).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 192 && b == 88 && c == 99)
                || (a == 198 && (18..20).contains(&b))
                || a >= 240)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return public_address(IpAddr::V4(v4));
            }
            let [first, second, ..] = v6.segments();
            (first & 0xe000) == 0x2000
                // IETF protocol assignments: Teredo, benchmarking, ORCHID and the like.
                && !(first == 0x2001 && second < 0x0200)
                // Documentation.
                && !(first == 0x2001 && second == 0x0db8)
                && !(first == 0x3fff && second < 0x1000)
                // 6to4, which embeds an IPv4 address of any kind.
                && first != 0x2002
        }
    }
}

async fn is_blocked(pool: &SqlitePool, origin: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM push_relay_clients WHERE origin = ? AND blocked_at IS NOT NULL)",
    )
    .bind(origin)
    .fetch_one(pool)
    .await
}

/// A Server this one relays for, as `stoa-server push-relay list` shows it.
pub struct ClientEntry {
    pub origin: String,
    pub registered_at: String,
    pub blocked_at: Option<String>,
}

pub async fn clients(pool: &SqlitePool) -> sqlx::Result<Vec<ClientEntry>> {
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT origin, registered_at, blocked_at FROM push_relay_clients ORDER BY origin",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(origin, registered_at, blocked_at)| ClientEntry {
            origin,
            registered_at,
            blocked_at,
        })
        .collect())
}

/// Blocks or unblocks `origin`. A blocked origin can neither send nor register again; blocking
/// one that never registered keeps it from registering.
pub async fn set_blocked(pool: &SqlitePool, origin: &str, blocked: bool) -> AppResult<()> {
    let origin = client_origin(origin, false)?.origin().ascii_serialization();
    if blocked {
        sqlx::query(
            "INSERT INTO push_relay_clients(origin, key_hash, registered_at, blocked_at)
             VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(origin) DO UPDATE SET blocked_at = excluded.blocked_at",
        )
        // A blocked origin without a key gets a hash no key has.
        .bind(&origin)
        .bind(format!("blocked:{}", random_token(16)))
        .execute(pool)
        .await?;
    } else {
        sqlx::query("UPDATE push_relay_clients SET blocked_at = NULL WHERE origin = ?")
            .bind(&origin)
            .execute(pool)
            .await?;
    }
    Ok(())
}

/// The FCM message to send for `origin`: its token and string data and Android priority and TTL,
/// with `origin` set to the asking Server.
fn relayed_message(message: &Value, origin: &str) -> AppResult<Value> {
    let invalid = || AppError::invalid("not an Agent notification message");
    let token = message["token"]
        .as_str()
        .filter(|token| (32..=4096).contains(&token.len()))
        .ok_or_else(invalid)?;
    let fields = message["data"].as_object().ok_or_else(invalid)?;
    if fields.len() > MAX_DATA_FIELDS {
        return Err(invalid());
    }
    let mut data = Map::new();
    for (name, value) in fields {
        let valid_name =
            !name.is_empty() && name.len() <= 32 && name.chars().all(|c| c.is_ascii_alphanumeric());
        match value.as_str() {
            Some(value) if valid_name => {
                data.insert(name.clone(), value.into());
            }
            _ => return Err(invalid()),
        }
    }
    data.insert("origin".into(), origin.into());
    let android = &message["android"];
    let priority = match android["priority"].as_str() {
        None | Some("high") => "high",
        Some("normal") => "normal",
        Some(_) => return Err(invalid()),
    };
    let ttl = android["ttl"].as_str().unwrap_or("86400s");
    let ttl_valid = ttl.strip_suffix('s').is_some_and(|seconds| {
        (1..=7).contains(&seconds.len()) && seconds.chars().all(|c| c.is_ascii_digit())
    });
    if !ttl_valid {
        return Err(invalid());
    }
    let relayed = serde_json::json!({
        "token": token,
        "data": data,
        "android": { "priority": priority, "ttl": ttl },
    });
    if serde_json::to_vec(&relayed).map_or(true, |bytes| bytes.len() > MAX_MESSAGE_BYTES) {
        return Err(AppError::invalid("the notification is too large"));
    }
    Ok(relayed)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::body::Body;
    use tower::ServiceExt;

    use super::*;
    use crate::config::{FcmServiceAccount, ValidatedConfig};

    const ORIGIN: &str = "https://stoa.team.example";
    const KEY: &str = "self-hosted-relay-key-0123456789abcdef";

    /// A relay whose FCM account FCM never sees: a message that gets past the relay fails at OAuth.
    async fn relay(service: Option<RelayService>) -> (SqlitePool, axum::Router) {
        let pool = crate::tests::harness::database().await;
        let mut state = AppState::new(
            pool.clone(),
            ValidatedConfig {
                fcm_service_account: Some(FcmServiceAccount {
                    project_id: "stoa-test".into(),
                    client_email: "push@stoa-test.iam.gserviceaccount.com".into(),
                    private_key: "not-a-key".into(),
                    token_uri: "https://oauth2.googleapis.com/token".into(),
                }),
                push_relay_service: true,
                ..crate::tests::harness::config()
            },
        );
        state.push_relay_service = service.map(Arc::new);
        (pool, crate::router(state))
    }

    async fn add_client(pool: &SqlitePool, origin: &str, key: &str) {
        sqlx::query(
            "INSERT INTO push_relay_clients(origin, key_hash, registered_at) VALUES (?, ?, 'now')",
        )
        .bind(origin)
        .bind(token_hash(key))
        .execute(pool)
        .await
        .unwrap();
    }

    async fn post(app: &axum::Router, key: Option<&str>) -> StatusCode {
        let mut request = axum::http::Request::post("/api/push-relay/messages")
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(key) = key {
            request = request.header(header::AUTHORIZATION, format!("Bearer {key}"));
        }
        app.clone()
            .oneshot(request.body(Body::from(message().to_string())).unwrap())
            .await
            .unwrap()
            .status()
    }

    async fn register_with(
        app: &axum::Router,
        origin: &str,
        secret: &str,
    ) -> axum::response::Response {
        app.clone()
            .oneshot(
                axum::http::Request::post("/api/push-relay/clients")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({ "origin": origin, "secret": secret }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn only_a_registered_unblocked_server_within_its_budget_gets_a_message_sent() {
        let (pool, app) = relay(Some(RelayService {
            per_minute: WindowLimit::new(2, Duration::from_secs(60), 16),
            ..RelayService::default()
        }))
        .await;
        add_client(&pool, ORIGIN, KEY).await;
        assert_eq!(post(&app, None).await, StatusCode::UNAUTHORIZED);
        assert_eq!(
            post(&app, Some("another-key-0123456789abcdef0123")).await,
            StatusCode::UNAUTHORIZED
        );
        // The key is accepted and the message goes on to FCM, which this test cannot reach.
        assert_eq!(post(&app, Some(KEY)).await, StatusCode::BAD_GATEWAY);
        assert_eq!(post(&app, Some(KEY)).await, StatusCode::BAD_GATEWAY);
        assert_eq!(post(&app, Some(KEY)).await, StatusCode::TOO_MANY_REQUESTS);
        set_blocked(&pool, ORIGIN, true).await.unwrap();
        assert_eq!(post(&app, Some(KEY)).await, StatusCode::FORBIDDEN);
        // A Server that relays for nobody has no relay.
        let (pool, app) = relay(None).await;
        add_client(&pool, ORIGIN, KEY).await;
        assert_eq!(post(&app, Some(KEY)).await, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_server_registers_by_serving_the_hash_of_the_secret_it_names() {
        let served = Arc::new(std::sync::Mutex::new(String::new()));
        let origin_app = axum::Router::new().route(
            PROOF_PATH,
            axum::routing::get({
                let served = served.clone();
                move || async move { served.lock().unwrap().clone() }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let _origin_server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, origin_app).await.unwrap()
        }));
        let (pool, app) = relay(Some(RelayService {
            local_origins: true,
            ..RelayService::default()
        }))
        .await;
        let secret = "p".repeat(43);

        // A secret whose hash the origin does not serve registers nothing.
        *served.lock().unwrap() = token_hash(&"q".repeat(43));
        assert_eq!(
            register_with(&app, &origin, &secret).await.status(),
            StatusCode::BAD_REQUEST
        );

        // Anyone can read what the origin serves, and that does not register.
        *served.lock().unwrap() = token_hash(&secret);
        let read_back = served.lock().unwrap().clone();
        assert_eq!(
            register_with(&app, &origin, &read_back).await.status(),
            StatusCode::BAD_REQUEST
        );

        let registered = register_with(&app, &origin, &secret).await;
        assert_eq!(registered.status(), StatusCode::CREATED);
        let registered: Registered = crate::tests::harness::response_json(registered).await;
        assert_eq!(
            post(&app, Some(&registered.key)).await,
            StatusCode::BAD_GATEWAY
        );

        // Registering again replaces the key; a blocked origin cannot register.
        let again: Registered =
            crate::tests::harness::response_json(register_with(&app, &origin, &secret).await).await;
        assert_eq!(
            post(&app, Some(&registered.key)).await,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(post(&app, Some(&again.key)).await, StatusCode::BAD_GATEWAY);
        sqlx::query("UPDATE push_relay_clients SET blocked_at = 'now'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            register_with(&app, &origin, &secret).await.status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn a_real_relay_reads_proofs_only_from_https_domains_on_public_addresses() {
        // Whoever asks learns only that an origin could not be reached, not how it failed.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        assert_eq!(
            read_proof(&closed, true).await.unwrap_err(),
            "it could not be reached"
        );
        // Nor how its name failed to resolve. A resolver that answers for any name may still
        // resolve this one, so that is allowed too.
        let unresolvable = Url::parse("https://stoa.invalid").unwrap();
        let error = read_proof(&unresolvable, false).await.unwrap_err();
        assert!(
            [
                "its name did not resolve",
                "its name did not resolve in time",
                "it could not be reached",
                "it did not answer in time",
                "it could not be read",
            ]
            .contains(&error.as_str()),
            "{error}"
        );

        assert!(client_origin("http://stoa.team.example", false).is_err());
        assert!(client_origin("https://203.0.113.7", false).is_err());
        assert!(client_origin("https://stoa.team.example/path", false).is_err());
        assert!(client_origin("https://stoa.team.example.", false).is_err());
        assert!(client_origin("https://stoa.team.example", false).is_ok());
        let origin = Url::parse("https://localhost:1").unwrap();
        assert!(
            read_proof(&origin, false)
                .await
                .unwrap_err()
                .contains("not public")
        );
        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "::127.0.0.1",
            "::169.254.169.254",
            "::ffff:0:a00:1",
            "64:ff9b::a00:1",
            "100::1",
            "fec0::1",
            "2001::1",
            "2001:2::1",
            "2001:db8::1",
            "2002:a00:1::1",
            "3fff::1",
            "192.88.99.1",
        ] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
        for address in ["1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"] {
            assert!(public_address(address.parse().unwrap()), "{address}");
        }
    }

    fn message() -> Value {
        serde_json::json!({
            "token": "t".repeat(64),
            "data": {
                "type": "agentCompleted", "notificationId": "n", "paneId": "p",
                "url": "/open?paneId=p", "title": "완료", "body": "끝났습니다",
                "origin": "https://central.example"
            },
            "android": { "priority": "high", "ttl": "86400s" }
        })
    }

    #[test]
    fn a_relayed_message_names_the_asking_server() {
        let relayed = relayed_message(&message(), ORIGIN).unwrap();
        assert_eq!(relayed["data"]["origin"], ORIGIN);
        assert_eq!(relayed["data"]["title"], "완료");
        assert_eq!(
            relayed["android"],
            serde_json::json!({"priority": "high", "ttl": "86400s"})
        );
        assert!(relayed.get("notification").is_none());
    }

    #[test]
    fn anything_but_an_agent_notification_is_refused() {
        let refused: [fn(&mut Value); 6] = [
            |m| m["token"] = "short".into(),
            |m| m["data"]["paneId"] = 1.into(),
            |m| m["data"]["bad key"] = "x".into(),
            |m| m["android"]["priority"] = "max".into(),
            |m| m["android"]["ttl"] = "forever".into(),
            |m| m["data"]["body"] = "x".repeat(9000).into(),
        ];
        for (index, change) in refused.iter().enumerate() {
            let mut value = message();
            change(&mut value);
            assert!(relayed_message(&value, ORIGIN).is_err(), "case {index}");
        }
        // Fields beyond an Agent notification, such as a topic for everyone or a notification the
        // system would show itself, are never forwarded.
        let mut extra = message();
        extra["topic"] = "everyone".into();
        extra["notification"] = serde_json::json!({"title": "완료", "body": "끝"});
        extra["android"]["notification"] = serde_json::json!({"tag": "n"});
        let relayed = relayed_message(&extra, ORIGIN).unwrap();
        assert!(relayed.get("topic").is_none() && relayed.get("notification").is_none());
        assert!(relayed["android"].get("notification").is_none());
    }
}
