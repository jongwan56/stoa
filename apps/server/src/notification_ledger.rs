//! The durable record of Agent notifications that Push delivery, the Desktop feed and recall read:
//! one event per Pane and key (`agent_completion_events`), a delivery job for each Android
//! installation that was active when it was recorded (`agent_completion_deliveries`) and the
//! opaque event content (`agent_notification_contents`).
//!
//! Event keys share one namespace, so the kinds need no column: a finished turn uses its turn ID
//! (or `attention:<time>` without one), the same key as the Pane's outcome, a permission request
//! `question:[turn,request]` and an error `error:[turn or time]`.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use stoa_domain::PaneId;
use stoa_protocol::AgentNotificationMode;
use uuid::Uuid;

const QUESTION_PREFIX: &str = "question:";
const ERROR_PREFIX: &str = "error:";

/// The SQL `LIKE` pattern every question event key matches and no other key does.
macro_rules! question_key_pattern {
    () => {
        "'question:%'"
    };
}
pub(crate) use question_key_pattern;

/// What an event tells the user, as its key says.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NotificationKind {
    #[default]
    Completion,
    Question,
    Error,
}

impl NotificationKind {
    pub(crate) fn from_key(key: &str) -> Self {
        if key.starts_with(QUESTION_PREFIX) {
            Self::Question
        } else if key.starts_with(ERROR_PREFIX) {
            Self::Error
        } else {
            Self::Completion
        }
    }

    pub(crate) fn wire_type(self) -> &'static str {
        match self {
            // Android shows the Server's title and body for either type.
            Self::Completion | Self::Error => "agentCompleted",
            Self::Question => "agentQuestion",
        }
    }
}

/// The key of a finished turn's event: the turn's own key, or the attention's time without a turn.
pub(crate) fn finished_key(turn: Option<&str>, time: &str) -> String {
    turn.map(str::to_owned)
        .unwrap_or_else(|| format!("attention:{time}"))
}

/// The key of a permission request's event.
pub(crate) fn question_key(turn: &str, request: &str) -> String {
    format!("{QUESTION_PREFIX}{}", serde_json::json!([turn, request]))
}

/// The key of an error's event: its turn, or the attention's time without a turn.
pub(crate) fn error_key(turn: Option<&str>, time: &str) -> String {
    format!(
        "{ERROR_PREFIX}{}",
        serde_json::json!([turn.unwrap_or(time)])
    )
}

/// The first request after a finished turn starts the next group of participants.
pub(crate) async fn request(
    pool: &sqlx::SqlitePool,
    pane: PaneId,
    bundle: Option<&str>,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM access_pane_requesters WHERE pane_id=? AND (finished OR ? IS NULL)")
        .bind(pane.to_string())
        .bind(bundle)
        .execute(&mut *tx)
        .await?;
    if let Some(bundle) = bundle {
        sqlx::query("INSERT OR IGNORE INTO access_pane_requesters(pane_id,bundle_id) VALUES(?,?)")
            .bind(pane.to_string())
            .bind(bundle)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await
}

/// Preserve even an empty audience (all devices of the Host). A replay, or the attention
/// following the outcome, must not finish the next request's group a second time.
pub(crate) async fn finish_requests(
    connection: &mut SqliteConnection,
    pane: PaneId,
    turn: &str,
) -> Result<(), sqlx::Error> {
    let saved = sqlx::query(
        "INSERT OR IGNORE INTO agent_turn_audiences(pane_id,turn_id,bundles)
        SELECT ?1,?2,json_group_array(bundle_id) FROM access_pane_requesters WHERE pane_id=?1",
    )
    .bind(pane.to_string())
    .bind(turn)
    .execute(&mut *connection)
    .await?;
    if saved.rows_affected() > 0 {
        sqlx::query("UPDATE access_pane_requesters SET finished=1 WHERE pane_id=?")
            .bind(pane.to_string())
            .execute(&mut *connection)
            .await?;
    }
    Ok(())
}

// ?1 is the Pane, ?3 its turn. A late event still belongs to the finished turn's audience.
macro_rules! eligible_devices {
    () => {
        "WITH audience(bundle_id) AS (
             SELECT value FROM agent_turn_audiences a,json_each(a.bundles)
             WHERE a.pane_id=?1 AND a.turn_id=?3
             UNION ALL SELECT bundle_id FROM access_pane_requesters WHERE pane_id=?1
               AND NOT EXISTS (SELECT 1 FROM agent_turn_audiences WHERE pane_id=?1 AND turn_id=?3)
         ), eligible AS (
             SELECT d.bundle_id,d.id FROM panes p JOIN tabs t ON t.id=p.tab_id
             JOIN workspaces w ON w.id=t.workspace_id JOIN access_grants g ON g.daemon_id=w.daemon_id
             JOIN access_devices d ON d.bundle_id=g.bundle_id
             WHERE p.id=?1 AND (d.notify_all OR NOT EXISTS (SELECT 1 FROM audience)
                                OR d.bundle_id IN (SELECT bundle_id FROM audience))
         ) "
    };
}
pub(crate) use eligible_devices;

