pub mod access;
pub mod access_api;
mod agent_attach_timing;
pub mod agent_direct;
pub mod agent_outcomes;
pub mod agent_panes;
pub mod agent_relay;
mod attention_notifications;
pub mod auth;
pub mod closed_items;
pub mod config;
pub mod crypto;
pub mod daemon_maintenance;
pub mod db;
mod device_messages;
pub mod error;
pub mod file_download;
pub mod git;
pub mod hooks;
mod host_keys;
mod host_membership;
pub mod host_preview;
mod host_profile;
mod host_rpc;
pub mod http_metrics;
pub mod hub;
pub mod install;
pub mod installations;
mod key_delivery;
mod key_reset;
pub mod metadata;
mod notification_content;
pub mod notification_feed;
mod notification_ledger;
mod notification_presence;
pub mod notifications;
pub mod otlp_relay;
mod panes;
mod personal_drafts;
pub mod port_tunnel;
mod preview_state;
mod protocol_guard;
pub mod push_relay;
pub mod push_relay_client;
mod rate_limit;
pub mod releases;
mod sealed_sites;
mod session_picker;
pub mod setup_code;
pub mod shares;
mod sql_text;
pub mod state;
mod stored_agents;
pub mod terminal_routes;
pub mod versions;
pub mod visibility;
pub mod websocket;

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::{HeaderValue, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{MethodRouter, get, get_service, post},
};
use serde::Serialize;
use sqlx::SqlitePool;
use tower_http::{
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};

pub use config::ValidatedConfig;
pub use error::{AppError, AppResult};
use hub::Hub;
use notifications::PushNotifications;

#[derive(Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub config: Arc<ValidatedConfig>,
    pub hub: Hub,
    pub push_notifications: Option<PushNotifications>,
    /// Relaying Push for other Servers, when `STOA_PUSH_RELAY_SERVICE` turns it on.
    pub push_relay_service: Option<Arc<push_relay::RelayService>>,
    pub port_tunnel: Arc<port_tunnel::PortTunnel>,
    pub host_previews: Arc<host_preview::HostPreviews>,
    pub file_downloads: Arc<file_download::FileDownloads>,
    pub login_attempts: Arc<auth::LoginAttempts>,
    /// New Host registrations per client address.
    pub host_registrations: Arc<rate_limit::WindowLimit<std::net::IpAddr>>,
    /// The code an empty Server's first Host presents under approval.
    pub setup_code: Arc<setup_code::SetupCode>,
    pub hook_rate_limiter: Arc<hooks::HookRateLimiter>,
    pub shares: Arc<shares::Shares>,
    /// Another Server's release downloads, when `STOA_RELEASES_URL` names one.
    pub release_mirror: releases::ReleaseMirror,
    pub otlp_relay: Arc<otlp_relay::OtlpRelay>,
}

impl AppState {
    pub fn new(pool: SqlitePool, config: ValidatedConfig) -> Self {
        let origin = config.public_url.origin().ascii_serialization();
        let push_notifications = match (&config.fcm_service_account, &config.push_relay) {
            (Some(account), _) => Some(PushNotifications::fcm(account.clone(), origin)),
            (None, Some(relay)) => Some(PushNotifications::relay(
                Arc::new(push_relay_client::RelayClient::new(relay.origin.clone())),
                origin,
            )),
            (None, None) => None,
        };
        let push_relay_service = config
            .push_relay_service
            .then(|| Arc::new(push_relay::RelayService::default()));
        let hub = Hub::new(pool.clone());
        let otlp_relay = Arc::new(otlp_relay::OtlpRelay::new(config.otlp.as_ref()));
        Self {
            pool,
            config: Arc::new(config),
            hub,
            push_notifications,
            push_relay_service,
            port_tunnel: Arc::default(),
            host_previews: Arc::default(),
            file_downloads: Arc::default(),
            login_attempts: Arc::default(),
            host_registrations: Arc::new(install::registration_limit()),
            setup_code: Arc::default(),
            hook_rate_limiter: Arc::default(),
            shares: Arc::default(),
            release_mirror: releases::ReleaseMirror::default(),
            otlp_relay,
        }
    }

