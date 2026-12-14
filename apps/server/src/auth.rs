use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Instant,
};

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderValue, header},
    response::{IntoResponse, Response},
};
use cookie::{Cookie, SameSite, time::Duration};
use stoa_domain::DaemonId;
use stoa_protocol::{AuthStatus, SessionCookie};

use crate::{
    AppState,
    crypto::token_hash,
    error::{AppError, AppResult},
    hub::DaemonCredential,
};

/// Attempts one client may make back to back, so a few mistyped invitation codes never wait.
const FREE_LOGIN_ATTEMPTS: u32 = 5;
/// The wait after the last free attempt fails; each further failure doubles it.
const FIRST_LOGIN_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
/// The longest wait. Waits belong to one client address, so they never keep a person out
/// everywhere.
const MAX_LOGIN_WAIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// A client's failures are forgotten this long after its last attempt.
const FORGET_LOGIN_FAILURES: std::time::Duration = std::time::Duration::from_secs(60 * 60);
/// Client addresses tracked at once; past this, those whose wait ends first are forgotten.
const MAX_LOGIN_CLIENTS: usize = 4096;

/// Unsuccessful registration attempts per client address, kept in memory only.
#[derive(Default)]
pub struct LoginAttempts {
    clients: std::sync::Mutex<HashMap<IpAddr, LoginFailures>>,
}

struct LoginFailures {
    count: u32,
    last: Instant,
    /// The client's next attempt is not checked before this.
    blocked_until: Instant,
}

/// How long a client waits after `attempts` unsuccessful attempts in a row.
fn login_wait(attempts: u32) -> std::time::Duration {
    match attempts.checked_sub(FREE_LOGIN_ATTEMPTS) {
        None => std::time::Duration::ZERO,
        Some(doublings) => FIRST_LOGIN_WAIT
            .saturating_mul(2_u32.saturating_pow(doublings))
            .min(MAX_LOGIN_WAIT),
    }
}

impl LoginAttempts {
    fn clients(&self) -> std::sync::MutexGuard<'_, HashMap<IpAddr, LoginFailures>> {
        self.clients
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Counts an attempt as failed before its code is checked, so concurrent guesses cannot
    /// all pass; a success clears it. While the client must wait, returns the time left instead.
    pub(crate) fn begin(&self, client: IpAddr, now: Instant) -> Result<(), std::time::Duration> {
        let mut clients = self.clients();
        if let Some(failures) = clients.get(&client)
            && now < failures.blocked_until
        {
            return Err(failures.blocked_until - now);
        }
        if !clients.contains_key(&client) && clients.len() >= MAX_LOGIN_CLIENTS {
            clients.retain(|_, failures| now.duration_since(failures.last) < FORGET_LOGIN_FAILURES);
            let soonest = clients
                .iter()
                .min_by_key(|(_, failures)| failures.blocked_until)
                .map(|(client, _)| *client);
            if clients.len() >= MAX_LOGIN_CLIENTS
                && let Some(soonest) = soonest
            {
                clients.remove(&soonest);
            }
        }
        let failures = clients.entry(client).or_insert(LoginFailures {
            count: 0,
            last: now,
            blocked_until: now,
        });
        if now.duration_since(failures.last) >= FORGET_LOGIN_FAILURES {
            failures.count = 0;
        }
        failures.count = failures.count.saturating_add(1);
        failures.last = now;
        failures.blocked_until = now + login_wait(failures.count);
        Ok(())
    }

    pub(crate) fn succeed(&self, client: IpAddr) {
        self.clients().remove(&client);
    }
}

/// The address a login attempt is counted against. In production the Server listens on loopback
/// behind the Host's Caddy, which replaces `X-Forwarded-For` with the address it accepted the
/// connection from, so for a loopback or private peer that header's last entry is the client. A
/// public peer is the client itself. IPv6 clients are counted by /64, which one subscriber
/// usually holds whole. Without a known peer every attempt shares one count.
pub(crate) fn login_client(peer: Option<SocketAddr>, headers: &HeaderMap) -> IpAddr {
    let forwarded = || {
        let value = headers.get_all("x-forwarded-for").iter().next_back()?;
        let entry = value.to_str().ok()?.rsplit(',').next()?.trim();
        entry
            .parse::<IpAddr>()
            .ok()
            .or_else(|| entry.parse::<SocketAddr>().ok().map(|address| address.ip()))
    };
    let client = match peer.map(|address| address.ip().to_canonical()) {
        Some(peer) if proxy_peer(peer) => forwarded().map_or(peer, |client| client.to_canonical()),
        Some(peer) => peer,
        None => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
    };
    match client {
        IpAddr::V6(address) => IpAddr::V6(Ipv6Addr::from(u128::from(address) & (u128::MAX << 64))),
        address => address,
    }
}

