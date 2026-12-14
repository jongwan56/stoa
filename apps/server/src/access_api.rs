//! Device registration: one-time invitations, redeeming them as a device, and the devices that may
//! use a Daemon.

use std::{net::SocketAddr, time::Instant};

use axum::{
    Extension, Json,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngExt;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::Row;
use stoa_domain::DaemonId;
use stoa_protocol::{
    AccessActivity, AccessDevice, AccessDeviceKind, AccessDeviceList, AccessDeviceUpdate,
    AccessInvite, AccessInviteKind, AccessInviteRequest, AccessRedeemRequest, AccessRedeemResult,
    DaemonKeyInvitation, RedeemedPairing,
};
use uuid::Uuid;

use crate::{
    AppState,
    access::{self, DeviceKind},
    auth::{self, require_origin},
    crypto::{random_token, token_hash},
    error::{AppError, AppResult},
    host_keys,
};

/// Invitation codes avoid letters and digits that read alike.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/// Characters on each side of the code's dash: 50 bits in all.
const CODE_HALF: usize = 5;
const INVITE_LIFETIME: &str = "+10 minutes";
const MAX_DEVICE_NAME: usize = 64;
const MAX_PERSON_NAME: usize = 40;

fn invite_code() -> String {
    let mut random = rand::rng();
    let mut half = || {
        (0..CODE_HALF)
            .map(|_| CODE_ALPHABET[random.random_range(0..CODE_ALPHABET.len())] as char)
            .collect::<String>()
    };
    format!("{}-{}", half(), half())
}

/// The code as issued, whatever case, spaces or dashes it was typed with.
fn normalize_code(code: &str) -> String {
    let compact = code
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|character| character.to_ascii_uppercase())
        .collect::<String>();
    if compact.len() == CODE_HALF * 2 {
        format!("{}-{}", &compact[..CODE_HALF], &compact[CODE_HALF..])
    } else {
        compact
    }
}

/// Who issues an invitation.
enum Issuer<'a> {
    /// A remembered device.
    Device(Uuid),
    /// A Host, by the hash of the credential it presented, which must still be the Host's when the
    /// invitation is written: a relink or a newer setup code that replaced or cleared it since the
    /// request authenticated refuses it.
    Host(&'a str),
}

async fn create_invite(
    state: &AppState,
    kind: AccessInviteKind,
    daemon_id: Option<DaemonId>,
    bundle_id: Option<Uuid>,
    issuer: Issuer<'_>,
    verifier: &str,
    ring: Option<(&str, &[DaemonId])>,
) -> AppResult<AccessInvite> {
    host_keys::decode_fixed::<32>(verifier)?;
    if let Some((ring, _)) = ring {
        // The request body limit also bounds the decoded ring.
        if URL_SAFE_NO_PAD.decode(ring).is_err() || ring.len() < 22 {
            return Err(AppError::invalid("invalid invitation ring"));
        }
    }
    let invite_id = Uuid::now_v7();
    let code = invite_code();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let created_by = match issuer {
        Issuer::Device(device) => Some(device),
        Issuer::Host(_) => None,
    };
    if let Issuer::Host(credential_hash) = issuer {
        let stands: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM daemons WHERE id = ? AND credential_hash = ?)",
        )
        .bind(daemon_id.map(|id| id.to_string()))
        .bind(credential_hash)
        .fetch_one(&mut *tx)
        .await?;
        if !stands {
            return Err(AppError::Unauthorized);
        }
    }
    let expires_at: String = sqlx::query_scalar(
        "INSERT INTO access_invites (id, code_hash, kind, daemon_id, bundle_id, created_by_device,
                                     verifier, ring, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?))
         RETURNING expires_at",
    )
    .bind(invite_id.to_string())
    .bind(token_hash(&code))
    .bind(match kind {
        AccessInviteKind::Daemon => "daemon",
        AccessInviteKind::Device => "device",
    })
    .bind(daemon_id.map(|id| id.to_string()))
    .bind(bundle_id.map(|id| id.to_string()))
    .bind(created_by.map(|id| id.to_string()))
    .bind(verifier)
    .bind(ring.map(|(sealed, _)| sealed))
    .bind(INVITE_LIFETIME)
    .fetch_one(&mut *tx)
    .await?;
    if let Some((_, hosts)) = ring {
        for host in hosts.iter().collect::<std::collections::BTreeSet<_>>() {
            let changed = sqlx::query(
                "INSERT INTO access_invite_ring_hosts(invite_id, daemon_id)
                 SELECT ?1, g.daemon_id FROM access_grants g JOIN access_devices d ON d.bundle_id = g.bundle_id
                 WHERE g.daemon_id = ?2 AND g.bundle_id = ?3 AND d.id = ?4",
            ).bind(invite_id.to_string()).bind(host.to_string()).bind(bundle_id.map(|id| id.to_string()))
                .bind(created_by.map(|id| id.to_string())).execute(&mut *tx).await?;
            if changed.rows_affected() != 1 {
                return Err(AppError::Forbidden);
            }
        }
    }
    tx.commit().await?;
    invite_result(state, invite_id, code, expires_at)
}

fn invite_result(
    state: &AppState,
    invite_id: Uuid,
    code: String,
    expires_at: String,
) -> AppResult<AccessInvite> {
    let url = state
        .config
        .public_url
        .join(&format!("pair/{code}"))
        .map_err(|error| AppError::internal(format!("invitation URL: {error}")))?
        .to_string();
    Ok(AccessInvite {
        invite_id,
        code,
        url,
        expires_at,
    })
}