/// Returns the Pane's notification delivery mode, or `None` when the Pane row does not exist.
pub(crate) async fn pane_notification_mode(
    connection: &mut SqliteConnection,
    pane: PaneId,
) -> Result<Option<AgentNotificationMode>, sqlx::Error> {
    let raw: Option<String> =
        sqlx::query_scalar("SELECT notification_mode FROM panes WHERE id = ?")
            .bind(pane.to_string())
            .fetch_optional(&mut *connection)
            .await?;
    raw.as_deref()
        .map(|value| {
            crate::sql_text::parse(value).ok_or_else(|| {
                sqlx::Error::Protocol(format!("invalid pane notification mode: {value}"))
            })
        })
        .transpose()
}

/// Records an event, read and handled already when `read`. A new unread event gets a delivery job
/// for the active installation of every recipient device (unless the Pane suppresses non-question
/// deliveries), so an installation registered later never receives it. Says whether the event is
/// new and unread.
pub(crate) async fn record(
    connection: &mut SqliteConnection,
    pane: PaneId,
    key: &str,
    turn: Option<&str>,
    read: bool,
) -> Result<bool, sqlx::Error> {
    let inserted = sqlx::query(
        "INSERT INTO agent_completion_events(pane_id,event_key,turn_id,read_at,handled_at)
        VALUES(?,?,?,
            CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
            CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END)
        ON CONFLICT(pane_id,event_key) DO UPDATE SET has_attention=1,created_at=excluded.created_at
        WHERE NOT agent_completion_events.has_attention",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(turn)
    .bind(read)
    .bind(read)
    .execute(&mut *connection)
    .await?
    .rows_affected()
        > 0;
    if !inserted || read {
        return Ok(false);
    }
    // Freeze eligibility first. A watcher opts in only the individual device.
    sqlx::query(concat!(eligible_devices!(),
        "INSERT INTO notification_targets(pane_id,event_key,device_id) SELECT ?1,?2,id FROM eligible"
    ))
    .bind(pane.to_string())
    .bind(key)
    .bind(turn)
    .execute(&mut *connection)
    .await?;
    let input_window = format!(
        "-{} seconds",
        crate::notification_presence::ACTIVE_INPUT_WINDOW_SECS
    );
    let lease_window = format!(
        "-{} seconds",
        crate::notification_presence::PRESENCE_LEASE_SECS
    );
    sqlx::query(
        "WITH eligible AS (
             SELECT d.bundle_id,d.id,pr.input_at,pr.reported_at FROM notification_targets n
             JOIN access_devices d ON d.id=n.device_id
             LEFT JOIN desktop_notification_presence pr ON pr.device_id=d.id
             WHERE n.pane_id=?1 AND n.event_key=?2
         )
         INSERT INTO notification_receipts(pane_id,event_key,bundle_id,preferred_desktop)
         SELECT DISTINCT ?1,?2,e.bundle_id,(SELECT id FROM eligible
            WHERE bundle_id=e.bundle_id
              AND input_at IS NOT NULL
              AND input_at > strftime('%Y-%m-%dT%H:%M:%fZ','now',?3)
              AND reported_at IS NOT NULL
              AND reported_at > strftime('%Y-%m-%dT%H:%M:%fZ','now',?4)
            ORDER BY input_at DESC,id LIMIT 1) FROM eligible e",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(&input_window)
    .bind(&lease_window)
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "UPDATE notification_receipts AS r SET read_at=(
             SELECT o.read_at FROM notification_receipts o WHERE o.pane_id=r.pane_id
             AND o.bundle_id=r.bundle_id AND o.outcome AND o.event_key=COALESCE(?3,?2))
         WHERE r.pane_id=?1 AND r.event_key=?2 AND NOT r.outcome AND ?2 NOT LIKE 'question:%'
           AND ?2 NOT LIKE 'response:%'",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(turn)
    .execute(&mut *connection)
    .await?;
    let deliver = NotificationKind::from_key(key) == NotificationKind::Question
        || pane_notification_mode(connection, pane)
            .await?
            .ok_or(sqlx::Error::RowNotFound)?
            == AgentNotificationMode::All;
    if !deliver {
        return Ok(true);
    }
    // Suppress mobile Push completely for people actively using a connected Desktop.
    sqlx::query(
        "INSERT INTO agent_completion_deliveries(pane_id,event_key,installation_id)
         SELECT n.pane_id,n.event_key,i.id FROM notification_targets n
         JOIN access_devices d ON d.id=n.device_id
         JOIN notification_receipts r
           ON r.pane_id=n.pane_id AND r.event_key=n.event_key
          AND r.bundle_id=d.bundle_id AND NOT r.outcome
         JOIN client_installations i ON i.device_id=n.device_id AND i.revoked_at IS NULL
         WHERE n.pane_id=?1 AND n.event_key=?2 AND r.preferred_desktop IS NULL",
    )
    .bind(pane.to_string())
    .bind(key)
    .execute(&mut *connection)
    .await?;
    // Notify the active Desktop when one is in use, or every eligible Desktop otherwise.
    sqlx::query(
        "UPDATE notification_targets AS n SET desktop=1
         FROM access_devices d JOIN notification_receipts r ON r.bundle_id=d.bundle_id
         WHERE n.pane_id=?1 AND n.event_key=?2 AND n.device_id=d.id
           AND NOT r.outcome AND r.pane_id=?1 AND r.event_key=?2
           AND (r.preferred_desktop=d.id OR r.preferred_desktop IS NULL)",
    )
    .bind(pane.to_string())
    .bind(key)
    .execute(&mut *connection)
    .await?;
    Ok(true)
}

