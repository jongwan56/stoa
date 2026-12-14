//! Access checks and storage for opaque E2E key envelopes and delivery messages.

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sqlx::{Row, SqliteConnection};
use stoa_domain::DaemonId;
use stoa_protocol::{
    DaemonServerMessage, EnvelopeSource, HostDelivery, HostDeliveryRequest, HostIdentityKey,
    HostKeyGeneration, HostKeyState, HostKeyView, HostRemoval, KeyGenerationState,
    KeyGenerationStatement, KeyRecipient, KeyRecipients, PairAccept, PendingPairHello,
    PrepareKeyGeneration, PublishRecipientEnvelope, RecipientEnvelope, Sealed, SelfKeyEnvelope,
};
use uuid::Uuid;

use crate::{
    AppError, AppResult, AppState,
    access::require_access,
    auth::{authenticate_daemon, require_origin},
};

pub(crate) fn decode_fixed<const LEN: usize>(value: &str) -> AppResult<[u8; LEN]> {
    if value.len() != (LEN * 4).div_ceil(3) {
        return Err(AppError::invalid("invalid E2E key field length"));
    }
    let mut decoded = [0; LEN];
    URL_SAFE_NO_PAD
        .decode_slice(value, &mut decoded)
        .map_err(|_| AppError::invalid("invalid E2E key field encoding"))?;
    Ok(decoded)
}

pub(crate) fn validate_public_key(value: &str) -> AppResult<()> {
    // DER SubjectPublicKeyInfo with the ecPublicKey and prime256v1 OIDs and a SEC1 point.
    // Endpoints validate the point itself before using it.
    let der = decode_fixed::<91>(value)?;
    let prefix = b"\x30\x59\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07\x03\x42\x00\x04";
    if !der.starts_with(prefix) {
        return Err(AppError::invalid("invalid P-256 public key"));
    }
    Ok(())
}

fn validate_envelope(value: &str) -> AppResult<()> {
    if decode_fixed::<113>(value)?[0] != 4 {
        return Err(AppError::invalid("invalid Host key envelope"));
    }
    Ok(())
}

fn validate_statement(statement: &KeyGenerationStatement) -> AppResult<()> {
    if statement.g == 0 || statement.previous_active >= statement.g {
        return Err(AppError::invalid("invalid key generation"));
    }
    decode_fixed::<32>(&statement.commitment)?;
    decode_fixed::<64>(&statement.signature)?;
    Ok(())
}

fn uuid(value: &str) -> AppResult<Uuid> {
    value
        .parse()
        .map_err(|_| AppError::internal("invalid stored E2E ID"))
}

