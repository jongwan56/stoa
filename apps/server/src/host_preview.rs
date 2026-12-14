//! Authenticated browser preview origins for a Host's loopback HTTP and WebSocket servers.
//!
//! Each opened preview receives its own wildcard subdomain (`b-<id>.<STOA_BROWSER_BASE>`) so the
//! previewed application never shares an origin, cookies or native bridge with Stoa. Primary-port
//! traffic is served at `/`, while hardcoded calls to other Host loopback ports (`localhost:<port>`,
//! `127.0.0.1:<port>`, `[::1]:<port>`) are intercepted in the browser by a Service Worker and a
//! document-start runtime shim and routed through `/_stoa/p/<port>/...` on the same preview
//! origin.
use std::{
    collections::{HashMap, VecDeque},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, Version, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use cookie::{Cookie, SameSite};
use hyper::body::Body as _;
use hyper_util::rt::TokioIo;
use stoa_domain::DaemonId;
use stoa_protocol::{HostPreviewOpenRequest, HostPreviewSession};
use tokio::sync::{Mutex, Notify};
use url::Url;
use uuid::Uuid;

use crate::{
    AppState,
    auth::require_origin,
    crypto::{random_token, token_hash},
    error::{AppError, AppResult},
};

const HTTPS_COOKIE: &str = "__Host-stoa_preview";
const HTTP_COOKIE: &str = "stoa_preview";
const HTTPS_SITE_COOKIE: &str = "__Host-stoa_preview_site";
const HTTP_SITE_COOKIE: &str = "stoa_preview_site";
const RESERVED_COOKIES: [&str; 6] = [
    stoa_protocol::SessionCookie::NAMES[0],
    stoa_protocol::SessionCookie::NAMES[1],
    HTTPS_COOKIE,
    HTTP_COOKIE,
    HTTPS_SITE_COOKIE,
    HTTP_SITE_COOKIE,
];

const GRANT_LIFETIME: Duration = Duration::from_secs(60);
const IDLE_LIFETIME: Duration = Duration::from_secs(60 * 60);
const MAX_LIFETIME: Duration = Duration::from_secs(8 * 60 * 60);
const MAX_SESSIONS: usize = 64;
const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_INJECT_BODY_BYTES: usize = 16 * 1024 * 1024;
const UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(60);
/// Maximum concurrent HTTP/1.1 streams (active + idle) opened per Daemon tunnel connection.
/// Installed Daemons cap `StreamMux` at 64 total streams across previews and WebSockets;
/// keeping HTTP at 24 leaves 40 streams for WebSockets and close-in-flight overlap even
/// during worst-case full-pool port eviction (`24 + 24 = 48 < 64`).
mod cookies;

const MAX_HTTP_STREAMS_PER_DAEMON: usize = 24;
/// Stay below Node.js/Vite's default 5-second `keepAliveTimeout` to minimize stale-socket races.
const IDLE_HTTP_CONN_TTL: Duration = Duration::from_secs(4);
const POOL_WAIT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct HostPreviews {
    sessions: Mutex<HashMap<Uuid, Session>>,
    /// Wakes the cleanup to schedule a new session's device lapse.
    opened: Notify,
    cookie_profiles: cookies::Profiles,
    pools: std::sync::Mutex<HashMap<DaemonId, Arc<DaemonHttpPool>>>,
}

struct AbortOnDrop(Option<tokio::task::AbortHandle>);

impl AbortOnDrop {
    fn new(handle: tokio::task::AbortHandle) -> Self {
        Self(Some(handle))
    }

    fn handle(&self) -> Option<tokio::task::AbortHandle> {
        self.0.clone()
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

struct DaemonHttpPool {
    registration: Uuid,
    state: std::sync::Mutex<PoolState>,
    notify: Notify,
}

#[derive(Default)]
struct PoolState {
    next_conn_id: u64,
    active: HashMap<u64, (Uuid, Option<tokio::task::AbortHandle>)>,
    idle: VecDeque<IdleHttpConn>,
}

struct IdleHttpConn {
    session_id: Uuid,
    port: u16,
    sender: hyper::client::conn::http1::SendRequest<Body>,
    abort: AbortOnDrop,
    idle_since: Instant,
}

impl PoolState {
    fn alloc_id(&mut self) -> u64 {
        self.next_conn_id = self.next_conn_id.wrapping_add(1);
        self.next_conn_id
    }

    fn prune_expired(&mut self) -> bool {
        let now = Instant::now();
        let before = self.idle.len();
        self.idle.retain(|conn| {
            now.duration_since(conn.idle_since) < IDLE_HTTP_CONN_TTL && !conn.sender.is_closed()
        });
        self.idle.len() < before
    }
}

impl DaemonHttpPool {
    fn new(registration: Uuid) -> Arc<Self> {
        Arc::new(Self {
            registration,
            state: std::sync::Mutex::new(PoolState::default()),
            notify: Notify::new(),
        })
    }

    async fn checkout(self: &Arc<Self>, session_id: Uuid, port: u16) -> AppResult<HttpCheckout> {
        let deadline = tokio::time::Instant::now() + POOL_WAIT_TIMEOUT;
        loop {
            let mut notified = Box::pin(self.notify.notified());
            {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                state.prune_expired();
                if let Some(index) = state
                    .idle
                    .iter()
                    .rposition(|conn| conn.session_id == session_id && conn.port == port)
                {
                    let idle = state.idle.remove(index).expect("checked idle index");
                    let conn_id = state.alloc_id();
                    state
                        .active
                        .insert(conn_id, (session_id, idle.abort.handle()));
                    return Ok(HttpCheckout {
                        pool: Arc::clone(self),
                        conn_id,
                        session_id,
                        port,
                        conn: Some((idle.sender, idle.abort)),
                        reusable: true,
                    });
                }
                if state.active.len() + state.idle.len() >= MAX_HTTP_STREAMS_PER_DAEMON {
                    let _ = state.idle.pop_front();
                }
                if state.active.len() + state.idle.len() < MAX_HTTP_STREAMS_PER_DAEMON {
                    let conn_id = state.alloc_id();
                    state.active.insert(conn_id, (session_id, None));
                    return Ok(HttpCheckout {
                        pool: Arc::clone(self),
                        conn_id,
                        session_id,
                        port,
                        conn: None,
                        reusable: true,
                    });
                }
                // Register waiter before unlocking so a concurrent release cannot be missed.
                notified.as_mut().enable();
            }
            tokio::time::timeout_at(deadline, notified)
                .await
                .map_err(|_| {
                    AppError::Conflict(stoa_text::text!("server.previews.queueTimedOut"))
                })?;
        }
    }

    fn close_session(&self, session_id: Uuid) {
        let evicted_idle = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let before = state.idle.len();
            state.idle.retain(|conn| conn.session_id != session_id);
            for (sid, handle) in state.active.values() {
                if *sid == session_id
                    && let Some(abort) = handle
                {
                    abort.abort();
                }
            }
            state.idle.len() < before
        };
        if evicted_idle {
            self.notify.notify_waiters();
        }
    }

    fn close_all(&self) {
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.idle.clear();
            for (_, handle) in state.active.values() {
                if let Some(abort) = handle {
                    abort.abort();
                }
            }
        }
        self.notify.notify_waiters();
    }

    fn prune_idle(&self) {
        let evicted = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.prune_expired()
        };
        if evicted {
            self.notify.notify_waiters();
        }
    }
}

struct HttpCheckout {
    pool: Arc<DaemonHttpPool>,
    conn_id: u64,
    session_id: Uuid,
    port: u16,
    conn: Option<(hyper::client::conn::http1::SendRequest<Body>, AbortOnDrop)>,
    reusable: bool,
}

impl HttpCheckout {
    fn attach(
        &mut self,
        sender: hyper::client::conn::http1::SendRequest<Body>,
        abort: tokio::task::AbortHandle,
    ) {
        let handle = abort.clone();
        self.conn = Some((sender, AbortOnDrop::new(abort)));
        let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = state.active.get_mut(&self.conn_id) {
            entry.1 = Some(handle);
        }
    }

    fn discard_conn(&mut self) {
        self.conn = None;
        let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = state.active.get_mut(&self.conn_id) {
            entry.1 = None;
        }
    }

    fn sender_mut(&mut self) -> Option<&mut hyper::client::conn::http1::SendRequest<Body>> {
        self.conn.as_mut().map(|(sender, _)| sender)
    }

    fn finish_reusable(mut self) {
        let conn = if self.reusable {
            self.conn.take()
        } else {
            None
        };
        let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
        state.active.remove(&self.conn_id);
        if let Some((sender, abort)) = conn
            && !sender.is_closed()
            && state.active.len() + state.idle.len() < MAX_HTTP_STREAMS_PER_DAEMON
        {
            state.idle.push_back(IdleHttpConn {
                session_id: self.session_id,
                port: self.port,
                sender,
                abort,
                idle_since: Instant::now(),
            });
        }
        drop(state);
        self.pool.notify.notify_one();
    }
}