/// Whether the Pane's outcome already belongs to `turn`: that turn ended.
pub(crate) async fn turn_ended(
    connection: &mut SqliteConnection,
    pane: PaneId,
    turn: Option<&str>,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM agent_outcomes WHERE pane_id = ? AND turn_id = ?)",
    )
    .bind(pane.to_string())
    .bind(turn)
    .fetch_one(&mut *connection)
    .await
}

/// The user saw the agent: the Pane's unread finished and error events become read. Says whether
/// any did.
pub(crate) async fn read_finished(
    connection: &mut SqliteConnection,
    pane: PaneId,
) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query(concat!(
        "UPDATE agent_completion_events SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE pane_id = ? AND read_at IS NULL AND event_key NOT LIKE ",
        question_key_pattern!()
    ))
    .bind(pane.to_string())
    .execute(&mut *connection)
    .await?
    .rows_affected()
        > 0)
}

/// The user is done with the finished, failed or interrupted turn `key`, or takes that back. Handling reads the Pane's
/// unread finished and error events like a clear does, and gives a turn that raised no attention an
/// event of its own to hold the mark. Says whether any event became read.
pub(crate) async fn handle_finished(
    connection: &mut SqliteConnection,
    pane: PaneId,
    key: &str,
    turn: Option<&str>,
    handled: bool,
) -> Result<bool, sqlx::Error> {
    if !handled {
        sqlx::query(
            "UPDATE agent_completion_events SET handled_at = NULL
            WHERE pane_id = ? AND event_key = ?",
        )
        .bind(pane.to_string())
        .bind(key)
        .execute(&mut *connection)
        .await?;
        return Ok(false);
    }
    let read = read_finished(connection, pane).await?;
    sqlx::query(
        "INSERT INTO agent_completion_events(pane_id,event_key,turn_id,has_attention,read_at,handled_at)
        VALUES(?,?,?,0,strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(pane_id,event_key) DO UPDATE SET
            read_at = COALESCE(read_at, excluded.read_at),
            handled_at = COALESCE(handled_at, excluded.handled_at)",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(turn)
    .execute(&mut *connection)
    .await?;
    Ok(read)
}

/// The permission request `request` was answered: its question events become read. Says whether
/// any did.
pub(crate) async fn read_question(
    connection: &mut SqliteConnection,
    pane: PaneId,
    request: &str,
) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query(concat!(
        "UPDATE agent_completion_events SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE pane_id = ? AND read_at IS NULL AND event_key LIKE ",
        question_key_pattern!(),
        " AND json_extract(substr(event_key, length('question:') + 1), '$[1]') = ?"
    ))
    .bind(pane.to_string())
    .bind(request)
    .execute(&mut *connection)
    .await?
    .rows_affected()
        > 0)
}