/// Uses the device's ID for both the issuance intent and the invitation. The random
/// server salt recovers the original code without saving the code itself.
async fn issue_host_invite(
    state: &AppState,
    device_id: Uuid,
    daemon_id: DaemonId,
    invite_id: Uuid,
    verifier: &str,
    issue_token: &str,
) -> AppResult<AccessInvite> {
    host_keys::decode_fixed::<32>(verifier)?;
    host_keys::decode_fixed::<32>(issue_token)?;
    let issue_hash = token_hash(issue_token);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let saved: Option<String> = sqlx::query_scalar(
        "SELECT issue_salt FROM access_invites WHERE id = ? AND created_by_device = ?
         AND daemon_id = ? AND verifier = ? AND issue_token_hash = ? AND issue_salt IS NOT NULL",
    )
    .bind(invite_id.to_string())
    .bind(device_id.to_string())
    .bind(daemon_id.to_string())
    .bind(verifier)
    .bind(&issue_hash)
    .fetch_optional(&mut *tx)
    .await?;
    let salt = saved.unwrap_or_else(|| random_token(32));
    let digest = Sha256::digest(format!(
        "stoa/e2e/v2/invite-code/{salt}/{invite_id}/{issue_token}"
    ));
    let mut code = String::with_capacity(CODE_HALF * 2 + 1);
    let bits = u64::from_be_bytes(digest[..8].try_into().expect("SHA-256 has 32 bytes"));
    for index in 0..CODE_HALF * 2 {
        if index == CODE_HALF {
            code.push('-');
        }
        code.push(CODE_ALPHABET[((bits >> (index * 5)) & 31) as usize] as char);
    }
    let expires_at: Option<String> = sqlx::query_scalar(
        "INSERT INTO access_invites (id, code_hash, kind, daemon_id, created_by_device,
                                     verifier, issue_salt, issue_token_hash, expires_at)
         SELECT ?1, ?2, 'daemon', g.daemon_id, d.id, ?5, ?6, ?7,
                strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?8)
         FROM access_devices d JOIN access_grants g ON d.bundle_id = g.bundle_id
         WHERE d.id = ?3 AND g.daemon_id = ?4 AND d.kind = 'device'
         ON CONFLICT(id) DO UPDATE SET id = excluded.id
         WHERE access_invites.created_by_device = ?3 AND access_invites.daemon_id = ?4
           AND access_invites.verifier = ?5 AND access_invites.issue_salt = ?6
           AND access_invites.issue_token_hash = ?7
           AND access_invites.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           AND access_invites.redeemed_at IS NULL
         RETURNING expires_at",
    )
    .bind(invite_id.to_string())
    .bind(token_hash(&code))
    .bind(device_id.to_string())
    .bind(daemon_id.to_string())
    .bind(verifier)
    .bind(salt)
    .bind(issue_hash)
    .bind(INVITE_LIFETIME)
    .fetch_optional(&mut *tx)
    .await?;
    let expires_at = expires_at.ok_or(AppError::NotFound)?;
    tx.commit().await?;
    invite_result(state, invite_id, code, expires_at)
}

/// `POST /api/access/invites`: a remembered device invites another person to one of its
/// Daemons, or one more of its own devices.
pub async fn invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<AccessInviteRequest>,
) -> AppResult<Json<AccessInvite>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    let device = access.device.clone();
    if device.kind == DeviceKind::Temporary {
        return Err(AppError::Forbidden);
    }
    let invite = match request.kind {
        AccessInviteKind::Daemon => {
            if request.ring.is_some() || request.ring_host_ids.is_some() {
                return Err(AppError::invalid("invalid Host invitation ring"));
            }
            let daemon_id = request
                .daemon_id
                .ok_or_else(|| AppError::invalid(stoa_text::text!("server.access.chooseHost")))?;
            access.require_daemon(daemon_id)?;
            let intent_id = request
                .intent_id
                .ok_or_else(|| AppError::invalid("missing Host invitation intent"))?;
            let issue_token = request
                .issue_token
                .as_deref()
                .ok_or_else(|| AppError::invalid("missing Host invitation issuance token"))?;
            issue_host_invite(
                &state,
                device.id,
                daemon_id,
                intent_id,
                &request.verifier,
                issue_token,
            )
            .await?
        }
        AccessInviteKind::Device => {
            let ring = request
                .ring
                .as_deref()
                .ok_or_else(|| AppError::invalid("missing device invitation ring"))?;
            create_invite(
                &state,
                AccessInviteKind::Device,
                None,
                Some(device.bundle_id),
                Issuer::Device(device.id),
                &request.verifier,
                Some((
                    ring,
                    request
                        .ring_host_ids
                        .as_deref()
                        .ok_or_else(|| AppError::invalid("missing ring Hosts"))?,
                )),
            )
            .await?
        }
    };
    Ok(Json(invite))
}

/// `POST /api/daemons/{id}/invites`: `stoa daemon pair` on the Host invites a device to its
/// Daemon with the Daemon's credential.
pub async fn daemon_invite(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<DaemonKeyInvitation>,
) -> AppResult<Json<AccessInvite>> {
    auth::authenticate_daemon(&state, daemon_id, &headers).await?;
    Ok(Json(
        create_invite(
            &state,
            AccessInviteKind::Daemon,
            Some(daemon_id),
            None,
            Issuer::Host(&token_hash(auth::bearer_token(&headers)?)),
            &request.verifier,
            None,
        )
        .await?,
    ))
}