pub async fn publish_identity(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(key): Json<HostIdentityKey>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    validate_public_key(&key.identity_key)?;
    let changed =
        sqlx::query("UPDATE daemons SET identity_key = ? WHERE id = ? AND identity_key IS NULL")
            .bind(&key.identity_key)
            .bind(daemon_id.to_string())
            .execute(&state.pool)
            .await?;
    if changed.rows_affected() == 0 {
        return Err(AppError::Conflict("Host identity is already set".into()));
    }
    state.hub.host_keys_changed(daemon_id);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn key_state(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Json<HostKeyState>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut transaction = state.pool.begin().await?;
    let result = HostKeyState {
        view: view(&mut transaction, daemon_id, None, false).await?,
        recipients: recipients(&mut transaction, daemon_id).await?,
    };
    transaction.commit().await?;
    Ok(Json(result))
}

pub async fn device_generations(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<axum::response::Response> {
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = require_access(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    let keys_missing = state.hub.daemon_keys_missing(daemon_id).await;
    let mut transaction = state.pool.begin().await?;
    let result = view(
        &mut transaction,
        daemon_id,
        Some(access.device.id),
        keys_missing,
    )
    .await?;
    transaction.commit().await?;
    crate::key_delivery::response(result, delivery)
}

async fn view(
    connection: &mut SqliteConnection,
    daemon_id: DaemonId,
    device_id: Option<Uuid>,
    keys_missing: bool,
) -> AppResult<HostKeyView> {
    let (identity_key, rotation_pending, generation_floor) = sqlx::query_as(
        "SELECT identity_key, rotation_pending, key_generation_floor FROM daemons WHERE id = ?",
    )
    .bind(daemon_id.to_string())
    .fetch_one(&mut *connection)
    .await?;
    let generations = sqlx::query(
        "SELECT g.generation, g.state, g.removal_revision, g.previous_active, g.commitment, g.signature, e.envelope, e.source
         FROM host_key_generations g LEFT JOIN host_key_envelopes e
           ON e.daemon_id = g.daemon_id AND e.generation = g.generation AND e.device_id = ?
         WHERE g.daemon_id = ? ORDER BY g.generation",
    )
    .bind(device_id.map(|id| id.to_string())).bind(daemon_id.to_string())
    .fetch_all(connection).await?
    .iter().map(|row| {
        let state = match row.try_get::<String, _>("state")?.as_str() {
            "prepared" => KeyGenerationState::Prepared,
            "active" => KeyGenerationState::Active,
            "retiring" => KeyGenerationState::Retiring,
            "retired" => KeyGenerationState::Retired,
            "abandoned" => KeyGenerationState::Abandoned,
            _ => return Err(AppError::internal("invalid stored key generation state")),
        };
        let revision: i64 = row.try_get("removal_revision")?;
        let statement = KeyGenerationStatement {
            g: row.try_get("generation")?,
            removal_revision: revision.try_into().map_err(|_| AppError::internal("invalid removal revision"))?,
            previous_active: row.try_get("previous_active")?,
            commitment: row.try_get("commitment")?,
            signature: row.try_get("signature")?,
        };
        Ok(HostKeyGeneration {
            statement, state,
            envelope_source: if matches!(state, KeyGenerationState::Active | KeyGenerationState::Retiring) {
                row.try_get::<Option<String>, _>("source")?.as_deref()
                    .map(EnvelopeSource::try_from).transpose().map_err(AppError::internal)?
            } else { None },
            envelope: if matches!(state, KeyGenerationState::Active | KeyGenerationState::Retiring) {
                row.try_get("envelope")?
            } else { None },
        })
    }).collect::<AppResult<_>>()?;
    Ok(HostKeyView {
        identity_key,
        rotation_pending,
        generation_floor,
        keys_missing,
        generations,
    })
}

pub(crate) async fn recipients(
    connection: &mut SqliteConnection,
    daemon_id: DaemonId,
) -> AppResult<KeyRecipients> {
    let daemon_id = daemon_id.to_string();
    let revision: i64 = sqlx::query_scalar("SELECT removal_revision FROM daemons WHERE id = ?")
        .bind(&daemon_id)
        .fetch_one(&mut *connection)
        .await?;
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT d.id, d.encryption_key
         FROM access_devices d JOIN access_grants g ON d.bundle_id = g.bundle_id
         WHERE g.daemon_id = ? ORDER BY d.id",
    )
    .bind(&daemon_id)
    .fetch_all(&mut *connection)
    .await?;
    let devices = rows
        .into_iter()
        .map(|(id, encryption_key)| {
            Ok(KeyRecipient {
                device_id: uuid(&id)?,
                encryption_key: Some(encryption_key),
            })
        })
        .collect::<AppResult<_>>()?;
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT removal_revision, device_ids FROM host_removals WHERE daemon_id = ? ORDER BY removal_revision",
    ).bind(&daemon_id).fetch_all(&mut *connection).await?;
    let removals = rows
        .into_iter()
        .map(|(revision, device_ids)| {
            Ok(HostRemoval {
                removal_revision: revision
                    .try_into()
                    .map_err(|_| AppError::internal("invalid removal revision"))?,
                device_ids: serde_json::from_str(&device_ids)
                    .map_err(|_| AppError::internal("invalid removal history"))?,
            })
        })
        .collect::<AppResult<_>>()?;
    Ok(KeyRecipients {
        devices,
        removal_revision: revision
            .try_into()
            .map_err(|_| AppError::internal("invalid removal revision"))?,
        removals,
    })
}

/// Reconstruct mandatory notifications from state, independently of the bounded control queue.
pub(crate) async fn recipients_due(
    pool: &sqlx::SqlitePool,
    daemon_id: DaemonId,
) -> AppResult<bool> {
    Ok(
        sqlx::query_scalar("SELECT rotation_pending FROM daemons WHERE id = ?")
            .bind(daemon_id.to_string())
            .fetch_one(pool)
            .await?,
    )
}

pub(crate) async fn send_recipients(state: &AppState, daemon_id: DaemonId) -> AppResult<()> {
    let mut connection = state.pool.acquire().await?;
    let data = recipients(&mut connection, daemon_id).await?;
    if state
        .hub
        .send_daemon_control(daemon_id, DaemonServerMessage::KeyRecipients(data))
        .await
    {
        Ok(())
    } else {
        Err(AppError::Conflict(
            "Host key recipient notification deferred".into(),
        ))
    }
}

pub async fn prepare_generation(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<PrepareKeyGeneration>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let statement = request.statement;
    validate_statement(&statement)?;
    let revision = i64::try_from(statement.removal_revision)
        .map_err(|_| AppError::invalid("invalid removal revision"))?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let result = sqlx::query(
        "INSERT INTO host_key_generations (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
         SELECT d.id, ?2, 'prepared', ?3, ?4, ?5, ?6 FROM daemons d
         WHERE d.id = ?1 AND identity_key IS NOT NULL AND removal_revision = ?3
           AND ?2 > MAX(d.key_generation_floor, COALESCE((SELECT MAX(generation) FROM host_key_generations WHERE daemon_id = d.id), 0))
           AND ?4 = COALESCE((SELECT generation FROM host_key_generations WHERE daemon_id = d.id AND state = 'active'), 0)",
    )
    .bind(daemon_id.to_string()).bind(statement.g).bind(revision).bind(statement.previous_active)
    .bind(statement.commitment).bind(statement.signature).execute(&mut *tx).await?;
    if result.rows_affected() != 1 {
        return Err(AppError::Conflict(
            "Invalid Host key generations state".into(),
        ));
    }
    for envelope in request.envelopes {
        daemon_envelope(&mut tx, daemon_id, statement.g, &envelope, true).await?;
    }
    tx.commit().await?;
    state.hub.host_keys_changed(daemon_id);
    Ok(StatusCode::NO_CONTENT)
}

/// An uncertain prepare is canceled before the Daemon allocates another generation.
pub async fn abandon_generation(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(statement): Json<KeyGenerationStatement>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon, &headers).await?;
    validate_statement(&statement)?;
    let host = daemon.to_string();
    let revision = i64::try_from(statement.removal_revision)
        .map_err(|_| AppError::invalid("invalid removal revision"))?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let changed = sqlx::query(
        "INSERT INTO host_key_generations
            (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
         VALUES (?, ?, 'abandoned', ?, ?, ?, ?)
         ON CONFLICT(daemon_id, generation) DO UPDATE SET state = 'abandoned'
         WHERE state IN ('prepared', 'abandoned') AND commitment = excluded.commitment",
    )
    .bind(&host)
    .bind(statement.g)
    .bind(revision)
    .bind(statement.previous_active)
    .bind(statement.commitment)
    .bind(statement.signature)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(AppError::Conflict(
            "Host generation cannot be abandoned".into(),
        ));
    }
    sqlx::query("DELETE FROM host_key_envelopes WHERE daemon_id = ? AND generation = ?")
        .bind(&host)
        .bind(statement.g)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.hub.host_keys_changed(daemon);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn activate_generation(
    State(state): State<AppState>,
    Path((daemon_id, g)): Path<(DaemonId, u32)>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let (key_change, mut tx) = state.hub.key_delivery.begin(&state.pool).await?;
    let daemon = daemon_id.to_string();
    let status: Option<(String, bool)> = sqlx::query_as(
        "SELECT k.state, k.removal_revision = d.removal_revision FROM host_key_generations k
         JOIN daemons d ON d.id = k.daemon_id WHERE k.daemon_id = ? AND k.generation = ?",
    )
    .bind(&daemon)
    .bind(g)
    .fetch_optional(&mut *tx)
    .await?;
    if status.as_ref().is_some_and(|(state, _)| state == "active") {
        return Ok(StatusCode::NO_CONTENT);
    }
    if status
        .as_ref()
        .is_some_and(|(state, exact)| state == "prepared" && !exact)
    {
        sqlx::query("UPDATE host_key_generations SET state = 'abandoned' WHERE daemon_id = ? AND generation = ?")
            .bind(&daemon).bind(g).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM host_key_envelopes WHERE daemon_id = ? AND generation = ?")
            .bind(&daemon)
            .bind(g)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        state.hub.host_keys_changed(daemon_id);
        return Err(AppError::MembershipChanged);
    }
    let eligible: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM host_key_generations g JOIN daemons d ON g.daemon_id = d.id
         WHERE d.id = ? AND g.generation = ? AND g.state = 'prepared'
           AND g.removal_revision = d.removal_revision
           AND g.previous_active = COALESCE((SELECT generation FROM host_key_generations
               WHERE daemon_id = d.id AND state = 'active'), 0))",
    )
    .bind(&daemon)
    .bind(g)
    .fetch_one(&mut *tx)
    .await?;
    if !eligible {
        return Err(AppError::Conflict(
            "Invalid prepared Host key generation".into(),
        ));
    }
    sqlx::query("UPDATE host_key_generations SET state = 'retiring' WHERE daemon_id = ? AND state = 'active'")
        .bind(&daemon).execute(&mut *tx).await?;
    sqlx::query(
        "UPDATE host_key_generations SET state = 'active' WHERE daemon_id = ? AND generation = ?",
    )
    .bind(&daemon)
    .bind(g)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE daemons SET rotation_pending = 0 WHERE id = ?")
        .bind(&daemon)
        .execute(&mut *tx)
        .await?;
    key_change
        .commit(&state.hub, tx, &[daemon_id], None)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn acknowledge_removals(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(ack): Json<stoa_protocol::HostRemovalAck>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let revision = i64::try_from(ack.removal_revision)
        .map_err(|_| AppError::invalid("invalid removal revision"))?;
    sqlx::query(
        "DELETE FROM host_removals WHERE daemon_id = ? AND removal_revision <= ?
         AND ? <= (SELECT removal_revision FROM daemons WHERE id = ?)",
    )
    .bind(daemon_id.to_string())
    .bind(revision)
    .bind(revision)
    .bind(daemon_id.to_string())
    .execute(&state.pool)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(serde::Deserialize)]
