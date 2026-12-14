//! Share links of Agent Panes (`docs/architecture/pane-sharing.md`). A member makes a link for one
//! Root Agent Pane; whoever opens it becomes that link's guest in their browser and sees, or works
//! in, that Pane alone until the link expires, is revoked or the Pane is gone.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    extract::{ConnectInfo, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use cookie::{Cookie, SameSite};
use sqlx::{Row, SqlitePool};
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{
    PaneShare, PaneShareCreateRequest, PaneShareCreated, PaneShareGuest, PaneShareLifetime,
    PaneShareList, PaneShareMode, SessionCookie, ShareForkOpened, ShareOpenRequest,
    ShareOpenResult, ShareView,
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    AppState,
    access::{self, DeviceKind},
    auth::{self, require_origin},
    crypto::{random_token, token_hash},
    error::{AppError, AppResult},
    panes::PaneLocation,
};

const MAX_GUEST_NAME: usize = 64;
/// Characters of the token kept to tell links apart.
const HINT_LENGTH: usize = 4;
/// Download sessions a guest's socket asked for, kept so the guest may fetch only those.
const MAX_GUEST_DOWNLOADS: usize = 4096;
const GUEST_DOWNLOAD_LIFETIME: Duration = Duration::from_secs(10 * 60);

/// What the Server keeps in memory for share links: revocations that end open guest sockets, and
/// the download sessions guests may fetch.
pub struct Shares {
    revoked: broadcast::Sender<Uuid>,
    downloads: Mutex<HashMap<Uuid, (Uuid, Instant)>>,
    /// Failed attempts at opening a link, per client address, as for invitation codes.
    pub(crate) attempts: auth::LoginAttempts,
}

impl Default for Shares {
    fn default() -> Self {
        Self {
            revoked: broadcast::channel(64).0,
            downloads: Mutex::default(),
            attempts: auth::LoginAttempts::default(),
        }
    }
}

impl Shares {
    pub(crate) fn revocations(&self) -> broadcast::Receiver<Uuid> {
        self.revoked.subscribe()
    }

    pub(crate) fn revoke(&self, share_id: Uuid) {
        let _ = self.revoked.send(share_id);
    }

    fn downloads(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, (Uuid, Instant)>> {
        self.downloads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A download session the Host made for a guest of `share_id`.
    pub(crate) fn allow_download(&self, share_id: Uuid, session_id: Uuid) {
        let now = Instant::now();
        let mut downloads = self.downloads();
        downloads.retain(|_, (_, at)| now.duration_since(*at) < GUEST_DOWNLOAD_LIFETIME);
        if downloads.len() < MAX_GUEST_DOWNLOADS {
            downloads.insert(session_id, (share_id, now));
        }
    }

    pub(crate) fn download_allowed(&self, share_id: Uuid, session_id: Uuid) -> bool {
        self.downloads()
            .get(&session_id)
            .is_some_and(|(share, at)| *share == share_id && at.elapsed() < GUEST_DOWNLOAD_LIFETIME)
    }
}

/// A browser that opened a share link, with the share as it is now.
#[derive(Clone, Debug)]
pub(crate) struct Guest {
    pub share_id: Uuid,
    pub key_share_id: Uuid,
    pub token_hash: String,
    pub pane_id: PaneId,
    pub daemon_id: DaemonId,
    pub mode: PaneShareMode,
    pub expires_at: String,
    /// How long until the share expires.
    pub remaining: Duration,
    /// Whose notifications the guest's requests go to; `None` once that person is gone.
    pub bundle_id: Option<String>,
    pub name: Option<String>,
}

fn mode_text(mode: PaneShareMode) -> &'static str {
    match mode {
        PaneShareMode::Read => "read",
        PaneShareMode::Write => "write",
    }
}

fn mode_from_text(value: &str) -> PaneShareMode {
    if value == "write" {
        PaneShareMode::Write
    } else {
        PaneShareMode::Read
    }
}

fn lifetime_modifier(lifetime: PaneShareLifetime) -> &'static str {
    match lifetime {
        PaneShareLifetime::Hour => "+1 hour",
        PaneShareLifetime::Day => "+1 day",
        PaneShareLifetime::Week => "+7 days",
        PaneShareLifetime::Month => "+30 days",
    }
}