    pub fn spawn_background_tasks(&self) {
        access_api::spawn_sweep(self.clone());
        key_reset::restore_expiration_timers(self.clone());
        install::restore_expiry_notices(self.clone());
        host_preview::spawn_cleanup(self.clone());
        versions::spawn_watch(self.clone());
        if let Some(endpoint) = self.config.releases_url.clone() {
            releases::spawn_mirror(endpoint, self.release_mirror.clone());
        }
        if let Some(relay) = self
            .push_notifications
            .as_ref()
            .and_then(PushNotifications::relay_client)
        {
            push_relay_client::spawn_registration(
                self.pool.clone(),
                relay,
                self.config.allowed_origin.clone(),
            );
        }
        if let (Some(push), Some(token_key)) =
            (self.push_notifications.clone(), self.config.push_token_key)
        {
            notifications::spawn_delivery_worker(self.pool.clone(), push, token_key, &self.hub);
        }
    }
}

#[derive(Clone, Copy)]
enum ProtocolGuard {
    Fetch,
    Socket,
    None,
}

type Route = (&'static str, ProtocolGuard, MethodRouter<AppState>);

fn api_routes() -> impl IntoIterator<Item = Route> {
    use ProtocolGuard::{Fetch, None};
    [
        (
            "/agent-routes/{daemon_id}",
            Fetch,
            post(agent_direct::negotiate),
        ),
        (
            "/daemons/{daemon_id}/git-panes",
            None,
            post(git::create).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/session-picker-panes",
            None,
            post(session_picker::create).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/downloads/{session_id}",
            None,
            get(file_download::download),
        ),
        ("/healthz", None, get(health)),
        ("/readyz", None, get(readiness)),
        ("/versions", None, get(versions::get)),
        ("/releases", None, get(releases::list)),
        ("/app-handoff", None, get(app_handoff)),
        (
            "/releases/desktop/{platform}/update",
            None,
            get(releases::desktop_update),
        ),
        (
            "/daemons/{daemon_id}/preview",
            Fetch,
            post(host_preview::open),
        ),
        (
            "/daemons/{daemon_id}/preview/{id}",
            Fetch,
            get(host_preview::status).delete(host_preview::close),
        ),
        (
            "/daemons/{daemon_id}/maintenance",
            Fetch,
            post(daemon_maintenance::start),
        ),
        (
            "/daemons/{daemon_id}/agent-panes/{pane_id}/move-host",
            Fetch,
            post(daemon_maintenance::move_agent_pane),
        ),
        ("/auth/status", None, get(auth::status)),
        ("/auth/logout", Fetch, post(auth::logout)),
        ("/auth/forget-session", Fetch, post(auth::forget_session)),
        (
            "/client-installations",
            Fetch,
            post(installations::register),
        ),
        (
            "/agent-completions",
            None,
            get(notification_feed::subscribe),
        ),
        (
            "/client-installations/{installation_id}/revoke",
            Fetch,
            post(installations::revoke),
        ),
        (
            "/panes/{pane_id}/agent-outcome",
            Fetch,
            post(agent_outcomes::handle),
        ),
        (
            "/panes/{pane_id}/agent-outcome/read",
            Fetch,
            post(agent_outcomes::set_read),
        ),
        (
            "/panes/{pane_id}/notifications",
            Fetch,
            post(agent_outcomes::notifications),
        ),
        (
            "/panes/{pane_id}/personal-draft",
            Fetch,
            post(personal_drafts::handle).layer(DefaultBodyLimit::max(2 * 1024 * 1024)),
        ),
        ("/bootstrap", None, get(state::bootstrap)),
        ("/closed-items", None, get(closed_items::list)),
        (
            "/identities",
            Fetch,
            get(metadata::list).post(metadata::rename),
        ),
        (
            "/daemons/{daemon_id}/identities",
            None,
            get(metadata::work)
                .post(metadata::complete)
                .layer(DefaultBodyLimit::max(
                    stoa_protocol::MAX_SEALED_REQUEST_BYTES,
                )),
        ),
        (
            "/daemons/{daemon_id}/identities/{pane_id}/native",
            None,
            post(metadata::native),
        ),
        (
            "/mutations",
            Fetch,
            post(state::mutate).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REPLACEMENT_BYTES,
            )),
        ),
        (
            "/mutations/{client_id}/{mutation_id}",
            None,
            get(state::mutation_result),
        ),
        // The OTLP relay reads bodies up to its own limit and checks its separate marker.
        ("/otlp/v1/{signal}", None, post(otlp_relay::web)),
        (
            "/daemons/{daemon_id}/otlp/v1/{signal}",
            None,
            post(otlp_relay::daemon),
        ),
        (
            "/terminal-routes/{pane_id}",
            Fetch,
            post(terminal_routes::negotiate),
        ),
        ("/push-relay/messages", None, post(push_relay::send)),
        ("/push-relay/clients", None, post(push_relay::register)),
        (
            "/panes/{pane_id}/shares",
            Fetch,
            get(shares::pane_shares).post(shares::create),
        ),
        (
            "/daemons/{daemon_id}/shares",
            None,
            get(shares::daemon_shares),
        ),
        ("/shares/open", Fetch, post(shares::open)),
        ("/shares/{share_id}", None, get(shares::view)),
        ("/shares/{share_id}/revoke", Fetch, post(shares::revoke)),
        (
            "/shares/{share_id}/forks/{pane_id}/open",
            Fetch,
            post(shares::open_fork),
        ),
        (
            "/shares/{share_id}/downloads/{session_id}",
            None,
            get(shares::download),
        ),
        (
            "/notifications/presence",
            Fetch,
            post(notification_presence::input),
        ),
        (
            "/panes/{id}/notifications/read",
            Fetch,
            post(agent_outcomes::read),
        ),
        ("/access/draft-keys", Fetch, post(personal_drafts::keys)),
        ("/access/activity", Fetch, post(access_api::activity)),
        ("/access/invites", Fetch, post(access_api::invite)),
        ("/access/redeem", Fetch, post(access_api::redeem)),
        (
            "/access/invites/preview",
            None,
            post(access_api::preview_invite),
        ),
        ("/access/devices", None, get(access_api::devices)),
        ("/access/devices/self", Fetch, post(access_api::update_self)),
        (
            "/access/device-messages",
            Fetch,
            get(device_messages::list).post(device_messages::send),
        ),
        (
            "/access/device-messages/{id}/ack",
            Fetch,
            post(device_messages::acknowledge),
        ),
        (
            "/daemons/{daemon_id}/identity",
            None,
            post(host_keys::publish_identity),
        ),
        (
            "/daemons/{daemon_id}/key-state",
            None,
            get(host_keys::key_state),
        ),
        (
            "/daemons/{daemon_id}/key-generations",
            None,
            post(host_keys::prepare_generation).get(host_keys::device_generations),
        ),
        (
            "/daemons/{daemon_id}/profile",
            Fetch,
            post(host_profile::update),
        ),
        (
            "/daemons/{daemon_id}/profile/initialize",
            None,
            post(host_profile::initialize),
        ),
        (
            "/daemons/{daemon_id}/notice-locations/{pane_id}",
            None,
            get(notification_content::location),
        ),
        (
            "/daemons/{daemon_id}/rpc",
            Fetch,
            post(host_rpc::call).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/key-resets",
            None,
            get(key_reset::view).post(key_reset::start),
        ),
        (
            "/daemons/{daemon_id}/key-resets/{reset_id}",
            None,
            get(key_reset::daemon_status),
        ),
        (
            "/daemons/{daemon_id}/request-key-reset",
            Fetch,
            post(key_reset::request),
        ),
        (
            "/key-resets/{reset_id}/approve",
            Fetch,
            post(key_reset::approve),
        ),
        ("/key-resets/{reset_id}/deny", Fetch, post(key_reset::deny)),
        (
            "/daemons/{daemon_id}/removals/ack",
            None,
            post(host_keys::acknowledge_removals),
        ),
        (
            "/daemons/{daemon_id}/key-generations/abandon",
            None,
            post(host_keys::abandon_generation),
        ),
        (
            "/daemons/{daemon_id}/sealed/discard",
            None,
            post(host_keys::discard_sealed).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/key-generations/{generation}/activate",
            None,
            post(host_keys::activate_generation),
        ),
        (
            "/daemons/{daemon_id}/key-generations/{generation}/retire",
            None,
            post(host_keys::retire_generation),
        ),
        (
            "/daemons/{daemon_id}/sealed",
            None,
            get(host_keys::sealed_records)
                .post(host_keys::replace_sealed)
                .layer(DefaultBodyLimit::max(
                    stoa_protocol::MAX_SEALED_REPLACEMENT_BYTES,
                )),
        ),
        (
            "/daemons/{daemon_id}/key-generations/{generation}/envelopes",
            None,
            post(host_keys::publish_envelope),
        ),
        (
            "/daemons/{daemon_id}/envelopes/self",
            Fetch,
            post(host_keys::self_envelope),
        ),
        (
            "/daemons/{daemon_id}/pairings/{invite_id}",
            Fetch,
            get(host_keys::pair_result).post(host_keys::pair_hello),
        ),
        (
            "/daemons/{daemon_id}/deliveries",
            Fetch,
            post(host_keys::queue_delivery).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/access/devices/{device_id}/revoke",
            Fetch,
            post(access_api::revoke),
        ),
        (
            "/daemons/{daemon_id}/invites",
            None,
            post(access_api::daemon_invite),
        ),
        ("/install-sessions", None, post(install::start)),
        ("/install-sessions/pending", None, get(install::pending)),
        (
            "/install-sessions/{session_id}/poll",
            None,
            post(install::poll),
        ),
        (
            "/install-sessions/{user_code}/approve",
            Fetch,
            post(install::approve),
        ),
        (
            "/install-sessions/{user_code}/deny",
            Fetch,
            post(install::deny),
        ),
        (
            "/daemons/{daemon_id}/credential/revoke",
            None,
            post(install::revoke_credential),
        ),
        (
            "/daemons/{daemon_id}/leave",
            Fetch,
            post(access_api::leave_daemon),
        ),
        (
            "/daemons/{daemon_id}/panes/{pane_id}/tag-origin",
            None,
            get(agent_panes::tag_origin),
        ),
        (
            "/daemons/{daemon_id}/layout",
            None,
            get(agent_panes::layout),
        ),
        (
            "/daemons/{daemon_id}/closed-items",
            None,
            get(closed_items::daemon_list),
        ),
        (
            "/daemons/{daemon_id}/closed-items/{id}/restore",
            None,
            post(closed_items::daemon_restore),
        ),
        (
            "/daemons/{daemon_id}/panes/{pane_id}/content",
            None,
            get(agent_panes::work_content),
        ),
        (
            "/daemons/{daemon_id}/panes/{pane_id}/read",
            None,
            post(agent_panes::mark_read),
        ),
        (
            "/daemons/{daemon_id}/panes/{pane_id}/close",
            None,
            post(agent_panes::close).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REPLACEMENT_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/agent-panes",
            None,
            post(agent_panes::create).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/agent-panes/open",
            None,
            post(agent_panes::open).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/agent-panes/{pane_id}/session",
            None,
            post(agent_panes::bind_session).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/agent-panes/{pane_id}/notifications",
            None,
            post(agent_panes::set_notifications),
        ),
        (
            "/daemons/{daemon_id}/subagent-projections",
            None,
            post(agent_panes::create_projection).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        (
            "/daemons/{daemon_id}/agent-forks",
            None,
            post(agent_panes::create_fork).layer(DefaultBodyLimit::max(
                stoa_protocol::MAX_SEALED_REQUEST_BYTES,
            )),
        ),
        // The stateless webhook relay reads up to `hooks::MAX_BODY_BYTES`.
        (
            "/hooks/{daemon_id}/{hook_id}",
            None,
            post(hooks::deliver).layer(DefaultBodyLimit::disable()),
        ),
    ]
}