pub struct SealedPage {
    generation: u32,
}

pub async fn sealed_records(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    axum::extract::Query(page): axum::extract::Query<SealedPage>,
    headers: HeaderMap,
) -> AppResult<Json<Vec<stoa_protocol::HostSealedRecord>>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let host = daemon_id.to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let retiring: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM host_key_generations WHERE daemon_id = ? AND state = 'retiring' AND generation = ?)",
    ).bind(&host).bind(page.generation).fetch_one(&mut *tx).await?;
    if !retiring {
        return Err(AppError::KeyGenerationStale);
    }
    let records = crate::sealed_sites::page(&mut tx, &host, page.generation).await?;
    tx.commit().await?;
    Ok(Json(records))
}

/// Applies every replacement in one transaction, or none of them.
pub async fn replace_sealed(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(requests): Json<Vec<stoa_protocol::HostSealedUpdate>>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    if requests.is_empty() {
        return Err(AppError::invalid("empty sealed replacement"));
    }
    let host = daemon_id.to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    for request in &requests {
        let (old, purpose, _) = request.previous.parts();
        let (new, replacement_purpose, _) = request.sealed.parts();
        if purpose != replacement_purpose || old >= new {
            return Err(AppError::invalid("invalid sealed replacement"));
        }
        require_active_generation(&mut tx, daemon_id, new).await?;
        let retiring: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM host_key_generations WHERE daemon_id = ? AND generation = ? AND state = 'retiring')",
        ).bind(&host).bind(old).fetch_one(&mut *tx).await?;
        if !retiring {
            return Err(AppError::KeyGenerationStale);
        }
        crate::sealed_sites::replace(&mut tx, &host, request).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn discard_sealed(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(record): Json<stoa_protocol::HostSealedRecord>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon, &headers).await?;
    let host = daemon.to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let retiring: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM host_key_generations WHERE daemon_id = ? AND generation = ? AND state = 'retiring')",
    ).bind(&host).bind(record.sealed.parts().0).fetch_one(&mut *tx).await?;
    if !retiring {
        return Err(AppError::KeyGenerationStale);
    }
    crate::sealed_sites::discard(&mut tx, &host, &record).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn require_active_generation(
    connection: &mut SqliteConnection,
    daemon_id: DaemonId,
    generation: u32,
) -> AppResult<()> {
    let (active, rotating): (Option<u32>, bool) = sqlx::query_as(
        "SELECT g.generation, d.rotation_pending OR EXISTS(
                SELECT 1 FROM daemon_key_resets r WHERE r.daemon_id = d.id AND r.state = 'pending'
                  AND r.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             ) FROM daemons d
         LEFT JOIN host_key_generations g ON g.daemon_id = d.id AND g.state = 'active'
         WHERE d.id = ?",
    )
    .bind(daemon_id.to_string())
    .fetch_optional(connection)
    .await?
    .ok_or(AppError::NotFound)?;
    if rotating {
        return Err(AppError::KeyRotating);
    }
    if active != Some(generation) {
        return Err(AppError::KeyGenerationStale);
    }
    Ok(())
}