fn proxy_peer(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => {
            address.is_loopback() || address.is_private() || address.is_link_local()
        }
        IpAddr::V6(address) => {
            address.is_loopback() || address.is_unique_local() || address.is_unicast_link_local()
        }
    }
}

/// `GET /api/auth/status`: whether this browser or app is a registered device, and which.
pub async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<Json<AuthStatus>> {
    let device = match crate::access::authenticate(&state, &headers).await? {
        Some(access) => crate::access_api::current_device(&state.pool, &access.device).await?,
        None => None,
    };
    Ok(Json(AuthStatus {
        authenticated: device.is_some(),
        device,
    }))
}

/// `POST /api/auth/logout`: unregisters this device; it needs a new invitation to come back.
pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    let hosts =
        crate::access::remove_device_by_hash(&state.pool, &access.session_hash, &state.hub).await?;
    crate::host_membership::changed(&state, hosts).await;
    clear_device_cookie(&state)
}

/// Drops this session while leaving the enrolled device for normal expiry or unregistering.
pub async fn forget_session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    let hash = access.session_hash;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let device: Option<String> = sqlx::query_scalar(
        "UPDATE access_devices SET token_hash = ? WHERE token_hash = ? AND id = ? RETURNING id",
    )
    .bind(token_hash(&crate::crypto::random_token(32)))
    .bind(&hash)
    .bind(access.device.id.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    let device = device.ok_or(AppError::DeviceChanged)?;
    sqlx::query("DELETE FROM access_redemption_intents WHERE device_id = ?")
        .bind(&device)
        .execute(&mut *tx)
        .await?;
    // The request can be canceled while SQLite commits; the sockets must still hear of it.
    let hub = state.hub.clone();
    tokio::spawn(async move {
        tx.commit().await?;
        hub.sessions_changed();
        AppResult::Ok(())
    })
    .await
    .map_err(|_| AppError::internal("forgetting the session stopped"))??;
    clear_device_cookie(&state)
}

fn clear_device_cookie(state: &AppState) -> AppResult<Response> {
    let cookie = session_cookie_builder(state.config.session_cookie(), String::new())
        .max_age(Duration::seconds(0))
        .build();
    let mut response = Json(AuthStatus {
        authenticated: false,
        device: None,
    })
    .into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie.to_string())
            .map_err(|error| AppError::internal(format!("session cookie: {error}")))?,
    );
    Ok(response)
}

pub fn require_origin(headers: &HeaderMap, expected: &str) -> AppResult<()> {
    let actual = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .ok_or(AppError::Forbidden)?;
    if actual != expected {
        return Err(AppError::Forbidden);
    }
    Ok(())
}

/// [`require_origin`] for requests a page may also send with `navigator.sendBeacon`. A beacon
/// whose body type is CORS-safelisted goes in no-cors mode, and under this Server's
/// `Referrer-Policy: no-referrer` the browser then sends `Origin: null` (or, in older browsers,
/// none). For those the browser's own `Sec-Fetch-Site: same-origin`, which no page script can
/// set, stands in for the Origin; a cross-site or same-site request still fails.
pub fn require_same_origin(headers: &HeaderMap, expected: &str) -> AppResult<()> {
    match headers
        .get(header::ORIGIN)
        .map(|value| value.to_str().unwrap_or_default())
    {
        Some(origin) if origin != "null" => require_origin(headers, expected),
        _ if headers
            .get("sec-fetch-site")
            .is_some_and(|value| value.as_bytes() == b"same-origin") =>
        {
            Ok(())
        }
        _ => Err(AppError::Forbidden),
    }
}