/// Closes the Pane's question events of turns other than `active_turn`, or all of them without
/// one: a turn's requests cannot be answered once another turn runs or the turn ended. Says
/// whether any were open.
pub(crate) async fn expire_questions(
    connection: &mut SqliteConnection,
    pane: PaneId,
    active_turn: Option<&str>,
) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query(concat!(
        "UPDATE agent_completion_events SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE pane_id = ? AND read_at IS NULL AND event_key LIKE ",
        question_key_pattern!(),
        " AND (? IS NULL OR turn_id IS NOT ?)"
    ))
    .bind(pane.to_string())
    .bind(active_turn)
    .bind(active_turn)
    .execute(&mut *connection)
    .await?
    .rows_affected()
        > 0)
}

/// Whether the event is read. A missing event counts as read, so a removed Pane never notifies.
#[cfg(test)]
pub(crate) async fn is_read(
    pool: &sqlx::SqlitePool,
    pane: &str,
    key: &str,
) -> crate::AppResult<bool> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT read_at IS NOT NULL FROM agent_completion_events WHERE pane_id = ? AND event_key = ?",
    )
    .bind(pane)
    .bind(key)
    .fetch_optional(pool)
    .await?
    .unwrap_or(true))
}

pub(crate) async fn acknowledge(
    connection: &mut SqliteConnection,
    pane: PaneId,
    bundle: Uuid,
    through: i64,
) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query(
        "UPDATE notification_receipts SET read_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE pane_id=? AND bundle_id=? AND read_at IS NULL AND id<=?",
    )
    .bind(pane.to_string())
    .bind(bundle.to_string())
    .bind(through)
    .execute(connection)
    .await?
    .rows_affected()
        > 0)
}