pub async fn retire_generation(
    State(state): State<AppState>,
    Path((daemon_id, generation)): Path<(DaemonId, u32)>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let host = daemon_id.to_string();
    let (admission, mut tx) = state.hub.key_delivery.begin(&state.pool).await?;
    let key: Option<String> = sqlx::query_scalar(
        "SELECT state FROM host_key_generations WHERE daemon_id = ? AND generation = ?",
    )
    .bind(&host)
    .bind(generation)
    .fetch_optional(&mut *tx)
    .await?;
    if key.as_deref() == Some("retired") {
        return Ok(StatusCode::NO_CONTENT);
    }
    if key.as_deref() != Some("retiring") {
        return Err(AppError::KeyGenerationStale);
    }
    sqlx::query(
        "DELETE FROM change_log WHERE EXISTS (SELECT 1 FROM json_tree(batch_json) WHERE atom = ?)",
    )
    .bind(&host)
    .execute(&mut *tx)
    .await?;
    if crate::sealed_sites::contains_generation(&mut tx, &host, generation).await? {
        return Err(AppError::Conflict(
            "Host key still protects stored values".into(),
        ));
    }
    sqlx::query("DELETE FROM host_key_envelopes WHERE daemon_id = ? AND generation = ?")
        .bind(&host)
        .bind(generation)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE host_key_generations SET state = 'retired' WHERE daemon_id = ? AND generation = ?",
    )
    .bind(&host)
    .bind(generation)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM pane_tag_aliases WHERE daemon_id = ?1 AND NOT EXISTS (
                 SELECT 1 FROM host_key_generations WHERE daemon_id = ?1 AND state = 'retiring')",
    )
    .bind(&host)
    .execute(&mut *tx)
    .await?;
    admission.commit(&state.hub, tx, &[], None).await?;
    state.hub.host_keys_changed(daemon_id);
    if let Ok(sequence) = crate::state::latest_sequence(&state.pool).await {
        state
            .hub
            .send(stoa_protocol::ServerMessage::SnapshotRequired { sequence });
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn daemon_envelope(
    connection: &mut SqliteConnection,
    daemon_id: DaemonId,
    generation: u32,
    envelope: &RecipientEnvelope,
    preparing: bool,
) -> AppResult<()> {
    validate_envelope(&envelope.envelope)?;
    if envelope.source == EnvelopeSource::SelfIssued {
        return Err(AppError::invalid("Daemon envelope cannot be self-issued"));
    }
    let result = sqlx::query(
        "INSERT INTO host_key_envelopes (daemon_id, generation, device_id, source, envelope)
         SELECT g.daemon_id, k.generation, d.id, ?6, ?4
         FROM access_devices d JOIN access_grants g ON d.bundle_id = g.bundle_id
         JOIN host_key_generations k ON k.daemon_id = g.daemon_id AND k.generation = ?2
         WHERE g.daemon_id = ?1 AND d.id = ?3
           AND d.encryption_key = ?7
           AND (k.state IN ('active', 'retiring') OR (?5 AND k.state = 'prepared'))
         ON CONFLICT (daemon_id, generation, device_id) DO UPDATE SET source = excluded.source, envelope = excluded.envelope",
    )
    .bind(daemon_id.to_string()).bind(generation).bind(envelope.device_id.to_string())
    .bind(&envelope.envelope).bind(preparing).bind(envelope.source.as_str())
    .bind(&envelope.encryption_key).execute(connection).await?;
    if result.rows_affected() == 0 {
        return Err(AppError::Conflict(
            "Device cannot receive this Host key envelope".into(),
        ));
    }
    Ok(())
}

pub async fn publish_envelope(
    State(state): State<AppState>,
    Path((daemon_id, g)): Path<(DaemonId, u32)>,
    headers: HeaderMap,
    Json(request): Json<PublishRecipientEnvelope>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM daemons d
         WHERE id = ? AND removal_revision = ? AND NOT rotation_pending
           AND NOT EXISTS(SELECT 1 FROM daemon_key_resets r WHERE r.daemon_id = d.id
                 AND r.state = 'pending' AND r.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    )
    .bind(daemon_id.to_string())
    .bind(
        i64::try_from(request.removal_revision)
            .map_err(|_| AppError::invalid("invalid removal revision"))?,
    )
    .fetch_one(&mut *tx)
    .await?;
    if !allowed {
        return Err(AppError::MembershipChanged);
    }
    daemon_envelope(&mut tx, daemon_id, g, &request.envelope, false).await?;
    tx.commit().await?;
    state.hub.host_keys_changed(daemon_id);
    Ok(StatusCode::NO_CONTENT)
}

/// Stored in the same transaction as the admission write, so its success can be
/// acknowledged after a lost response, including after a delivery leaves the queue.
#[derive(sqlx::FromRow)]
struct RegistrationReceipt {
    operation: String,
    payload_hash: String,
    delivery_id: Option<String>,
}

struct RegistrationIntent<'a> {
    device: Uuid,
    daemon: DaemonId,
    id: Uuid,
    operation: &'a str,
    hash: String,
}

