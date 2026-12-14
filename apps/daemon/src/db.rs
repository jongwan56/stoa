use std::{
    path::{Path, PathBuf},
    str::FromStr,
    time::Duration,
};

use sqlx::{
    Row, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};
use stoa_domain::PaneId;
use stoa_protocol::{AgentAttachment, AgentCommandRefusal, AgentTurnState};
use uuid::Uuid;

use crate::error::{DaemonError, DaemonResult};

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AgentOperationClaim {
    Claimed,
    Completed {
        accepted: bool,
        code: String,
        refusal: Option<AgentCommandRefusal>,
    },
    OutcomeUnknown,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct AgentRuntimePreferences {
    pub last_outcome: Option<AgentTurnState>,
    pub last_outcome_turn_id: Option<String>,
    pub last_outcome_completed_at: Option<i64>,
    /// Lets a Pane that never wrote a transcript restart its session after a Host restart.
    pub cwd: Option<String>,
    /// Original Claude allocates its native ID only after the first prompt.
    pub native_session_id: Option<String>,
    /// the Host's finished or error attention that the user has not cleared yet.
    pub attention: Option<serde_json::Value>,
    /// The model, mode, thinking and feature settings the session last ran with; a restarted
    /// Agent Host resumes the session with them.
    pub settings: Option<serde_json::Value>,
    /// Monotonic count of turns that reached a terminal outcome on this Pane, preserved across
    /// Daemon restarts so `stoa pane wait --since` and Host jobs never lose or double-count turns.
    pub completed_turns: u64,
    pub recovery_block: Option<AgentRecoveryBlock>,
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum AgentRecoveryBlock {
    MissingDirectory(PathBuf),
    ClaudeTranscriptAbsent,
    CodexRolloutAbsent,
}

#[derive(Clone, Debug)]
pub struct TerminalCheckpoint {
    pub pane_id: PaneId,
    pub generation_id: Uuid,
    pub output_sequence: u64,
    pub snapshot: Vec<u8>,
}

pub async fn save_terminal_checkpoint(
    pool: &SqlitePool,
    checkpoint: &TerminalCheckpoint,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO terminal_runtime_checkpoints(
            pane_id, generation_id, output_sequence, snapshot
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(pane_id) DO UPDATE SET
            generation_id = excluded.generation_id,
            output_sequence = excluded.output_sequence,
            snapshot = excluded.snapshot,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(checkpoint.pane_id.to_string())
    .bind(checkpoint.generation_id.to_string())
    .bind(i64::try_from(checkpoint.output_sequence).unwrap_or(i64::MAX))
    .bind(&checkpoint.snapshot)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn load_terminal_checkpoint(
    pool: &SqlitePool,
    pane_id: PaneId,
) -> DaemonResult<Option<TerminalCheckpoint>> {
    let row = sqlx::query(
        "SELECT generation_id, output_sequence, snapshot
         FROM terminal_runtime_checkpoints WHERE pane_id = ?",
    )
    .bind(pane_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        Ok(TerminalCheckpoint {
            pane_id,
            generation_id: row
                .try_get::<String, _>("generation_id")?
                .parse()
                .map_err(|error| {
                    DaemonError::configuration(format!("terminal generation UUID: {error}"))
                })?,
            output_sequence: u64::try_from(row.try_get::<i64, _>("output_sequence")?)
                .map_err(|_| DaemonError::configuration("invalid terminal output sequence"))?,
            snapshot: row.try_get("snapshot")?,
        })
    })
    .transpose()
}

pub async fn delete_terminal_checkpoint(pool: &SqlitePool, pane_id: PaneId) -> DaemonResult<()> {
    sqlx::query("DELETE FROM terminal_runtime_checkpoints WHERE pane_id = ?")
        .bind(pane_id.to_string())
        .execute(pool)
        .await?;
    Ok(())
}

/// Panes whose Terminal this Daemon has checkpointed. Ended Terminals can keep theirs until a
/// reconcile drops it.
pub async fn terminal_checkpoint_panes(pool: &SqlitePool) -> DaemonResult<Vec<PaneId>> {
    pane_ids(pool, "SELECT pane_id FROM terminal_runtime_checkpoints").await
}

/// Drops the checkpoints of Terminals a reconcile closed.
pub async fn delete_terminal_checkpoints_except(
    pool: &SqlitePool,
    kept: &std::collections::HashSet<PaneId>,
) -> DaemonResult<()> {
    for pane_id in terminal_checkpoint_panes(pool).await? {
        if !kept.contains(&pane_id) {
            delete_terminal_checkpoint(pool, pane_id).await?;
        }
    }
    Ok(())
}

async fn pane_ids(pool: &SqlitePool, query: &'static str) -> DaemonResult<Vec<PaneId>> {
    sqlx::query_scalar::<_, String>(query)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|value| {
            value
                .parse()
                .map_err(|error| DaemonError::configuration(format!("stored Pane ID: {error}")))
        })
        .collect()
}

pub async fn connect(path: &Path) -> DaemonResult<SqlitePool> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Pair can open a new database while the Daemon is still starting. SQLite serializes one
    // migration transaction, while this lock also serializes reading the applied migration ledger.
    let lock_path = path.with_extension("db-migrate.lock");
    let _migration_lock = stoa_text::spawn_blocking(move || -> std::io::Result<_> {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)?;
        fs2::FileExt::lock_exclusive(&file)?;
        Ok(file)
    })
    .await
    .map_err(|error| DaemonError::configuration(format!("database migration lock: {error}")))??;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    let url = format!("sqlite://{}", path.to_string_lossy());
    let options = SqliteConnectOptions::from_str(&url)?
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await?;
    let prepared = async {
        migrate(&pool).await?;
        secure_database_files(path)?;
        prune(&pool).await
    }
    .await;
    if let Err(error) = prepared {
        // Its connection's thread still holds the files until the pool is closed.
        pool.close().await;
        return Err(error);
    }
    Ok(pool)
}