impl Drop for HttpCheckout {
    fn drop(&mut self) {
        let _ = self.conn.take();
        let removed = {
            let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
            state.active.remove(&self.conn_id).is_some()
        };
        if removed {
            self.pool.notify.notify_one();
        }
    }
}

struct PooledBody {
    inner: hyper::body::Incoming,
    checkout: Option<HttpCheckout>,
}

impl PooledBody {
    fn finish_if_complete(&mut self) {
        if self.inner.is_end_stream()
            && let Some(checkout) = self.checkout.take()
        {
            checkout.finish_reusable();
        }
    }

    fn discard(&mut self) {
        self.checkout.take();
    }
}

impl hyper::body::Body for PooledBody {
    type Data = hyper::body::Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
        match Pin::new(&mut self.inner).poll_frame(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(frame))) => {
                self.finish_if_complete();
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(None) => {
                if let Some(checkout) = self.checkout.take() {
                    checkout.finish_reusable();
                }
                Poll::Ready(None)
            }
            Poll::Ready(Some(Err(error))) => {
                self.discard();
                Poll::Ready(Some(Err(error)))
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.inner.size_hint()
    }
}

impl Drop for PooledBody {
    fn drop(&mut self) {
        self.finish_if_complete();
    }
}

struct ReplayableRequest {
    method: http::Method,
    uri: http::Uri,
    headers: HeaderMap,
}

impl ReplayableRequest {
    fn capture(request: &Request) -> Option<Self> {
        let empty_body =
            request.body().is_end_stream() || request.body().size_hint().exact() == Some(0);
        if matches!(*request.method(), http::Method::GET | http::Method::HEAD) && empty_body {
            Some(Self {
                method: request.method().clone(),
                uri: request.uri().clone(),
                headers: request.headers().clone(),
            })
        } else {
            None
        }
    }

    fn into_request(self) -> Request {
        let mut request = Request::new(Body::empty());
        *request.method_mut() = self.method;
        *request.uri_mut() = self.uri;
        *request.version_mut() = Version::HTTP_11;
        *request.headers_mut() = self.headers;
        request
    }
}

struct Session {
    daemon_id: DaemonId,
    primary_port: u16,
    /// Hash of the Stoa device session that created this preview.
    session_hash: String,
    bundle_id: Uuid,
    cookie_hash: String,
    grant_hash: Option<String>,
    grant_expires: Instant,
    origin: String,
    secure_cookie: bool,
    initial_path: String,
    embedded: bool,
    pane_lease: bool,
    profile: Option<Arc<cookies::Profile>>,
    created: Instant,
    touched: Instant,
    /// When the device session lapses unless it is used again, as last read.
    lapses_at: tokio::time::Instant,
    tasks: Vec<tokio::task::AbortHandle>,
}

impl Drop for Session {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl HostPreviews {
    fn cookie_name(secure: bool) -> &'static str {
        if secure { HTTPS_COOKIE } else { HTTP_COOKIE }
    }

    fn http_pool(&self, daemon_id: DaemonId, registration: Uuid) -> Arc<DaemonHttpPool> {
        let mut pools = self.pools.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pool) = pools.get(&daemon_id)
            && pool.registration == registration
        {
            return Arc::clone(pool);
        }
        let pool = DaemonHttpPool::new(registration);
        pools.insert(daemon_id, Arc::clone(&pool));
        pool
    }

    fn close_session_pools(&self, daemon_id: DaemonId, session_id: Uuid) {
        let pool = {
            let pools = self.pools.lock().unwrap_or_else(|e| e.into_inner());
            pools.get(&daemon_id).cloned()
        };
        if let Some(pool) = pool {
            pool.close_session(session_id);
        }
    }

    fn prune_expired_sessions(&self, sessions: &mut HashMap<Uuid, Session>, now: Instant) {
        let expired: Vec<(Uuid, DaemonId)> = sessions
            .iter()
            .filter(|(_, session)| {
                now.duration_since(session.touched) >= IDLE_LIFETIME
                    || now.duration_since(session.created) >= MAX_LIFETIME
            })
            .map(|(id, session)| (*id, session.daemon_id))
            .collect();
        for (id, daemon_id) in expired {
            sessions.remove(&id);
            self.close_session_pools(daemon_id, id);
        }
    }

    fn prune_all_idle_pools(&self) {
        let pools: Vec<Arc<DaemonHttpPool>> = {
            let pools = self.pools.lock().unwrap_or_else(|e| e.into_inner());
            pools.values().cloned().collect()
        };
        for pool in pools {
            pool.prune_idle();
        }
    }

    /// Drops every preview session and pooled loopback stream for a removed Host.
    pub(crate) async fn forget_daemon(&self, daemon_id: DaemonId) {
        {
            let mut sessions = self.sessions.lock().await;
            sessions.retain(|_, session| session.daemon_id != daemon_id);
        }
        let pool = {
            let mut pools = self.pools.lock().unwrap_or_else(|e| e.into_inner());
            pools.remove(&daemon_id)
        };
        if let Some(pool) = pool {
            pool.close_all();
        }
    }
}

/// Ends preview sessions past their lifetime or idle limit every 30 seconds, and those whose
/// device no longer holds their Host as soon as a change to sessions or grants commits or the
/// device reaches its lapse.
pub fn spawn_cleanup(state: AppState) {
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(30));
        let mut access_changes = state.hub.watch_sessions();
        loop {
            let next_lapse = state
                .host_previews
                .sessions
                .lock()
                .await
                .values()
                .map(|session| session.lapses_at)
                .min();
            let check_access = tokio::select! {
                _ = timer.tick() => false,
                result = access_changes.committed() => {
                    result.expect("the Hub outlives the preview cleanup");
                    true
                }
                () = async {
                    match next_lapse {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                } => true,
                // Its access was just checked; only its lapse needs scheduling.
                () = state.host_previews.opened.notified() => continue,
            };
            state.host_previews.prune_all_idle_pools();
            let entries: Vec<_> = {
                let sessions = state.host_previews.sessions.lock().await;
                sessions
                    .iter()
                    .map(|(id, session)| {
                        (
                            *id,
                            session.session_hash.clone(),
                            session.daemon_id,
                            session.bundle_id,
                            session.created,
                            session.touched,
                        )
                    })
                    .collect()
            };
            for (id, session_hash, daemon_id, bundle_id, created, touched) in entries {
                let mut expired =
                    created.elapsed() >= MAX_LIFETIME || touched.elapsed() >= IDLE_LIFETIME;
                if !expired && check_access {
                    match session_access(&state, &session_hash, daemon_id, bundle_id).await {
                        Ok(Some(access)) => {
                            if let Some(session) =
                                state.host_previews.sessions.lock().await.get_mut(&id)
                            {
                                session.lapses_at = access.lapses_at;
                            }
                        }
                        Ok(None) | Err(_) => expired = true,
                    }
                }
                if expired {
                    state.host_previews.sessions.lock().await.remove(&id);
                    state.host_previews.close_session_pools(daemon_id, id);
                }
            }
        }
    });
}

/// `POST /api/daemons/{daemon_id}/preview`: creates a temporary authenticated preview origin for a
/// loopback HTTP URL on `daemon_id`.
pub async fn open(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<HostPreviewOpenRequest>,
) -> AppResult<Json<HostPreviewSession>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    let base = state
        .config
        .browser_base
        .as_ref()
        .ok_or_else(|| AppError::Conflict(stoa_text::text!("server.previews.noAddress")))?;
    if request.embedded && !state.config.can_embed_host_preview() {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.previews.externalOnly"
        )));
    }
    let (port, path, address) =
        stoa_protocol::parse_preview_loopback(&request.url).map_err(AppError::invalid)?;
    if state
        .port_tunnel
        .native_connection(daemon_id)
        .await
        .is_none()
    {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.previews.hostNotConnected"
        )));
    }
    let id = Uuid::now_v7();
    let base_host = base
        .host_str()
        .ok_or_else(|| AppError::internal("invalid browser preview base"))?;
    let mut origin_url = base.clone();
    origin_url
        .set_host(Some(&format!("b-{}.{}", id.simple(), base_host)))
        .map_err(|_| AppError::internal("invalid preview origin"))?;
    let origin = origin_url.origin().ascii_serialization();
    if origin == state.config.allowed_origin {
        return Err(AppError::internal(
            "preview origin must differ from the Stoa origin",
        ));
    }
    let profile = state
        .host_previews
        .cookie_profiles
        .open(&state, daemon_id, access.device.bundle_id)
        .await?;
    let grant = random_token(32);
    let now = Instant::now();
    let mut sessions = state.host_previews.sessions.lock().await;
    state
        .host_previews
        .prune_expired_sessions(&mut sessions, now);
    if sessions.len() >= MAX_SESSIONS {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.previews.tooMany"
        )));
    }
    sessions.insert(
        id,
        Session {
            daemon_id,
            primary_port: port,
            session_hash: access.session_hash,
            bundle_id: access.device.bundle_id,
            cookie_hash: String::new(),
            grant_hash: Some(token_hash(&grant)),
            grant_expires: now + GRANT_LIFETIME,
            origin: origin.clone(),
            secure_cookie: origin_url.scheme() == "https",
            initial_path: path,
            embedded: request.embedded,
            pane_lease: request.embedded || request.native_pane,
            profile,
            created: now,
            touched: now,
            lapses_at: access.lapses_at,
            tasks: Vec::new(),
        },
    );
    drop(sessions);
    state.host_previews.opened.notify_one();
    Ok(Json(HostPreviewSession {
        id,
        url: format!("{origin}/_stoa/open#{grant}"),
        origin,
        address,
    }))
}