impl<'a> RegistrationIntent<'a> {
    fn new(
        device: Uuid,
        daemon: DaemonId,
        id: Uuid,
        operation: &'a str,
        payload: &impl serde::Serialize,
    ) -> AppResult<Self> {
        let json = serde_json::to_string(payload)
            .map_err(|_| AppError::internal("encoding registration intent"))?;
        Ok(Self {
            device,
            daemon,
            id,
            operation,
            hash: crate::crypto::token_hash(&json),
        })
    }

    async fn receipt(&self, db: &mut SqliteConnection) -> AppResult<Option<RegistrationReceipt>> {
        let saved: Option<RegistrationReceipt> = sqlx::query_as(
            "SELECT operation, payload_hash, delivery_id FROM host_registration_intents
             WHERE device_id = ? AND daemon_id = ? AND intent_id = ?",
        )
        .bind(self.device.to_string())
        .bind(self.daemon.to_string())
        .bind(self.id.to_string())
        .fetch_optional(db)
        .await?;
        if let Some(receipt) = &saved
            && (receipt.operation != self.operation || receipt.payload_hash != self.hash)
        {
            return Err(AppError::invalid(
                "registration intent has a different payload",
            ));
        }
        Ok(saved)
    }

    async fn acknowledge(
        &self,
        db: &mut SqliteConnection,
        delivery_id: Option<Uuid>,
    ) -> AppResult<()> {
        sqlx::query(
            "INSERT INTO host_registration_intents (device_id, daemon_id, intent_id, operation, payload_hash, delivery_id, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days'))",
        ).bind(self.device.to_string()).bind(self.daemon.to_string()).bind(self.id.to_string())
            .bind(self.operation).bind(&self.hash).bind(delivery_id.map(|id| id.to_string())).execute(db).await?;
        Ok(())
    }
}

