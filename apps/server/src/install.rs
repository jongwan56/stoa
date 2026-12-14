use std::net::SocketAddr;

use axum::{
    Extension, Json,
    extract::{ConnectInfo, Path, State},
    http::{HeaderMap, StatusCode},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngExt;
use sha2::{Digest, Sha256};
use sqlx::{Row, sqlite::SqliteRow};
use stoa_domain::DaemonId;
use stoa_protocol::{
    InstallApproval, InstallApprovalRequest, InstallPairing, InstallSessionCreated,
    InstallSessionPollRequest, InstallSessionPollResponse, InstallSessionRequest,
    InstallSessionSummary, RedeemedPairing, ServerMessage,
};
use uuid::Uuid;

use crate::{
    AppState,
    auth::require_origin,
    config::HostRegistration,
    crypto::{random_token, token_hash},
    error::{AppError, AppResult},
    rate_limit::WindowLimit,
    state::host_display_name,
};

const USER_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/// New Host registrations one client address may start per hour.
pub(crate) fn registration_limit() -> WindowLimit<std::net::IpAddr> {
    WindowLimit::new(10, std::time::Duration::from_secs(60 * 60), 4096)
}

/// Whether this Server is empty: no Host that has ever connected, and no remembered device that
/// has not lapsed, which stays when its last Host is removed and could approve the next one. A
/// Host whose installer never collected its credential, or never started with it, does not count,
/// so an interrupted first install can be retried with a new code; the orphan sweep removes it.
async fn is_empty(executor: impl sqlx::SqliteExecutor<'_>) -> AppResult<bool> {
    Ok(!sqlx::query_scalar::<_, bool>(concat!(
        "SELECT EXISTS(SELECT 1 FROM daemons WHERE last_seen_at IS NOT NULL)
             OR EXISTS(SELECT 1 FROM access_devices
                       WHERE kind = 'device' AND last_active_at > ",
        crate::access::device_lapse!("'now'"),
        ")"
    ))
    .fetch_one(executor)
    .await?)
}

/// Under approval, keeps a setup code for the first Host while the Server is empty, printing a
/// new one when it starts or becomes empty.
pub(crate) async fn refresh_setup_code(state: &AppState) -> AppResult<()> {
    if state.config.host_registration == HostRegistration::Approval {
        // Under the write lock, so that a Host registered or removed meanwhile cannot leave the
        // code as an earlier check found the Server.
        let mut transaction = state.pool.begin_with("BEGIN IMMEDIATE").await?;
        let empty = is_empty(&mut *transaction).await?;
        state.setup_code.refresh(empty, &state.config.public_url);
        transaction.rollback().await?;
    }
    Ok(())
}

/// How a new install session begins.
enum Admission {
    /// A relink, which a remembered device with access to that Host approves.
    Relink(DaemonId),
    /// A new Host registered at once.
    Registered(DaemonId),
    /// A new Host waiting for a remembered device on this Server to approve it.
    AwaitingApproval,
}

/// How long an install session waits for approval: `expires_at` in `start`.
const SESSION_LIFETIME: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Tells the devices that list a session's approval that it left the list at its expiry, so they
/// read the list again on the Server's clock rather than their own.
fn announce_expiry(state: AppState, daemon_id: Option<DaemonId>, after: std::time::Duration) {
    tokio::spawn(async move {
        // Expiry is checked with second precision, so a moment later the session is gone.
        tokio::time::sleep(after + std::time::Duration::from_secs(1)).await;
        state
            .hub
            .send(ServerMessage::PendingInstallsChanged { daemon_id });
    });
}

/// After a restart, the sessions still waiting announce their expiry again.
pub(crate) fn restore_expiry_notices(state: AppState) {
    tokio::spawn(async move {
        let pending: Result<Vec<(Option<String>, i64)>, _> = sqlx::query_as(
            "SELECT requested_daemon_id, MAX(0, unixepoch(expires_at) - unixepoch())
             FROM daemon_install_sessions
             WHERE status = 'pending' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        )
        .fetch_all(&state.pool)
        .await;
        match pending {
            Ok(rows) => {
                for (daemon_id, seconds) in rows {
                    let daemon_id = match daemon_id.map(|id| id.parse()).transpose() {
                        Ok(daemon_id) => daemon_id,
                        Err(error) => {
                            tracing::error!(%error, "Stored install session names an invalid Host");
                            continue;
                        }
                    };
                    announce_expiry(
                        state.clone(),
                        daemon_id,
                        std::time::Duration::from_secs(seconds as u64),
                    );
                }
            }
            Err(error) => tracing::warn!(%error, "Could not restore install session expiries"),
        }
    });
}

pub async fn start(
    State(state): State<AppState>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(request): Json<InstallSessionRequest>,
) -> AppResult<Json<InstallSessionCreated>> {
    validate_metadata(&request)?;
    if let Some(verifier) = &request.verifier {
        crate::host_keys::decode_fixed::<32>(verifier)?;
    }
    let setup_code = crate::setup_code::Presented::new(request.setup_code.as_deref());
    if request.existing_daemon_id.is_none() {
        if state.config.host_registration == HostRegistration::Closed {
            return Err(AppError::HostRegistrationClosed);
        }
        let client = crate::auth::login_client(
            peer.map(|Extension(ConnectInfo(address))| address),
            &headers,
        );
        state
            .host_registrations
            .take(&client, std::time::Instant::now())
            .map_err(|retry_after| AppError::TooManyRequests { retry_after })?;
    }
    cleanup_expired(&state).await?;
    let session_id = Uuid::now_v7();
    let polling_secret = random_token(32);
    let user_code = user_code();
    let verification_url = state
        .config
        .public_url
        .join(&format!("install/approve/{user_code}"))
        .map_err(|error| AppError::internal(format!("verification URL: {error}")))?
        .to_string();

    // Immediate, so that each setup code admits one Host and the Host it admits is the Server's
    // only first Host (see `revoke_unconnected_hosts`).
    // The write lock is taken with the Host key delivery barrier, since superseding a Host can
    // take it from the devices a grant gave it to.
    let (key_change, mut transaction) = state.hub.key_delivery.begin(&state.pool).await?;
    let mut superseded = Superseded::default();
    let admission = match request.existing_daemon_id {
        Some(daemon_id) => Admission::Relink(daemon_id),
        None => {
            if state.config.host_registration == HostRegistration::Open {
                Admission::Registered(DaemonId::new())
            } else if is_empty(&mut *transaction).await? {
                // Nobody could approve the first Host, so its installer shows the code the
                // Server printed for its operator.
                state
                    .setup_code
                    .spend(&setup_code, &state.config.public_url)?;
                superseded = revoke_unconnected_hosts(&mut transaction).await?;
                Admission::Registered(DaemonId::new())
            } else if request.hostname.is_none() || request.verifier.is_none() {
                // A new Host is approved from the link its install prints, whose secret the
                // verifier checks; a Daemon that sends neither cannot be approved.
                return Err(AppError::HostApprovalUnsupported);
            } else {
                Admission::AwaitingApproval
            }
        }
    };
    if let Admission::Registered(daemon_id) = admission {
        sqlx::query("INSERT INTO daemons(id, revision) VALUES (?, 0)")
            .bind(daemon_id.to_string())
            .execute(&mut *transaction)
            .await?;
    }
    // Approvers see which machine asks; nothing is kept once the request is decided.
    let (hostname, platform, architecture) = match admission {
        Admission::Registered(_) => ("", "", ""),
        Admission::Relink(_) | Admission::AwaitingApproval => (
            request
                .hostname
                .as_deref()
                .expect("validated hostname")
                .trim(),
            request.platform.trim(),
            request.architecture.trim(),
        ),
    };
    let registered = match admission {
        Admission::Registered(daemon_id) => Some(daemon_id),
        Admission::Relink(_) | Admission::AwaitingApproval => None,
    };
    // Only a new Host that waits for approval pairs with the device approving it.
    let verifier = match admission {
        Admission::AwaitingApproval => request.verifier.as_deref(),
        Admission::Relink(_) | Admission::Registered(_) => None,
    };
    let expires_at: String = sqlx::query_scalar(
        "INSERT INTO daemon_install_sessions(
            id, polling_secret_hash, user_code, hostname, platform, architecture, daemon_version,
            requested_daemon_id, status, approved_daemon_id, verifier, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 minutes'))
         RETURNING expires_at",
    )
    .bind(session_id.to_string())
    .bind(token_hash(&polling_secret))
    .bind(&user_code)
    .bind(hostname)
    .bind(platform)
    .bind(architecture)
    .bind(request.daemon_version.trim())
    .bind(request.existing_daemon_id.map(|id| id.to_string()))
    .bind(if registered.is_some() {
        "approved"
    } else {
        "pending"
    })
    .bind(registered.map(|id| id.to_string()))
    .bind(verifier)
    .fetch_one(&mut *transaction)
    .await?;
    key_change
        .commit(&state.hub, transaction, &superseded.departed, None)
        .await?;
    crate::host_membership::changed(&state, superseded.departed).await;
    for daemon_id in superseded.revoked {
        state.hub.disconnect_daemon(daemon_id);
        tracing::info!(%daemon_id, "Unconnected first Host revoked by a newer setup code");
    }
    match admission {
        Admission::Relink(daemon_id) => {
            state.hub.send(ServerMessage::PendingInstallsChanged {
                daemon_id: Some(daemon_id),
            });
            announce_expiry(state.clone(), Some(daemon_id), SESSION_LIFETIME);
        }
        Admission::AwaitingApproval => {
            state
                .hub
                .send(ServerMessage::PendingInstallsChanged { daemon_id: None });
            announce_expiry(state.clone(), None, SESSION_LIFETIME);
        }
        Admission::Registered(daemon_id) => tracing::info!(%daemon_id, "Daemon registered"),
    }
    Ok(Json(InstallSessionCreated {
        session_id,
        polling_secret,
        user_code,
        verification_url,
        interval_seconds: 2,
        expires_at,
    }))
}

/// Revokes every Host of an empty Server whose Daemon never connected, such as one an earlier
/// setup code registered for an install whose response was lost: it can no longer collect its
/// credential or connect, the device invitations its credential issued (`stoa daemon pair`), the
/// only thing it could issue that grants access, are deleted, and so are the grants a temporary
/// device already took from one, so the Host a newer code registers is the only first Host. With
/// no grant left, its record goes with the orphan sweep.
async fn revoke_unconnected_hosts(
    transaction: &mut sqlx::SqliteConnection,
) -> AppResult<Superseded> {
    sqlx::query(
        "UPDATE daemon_install_sessions SET status = 'denied'
         WHERE status = 'approved'
           AND approved_daemon_id IN (SELECT id FROM daemons WHERE last_seen_at IS NULL)",
    )
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "DELETE FROM access_invites
         WHERE kind = 'daemon' AND issue_token_hash IS NULL AND redeemed_at IS NULL
           AND daemon_id IN (SELECT id FROM daemons WHERE last_seen_at IS NULL)",
    )
    .execute(&mut *transaction)
    .await?;
    // The devices that lose the Host lose what a membership loss always takes: their pending
    // pairings, and the redemption receipts a retried redemption would read.
    let departing: Vec<(String, String)> = sqlx::query_as(
        "SELECT g.daemon_id, d.id FROM access_grants g
         JOIN access_devices d ON d.bundle_id = g.bundle_id
         JOIN daemons h ON h.id = g.daemon_id
         WHERE h.last_seen_at IS NULL",
    )
    .fetch_all(&mut *transaction)
    .await?;
    sqlx::query(
        "DELETE FROM access_grants
         WHERE daemon_id IN (SELECT id FROM daemons WHERE last_seen_at IS NULL)",
    )
    .execute(&mut *transaction)
    .await?;
    let departed = crate::host_membership::record(transaction, departing).await?;
    let revoked = sqlx::query_scalar::<_, String>(
        "UPDATE daemons SET credential_hash = NULL
         WHERE last_seen_at IS NULL AND credential_hash IS NOT NULL
         RETURNING id",
    )
    .fetch_all(&mut *transaction)
    .await?
    .iter()
    .map(|id| stored_daemon_id(id))
    .collect::<AppResult<_>>()?;
    Ok(Superseded { revoked, departed })
}

/// What superseding never-connected Hosts changed.
#[derive(Default)]
struct Superseded {
    /// The Hosts whose credential was revoked, whose connections are to be dropped.
    revoked: Vec<DaemonId>,
    /// The Hosts devices lost, whose key holders change.
    departed: Vec<DaemonId>,
}

/// Records that the Host's Daemon has connected, which makes the Server no longer empty, and
/// drops any setup code with it. A Host whose credential a newer setup code revoked meanwhile is
/// refused, so it never makes the Server non-empty.
pub(crate) async fn mark_connected(state: &AppState, daemon_id: DaemonId) -> AppResult<String> {
    let mut transaction = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let seen: String = sqlx::query_scalar(
        "UPDATE daemons
         SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND credential_hash IS NOT NULL RETURNING last_seen_at",
    )
    .bind(daemon_id.to_string())
    .fetch_optional(&mut *transaction)
    .await?
    .ok_or(AppError::Unauthorized)?;
    state.setup_code.clear();
    transaction.commit().await?;
    Ok(seen)
}

pub async fn poll(
    State(state): State<AppState>,
    Path(session_id): Path<Uuid>,
    Json(request): Json<InstallSessionPollRequest>,
) -> AppResult<Json<InstallSessionPollResponse>> {
    let mut transaction = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(
        "SELECT s.status, s.expires_at, s.approved_daemon_id, s.approval_invite_id,
                d.id AS approving_device, d.name AS approving_device_name,
                s.last_polled_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second')
                   OR s.last_polled_at IS NULL AS poll_allowed
         FROM daemon_install_sessions s LEFT JOIN access_devices d ON d.id = s.approved_by_device
         WHERE s.id = ? AND s.polling_secret_hash = ?",
    )
    .bind(session_id.to_string())
    .bind(token_hash(&request.polling_secret))
    .fetch_optional(&mut *transaction)
    .await?;
    let Some(row) = row else {
        return Err(AppError::Unauthorized);
    };
    let poll_allowed: bool = row.try_get("poll_allowed")?;
    if !poll_allowed {
        return Err(AppError::invalid(stoa_text::text!(
            "server.install.pollTooSoon"
        )));
    }
    sqlx::query(
        "UPDATE daemon_install_sessions
         SET last_polled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
    )
    .bind(session_id.to_string())
    .execute(&mut *transaction)
    .await?;

    let expired: bool = sqlx::query_scalar(
        "SELECT expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         FROM daemon_install_sessions WHERE id = ?",
    )
    .bind(session_id.to_string())
    .fetch_one(&mut *transaction)
    .await?;
    if expired {
        sqlx::query(
            "UPDATE daemon_install_sessions SET hostname = '', platform = '', architecture = ''
             WHERE id = ?",
        )
        .bind(session_id.to_string())
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        return Ok(Json(InstallSessionPollResponse::Expired));
    }

    let status: String = row.try_get("status")?;
    let response = match status.as_str() {
        "pending" => InstallSessionPollResponse::Pending,
        "denied" => InstallSessionPollResponse::Denied,
        "consumed" => {
            return Err(AppError::Conflict(stoa_text::text!(
                "server.install.sessionUsed"
            )));
        }
        "approved" => {
            let daemon_id: String = row.try_get("approved_daemon_id")?;
            let name = host_display_name(None)?;
            let credential = random_token(32);
            sqlx::query("UPDATE daemons SET credential_hash = ? WHERE id = ?")
                .bind(token_hash(&credential))
                .bind(&daemon_id)
                .execute(&mut *transaction)
                .await?;
            // An invitation the Host issued holds only with the credential that issued it, so a
            // relink's new credential ends the earlier one's unused invitations.
            sqlx::query(
                "DELETE FROM access_invites
                 WHERE daemon_id = ? AND kind = 'daemon' AND issue_token_hash IS NULL
                   AND redeemed_at IS NULL",
            )
            .bind(&daemon_id)
            .execute(&mut *transaction)
            .await?;
            sqlx::query("UPDATE daemon_install_sessions SET status = 'consumed' WHERE id = ?")
                .bind(session_id.to_string())
                .execute(&mut *transaction)
                .await?;
            // A device that approved from the link and is still registered pairs with the Host.
            let pairing = match (
                row.try_get::<Option<String>, _>("approval_invite_id")?,
                row.try_get::<Option<String>, _>("approving_device")?,
            ) {
                (Some(invite_id), Some(device_id)) => Some(InstallPairing {
                    invite_id: stored_uuid(&invite_id)?,
                    device_id: stored_uuid(&device_id)?,
                    device_name: row.try_get("approving_device_name")?,
                }),
                _ => None,
            };
            InstallSessionPollResponse::Approved {
                daemon_id: stored_daemon_id(&daemon_id)?,
                credential,
                name,
                pairing,
            }
        }
        other => {
            return Err(AppError::internal(format!(
                "unknown install status: {other}"
            )));
        }
    };
    let replaced_daemon = match &response {
        InstallSessionPollResponse::Approved { daemon_id, .. } => Some(*daemon_id),
        _ => None,
    };
    transaction.commit().await?;
    if let Some(daemon_id) = replaced_daemon {
        state.hub.disconnect_daemon(daemon_id);
    }
    Ok(Json(response))
}

pub async fn pending(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<Json<Vec<InstallSessionSummary>>> {
    let access = crate::access::require_access(&state, &headers).await?;
    require_approver(&access)?;
    let rows = sqlx::query(
        "SELECT user_code, hostname, platform, architecture, daemon_version, expires_at,
                requested_daemon_id
         FROM daemon_install_sessions
         WHERE status = 'pending'
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         ORDER BY created_at",
    )
    .fetch_all(&state.pool)
    .await?;
    let items = rows
        .into_iter()
        .map(session_summary)
        .collect::<AppResult<Vec<_>>>()?
        .into_iter()
        .filter(|item| may_decide(&access, item))
        .collect();
    Ok(Json(items))
}

/// A relink is decided by a device with access to its Host; a new Host, by any remembered device
/// on this Server.
fn may_decide(access: &crate::access::Access, session: &InstallSessionSummary) -> bool {
    session
        .existing_daemon_id
        .is_none_or(|daemon_id| access.allows(daemon_id))
}

/// Only remembered devices can approve a relink or a new Host.
fn require_approver(access: &crate::access::Access) -> AppResult<()> {
    if access.device.kind == crate::access::DeviceKind::Temporary {
        return Err(AppError::Forbidden);
    }
    Ok(())
}

/// Approves a waiting request. A new Host is approved only with the proof from the link its
/// install printed, and the approval pairs this device with it: the Host is granted to its
/// person and a pairing for the device's `inviteId` waits for the Host's Daemon. The same device
/// sending the same `inviteId` again gets the same result.
pub async fn approve(
    State(state): State<AppState>,
    Path(user_code): Path<String>,
    headers: HeaderMap,
    request: Option<Json<InstallApprovalRequest>>,
) -> AppResult<Json<InstallApproval>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    require_approver(&access)?;
    let request = request.map(|Json(request)| request);
    let (key_change, mut transaction) = state.hub.key_delivery.begin(&state.pool).await?;
    if let Some(request) = &request
        && let Some(daemon_id) = sqlx::query_scalar::<_, String>(
            "SELECT approved_daemon_id FROM daemon_install_sessions
             WHERE user_code = ? AND status IN ('approved', 'consumed')
               AND approved_by_device = ? AND approval_invite_id = ?",
        )
        .bind(&user_code)
        .bind(access.device.id.to_string())
        .bind(request.invite_id.to_string())
        .fetch_optional(&mut *transaction)
        .await?
    {
        return Ok(Json(InstallApproval {
            pairing: Some(RedeemedPairing {
                invite_id: request.invite_id,
                daemon_id: stored_daemon_id(&daemon_id)?,
            }),
        }));
    }
    // A relink's Host must still exist; a new Host has none yet.
    let row = sqlx::query(
        "SELECT s.user_code, s.hostname, s.platform, s.architecture, s.daemon_version,
                s.expires_at, s.requested_daemon_id, s.verifier
         FROM daemon_install_sessions s LEFT JOIN daemons d ON d.id = s.requested_daemon_id
         WHERE s.user_code = ? AND s.status = 'pending'
           AND (s.requested_daemon_id IS NULL OR d.id IS NOT NULL)
           AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(&user_code)
    .fetch_optional(&mut *transaction)
    .await?
    .ok_or(AppError::NotFound)?;
    let verifier: Option<String> = row.try_get("verifier")?;
    let summary = session_summary(row)?;
    if !may_decide(&access, &summary) {
        return Err(AppError::NotFound);
    }
    // A relink keeps its Host's keys and pairs nobody.
    let pairing = match summary.existing_daemon_id {
        Some(_) => None,
        None => {
            let verifier =
                verifier.ok_or_else(|| AppError::internal("a waiting new Host has no verifier"))?;
            let request = request.as_ref().ok_or_else(link_required)?;
            let proof = crate::host_keys::decode_fixed::<32>(&request.redeem_proof)?;
            if URL_SAFE_NO_PAD.encode(Sha256::digest(proof)) != verifier {
                return Err(link_required());
            }
            Some(request.invite_id)
        }
    };
    let approved = match summary.existing_daemon_id {
        Some(daemon_id) => daemon_id,
        None => {
            if state.config.host_registration == HostRegistration::Closed {
                return Err(AppError::HostRegistrationClosed);
            }
            let daemon_id = DaemonId::new();
            sqlx::query("INSERT INTO daemons(id, revision) VALUES (?, 0)")
                .bind(daemon_id.to_string())
                .execute(&mut *transaction)
                .await?;
            daemon_id
        }
    };
    if let Some(invite_id) = pairing {
        sqlx::query("INSERT INTO access_grants (bundle_id, daemon_id) VALUES (?, ?)")
            .bind(access.device.bundle_id.to_string())
            .bind(approved.to_string())
            .execute(&mut *transaction)
            .await?;
        sqlx::query(
            "INSERT INTO pending_pairings (invite_id, daemon_id, device_id, requested_key, expires_at)
             SELECT ?, ?, id, encryption_key, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days')
             FROM access_devices WHERE id = ?",
        )
        .bind(invite_id.to_string())
        .bind(approved.to_string())
        .bind(access.device.id.to_string())
        .execute(&mut *transaction)
        .await?;
    }
    sqlx::query(
        "UPDATE daemon_install_sessions
         SET status = 'approved', approved_daemon_id = ?, approved_by_device = ?,
             approval_invite_id = ?, hostname = '', platform = '', architecture = ''
         WHERE user_code = ?",
    )
    .bind(approved.to_string())
    .bind(pairing.map(|_| access.device.id.to_string()))
    .bind(pairing.map(|id| id.to_string()))
    .bind(&user_code)
    .execute(&mut *transaction)
    .await?;
    key_change
        .commit(&state.hub, transaction, &[], None)
        .await?;
    if summary.existing_daemon_id.is_none() {
        tracing::info!(daemon_id = %approved, paired = pairing.is_some(), "Daemon registered by approval");
    }
    if pairing.is_some() {
        // The approving person's open sockets read the Host they were granted.
        state.hub.host_keys_changed(approved);
    }
    state.hub.send(ServerMessage::PendingInstallsChanged {
        daemon_id: summary.existing_daemon_id,
    });
    Ok(Json(InstallApproval {
        pairing: pairing.map(|invite_id| RedeemedPairing {
            invite_id,
            daemon_id: approved,
        }),
    }))
}

fn link_required() -> AppError {
    AppError::Conflict(stoa_text::text!("server.install.linkRequired"))
}

fn session_summary(row: SqliteRow) -> AppResult<InstallSessionSummary> {
    let existing_daemon_id = row
        .try_get::<Option<String>, _>("requested_daemon_id")?
        .as_deref()
        .map(stored_daemon_id)
        .transpose()?;
    Ok(InstallSessionSummary {
        user_code: row.try_get("user_code")?,
        hostname: row.try_get("hostname")?,
        platform: row.try_get("platform")?,
        architecture: row.try_get("architecture")?,
        daemon_version: row.try_get("daemon_version")?,
        expires_at: row.try_get("expires_at")?,
        existing_daemon_id,
    })
}

fn stored_uuid(id: &str) -> AppResult<Uuid> {
    id.parse()
        .map_err(|error| AppError::internal(format!("stored ID: {error}")))
}

fn stored_daemon_id(id: &str) -> AppResult<DaemonId> {
    id.parse()
        .map_err(|error| AppError::internal(format!("stored daemon ID: {error}")))
}

/// `POST /api/daemons/{id}/credential/revoke`: `stoa daemon uninstall --purge` (and
/// `stoa daemon dev` exit) permanently removes the Host and its Workspaces using its own
/// bearer credential.
pub async fn revoke_credential(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    crate::auth::authenticate_daemon(&state, daemon_id, &headers).await?;
    crate::state::delete_daemon(&state, daemon_id).await?;
    tracing::info!(%daemon_id, "Daemon removed by its own credential");
    // The removed Host may have been the last thing on this Server.
    if let Err(error) = refresh_setup_code(&state).await {
        tracing::warn!(%error, "Setup code refresh failed");
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn deny(
    State(state): State<AppState>,
    Path(user_code): Path<String>,
    headers: HeaderMap,
) -> AppResult<Json<InstallSessionPollResponse>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    require_approver(&access)?;
    let requested: Option<String> = sqlx::query_scalar(
        "SELECT requested_daemon_id FROM daemon_install_sessions
         WHERE user_code = ? AND status = 'pending'",
    )
    .bind(&user_code)
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    let daemon_id = requested.as_deref().map(stored_daemon_id).transpose()?;
    if daemon_id.is_some_and(|daemon_id| !access.allows(daemon_id)) {
        return Err(AppError::NotFound);
    }
    let result = sqlx::query(
        "UPDATE daemon_install_sessions
         SET status = 'denied', hostname = '', platform = '', architecture = ''
         WHERE user_code = ? AND status = 'pending'
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(user_code)
    .execute(&state.pool)
    .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    state
        .hub
        .send(ServerMessage::PendingInstallsChanged { daemon_id });
    Ok(Json(InstallSessionPollResponse::Denied))
}

pub(crate) async fn cleanup_expired(state: &AppState) -> AppResult<()> {
    sqlx::query(
        "UPDATE daemon_install_sessions SET hostname = '', platform = '', architecture = ''
         WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           AND (hostname != '' OR platform != '' OR architecture != '')",
    )
    .execute(&state.pool)
    .await?;
    sqlx::query(
        "DELETE FROM daemon_install_sessions
         WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')",
    )
    .execute(&state.pool)
    .await?;
    Ok(())
}

fn validate_metadata(request: &InstallSessionRequest) -> AppResult<()> {
    let hostname_valid = |hostname: &String| !hostname.trim().is_empty() && hostname.len() <= 256;
    if (request.existing_daemon_id.is_some() && request.hostname.is_none())
        || request
            .hostname
            .as_ref()
            .is_some_and(|hostname| !hostname_valid(hostname))
    {
        return Err(AppError::invalid("invalid hostname"));
    }
    for (label, value) in [
        ("platform", request.platform.as_str()),
        ("architecture", request.architecture.as_str()),
        ("daemonVersion", request.daemon_version.as_str()),
    ] {
        if value.trim().is_empty() || value.len() > 256 {
            return Err(AppError::invalid(format!("invalid {label}")));
        }
    }
    Ok(())
}

fn user_code() -> String {
    let mut rng = rand::rng();
    let mut code = String::with_capacity(9);
    for index in 0..8 {
        if index == 4 {
            code.push('-');
        }
        let offset = rng.random_range(0..USER_CODE_ALPHABET.len());
        code.push(char::from(USER_CODE_ALPHABET[offset]));
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use stoa_protocol::{DaemonMessage, DaemonServerMessage, FileDownloadHeader, VersionRange};
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{Message, client::IntoClientRequest},
    };

    type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    async fn connect(address: std::net::SocketAddr, path: &str, credential: &str) -> Socket {
        let mut request = format!("ws://{address}{path}")
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {credential}").parse().unwrap(),
        );
        connect_async(request).await.unwrap().0
    }

    async fn daemon_command(control: &mut Socket) -> DaemonServerMessage {
        loop {
            let message = tokio::time::timeout(std::time::Duration::from_secs(2), control.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(text) = message {
                return serde_json::from_str(&text).unwrap();
            }
        }
    }

    async fn closes(socket: &mut Socket) -> bool {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                match socket.next().await {
                    None | Some(Err(_) | Ok(Message::Close(_))) => return,
                    Some(Ok(_)) => {}
                }
            }
        })
        .await
        .is_ok()
    }

    #[tokio::test]
    async fn revocation_closes_every_socket_and_stream_the_credential_opened() {
        let pool = crate::tests::harness::database().await;
        crate::tests::harness::add_session(&pool, "device-session").await;
        let credential = "revoked-daemon";
        let daemon_id = crate::tests::harness::add_host_with_credential(&pool, credential).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let config = crate::tests::harness::config_at(crate::tests::harness::ORIGIN);
        let state = AppState::new(pool, config);
        let app = crate::router(state.clone());
        let _server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        }));

        let runtime = Uuid::now_v7();
        let mut control = connect(
            address,
            &format!("/ws/daemon/{daemon_id}?runtimeId={runtime}"),
            credential,
        )
        .await;
        let hello = DaemonMessage::Hello {
            daemon_id,
            versions: VersionRange::default(),
            capabilities: Vec::new(),
            platform: "linux".into(),
            version: "0.0.0".into(),
            hosts: Vec::new(),
        };
        control
            .send(Message::Text(serde_json::to_string(&hello).unwrap().into()))
            .await
            .unwrap();
        assert!(matches!(
            daemon_command(&mut control).await,
            DaemonServerMessage::Welcome { .. }
        ));
        let ready = DaemonMessage::Ready {
            protocol_major: stoa_protocol::PROTOCOL_MAJOR,
            recovery_pending: 0,
        };
        control
            .send(Message::Text(serde_json::to_string(&ready).unwrap().into()))
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !state.hub.online_daemons().await.contains(&daemon_id) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("control Ready before opening the download");
        let mut sockets = Vec::new();
        for route in ["terminal", "agent", "browser"] {
            sockets.push((
                route,
                connect(
                    address,
                    &format!("/ws/daemon/{daemon_id}/{route}?runtimeId={runtime}"),
                    credential,
                )
                .await,
            ));
        }

        // A download in progress streams from its own Daemon socket.
        let download = tokio::spawn(
            reqwest::Client::new()
                .get(format!(
                    "http://{address}/api/daemons/{daemon_id}/downloads/{}",
                    Uuid::new_v4()
                ))
                .header("cookie", "__Host-stoa_session=device-session")
                .send(),
        );
        let request_id = loop {
            if let DaemonServerMessage::OpenFileDownload { request_id, .. } =
                daemon_command(&mut control).await
            {
                break request_id;
            }
        };
        let mut stream = connect(
            address,
            &format!("/ws/daemon/{daemon_id}/downloads/{request_id}?runtimeId={runtime}"),
            credential,
        )
        .await;
        let header = FileDownloadHeader::Ready {
            file_name: "large.bin".into(),
            mime_type: "application/octet-stream".into(),
            size: 1000,
            start: 0,
            end: 999,
            partial: false,
            etag: "\"large-1\"".into(),
        };
        stream
            .send(Message::Text(
                serde_json::to_string(&header).unwrap().into(),
            ))
            .await
            .unwrap();
        stream
            .send(Message::Binary(vec![7; 100].into()))
            .await
            .unwrap();
        let mut response = download.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.chunk().await.unwrap().unwrap().len(), 100);

        let revoked = reqwest::Client::new()
            .post(format!(
                "http://{address}/api/daemons/{daemon_id}/credential/revoke"
            ))
            .bearer_auth(credential)
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(revoked.status(), StatusCode::NO_CONTENT);

        assert!(closes(&mut control).await, "control stayed open");
        for (route, socket) in &mut sockets {
            assert!(closes(socket).await, "{route} stayed open");
        }
        assert!(closes(&mut stream).await, "download socket stayed open");
        // The client sees a failed download rather than a stalled or short file.
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(3), response.chunk())
                .await
                .expect("download stalled")
                .is_err()
        );
    }

    async fn hello(control: &mut Socket, daemon_id: DaemonId) -> DaemonServerMessage {
        let hello = DaemonMessage::Hello {
            daemon_id,
            versions: VersionRange::default(),
            capabilities: Vec::new(),
            platform: "linux".into(),
            version: "0.0.0".into(),
            hosts: Vec::new(),
        };
        control
            .send(Message::Text(serde_json::to_string(&hello).unwrap().into()))
            .await
            .unwrap();
        daemon_command(control).await
    }

    #[tokio::test]
    async fn a_first_connection_spends_the_setup_code_and_a_revoked_first_host_never_connects() {
        let database = crate::tests::harness::DatabaseFile::new().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut config = crate::tests::harness::config_at(crate::tests::harness::ORIGIN);
        config.host_registration = HostRegistration::Approval;
        let state = AppState::new(database.pool.clone(), config);
        refresh_setup_code(&state).await.unwrap();
        let app = crate::router(state.clone());
        let _server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        }));
        let client = reqwest::Client::new();
        let register = async |code: &str| {
            let created: InstallSessionCreated = client
                .post(format!("http://{address}/api/install-sessions"))
                .json(&InstallSessionRequest {
                    hostname: Some("first".into()),
                    platform: "linux".into(),
                    architecture: "x86_64".into(),
                    daemon_version: "0.0.0".into(),
                    existing_daemon_id: None,
                    setup_code: Some(code.into()),
                    verifier: None,
                })
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let InstallSessionPollResponse::Approved {
                daemon_id,
                credential,
                ..
            } = client
                .post(format!(
                    "http://{address}/api/install-sessions/{}/poll",
                    created.session_id
                ))
                .json(&InstallSessionPollRequest {
                    polling_secret: created.polling_secret,
                })
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap()
            else {
                panic!("the code registers the first Host at once");
            };
            (daemon_id, credential)
        };
        let control_path =
            |daemon_id: DaemonId| format!("/ws/daemon/{daemon_id}?runtimeId={}", Uuid::now_v7());

        // A Host whose credential a newer code revoked before its Daemon connected is refused
        // and leaves the Server empty.
        let (revoked, revoked_credential) = register(&state.setup_code.current().unwrap()).await;
        let mut stale = connect(address, &control_path(revoked), &revoked_credential).await;
        state.setup_code.refresh(true, &state.config.public_url);
        let (first, credential) = register(&state.setup_code.current().unwrap()).await;
        // Its Daemon, which authenticated just before, is refused when it says hello.
        let hello_message = DaemonMessage::Hello {
            daemon_id: revoked,
            versions: VersionRange::default(),
            capabilities: Vec::new(),
            platform: "linux".into(),
            version: "0.0.0".into(),
            hosts: Vec::new(),
        };
        stale
            .send(Message::Text(
                serde_json::to_string(&hello_message).unwrap().into(),
            ))
            .await
            .unwrap();
        assert!(
            closes(&mut stale).await,
            "the revoked Host's socket stayed open"
        );
        let mut request = format!("ws://{address}{}", control_path(revoked))
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {revoked_credential}").parse().unwrap(),
        );
        assert!(connect_async(request).await.is_err());
        assert!(is_empty(&state.pool).await.unwrap());

        // A retry's refusal prints a code the first Host never needed; its connection drops it.
        let refused = client
            .post(format!("http://{address}/api/install-sessions"))
            .json(&InstallSessionRequest {
                hostname: Some("first".into()),
                platform: "linux".into(),
                architecture: "x86_64".into(),
                daemon_version: "0.0.0".into(),
                existing_daemon_id: None,
                setup_code: Some("ABCD-EFGH-JKLM-NPQR".into()),
                verifier: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        let unused = state.setup_code.current().unwrap();
        let mut control = connect(address, &control_path(first), &credential).await;
        assert!(matches!(
            hello(&mut control, first).await,
            DaemonServerMessage::Welcome { .. }
        ));
        assert_eq!(state.setup_code.current(), None);

        // The Server that is empty again once that Host is removed prints a new code.
        let removed = client
            .post(format!(
                "http://{address}/api/daemons/{first}/credential/revoke"
            ))
            .bearer_auth(&credential)
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(removed.status(), StatusCode::NO_CONTENT);
        let fresh = state.setup_code.current().unwrap();
        assert_ne!(fresh, unused);
    }

    #[test]
    fn user_codes_are_grouped_and_unambiguous() {
        let code = user_code();
        assert_eq!(code.len(), 9);
        assert_eq!(code.as_bytes()[4], b'-');
        assert!(
            code.chars().all(
                |character| character == '-' || USER_CODE_ALPHABET.contains(&(character as u8))
            )
        );
    }
}