/// Routes requests for `b-<uuid>.<browser_base_host>` to the preview gateway before Stoa's own
/// API/Web router, CSP and body limits run.
pub async fn dispatch(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let Some(base) = state.config.browser_base.as_ref() else {
        return next.run(request).await;
    };
    let Some(base_host) = base.host_str() else {
        return next.run(request).await;
    };
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<http::uri::Authority>().ok())
        .map(|authority| authority.host().to_ascii_lowercase())
        .unwrap_or_default();
    let suffix = format!(".{}", base_host.to_ascii_lowercase());
    let Some(label) = host
        .strip_suffix(&suffix)
        .and_then(|prefix| prefix.strip_prefix("b-"))
    else {
        return next.run(request).await;
    };
    let Ok(id) = Uuid::parse_str(label) else {
        return error_page(
            StatusCode::NOT_FOUND,
            &stoa_text::text!("server.previews.page.sessionNotFound"),
            &stoa_text::text!("server.previews.page.sessionNotFoundDetail"),
            false,
        );
    };
    let app_origin = &state.config.allowed_origin;
    let embedded = state
        .host_previews
        .sessions
        .lock()
        .await
        .get(&id)
        .is_some_and(|session| session.embedded);
    let mut response = match serve(&state, id, request).await {
        Ok(response) => response,
        Err(error) => {
            match &error {
                AppError::NotFound
                | AppError::Unauthorized
                | AppError::Forbidden
                | AppError::InvalidRequest(_) => {
                    tracing::debug!(%error, %id, "host preview request rejected");
                }
                _ => {
                    tracing::warn!(%error, %id, "host preview request failed");
                }
            }
            match error {
                AppError::NotFound => error_page(
                    StatusCode::NOT_FOUND,
                    &stoa_text::text!("server.previews.page.sessionExpired"),
                    &stoa_text::text!("server.previews.page.sessionExpiredDetail"),
                    false,
                ),
                AppError::Unauthorized => error_page(
                    StatusCode::UNAUTHORIZED,
                    &stoa_text::text!("server.previews.page.authRequired"),
                    &stoa_text::text!("server.previews.page.authRequiredDetail"),
                    false,
                ),
                AppError::Forbidden => error_page(
                    StatusCode::FORBIDDEN,
                    &stoa_text::text!("server.previews.page.forbidden"),
                    &stoa_text::text!("server.previews.page.forbiddenDetail"),
                    false,
                ),
                AppError::Conflict(message) => error_page(
                    StatusCode::BAD_GATEWAY,
                    &stoa_text::text!("server.previews.page.unreachable"),
                    &message,
                    true,
                ),
                AppError::InvalidRequest(message) => error_page(
                    StatusCode::BAD_REQUEST,
                    &stoa_text::text!("server.previews.page.badRequest"),
                    &message,
                    false,
                ),
                _ => error_page(
                    StatusCode::BAD_GATEWAY,
                    &stoa_text::text!("server.previews.page.failed"),
                    &stoa_text::text!("server.previews.page.failedDetail"),
                    true,
                ),
            }
        }
    };
    restrict_frame_ancestors(
        response.headers_mut(),
        embedded.then_some(app_origin.as_str()),
    );
    response
}

fn restrict_frame_ancestors(headers: &mut HeaderMap, app_origin: Option<&str>) {
    let has_upstream_ancestors = headers
        .get_all(header::CONTENT_SECURITY_POLICY)
        .iter()
        .filter_map(|policy| policy.to_str().ok())
        .flat_map(|policy| policy.split([';', ',']))
        .filter_map(|directive| directive.split_ascii_whitespace().next())
        .any(|name| name.eq_ignore_ascii_case("frame-ancestors"));
    let mut ancestors = match app_origin {
        Some(origin) => format!("frame-ancestors 'self' {origin}"),
        None => "frame-ancestors 'self'".to_owned(),
    };
    // An enforced frame-ancestors supersedes X-Frame-Options. Carry a legacy restriction into
    // the added policy when the upstream did not already supply its own frame-ancestors.
    if !has_upstream_ancestors {
        let xfo = headers
            .get_all(header::X_FRAME_OPTIONS)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .map(str::trim);
        for option in xfo {
            if option.eq_ignore_ascii_case("deny") {
                ancestors = "frame-ancestors 'none'".to_owned();
                break;
            }
            if option.eq_ignore_ascii_case("sameorigin") {
                ancestors = "frame-ancestors 'self'".to_owned();
            }
        }
    }
    headers.append(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&ancestors).expect("CSP from validated origins"),
    );
}

/// The device session's access while it still holds the preview's Host for the same person.
async fn session_access(
    state: &AppState,
    session_hash: &str,
    daemon_id: DaemonId,
    bundle_id: Uuid,
) -> AppResult<Option<crate::access::Access>> {
    Ok(crate::access::reauthenticate(state, session_hash)
        .await?
        .filter(|access| access.device.bundle_id == bundle_id && access.allows(daemon_id)))
}

async fn open_http_connection(
    mux: &Arc<stoa_transport::StreamMux>,
    target_port: u16,
) -> AppResult<(
    hyper::client::conn::http1::SendRequest<Body>,
    tokio::task::AbortHandle,
)> {
    let stream = mux.open(target_port).await.map_err(|error| {
        tracing::warn!(%error, port = target_port, "host preview tunnel open failed");
        AppError::Conflict(stoa_text::text!(
            "server.previews.portUnreachable",
            port = target_port
        ))
    })?;
    let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|error| {
            tracing::warn!(%error, port = target_port, "host preview http1 handshake failed");
            AppError::Conflict(stoa_text::text!("server.previews.handshakeFailed"))
        })?;
    let connection_task = tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok((sender, connection_task.abort_handle()))
}

fn response_closes_connection(version: Version, headers: &HeaderMap) -> bool {
    let mut has_close = false;
    let mut has_keep_alive = false;
    for value in headers.get_all(header::CONNECTION) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for token in raw.split(',').map(str::trim) {
            if token.eq_ignore_ascii_case("close") {
                has_close = true;
            } else if token.eq_ignore_ascii_case("keep-alive") {
                has_keep_alive = true;
            }
        }
    }
    has_close || (version == Version::HTTP_10 && !has_keep_alive)
}