/// `POST /api/access/invites/preview`: what an invitation does, for the page that offers to use it.
/// The apps' bundled launcher pages ask too, from their own origins, so the answer allows every
/// origin and the body is read whatever its content type: a plain-text request needs no preflight.
/// It needs the invitation's verifier, which only the link gives (a code from a log is no use) and
/// which cannot redeem it, so a captured preview cannot take the invitation.
pub async fn preview_invite(State(state): State<AppState>, body: axum::body::Bytes) -> Response {
    let answer = async {
        let request: stoa_protocol::AccessInvitePreviewRequest =
            serde_json::from_slice(&body).map_err(|_| AppError::invalid("invalid invitation"))?;
        host_keys::decode_fixed::<32>(&request.verifier)?;
        let row = sqlx::query(
            "SELECT i.kind, b.name AS person FROM access_invites i
             LEFT JOIN access_devices d ON d.id = i.created_by_device
             LEFT JOIN access_bundles b ON b.id = COALESCE(i.bundle_id, d.bundle_id)
             WHERE i.code_hash = ? AND i.verifier = ? AND i.redeemed_at IS NULL
               AND i.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        )
        .bind(token_hash(&normalize_code(&request.code)))
        .bind(&request.verifier)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(invalid_invite)?;
        Ok::<_, AppError>(stoa_protocol::AccessInvitePreview {
            kind: match row.try_get::<String, _>("kind")?.as_str() {
                "device" => AccessInviteKind::Device,
                "daemon" => AccessInviteKind::Daemon,
                other => {
                    return Err(AppError::internal(format!(
                        "stored invitation kind: {other}"
                    )));
                }
            },
            person_name: row.try_get("person")?,
        })
    }
    .await;
    let mut response = match answer {
        Ok(preview) => Json(preview).into_response(),
        Err(error) => error.into_response(),
    };
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        header::HeaderValue::from_static("*"),
    );
    response
}

fn invalid_invite() -> AppError {
    AppError::Conflict(stoa_text::text!("server.access.invalidInvite"))
}

fn device_name(value: &str) -> AppResult<String> {
    let name = value.trim();
    if name.is_empty()
        || name.chars().count() > MAX_DEVICE_NAME
        || name.chars().any(char::is_control)
    {
        return Err(AppError::invalid(stoa_text::text!(
            "server.access.deviceNameLength",
            max = MAX_DEVICE_NAME
        )));
    }
    Ok(name.to_owned())
}

fn person_name(value: &str) -> AppResult<String> {
    let name = value.trim();
    if name.is_empty()
        || name.chars().count() > MAX_PERSON_NAME
        || name.chars().any(char::is_control)
    {
        return Err(AppError::invalid(stoa_text::text!(
            "server.access.nameLength",
            max = MAX_PERSON_NAME
        )));
    }
    Ok(name.to_owned())
}

/// Moves a remembered device into the person that invited it. When its old person is left without
/// a device, that person's Hosts, Pane requests, notification receipts and share links carry over,
/// as they were the same person's all along.
async fn join_person(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    device: Uuid,
    from: &str,
    to: &str,
) -> AppResult<Vec<DaemonId>> {
    sqlx::query("UPDATE access_devices SET bundle_id = ? WHERE id = ?")
        .bind(to)
        .bind(device.to_string())
        .execute(&mut **transaction)
        .await?;
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM access_devices WHERE bundle_id = ?")
        .bind(from)
        .fetch_one(&mut **transaction)
        .await?;
    if left > 0 {
        let lost: Vec<(String, String)> = sqlx::query_as(
            "SELECT old.daemon_id, ?3 FROM access_grants old
             WHERE old.bundle_id = ?1 AND NOT EXISTS (
                 SELECT 1 FROM access_grants new WHERE new.bundle_id = ?2 AND new.daemon_id = old.daemon_id
             )",
        ).bind(from).bind(to).bind(device.to_string()).fetch_all(&mut **transaction).await?;
        return crate::host_membership::record(transaction, lost).await;
    }
    for statement in [
        "INSERT OR IGNORE INTO access_grants (bundle_id, daemon_id, created_at)
         SELECT ?2, daemon_id, created_at FROM access_grants WHERE bundle_id = ?1",
        "INSERT OR IGNORE INTO access_pane_requesters (pane_id, bundle_id, finished)
         SELECT pane_id, ?2, finished FROM access_pane_requesters WHERE bundle_id = ?1",
        "UPDATE OR IGNORE notification_receipts SET bundle_id = ?2 WHERE bundle_id = ?1",
        "UPDATE pane_shares SET created_by_bundle = ?2 WHERE created_by_bundle = ?1",
        "UPDATE agent_turn_audiences SET bundles = replace(bundles, ?1, ?2)
         WHERE instr(bundles, ?1) > 0",
        "UPDATE access_bundles SET name = COALESCE(name, (SELECT name FROM access_bundles WHERE id = ?1))
         WHERE id = ?2",
        "DELETE FROM access_bundles WHERE id = ?1",
    ] {
        sqlx::query(statement)
            .bind(from)
            .bind(to)
            .execute(&mut **transaction)
            .await?;
    }
    Ok(Vec::new())
}

