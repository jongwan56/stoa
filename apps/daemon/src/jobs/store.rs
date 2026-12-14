//! SQLite persistence for Host jobs.
use sqlx::{Row, SqlitePool};
use stoa_domain::{PaneId, TabId, WorkspaceId};
use stoa_protocol::LocalizedText;
use uuid::Uuid;

use crate::{
    error::{DaemonError, DaemonResult, Message},
    jobs::{
        rpc::{LocalJobGateState, LocalJobPaneAnchor, LocalJobRunRecord},
        schedule::format_local_rfc3339,
    },
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TriggerStateRow {
    pub job_id: Uuid,
    pub signature: String,
    pub last_fired_at: Option<i64>,
    pub next_fire_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GateStateRow {
    pub job_id: Uuid,
    pub last_hash: Option<String>,
    pub last_checked_at: Option<i64>,
    pub last_outcome: Option<String>,
    pub seen_lines: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HookRow {
    pub hook_id: String,
    pub job_id: Uuid,
    pub secret: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResumablePaneRun {
    pub run_id: Uuid,
    pub job_id: Uuid,
    pub job_name: String,
    pub pane_id: PaneId,
    pub workspace_id: Option<WorkspaceId>,
    pub tab_id: Option<TabId>,
    pub worktree_path: Option<String>,
    pub depth: u32,
    pub before_completed_turns: u64,
}

pub async fn load_trigger_state<'a>(
    pool: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    job_id: Uuid,
) -> DaemonResult<Option<TriggerStateRow>> {
    let row = sqlx::query(
        "SELECT signature, last_fired_at, next_fire_at, updated_at
         FROM job_trigger_state WHERE job_id = ?",
    )
    .bind(job_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        Ok(TriggerStateRow {
            job_id,
            signature: row.try_get("signature")?,
            last_fired_at: row.try_get("last_fired_at")?,
            next_fire_at: row.try_get("next_fire_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    })
    .transpose()
}

pub async fn save_trigger_state<'a>(
    pool: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    state: &TriggerStateRow,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO job_trigger_state(job_id, signature, last_fired_at, next_fire_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
            signature = excluded.signature,
            last_fired_at = excluded.last_fired_at,
            next_fire_at = excluded.next_fire_at,
            updated_at = excluded.updated_at",
    )
    .bind(state.job_id.to_string())
    .bind(&state.signature)
    .bind(state.last_fired_at)
    .bind(state.next_fire_at)
    .bind(state.updated_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn load_gate_state<'a>(
    pool: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    job_id: Uuid,
) -> DaemonResult<Option<GateStateRow>> {
    let row = sqlx::query(
        "SELECT last_hash, last_checked_at, last_outcome, seen_lines_json
         FROM job_gate_state WHERE job_id = ?",
    )
    .bind(job_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        let seen_raw: String = row.try_get("seen_lines_json")?;
        let seen_lines: Vec<String> = serde_json::from_str(&seen_raw).unwrap_or_default();
        Ok(GateStateRow {
            job_id,
            last_hash: row.try_get("last_hash")?,
            last_checked_at: row.try_get("last_checked_at")?,
            last_outcome: row.try_get("last_outcome")?,
            seen_lines,
        })
    })
    .transpose()
}

pub async fn save_gate_state<'a>(
    pool: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    state: &GateStateRow,
) -> DaemonResult<()> {
    let seen_json = serde_json::to_string(&state.seen_lines)?;
    sqlx::query(
        "INSERT INTO job_gate_state(job_id, last_hash, last_checked_at, last_outcome, seen_lines_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
            last_hash = excluded.last_hash,
            last_checked_at = excluded.last_checked_at,
            last_outcome = excluded.last_outcome,
            seen_lines_json = excluded.seen_lines_json",
    )
    .bind(state.job_id.to_string())
    .bind(&state.last_hash)
    .bind(state.last_checked_at)
    .bind(&state.last_outcome)
    .bind(seen_json)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn load_gate_summary(
    pool: &SqlitePool,
    job_id: Uuid,
) -> DaemonResult<Option<LocalJobGateState>> {
    Ok(load_gate_state(pool, job_id)
        .await?
        .map(|row| LocalJobGateState {
            last_checked_at: row.last_checked_at.map(format_local_rfc3339),
            last_outcome: row.last_outcome,
        }))
}

pub async fn load_hook_by_job(pool: &SqlitePool, job_id: Uuid) -> DaemonResult<Option<HookRow>> {
    let row = sqlx::query("SELECT hook_id, secret, created_at FROM job_hooks WHERE job_id = ?")
        .bind(job_id.to_string())
        .fetch_optional(pool)
        .await?;
    row.map(|row| {
        Ok(HookRow {
            hook_id: row.try_get("hook_id")?,
            job_id,
            secret: row.try_get("secret")?,
            created_at: row.try_get("created_at")?,
        })
    })
    .transpose()
}

pub async fn load_hook_by_id(pool: &SqlitePool, hook_id: &str) -> DaemonResult<Option<HookRow>> {
    let row = sqlx::query("SELECT job_id, secret, created_at FROM job_hooks WHERE hook_id = ?")
        .bind(hook_id)
        .fetch_optional(pool)
        .await?;
    row.map(|row| {
        let job_id: String = row.try_get("job_id")?;
        Ok(HookRow {
            hook_id: hook_id.to_owned(),
            job_id: job_id.parse().map_err(|error| {
                DaemonError::configuration(format!("invalid stored job_id: {error}"))
            })?,
            secret: row.try_get("secret")?,
            created_at: row.try_get("created_at")?,
        })
    })
    .transpose()
}

pub async fn upsert_hook(pool: &SqlitePool, hook: &HookRow) -> DaemonResult<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM job_hooks WHERE job_id = ?")
        .bind(hook.job_id.to_string())
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO job_hooks(hook_id, job_id, secret, created_at) VALUES (?, ?, ?, ?)")
        .bind(&hook.hook_id)
        .bind(hook.job_id.to_string())
        .bind(&hook.secret)
        .bind(hook.created_at)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub(super) struct RunUsage {
    pub next_number: i64,
    pub total: i64,
    pub today: i64,
    pub occupied: bool,
}

pub(super) async fn run_usage<'a>(
    db: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    job_id: Uuid,
    midnight: i64,
) -> DaemonResult<RunUsage> {
    let (next_number, total, today, occupied) = sqlx::query_as(
        "SELECT COALESCE(MAX(last_number), 0) + 1, COALESCE(MAX(admitted), 0),
                (SELECT COALESCE(SUM(admitted), 0) FROM job_run_starts
                 WHERE job_id = ?1 AND started_at >= ?2),
                EXISTS(SELECT 1 FROM job_runs WHERE job_id = ?1 AND finished_at IS NULL)
         FROM job_run_totals WHERE job_id = ?1",
    )
    .bind(job_id.to_string())
    .bind(midnight)
    .fetch_one(db)
    .await?;
    Ok(RunUsage {
        next_number,
        total,
        today,
        occupied,
    })
}

pub async fn insert_run<'a>(
    pool: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    run: &LocalJobRunRecord,
    started_at_unix: i64,
    finished_at_unix: Option<i64>,
    depth: u32,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO job_runs(
            id, job_id, job_name, run_number, trigger_kind, trigger_detail, target_kind,
            state, pane_id, workspace_id, tab_id, cwd, worktree_path, exit_code,
            summary, summary_localized, error, error_localized, started_at, finished_at, depth
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(run.id.to_string())
    .bind(run.job_id.to_string())
    .bind(&run.job_name)
    .bind(run.run_number)
    .bind(&run.trigger_kind)
    .bind(&run.trigger_detail)
    .bind(&run.target_kind)
    .bind(&run.state)
    .bind(run.pane_id.map(|id| id.to_string()))
    .bind(run.workspace_id.map(|id| id.to_string()))
    .bind(run.tab_id.map(|id| id.to_string()))
    .bind(run.cwd.as_deref().unwrap_or(""))
    .bind(&run.worktree_path)
    .bind(run.exit_code)
    .bind(&run.summary)
    .bind(sentence_column(run.summary_localized.as_ref())?)
    .bind(&run.error)
    .bind(sentence_column(run.error_localized.as_ref())?)
    .bind(started_at_unix)
    .bind(finished_at_unix)
    .bind(i64::from(depth))
    .execute(pool)
    .await?;
    Ok(())
}

#[expect(clippy::too_many_arguments)]
pub async fn update_run(
    pool: &SqlitePool,
    run_id: Uuid,
    state: &str,
    pane_id: Option<PaneId>,
    workspace_id: Option<WorkspaceId>,
    tab_id: Option<TabId>,
    worktree_path: Option<&str>,
    exit_code: Option<i32>,
    summary: Option<&str>,
    error: Option<&Message>,
    finished_at: Option<i64>,
) -> DaemonResult<()> {
    let error = error.map(run_text);
    let replaces_error = error.is_some();
    let (error, error_localized) = error.unzip();
    let error_localized = sentence_column(error_localized.flatten().as_ref())?;
    // A summary given here is the command's own output, which replaces any sentence.
    sqlx::query(
        "UPDATE job_runs SET
            state = ?,
            pane_id = COALESCE(?, pane_id),
            workspace_id = COALESCE(?, workspace_id),
            tab_id = COALESCE(?, tab_id),
            worktree_path = COALESCE(?, worktree_path),
            exit_code = COALESCE(?, exit_code),
            summary_localized = CASE WHEN ? IS NULL THEN summary_localized END,
            summary = COALESCE(?, summary),
            error = COALESCE(?, error),
            error_localized = CASE WHEN ? THEN ? ELSE error_localized END,
            finished_at = COALESCE(?, finished_at)
         WHERE id = ?",
    )
    .bind(state)
    .bind(pane_id.map(|id| id.to_string()))
    .bind(workspace_id.map(|id| id.to_string()))
    .bind(tab_id.map(|id| id.to_string()))
    .bind(worktree_path)
    .bind(exit_code)
    .bind(summary)
    .bind(summary)
    .bind(error)
    .bind(replaces_error)
    .bind(error_localized)
    .bind(finished_at)
    .bind(run_id.to_string())
    .execute(pool)
    .await?;
    Ok(())
}

/// Records that a Pane-targeted run has already dispatched its prompt to `pane_id`, together with
/// the Pane's durable completed turn count before dispatch so a restarted Daemon can reattach.
pub async fn mark_run_dispatched(
    pool: &SqlitePool,
    run_id: Uuid,
    pane_id: PaneId,
    workspace_id: Option<WorkspaceId>,
    tab_id: Option<TabId>,
    worktree_path: Option<&str>,
    before_completed_turns: u64,
) -> DaemonResult<()> {
    sqlx::query(
        "UPDATE job_runs SET
            state = 'running',
            pane_id = COALESCE(?, pane_id),
            workspace_id = COALESCE(?, workspace_id),
            tab_id = COALESCE(?, tab_id),
            worktree_path = COALESCE(?, worktree_path),
            dispatched = 1,
            before_completed_turns = ?
         WHERE id = ?",
    )
    .bind(pane_id.to_string())
    .bind(workspace_id.map(|id| id.to_string()))
    .bind(tab_id.map(|id| id.to_string()))
    .bind(worktree_path)
    .bind(i64::try_from(before_completed_turns).unwrap_or(i64::MAX))
    .bind(run_id.to_string())
    .execute(pool)
    .await?;
    Ok(())
}

/// Loads Pane-targeted runs from a previous Daemon process whose prompt was already dispatched to
/// a surviving Agent Pane and can be reattached after startup reconciliation.
pub async fn load_resumable_pane_runs_on_startup(
    pool: &SqlitePool,
) -> DaemonResult<Vec<ResumablePaneRun>> {
    let rows = sqlx::query(
        "SELECT id, job_id, job_name, pane_id, workspace_id, tab_id, worktree_path, depth,
                before_completed_turns
         FROM job_runs
         WHERE state = 'running'
           AND target_kind IN ('open', 'pane')
           AND pane_id IS NOT NULL
           AND dispatched = 1
         ORDER BY started_at ASC",
    )
    .fetch_all(pool)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let run_id_raw: String = row.try_get("id")?;
        let job_id_raw: String = row.try_get("job_id")?;
        let pane_id_raw: String = row.try_get("pane_id")?;
        let workspace_id: Option<String> = row.try_get("workspace_id")?;
        let tab_id: Option<String> = row.try_get("tab_id")?;
        let depth: i64 = row.try_get("depth")?;
        let before_turns: Option<i64> = row.try_get("before_completed_turns")?;
        let (Ok(run_id), Ok(job_id), Ok(pane_id)) =
            (run_id_raw.parse(), job_id_raw.parse(), pane_id_raw.parse())
        else {
            continue;
        };
        out.push(ResumablePaneRun {
            run_id,
            job_id,
            job_name: row.try_get("job_name")?,
            pane_id,
            workspace_id: workspace_id.and_then(|s| s.parse().ok()),
            tab_id: tab_id.and_then(|s| s.parse().ok()),
            worktree_path: row.try_get("worktree_path")?,
            depth: u32::try_from(depth).unwrap_or(0),
            before_completed_turns: before_turns
                .and_then(|value| u64::try_from(value).ok())
                .unwrap_or(0),
        });
    }
    Ok(out)
}

/// Marks runs left in non-terminal states from a previous Daemon process as failed on startup,
/// excluding already-dispatched Pane-targeted runs that can reattach to surviving Agent Panes.
pub async fn fail_interrupted_runs_on_startup(pool: &SqlitePool, now: i64) -> DaemonResult<u64> {
    let (error, error_localized) = run_text(&Message::from(stoa_protocol::agent_text!(
        "daemon.jobs.run.hostRestarted"
    )));
    let error_localized = sentence_column(error_localized.as_ref())?;
    let result = sqlx::query(
        "UPDATE job_runs
         SET state = 'failed',
             error_localized = CASE WHEN error IS NULL THEN ? ELSE error_localized END,
             error = COALESCE(error, ?),
             finished_at = ?
         WHERE state IN ('queued', 'waiting_pane', 'running')
           AND NOT (
               state = 'running'
               AND target_kind IN ('open', 'pane')
               AND pane_id IS NOT NULL
               AND dispatched = 1
           )",
    )
    .bind(error_localized)
    .bind(error)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

/// The words a run's `error` or `summary` keeps for `message`, and the Host's sentence they are,
/// which each device shows in its own language; anyone else's words have none.
pub fn run_text(message: &Message) -> (String, Option<LocalizedText>) {
    match message {
        Message::Said(said) => {
            let localized = LocalizedText::from(said.clone());
            (localized.text.clone(), Some(localized))
        }
        Message::Words(words) => (words.clone(), None),
    }
}

/// A `…_localized` column: the sentence as JSON.
fn sentence_column(sentence: Option<&LocalizedText>) -> DaemonResult<Option<String>> {
    Ok(sentence.map(serde_json::to_string).transpose()?)
}

fn sentence_from_column(column: Option<String>) -> DaemonResult<Option<LocalizedText>> {
    Ok(column.as_deref().map(serde_json::from_str).transpose()?)
}

pub async fn count_non_skipped_runs(pool: &SqlitePool, job_id: Uuid) -> DaemonResult<i64> {
    Ok(
        sqlx::query_scalar(
            "SELECT COALESCE(MAX(admitted), 0) FROM job_run_totals WHERE job_id = ?",
        )
        .bind(job_id.to_string())
        .fetch_one(pool)
        .await?,
    )
}

pub async fn list_runs(
    pool: &SqlitePool,
    job_id: Option<Uuid>,
    limit: usize,
) -> DaemonResult<Vec<LocalJobRunRecord>> {
    let limit = i64::try_from(limit.clamp(1, 200)).unwrap_or(20);
    let rows = match job_id {
        Some(job_id) => {
            sqlx::query(
                "SELECT id, job_id, job_name, run_number, trigger_kind, trigger_detail,
                        target_kind, state, pane_id, workspace_id, tab_id, cwd, worktree_path,
                        exit_code, summary, summary_localized, error, error_localized,
                        started_at, finished_at
                 FROM job_runs
                 WHERE job_id = ?
                 ORDER BY started_at DESC, run_number DESC
                 LIMIT ?",
            )
            .bind(job_id.to_string())
            .bind(limit)
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query(
                "SELECT id, job_id, job_name, run_number, trigger_kind, trigger_detail,
                        target_kind, state, pane_id, workspace_id, tab_id, cwd, worktree_path,
                        exit_code, summary, summary_localized, error, error_localized,
                        started_at, finished_at
                 FROM job_runs
                 ORDER BY started_at DESC, run_number DESC
                 LIMIT ?",
            )
            .bind(limit)
            .fetch_all(pool)
            .await?
        }
    };
    rows.into_iter().map(row_to_run).collect()
}

pub async fn prune_old_runs<'a>(
    pool: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    job_id: Uuid,
) -> DaemonResult<()> {
    sqlx::query(
        "DELETE FROM job_runs
         WHERE id IN (
             SELECT id FROM job_runs
             WHERE job_id = ? AND finished_at IS NOT NULL
             ORDER BY started_at DESC, run_number DESC
             LIMIT -1 OFFSET 500
         )",
    )
    .bind(job_id.to_string())
    .execute(pool)
    .await?;
    Ok(())
}

/// Records the Workspace that holds `pane_id` now, if the job's anchor still names that Pane.
pub async fn update_anchor_workspace(
    pool: &SqlitePool,
    job_id: Uuid,
    pane_id: PaneId,
    workspace_id: WorkspaceId,
    now: i64,
) -> DaemonResult<()> {
    sqlx::query(
        "UPDATE job_pane_anchors SET workspace_id = ?, updated_at = ?
         WHERE job_id = ? AND pane_id = ?",
    )
    .bind(workspace_id.to_string())
    .bind(now)
    .bind(job_id.to_string())
    .bind(pane_id.to_string())
    .execute(pool)
    .await?;
    Ok(())
}

/// Only a direct observation of the configured Pane can change the target.
/// A run resuming a closed Pane may finish after the job was pointed elsewhere.
pub async fn save_pane_anchor(
    pool: &SqlitePool,
    job_id: Uuid,
    target: PaneId,
    anchor: &LocalJobPaneAnchor,
    now: i64,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO job_pane_anchors(
            job_id, target_pane_id, pane_id, workspace_id, provider, provider_session_id, cwd, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
            target_pane_id = excluded.target_pane_id,
            pane_id = excluded.pane_id,
            workspace_id = COALESCE(excluded.workspace_id, CASE WHEN job_pane_anchors.pane_id = excluded.pane_id THEN job_pane_anchors.workspace_id END),
            provider = COALESCE(excluded.provider, CASE WHEN job_pane_anchors.pane_id = excluded.pane_id THEN job_pane_anchors.provider END),
            provider_session_id = COALESCE(excluded.provider_session_id, CASE WHEN job_pane_anchors.pane_id = excluded.pane_id THEN job_pane_anchors.provider_session_id END),
            cwd = COALESCE(excluded.cwd, CASE WHEN job_pane_anchors.pane_id = excluded.pane_id THEN job_pane_anchors.cwd END),
            updated_at = excluded.updated_at
         WHERE excluded.target_pane_id = excluded.pane_id
            OR job_pane_anchors.target_pane_id = excluded.target_pane_id",
    )
    .bind(job_id.to_string())
    .bind(target.to_string())
    .bind(anchor.pane_id.to_string())
    .bind(anchor.workspace_id.map(|id| id.to_string()))
    .bind(&anchor.provider)
    .bind(&anchor.provider_session_id)
    .bind(&anchor.cwd)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Resolve configured targets in one read per event batch. Most jobs still
/// use the configured Pane and need no entry.
pub(super) async fn resumed_panes(
    pool: &SqlitePool,
) -> DaemonResult<std::collections::HashMap<(Uuid, PaneId), PaneId>> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT job_id, target_pane_id, pane_id FROM job_pane_anchors WHERE pane_id <> target_pane_id"
    ).fetch_all(pool).await?;
    rows.into_iter()
        .map(|(job, target, live)| {
            let job = Uuid::parse_str(&job).map_err(|error| {
                DaemonError::configuration(format!("invalid anchor job_id: {error}"))
            })?;
            let pane = |value: String| {
                value.parse::<PaneId>().map_err(|error| {
                    DaemonError::configuration(format!("invalid anchor pane_id: {error}"))
                })
            };
            Ok(((job, pane(target)?), pane(live)?))
        })
        .collect()
}

pub async fn load_pane_anchor(
    pool: &SqlitePool,
    job_id: Uuid,
    target: Option<PaneId>,
) -> DaemonResult<Option<LocalJobPaneAnchor>> {
    let row = sqlx::query(
        "SELECT pane_id, workspace_id, provider, provider_session_id, cwd
         FROM job_pane_anchors WHERE job_id = ? AND target_pane_id = ?",
    )
    .bind(job_id.to_string())
    .bind(target.map(|id| id.to_string()))
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        let pane_id: String = row.try_get("pane_id")?;
        let workspace_id: Option<String> = row.try_get("workspace_id")?;
        Ok(LocalJobPaneAnchor {
            pane_id: pane_id.parse().map_err(|error| {
                DaemonError::configuration(format!("invalid anchor pane_id: {error}"))
            })?,
            workspace_id: workspace_id.and_then(|s| s.parse().ok()),
            provider: row.try_get("provider")?,
            provider_session_id: row.try_get("provider_session_id")?,
            cwd: row.try_get("cwd")?,
        })
    })
    .transpose()
}

pub async fn delete_job_records(pool: &SqlitePool, job_id: Uuid) -> DaemonResult<()> {
    let key = job_id.to_string();
    let mut tx = pool.begin().await?;
    for query in [
        "DELETE FROM job_trigger_state WHERE job_id = ?",
        "DELETE FROM job_gate_state WHERE job_id = ?",
        "DELETE FROM job_hooks WHERE job_id = ?",
        "DELETE FROM job_runs WHERE job_id = ?",
        "DELETE FROM job_run_totals WHERE job_id = ?",
        "DELETE FROM job_run_starts WHERE job_id = ?",
        "DELETE FROM job_pane_anchors WHERE job_id = ?",
    ] {
        sqlx::query(query).bind(&key).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

fn row_to_run(row: sqlx::sqlite::SqliteRow) -> DaemonResult<LocalJobRunRecord> {
    let id: String = row.try_get("id")?;
    let job_id: String = row.try_get("job_id")?;
    let pane_id: Option<String> = row.try_get("pane_id")?;
    let workspace_id: Option<String> = row.try_get("workspace_id")?;
    let tab_id: Option<String> = row.try_get("tab_id")?;
    let raw_cwd: String = row.try_get("cwd")?;
    let started_at_unix: i64 = row.try_get("started_at")?;
    let finished_at_unix: Option<i64> = row.try_get("finished_at")?;
    Ok(LocalJobRunRecord {
        id: id
            .parse()
            .map_err(|error| DaemonError::configuration(format!("invalid run id: {error}")))?,
        job_id: job_id
            .parse()
            .map_err(|error| DaemonError::configuration(format!("invalid run job_id: {error}")))?,
        job_name: row.try_get("job_name")?,
        run_number: row.try_get("run_number")?,
        trigger_kind: row.try_get("trigger_kind")?,
        trigger_detail: row.try_get("trigger_detail")?,
        target_kind: row.try_get("target_kind")?,
        state: row.try_get("state")?,
        pane_id: pane_id.and_then(|s| s.parse().ok()),
        workspace_id: workspace_id.and_then(|s| s.parse().ok()),
        tab_id: tab_id.and_then(|s| s.parse().ok()),
        cwd: (!raw_cwd.trim().is_empty()).then_some(raw_cwd),
        worktree_path: row.try_get("worktree_path")?,
        exit_code: row.try_get("exit_code")?,
        summary: row.try_get("summary")?,
        summary_localized: sentence_from_column(row.try_get("summary_localized")?)?,
        error: row.try_get("error")?,
        error_localized: sentence_from_column(row.try_get("error_localized")?)?,
        started_at: format_local_rfc3339(started_at_unix),
        finished_at: finished_at_unix.map(format_local_rfc3339),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn persists_triggers_gates_hooks_anchors_and_runs() {
        let pool = crate::db::test_pool().await;
        let job_id = Uuid::now_v7();
        let state = TriggerStateRow {
            job_id,
            signature: "cron:0 9 * * *|local|auto".into(),
            last_fired_at: Some(1_700_000_000),
            next_fire_at: Some(1_700_086_400),
            updated_at: 1_700_000_000,
        };
        save_trigger_state(&pool, &state).await.unwrap();
        assert_eq!(
            load_trigger_state(&pool, job_id).await.unwrap(),
            Some(state)
        );

        let hook = HookRow {
            hook_id: "0123456789abcdef0123456789abcdef".into(),
            job_id,
            secret: "secret-hex".into(),
            created_at: 1_700_000_000,
        };
        upsert_hook(&pool, &hook).await.unwrap();
        assert_eq!(
            load_hook_by_id(&pool, &hook.hook_id).await.unwrap(),
            Some(hook.clone())
        );
        assert_eq!(load_hook_by_job(&pool, job_id).await.unwrap(), Some(hook));

        let anchor = LocalJobPaneAnchor {
            pane_id: PaneId::new(),
            workspace_id: Some(WorkspaceId::new()),
            provider: Some("claude".into()),
            provider_session_id: Some("sess-1".into()),
            cwd: Some("/repo".into()),
        };
        save_pane_anchor(&pool, job_id, anchor.pane_id, &anchor, 1_700_000_000)
            .await
            .unwrap();
        assert_eq!(
            load_pane_anchor(&pool, job_id, Some(anchor.pane_id))
                .await
                .unwrap(),
            Some(anchor.clone())
        );
        // A Workspace seen for another Pane leaves an anchor pointed elsewhere alone.
        let moved = WorkspaceId::new();
        update_anchor_workspace(&pool, job_id, PaneId::new(), moved, 1_700_000_001)
            .await
            .unwrap();
        assert_eq!(
            load_pane_anchor(&pool, job_id, Some(anchor.pane_id))
                .await
                .unwrap(),
            Some(anchor.clone())
        );
        update_anchor_workspace(&pool, job_id, anchor.pane_id, moved, 1_700_000_002)
            .await
            .unwrap();
        assert_eq!(
            load_pane_anchor(&pool, job_id, Some(anchor.pane_id))
                .await
                .unwrap(),
            Some(LocalJobPaneAnchor {
                workspace_id: Some(moved),
                ..anchor
            })
        );

        let next = LocalJobPaneAnchor {
            pane_id: PaneId::new(),
            workspace_id: None,
            provider: None,
            provider_session_id: None,
            cwd: None,
        };
        assert_eq!(
            load_pane_anchor(&pool, job_id, Some(next.pane_id))
                .await
                .unwrap(),
            None
        );
        save_pane_anchor(&pool, job_id, next.pane_id, &next, 1_700_000_003)
            .await
            .unwrap();
        let resumed = LocalJobPaneAnchor {
            pane_id: PaneId::new(),
            ..next.clone()
        };
        save_pane_anchor(&pool, job_id, anchor.pane_id, &resumed, 1_700_000_004)
            .await
            .unwrap();
        assert_eq!(
            load_pane_anchor(&pool, job_id, Some(next.pane_id))
                .await
                .unwrap(),
            Some(next)
        );

        let run = LocalJobRunRecord {
            id: Uuid::now_v7(),
            job_id,
            job_name: "Test".into(),
            run_number: run_usage(&pool, job_id, 0).await.unwrap().next_number,
            trigger_kind: "manual".into(),
            trigger_detail: None,
            target_kind: "command".into(),
            state: "running".into(),
            pane_id: None,
            workspace_id: None,
            tab_id: None,
            cwd: Some("/tmp".into()),
            worktree_path: None,
            exit_code: None,
            summary: None,
            summary_localized: None,
            error: None,
            error_localized: None,
            started_at: format_local_rfc3339(1_700_000_000),
            finished_at: None,
        };
        insert_run(&pool, &run, 1_700_000_000, None, 0)
            .await
            .unwrap();
        assert_eq!(count_non_skipped_runs(&pool, job_id).await.unwrap(), 1);
        assert_eq!(
            fail_interrupted_runs_on_startup(&pool, 1_700_000_010)
                .await
                .unwrap(),
            1
        );
        let listed = list_runs(&pool, Some(job_id), 10).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].state, "failed");
        // Stoa's own sentence keeps its key for each device; anyone else's words replace it.
        assert_eq!(
            listed[0].error.as_deref(),
            Some(stoa_text::text!("daemon.jobs.run.hostRestarted").as_str())
        );
        assert_eq!(
            listed[0].error_localized,
            Some(stoa_protocol::localized!("daemon.jobs.run.hostRestarted"))
        );
        update_run(
            &pool,
            run.id,
            "failed",
            None,
            None,
            None,
            None,
            None,
            None,
            Some(&Message::Words("fatal: not a git repository".into())),
            None,
        )
        .await
        .unwrap();
        let listed = list_runs(&pool, Some(job_id), 10).await.unwrap();
        assert_eq!(
            listed[0].error.as_deref(),
            Some("fatal: not a git repository")
        );
        assert_eq!(listed[0].error_localized, None);

        // Why a run was skipped keeps its sentence the same way; a command's output replaces it.
        let (reason, reason_localized) = run_text(&Message::from(stoa_protocol::agent_text!(
            "daemon.jobs.skip.gateUnchanged"
        )));
        let skipped = LocalJobRunRecord {
            id: Uuid::now_v7(),
            run_number: run.run_number + 1,
            state: "skipped".into(),
            summary: Some(reason),
            summary_localized: reason_localized,
            ..run.clone()
        };
        insert_run(&pool, &skipped, 1_700_000_020, Some(1_700_000_020), 0)
            .await
            .unwrap();
        let listed = list_runs(&pool, Some(job_id), 10).await.unwrap();
        let stored = listed.iter().find(|r| r.id == skipped.id).unwrap();
        assert_eq!(stored.summary, skipped.summary);
        assert_eq!(
            stored.summary_localized,
            Some(stoa_protocol::localized!("daemon.jobs.skip.gateUnchanged"))
        );
        update_run(
            &pool,
            skipped.id,
            "completed",
            None,
            None,
            None,
            None,
            None,
            Some("sync-ok"),
            None,
            None,
        )
        .await
        .unwrap();
        let listed = list_runs(&pool, Some(job_id), 10).await.unwrap();
        let stored = listed.iter().find(|r| r.id == skipped.id).unwrap();
        assert_eq!(stored.summary.as_deref(), Some("sync-ok"));
        assert_eq!(stored.summary_localized, None);

        delete_job_records(&pool, job_id).await.unwrap();
        assert!(list_runs(&pool, Some(job_id), 10).await.unwrap().is_empty());
        assert!(load_hook_by_job(&pool, job_id).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn dispatched_pane_runs_survive_startup_failure_sweep_and_load_for_resume() {
        let pool = crate::db::test_pool().await;
        let job_id = Uuid::now_v7();
        let ws_id = WorkspaceId::new();
        let pane_dispatched = PaneId::new();
        let pane_undispatched = PaneId::new();

        let make_run = |id: Uuid, run_number: i64, target_kind: &str, pane_id: Option<PaneId>| {
            LocalJobRunRecord {
                id,
                job_id,
                job_name: "Supervisor".into(),
                run_number,
                trigger_kind: "cron".into(),
                trigger_detail: None,
                target_kind: target_kind.into(),
                state: "running".into(),
                pane_id,
                workspace_id: Some(ws_id),
                tab_id: None,
                cwd: Some("/tmp".into()),
                worktree_path: None,
                exit_code: None,
                summary: None,
                summary_localized: None,
                error: None,
                error_localized: None,
                started_at: format_local_rfc3339(1_700_000_000 + run_number),
                finished_at: None,
            }
        };

        let run_dispatched = Uuid::now_v7();
        insert_run(
            &pool,
            &make_run(run_dispatched, 1, "pane", Some(pane_dispatched)),
            1_700_000_001,
            None,
            2,
        )
        .await
        .unwrap();
        mark_run_dispatched(
            &pool,
            run_dispatched,
            pane_dispatched,
            Some(ws_id),
            None,
            None,
            7,
        )
        .await
        .unwrap();

        let run_undispatched = Uuid::now_v7();
        insert_run(
            &pool,
            &make_run(run_undispatched, 2, "pane", Some(pane_undispatched)),
            1_700_000_002,
            None,
            0,
        )
        .await
        .unwrap();

        let run_command = Uuid::now_v7();
        insert_run(
            &pool,
            &make_run(run_command, 3, "command", None),
            1_700_000_003,
            None,
            0,
        )
        .await
        .unwrap();

        assert_eq!(
            fail_interrupted_runs_on_startup(&pool, 1_700_000_100)
                .await
                .unwrap(),
            2
        );

        let resumable = load_resumable_pane_runs_on_startup(&pool).await.unwrap();
        assert_eq!(resumable.len(), 1);
        assert_eq!(resumable[0].run_id, run_dispatched);
        assert_eq!(resumable[0].pane_id, pane_dispatched);
        assert_eq!(resumable[0].before_completed_turns, 7);
        assert_eq!(resumable[0].depth, 2);

        let listed = list_runs(&pool, Some(job_id), 10).await.unwrap();
        let states: std::collections::HashMap<Uuid, String> =
            listed.into_iter().map(|r| (r.id, r.state)).collect();
        assert_eq!(states[&run_dispatched], "running");
        assert_eq!(states[&run_undispatched], "failed");
        assert_eq!(states[&run_command], "failed");

        // Retention only bounds finished history. Neither the running Pane nor the total
        // and daily usage of a completed run can disappear under a burst of skips.
        let finished = |number| LocalJobRunRecord {
            state: if number == 4 { "completed" } else { "skipped" }.into(),
            ..make_run(Uuid::now_v7(), number, "command", None)
        };
        let mut tx = pool.begin().await.unwrap();
        for n in 4..=504 {
            insert_run(
                &mut *tx,
                &finished(n),
                1_700_000_002,
                Some(1_700_000_002),
                0,
            )
            .await
            .unwrap();
        }
        prune_old_runs(&mut *tx, job_id).await.unwrap();
        tx.commit().await.unwrap();
        let usage = run_usage(&pool, job_id, 1_700_000_000).await.unwrap();
        assert_eq!((usage.next_number, usage.total, usage.today), (505, 4, 4));
        assert!(usage.occupied);
        assert_eq!(
            run_usage(&pool, job_id, 1_700_000_004).await.unwrap().today,
            0
        );
        assert!(
            insert_run(&pool, &finished(504), 1_700_000_003, Some(1_700_000_003), 0)
                .await
                .is_err()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM job_runs WHERE job_id = ?")
                .bind(job_id.to_string())
                .fetch_one(&pool)
                .await
                .unwrap(),
            501
        );

        assert_eq!(
            load_resumable_pane_runs_on_startup(&pool).await.unwrap()[0].run_id,
            run_dispatched
        );
    }
}