/// Lets the Pane renew a dead session before a reload, while retaining cookies in a live one.
pub async fn status(
    State(state): State<AppState>,
    Path((daemon_id, id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    let access = crate::access::require_access(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    let mut sessions = state.host_previews.sessions.lock().await;
    state
        .host_previews
        .prune_expired_sessions(&mut sessions, Instant::now());
    if !owned_pane_session(sessions.get(&id), daemon_id, &access) {
        return Err(AppError::NotFound);
    }
    Ok(StatusCode::NO_CONTENT)
}

fn owned_pane_session(
    session: Option<&Session>,
    daemon_id: DaemonId,
    access: &crate::access::Access,
) -> bool {
    session.is_some_and(|session| {
        session.pane_lease
            && session.daemon_id == daemon_id
            && session.session_hash == access.session_hash
            && session.bundle_id == access.device.bundle_id
    })
}

/// Releases capacity immediately when the app discards a preview frame.
pub async fn close(
    State(state): State<AppState>,
    Path((daemon_id, id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    let mut sessions = state.host_previews.sessions.lock().await;
    if owned_pane_session(sessions.get(&id), daemon_id, &access) {
        sessions.remove(&id);
        state.host_previews.close_session_pools(daemon_id, id);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn serve(state: &AppState, id: Uuid, mut request: Request) -> AppResult<Response> {
    let (
        session_hash,
        daemon_id,
        bundle_id,
        origin,
        primary_port,
        secure_cookie,
        embedded,
        profile,
    ) = {
        let mut sessions = state.host_previews.sessions.lock().await;
        state
            .host_previews
            .prune_expired_sessions(&mut sessions, Instant::now());
        let session = sessions.get(&id).ok_or(AppError::NotFound)?;
        (
            session.session_hash.clone(),
            session.daemon_id,
            session.bundle_id,
            session.origin.clone(),
            session.primary_port,
            session.secure_cookie,
            session.embedded,
            session.profile.clone(),
        )
    };
    if session_access(state, &session_hash, daemon_id, bundle_id)
        .await?
        .is_none()
    {
        state.host_previews.sessions.lock().await.remove(&id);
        state.host_previews.close_session_pools(daemon_id, id);
        return Err(AppError::Unauthorized);
    }

    let path = request.uri().path();
    if path == "/_stoa/open" && request.method() == http::Method::GET {
        return Ok(bootstrap_page(
            embedded.then_some(state.config.allowed_origin.as_str()),
        ));
    }
    if path == "/_stoa/auth" && request.method() == http::Method::POST {
        return handle_auth(state, id, &origin, secure_cookie, request).await;
    }

    // Every other route on the preview origin requires the session's preview cookie.
    let presented = preview_cookie(request.headers(), secure_cookie);
    let same_site_cookie = {
        let mut sessions = state.host_previews.sessions.lock().await;
        let session = sessions.get_mut(&id).ok_or(AppError::NotFound)?;
        let valid = presented.as_deref().is_some_and(|token| {
            !session.cookie_hash.is_empty() && token_hash(token) == session.cookie_hash
        });
        if !valid {
            return Err(AppError::Unauthorized);
        }
        session.touched = Instant::now();
        request_cookie(request.headers(), site_cookie_name(secure_cookie))
            .is_some_and(|token| token_hash(&token) == session.cookie_hash)
    };

    if path == "/_stoa/sw.js" && request.method() == http::Method::GET {
        return Ok(service_worker_response(primary_port));
    }

    if matches!(
        *request.method(),
        http::Method::CONNECT | http::Method::TRACE
    ) {
        return Err(AppError::Forbidden);
    }

    let (target_port, upstream_path_and_query) = resolve_upstream_target(
        request.uri().path_and_query().map_or("/", |pq| pq.as_str()),
        primary_port,
    )?;

    if let Some(value) = request.headers().get(header::ORIGIN) {
        let ok = value == origin.as_str()
            || value == "null"
            || is_loopback_origin_header(value.to_str().ok());
        if !ok {
            return Err(AppError::Forbidden);
        }
    }

    let (registration, mux) = state
        .port_tunnel
        .native_connection(daemon_id)
        .await
        .ok_or_else(|| AppError::Conflict(stoa_text::text!("server.previews.reconnecting")))?;

    let websocket = request
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"));
    let worker_script = request
        .headers()
        .get("sec-fetch-dest")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|dest| matches!(dest, "worker" | "sharedworker"));
    let upgrade = websocket.then(|| hyper::upgrade::on(&mut request));

    let referer_port = request
        .headers()
        .get(header::REFERER)
        .and_then(|value| value.to_str().ok())
        .and_then(|referer| secondary_port_from_preview_url(referer, &origin));
    let upstream_origin_port = referer_port.unwrap_or(primary_port);
    let upstream_origin = format!("http://localhost:{upstream_origin_port}");

    let cookie_site = cookies::RequestSite::new(
        request.headers(),
        request.method(),
        &origin,
        same_site_cookie,
    );
    prepare_request_headers(
        request.headers_mut(),
        &origin,
        &upstream_origin,
        primary_port,
        target_port,
        websocket,
    );
    *request.version_mut() = Version::HTTP_11;
    *request.uri_mut() = upstream_path_and_query
        .parse()
        .map_err(|_| AppError::invalid(stoa_text::text!("server.previews.invalidPath")))?;

    let upstream_path = request.uri().path().to_owned();
    if let Some(profile) = &profile {
        profile
            .request_cookies(
                state,
                request.headers_mut(),
                cookie_site,
                target_port,
                &upstream_path,
                secure_cookie,
            )
            .await?;
    }

    if websocket {
        let stream = mux.open(target_port).await.map_err(|error| {
            tracing::warn!(%error, port = target_port, "host preview websocket tunnel open failed");
            AppError::Conflict(stoa_text::text!(
                "server.previews.portUnreachable",
                port = target_port
            ))
        })?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|_| AppError::Conflict(stoa_text::text!("server.previews.handshakeFailed")))?;
        let connection_task = tokio::spawn(async move {
            let _ = connection.with_upgrades().await;
        });
        track(state, id, connection_task.abort_handle()).await?;

        let (parts, body) = request.into_parts();
        let request = Request::from_parts(
            parts,
            Body::new(http_body_util::Limited::new(body, MAX_REQUEST_BODY_BYTES)),
        );
        let mut upstream =
            tokio::time::timeout(UPSTREAM_HEADER_TIMEOUT, sender.send_request(request))
                .await
                .map_err(|_| {
                    AppError::Conflict(stoa_text::text!("server.previews.upstreamTimedOut"))
                })?
                .map_err(|_| {
                    AppError::Conflict(stoa_text::text!("server.previews.upstreamDisconnected"))
                })?;

        if let Some(profile) = &profile
            && let Err(error) = profile
                .response_cookies(
                    state,
                    upstream.headers_mut(),
                    target_port,
                    &upstream_path,
                    secure_cookie,
                )
                .await
        {
            connection_task.abort();
            return Err(error);
        }

        if upstream.status() == StatusCode::SWITCHING_PROTOCOLS {
            let upstream_upgrade = hyper::upgrade::on(&mut upstream);
            let client_upgrade = upgrade.expect("websocket upgrade future");
            let task = tokio::spawn(async move {
                if let (Ok(client_io), Ok(upstream_io)) =
                    tokio::join!(client_upgrade, upstream_upgrade)
                {
                    let _ = tokio::io::copy_bidirectional(
                        &mut TokioIo::new(client_io),
                        &mut TokioIo::new(upstream_io),
                    )
                    .await;
                }
            });
            track(state, id, task.abort_handle()).await?;
        }

        let (mut parts, body) = upstream.into_parts();
        clean_response_headers(
            &mut parts.headers,
            &origin,
            primary_port,
            target_port,
            secure_cookie,
            true,
        );
        return Ok(Response::from_parts(parts, Body::new(body)));
    }

    let pool = state.host_previews.http_pool(daemon_id, registration);
    let mut checkout = pool.checkout(id, target_port).await?;

    if let Some(sender) = checkout.sender_mut() {
        let ready = tokio::time::timeout(Duration::from_secs(2), sender.ready()).await;
        if !matches!(ready, Ok(Ok(()))) {
            checkout.discard_conn();
        }
    }

    let reused = checkout.conn.is_some();
    if !reused {
        let (sender, abort) = open_http_connection(&mux, target_port).await?;
        checkout.attach(sender, abort);
    }

    let replayable = reused
        .then(|| ReplayableRequest::capture(&request))
        .flatten();
    let (parts, body) = request.into_parts();
    let request = Request::from_parts(
        parts,
        Body::new(http_body_util::Limited::new(body, MAX_REQUEST_BODY_BYTES)),
    );

    let first_attempt = tokio::time::timeout(
        UPSTREAM_HEADER_TIMEOUT,
        checkout
            .sender_mut()
            .expect("attached http sender")
            .send_request(request),
    )
    .await;

    let upstream = match first_attempt {
        Ok(Ok(response)) => response,
        Ok(Err(error))
            if reused
                && (error.is_closed() || error.is_incomplete_message() || error.is_canceled()) =>
        {
            let Some(replay) = replayable else {
                tracing::warn!(%error, port = target_port, "host preview reused connection failed");
                return Err(AppError::Conflict(stoa_text::text!(
                    "server.previews.upstreamDisconnected"
                )));
            };
            checkout.discard_conn();
            let (sender, abort) = open_http_connection(&mux, target_port).await?;
            checkout.attach(sender, abort);
            tokio::time::timeout(
                UPSTREAM_HEADER_TIMEOUT,
                checkout
                    .sender_mut()
                    .expect("fresh http sender")
                    .send_request(replay.into_request()),
            )
            .await
            .map_err(|_| AppError::Conflict(stoa_text::text!("server.previews.upstreamTimedOut")))?
            .map_err(|retry_error| {
                tracing::warn!(%retry_error, port = target_port, "host preview retry failed");
                AppError::Conflict(stoa_text::text!("server.previews.upstreamDisconnected"))
            })?
        }
        Ok(Err(error)) => {
            tracing::warn!(%error, port = target_port, "host preview upstream request failed");
            return Err(AppError::Conflict(stoa_text::text!(
                "server.previews.upstreamDisconnected"
            )));
        }
        Err(_) => {
            return Err(AppError::Conflict(stoa_text::text!(
                "server.previews.upstreamTimedOut"
            )));
        }
    };

    if response_closes_connection(upstream.version(), upstream.headers()) {
        checkout.reusable = false;
    }

    let (mut parts, body) = upstream.into_parts();
    if let Some(profile) = &profile {
        profile
            .response_cookies(
                state,
                &mut parts.headers,
                target_port,
                &upstream_path,
                secure_cookie,
            )
            .await?;
    }
    clean_response_headers(
        &mut parts.headers,
        &origin,
        primary_port,
        target_port,
        secure_cookie,
        false,
    );

    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let uncompressed = !parts.headers.contains_key(header::CONTENT_ENCODING);
    let is_html = content_type.starts_with("text/html") && uncompressed;
    let is_worker_js = worker_script
        && uncompressed
        && (content_type.starts_with("text/javascript")
            || content_type.starts_with("application/javascript")
            || content_type.starts_with("application/x-javascript"));

    let body = if is_html {
        let bytes = to_bytes(Body::new(body), MAX_INJECT_BODY_BYTES)
            .await
            .map_err(|_| AppError::Conflict(stoa_text::text!("server.previews.htmlTooLarge")))?;
        checkout.finish_reusable();
        let nonce = random_token(24);
        let mut shim = build_runtime_shim(primary_port, target_port);
        if embedded {
            shim.push_str(&PANE_NAVIGATION_SCRIPT.replace(
                "__APP_ORIGIN__",
                &serde_json::to_string(&state.config.allowed_origin).expect("serialize origin"),
            ));
        }
        let injected = inject_html_shim(&bytes, &nonce, &shim);
        parts.headers.remove(header::CONTENT_LENGTH);
        rewrite_csp(&mut parts.headers, &nonce);
        Body::from(injected)
    } else if is_worker_js {
        let bytes = to_bytes(Body::new(body), MAX_INJECT_BODY_BYTES)
            .await
            .map_err(|_| AppError::Conflict(stoa_text::text!("server.previews.workerTooLarge")))?;
        checkout.finish_reusable();
        let shim = build_runtime_shim(primary_port, target_port);
        let mut combined = Vec::with_capacity(shim.len() + 1 + bytes.len());
        combined.extend_from_slice(shim.as_bytes());
        combined.push(b'\n');
        combined.extend_from_slice(&bytes);
        parts.headers.remove(header::CONTENT_LENGTH);
        Body::from(combined)
    } else if body.is_end_stream() {
        checkout.finish_reusable();
        Body::new(body)
    } else {
        Body::new(PooledBody {
            inner: body,
            checkout: Some(checkout),
        })
    };

    Ok(Response::from_parts(parts, body))
}

async fn handle_auth(
    state: &AppState,
    id: Uuid,
    origin: &str,
    secure_cookie: bool,
    request: Request,
) -> AppResult<Response> {
    require_origin(request.headers(), origin)?;
    let existing_cookie = preview_cookie(request.headers(), secure_cookie);
    let body = to_bytes(request.into_body(), 256)
        .await
        .map_err(|_| AppError::Forbidden)?;
    let grant = std::str::from_utf8(&body)
        .map_err(|_| AppError::Forbidden)?
        .trim();

    let mut sessions = state.host_previews.sessions.lock().await;
    let session = sessions.get_mut(&id).ok_or(AppError::NotFound)?;

    // Reloading `/_stoa/open` after the cookie is already set can jump straight back to the app.
    if grant.is_empty()
        && existing_cookie.as_deref().is_some_and(|c| {
            !session.cookie_hash.is_empty() && token_hash(c) == session.cookie_hash
        })
    {
        session.touched = Instant::now();
        let mut response =
            Json(serde_json::json!({ "path": session.initial_path })).into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok(response);
    }

    if grant.is_empty()
        || session.grant_expires < Instant::now()
        || session.grant_hash.as_deref() != Some(token_hash(grant).as_str())
    {
        return Err(AppError::Forbidden);
    }
    session.grant_hash = None;
    let token = random_token(32);
    session.cookie_hash = token_hash(&token);
    session.touched = Instant::now();

    let mut response = Json(serde_json::json!({ "path": session.initial_path })).into_response();
    let cookie = |name, same_site| {
        let value = Cookie::build((name, token.as_str()))
            .path("/")
            .http_only(true)
            .secure(secure_cookie)
            .same_site(same_site)
            .build()
            .to_string();
        HeaderValue::from_str(&value).map_err(|_| AppError::internal("preview cookie"))
    };
    response.headers_mut().append(
        header::SET_COOKIE,
        cookie(HostPreviews::cookie_name(secure_cookie), SameSite::Lax)?,
    );
    if session.profile.is_some() {
        // Browsers enforce Strict even when they leave out Fetch Metadata and Referer. The
        // extra cookie proves this context while the Lax cookie still authorizes navigation.
        response.headers_mut().append(
            header::SET_COOKIE,
            cookie(site_cookie_name(secure_cookie), SameSite::Strict)?,
        );
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

/// Resolves a preview path into `(target_port, upstream_path_and_query)`.
///
/// - `/_stoa/p/<port>` or `/_stoa/p/<port>/...` routes to `<port>` on the Host.
/// - Any other `/_stoa/...` path is rejected as 404.
/// - All other paths route to `primary_port`.
pub(crate) fn resolve_upstream_target(
    path_and_query: &str,
    primary_port: u16,
) -> AppResult<(u16, String)> {
    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    if let Some(rest) = path.strip_prefix("/_stoa/p/") {
        let (port_str, remainder) = match rest.split_once('/') {
            Some((port, tail)) => (port, format!("/{tail}")),
            None => (rest, "/".to_owned()),
        };
        let port: u16 = port_str
            .parse()
            .ok()
            .filter(|port| *port != 0)
            .ok_or(AppError::NotFound)?;
        let upstream = match query {
            Some(q) => format!("{remainder}?{q}"),
            None => remainder,
        };
        return Ok((port, upstream));
    }
    if path == "/_stoa" || path.starts_with("/_stoa/") {
        return Err(AppError::NotFound);
    }
    Ok((primary_port, path_and_query.to_owned()))
}

fn secondary_port_from_preview_url(raw: &str, origin: &str) -> Option<u16> {
    let url = Url::parse(raw).ok()?;
    if url.origin().ascii_serialization() != origin {
        return None;
    }
    let rest = url.path().strip_prefix("/_stoa/p/")?;
    let port_str = rest.split('/').next()?;
    port_str.parse::<u16>().ok().filter(|port| *port != 0)
}

fn is_loopback_origin_header(value: Option<&str>) -> bool {
    let Some(raw) = value else {
        return false;
    };
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && stoa_protocol::is_preview_loopback_host(url.host_str())
}

async fn track(state: &AppState, id: Uuid, task: tokio::task::AbortHandle) -> AppResult<()> {
    let mut sessions = state.host_previews.sessions.lock().await;
    let Some(session) = sessions.get_mut(&id) else {
        task.abort();
        return Err(AppError::NotFound);
    };
    session.tasks.retain(|handle| !handle.is_finished());
    session.tasks.push(task);
    Ok(())
}

fn site_cookie_name(secure: bool) -> &'static str {
    if secure {
        HTTPS_SITE_COOKIE
    } else {
        HTTP_SITE_COOKIE
    }
}

fn preview_cookie(headers: &HeaderMap, secure: bool) -> Option<String> {
    request_cookie(headers, HostPreviews::cookie_name(secure))
}

fn request_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|header| header.split(';'))
        .filter_map(|part| Cookie::parse(part.trim()).ok())
        .find(|cookie| cookie.name() == name)
        .map(|cookie| cookie.value().to_owned())
}

fn remove_hop_headers(headers: &mut HeaderMap, keep_upgrade: bool) {
    let named: Vec<String> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
        .collect();
    for name in named {
        if keep_upgrade && name == "upgrade" {
            continue;
        }
        if let Ok(header_name) = http::header::HeaderName::from_bytes(name.as_bytes()) {
            headers.remove(header_name);
        }
    }
    for name in [
        header::HeaderName::from_static("keep-alive"),
        header::PROXY_AUTHENTICATE,
        header::PROXY_AUTHORIZATION,
        header::TE,
        header::TRAILER,
        header::TRANSFER_ENCODING,
    ] {
        headers.remove(name);
    }
    if !keep_upgrade {
        headers.remove(header::CONNECTION);
        headers.remove(header::UPGRADE);
    }
}

pub(crate) fn prepare_request_headers(
    headers: &mut HeaderMap,
    preview_origin: &str,
    upstream_origin: &str,
    primary_port: u16,
    target_port: u16,
    websocket: bool,
) {
    remove_hop_headers(headers, websocket);
    for name in [
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "forwarded",
    ] {
        headers.remove(name);
    }
    // Ask upstream for uncompressed payloads so HTML/Worker shim injection always works; Caddy
    // still compresses the public response.
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    if let Ok(host) = HeaderValue::from_str(&format!("localhost:{target_port}")) {
        headers.insert(header::HOST, host);
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
        && origin == preview_origin
        && let Ok(rewritten) = HeaderValue::from_str(upstream_origin)
    {
        headers.insert(header::ORIGIN, rewritten);
    }
    if let Some(referer) = headers.get(header::REFERER).and_then(|v| v.to_str().ok())
        && let Some(rewritten) = rewrite_referer_to_upstream(referer, preview_origin, primary_port)
        && let Ok(value) = HeaderValue::from_str(&rewritten)
    {
        headers.insert(header::REFERER, value);
    }
    let retained_cookies: Vec<String> = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|header| header.split(';'))
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .filter(|part| {
            let name = part.split('=').next().unwrap_or_default().trim();
            !RESERVED_COOKIES.contains(&name)
        })
        .map(String::from)
        .collect();
    headers.remove(header::COOKIE);
    if !retained_cookies.is_empty()
        && let Ok(value) = HeaderValue::from_str(&retained_cookies.join("; "))
    {
        headers.insert(header::COOKIE, value);
    }
}

fn rewrite_referer_to_upstream(
    referer: &str,
    preview_origin: &str,
    primary_port: u16,
) -> Option<String> {
    let url = Url::parse(referer).ok()?;
    if url.origin().ascii_serialization() != preview_origin {
        return None;
    }
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    if let Some(rest) = url.path().strip_prefix("/_stoa/p/") {
        let (port_str, remainder) = match rest.split_once('/') {
            Some((port, tail)) => (port, format!("/{tail}")),
            None => (rest, "/".to_owned()),
        };
        if let Ok(port) = port_str.parse::<u16>()
            && port != 0
        {
            return Some(format!("http://localhost:{port}{remainder}{query}"));
        }
    }
    Some(format!(
        "http://localhost:{primary_port}{}{query}",
        url.path()
    ))
}

pub(crate) fn clean_response_headers(
    headers: &mut HeaderMap,
    preview_origin: &str,
    primary_port: u16,
    target_port: u16,
    secure_cookie: bool,
    websocket: bool,
) {
    remove_hop_headers(headers, websocket);

    // Rewrite redirects targeting Host loopback (any port) or root-relative paths on secondary ports.
    if let Some(location) = headers
        .get(header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        && let Some(rewritten) =
            rewrite_location_to_preview(&location, preview_origin, primary_port, target_port)
        && let Ok(value) = HeaderValue::from_str(&rewritten)
    {
        headers.insert(header::LOCATION, value);
    }

    // Rewrite CORS origin allow-list when upstream echoes http://localhost:<port>.
    if let Some(allow_origin) = headers
        .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        && is_loopback_origin_header(Some(&allow_origin))
        && let Ok(value) = HeaderValue::from_str(preview_origin)
    {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
    }

    // Prevent upstream from reading/overwriting Stoa cookies or escaping the preview origin.
    let cookies: Vec<HeaderValue> = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|raw| sanitize_set_cookie(raw, secure_cookie))
        .filter_map(|clean| HeaderValue::from_str(&clean).ok())
        .collect();
    headers.remove(header::SET_COOKIE);
    for value in cookies {
        headers.append(header::SET_COOKIE, value);
    }
}

pub(crate) fn rewrite_location_to_preview(
    location: &str,
    preview_origin: &str,
    primary_port: u16,
    target_port: u16,
) -> Option<String> {
    if let Ok(url) = Url::parse(location) {
        if matches!(url.scheme(), "http" | "https")
            && stoa_protocol::is_preview_loopback_host(url.host_str())
        {
            let port = url.port_or_known_default().filter(|p| *p != 0)?;
            let suffix = format!(
                "{}{}{}",
                url.path(),
                url.query().map(|q| format!("?{q}")).unwrap_or_default(),
                url.fragment().map(|f| format!("#{f}")).unwrap_or_default()
            );
            return Some(if port == primary_port {
                format!("{preview_origin}{suffix}")
            } else {
                format!("{preview_origin}/_stoa/p/{port}{suffix}")
            });
        }
        return None;
    }
    if target_port != primary_port
        && location.starts_with('/')
        && !location.starts_with("//")
        && !location.starts_with("/_stoa/")
    {
        return Some(format!("{preview_origin}/_stoa/p/{target_port}{location}"));
    }
    None
}

fn sanitize_set_cookie(raw: &str, secure_cookie: bool) -> Option<String> {
    let mut parts = raw.split(';');
    let first = parts.next()?.trim();
    let name = first.split('=').next()?.trim();
    if name.is_empty() || RESERVED_COOKIES.contains(&name) {
        return None;
    }
    let mut cleaned = vec![first.to_owned()];
    for attr in parts {
        let trimmed = attr.trim();
        let lower = trimmed.to_ascii_lowercase();
        if trimmed.is_empty() || lower.starts_with("domain=") {
            continue;
        }
        if !secure_cookie && lower == "secure" {
            continue;
        }
        cleaned.push(trimmed.to_owned());
    }
    Some(cleaned.join("; "))
}

/// Inserts the nonce-scoped runtime shim right after `<head...>` (or after `<!DOCTYPE ...>`, else
/// at byte 0) so it runs before any application script.
pub(crate) fn inject_html_shim(bytes: &[u8], nonce: &str, shim: &str) -> Vec<u8> {
    let tag = format!(r#"<script nonce="{nonce}">{shim}</script>"#);
    let lower = bytes.to_ascii_lowercase();
    let insert_at = find_tag_end(&lower, b"<head")
        .or_else(|| find_tag_end(&lower, b"<!doctype"))
        .unwrap_or(0);
    let mut out = Vec::with_capacity(bytes.len() + tag.len());
    out.extend_from_slice(&bytes[..insert_at]);
    out.extend_from_slice(tag.as_bytes());
    out.extend_from_slice(&bytes[insert_at..]);
    out
}

fn find_tag_end(lower: &[u8], needle: &[u8]) -> Option<usize> {
    let mut pos = 0;
    while pos + needle.len() <= lower.len() {
        let rel = lower[pos..]
            .windows(needle.len())
            .position(|window| window == needle)?;
        let start = pos + rel;
        let after = start + needle.len();
        let boundary = lower
            .get(after)
            .is_none_or(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/');
        if boundary {
            let end = lower[after..].iter().position(|b| *b == b'>')?;
            return Some(after + end + 1);
        }
        pos = after;
    }
    None
}

/// Keeps the upstream document's CSP restrictions while allowing the injected nonce script and
/// rewriting explicit loopback sources (`http://localhost:...`, `ws://localhost:...`) to `'self'`.
pub(crate) fn rewrite_csp(headers: &mut HeaderMap, nonce: &str) {
    let rewritten: Vec<HeaderValue> = headers
        .get_all(header::CONTENT_SECURITY_POLICY)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .map(|policy| rewrite_csp_policy(policy, nonce))
        .filter_map(|policy| HeaderValue::from_str(&policy).ok())
        .collect();
    if rewritten.is_empty() {
        return;
    }
    headers.remove(header::CONTENT_SECURITY_POLICY);
    for value in rewritten {
        headers.append(header::CONTENT_SECURITY_POLICY, value);
    }
}

fn rewrite_csp_policy(policy: &str, nonce: &str) -> String {
    let nonce_token = format!("'nonce-{nonce}'");
    let mut directives: Vec<String> = Vec::new();
    let mut has_script_src = false;
    let mut default_src_tokens: Option<Vec<String>> = None;

    for raw in policy.split(';') {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(name) = parts.next() else {
            continue;
        };
        let lower_name = name.to_ascii_lowercase();
        let mut tokens: Vec<String> = Vec::new();
        for token in parts {
            let mapped = if is_loopback_csp_source(token) {
                "'self'".to_owned()
            } else {
                token.to_owned()
            };
            if mapped == "'self'" && tokens.iter().any(|existing| existing == "'self'") {
                continue;
            }
            tokens.push(mapped);
        }
        if lower_name == "default-src" {
            default_src_tokens = Some(tokens.clone());
        }
        if lower_name == "script-src" {
            has_script_src = true;
            tokens.retain(|token| !token.eq_ignore_ascii_case("'none'"));
            if !tokens.iter().any(|token| token == &nonce_token) {
                tokens.push(nonce_token.clone());
            }
        }
        if tokens.is_empty() {
            directives.push(name.to_owned());
        } else {
            directives.push(format!("{name} {}", tokens.join(" ")));
        }
    }

    if !has_script_src && let Some(mut inherited) = default_src_tokens {
        inherited.retain(|token| !token.eq_ignore_ascii_case("'none'"));
        if !inherited.iter().any(|token| token == &nonce_token) {
            inherited.push(nonce_token);
        }
        directives.push(format!("script-src {}", inherited.join(" ")));
    }
    directives.join("; ")
}

fn is_loopback_csp_source(token: &str) -> bool {
    let Ok(url) = Url::parse(token) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https" | "ws" | "wss")
        && stoa_protocol::is_preview_loopback_host(url.host_str())
}

fn bootstrap_page(parent_origin: Option<&str>) -> Response {
    let script = BOOTSTRAP_JS
        .replace(
            "__APP_ORIGIN__",
            &serde_json::to_string(&parent_origin).expect("serialize origin"),
        )
        .replace(
            "__PANE_UNSUPPORTED__",
            &serde_json::to_string(&stoa_text::text!(
                "server.previews.bootstrap.paneUnsupported"
            ))
            .expect("serialize sentence"),
        )
        .replace(
            "__AUTH_FAILED__",
            &serde_json::to_string(&stoa_text::text!("server.previews.bootstrap.authFailed"))
                .expect("serialize sentence"),
        );
    let nonce = random_token(24);
    let language = stoa_text::current().tag();
    let title = escape_html(&stoa_text::text!("server.previews.bootstrap.title"));
    let heading = escape_html(&stoa_text::text!("server.previews.bootstrap.heading"));
    let status = escape_html(&stoa_text::text!("server.previews.bootstrap.status"));
    let html = format!(
        r#"<!DOCTYPE html>
<html lang="{language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title>
<style>
:root{{color-scheme:light dark;--bg:#f2f2f3;--fg:#18181b;--muted:#68686f;--card:#fff;--ring:rgba(24,24,27,.08)}}
@media(prefers-color-scheme:dark){{:root{{--bg:#0e0e10;--fg:#ececee;--muted:#a1a1aa;--card:#18181b;--ring:rgba(255,255,255,.1)}}}}
body{{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:430 14px/22px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px;box-sizing:border-box}}
main{{width:min(380px,100%);background:var(--card);border-radius:16px;padding:24px;box-shadow:0 0 0 1px var(--ring),0 12px 32px -12px rgba(0,0,0,.2)}}
h1{{margin:0 0 8px;font-size:15px;font-weight:600;line-height:22px}}
p{{margin:0;color:var(--muted)}}
</style>
</head>
<body>
<main><h1>{heading}</h1><p id="status">{status}</p></main>
<script nonce="{nonce}">{script}</script>
</body>
</html>"#
    );
    let mut response = (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        html,
    )
        .into_response();
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        format!(
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-{nonce}'; connect-src 'self'; worker-src 'self'"
        )
        .parse()
        .unwrap(),
    );
    response
}

fn error_page(status: StatusCode, title: &str, message: &str, retryable: bool) -> Response {
    let title = escape_html(title);
    let message = escape_html(message);
    let action = if retryable {
        format!(
            r#"<div class="actions"><button type="button" id="retry">{}</button></div>"#,
            escape_html(&stoa_text::text!("server.previews.page.retry"))
        )
    } else {
        String::new()
    };
    let nonce = random_token(24);
    let language = stoa_text::current().tag();
    let script = if retryable {
        format!(
            r#"<script nonce="{nonce}">document.getElementById('retry')?.addEventListener('click',()=>location.reload());</script>"#
        )
    } else {
        String::new()
    };
    let html = format!(
        r#"<!DOCTYPE html>
<html lang="{language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title} — Stoa</title>
<style>
:root{{color-scheme:light dark;--bg:#f2f2f3;--fg:#18181b;--muted:#68686f;--card:#fff;--ring:rgba(24,24,27,.08);--btn:#1473e6;--btn-fg:#fff}}
@media(prefers-color-scheme:dark){{:root{{--bg:#0e0e10;--fg:#ececee;--muted:#a1a1aa;--card:#18181b;--ring:rgba(255,255,255,.1)}}}}
body{{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:430 14px/22px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px;box-sizing:border-box}}
main{{width:min(420px,100%);background:var(--card);border-radius:16px;padding:24px;box-shadow:0 0 0 1px var(--ring),0 12px 32px -12px rgba(0,0,0,.2)}}
h1{{margin:0 0 8px;font-size:15px;font-weight:600;line-height:22px}}
p{{margin:0;color:var(--muted)}}
.actions{{margin-top:16px;display:flex;justify-content:flex-end}}
button{{appearance:none;border:0;border-radius:8px;background:var(--btn);color:var(--btn-fg);font:500 13px/18px inherit;padding:7px 14px;cursor:pointer}}
</style>
</head>
<body>
<main><h1>{title}</h1><p>{message}</p>{action}</main>
{script}
</body>
</html>"#
    );
    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        html,
    )
        .into_response();
    let script_src = if retryable {
        format!("; script-src 'nonce-{nonce}'")
    } else {
        String::new()
    };
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        format!("default-src 'none'; style-src 'unsafe-inline'{script_src}")
            .parse()
            .unwrap(),
    );
    response
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn service_worker_response(primary_port: u16) -> Response {
    let script = SERVICE_WORKER_TEMPLATE.replace("__PRIMARY_PORT__", &primary_port.to_string());
    (
        [
            (
                header::CONTENT_TYPE,
                "application/javascript; charset=utf-8",
            ),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::HeaderName::from_static("service-worker-allowed"),
                "/",
            ),
        ],
        script,
    )
        .into_response()
}

pub(crate) fn build_runtime_shim(primary_port: u16, current_port: u16) -> String {
    RUNTIME_SHIM_TEMPLATE
        .replace("__PRIMARY_PORT__", &primary_port.to_string())
        .replace("__CURRENT_PORT__", &current_port.to_string())
}

const BOOTSTRAP_JS: &str = r#"
(async()=>{
  const parentOrigin=__APP_ORIGIN__;
  const status=document.getElementById('status');
  const grant=location.hash.slice(1);
  history.replaceState(null,'','/_stoa/open');
  try{
    const res=await fetch('/_stoa/auth',{
      method:'POST',body:grant,credentials:'same-origin',headers:{'Content-Type':'text/plain'}
    });
    if(!res.ok)throw new Error('auth');
    const data=await res.json();
    try{
      const reg=await navigator.serviceWorker.register('/_stoa/sw.js',{scope:'/',updateViaCache:'none'});
      const sw=reg.installing||reg.waiting||reg.active;
      if(sw && sw.state!=='activated'){
        await new Promise(resolve=>{
          const timer=setTimeout(finish,3000);
          function finish(){
            clearTimeout(timer);
            sw.removeEventListener('statechange',check);
            resolve();
          }
          function check(){if(sw.state==='activated'||sw.state==='redundant')finish()}
          sw.addEventListener('statechange',check);
          check();
        });
      }
      if(sw?.state!=='activated')throw new Error('worker');
    }catch(_){
      if(parentOrigin){
        status.textContent=__PANE_UNSUPPORTED__;
        return;
      }
    }
    if(parentOrigin && window.parent!==window){
      window.parent.postMessage({type:'stoa:preview-ready'},parentOrigin);
    }
    location.replace(data.path||'/');
  }catch(_){status.textContent=__AUTH_FAILED__}
})();"#;

// The parent hears only from the exact preview origin and the iframe it opened. The page
// reports its own location; it has no authority to perform any action in Stoa.
const PANE_NAVIGATION_SCRIPT: &str = r#"
;(()=>{
  if(window.parent===window)return;
  const parentOrigin=__APP_ORIGIN__;
  const report=(replace=false)=>window.parent.postMessage(
    {type:'stoa:preview-location',url:location.href,replace},parentOrigin
  );
  for(const name of ['pushState','replaceState']){
    const original=history[name];
    history[name]=function(...args){
      const result=original.apply(this,args);
      report(name==='replaceState');
      return result;
    };
  }
  addEventListener('pageshow',()=>report());
  addEventListener('popstate',()=>report());
  addEventListener('hashchange',()=>report());
  report();
})();"#;

const SERVICE_WORKER_TEMPLATE: &str = r#"const PRIMARY=__PRIMARY_PORT__;
const LOOPBACK=new Set(['localhost','127.0.0.1','[::1]','::1']);
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
function toPreview(raw){
  try{
    const u=new URL(raw);
    if((u.protocol!=='http:'&&u.protocol!=='https:')||!LOOPBACK.has(u.hostname.toLowerCase()))return null;
    const port=Number(u.port||(u.protocol==='https:'?'443':'80'));
    if(!port)return null;
    return port===PRIMARY
      ? self.location.origin+u.pathname+u.search+u.hash
      : self.location.origin+'/_stoa/p/'+port+u.pathname+u.search+u.hash;
  }catch(_){return null}
}
function secondaryPortOf(raw){
  try{
    const u=new URL(raw);
    if(u.origin!==self.location.origin)return null;
    const m=u.pathname.match(/^\/_stoa\/p\/(\d+)(?:\/|$)/);
    if(!m)return null;
    const port=Number(m[1]);
    return port>0&&port<=65535&&port!==PRIMARY?port:null;
  }catch(_){return null}
}
async function proxy(req,target){
  const headers=new Headers(req.headers);
  const init={
    method:req.method,
    headers,
    credentials:'include',
    cache:req.cache==='only-if-cached'&&req.mode!=='same-origin'?'default':req.cache,
    redirect:req.redirect==='manual'?'manual':'follow'
  };
  if(req.method!=='GET'&&req.method!=='HEAD'){
    const buf=await req.arrayBuffer();
    if(buf.byteLength>0)init.body=buf;
  }
  return fetch(target,init);
}
self.addEventListener('fetch',e=>{
  const req=e.request;
  const direct=toPreview(req.url);
  if(direct){
    if(req.mode==='navigate'){
      e.respondWith(Response.redirect(direct,req.method==='GET'||req.method==='HEAD'?302:307));
    }else{
      e.respondWith(proxy(req,direct));
    }
    return;
  }
  try{
    const u=new URL(req.url);
    if(u.origin===self.location.origin&&!u.pathname.startsWith('/_stoa/')&&req.referrer){
      const refPort=secondaryPortOf(req.referrer);
      if(refPort){
        const scoped=self.location.origin+'/_stoa/p/'+refPort+u.pathname+u.search+u.hash;
        if(req.mode==='navigate'){
          e.respondWith(Response.redirect(scoped,req.method==='GET'||req.method==='HEAD'?302:307));
        }else{
          e.respondWith(proxy(req,scoped));
        }
      }
    }
  }catch(_){}
});"#;

const RUNTIME_SHIM_TEMPLATE: &str = r#"(()=>{if(globalThis.__stoaPreviewShim)return;globalThis.__stoaPreviewShim=true;
const PRIMARY=__PRIMARY_PORT__;
const CURRENT=__CURRENT_PORT__;
const LOOPBACK=new Set(['localhost','127.0.0.1','[::1]','::1']);
const ORIGIN=globalThis.location?globalThis.location.origin:'';
const HOST=globalThis.location?globalThis.location.host:'';
const WS_PROTO=globalThis.location&&globalThis.location.protocol==='https:'?'wss:':'ws:';
function prefixFor(port){return port===PRIMARY?'':'/_stoa/p/'+port}
function rewrite(raw,isWs){
  if(typeof raw!=='string'&&!(raw instanceof URL))return null;
  const text=String(raw);
  try{
    const base=globalThis.location?globalThis.location.href:undefined;
    const u=new URL(text,base);
    const proto=u.protocol.toLowerCase();
    const host=u.hostname.toLowerCase();
    if(LOOPBACK.has(host)){
      if(proto==='http:'||proto==='https:'){
        const port=Number(u.port||(proto==='https:'?'443':'80'));
        if(!port)return null;
        return (isWs?WS_PROTO+'//'+HOST:ORIGIN)+prefixFor(port)+u.pathname+u.search+u.hash;
      }
      if(proto==='ws:'||proto==='wss:'){
        const port=Number(u.port||(proto==='wss:'?'443':'80'));
        if(!port)return null;
        return WS_PROTO+'//'+HOST+prefixFor(port)+u.pathname+u.search+u.hash;
      }
    }
    if(CURRENT!==PRIMARY&&u.origin===ORIGIN&&!u.pathname.startsWith('/_stoa/')){
      if(isWs&&(proto==='ws:'||proto==='wss:'||proto==='http:'||proto==='https:')){
        return WS_PROTO+'//'+HOST+'/_stoa/p/'+CURRENT+u.pathname+u.search+u.hash;
      }
      if(!isWs&&(proto==='http:'||proto==='https:')){
        return ORIGIN+'/_stoa/p/'+CURRENT+u.pathname+u.search+u.hash;
      }
    }
  }catch(_){}
  return null;
}
if(typeof globalThis.WebSocket==='function'){
  const NativeWS=globalThis.WebSocket;
  class StoaWebSocket extends NativeWS{
    constructor(url,protocols){
      const next=rewrite(url,true)||url;
      if(protocols===undefined)super(next);
      else super(next,protocols);
    }
  }
  globalThis.WebSocket=StoaWebSocket;
}
if(typeof globalThis.EventSource==='function'){
  const NativeES=globalThis.EventSource;
  class StoaEventSource extends NativeES{
    constructor(url,init){
      const next=rewrite(url,false);
      if(next){
        const opts=Object.assign({},init,{withCredentials:true});
        super(next,opts);
      }else if(init===undefined){
        super(url);
      }else{
        super(url,init);
      }
    }
  }
  globalThis.EventSource=StoaEventSource;
}
if(typeof globalThis.fetch==='function'){
  const nativeFetch=globalThis.fetch.bind(globalThis);
  globalThis.fetch=function(input,init){
    if(typeof input==='string'||input instanceof URL){
      const next=rewrite(input,false);
      if(next){
        const nextInit=Object.assign({},init,{credentials:'include'});
        if(nextInit.mode==='no-cors')delete nextInit.mode;
        return nativeFetch(next,nextInit);
      }
      return nativeFetch(input,init);
    }
    if(input&&typeof input==='object'&&'url' in input){
      const next=rewrite(input.url,false);
      if(next){
        const req=new Request(next,input);
        const nextInit=Object.assign({},init,{credentials:'include'});
        if(nextInit.mode==='no-cors')delete nextInit.mode;
        return nativeFetch(req,nextInit);
      }
    }
    return nativeFetch(input,init);
  };
}
if(typeof globalThis.XMLHttpRequest==='function'){
  const origOpen=globalThis.XMLHttpRequest.prototype.open;
  globalThis.XMLHttpRequest.prototype.open=function(method,url,...rest){
    const next=rewrite(url,false);
    return origOpen.call(this,method,next||url,...rest);
  };
}
if(globalThis.navigator&&typeof globalThis.navigator.sendBeacon==='function'){
  const origBeacon=globalThis.navigator.sendBeacon.bind(globalThis.navigator);
  globalThis.navigator.sendBeacon=function(url,data){
    const next=rewrite(url,false);
    return origBeacon(next||url,data);
  };
}
if(typeof globalThis.Worker==='function'){
  const NativeWorker=globalThis.Worker;
  class StoaWorker extends NativeWorker{
    constructor(url,opts){
      const next=rewrite(url,false)||url;
      if(opts===undefined)super(next);
      else super(next,opts);
    }
  }
  globalThis.Worker=StoaWorker;
}
if(typeof window!=='undefined'&&typeof document!=='undefined'){
  if(typeof window.open==='function'){
    const origOpen=window.open.bind(window);
    window.open=function(url,...rest){
      const next=url==null?null:rewrite(url,false);
      return origOpen(next||url,...rest);
    };
  }
  document.addEventListener('click',e=>{
    if(e.defaultPrevented)return;
    const anchor=e.target&&e.target.closest?e.target.closest('a[href]'):null;
    if(!anchor)return;
    const next=rewrite(anchor.getAttribute('href')||anchor.href,false);
    if(next)anchor.setAttribute('href',next);
  },true);
  document.addEventListener('submit',e=>{
    const form=e.target;
    if(!(form instanceof HTMLFormElement))return;
    const submitter=e.submitter;
    if(submitter&&submitter.hasAttribute&&submitter.hasAttribute('formaction')){
      const next=rewrite(submitter.getAttribute('formaction'),false);
      if(next)submitter.setAttribute('formaction',next);
    }
    if(form.hasAttribute('action')){
      const next=rewrite(form.getAttribute('action'),false);
      if(next)form.setAttribute('action',next);
    }
  },true);
  const rewriteIframe=el=>{
    if(!(el instanceof HTMLIFrameElement))return;
    const raw=el.getAttribute('src');
    const next=raw?rewrite(raw,false):null;
    if(next&&next!==raw)el.setAttribute('src',next);
  };
  const desc=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'src');
  if(desc&&desc.set){
    Object.defineProperty(HTMLIFrameElement.prototype,'src',{
      configurable:true,
      enumerable:desc.enumerable,
      get:desc.get,
      set(v){desc.set.call(this,rewrite(v,false)||v)}
    });
  }
  const obs=new MutationObserver(records=>{
    for(const r of records){
      if(r.type==='attributes')rewriteIframe(r.target);
      else for(const n of r.addedNodes){
        if(n instanceof HTMLIFrameElement)rewriteIframe(n);
        else if(n&&n.querySelectorAll)n.querySelectorAll('iframe[src]').forEach(rewriteIframe);
      }
    }
  });
  obs.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src']});
  if(navigator.serviceWorker&&!navigator.serviceWorker.controller){
    navigator.serviceWorker.register('/_stoa/sw.js',{scope:'/',updateViaCache:'none'}).catch(()=>{});
  }
}})();"#;

#[cfg(test)]
#[path = "host_preview_tests.rs"]
mod tests;