/// `POST /api/access/redeem`: registers this browser or app with an invitation. A registered
/// device that redeems a Daemon invitation adds the Daemon to its own person; a remembered device
/// that redeems a device invitation joins the inviting person. A Daemon invitation that brings in
/// a new person needs that person's name.
pub async fn redeem(
    State(state): State<AppState>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(request): Json<AccessRedeemRequest>,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let name = device_name(&request.device_name)?;
    let new_person_name = request
        .person_name
        .as_deref()
        .map(person_name)
        .transpose()?;
    let client = auth::login_client(
        peer.map(|Extension(ConnectInfo(address))| address),
        &headers,
    );
    let proof = request
        .redeem_proof
        .as_deref()
        .and_then(|proof| host_keys::decode_fixed::<32>(proof).ok());
    let intent = request
        .intent_id
        .as_deref()
        .filter(|id| host_keys::decode_fixed::<32>(id).is_ok());
    let request_hash = token_hash(
        &serde_json::to_string(&request)
            .map_err(|_| AppError::internal("encoding redemption intent"))?,
    );
    let intent_hash = intent.map(token_hash);
    if let (Some(intent), Some(hash)) = (intent, &intent_hash)
        && let Some(response) =
            read_redemption_response(&state, intent, hash, &request_hash).await?
    {
        return Ok(response);
    }
    let current = access::authenticate(&state, &headers).await?;
    let (key_change, mut transaction) = state.hub.key_delivery.begin(&state.pool).await?;
    // A second request may have committed the same intent while we waited for the writer.
    if let (Some(intent), Some(hash)) = (intent, &intent_hash)
        && redemption_receipt(&mut transaction, hash, &request_hash)
            .await?
            .is_some()
    {
        drop(transaction);
        drop(key_change);
        return read_redemption_response(&state, intent, hash, &request_hash)
            .await?
            .ok_or_else(invalid_invite);
    }
    if access::expected_device(&headers)? != current.as_ref().map(|session| session.device.id) {
        return Err(AppError::DeviceChanged);
    }
    state
        .login_attempts
        .begin(client, Instant::now())
        .map_err(|retry_after| AppError::TooManyLoginAttempts { retry_after })?;
    let proof = proof.ok_or_else(invalid_invite)?;
    let intent = intent.ok_or_else(invalid_invite)?;
    let verifier = URL_SAFE_NO_PAD.encode(Sha256::digest(proof));
    let code_hash = token_hash(&normalize_code(&request.code));
    // An invitation a Host issued with its credential (`stoa daemon pair`, the one without an
    // issuance token) holds only while that credential does: a Host a newer setup code
    // superseded has none (`install::revoke_unconnected_hosts`).
    let invite = sqlx::query(
        "UPDATE access_invites SET redeemed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE code_hash = ? AND verifier = ? AND redeemed_at IS NULL
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           AND (kind != 'daemon' OR issue_token_hash IS NOT NULL OR EXISTS (
               SELECT 1 FROM daemons d
               WHERE d.id = access_invites.daemon_id AND d.credential_hash IS NOT NULL))
         RETURNING id, kind, daemon_id, bundle_id, ring",
    )
    .bind(&code_hash)
    .bind(&verifier)
    .fetch_optional(&mut *transaction)
    .await?;
    let invite = invite.ok_or_else(invalid_invite)?;
    let invite_id: String = invite.try_get("id")?;
    let ring: Option<String> = invite.try_get("ring")?;
    sqlx::query("UPDATE access_invites SET ring = NULL WHERE id = ?")
        .bind(&invite_id)
        .execute(&mut *transaction)
        .await?;
    let encryption_key = request
        .encryption_key
        .as_deref()
        .ok_or_else(|| AppError::invalid("missing device encryption key"))?;
    host_keys::validate_public_key(encryption_key)?;
    let kind: String = invite.try_get("kind")?;
    let daemon_id: Option<String> = invite.try_get("daemon_id")?;
    let invited_bundle: Option<String> = invite.try_get("bundle_id")?;
    let existing = current.map(|access| access.device).filter(|device| {
        kind == "daemon" || (kind == "device" && device.kind == DeviceKind::Device)
    });
    let mut joined = false;
    let mut departing = Vec::new();
    let (device_id, bundle_id, cookie_salt) = match existing {
        Some(device) => {
            let enrolled: String =
                sqlx::query_scalar("SELECT encryption_key FROM access_devices WHERE id = ?")
                    .bind(device.id.to_string())
                    .fetch_one(&mut *transaction)
                    .await?;
            if enrolled != encryption_key {
                return Err(AppError::Conflict(stoa_text::text!(
                    "server.access.deviceKeyLost"
                )));
            }
            let own = device.bundle_id.to_string();
            match invited_bundle.filter(|invited| *invited != own) {
                Some(invited) => {
                    departing = join_person(&mut transaction, device.id, &own, &invited).await?;
                    joined = true;
                    (device.id, invited, None)
                }
                None => (device.id, own, None),
            }
        }
        None => {
            let bundle_id = match invited_bundle {
                Some(bundle) => bundle,
                None => {
                    let Some(person) = new_person_name.as_deref() else {
                        // The code was right; the invitation stays unused until the name comes.
                        state.login_attempts.succeed(client);
                        return Err(AppError::PersonNameRequired);
                    };
                    let bundle = Uuid::now_v7().to_string();
                    sqlx::query("INSERT INTO access_bundles (id, name) VALUES (?, ?)")
                        .bind(&bundle)
                        .bind(person)
                        .execute(&mut *transaction)
                        .await?;
                    bundle
                }
            };
            let device_id = Uuid::now_v7();
            let salt = random_token(32);
            let token = redemption_token(intent, &salt);
            sqlx::query(
                "INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, encryption_key)
                 VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(device_id.to_string())
            .bind(&bundle_id)
            .bind(&name)
            .bind(if request.remember {
                "device"
            } else {
                "temporary"
            })
            .bind(token_hash(&token))
            .bind(encryption_key)
            .execute(&mut *transaction)
            .await?;
            (device_id, bundle_id, Some(salt))
        }
    };
    let pairing = if let Some(daemon_id) = daemon_id {
        sqlx::query("INSERT OR IGNORE INTO access_grants (bundle_id, daemon_id) VALUES (?, ?)")
            .bind(&bundle_id)
            .bind(&daemon_id)
            .execute(&mut *transaction)
            .await?;
        sqlx::query(
            "INSERT INTO pending_pairings (invite_id, daemon_id, device_id, requested_key, expires_at)
             VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days'))",
        )
        .bind(&invite_id)
        .bind(&daemon_id)
        .bind(device_id.to_string())
        .bind(encryption_key)
        .execute(&mut *transaction)
        .await?;
        Some(RedeemedPairing {
            invite_id: parse(&invite_id)?,
            daemon_id: DaemonId::from_uuid(parse(&daemon_id)?),
        })
    } else {
        None
    };
    let Json(result) = redeem_result(
        &mut transaction,
        device_id,
        &bundle_id,
        pairing,
        ring,
        joined,
    )
    .await?;
    let hash = token_hash(intent);
    let json = serde_json::to_string(&result)
        .map_err(|_| AppError::internal("encoding redemption receipt"))?;
    sqlx::query(
        "INSERT INTO access_redemption_intents (intent_hash, request_hash, device_id, result_json, cookie_salt, remember, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days'))",
    ).bind(&hash).bind(&request_hash).bind(device_id.to_string()).bind(json)
        .bind(&cookie_salt).bind(request.remember).execute(&mut *transaction).await?;
    if let Some(pairing) = &result.pairing {
        sqlx::query("INSERT INTO access_redemption_hosts(intent_hash, daemon_id) VALUES (?, ?)")
            .bind(&hash)
            .bind(pairing.daemon_id.to_string())
            .execute(&mut *transaction)
            .await?;
    }
    if result.ring.is_some() {
        let missing: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM access_invite_ring_hosts h WHERE h.invite_id = ?1
             AND NOT EXISTS (SELECT 1 FROM access_grants a WHERE a.daemon_id = h.daemon_id AND a.bundle_id = ?2))",
        ).bind(&invite_id).bind(&bundle_id).fetch_one(&mut *transaction).await?;
        if missing {
            return Err(AppError::RedemptionInvalidated);
        }
        sqlx::query(
            "INSERT INTO access_redemption_hosts(intent_hash, daemon_id)
                     SELECT ?, daemon_id FROM access_invite_ring_hosts WHERE invite_id = ?",
        )
        .bind(&hash)
        .bind(&invite_id)
        .execute(&mut *transaction)
        .await?;
    }
    key_change
        .commit(&state.hub, transaction, &departing, None)
        .await?;
    crate::host_membership::changed(&state, departing).await;
    state.login_attempts.succeed(client);
    tracing::info!(%device_id, bundle_id, kind, joined, "Device registered with an invitation");
    read_redemption_response(&state, intent, &hash, &request_hash)
        .await?
        .ok_or_else(invalid_invite)
}