fn control_routes() -> impl IntoIterator<Item = Route> {
    use ProtocolGuard::{None, Socket};
    [
        ("/client", None, get(websocket::client_upgrade)),
        ("/daemon/{daemon_id}", None, get(websocket::daemon_upgrade)),
        (
            "/daemon/{daemon_id}/terminal",
            None,
            get(websocket::daemon_terminal_upgrade),
        ),
        (
            "/daemon/{daemon_id}/agent",
            None,
            get(websocket::daemon_agent_upgrade),
        ),
        (
            "/terminals",
            Socket,
            get(websocket::terminal_clients_upgrade),
        ),
        ("/agents", Socket, get(agent_relay::upgrade)),
        (
            "/shares/{share_id}/agents",
            Socket,
            get(agent_relay::guest_upgrade),
        ),
        (
            "/daemon/{daemon_id}/browser",
            None,
            get(port_tunnel::daemon_upgrade),
        ),
        (
            "/daemon/{daemon_id}/downloads/{request_id}",
            None,
            get(file_download::daemon_upgrade),
        ),
    ]
}

fn mount_routes(routes: impl IntoIterator<Item = Route>) -> Router<AppState> {
    routes
        .into_iter()
        .fold(Router::new(), |router, (path, guard, route)| {
            let route = match guard {
                ProtocolGuard::Fetch => {
                    route.route_layer(middleware::from_fn(protocol_guard::fetch))
                }
                ProtocolGuard::Socket => {
                    route.route_layer(middleware::from_fn(protocol_guard::socket))
                }
                ProtocolGuard::None => route,
            };
            router.route(path, route)
        })
        .fallback(not_found)
}