/// Checks the Daemon's bearer credential. Sockets and streams hold the result and close when the
/// credential stops being valid.
pub(crate) async fn authenticate_daemon(
    state: &AppState,
    daemon_id: DaemonId,
    headers: &HeaderMap,
) -> AppResult<DaemonCredential> {
    let credential = state.hub.watch_daemon_credential(daemon_id);
    let token = bearer_token(headers)?;
    let stored: Option<String> =
        sqlx::query_scalar("SELECT credential_hash FROM daemons WHERE id = ?")
            .bind(daemon_id.to_string())
            .fetch_optional(&state.pool)
            .await?;
    if stored.as_deref() != Some(token_hash(token).as_str()) {
        return Err(AppError::Unauthorized);
    }
    Ok(credential)
}

/// The bearer credential a Daemon request carries.
pub(crate) fn bearer_token(headers: &HeaderMap) -> AppResult<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(AppError::Unauthorized)
}

fn session_cookie_builder(kind: SessionCookie, value: String) -> cookie::CookieBuilder<'static> {
    Cookie::build((kind.name(), value))
        .path("/")
        .secure(kind.secure())
        .http_only(true)
        .same_site(SameSite::Strict)
}

/// The `Set-Cookie` value for a session `token`. A remembered session lasts 14 days (matching
/// the Server's idle limit) and is renewed on activity; otherwise the cookie ends with the
/// browser.
pub(crate) fn session_cookie(
    kind: SessionCookie,
    token: &str,
    remember: bool,
) -> AppResult<HeaderValue> {
    let mut cookie = session_cookie_builder(kind, token.to_owned());
    if remember {
        cookie = cookie.max_age(Duration::days(crate::access::DEVICE_IDLE_DAYS));
    }
    HeaderValue::from_str(&cookie.build().to_string())
        .map_err(|error| AppError::internal(format!("session cookie: {error}")))
}

/// The hash of the request's session cookie.
pub(crate) fn session_hash(kind: SessionCookie, headers: &HeaderMap) -> Option<String> {
    session_token(kind, headers).map(|token| token_hash(&token))
}