fn parse<T: std::str::FromStr>(value: &str, what: &str) -> AppResult<T>
where
    T::Err: std::fmt::Display,
{
    value
        .parse()
        .map_err(|error| AppError::internal(format!("stored {what}: {error}")))
}

/// A guest's cookie for one share (`SessionCookie::share_name`). One per share, so a browser may
/// be the guest of several links at once.
fn guest_cookie(kind: SessionCookie, share_id: Uuid, token: &str) -> AppResult<HeaderValue> {
    // No Max-Age: the guest ends with the browser window, and with the share.
    let cookie = Cookie::build((kind.share_name(share_id), token.to_owned()))
        .path("/")
        .secure(kind.secure())
        .http_only(true)
        .same_site(SameSite::Strict)
        .build();
    HeaderValue::from_str(&cookie.to_string())
        .map_err(|error| AppError::internal(format!("share cookie: {error}")))
}

fn guest_hash(kind: SessionCookie, headers: &HeaderMap, share_id: Uuid) -> Option<String> {
    let name = kind.share_name(share_id);
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|part| Cookie::parse(part.trim()).ok())
        .find(|cookie| cookie.name() == name)
        .map(|cookie| token_hash(cookie.value()))
}

/// The guest with this cookie hash while its share still opens: unexpired, on a Root Agent Pane.
pub(crate) async fn guest_by_hash(
    pool: &SqlitePool,
    share_id: Uuid,
    token_hash: &str,
) -> AppResult<Option<Guest>> {
    let Some(row) = sqlx::query(
        "SELECT s.pane_id, s.mode, s.expires_at, s.created_by_bundle, g.name, w.daemon_id, s.key_share_id,
                (julianday(s.expires_at) - julianday('now')) * 86400.0 AS remaining
         FROM pane_share_guests g
         JOIN pane_shares s ON s.id = g.share_id
         JOIN panes p ON p.id = s.pane_id
         JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id
         WHERE g.token_hash = ? AND s.id = ?
           AND s.key_share_id IS NOT NULL
           AND json_extract(p.structure_json, '$.type') = 'rootAgent'
           AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(token_hash)
    .bind(share_id.to_string())
    .fetch_optional(pool)
    .await?
    else {
        return Ok(None);
    };
    let remaining: f64 = row.try_get("remaining")?;
    Ok(Some(Guest {
        share_id,
        key_share_id: parse(&row.try_get::<String, _>("key_share_id")?, "share key ID")?,
        token_hash: token_hash.to_owned(),
        pane_id: parse(&row.try_get::<String, _>("pane_id")?, "share pane")?,
        daemon_id: parse(&row.try_get::<String, _>("daemon_id")?, "share daemon")?,
        mode: mode_from_text(&row.try_get::<String, _>("mode")?),
        expires_at: row.try_get("expires_at")?,
        remaining: Duration::from_secs_f64(remaining.max(0.0)),
        bundle_id: row.try_get("created_by_bundle")?,
        name: row.try_get("name")?,
    }))
}

/// The guest of `share_id` this request comes from. Unknown, expired and revoked links all fail
/// as Not Found, so a guest learns nothing of why.
pub(crate) async fn require_guest(
    state: &AppState,
    headers: &HeaderMap,
    share_id: Uuid,
) -> AppResult<Guest> {
    let hash =
        guest_hash(state.config.session_cookie(), headers, share_id).ok_or(AppError::NotFound)?;
    let guest = guest_by_hash(&state.pool, share_id, &hash)
        .await?
        .ok_or(AppError::NotFound)?;
    sqlx::query(
        "UPDATE pane_share_guests SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE token_hash = ?",
    )
    .bind(&hash)
    .execute(&state.pool)
    .await?;
    Ok(guest)
}

/// Inserts a share of `pane_id` and returns its ID and token.
async fn insert_share(
    executor: impl sqlx::SqliteExecutor<'_>,
    pane_id: PaneId,
    mode: PaneShareMode,
    bundle_id: Option<&str>,
    parent: Option<(Uuid, Uuid)>,
    expires_at: &str,
) -> AppResult<(Uuid, String)> {
    let id = Uuid::now_v7();
    let token = random_token(32);
    let hint = token[token.len() - HINT_LENGTH..].to_owned();
    sqlx::query(
        "INSERT INTO pane_shares (id, pane_id, token_hash, hint, mode, created_by_bundle,
                                  forked_from, key_share_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id.to_string())
    .bind(pane_id.to_string())
    .bind(token_hash(&token))
    .bind(hint)
    .bind(mode_text(mode))
    .bind(bundle_id)
    .bind(parent.map(|(id, _)| id.to_string()))
    .bind(parent.map_or(id, |(_, root)| root).to_string())
    .bind(expires_at)
    .execute(executor)
    .await?;
    Ok((id, token))
}

/// Which share links to list.
enum ShareFilter {
    Share(Uuid),
    Pane(PaneId),
    Daemon(DaemonId),
}

async fn shares_where(pool: &SqlitePool, filter: ShareFilter) -> AppResult<Vec<PaneShare>> {
    let (share, pane, daemon) = match filter {
        ShareFilter::Share(id) => (Some(id.to_string()), None, None),
        ShareFilter::Pane(id) => (None, Some(id.to_string()), None),
        ShareFilter::Daemon(id) => (None, None, Some(id.to_string())),
    };
    let rows = sqlx::query(
        "SELECT s.id, s.pane_id, s.mode, s.hint, s.created_at, s.expires_at, s.forked_from
         FROM pane_shares s
         JOIN panes p ON p.id = s.pane_id
         JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id
         WHERE (?1 IS NULL OR s.id = ?1) AND (?2 IS NULL OR s.pane_id = ?2)
           AND (?3 IS NULL OR w.daemon_id = ?3)
           AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         ORDER BY s.created_at DESC",
    )
    .bind(share)
    .bind(pane)
    .bind(daemon)
    .fetch_all(pool)
    .await?;
    let mut shares = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = row.try_get("id")?;
        let guests = sqlx::query(
            "SELECT name, created_at, last_seen_at FROM pane_share_guests
             WHERE share_id = ? ORDER BY created_at",
        )
        .bind(&id)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|guest| {
            Ok(PaneShareGuest {
                name: guest.try_get("name")?,
                opened_at: guest.try_get("created_at")?,
                last_seen_at: guest.try_get("last_seen_at")?,
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
        shares.push(PaneShare {
            id: parse(&id, "share id")?,
            pane_id: parse(&row.try_get::<String, _>("pane_id")?, "share pane")?,
            mode: mode_from_text(&row.try_get::<String, _>("mode")?),
            hint: row.try_get("hint")?,
            created_at: row.try_get("created_at")?,
            expires_at: row.try_get("expires_at")?,
            forked_from: row
                .try_get::<Option<String>, _>("forked_from")?
                .map(|id| parse(&id, "forked share"))
                .transpose()?,
            guests,
        });
    }
    Ok(shares)
}

/// `POST /api/panes/{pane_id}/shares`: a remembered device makes a share link of a Root Agent Pane
/// it may use. The URL is told only now.
pub async fn create(
    State(state): State<AppState>,
    Path(pane_id): Path<PaneId>,
    headers: HeaderMap,
    Json(request): Json<PaneShareCreateRequest>,
) -> AppResult<Json<PaneShareCreated>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = access::require_access(&state, &headers).await?;
    if access.device.kind == DeviceKind::Temporary {
        return Err(AppError::Forbidden);
    }
    let pane = PaneLocation::load(&state.pool, pane_id).await?;
    access.require_daemon(pane.daemon_id()?)?;
    if !matches!(
        pane.structure()?,
        stoa_protocol::PaneStructure::RootAgent { .. }
    ) {
        return Err(AppError::invalid(stoa_text::text!(
            "server.panes.shareAgentOnly"
        )));
    }
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};

    crate::host_keys::decode_fixed::<32>(&request.issue_proof)?;
    let proof_hash = token_hash(&request.issue_proof);
    let id = request.intent_id;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let salt: Option<String> = sqlx::query_scalar(
        "SELECT issue_salt FROM pane_shares WHERE id = ? AND pane_id = ? AND mode = ?
           AND issue_proof_hash = ? AND issued_by_device = ?
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(id.to_string())
    .bind(pane_id.to_string())
    .bind(mode_text(request.mode))
    .bind(&proof_hash)
    .bind(access.device.id.to_string())
    .fetch_optional(&mut *tx)
    .await?
    .flatten();
    let is_new = salt.is_none();
    let salt = salt.unwrap_or_else(|| random_token(32));
    let token = URL_SAFE_NO_PAD.encode(Sha256::digest(format!(
        "stoa/share/issue/v1/{id}/{salt}/{}",
        request.issue_proof
    )));
    if is_new {
        let row = sqlx::query(
            "INSERT INTO pane_shares (
                 id, pane_id, token_hash, hint, mode, created_by_bundle, key_share_id,
                 expires_at, issue_salt, issue_proof_hash, issued_by_device
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?7), ?8, ?9, ?10)
             ON CONFLICT(id) DO NOTHING",
        ).bind(id.to_string()).bind(pane_id.to_string()).bind(token_hash(&token))
            .bind(&token[token.len()-HINT_LENGTH..]).bind(mode_text(request.mode))
            .bind(access.device.bundle_id.to_string()).bind(lifetime_modifier(request.lifetime))
            .bind(&salt).bind(&proof_hash).bind(access.device.id.to_string()).execute(&mut *tx).await?;
        if row.rows_affected() != 1 {
            return Err(AppError::NotFound);
        }
        sqlx::query("INSERT INTO share_key_hosts (key_share_id, daemon_id) VALUES (?, ?)")
            .bind(id.to_string())
            .bind(pane.daemon_id()?.to_string())
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    let url = state
        .config
        .public_url
        .join(&format!("s/{token}"))
        .map_err(|error| AppError::internal(format!("share URL: {error}")))?
        .to_string();
    let share = shares_where(&state.pool, ShareFilter::Share(id))
        .await?
        .pop()
        .ok_or_else(|| AppError::internal("share just made is missing"))?;
    tracing::info!(share_id = %id, %pane_id, mode = mode_text(request.mode), "Share link made");
    Ok(Json(PaneShareCreated { share, url }))
}

/// `GET /api/panes/{pane_id}/shares`: the Pane's links that still open.
pub async fn pane_shares(
    State(state): State<AppState>,
    Path(pane_id): Path<PaneId>,
    headers: HeaderMap,
) -> AppResult<Json<PaneShareList>> {
    let access = access::require_access(&state, &headers).await?;
    access.require_pane(&state.pool, pane_id).await?;
    Ok(Json(PaneShareList {
        shares: shares_where(&state.pool, ShareFilter::Pane(pane_id)).await?,
    }))
}

/// `GET /api/daemons/{daemon_id}/shares`: every link of the Host's Panes that still opens.
pub async fn daemon_shares(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Json<PaneShareList>> {
    let access = access::require_access(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    Ok(Json(PaneShareList {
        shares: shares_where(&state.pool, ShareFilter::Daemon(daemon_id)).await?,
    }))
}

/// `POST /api/shares/{share_id}/revoke`: ends a link of a Pane the device may use, and every
/// guest socket of it at once.
pub async fn revoke(
    State(state): State<AppState>,
    Path(share_id): Path<Uuid>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = access::require_access(&state, &headers).await?;
    let pane_id: String = sqlx::query_scalar("SELECT pane_id FROM pane_shares WHERE id = ?")
        .bind(share_id.to_string())
        .fetch_optional(&state.pool)
        .await?
        .ok_or(AppError::NotFound)?;
    access
        .require_pane(&state.pool, parse(&pane_id, "share pane")?)
        .await?;
    // The request can be canceled while SQLite deletes the link; its guests must still hear of it.
    let revoking = state.clone();
    tokio::spawn(async move {
        sqlx::query("DELETE FROM pane_shares WHERE id = ?")
            .bind(share_id.to_string())
            .execute(&revoking.pool)
            .await?;
        revoking.shares.revoke(share_id);
        AppResult::Ok(())
    })
    .await
    .map_err(|_| AppError::internal("revoking the share stopped"))??;
    tracing::info!(%share_id, by = %access.device.id, "Share link revoked");
    Ok(StatusCode::NO_CONTENT)
}

fn guest_name(value: Option<&str>) -> AppResult<Option<String>> {
    let Some(name) = value.map(str::trim).filter(|name| !name.is_empty()) else {
        return Ok(None);
    };
    if name.chars().count() > MAX_GUEST_NAME || name.chars().any(char::is_control) {
        return Err(AppError::invalid(stoa_text::text!(
            "server.access.nameLength",
            max = MAX_GUEST_NAME
        )));
    }
    Ok(Some(name.to_owned()))
}

async fn add_guest(state: &AppState, share_id: Uuid, name: Option<&str>) -> AppResult<HeaderValue> {
    let token = random_token(32);
    sqlx::query(
        "INSERT INTO pane_share_guests (id, share_id, token_hash, name) VALUES (?, ?, ?, ?)",
    )
    .bind(Uuid::now_v7().to_string())
    .bind(share_id.to_string())
    .bind(token_hash(&token))
    .bind(name)
    .execute(&state.pool)
    .await?;
    guest_cookie(state.config.session_cookie(), share_id, &token)
}

/// `POST /api/shares/open`: makes this browser a guest of the link's share. Attempts are limited
/// per client address like invitation codes; an unknown, expired or revoked link is Not Found.
pub async fn open(
    State(state): State<AppState>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(request): Json<ShareOpenRequest>,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let name = guest_name(request.guest_name.as_deref())?;
    let client = auth::login_client(
        peer.map(|Extension(ConnectInfo(address))| address),
        &headers,
    );
    state
        .shares
        .attempts
        .begin(client, Instant::now())
        .map_err(|retry_after| AppError::TooManyLoginAttempts { retry_after })?;
    let share = sqlx::query(
        "SELECT s.id, s.mode FROM pane_shares s JOIN panes p ON p.id = s.pane_id
         WHERE s.token_hash = ? AND s.key_share_id IS NOT NULL
           AND json_extract(p.structure_json, '$.type') = 'rootAgent'
           AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(token_hash(request.token.trim()))
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    state.shares.attempts.succeed(client);
    let share_id: Uuid = parse(&share.try_get::<String, _>("id")?, "share id")?;
    let mode = mode_from_text(&share.try_get::<String, _>("mode")?);
    if mode == PaneShareMode::Write && name.is_none() {
        return Ok(Json(ShareOpenResult::NameRequired).into_response());
    }
    let cookie = add_guest(&state, share_id, name.as_deref()).await?;
    tracing::info!(%share_id, "Share link opened");
    let mut response = Json(ShareOpenResult::Opened { share_id }).into_response();
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(response)
}

/// The handoff ID is local to the browser. Only the current guest session authorizes the page.
pub(crate) async fn authorize_handoff(
    State(state): State<AppState>,
    Path((share_id, _handoff)): Path<(Uuid, String)>,
    request: Request,
    next: Next,
) -> AppResult<Response> {
    require_guest(&state, request.headers(), share_id).await?;
    Ok(next.run(request).await)
}

/// `GET /api/shares/{share_id}`: the shared Pane as its guest's page shows it.
pub async fn view(
    State(state): State<AppState>,
    Path(share_id): Path<Uuid>,
    headers: HeaderMap,
) -> AppResult<Json<ShareView>> {
    let guest = require_guest(&state, &headers, share_id).await?;
    Ok(Json(ShareView {
        id: share_id,
        pane_id: guest.pane_id,
        mode: guest.mode,
        key_share_id: guest.key_share_id,
        expires_at: guest.expires_at,
        host_online: state.hub.online_daemons().await.contains(&guest.daemon_id),
        guest_name: guest.name,
    }))
}

/// Opens, for a guest, the share the Server made of a Pane that guest forked from its share.
pub(crate) async fn add_fork(
    pool: &SqlitePool,
    guest: &Guest,
    fork_pane_id: PaneId,
) -> AppResult<()> {
    insert_share(
        pool,
        fork_pane_id,
        guest.mode,
        guest.bundle_id.as_deref(),
        Some((guest.share_id, guest.key_share_id)),
        &guest.expires_at,
    )
    .await?;
    tracing::info!(share_id = %guest.share_id, %fork_pane_id, "Guest fork shared");
    Ok(())
}

/// `POST /api/shares/{share_id}/forks/{pane_id}/open`: makes this guest a guest of the share of a
/// Pane forked from its share, with the same name.
pub async fn open_fork(
    State(state): State<AppState>,
    Path((share_id, pane_id)): Path<(Uuid, PaneId)>,
    headers: HeaderMap,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let guest = require_guest(&state, &headers, share_id).await?;
    let fork: String = sqlx::query_scalar(
        "SELECT id FROM pane_shares
         WHERE forked_from = ? AND pane_id = ?
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(share_id.to_string())
    .bind(pane_id.to_string())
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    let fork_id: Uuid = parse(&fork, "forked share")?;
    let cookie = add_guest(&state, fork_id, guest.name.as_deref()).await?;
    let mut response = Json(ShareForkOpened {
        share_id: fork_id,
        key_share_id: guest.key_share_id,
    })
    .into_response();
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(response)
}

/// `GET /api/shares/{share_id}/downloads/{session_id}`: a download the Host prepared for this
/// guest's socket, such as an image sent in the conversation.
pub async fn download(
    State(state): State<AppState>,
    Path((share_id, session_id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let guest = require_guest(&state, &headers, share_id).await?;
    if !state.shares.download_allowed(share_id, session_id) {
        return Err(AppError::NotFound);
    }
    crate::file_download::stream(&state, guest.daemon_id, session_id, headers).await
}

/// Removes expired links with their guests.
pub(crate) async fn sweep(executor: impl sqlx::SqliteExecutor<'_>) -> AppResult<()> {
    sqlx::query(
        "DELETE FROM pane_shares WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .execute(executor)
    .await?;
    Ok(())
}

/// Records that a guest's request asked the Pane for work: its turn notifies the link's maker,
/// or every device of the Host once that person is gone.
pub(crate) async fn record_request(pool: &SqlitePool, guest: &Guest) -> AppResult<()> {
    crate::notification_ledger::request(pool, guest.pane_id, guest.bundle_id.as_deref()).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A guest on a plain-HTTP loopback Server gets a cookie WebKit keeps, and each Server reads
    /// only its own guest cookie name.
    #[test]
    fn a_plain_http_loopback_server_names_its_guest_cookie_without_secure() {
        let share = Uuid::now_v7();
        let secure = SessionCookie::of(&"https://stoa.example.com".parse().unwrap());
        let loopback = SessionCookie::of(&"http://127.0.0.1:5180".parse().unwrap());
        let set = guest_cookie(loopback, share, "tok").unwrap();
        let set = set.to_str().unwrap();
        assert!(
            set.starts_with(&format!("stoa_share_{share}=tok;")),
            "{set}"
        );
        assert!(!set.contains("Secure") && set.contains("HttpOnly"), "{set}");

        let mut headers = HeaderMap::new();
        headers.append(
            header::COOKIE,
            format!("__Host-stoa_share_{share}=other").parse().unwrap(),
        );
        assert_eq!(guest_hash(loopback, &headers, share), None);
        headers.append(
            header::COOKIE,
            format!("stoa_share_{share}=tok").parse().unwrap(),
        );
        assert_eq!(
            guest_hash(loopback, &headers, share),
            Some(token_hash("tok"))
        );
        assert_eq!(
            guest_hash(secure, &headers, share),
            Some(token_hash("other"))
        );
    }
}