pub fn router(state: AppState) -> Router {
    let api = mount_routes(api_routes());
    let control = mount_routes(control_routes());
    let web_root = state.config.web_root.clone();
    let html_preview_frame = ServeFile::new(web_root.join("html-preview-frame.html"));
    let visualization_frame = ServeFile::new(web_root.join("visualization-frame.html"));
    let static_files = ServeDir::new(&web_root)
        .append_index_html_on_directories(false)
        .fallback(ServeFile::new(web_root.join("index.html")));

    Router::new()
        .nest("/api", api)
        .route_service("/html-preview-frame.html", html_preview_frame)
        .route_service("/visualization-frame.html", visualization_frame)
        .route(
            "/shares/{share_id}/open/{handoff_id}",
            get_service(ServeFile::new(web_root.join("index.html"))).route_layer(
                middleware::from_fn_with_state(state.clone(), shares::authorize_handoff),
            ),
        )
        .nest("/ws", control)
        // Asset names are content hashes; a name this Web lacks is missing, never the SPA.
        .nest_service("/assets", ServeDir::new(web_root.join("assets")))
        .route("/.well-known/assetlinks.json", get(android_asset_links))
        .route(push_relay_client::PROOF_PATH, get(push_relay_client::proof))
        .route("/downloads/{product}/{platform}", get(releases::download))
        .route(
            "/downloads/{product}/{platform}/update",
            get(releases::update_package),
        )
        .fallback_service(static_files)
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn(http_metrics::record))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            response_policy,
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            host_preview::dispatch,
        ))
        .layer(middleware::from_fn(protocol_guard::advertise))
        .layer(TraceLayer::new_for_http().make_span_with(request_span))
        .layer(middleware::from_fn(request_language))
        .with_state(state)
}

