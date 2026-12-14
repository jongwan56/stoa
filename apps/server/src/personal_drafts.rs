//! Private Composer snapshots. Only the owner and immutable ciphertext references are visible here.
use crate::{
    AppState, access,
    auth::require_origin,
    error::{AppError, AppResult},
    panes::PaneLocation,
};
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection};
use stoa_domain::PaneId;
use stoa_protocol::PaneStructure;
use uuid::Uuid;

const QUOTA: i64 = 500 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum Action {
    Read {
        known: Option<i64>,
    },
    Reserve {
        revision: i64,
        operation: Uuid,
    },
    Release {
        revision: i64,
        claim: Uuid,
    },
    Put {
        id: Uuid,
        data: String,
    },
    Get {
        id: Uuid,
    },
    Save {
        revision: i64,
        operation: Uuid,
        sealed: Option<String>,
        parts: Vec<Uuid>,
        claim: Option<Uuid>,
        sending: bool,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    commitment: String,
    first: bool,
    #[serde(flatten)]
    action: Action,
}

fn conflict() -> AppError {
    AppError::Conflict("draft changed".into())
}

async fn capacity(db: &mut SqliteConnection, owner: &str, extra: i64) -> AppResult<()> {
    let used: i64 = sqlx::query_scalar(
        "SELECT (SELECT coalesce(sum(length(sealed)),0) FROM draft_parts WHERE bundle_id=?)
         + (SELECT coalesce(sum(length(sealed)),0) FROM personal_drafts WHERE bundle_id=?)",
    )
    .bind(owner)
    .bind(owner)
    .fetch_one(db)
    .await?;
    if used + extra > QUOTA {
        return Err(AppError::invalid("draft quota exceeded"));
    }
    Ok(())
}

pub(crate) async fn handle(
    State(state): State<AppState>,
    Path(pane): Path<PaneId>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> AppResult<Json<Value>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let user = access::require_device(&state, &headers).await?;
    let owner = user.device.bundle_id.to_string();
    let mut tx = if matches!(request.action, Action::Read { .. } | Action::Get { .. }) {
        state.pool.begin().await?
    } else {
        state.pool.begin_with("BEGIN IMMEDIATE").await?
    };
    let location = PaneLocation::load(&mut *tx, pane).await?;
    let daemon = location.daemon_id()?;
    user.require_daemon(daemon)?;
    let daemon = daemon.to_string();
    let allowed: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM access_devices d JOIN access_grants g ON g.bundle_id=d.bundle_id JOIN draft_members m ON m.device_id=d.id AND m.bundle_id=d.bundle_id WHERE d.id=? AND d.bundle_id=? AND g.daemon_id=? AND d.token_hash=?)")
        .bind(user.device.id.to_string()).bind(&owner).bind(&daemon).bind(user.session_hash).fetch_one(&mut *tx).await?;
    if !allowed {
        return Err(AppError::Forbidden);
    }
    let target = if request.first { "first" } else { "agent" };
    match (location.structure()?, request.first) {
        (PaneStructure::Work { .. }, true) | (PaneStructure::RootAgent { .. }, false) => (),
        (PaneStructure::RootAgent { .. }, true)
            if matches!(
                request.action,
                Action::Save {
                    claim: Some(_),
                    sealed: None,
                    ..
                }
            ) => {}
        _ => return Err(conflict()),
    }
    let pane = pane.to_string();
    crate::host_keys::decode_fixed::<32>(&request.commitment)?;
    let pinned: Option<(String, bool)> =
        sqlx::query_as("SELECT commitment, rotating FROM draft_owners WHERE bundle_id=?")
            .bind(&owner)
            .fetch_optional(&mut *tx)
            .await?;
    if !matches!(pinned,Some((ref key,false)) if key==&request.commitment) {
        return Ok(Json(json!({"refresh":true})));
    }
    let result = match request.action {
        Action::Read { known } => {
            let row = sqlx::query("SELECT revision, commitment, sealed, operation, claim FROM personal_drafts WHERE bundle_id=? AND pane_id=? AND target=?")
                .bind(&owner).bind(&pane).bind(target).fetch_optional(&mut *tx).await?;
            if let Some(row) = row {
                let revision = row.get::<i64, _>("revision");
                let claim = row.get::<Option<String>, _>("claim");
                if known == Some(revision) && claim.is_none() {
                    json!({"revision":revision})
                } else {
                    json!({
                        "commitment":row.get::<String,_>("commitment"),
                        "revision":revision,
                        "sealed":row.get::<Option<String>,_>("sealed"),
                        "operation":row.get::<String,_>("operation"),
                        "claim":claim
                    })
                }
            } else {
                json!({"revision":0})
            }
        }
        // The local sender already has the bytes. Keep the current encrypted
        // snapshot intact until the Host accepts, even at the storage limit.
        Action::Reserve {
            revision,
            operation,
        } => {
            if revision == 0 {
                sqlx::query(
                    "INSERT OR IGNORE INTO personal_drafts
                 (bundle_id,daemon_id,pane_id,target,revision,operation,parts,commitment)
                 VALUES (?,?,?,?,0,?,'[]',?)",
                )
                .bind(&owner)
                .bind(&daemon)
                .bind(&pane)
                .bind(target)
                .bind(Uuid::now_v7().to_string())
                .bind(&request.commitment)
                .execute(&mut *tx)
                .await?;
            }
            let rows=sqlx::query("UPDATE personal_drafts SET claim=? WHERE bundle_id=? AND pane_id=? AND target=? AND revision=? AND claim IS NULL")
            .bind(operation.to_string()).bind(&owner).bind(&pane).bind(target).bind(revision).execute(&mut *tx).await?.rows_affected();
            if rows != 1 {
                return Err(conflict());
            }
            json!({"revision":revision,"claim":operation})
        }
        Action::Release { revision, claim } => {
            let rows=sqlx::query("UPDATE personal_drafts SET claim=NULL WHERE bundle_id=? AND pane_id=? AND target=? AND revision=? AND claim=?")
            .bind(&owner).bind(&pane).bind(target).bind(revision).bind(claim.to_string()).execute(&mut *tx).await?.rows_affected();
            if rows != 1 {
                return Err(conflict());
            }
            json!({"revision":revision})
        }
        Action::Get { id } => {
            let data: Vec<u8> = sqlx::query_scalar("SELECT sealed FROM draft_parts WHERE bundle_id=? AND pane_id=? AND target=? AND id=?")
                .bind(&owner).bind(&pane).bind(target).bind(id.to_string()).fetch_optional(&mut *tx).await?.ok_or(AppError::NotFound)?;
            json!({"data":URL_SAFE_NO_PAD.encode(data)})
        }
        Action::Put { id, data } => {
            let data = URL_SAFE_NO_PAD
                .decode(data)
                .map_err(|_| AppError::invalid("invalid draft part"))?;
            if !(32..=524320).contains(&data.len()) {
                return Err(AppError::invalid("invalid draft part length"));
            }
            capacity(&mut tx, &owner, data.len() as i64).await?;
            sqlx::query("INSERT INTO draft_parts(bundle_id,daemon_id,pane_id,target,id,sealed) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING")
                .bind(&owner).bind(&daemon).bind(&pane).bind(target).bind(id.to_string()).bind(data).execute(&mut *tx).await?;
            json!({})
        }
        Action::Save {
            revision,
            operation,
            sealed,
            parts,
            claim,
            sending,
        } => {
            let old = sqlx::query(
                "SELECT revision, operation, claim, length(sealed) AS size FROM personal_drafts
                WHERE bundle_id=? AND pane_id=? AND target=?",
            )
            .bind(&owner)
            .bind(&pane)
            .bind(target)
            .fetch_optional(&mut *tx)
            .await?;
            let version = old.as_ref().map_or(0, |r| r.get::<i64, _>("revision"));
            if old
                .as_ref()
                .is_some_and(|r| r.get::<String, _>("operation") == operation.to_string())
            {
                return Ok(Json(json!({"revision":version})));
            }
            if revision != version
                || old
                    .as_ref()
                    .and_then(|r| r.get::<Option<String>, _>("claim"))
                    != claim.map(|v| v.to_string())
            {
                return Err(conflict());
            }
            if sealed.is_none() && (!parts.is_empty() || sending) {
                return Err(AppError::invalid("empty draft"));
            }
            if let Some(body) = &sealed {
                if body.len() < 43 || URL_SAFE_NO_PAD.decode(body).is_err() {
                    return Err(AppError::invalid("invalid sealed draft"));
                }
                capacity(
                    &mut tx,
                    &owner,
                    body.len() as i64
                        - old
                            .and_then(|r| r.get::<Option<i64>, _>("size"))
                            .unwrap_or_default(),
                )
                .await?;
            }
            let refs = json!(parts).to_string();
            sqlx::query(
                "UPDATE draft_parts SET expires=unixepoch()+86400
                WHERE bundle_id=? AND pane_id=? AND target=? AND expires IS NULL
                AND id NOT IN (SELECT value FROM json_each(?))",
            )
            .bind(&owner)
            .bind(&pane)
            .bind(target)
            .bind(&refs)
            .execute(&mut *tx)
            .await?;
            let count:i64=sqlx::query_scalar("SELECT count(*) FROM draft_parts
                WHERE bundle_id=? AND pane_id=? AND target=? AND id IN (SELECT value FROM json_each(?))")
                .bind(&owner).bind(&pane).bind(target).bind(&refs).fetch_one(&mut *tx).await?;
            if count != parts.len() as i64 {
                return Ok(Json(json!({"missingParts":true})));
            }
            sqlx::query(
                "UPDATE draft_parts SET expires=NULL
                WHERE bundle_id=? AND pane_id=? AND target=? AND expires IS NOT NULL
                AND id IN (SELECT value FROM json_each(?))",
            )
            .bind(&owner)
            .bind(&pane)
            .bind(target)
            .bind(&refs)
            .execute(&mut *tx)
            .await?;
            sqlx::query("INSERT INTO personal_drafts(bundle_id,daemon_id,pane_id,target,revision,operation,sealed,parts,claim,commitment) VALUES (?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(bundle_id,pane_id,target) DO UPDATE SET commitment=excluded.commitment,revision=excluded.revision,operation=excluded.operation,sealed=excluded.sealed,parts=excluded.parts,claim=excluded.claim,modified=unixepoch()")
                .bind(&owner).bind(&daemon).bind(&pane).bind(target).bind(version+1).bind(operation.to_string()).bind(sealed).bind(refs).bind(sending.then(||operation.to_string())).bind(&request.commitment).execute(&mut *tx).await?;
            json!({"revision":version+1})
        }
    };
    tx.commit().await?;
    Ok(Json(result))
}

pub(crate) async fn sweep(pool: &sqlx::SqlitePool) -> AppResult<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "DELETE FROM personal_drafts WHERE modified < unixepoch()-2592000
        AND NOT EXISTS (SELECT 1 FROM panes WHERE panes.id=personal_drafts.pane_id
        AND (target='agent' OR json_extract(structure_json,'$.type')='work'))",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM draft_parts WHERE expires<=unixepoch() OR (expires IS NULL AND NOT EXISTS (SELECT 1 FROM personal_drafts d WHERE d.bundle_id=draft_parts.bundle_id AND d.pane_id=draft_parts.pane_id AND d.target=draft_parts.target))").execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct Member {
    id: Uuid,
    proof: String,
    envelope: String,
}