pub async fn self_envelope(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(envelope): Json<SelfKeyEnvelope>,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    validate_envelope(&envelope.envelope)?;
    let intent = RegistrationIntent::new(
        access.device.id,
        daemon_id,
        envelope.intent_id,
        "self_envelope",
        &envelope,
    )?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if intent.receipt(&mut tx).await?.is_some() {
        return Ok(StatusCode::NO_CONTENT);
    }
    let result = sqlx::query(
        "INSERT INTO host_key_envelopes (daemon_id, generation, device_id, source, envelope)
         SELECT g.daemon_id, k.generation, d.id, 'self', ?4
         FROM access_devices d JOIN access_grants g ON d.bundle_id = g.bundle_id
         JOIN host_key_generations k ON k.daemon_id = g.daemon_id AND k.generation = ?2
         WHERE g.daemon_id = ?1 AND d.id = ?3
           AND k.state IN ('active', 'retiring')
         ON CONFLICT (daemon_id, generation, device_id) DO UPDATE SET envelope = CASE WHEN host_key_envelopes.source = 'self'
             THEN excluded.envelope ELSE host_key_envelopes.envelope END",
    )
    .bind(daemon_id.to_string()).bind(envelope.g).bind(access.device.id.to_string())
    .bind(&envelope.envelope).execute(&mut *tx).await?;
    if result.rows_affected() == 0 {
        return Err(AppError::Forbidden);
    }
    intent.acknowledge(&mut tx, None).await?;
    tx.commit().await?;
    state.hub.host_keys_changed(daemon_id);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn pair_hello(
    State(state): State<AppState>,
    Path((daemon_id, invite_id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
    Json(retry): Json<stoa_protocol::PairHelloRequest>,
) -> AppResult<StatusCode> {
    let hello = &retry.hello;
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    if hello.invite_id != invite_id || hello.device_id != access.device.id {
        return Err(AppError::Forbidden);
    }
    validate_public_key(&hello.encryption_key)?;
    decode_fixed::<16>(&hello.nonce_d)?;
    decode_fixed::<32>(&hello.mac_d)?;
    let json =
        serde_json::to_string(&hello).map_err(|_| AppError::internal("encoding pairHello"))?;
    let intent = RegistrationIntent::new(
        access.device.id,
        daemon_id,
        retry.intent_id,
        "pair_hello",
        &retry,
    )?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if intent.receipt(&mut tx).await?.is_none() {
        let changed = sqlx::query(
            "UPDATE pending_pairings SET hello = ?4,
                 accept = CASE
                    WHEN json_extract(accept, '$.nonceH') = ?6 AND NOT EXISTS (
                        SELECT 1 FROM json_each(accept, '$.generations') AS sent
                        JOIN host_key_generations current ON current.daemon_id = ?1
                          AND current.generation = json_extract(sent.value, '$.g') AND current.state = 'active'
                    ) THEN NULL
                    ELSE accept
                 END
             WHERE daemon_id = ?1 AND invite_id = ?2 AND device_id = ?3
               AND (hello IS NULL OR hello = ?4)
               AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
               AND requested_key = ?5
               AND EXISTS (
                   SELECT 1 FROM access_devices d JOIN access_grants g ON g.bundle_id = d.bundle_id
                   WHERE d.id = ?3 AND d.encryption_key = ?5 AND g.daemon_id = ?1
               )",
        )
        .bind(daemon_id.to_string())
        .bind(invite_id.to_string())
        .bind(access.device.id.to_string())
        .bind(json)
        .bind(&hello.encryption_key)
        .bind(retry.refresh_after)
        .execute(&mut *tx)
        .await?;
        if changed.rows_affected() == 0 {
            return Err(AppError::NotFound);
        }
        intent.acknowledge(&mut tx, None).await?;
    }
    // A still-authorized device can resume the same hello after a membership change.
    // A successful receipt acknowledges admission; a stale accept must never prevent retry.
    sqlx::query(
        "UPDATE pending_pairings AS p SET accept = NULL
         WHERE p.daemon_id = ? AND p.invite_id = ? AND p.device_id = ?
           AND p.accept IS NOT NULL AND EXISTS (
             SELECT 1 FROM daemons d JOIN host_key_generations g ON g.daemon_id = d.id AND g.state = 'active'
             WHERE d.id = p.daemon_id AND NOT d.rotation_pending
               AND (d.removal_revision != CAST(json_extract(p.accept, '$.removalRevision') AS INTEGER)
                 OR NOT EXISTS (SELECT 1 FROM json_each(p.accept, '$.generations') AS sent
                                WHERE g.generation = json_extract(sent.value, '$.g')))
           )",
    ).bind(daemon_id.to_string()).bind(invite_id.to_string()).bind(access.device.id.to_string())
        .execute(&mut *tx).await?;
    let expires_at: Option<u64> = sqlx::query_scalar::<_, i64>(
        "SELECT unixepoch(p.expires_at) FROM pending_pairings p
         JOIN access_devices d ON p.device_id = d.id
         JOIN access_grants g ON d.bundle_id = g.bundle_id AND g.daemon_id = p.daemon_id
         WHERE p.invite_id = ? AND p.accept IS NULL AND NOT p.rejected
           AND p.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(invite_id.to_string())
    .fetch_optional(&mut *tx)
    .await?
    .map(pairing_expiry)
    .transpose()?;
    tx.commit().await?;
    if let Some(expires_at) = expires_at {
        state
            .hub
            .send_daemon_control(
                daemon_id,
                DaemonServerMessage::PairHello(PendingPairHello {
                    removal_revision: 0,
                    hello: retry.hello,
                    expires_at,
                }),
            )
            .await;
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn pair_result(
    State(state): State<AppState>,
    Path((daemon_id, invite_id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
) -> AppResult<axum::response::Response> {
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = require_access(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    let (accept, rejected): (Option<String>, bool) = sqlx::query_as(
        "SELECT accept, rejected FROM pending_pairings WHERE daemon_id = ? AND invite_id = ? AND device_id = ?
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    ).bind(daemon_id.to_string()).bind(invite_id.to_string()).bind(access.device.id.to_string())
    .fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    if rejected {
        return Err(AppError::PairingRejected);
    }
    let accept: Option<PairAccept> = accept
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| AppError::internal("invalid stored pairAccept"))?;
    let epoch = delivery.epoch(daemon_id).await?;
    let accept = accept.filter(|accept| {
        accept.removal_revision == epoch.revision()
            && accept
                .generations
                .iter()
                .any(|generation| epoch.accepts(generation.statement.g))
    });
    crate::key_delivery::response(accept, delivery)
}

pub(crate) async fn accept_pair(
    state: &AppState,
    daemon_id: DaemonId,
    accept: PairAccept,
) -> AppResult<()> {
    validate_public_key(&accept.identity_key)?;
    decode_fixed::<16>(&accept.nonce_h)?;
    decode_fixed::<32>(&accept.mac_h)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    // The transcript envelopes are only available through pair_result, after the browser
    // proves its session. Ordinary key views use separately sealed recipient envelopes.
    for generation in &accept.generations {
        validate_statement(&generation.statement)?;
        validate_envelope(&generation.envelope)?;
    }
    let json =
        serde_json::to_string(&accept).map_err(|_| AppError::internal("encoding pairAccept"))?;
    let changed = sqlx::query(
        "UPDATE pending_pairings SET accept = ?
         WHERE daemon_id = ? AND invite_id = ? AND device_id = ? AND hello IS NOT NULL
           AND accept IS NULL AND NOT rejected
           AND EXISTS(SELECT 1 FROM daemons d WHERE d.id = pending_pairings.daemon_id
                       AND d.removal_revision = ? AND NOT d.rotation_pending)
           AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(json)
    .bind(daemon_id.to_string())
    .bind(accept.invite_id.to_string())
    .bind(accept.device_id.to_string())
    .bind(
        i64::try_from(accept.removal_revision)
            .map_err(|_| AppError::invalid("invalid removal revision"))?,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let stored = changed.rows_affected() != 0;
    tracing::info!(
        %daemon_id,
        device_id = %accept.device_id,
        stored,
        "Host answered a pairing"
    );
    if stored {
        state.hub.host_keys_changed(daemon_id);
    }
    Ok(())
}

pub(crate) async fn reject_pair(
    state: &AppState,
    daemon_id: DaemonId,
    invite_id: Uuid,
    device_id: Uuid,
) -> AppResult<()> {
    let changed = sqlx::query(
        "UPDATE pending_pairings SET rejected = 1
         WHERE daemon_id = ? AND invite_id = ? AND device_id = ? AND hello IS NOT NULL
           AND accept IS NULL AND NOT rejected AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(daemon_id.to_string())
    .bind(invite_id.to_string())
    .bind(device_id.to_string())
    .execute(&state.pool)
    .await?;
    if changed.rows_affected() != 0 {
        state.hub.host_keys_changed(daemon_id);
    }
    Ok(())
}

/// Inspect only the key-generation metadata used to admit an attachment.
pub(crate) async fn relay_admission(
    state: &AppState,
    daemon_id: DaemonId,
    generation: u32,
) -> AppResult<Option<stoa_protocol::RelayAdmissionError>> {
    use stoa_protocol::RelayAdmissionError;

    let (active, rotating): (Option<u32>, bool) = sqlx::query_as(
        "SELECT k.generation, d.rotation_pending OR EXISTS(
                SELECT 1 FROM daemon_key_resets r WHERE r.daemon_id = d.id AND r.state = 'pending'
                  AND r.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             )
         FROM daemons d LEFT JOIN host_key_generations k ON k.daemon_id = d.id AND k.state = 'active'
         WHERE d.id = ?",
    )
    .bind(daemon_id.to_string())
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    Ok(if rotating {
        Some(RelayAdmissionError::KeyRotating)
    } else if active != Some(generation) {
        Some(RelayAdmissionError::KeyGenerationStale)
    } else {
        None
    })
}

pub async fn queue_delivery(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<HostDeliveryRequest>,
) -> AppResult<StatusCode> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    access.require_daemon(daemon_id)?;
    let (generation, purpose, _) = request.sealed.parts();
    if !matches!(
        purpose,
        "rpc.introduce" | "rpc.inviteKey" | "rpc.shareKey" | "rpc.notificationKey"
    ) {
        return Err(AppError::invalid("invalid Host delivery purpose"));
    }
    let intent = RegistrationIntent::new(
        access.device.id,
        daemon_id,
        request.intent_id,
        "host_delivery",
        &request,
    )?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(receipt) = intent.receipt(&mut tx).await? {
        let delivery_id = receipt
            .delivery_id
            .ok_or_else(|| AppError::internal("delivery receipt is missing its ID"))?;
        let queued: Option<(String, String)> = sqlx::query_as(
            "SELECT h.bundle_id, h.sealed FROM host_deliveries h
             JOIN access_devices d ON h.device_id = d.id AND h.bundle_id = d.bundle_id
             JOIN access_grants g ON d.bundle_id = g.bundle_id AND g.daemon_id = h.daemon_id
             WHERE h.id = ? AND h.daemon_id = ? AND h.device_id = ?",
        )
        .bind(&delivery_id)
        .bind(daemon_id.to_string())
        .bind(access.device.id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        if let Some((bundle_id, sealed)) = queued {
            let delivery = HostDelivery {
                id: uuid(&delivery_id)?,
                device_id: access.device.id,
                bundle_id: uuid(&bundle_id)?,
                removal_revision: 0,
                sealed: sealed
                    .try_into()
                    .map_err(|_| AppError::internal("invalid stored Host delivery"))?,
            };
            state
                .hub
                .send_daemon_control(daemon_id, DaemonServerMessage::HostDelivery(delivery))
                .await;
        }
        return Ok(StatusCode::ACCEPTED);
    }
    let id = Uuid::now_v7();
    let (active, rotating): (Option<u32>, bool) = sqlx::query_as(
        "SELECT g.generation, d.rotation_pending OR EXISTS(
                SELECT 1 FROM daemon_key_resets r WHERE r.daemon_id = d.id AND r.state = 'pending'
                  AND r.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             )
         FROM daemons d LEFT JOIN host_key_generations g ON g.daemon_id = d.id AND g.state = 'active'
         JOIN access_grants a ON a.daemon_id = d.id
         JOIN access_devices dev ON dev.bundle_id = a.bundle_id
         WHERE d.id = ? AND dev.id = ?",
    ).bind(daemon_id.to_string()).bind(access.device.id.to_string()).fetch_optional(&mut *tx).await?
        .ok_or(AppError::Forbidden)?;
    if rotating {
        return Err(AppError::KeyRotating);
    }
    if active != Some(generation) {
        return Err(AppError::KeyGenerationStale);
    }
    let delivery = HostDelivery {
        id,
        device_id: access.device.id,
        bundle_id: access.device.bundle_id,
        removal_revision: 0,
        sealed: request.sealed,
    };
    sqlx::query("INSERT INTO host_deliveries (id, daemon_id, device_id, bundle_id, sealed) VALUES (?, ?, ?, ?, ?)")
        .bind(id.to_string()).bind(daemon_id.to_string()).bind(delivery.device_id.to_string())
        .bind(delivery.bundle_id.to_string()).bind(delivery.sealed.as_str()).execute(&mut *tx).await?;
    intent.acknowledge(&mut tx, Some(id)).await?;
    tx.commit().await?;
    state
        .hub
        .send_daemon_control(daemon_id, DaemonServerMessage::HostDelivery(delivery))
        .await;
    Ok(StatusCode::ACCEPTED)
}

pub(crate) async fn acknowledge_delivery(
    state: &AppState,
    daemon_id: DaemonId,
    id: Uuid,
) -> AppResult<()> {
    sqlx::query("DELETE FROM host_deliveries WHERE daemon_id = ? AND id = ?")
        .bind(daemon_id.to_string())
        .bind(id.to_string())
        .execute(&state.pool)
        .await?;
    Ok(())
}

fn pairing_expiry(value: i64) -> AppResult<u64> {
    value
        .try_into()
        .map_err(|_| AppError::internal("invalid pairing expiry"))
}

pub(crate) async fn queued_deliveries(
    state: &AppState,
    daemon_id: DaemonId,
) -> AppResult<Vec<DaemonServerMessage>> {
    let deliveries: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT h.id, h.bundle_id, h.device_id, h.sealed FROM host_deliveries h
         JOIN access_devices d ON h.device_id = d.id AND h.bundle_id = d.bundle_id
         JOIN access_grants g ON d.bundle_id = g.bundle_id AND g.daemon_id = h.daemon_id
         WHERE h.daemon_id = ? ORDER BY h.created_at, h.id",
    )
    .bind(daemon_id.to_string())
    .fetch_all(&state.pool)
    .await?;
    let mut messages = Vec::with_capacity(deliveries.len());
    for (id, bundle_id, device_id, stored) in deliveries {
        let Ok(sealed) = Sealed::try_from(stored.clone()) else {
            sqlx::query(
                "DELETE FROM host_deliveries WHERE daemon_id = ? AND id = ? AND sealed = ?",
            )
            .bind(daemon_id.to_string())
            .bind(id)
            .bind(stored)
            .execute(&state.pool)
            .await?;
            tracing::warn!(
                code = "sealed_delivery_invalid",
                "Discarding malformed Host delivery"
            );
            continue;
        };
        messages.push(DaemonServerMessage::HostDelivery(HostDelivery {
            id: uuid(&id)?,
            bundle_id: uuid(&bundle_id)?,
            device_id: uuid(&device_id)?,
            removal_revision: 0,
            sealed,
        }));
    }
    let ended: Vec<String> = sqlx::query_scalar(
        "SELECT key_share_id FROM share_key_hosts WHERE daemon_id = ? AND ended",
    )
    .bind(daemon_id.to_string())
    .fetch_all(&state.pool)
    .await?;
    for id in ended {
        messages.push(DaemonServerMessage::ShareKeyEnded {
            key_share_id: uuid(&id)?,
        });
    }
    Ok(messages)
}

pub(crate) async fn queued(
    state: &AppState,
    daemon_id: DaemonId,
) -> AppResult<Vec<DaemonServerMessage>> {
    let mut messages = queued_deliveries(state, daemon_id).await?;
    let pairings: Vec<(String, i64)> = sqlx::query_as(
        "SELECT p.hello, unixepoch(p.expires_at) FROM pending_pairings p
         JOIN access_devices d ON p.device_id = d.id
         JOIN access_grants g ON d.bundle_id = g.bundle_id AND g.daemon_id = p.daemon_id
         WHERE p.daemon_id = ? AND p.hello IS NOT NULL AND p.accept IS NULL AND NOT p.rejected
           AND p.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ORDER BY p.invite_id",
    )
    .bind(daemon_id.to_string())
    .fetch_all(&state.pool)
    .await?;
    for (hello, expires_at) in pairings {
        let hello = serde_json::from_str(&hello)
            .map_err(|_| AppError::internal("invalid stored pairHello"))?;
        messages.push(DaemonServerMessage::PairHello(PendingPairHello {
            removal_revision: 0,
            hello,
            expires_at: pairing_expiry(expires_at)?,
        }));
    }
    Ok(messages)
}