struct RedemptionReceipt {
    result: AccessRedeemResult,
    salt: Option<String>,
    remember: bool,
}

async fn redemption_receipt(
    connection: &mut sqlx::SqliteConnection,
    intent_hash: &str,
    request_hash: &str,
) -> AppResult<Option<RedemptionReceipt>> {
    let saved: Option<(String, String, Option<String>, bool, bool)> = sqlx::query_as(
        "SELECT request_hash, result_json, cookie_salt, remember, invalidated FROM access_redemption_intents
         WHERE intent_hash = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(intent_hash)
    .fetch_optional(connection)
    .await?;
    let Some((prior_hash, json, salt, remember, invalidated)) = saved else {
        return Ok(None);
    };
    if prior_hash != request_hash {
        return Err(invalid_invite());
    }
    if invalidated {
        return Err(AppError::RedemptionInvalidated);
    }
    let result = serde_json::from_str(&json)
        .map_err(|_| AppError::internal("invalid redemption receipt"))?;
    Ok(Some(RedemptionReceipt {
        result,
        salt,
        remember,
    }))
}

async fn read_redemption_response(
    state: &AppState,
    intent: &str,
    hash: &str,
    request_hash: &str,
) -> AppResult<Option<Response>> {
    let permit = state.hub.key_delivery.read(&state.pool).await;
    let Some(receipt) =
        redemption_receipt(&mut *state.pool.acquire().await?, hash, request_hash).await?
    else {
        return Ok(None);
    };
    let token = receipt.salt.map(|salt| redemption_token(intent, &salt));
    let mut response = if receipt.result.ring.is_some() {
        crate::key_delivery::response(receipt.result, permit)?
    } else {
        drop(permit);
        Json(receipt.result).into_response()
    };
    if let Some(token) = token {
        response.headers_mut().insert(
            header::SET_COOKIE,
            auth::session_cookie(state.config.session_cookie(), &token, receipt.remember)?,
        );
    }
    Ok(Some(response))
}

/// The random salt is saved with the receipt. Recovering a cookie still requires the
/// caller's secret 256-bit intent ID; the database stores neither that secret nor the bearer.
fn redemption_token(intent: &str, salt: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(format!(
        "stoa/redeem/session/v1/{salt}/{intent}"
    )))
}