/// Runs each request in the asking device's language, which its sentences then take
/// (`stoa_text`): `?language=` (WebSocket URLs carry no headers of the page's choosing), else
/// `Accept-Language`, else English.
async fn request_language(request: Request, next: middleware::Next) -> Response {
    let language = request
        .uri()
        .query()
        .and_then(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .find(|(name, _)| name == "language")
                .and_then(|(_, value)| stoa_text::Language::parse(&value))
        })
        .or_else(|| {
            request
                .headers()
                .get(header::ACCEPT_LANGUAGE)
                .and_then(|value| value.to_str().ok())
                .and_then(stoa_text::Language::from_accept_language)
        })
        .unwrap_or_default();
    stoa_text::scope(language, next.run(request)).await
}

/// The span a request is traced in, as tower-http makes it, except that a share link's URL never
/// reaches the logs: it admits requests by URL alone, so it is a secret. Nor does a job webhook's
/// URL, which carries a per-job hook ID.
fn request_log_uri(uri: &Uri) -> String {
    let path = uri.path();
    if path.starts_with("/api/hooks/") {
        "/api/hooks/…".to_owned()
    } else if path.starts_with("/s/") {
        "/s/…".to_owned()
    } else if let Some(page) = path.strip_prefix("/shares/") {
        let id = page
            .split('/')
            .next()
            .and_then(|id| uuid::Uuid::parse_str(id).ok());
        id.map_or_else(|| "/shares/…".to_owned(), |id| format!("/shares/{id}/…"))
    } else {
        uri.to_string()
    }
}