async fn record_outcome_read(
    connection: &mut SqliteConnection,
    pane: PaneId,
    key: &str,
    bundle: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO notification_receipts(pane_id,event_key,bundle_id,outcome,read_at)
         VALUES(?,?,?,1,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(pane_id,event_key,bundle_id,outcome) DO UPDATE SET
             read_at = COALESCE(read_at, excluded.read_at)",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(bundle)
    .execute(&mut *connection)
    .await?;
    Ok(())
}

/// Local CLI calls have no device cookie. Use the opening Pane's requester, or the
/// sole person with Host access when the opener has no requester.
pub(crate) async fn read_delegated_turn(
    connection: &mut SqliteConnection,
    daemon: stoa_domain::DaemonId,
    pane: PaneId,
    request: &stoa_protocol::DaemonPaneReadRequest,
) -> Result<bool, sqlx::Error> {
    let bundles: Vec<String> = sqlx::query_scalar(
        "WITH requesters AS (SELECT bundle_id FROM access_pane_requesters WHERE pane_id=?1)
         SELECT g.bundle_id FROM access_grants g WHERE daemon_id=?2
           AND (NOT EXISTS (SELECT 1 FROM requesters) OR g.bundle_id IN (SELECT bundle_id FROM requesters))
         LIMIT 2",
    )
    .bind(request.opener.map(|id| id.to_string()))
    .bind(daemon.to_string())
    .fetch_all(&mut *connection)
    .await?;
    let [bundle] = bundles.as_slice() else {
        return Ok(false);
    };
    // The HTTP request can beat the relay. The outcome insert preserves an existing
    // receipt and a late completion notification inherits its read timestamp.
    record_outcome_read(connection, pane, &request.turn_id, bundle).await?;
    sqlx::query(
        "UPDATE notification_receipts SET read_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE pane_id=? AND event_key=? AND bundle_id=? AND NOT outcome AND read_at IS NULL",
    )
    .bind(pane.to_string())
    .bind(&request.turn_id)
    .bind(bundle)
    .execute(&mut *connection)
    .await?;
    Ok(true)
}

/// Marks the Pane's outcome `key` read or unread for `bundle`. Marking read acknowledges every
/// personal receipt for the Pane (recalling Desktop and Android notifications). Marking unread
/// replaces the personal outcome receipt with a fresh unread row (yielding a strictly larger
/// `notification_cursor`) and clears `handled_at` without touching notification delivery receipts. Says whether any unread notification became read.
pub(crate) async fn set_outcome_read(
    connection: &mut SqliteConnection,
    pane: PaneId,
    key: &str,
    bundle: Uuid,
    read: bool,
) -> Result<bool, sqlx::Error> {
    if read {
        let personal_read = acknowledge(connection, pane, bundle, i64::MAX).await?;
        record_outcome_read(connection, pane, key, &bundle.to_string()).await?;
        return Ok(personal_read);
    }
    sqlx::query(
        "DELETE FROM notification_receipts
         WHERE pane_id = ? AND event_key = ? AND bundle_id = ? AND outcome = 1",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(bundle.to_string())
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "INSERT INTO notification_receipts(pane_id,event_key,bundle_id,outcome,read_at)
         VALUES(?,?,?,1,NULL)",
    )
    .bind(pane.to_string())
    .bind(key)
    .bind(bundle.to_string())
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "UPDATE agent_completion_events SET handled_at = NULL
         WHERE pane_id = ? AND event_key = ? AND handled_at IS NOT NULL",
    )
    .bind(pane.to_string())
    .bind(key)
    .execute(&mut *connection)
    .await?;
    Ok(false)
}

/// Drops the jobs not yet delivered to a revoked installation.
pub(crate) async fn drop_undelivered(
    connection: &mut SqliteConnection,
    installation: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM agent_completion_deliveries WHERE installation_id = ? AND delivered_at IS NULL",
    )
    .bind(installation)
    .execute(&mut *connection)
    .await?;
    Ok(())
}

/// The ID that shows, and later recalls, the event's notification on every device: the event's
/// SHA-256 as unpadded base64url.
pub(crate) fn notification_id(pane: &str, key: &str) -> String {
    let digest = Sha256::digest(serde_json::to_vec(&(pane, key)).expect("event identity"));
    URL_SAFE_NO_PAD.encode(digest)
}