async fn redeem_result(
    connection: &mut sqlx::SqliteConnection,
    device_id: Uuid,
    bundle_id: &str,
    pairing: Option<RedeemedPairing>,
    ring: Option<String>,
    joined: bool,
) -> AppResult<Json<AccessRedeemResult>> {
    let daemon_ids = sqlx::query_scalar::<_, String>(
        "SELECT daemon_id FROM access_grants WHERE bundle_id = ? ORDER BY daemon_id",
    )
    .bind(bundle_id)
    .fetch_all(&mut *connection)
    .await?
    .iter()
    .map(|value| {
        value
            .parse()
            .map_err(|error| AppError::internal(format!("stored grant: {error}")))
    })
    .collect::<AppResult<Vec<DaemonId>>>()?;
    let person: Option<String> = sqlx::query_scalar("SELECT name FROM access_bundles WHERE id = ?")
        .bind(bundle_id)
        .fetch_one(&mut *connection)
        .await?;

    Ok(Json(AccessRedeemResult {
        device_id,
        pairing,
        ring,
        daemon_ids,
        joined,
        person_name: person,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceQuery {
    daemon_id: DaemonId,
}

/// `GET /api/access/devices?daemonId=`: every device that may use the Daemon.
pub async fn devices(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<DeviceQuery>,
) -> AppResult<Json<AccessDeviceList>> {
    let access = access::require_access(&state, &headers).await?;
    access.require_daemon(query.daemon_id)?;
    let current = access.device.clone();
    let rows = sqlx::query(
        "SELECT d.id, d.bundle_id, d.name, d.kind, d.created_at, d.last_active_at, d.notify_all,
                b.name AS person_name, b.agent_notification_mode, b.agent_notification_revision,
                d.encryption_key
         FROM access_devices d
         JOIN access_bundles b ON b.id = d.bundle_id
         JOIN access_grants g ON g.bundle_id = d.bundle_id
         WHERE g.daemon_id = ?
         ORDER BY d.created_at",
    )
    .bind(query.daemon_id.to_string())
    .fetch_all(&state.pool)
    .await?;
    let devices = rows
        .iter()
        .map(|row| device_from_row(row, &current))
        .collect::<AppResult<Vec<_>>>()?;
    Ok(Json(AccessDeviceList { devices }))
}

/// The asking device itself, as `GET /api/auth/status` reports it; `None` once it is gone.
pub async fn current_device(
    pool: &sqlx::SqlitePool,
    device: &access::DeviceAccess,
) -> AppResult<Option<AccessDevice>> {
    sqlx::query(
        "SELECT d.id, d.bundle_id, d.name, d.kind, d.created_at, d.last_active_at, d.notify_all,
                b.name AS person_name, b.agent_notification_mode, b.agent_notification_revision,
                d.encryption_key
         FROM access_devices d JOIN access_bundles b ON b.id = d.bundle_id
         WHERE d.id = ?",
    )
    .bind(device.id.to_string())
    .fetch_optional(pool)
    .await?
    .map(|row| device_from_row(&row, device))
    .transpose()
}

fn device_from_row(
    row: &sqlx::sqlite::SqliteRow,
    current: &access::DeviceAccess,
) -> AppResult<AccessDevice> {
    let id: Uuid = parse(&row.try_get::<String, _>("id")?)?;
    let bundle: Uuid = parse(&row.try_get::<String, _>("bundle_id")?)?;
    Ok(AccessDevice {
        id,
        encryption_key: if id == current.id {
            row.try_get("encryption_key")?
        } else {
            None
        },
        name: row.try_get("name")?,
        kind: match row.try_get::<String, _>("kind")?.as_str() {
            "temporary" => AccessDeviceKind::Temporary,
            _ => AccessDeviceKind::Device,
        },
        created_at: row.try_get("created_at")?,
        last_active_at: row.try_get("last_active_at")?,
        current: id == current.id,
        own: bundle == current.bundle_id,
        notify_all: row.try_get::<i64, _>("notify_all")? != 0,
        person_name: row.try_get("person_name")?,
        agent_notification_default: if bundle == current.bundle_id {
            let mode: String = row.try_get("agent_notification_mode")?;
            Some(stoa_protocol::AgentNotificationDefault {
                mode: crate::sql_text::parse(&mode)
                    .ok_or_else(|| AppError::internal("invalid person notification mode"))?,
                revision: row.try_get("agent_notification_revision")?,
            })
        } else {
            None
        },
    })
}

/// `POST /api/access/devices/{id}/revoke`: unregisters a device that shares a Daemon with this
/// one. A temporary device may only end itself.
pub async fn revoke(
    State(state): State<AppState>,
    Path(device_id): Path<Uuid>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    let current = access.device.clone();
    let target = sqlx::query("SELECT bundle_id, token_hash FROM access_devices WHERE id = ?")
        .bind(device_id.to_string())
        .fetch_optional(&state.pool)
        .await?
        .ok_or(AppError::NotFound)?;
    let target_bundle: Uuid = parse(&target.try_get::<String, _>("bundle_id")?)?;
    if current.kind == DeviceKind::Temporary && device_id != current.id {
        return Err(AppError::Forbidden);
    }
    if target_bundle != current.bundle_id {
        let shared = sqlx::query_scalar::<_, String>(
            "SELECT daemon_id FROM access_grants WHERE bundle_id = ?",
        )
        .bind(target_bundle.to_string())
        .fetch_all(&state.pool)
        .await?
        .iter()
        .filter_map(|value| value.parse::<DaemonId>().ok())
        .any(|daemon_id| access.allows(daemon_id));
        if !shared {
            return Err(AppError::NotFound);
        }
    }
    let hosts = access::remove_device_by_hash(
        &state.pool,
        &target.try_get::<String, _>("token_hash")?,
        &state.hub,
    )
    .await?;
    crate::host_membership::changed(&state, hosts).await;
    tracing::info!(%device_id, by = %current.id, "Device unregistered");
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/daemons/{id}/leave`: removes this device's bundle from a Host, leaving the Host and
/// its Workspaces on the Server. The Host can be paired again from the Host computer with
/// `stoa daemon pair`; if no bundle remains and the Host stays offline for 14 days, the sweep
/// removes it.
pub async fn leave_daemon(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    if access.device.kind == DeviceKind::Temporary {
        return Err(AppError::Forbidden);
    }
    access.require_daemon(daemon_id)?;
    let bundle_key = access.device.bundle_id.to_string();
    let daemon_key = daemon_id.to_string();
    let (key_change, mut transaction) = state.hub.key_delivery.begin(&state.pool).await?;
    let removed = sqlx::query("DELETE FROM access_grants WHERE bundle_id = ? AND daemon_id = ?")
        .bind(&bundle_key)
        .bind(&daemon_key)
        .execute(&mut *transaction)
        .await?
        .rows_affected();
    if removed == 0 {
        return Err(AppError::NotFound);
    }
    let departing: Vec<(String, String)> =
        sqlx::query_as("SELECT ?, id FROM access_devices WHERE bundle_id = ?")
            .bind(&daemon_key)
            .bind(&bundle_key)
            .fetch_all(&mut *transaction)
            .await?;
    let hosts = crate::host_membership::record(&mut transaction, departing).await?;
    // Clear this bundle's notification state for the Panes of the Host it just left.
    sqlx::query(
        "DELETE FROM access_pane_requesters
         WHERE bundle_id = ?
           AND pane_id IN (
               SELECT p.id FROM panes p
               JOIN tabs t ON t.id = p.tab_id
               JOIN workspaces w ON w.id = t.workspace_id
               WHERE w.daemon_id = ?
           )",
    )
    .bind(&bundle_key)
    .bind(&daemon_key)
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "DELETE FROM notification_receipts
         WHERE bundle_id = ?
           AND pane_id IN (
               SELECT p.id FROM panes p
               JOIN tabs t ON t.id = p.tab_id
               JOIN workspaces w ON w.id = t.workspace_id
               WHERE w.daemon_id = ?
           )",
    )
    .bind(&bundle_key)
    .bind(&daemon_key)
    .execute(&mut *transaction)
    .await?;
    key_change
        .commit(&state.hub, transaction, &hosts, None)
        .await?;
    crate::host_membership::changed(&state, hosts).await;
    let sequence = crate::state::latest_sequence(&state.pool).await?;
    state
        .hub
        .send(stoa_protocol::ServerMessage::SnapshotRequired { sequence });
    tracing::info!(
        %daemon_id,
        bundle_id = %access.device.bundle_id,
        by = %access.device.id,
        "Bundle left Daemon"
    );
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/access/devices/self`: renames the asking device, changes whether it gets every
/// Agent notification of its Daemons, or, on remembered devices, edits its person's name or new
/// Pane notification default.
pub async fn update_self(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(update): Json<AccessDeviceUpdate>,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    let device = access.device;
    let name = update.name.as_deref().map(device_name).transpose()?;
    let person = update.person_name.as_deref().map(person_name).transpose()?;
    if device.kind == DeviceKind::Temporary
        && (person.is_some() || update.agent_notification_default.is_some())
    {
        return Err(AppError::Forbidden);
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(setting) = update.agent_notification_default {
        let updated = sqlx::query(
            "UPDATE access_bundles
             SET agent_notification_mode = ?, agent_notification_revision = agent_notification_revision + 1
             WHERE id = ? AND agent_notification_revision = ?",
        )
        .bind(crate::sql_text::text(setting.mode))
        .bind(device.bundle_id.to_string())
        .bind(setting.revision)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(AppError::Conflict(stoa_text::text!(
                "server.access.notificationSettingChanged"
            )));
        }
    }
    if let Some(person) = person {
        sqlx::query("UPDATE access_bundles SET name = ? WHERE id = ?")
            .bind(person)
            .bind(device.bundle_id.to_string())
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "UPDATE access_devices
         SET name = COALESCE(?, name), notify_all = COALESCE(?, notify_all)
         WHERE id = ?",
    )
    .bind(name)
    .bind(update.notify_all.map(i64::from))
    .bind(device.id.to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/access/activity`: the person used this device, so it stays registered and, for a
/// remembered device, its session cookie is renewed for another 14 days. With a Pane, they just
/// asked its Agent for work and get its notifications.
pub async fn activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(activity): Json<AccessActivity>,
) -> AppResult<Response> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    let device = access.device.clone();
    sqlx::query(
        "UPDATE access_devices SET last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?",
    )
    .bind(device.id.to_string())
    .execute(&state.pool)
    .await?;
    if let Some(pane_id) = activity.pane_id {
        access.require_pane(&state.pool, pane_id).await?;
        crate::notification_ledger::request(
            &state.pool,
            pane_id,
            Some(&device.bundle_id.to_string()),
        )
        .await?;
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    if device.kind == DeviceKind::Device
        && let Some(token) = auth::session_token(state.config.session_cookie(), &headers)
    {
        response.headers_mut().insert(
            header::SET_COOKIE,
            auth::session_cookie(state.config.session_cookie(), &token, true)?,
        );
    }
    Ok(response)
}

/// Removes lapsed devices, bundles left without one, used or expired invitations older than a day,
/// expired share links and the requesters of Panes that are gone.
pub async fn sweep(pool: &sqlx::SqlitePool) -> AppResult<u64> {
    let (count, _) = sweep_membership(pool, &crate::hub::Hub::new(pool.clone())).await?;
    Ok(count)
}

async fn sweep_membership(
    pool: &sqlx::SqlitePool,
    hub: &crate::hub::Hub,
) -> AppResult<(u64, Vec<DaemonId>)> {
    let (key_change, mut transaction) = hub.key_delivery.begin(pool).await?;
    let now: String = sqlx::query_scalar("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
        .fetch_one(&mut *transaction)
        .await?;
    let expired: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT id FROM access_devices WHERE last_active_at <= ",
        crate::access::device_lapse!("?")
    ))
    .bind(now)
    .fetch_all(&mut *transaction)
    .await?;
    let expired = serde_json::to_string(&expired)
        .map_err(|_| AppError::internal("encoding expired devices"))?;
    let departing: Vec<(String, String)> = sqlx::query_as(
        "SELECT g.daemon_id, d.id FROM access_devices d JOIN access_grants g ON d.bundle_id = g.bundle_id
         WHERE d.id IN (SELECT value FROM json_each(?))",
    ).bind(&expired).fetch_all(&mut *transaction).await?;
    let hosts = crate::host_membership::record(&mut transaction, departing).await?;
    let devices =
        sqlx::query("DELETE FROM access_devices WHERE id IN (SELECT value FROM json_each(?))")
            .bind(&expired)
            .execute(&mut *transaction)
            .await?
            .rows_affected();
    sqlx::query(
        "DELETE FROM access_bundles
         WHERE NOT EXISTS (SELECT 1 FROM access_devices WHERE bundle_id = access_bundles.id)",
    )
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "DELETE FROM access_invites
         WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')",
    )
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "UPDATE access_invites SET ring = NULL
         WHERE ring IS NOT NULL AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .execute(&mut *transaction)
    .await?;
    let expired_pairs: Vec<String> = sqlx::query_scalar(
        "DELETE FROM pending_pairings WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') RETURNING daemon_id",
    ).fetch_all(&mut *transaction).await?;
    let expired_resets = crate::key_reset::expire(&mut transaction).await?;
    sqlx::query(
        "DELETE FROM access_redemption_intents WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    ).execute(&mut *transaction).await?;
    sqlx::query(
        "DELETE FROM access_device_messages WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .execute(&mut *transaction)
    .await?;
    sqlx::query("DELETE FROM host_registration_intents WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
        .execute(&mut *transaction).await?;
    sqlx::query(
        "DELETE FROM host_deliveries WHERE created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days', '-10 minutes')",
    )
    .execute(&mut *transaction)
    .await?;
    crate::shares::sweep(&mut *transaction).await?;
    sqlx::query(
        "DELETE FROM access_pane_requesters
         WHERE NOT EXISTS (SELECT 1 FROM panes WHERE panes.id = access_pane_requesters.pane_id)",
    )
    .execute(&mut *transaction)
    .await?;
    key_change.commit(hub, transaction, &hosts, None).await?;
    let expirations = expired_pairs
        .into_iter()
        .chain(expired_resets)
        .collect::<std::collections::HashSet<_>>();
    for host in expirations {
        let daemon = host
            .parse()
            .map_err(|_| AppError::internal("invalid expired Host ID"))?;
        if !hosts.contains(&daemon) {
            hub.host_keys_changed(daemon);
        }
    }
    Ok((devices, hosts))
}

/// Sweeps lapsed devices and orphan offline Hosts every ten minutes.
pub fn spawn_sweep(state: AppState) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(10 * 60));
        loop {
            interval.tick().await;
            match sweep_membership(&state.pool, &state.hub).await {
                Ok((removed, hosts)) => {
                    crate::host_membership::changed(&state, hosts).await;
                    if removed != 0 {
                        tracing::info!(removed, "Lapsed devices removed");
                    }
                }
                Err(error) => tracing::warn!(%error, "Device sweep failed"),
            }
            if let Err(error) = crate::personal_drafts::sweep(&state.pool).await {
                tracing::warn!(%error, "Draft cleanup failed");
            }
            if let Err(error) = crate::install::cleanup_expired(&state).await {
                tracing::warn!(%error, "Install session sweep failed");
            }
            match crate::state::sweep_orphan_daemons(&state).await {
                Ok(0) => {}
                Ok(removed) => tracing::info!(removed, "Orphan offline Daemons removed"),
                Err(error) => tracing::warn!(%error, "Orphan Daemon sweep failed"),
            }
            // At start too, since an interval's first tick is immediate.
            if let Err(error) = crate::install::refresh_setup_code(&state).await {
                tracing::warn!(%error, "Setup code refresh failed");
            }
        }
    });
}

fn parse(value: &str) -> AppResult<Uuid> {
    value
        .parse()
        .map_err(|error| AppError::internal(format!("stored access ID: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_host_invitation_needs_the_credential_that_issued_it_when_it_is_written() {
        let pool = crate::tests::harness::database().await;
        let host = crate::tests::harness::add_host_with_credential(&pool, "old").await;
        let state = AppState::new(pool.clone(), crate::tests::harness::config());
        let issue = async |credential: &str| {
            create_invite(
                &state,
                AccessInviteKind::Daemon,
                Some(host),
                None,
                Issuer::Host(&token_hash(credential)),
                crate::tests::harness::INVITE_VERIFIER,
                None,
            )
            .await
        };
        issue("old").await.unwrap();
        // A relink commits between the request's authentication and the invitation's write.
        sqlx::query("UPDATE daemons SET credential_hash = ? WHERE id = ?")
            .bind(token_hash("new"))
            .bind(host.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert!(matches!(issue("old").await, Err(AppError::Unauthorized)));
        issue("new").await.unwrap();
        // So does a newer setup code that cleared it.
        sqlx::query("UPDATE daemons SET credential_hash = NULL WHERE id = ?")
            .bind(host.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert!(matches!(issue("new").await, Err(AppError::Unauthorized)));
    }

    #[test]
    fn codes_read_back_however_they_are_typed() {
        let code = invite_code();
        assert_eq!(code.len(), CODE_HALF * 2 + 1);
        assert_eq!(normalize_code(&code.to_lowercase().replace('-', " ")), code);
        assert!(
            code.chars()
                .filter(|character| *character != '-')
                .all(|character| CODE_ALPHABET.contains(&(character as u8)))
        );
    }
}