#[cfg(unix)]
fn secure_database_files(path: &Path) -> DaemonResult<()> {
    use std::os::unix::fs::PermissionsExt;
    for path in [
        path.to_path_buf(),
        path.with_extension("db-wal"),
        path.with_extension("db-shm"),
    ] {
        if path.exists() {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn secure_database_files(_path: &Path) -> DaemonResult<()> {
    Ok(())
}

pub async fn load_agent_operation(
    pool: &SqlitePool,
    pane_id: PaneId,
    operation_id: Uuid,
) -> DaemonResult<Option<AgentOperationClaim>> {
    let row = sqlx::query(
        "SELECT state, code, refusal FROM agent_operation_receipts
         WHERE pane_id = ? AND operation_id = ?",
    )
    .bind(pane_id.to_string())
    .bind(operation_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.as_ref().map(stored_claim).transpose()
}

/// A stored receipt's outcome. A refusal kind a newer Daemon stored and this one does not know
/// leaves the receipt's words alone.
fn stored_claim(row: &sqlx::sqlite::SqliteRow) -> DaemonResult<AgentOperationClaim> {
    let completed = |accepted| -> DaemonResult<_> {
        Ok(AgentOperationClaim::Completed {
            accepted,
            code: row.try_get("code")?,
            refusal: row
                .try_get::<Option<String>, _>("refusal")?
                .and_then(|refusal| {
                    serde_json::from_value(serde_json::Value::String(refusal)).ok()
                }),
        })
    };
    match row.try_get::<String, _>("state")?.as_str() {
        "accepted" => completed(true),
        "rejected" => completed(false),
        "pending" => Ok(AgentOperationClaim::OutcomeUnknown),
        _ => Err(DaemonError::configuration(
            "invalid Agent operation receipt state",
        )),
    }
}

pub async fn claim_agent_operation(
    pool: &SqlitePool,
    pane_id: PaneId,
    operation_id: Uuid,
) -> DaemonResult<AgentOperationClaim> {
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO agent_operation_receipts(
            pane_id, operation_id, state, code
         ) VALUES (?, ?, 'pending', 'operation_outcome_unknown')",
    )
    .bind(pane_id.to_string())
    .bind(operation_id.to_string())
    .execute(pool)
    .await?
    .rows_affected()
        == 1;
    if inserted {
        return Ok(AgentOperationClaim::Claimed);
    }
    let row = sqlx::query(
        "SELECT state, code, refusal FROM agent_operation_receipts
         WHERE pane_id = ? AND operation_id = ?",
    )
    .bind(pane_id.to_string())
    .bind(operation_id.to_string())
    .fetch_one(pool)
    .await?;
    stored_claim(&row)
}

pub async fn finish_agent_operation(
    pool: &SqlitePool,
    pane_id: PaneId,
    operation_id: Uuid,
    accepted: bool,
    code: &str,
    refusal: Option<AgentCommandRefusal>,
) -> DaemonResult<()> {
    let refusal = refusal
        .map(serde_json::to_value)
        .transpose()?
        .and_then(|refusal| refusal.as_str().map(str::to_owned));
    sqlx::query(
        "UPDATE agent_operation_receipts
         SET state = ?, code = ?, refusal = ?,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE pane_id = ? AND operation_id = ?",
    )
    .bind(if accepted { "accepted" } else { "rejected" })
    .bind(code)
    .bind(refusal)
    .bind(pane_id.to_string())
    .bind(operation_id.to_string())
    .execute(pool)
    .await?;
    sqlx::query(
        "DELETE FROM agent_operation_receipts
         WHERE rowid IN (
             SELECT rowid FROM agent_operation_receipts
             WHERE pane_id = ? ORDER BY updated_at DESC, operation_id DESC LIMIT -1 OFFSET 4096
         )",
    )
    .bind(pane_id.to_string())
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn load_agent_runtime_preferences(
    pool: &SqlitePool,
    pane_id: PaneId,
) -> DaemonResult<Option<AgentRuntimePreferences>> {
    let row = sqlx::query(
        "SELECT config_json, last_outcome, last_outcome_turn_id
         FROM agent_runtime_preferences WHERE pane_id = ?",
    )
    .bind(pane_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        let config: serde_json::Value =
            serde_json::from_str(&row.try_get::<String, _>("config_json")?)?;
        Ok(AgentRuntimePreferences {
            cwd: config
                .get("cwd")
                .and_then(|cwd| cwd.as_str())
                .map(str::to_owned),
            native_session_id: config
                .get("nativeSessionId")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned),
            attention: config
                .get("attention")
                .filter(|value| !value.is_null())
                .cloned(),
            settings: config
                .get("settings")
                .filter(|value| value.is_object())
                .cloned(),
            completed_turns: config
                .get("completedTurns")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
            last_outcome: row
                .try_get::<Option<String>, _>("last_outcome")?
                .map(|value| match value.as_str() {
                    "completed" => Ok(AgentTurnState::Completed),
                    "failed" => Ok(AgentTurnState::Failed),
                    "interrupted" => Ok(AgentTurnState::Interrupted),
                    _ => Err(DaemonError::configuration("invalid durable Agent outcome")),
                })
                .transpose()?,
            last_outcome_turn_id: row.try_get("last_outcome_turn_id")?,
            last_outcome_completed_at: config
                .get("lastOutcomeCompletedAt")
                .and_then(serde_json::Value::as_i64),
            recovery_block: config
                .get("recoveryBlock")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?
                .flatten(),
        })
    })
    .transpose()
}

pub async fn save_agent_runtime_preferences(
    pool: &SqlitePool,
    pane_id: PaneId,
    preferences: &AgentRuntimePreferences,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO agent_runtime_preferences(
            pane_id, config_json, last_outcome, last_outcome_turn_id
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(pane_id) DO UPDATE SET
            config_json = excluded.config_json,
            last_outcome = excluded.last_outcome,
            last_outcome_turn_id = excluded.last_outcome_turn_id,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .bind(pane_id.to_string())
    .bind(serde_json::to_string(&serde_json::json!({
        "cwd": preferences.cwd,
        "nativeSessionId": preferences.native_session_id,
        "attention": preferences.attention,
        "settings": preferences.settings,
        "completedTurns": preferences.completed_turns,
        "lastOutcomeCompletedAt": preferences.last_outcome_completed_at,
        "recoveryBlock": preferences.recovery_block,
    }))?)
    .bind(preferences.last_outcome.map(|state| match state {
        AgentTurnState::Completed => "completed",
        AgentTurnState::Failed => "failed",
        AgentTurnState::Interrupted => "interrupted",
        _ => unreachable!("only terminal Agent outcomes are durable"),
    }))
    .bind(&preferences.last_outcome_turn_id)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn delete_agent_runtime_state(pool: &SqlitePool, pane_id: PaneId) -> DaemonResult<()> {
    let mut transaction = pool.begin().await?;
    sqlx::query("DELETE FROM agent_operation_receipts WHERE pane_id = ?")
        .bind(pane_id.to_string())
        .execute(&mut *transaction)
        .await?;
    sqlx::query("DELETE FROM agent_runtime_preferences WHERE pane_id = ?")
        .bind(pane_id.to_string())
        .execute(&mut *transaction)
        .await?;
    sqlx::query("DELETE FROM cli_opened_panes WHERE pane_id = ?")
        .bind(pane_id.to_string())
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    Ok(())
}

/// Records which Stoa Pane (or `"external"`) opened `pane_id` through `stoa pane open`.
pub async fn save_cli_opened_pane(
    pool: &SqlitePool,
    pane_id: PaneId,
    opener: &str,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO cli_opened_panes(pane_id, opener)
         VALUES (?, ?)
         ON CONFLICT(pane_id) DO UPDATE SET opener = excluded.opener",
    )
    .bind(pane_id.to_string())
    .bind(opener)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn load_cli_pane_opener(
    pool: &SqlitePool,
    pane_id: PaneId,
) -> DaemonResult<Option<String>> {
    Ok(
        sqlx::query_scalar::<_, String>("SELECT opener FROM cli_opened_panes WHERE pane_id = ?")
            .bind(pane_id.to_string())
            .fetch_optional(pool)
            .await?,
    )
}

pub async fn load_cli_opened_panes(
    pool: &SqlitePool,
) -> DaemonResult<std::collections::HashMap<PaneId, String>> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT pane_id, opener FROM cli_opened_panes")
            .fetch_all(pool)
            .await?;
    let mut opened = std::collections::HashMap::with_capacity(rows.len());
    for (pane_id, opener) in rows {
        if let Ok(pane_id) = pane_id.parse() {
            opened.insert(pane_id, opener);
        }
    }
    Ok(opened)
}

pub async fn delete_cli_opened_pane(pool: &SqlitePool, pane_id: PaneId) -> DaemonResult<()> {
    sqlx::query("DELETE FROM cli_opened_panes WHERE pane_id = ?")
        .bind(pane_id.to_string())
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn save_agent_attachment(
    pool: &SqlitePool,
    pane_id: PaneId,
    attachment: &AgentAttachment,
    path: &Path,
) -> DaemonResult<()> {
    let mut transaction = pool.begin().await?;
    sqlx::query(
        "INSERT INTO agent_attachments(attachment_id, name, mime, size, sha256, path)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(attachment.id.to_string())
    .bind(&attachment.name)
    .bind(&attachment.mime)
    .bind(i64::try_from(attachment.size).unwrap_or(i64::MAX))
    .bind(&attachment.sha256)
    .bind(path.to_string_lossy().as_ref())
    .execute(&mut *transaction)
    .await?;
    sqlx::query("INSERT INTO agent_attachment_owners(attachment_id, pane_id) VALUES (?, ?)")
        .bind(attachment.id.to_string())
        .bind(pane_id.to_string())
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    Ok(())
}

pub async fn load_agent_attachment(
    pool: &SqlitePool,
    pane_id: PaneId,
    attachment_id: Uuid,
) -> DaemonResult<Option<(AgentAttachment, PathBuf)>> {
    let row = sqlx::query(
        "SELECT a.name, a.mime, a.size, a.sha256, a.path
         FROM agent_attachments a JOIN agent_attachment_owners o
           ON o.attachment_id = a.attachment_id
         WHERE a.attachment_id = ? AND o.pane_id = ?",
    )
    .bind(attachment_id.to_string())
    .bind(pane_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        Ok((
            AgentAttachment {
                id: attachment_id,
                name: row.try_get("name")?,
                mime: row.try_get("mime")?,
                size: u64::try_from(row.try_get::<i64, _>("size")?)
                    .map_err(|_| DaemonError::configuration("invalid attachment size"))?,
                sha256: row.try_get("sha256")?,
            },
            PathBuf::from(row.try_get::<String, _>("path")?),
        ))
    })
    .transpose()
}

/// Applies this binary's migrations. An updater that rolls back to this binary can leave the newer
/// release's migrations applied; they are ignored so the Daemon still starts on that database.
async fn migrate(pool: &SqlitePool) -> Result<(), sqlx::migrate::MigrateError> {
    let mut migrator = sqlx::migrate!("./migrations");
    migrator.set_ignore_missing(true);
    migrator.run(pool).await
}

async fn prune(pool: &SqlitePool) -> DaemonResult<()> {
    sqlx::query(
        "DELETE FROM agent_operation_receipts
         WHERE updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')",
    )
    .execute(pool)
    .await?;
    sqlx::query("DELETE FROM preview_addresses WHERE updated_at <= unixepoch() - 2592000")
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM preview_cookies WHERE expires_at <= unixepoch()")
        .execute(pool)
        .await?;
    prune_conversation_texts(pool, CONVERSATION_TEXT_BYTES).await
}

/// How much conversation text the search keeps across all sessions.
const CONVERSATION_TEXT_BYTES: i64 = 64 * 1024 * 1024;

/// A request or a final answer of an agent session, as the search keeps it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConversationText {
    pub item_id: String,
    pub answer: bool,
    pub text: String,
}

/// Keeps a session's texts for search. A text saved again replaces what was kept and keeps its
/// place in the session's order.
pub async fn save_conversation_texts(
    pool: &SqlitePool,
    provider: &str,
    session_id: &str,
    texts: &[ConversationText],
) -> DaemonResult<()> {
    let mut transaction = pool.begin().await?;
    for text in texts {
        sqlx::query(
            "INSERT INTO conversation_texts(provider, session_id, item_id, kind, text)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(provider, session_id, item_id)
             DO UPDATE SET kind = excluded.kind, text = excluded.text",
        )
        .bind(provider)
        .bind(session_id)
        .bind(&text.item_id)
        .bind(if text.answer { "answer" } else { "request" })
        .bind(&text.text)
        .execute(&mut *transaction)
        .await?;
    }
    transaction.commit().await?;
    Ok(())
}

/// Every kept session with its texts, both newest first.
pub async fn load_conversation_texts(
    pool: &SqlitePool,
) -> DaemonResult<Vec<(String, String, Vec<String>)>> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT provider, session_id, text FROM conversation_texts ORDER BY rowid DESC",
    )
    .fetch_all(pool)
    .await?;
    let mut sessions = Vec::<(String, String, Vec<String>)>::new();
    let mut places = std::collections::HashMap::<(String, String), usize>::new();
    for (provider, session_id, text) in rows {
        let place = *places
            .entry((provider.clone(), session_id.clone()))
            .or_insert_with(|| {
                sessions.push((provider, session_id, Vec::new()));
                sessions.len() - 1
            });
        sessions[place].2.push(text);
    }
    Ok(sessions)
}

/// Of `sessions`, those the Daemon has neither kept texts of nor read from their agent's record.
pub async fn sessions_without_conversation_texts(
    pool: &SqlitePool,
    sessions: &[(String, String)],
) -> DaemonResult<Vec<(String, String)>> {
    let known: std::collections::HashSet<(String, String)> = sqlx::query_as(
        "SELECT provider, session_id FROM conversation_backfills
         UNION SELECT DISTINCT provider, session_id FROM conversation_texts",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    Ok(sessions
        .iter()
        .filter(|session| !known.contains(*session))
        .cloned()
        .collect())
}

/// Keeps what a session's own record held and marks the session read, so it is not read again.
pub async fn save_conversation_backfill(
    pool: &SqlitePool,
    provider: &str,
    session_id: &str,
    texts: &[ConversationText],
) -> DaemonResult<()> {
    save_conversation_texts(pool, provider, session_id, texts).await?;
    sqlx::query("INSERT OR IGNORE INTO conversation_backfills(provider, session_id) VALUES (?, ?)")
        .bind(provider)
        .bind(session_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Forgets the sessions written to longest ago until the kept text fits `limit` bytes.
async fn prune_conversation_texts(pool: &SqlitePool, limit: i64) -> DaemonResult<()> {
    let sessions: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT provider, session_id, SUM(LENGTH(CAST(text AS BLOB))) FROM conversation_texts
         GROUP BY provider, session_id ORDER BY MAX(rowid) DESC",
    )
    .fetch_all(pool)
    .await?;
    let mut kept = 0;
    for (provider, session_id, bytes) in sessions {
        kept += bytes;
        if kept > limit {
            sqlx::query("DELETE FROM conversation_texts WHERE provider = ? AND session_id = ?")
                .bind(provider)
                .bind(session_id)
                .execute(pool)
                .await?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub async fn test_pool() -> SqlitePool {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    migrate(&pool).await.unwrap();
    pool
}

#[cfg(test)]
mod tests {
    use super::*;

    /// After an updater rolls back from a newer release, this binary still opens the database
    /// that release migrated.
    #[tokio::test]
    async fn a_database_a_newer_release_migrated_still_opens() {
        let pool = test_pool().await;
        sqlx::query(
            "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
             VALUES (99991231000000, 'a newer release', TRUE, X'00', 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        migrate(&pool).await.unwrap();
        prune(&pool).await.unwrap();
    }

    #[tokio::test]
    async fn terminal_runtime_checkpoint_round_trips_and_deletes() {
        let pool = test_pool().await;
        let checkpoint = TerminalCheckpoint {
            pane_id: PaneId::new(),
            generation_id: Uuid::now_v7(),
            output_sequence: 42,
            snapshot: vec![1, 2, 3, 4],
        };
        save_terminal_checkpoint(&pool, &checkpoint).await.unwrap();
        let loaded = load_terminal_checkpoint(&pool, checkpoint.pane_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.generation_id, checkpoint.generation_id);
        assert_eq!(loaded.output_sequence, checkpoint.output_sequence);
        assert_eq!(loaded.snapshot, checkpoint.snapshot);
        delete_terminal_checkpoint(&pool, checkpoint.pane_id)
            .await
            .unwrap();
        assert!(
            load_terminal_checkpoint(&pool, checkpoint.pane_id)
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn pruning_keeps_the_latest_4096_receipts_in_each_pane() {
        let pool = test_pool().await;
        let pane = PaneId::new();
        let other = PaneId::new();
        let first = Uuid::from_u128(1);
        claim_agent_operation(&pool, other, first).await.unwrap();
        // Equal timestamps exercise the operation ID tie breaker.
        sqlx::query(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 4097)
           INSERT INTO agent_operation_receipts(pane_id,operation_id,state,code,updated_at)
           SELECT ?, printf('00000000-0000-0000-0000-%012x',i),'accepted','accepted','2020' FROM n",
        )
        .bind(pane.to_string())
        .execute(&pool)
        .await
        .unwrap();
        finish_agent_operation(&pool, pane, Uuid::from_u128(4097), true, "accepted", None)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM agent_operation_receipts WHERE pane_id=?"
            )
            .bind(pane.to_string())
            .fetch_one(&pool)
            .await
            .unwrap(),
            4096
        );
        assert_eq!(
            claim_agent_operation(&pool, other, first).await.unwrap(),
            AgentOperationClaim::OutcomeUnknown
        );
        assert_eq!(
            claim_agent_operation(&pool, pane, first).await.unwrap(),
            AgentOperationClaim::Claimed
        );
    }

    #[tokio::test]
    async fn agent_operation_receipts_survive_runtime_reconstruction() {
        let pool = test_pool().await;
        let pane_id = PaneId::new();
        let operation_id = Uuid::now_v7();
        assert_eq!(
            claim_agent_operation(&pool, pane_id, operation_id)
                .await
                .unwrap(),
            AgentOperationClaim::Claimed
        );
        assert_eq!(
            claim_agent_operation(&pool, pane_id, operation_id)
                .await
                .unwrap(),
            AgentOperationClaim::OutcomeUnknown
        );
        finish_agent_operation(&pool, pane_id, operation_id, true, "accepted", None)
            .await
            .unwrap();
        assert_eq!(
            claim_agent_operation(&pool, pane_id, operation_id)
                .await
                .unwrap(),
            AgentOperationClaim::Completed {
                accepted: true,
                code: "accepted".into(),
                refusal: None,
            }
        );
        // A refusal's kind comes back with its words.
        let refused = Uuid::now_v7();
        claim_agent_operation(&pool, pane_id, refused)
            .await
            .unwrap();
        finish_agent_operation(
            &pool,
            pane_id,
            refused,
            false,
            "unsupported",
            Some(AgentCommandRefusal::UnsupportedRequest),
        )
        .await
        .unwrap();
        assert_eq!(
            load_agent_operation(&pool, pane_id, refused).await.unwrap(),
            Some(AgentOperationClaim::Completed {
                accepted: false,
                code: "unsupported".into(),
                refusal: Some(AgentCommandRefusal::UnsupportedRequest),
            })
        );
    }

    #[tokio::test]
    async fn agent_runtime_preferences_round_trip_and_delete_with_runtime_state() {
        let pool = test_pool().await;
        let pane_id = PaneId::new();
        let preferences = AgentRuntimePreferences {
            last_outcome: Some(AgentTurnState::Completed),
            last_outcome_turn_id: Some("turn-1".into()),
            last_outcome_completed_at: Some(1_796_119_217_123),
            cwd: Some("/work/repo".into()),
            native_session_id: Some("native-session".into()),
            attention: Some(
                serde_json::json!({"reason":"finished","turnId":"turn-1","timestamp":"t"}),
            ),
            settings: Some(serde_json::json!({"modeId":"bypassPermissions","model":"opus"})),
            completed_turns: 4,
            recovery_block: Some(AgentRecoveryBlock::MissingDirectory("/work/repo".into())),
        };
        save_agent_runtime_preferences(&pool, pane_id, &preferences)
            .await
            .unwrap();
        assert_eq!(
            load_agent_runtime_preferences(&pool, pane_id)
                .await
                .unwrap(),
            Some(preferences)
        );
        delete_agent_runtime_state(&pool, pane_id).await.unwrap();
        assert_eq!(
            load_agent_runtime_preferences(&pool, pane_id)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn two_daemon_process_entry_points_can_migrate_the_same_database() {
        let root = std::env::temp_dir().join(format!("stoa-db-test-{}", Uuid::now_v7()));
        let path = root.join("stoa.db");
        let (daemon, pairing) = tokio::join!(connect(&path), connect(&path));
        daemon.unwrap().close().await;
        pairing.unwrap().close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn database_and_journal_files_are_user_only() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("stoa-db-test-{}", Uuid::now_v7()));
        let path = root.join("stoa.db");
        let pool = connect(&path).await.unwrap();
        for path in [
            path.clone(),
            path.with_extension("db-wal"),
            path.with_extension("db-shm"),
        ] {
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn conversation_texts_keep_their_order_and_the_oldest_sessions_go_first() {
        let pool = test_pool().await;
        let text = |item_id: &str, answer: bool, text: &str| ConversationText {
            item_id: item_id.into(),
            answer,
            text: text.into(),
        };
        save_conversation_texts(&pool, "codex", "old", &[text("u1", false, "오래된 요청")])
            .await
            .unwrap();
        save_conversation_texts(
            &pool,
            "claude",
            "new",
            &[text("u1", false, "첫 요청"), text("a1", true, "답변 초안")],
        )
        .await
        .unwrap();
        // A text saved again is replaced where it stands.
        save_conversation_texts(
            &pool,
            "claude",
            "new",
            &[
                text("a1", true, "최종 답변"),
                text("u2", false, "둘째 요청"),
            ],
        )
        .await
        .unwrap();
        let sessions = |kept: Vec<(String, String, Vec<String>)>| {
            kept.into_iter()
                .map(|(provider, session, texts)| {
                    format!("{provider}/{session}: {}", texts.join(" | "))
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            sessions(load_conversation_texts(&pool).await.unwrap()),
            [
                "claude/new: 둘째 요청 | 최종 답변 | 첫 요청",
                "codex/old: 오래된 요청"
            ]
        );
        // The newer session fits the limit alone; the older one goes.
        prune_conversation_texts(&pool, 40).await.unwrap();
        assert_eq!(
            sessions(load_conversation_texts(&pool).await.unwrap()),
            ["claude/new: 둘째 요청 | 최종 답변 | 첫 요청"]
        );
    }
}