/// The request's session token, from this Server's cookie name only.
pub(crate) fn session_token(kind: SessionCookie, headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|part| Cookie::parse(part.trim()).ok())
        .find(|cookie| cookie.name() == kind.name())
        .map(|cookie| cookie.value().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        extract::ConnectInfo,
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    /// Invitation codes the attempts below redeem; each works once.
    const CODES: [&str; 4] = ["AAAAA-AAAAA", "BBBBB-BBBBB", "CCCCC-CCCCC", "DDDDD-DDDDD"];

    /// The router with a Host that each of [`CODES`] invites a new device to.
    async fn redeem_app() -> axum::Router {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host(&pool).await;
        for code in CODES {
            crate::tests::harness::add_invite(&pool, daemon, code).await;
        }
        let config = crate::tests::harness::config_at(crate::tests::harness::ORIGIN);
        crate::tests::harness::router(AppState::new(pool, config))
    }

    async fn redeem_from(
        app: &axum::Router,
        peer: &str,
        forwarded: Option<&str>,
        code: &str,
    ) -> Response {
        let mut request = Request::post("/api/access/redeem")
            .header(
                crate::protocol_guard::HEADER,
                crate::tests::harness::TEST_PROTOCOL,
            )
            .header(header::ORIGIN, "https://stoa.example.com")
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(forwarded) = forwarded {
            request = request.header("x-forwarded-for", forwarded);
        }
        let mut request = request
            .body(Body::from(
                serde_json::to_vec(&stoa_protocol::AccessRedeemRequest {
                    intent_id: Some(crate::crypto::random_token(32)),
                    redeem_proof: Some(crate::tests::harness::INVITE_PROOF.into()),
                    encryption_key: Some(crate::tests::harness::DEVICE_KEY.into()),
                    code: code.into(),
                    device_name: "Phone".into(),
                    remember: true,
                    person_name: Some("Owner".into()),
                })
                .unwrap(),
            ))
            .unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(peer.parse::<std::net::SocketAddr>().unwrap()));
        app.clone().oneshot(request).await.unwrap()
    }

    /// Five failures in a row, then the attempt that has to wait.
    async fn exhaust(app: &axum::Router, peer: &str, forwarded: &[&str]) -> Response {
        for attempt in 0..5 {
            let forwarded = forwarded.get(attempt % forwarded.len()).copied();
            let response = redeem_from(app, peer, forwarded, "WRONG-CODE0").await;
            assert_eq!(response.status(), StatusCode::CONFLICT);
        }
        redeem_from(app, peer, forwarded.last().copied(), CODES[0]).await
    }

    fn assert_throttled(response: &Response, seconds: &str) {
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers()[header::RETRY_AFTER], seconds);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    }

    #[test]
    fn waits_double_after_the_free_attempts_and_stop_at_five_minutes() {
        let seconds = std::time::Duration::from_secs;
        assert_eq!(login_wait(4), std::time::Duration::ZERO);
        assert_eq!(login_wait(5), seconds(1));
        assert_eq!(login_wait(6), seconds(2));
        assert_eq!(login_wait(13), seconds(256));
        assert_eq!(login_wait(14), seconds(300));
        assert_eq!(login_wait(u32::MAX), seconds(300));
    }

    #[test]
    fn failures_are_forgotten_after_an_hour_and_tracking_stays_bounded() {
        let attempts = LoginAttempts::default();
        let client: IpAddr = "203.0.113.7".parse().unwrap();
        let start = Instant::now();
        let exhaust = |at: Instant| {
            for _ in 0..FREE_LOGIN_ATTEMPTS {
                attempts.begin(client, at).unwrap();
            }
            attempts.begin(client, at).unwrap_err()
        };
        assert_eq!(exhaust(start), std::time::Duration::from_secs(1));
        // An hour after the last attempt the client starts over with its free attempts.
        let later = start + FORGET_LOGIN_FAILURES;
        assert_eq!(exhaust(later), std::time::Duration::from_secs(1));

        for index in 1..MAX_LOGIN_CLIENTS as u32 {
            attempts
                .begin(IpAddr::from(index.to_be_bytes()), later)
                .unwrap();
        }
        attempts
            .begin("198.51.100.1".parse().unwrap(), later)
            .unwrap();
        let clients = attempts.clients();
        assert_eq!(clients.len(), MAX_LOGIN_CLIENTS);
        // The client that must wait longest is the last one forgotten.
        assert_eq!(clients[&client].count, FREE_LOGIN_ATTEMPTS);
    }

    #[test]
    fn only_a_local_proxy_chooses_the_client_by_forwarded_address() {
        let client = |peer: Option<&str>, forwarded: &[&str]| {
            let mut headers = HeaderMap::new();
            for value in forwarded {
                headers.append("x-forwarded-for", value.parse().unwrap());
            }
            login_client(peer.map(|peer| peer.parse().unwrap()), &headers).to_string()
        };
        assert_eq!(
            client(Some("127.0.0.1:1"), &["1.1.1.1", "2.2.2.2, 3.3.3.3"]),
            "3.3.3.3"
        );
        assert_eq!(client(Some("10.0.0.2:1"), &["4.4.4.4:443"]), "4.4.4.4");
        assert_eq!(client(Some("[fd00::1]:1"), &["::ffff:5.5.5.5"]), "5.5.5.5");
        assert_eq!(
            client(Some("172.18.0.1:1"), &["not an address"]),
            "172.18.0.1"
        );
        assert_eq!(client(Some("172.18.0.1:1"), &[]), "172.18.0.1");
        assert_eq!(client(Some("8.8.8.8:1"), &["6.6.6.6"]), "8.8.8.8");
        assert_eq!(client(Some("[::ffff:8.8.4.4]:1"), &["6.6.6.6"]), "8.8.4.4");
        assert_eq!(
            client(Some("[2001:db8:1:2:3:4:5:6]:1"), &[]),
            "2001:db8:1:2::"
        );
        assert_eq!(client(None, &["6.6.6.6"]), "0.0.0.0");
    }

    #[tokio::test]
    async fn failed_codes_wait_per_client_address_and_success_resets_them() {
        let app = redeem_app().await;
        // Behind the Host's Caddy the peer is local and the last forwarded entry is the client;
        // what the client itself sent before it does not choose the bucket.
        let (proxied, direct, ipv6) = tokio::join!(
            exhaust(&app, "172.18.0.1:40000", &["198.51.100.1, 203.0.113.7"]),
            // A public peer is the client; its forwarded header is ignored.
            exhaust(
                &app,
                "203.0.113.50:5000",
                &["192.0.2.1", "192.0.2.2", "192.0.2.3"]
            ),
            // IPv6 clients are counted by /64.
            exhaust(
                &app,
                "127.0.0.1:40000",
                &["2001:db8:1:2::1", "2001:db8:1:2:ffff::9"]
            ),
        );
        for response in [&proxied, &direct, &ipv6] {
            assert_throttled(response, "1");
        }
        let body: stoa_protocol::ErrorResponse =
            serde_json::from_slice(&to_bytes(proxied.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body.code, "too_many_login_attempts");
        // A request that names no language is answered in English.
        assert_eq!(
            body.message,
            stoa_text::text_in(
                stoa_text::Language::En,
                "server.errors.tooManyLoginAttemptsSeconds",
                &[("count", &1)]
            )
        );

        // Other clients are unaffected.
        for (peer, forwarded, code) in [
            ("172.18.0.1:40001", Some("203.0.113.8"), CODES[0]),
            ("127.0.0.1:40001", Some("2001:db8:1:3::1"), CODES[1]),
            ("198.51.100.20:5000", None, CODES[3]),
        ] {
            let response = redeem_from(&app, peer, forwarded, code).await;
            assert_eq!(response.status(), StatusCode::OK, "{peer} {forwarded:?}");
        }

        // After the wait the next attempt is checked; a success forgets the failures.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let response = redeem_from(&app, "172.18.0.1:40002", Some("203.0.113.7"), CODES[2]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_throttled(
            &exhaust(&app, "172.18.0.1:40002", &["203.0.113.7"]).await,
            "1",
        );
    }

    #[test]
    fn session_cookie_uses_fourteen_days_for_remembered_devices_and_parses_split_headers() {
        let secure = SessionCookie::of(&"https://stoa.example.com".parse().unwrap());
        let remembered = session_cookie(secure, "tok-1", true).unwrap();
        let remembered = remembered.to_str().unwrap();
        assert!(remembered.starts_with("__Host-stoa_session=tok-1;"));
        assert!(remembered.contains("Max-Age=1209600"));
        assert!(remembered.contains("HttpOnly"));
        assert!(remembered.contains("SameSite=Strict"));
        assert!(remembered.contains("Secure"));
        assert!(remembered.contains("Path=/"));

        let temporary = session_cookie(secure, "tok-2", false).unwrap();
        assert!(!temporary.to_str().unwrap().contains("Max-Age"));

        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, "other=1".parse().unwrap());
        headers.append(header::COOKIE, "__Host-stoa_session=tok-3".parse().unwrap());
        assert_eq!(session_token(secure, &headers).as_deref(), Some("tok-3"));
    }

    /// WebKit drops a `Secure` cookie from plain-HTTP loopback, so a Server there names its
    /// cookie without the `__Host-` prefix, and each Server reads only its own name.
    #[test]
    fn a_plain_http_loopback_server_uses_its_own_cookie_without_secure() {
        let secure = SessionCookie::of(&"https://stoa.example.com".parse().unwrap());
        for url in [
            "http://127.0.0.1:5180",
            "http://[::1]:5180",
            "http://localhost:5180",
        ] {
            let loopback = SessionCookie::of(&url.parse().unwrap());
            let set = session_cookie(loopback, "tok", true).unwrap();
            let set = set.to_str().unwrap();
            assert!(set.starts_with("stoa_session=tok;"), "{url}: {set}");
            assert!(!set.contains("Secure"), "{url}: {set}");
            assert!(set.contains("HttpOnly") && set.contains("SameSite=Strict"));
            assert!(set.contains("Path=/"));

            let mut headers = HeaderMap::new();
            headers.append(header::COOKIE, "__Host-stoa_session=other".parse().unwrap());
            assert_eq!(session_token(loopback, &headers), None, "{url}");
            headers.append(header::COOKIE, "stoa_session=tok".parse().unwrap());
            assert_eq!(session_token(loopback, &headers).as_deref(), Some("tok"));
        }
        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, "stoa_session=tok".parse().unwrap());
        assert_eq!(session_token(secure, &headers), None);
    }
}