#[derive(Deserialize)]
pub(crate) struct Enrollment {
    commitment: String,
    proof: String,
    rotation: Option<Rotation>,
    #[serde(default)]
    offers: Vec<Offer>,
    #[serde(default)]
    reset: bool,
}

#[derive(Deserialize)]
struct Offer {
    to: Uuid,
    sealed: String,
}

#[derive(Deserialize)]
struct Rotation {
    next: String,
    members: Vec<Member>,
    history: String,
}

/// A device invitation recipient proves its pinned public key to the other devices with a MAC.
/// The Server orders membership changes but cannot manufacture a valid MAC.
pub(crate) async fn keys(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<Enrollment>,
) -> AppResult<Json<Value>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let user = access::require_device(&state, &headers).await?;
    let owner = user.device.bundle_id.to_string();
    let device = user.device.id.to_string();
    crate::host_keys::decode_fixed::<32>(&request.commitment)?;
    crate::host_keys::decode_fixed::<32>(&request.proof)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let valid: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM access_devices WHERE id=? AND bundle_id=? AND token_hash=?)",
    )
    .bind(&device)
    .bind(&owner)
    .bind(user.session_hash)
    .fetch_one(&mut *tx)
    .await?;
    if !valid {
        return Err(AppError::Forbidden);
    }
    if request.reset {
        let deleted = sqlx::query(
            "DELETE FROM draft_owners WHERE bundle_id=? AND rotating=1
            AND NOT EXISTS(SELECT 1 FROM draft_members WHERE bundle_id=?)",
        )
        .bind(&owner)
        .bind(&owner)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if deleted != 1 {
            return Err(conflict());
        }
    }
    sqlx::query("INSERT OR IGNORE INTO draft_owners(bundle_id,commitment) VALUES (?,?)")
        .bind(&owner)
        .bind(&request.commitment)
        .execute(&mut *tx)
        .await?;
    let (commitment, rotating, history): (String, bool, Option<String>) =
        sqlx::query_as("SELECT commitment,rotating,history FROM draft_owners WHERE bundle_id=?")
            .bind(&owner)
            .fetch_one(&mut *tx)
            .await?;
    // The commitment is a high-entropy enrollment credential, never disclosed
    // to an unpaired device. Only an existing member can receive a replacement.
    if commitment != request.commitment {
        let envelope:Option<String>=sqlx::query_scalar("SELECT envelope FROM draft_members WHERE device_id=? AND bundle_id=? AND envelope IS NOT NULL")
            .bind(&device).bind(&owner).fetch_optional(&mut *tx).await?;
        if envelope.is_none() {
            let orphaned: bool = sqlx::query_scalar(
                "SELECT NOT EXISTS(SELECT 1 FROM draft_members WHERE bundle_id=?)",
            )
            .bind(&owner)
            .fetch_one(&mut *tx)
            .await?;
            let mut reply = json!({"pair":true,"orphaned":orphaned && rotating});
            if !rotating {
                let offers: Vec<(String, String)> = sqlx::query_as(
                    "SELECT o.sender,o.sealed FROM draft_key_offers o
                     JOIN draft_members m ON m.device_id=o.sender
                     WHERE o.recipient=? AND m.bundle_id=? ORDER BY o.sender",
                )
                .bind(&device)
                .bind(&owner)
                .fetch_all(&mut *tx)
                .await?;
                if !offers.is_empty() {
                    reply["offers"] = Value::Array(
                        offers
                            .into_iter()
                            .map(|(from, sealed)| json!({"from":from,"sealed":sealed}))
                            .collect(),
                    );
                }
            }
            return Ok(Json(reply));
        }
        return Ok(Json(
            json!({"commitment":commitment,"envelope":envelope,"history":history}),
        ));
    }
    sqlx::query("INSERT OR IGNORE INTO draft_members(device_id,bundle_id,proof) VALUES (?,?,?)")
        .bind(&device)
        .bind(&owner)
        .bind(request.proof)
        .execute(&mut *tx)
        .await?;
    if let Some(rotation) = request.rotation {
        if !rotating || rotation.next == commitment {
            return Err(conflict());
        }
        crate::host_keys::decode_fixed::<32>(&rotation.next)?;
        let mut remaining: std::collections::HashSet<String> =
            sqlx::query_scalar("SELECT device_id FROM draft_members WHERE bundle_id=?")
                .bind(&owner)
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .collect();
        for member in rotation.members {
            if !remaining.remove(&member.id.to_string()) {
                return Err(conflict());
            }
            crate::host_keys::decode_fixed::<32>(&member.proof)?;
            crate::host_keys::decode_fixed::<113>(&member.envelope)?;
            sqlx::query(
                "UPDATE draft_members SET proof=?,envelope=? WHERE device_id=? AND bundle_id=?",
            )
            .bind(member.proof)
            .bind(member.envelope)
            .bind(member.id.to_string())
            .bind(&owner)
            .execute(&mut *tx)
            .await?;
        }
        if !remaining.is_empty() {
            return Err(conflict());
        }
        sqlx::query("UPDATE draft_owners SET rotating=0,commitment=?,history=? WHERE bundle_id=?")
            .bind(&rotation.next)
            .bind(rotation.history)
            .bind(&owner)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(Json(json!({"commitment":rotation.next})));
    }
    // Never accept a candidate's outgoing offers before validating its commitment.
    if !rotating && user.device.kind == access::DeviceKind::Device {
        for offer in request.offers {
            if offer.sealed.is_empty()
                || offer.sealed.len() > 1024
                || URL_SAFE_NO_PAD.decode(&offer.sealed).is_err()
            {
                return Err(AppError::invalid("invalid draft key offer"));
            }
            sqlx::query(
                "INSERT OR IGNORE INTO draft_key_offers(sender,recipient,sealed)
                 SELECT ?, d.id, ? FROM access_devices d
                 WHERE d.id=? AND d.bundle_id=? AND d.kind='device'
                 AND NOT EXISTS (SELECT 1 FROM draft_members WHERE device_id=d.id)",
            )
            .bind(&device)
            .bind(offer.sealed)
            .bind(offer.to.to_string())
            .bind(&owner)
            .execute(&mut *tx)
            .await?;
        }
    }
    let mut members = Vec::new();
    if rotating {
        for (id,key,proof) in sqlx::query_as::<_,(String,String,String)>("SELECT d.id,d.encryption_key,m.proof FROM draft_members m JOIN access_devices d ON d.id=m.device_id WHERE m.bundle_id=?")
            .bind(&owner).fetch_all(&mut *tx).await? {
            members.push(json!({"id":id,"key":key,"proof":proof}));
        }
    }
    tx.commit().await?;
    Ok(Json(
        json!({"commitment":commitment,"members":members,"history":history}),
    ))
}