fn request_span(request: &Request) -> tracing::Span {
    let uri = request_log_uri(request.uri());
    tracing::debug_span!(
        "request",
        method = %request.method(),
        uri = %uri,
        version = ?request.version()
    )
}

async fn response_policy(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_owned();
    let immutable_asset = path.starts_with("/assets/");
    // A rollback makes the deployed index older than the browser's cached copy.
    // Conditional requests based on Last-Modified would then return 304 forever,
    // leaving WebViews on the superseded bundle. Only content-addressed assets may
    // use validators; entrypoints and build metadata must return their current body.
    if !immutable_asset {
        request.headers_mut().remove(header::IF_MODIFIED_SINCE);
        request.headers_mut().remove(header::IF_NONE_MATCH);
    }
    let mut response = next.run(request).await;
    let cache_control = if immutable_asset && response.status().is_success() {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    if matches!(
        path.as_str(),
        "/html-preview-frame.html" | "/visualization-frame.html"
    ) {
        // The trusted loader has its own CSP; the artifact it receives runs in an opaque sandbox.
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("frame-ancestors 'self'"),
        );
        headers.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        return response;
    }
    // The markdown renderer parses with a bundled WebAssembly module; compiling it
    // needs 'wasm-unsafe-eval', which still refuses JavaScript eval.
    let mut csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss: blob: data:; img-src 'self' data: blob: stoa-media: http://stoa-media.localhost; media-src 'self' blob: stoa-media: http://stoa-media.localhost; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'self'".to_owned();
    if let Some(base) = &state.config.browser_base
        && state.config.can_embed_host_preview()
    {
        let port = base
            .port()
            .map(|port| format!(":{port}"))
            .unwrap_or_default();
        if let Some(host) = base.host_str() {
            csp.push_str(&format!(" {}://*.{host}{port}", base.scheme()));
        }
    }
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        csp.parse().expect("CSP from validated origins"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

async fn not_found() -> AppError {
    AppError::NotFound
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    status: &'static str,
}

/// Any origin may read this, so the Desktop start page can tell the Server's answer from a proxy's
/// error page, which carries no CORS header. It reveals only that the Server is up.
async fn health() -> impl IntoResponse {
    (
        [(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")],
        Json(Health { status: "ok" }),
    )
}

async fn readiness(State(state): State<AppState>) -> AppResult<Json<Health>> {
    sqlx::query("SELECT 1").execute(&state.pool).await?;
    Ok(Json(Health { status: "ready" }))
}

/// Where this Server's pages hand links to the distribution's apps: its App Link origin for
/// Android and its URL scheme for the Desktop, both from the distribution the Server was built for.
async fn app_handoff() -> Json<stoa_protocol::AppHandoff> {
    Json(stoa_protocol::AppHandoff {
        app_link_origin: stoa_distribution::APP_LINK_ORIGIN.to_owned(),
        url_scheme: stoa_distribution::APP_URL_SCHEME.to_owned(),
    })
}

/// Digital Asset Links for the distribution's Android app (its `applicationId` and the
/// certificates that sign it), so Android hands the app's `autoVerify` App Links to it. Served
/// here so the Web build's SPA fallback never answers it.
async fn android_asset_links() -> Json<serde_json::Value> {
    Json(serde_json::json!([{
        "relation": ["delegate_permission/common.handle_all_urls"],
        "target": {
            "namespace": "android_app",
            "package_name": stoa_distribution::APP_ID,
            "sha256_cert_fingerprints": stoa_distribution::ANDROID_SIGNING_CERTIFICATES,
        },
    }]))
}

#[cfg(test)]
mod tests;
