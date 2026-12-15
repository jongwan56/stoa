use std::{collections::VecDeque, convert::Infallible, time::Duration};

use axum::{
    extract::{Query, State},
    http::HeaderMap,
    response::sse::{Event, KeepAlive, Sse},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{Stream, stream};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use tokio::sync::watch;

use crate::{
    AppError, AppResult, AppState,
    notification_ledger::{self, NotificationKind},
};

#[derive(Default, Deserialize)]
pub struct FeedQuery {
    after: Option<String>,
    presence: Option<uuid::Uuid>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct Cursor {
    position: i64,
    /// Where recalls resume.
    read: ReadMark,
}

/// The last recalled event in read order. One clear can read many events in the same millisecond,
/// so the event's own key, not a list of the events read then, bounds the cursor. A different
/// event read in that millisecond but committed after a feed query, and sorting before this one,
/// is not recalled.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct ReadMark {
    at: String,
    pane_id: String,
    event_key: String,
}

impl Cursor {
    fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).expect("cursor is serializable"))
    }

    fn decode(value: &str) -> AppResult<Self> {
        if value.len() > 8192 {
            return Err(AppError::invalid("notification cursor is too long"));
        }
        let value = URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| AppError::invalid("invalid notification cursor"))?;
        serde_json::from_slice(&value).map_err(|_| AppError::invalid("invalid notification cursor"))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Completion<S = String> {
    kind: NotificationKind,
    pane_id: String,
    completion_key: String,
    /// Shows the notification so that its recall can remove it.
    notification_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    daemon_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<S>,
}

impl Completion {
    /// Attaches the Host's opaque notice to the notification event.
    async fn with_content(mut self, pool: &SqlitePool, hub: &crate::hub::Hub) -> AppResult<Self> {
        let Ok(pane) = self.pane_id.parse() else {
            return Ok(self);
        };
        if let Some(context) =
            crate::notifications::notification_context(pool, hub, pane, &self.completion_key)
                .await?
        {
            self.daemon_id = Some(context.daemon_id);
            self.notice = context.notice;
        }
        Ok(self)
    }
}

/// An event that became read: remove its notification if it is still shown.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Recall {
    notification_id: String,
}

struct Feed {
    pool: SqlitePool,
    /// Tells whether an answer's agent still works in the background.
    hub: crate::hub::Hub,
    /// The session asking: the Daemons whose notifications it may see, and the device whose
    /// notifications follow whoever asked each Agent for work.
    access: crate::access::Access,
    session: crate::access::SessionWatch,
    changes: watch::Receiver<u64>,
    cursor: Cursor,
    pending: VecDeque<(Cursor, Completion)>,
    recalls: VecDeque<(ReadMark, Recall)>,
    ready: bool,
}

pub async fn subscribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<FeedQuery>,
) -> AppResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let session = state.hub.watch_sessions();
    let access = crate::access::require_access(&state, &headers).await?;
    // Subscribe before selecting the cursor so completion wakeups cannot race the initial query.
    let changes = state.hub.subscribe_completions();
    let after = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .or(query.after.as_deref());
    let cursor = match after {
        Some(value) => Cursor::decode(value)?,
        None => latest_cursor(&state.pool, access.device.id).await?,
    };
    let presence = match query.presence {
        Some(id) => Some(
            crate::notification_presence::FeedLease::open(&state.pool, access.device.id, id)
                .await?,
        ),
        None => None,
    };
    let feed = Feed {
        pool: state.pool.clone(),
        hub: state.hub.clone(),
        access,
        session,
        changes,
        cursor,
        pending: VecDeque::new(),
        recalls: VecDeque::new(),
        ready: false,
    };
    let events = stream::unfold((feed, presence), |(mut feed, presence)| async move {
        match feed.next().await {
            Ok(event) => Some((Ok(event), (feed, presence))),
            Err(error) => {
                tracing::debug!(%error, "Native notification feed closed");
                None
            }
        }
    });
    Ok(Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

impl Feed {
    async fn next(&mut self) -> AppResult<Event> {
        if !self.ready {
            self.ready = true;
            return Ok(Event::default()
                .event("ready")
                .id(self.cursor.encode())
                .data("{}"));
        }
        loop {
            if self.session.is_stale(&self.access) {
                self.access = self
                    .session
                    .reauthenticate(&self.pool, &self.access.session_hash)
                    .await?
                    .ok_or(AppError::Unauthorized)?;
            }
            if let Some((cursor, completion)) = self.pending.pop_front() {
                // A pending position predates the recalls sent since its query.
                self.cursor.position = cursor.position;
                let delivery = self.hub.key_delivery.read(&self.pool).await;
                if !self.visible(&completion).await? {
                    // Advance even suppressed events so reconnect does not replay them forever.
                    return Ok(Event::default()
                        .event("ready")
                        .id(self.cursor.encode())
                        .data("{}"));
                }
                let completion = completion.with_content(&self.pool, &self.hub).await?;
                let notice = if let Some(notice) = completion.notice {
                    let host = completion
                        .daemon_id
                        .as_deref()
                        .and_then(|id| id.parse().ok())
                        .ok_or(AppError::NotFound)?;
                    let sealed = stoa_protocol::Sealed::try_from(notice)
                        .map_err(|_| AppError::internal("invalid stored notice"))?;
                    // Closing leaves EventSource's last delivered cursor intact.
                    Some(delivery.stored(&self.access.session_hash).await?.check(
                        host,
                        crate::sealed_sites::ClientSite::Notice,
                        sealed,
                    )?)
                } else {
                    None
                };
                let completion = Completion {
                    kind: completion.kind,
                    pane_id: completion.pane_id,
                    completion_key: completion.completion_key,
                    notification_id: completion.notification_id,
                    daemon_id: completion.daemon_id,
                    notice,
                };
                return Event::default()
                    .event(match completion.kind {
                        NotificationKind::Completion => "completion",
                        NotificationKind::Question => "question",
                        // EventSource reserves "error" for connection failures.
                        NotificationKind::Error => "failure",
                    })
                    .id(self.cursor.encode())
                    .json_data(completion)
                    .map_err(|error| AppError::internal(error.to_string()));
            }
            // After the events queried with it, so a notification is shown before its recall.
            if let Some((mark, recall)) = self.recalls.pop_front() {
                self.cursor.read = mark;
                return Event::default()
                    .event("dismiss")
                    .id(self.cursor.encode())
                    .json_data(recall)
                    .map_err(|error| AppError::internal(error.to_string()));
            }
            // A wakeup is just a hint; durable events provide ordering and reconnect replay.
            self.changes.borrow_and_update();
            self.pending = completions_after(&self.pool, &self.cursor).await?.into();
            self.recalls = reads_after(&self.pool, &self.cursor.read, self.access.device.id)
                .await?
                .into();
            if !self.pending.is_empty() || !self.recalls.is_empty() {
                continue;
            }
            tokio::select! {
                result = self.changes.changed() => {
                    result.map_err(|_| AppError::internal("notification feed stopped"))?;
                }
                result = self.session.changed(&self.access) => result?,
            }
        }
    }
}

impl Feed {
    /// Whether this session may see a notification of the Pane. A device does not see one whose
    /// Pane is gone, since its Daemon can no longer be told.
    async fn visible(&self, completion: &Completion) -> AppResult<bool> {
        let Ok(pane_id) = completion.pane_id.parse() else {
            return Ok(false);
        };
        let visible = match crate::panes::pane_daemon(&self.pool, pane_id).await {
            Ok(daemon_id) => self.access.allows(daemon_id),
            Err(AppError::NotFound) => false,
            Err(error) => return Err(error),
        };
        if !visible {
            return Ok(false);
        }
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM notification_targets n JOIN access_devices d ON d.id=n.device_id
               JOIN notification_receipts r USING (pane_id,event_key,bundle_id)
               JOIN access_grants g ON g.bundle_id=d.bundle_id
               JOIN workspaces w ON w.daemon_id=g.daemon_id JOIN tabs t ON t.workspace_id=w.id
               JOIN panes p ON p.tab_id=t.id AND p.id=n.pane_id
               WHERE n.pane_id=? AND n.event_key=? AND n.desktop
                 AND n.device_id=? AND NOT r.outcome AND r.read_at IS NULL)",
        )
        .bind(&completion.pane_id)
        .bind(&completion.completion_key)
        .bind(self.access.device.id.to_string())
        .fetch_one(&self.pool)
        .await?)
    }
}

async fn latest_cursor(pool: &SqlitePool, device: uuid::Uuid) -> AppResult<Cursor> {
    Ok(Cursor {
        position: sqlx::query_scalar("SELECT COALESCE(MAX(position),0) FROM notification_feed")
            .fetch_one(pool)
            .await?,
        read: latest_read_mark(pool, device).await?,
    })
}

/// The latest read event, or now when nothing was read yet: a new feed recalls only later reads.
async fn latest_read_mark(pool: &SqlitePool, device: uuid::Uuid) -> AppResult<ReadMark> {
    let row = sqlx::query(
        "SELECT r.read_at, r.pane_id, r.event_key FROM notification_receipts r
         JOIN access_devices d ON d.bundle_id=r.bundle_id
         WHERE d.id=? AND NOT r.outcome AND r.read_at IS NOT NULL
         ORDER BY r.read_at DESC, r.pane_id DESC, r.event_key DESC LIMIT 1",
    )
    .bind(device.to_string())
    .fetch_optional(pool)
    .await?;
    Ok(match row {
        Some(row) => ReadMark {
            at: row.try_get("read_at")?,
            pane_id: row.try_get("pane_id")?,
            event_key: row.try_get("event_key")?,
        },
        None => ReadMark {
            at: sqlx::query_scalar("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
                .fetch_one(pool)
                .await?,
            pane_id: String::new(),
            event_key: String::new(),
        },
    })
}

/// Events read after `mark`, in read order, each with the mark that follows it.
async fn reads_after(
    pool: &SqlitePool,
    mark: &ReadMark,
    device: uuid::Uuid,
) -> AppResult<Vec<(ReadMark, Recall)>> {
    let rows = sqlx::query(
        "SELECT r.read_at, r.pane_id, r.event_key FROM notification_receipts r
         JOIN access_devices d ON d.bundle_id=r.bundle_id
         WHERE d.id=? AND NOT r.outcome AND r.read_at IS NOT NULL
           AND (r.read_at, r.pane_id, r.event_key) > (?, ?, ?)
         ORDER BY r.read_at, r.pane_id, r.event_key LIMIT 64",
    )
    .bind(device.to_string())
    .bind(&mark.at)
    .bind(&mark.pane_id)
    .bind(&mark.event_key)
    .fetch_all(pool)
    .await?;
    let mut result = Vec::new();
    for row in rows {
        let next = ReadMark {
            at: row.try_get("read_at")?,
            pane_id: row.try_get("pane_id")?,
            event_key: row.try_get("event_key")?,
        };
        let recall = Recall {
            notification_id: notification_ledger::notification_id(&next.pane_id, &next.event_key),
        };
        result.push((next, recall));
    }
    Ok(result)
}

async fn completions_after(
    pool: &SqlitePool,
    cursor: &Cursor,
) -> AppResult<Vec<(Cursor, Completion)>> {
    let rows = sqlx::query(
        "SELECT position, pane_id, event_key FROM notification_feed
         WHERE position > ? ORDER BY position LIMIT ?",
    )
    .bind(cursor.position)
    .bind(64_i64)
    .fetch_all(pool)
    .await?;
    let mut next = cursor.clone();
    let mut result = Vec::new();
    for row in rows {
        next.position = row.try_get("position")?;
        let pane_id: String = row.try_get("pane_id")?;
        let completion_key: String = row.try_get("event_key")?;
        result.push((
            next.clone(),
            Completion {
                kind: NotificationKind::from_key(&completion_key),
                notification_id: notification_ledger::notification_id(&pane_id, &completion_key),
                completion_key,
                pane_id,
                daemon_id: None,
                notice: None,
            },
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{hub::Hub, tests::harness};
    use stoa_domain::PaneId;
    use stoa_protocol::{AgentDaemonMessage, AgentTurnState};
    use uuid::Uuid;

    /// An agent Pane in Workspace `Workspace` and Tab `Tab`, and the device `session` that may
    /// use its Host.
    async fn fixture() -> (SqlitePool, Hub, PaneId) {
        let (pool, hub, _, pane) = harness::agent_pane().await;
        harness::add_session(&pool, "session").await;
        (pool, hub, pane)
    }

    /// The access of the session `session`.
    async fn access(pool: &SqlitePool) -> crate::access::Access {
        crate::access::device_access(pool, &crate::crypto::token_hash("session"))
            .await
            .unwrap()
            .unwrap()
    }

    /// An attention event for every device, unread, shown on Desktop.
    async fn event(pool: &SqlitePool, pane: PaneId, key: &str) {
        sqlx::query("INSERT INTO agent_completion_events(pane_id,event_key,created_at) VALUES(?,?,'2026-09-06T01:00:00.000Z')")
            .bind(pane.to_string()).bind(key).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO notification_targets(pane_id,event_key,device_id,desktop) SELECT ?,?,id,1 FROM access_devices")
            .bind(pane.to_string()).bind(key).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO notification_receipts(pane_id,event_key,bundle_id) SELECT DISTINCT ?,?,bundle_id FROM access_devices")
            .bind(pane.to_string()).bind(key).execute(pool).await.unwrap();
    }

    #[tokio::test]
    async fn starts_after_history_and_replays_each_turn_once_in_bounded_pages() {
        let (pool, _, pane) = fixture().await;
        event(&pool, pane, "000").await;
        let mut cursor = latest_cursor(&pool, access(&pool).await.device.id)
            .await
            .unwrap();
        assert!(completions_after(&pool, &cursor).await.unwrap().is_empty());
        for i in 1..=320 {
            event(&pool, pane, &format!("{i:03}")).await;
        }
        let mut seen = Vec::new();
        for expected in [64; 5] {
            let batch = completions_after(&pool, &cursor).await.unwrap();
            assert_eq!(batch.len(), expected);
            for (next, _) in batch {
                seen.push(next.encode());
                cursor = Cursor::decode(&next.encode()).unwrap();
            }
        }
        assert_eq!(seen.len(), 320);
        assert!(completions_after(&pool, &cursor).await.unwrap().is_empty());
        // Deleting old events does not change the durable position like a reused rowid could.
        sqlx::query("DELETE FROM agent_completion_events WHERE event_key='320'")
            .execute(&pool)
            .await
            .unwrap();
        event(&pool, pane, "321").await;
        assert_eq!(completions_after(&pool, &cursor).await.unwrap().len(), 1);
        // A later insert in the same millisecond can sort BEFORE the saved event.
        event(&pool, pane, "000-late").await;
        assert_eq!(completions_after(&pool, &cursor).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn completion_wakes_all_installations_without_a_pane_subscription() {
        let (_pool, hub, pane) = fixture().await;
        let mut first = hub.subscribe_completions();
        let mut second = hub.subscribe_completions();
        let epoch = Uuid::now_v7();
        hub.route_agent_from_daemon(
            serde_json::to_string(&AgentDaemonMessage::TurnState {
                running_since: None,
                completed_at: None,
                pane_id: pane,
                stream_epoch: epoch,
                runtime_sequence: 1,
                turn_id: Some("turn".into()),
                state: AgentTurnState::Completed,
            })
            .unwrap(),
        )
        .await;
        // Finishing the turn alone wakes nobody; the Host's attention for it does.
        assert!(!first.has_changed().unwrap());
        let message = serde_json::json!({"type":"attention","paneId":pane,"streamEpoch":epoch,
            "runtimeSequence":2,"reason":"finished","turnId":"turn","timestamp":"t"})
        .to_string();
        hub.route_agent_from_daemon(message.clone()).await;
        assert!(first.has_changed().unwrap());
        assert!(second.has_changed().unwrap());
        first.borrow_and_update();
        second.borrow_and_update();
        hub.route_agent_from_daemon(message).await;
        assert!(!first.has_changed().unwrap());
        assert!(!second.has_changed().unwrap());
    }

    #[tokio::test]
    async fn revoked_sessions_cannot_read_the_notification_stream() {
        let (pool, hub, _) = fixture().await;
        let access = access(&pool).await;
        let device = access.device.id;
        let mut feed = Feed {
            access: access.clone(),
            session: hub.watch_sessions(),
            cursor: latest_cursor(&pool, device).await.unwrap(),
            pool: pool.clone(),
            hub: hub.clone(),
            changes: hub.subscribe_completions(),
            pending: VecDeque::new(),
            recalls: VecDeque::new(),
            ready: false,
        };
        let _ = feed.next().await.unwrap();
        // Revoked while the feed waits for its next event.
        let revoke = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            sqlx::query("DELETE FROM access_devices")
                .execute(&pool)
                .await
                .unwrap();
            hub.sessions_changed();
        };
        let (next, ()) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(2), feed.next()),
            revoke
        );
        assert!(matches!(next, Ok(Err(AppError::Unauthorized))));
    }

    #[tokio::test]
    async fn read_completions_advance_the_feed_cursor_without_notifying() {
        let (pool, hub, pane) = fixture().await;
        let access = access(&pool).await;
        let device = access.device.id;
        let cursor = latest_cursor(&pool, device).await.unwrap();
        event(&pool, pane, "read").await;
        let batch = completions_after(&pool, &cursor).await.unwrap();
        read(&pool, "read", "2026-09-06").await;
        let mut feed = Feed {
            access: access.clone(),
            session: hub.watch_sessions(),
            pool,
            hub: hub.clone(),
            changes: hub.subscribe_completions(),
            cursor,
            pending: batch.into(),
            recalls: VecDeque::new(),
            ready: true,
        };
        let result = feed.next().await.unwrap();
        // A ready event persists the cursor in hosted Desktop Web without invoking native notifications.
        assert!(format!("{result:?}").contains("ready"));
        assert!(
            completions_after(&feed.pool, &feed.cursor)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn questions_wake_the_feed_without_reporting_a_completed_turn() {
        let (pool, hub, pane) = fixture().await;
        let access = access(&pool).await;
        let device = access.device.id;
        let cursor = latest_cursor(&pool, device).await.unwrap();
        let mut feed = Feed {
            access: access.clone(),
            session: hub.watch_sessions(),
            pool: pool.clone(),
            hub: hub.clone(),
            changes: hub.subscribe_completions(),
            cursor,
            pending: VecDeque::new(),
            recalls: VecDeque::new(),
            ready: true,
        };
        let message = serde_json::json!({"type":"attention","paneId":pane,"streamEpoch":Uuid::now_v7(),
            "runtimeSequence":1,"reason":"permission","turnId":"turn","requestId":"ask","timestamp":"t"})
        .to_string();
        let outcome = hub.route_agent_from_daemon(message.clone()).await;
        assert!(outcome.question_created);
        assert_eq!(outcome.completed_pane_id, None);
        let event = feed.next().await.unwrap();
        assert!(format!("{event:?}").contains("question"));
        assert!(!hub.route_agent_from_daemon(message).await.question_created);
        assert!(
            completions_after(&pool, &feed.cursor)
                .await
                .unwrap()
                .is_empty()
        );
        // In questions-only mode, a finished turn advances the cursor with `ready` while a new
        // permission request still emits `question`.
        hub.set_pane_notifications(pane, stoa_protocol::AgentNotificationMode::Questions)
            .await
            .unwrap();
        let finished =
            serde_json::json!({"type":"attention","paneId":pane,"streamEpoch":Uuid::now_v7(),
            "runtimeSequence":2,"reason":"finished","turnId":"turn-muted","timestamp":"t2"})
            .to_string();
        hub.route_agent_from_daemon(finished).await;
        let muted = feed.next().await.unwrap();
        assert!(format!("{muted:?}").contains("ready"));
        assert!(!format!("{muted:?}").contains("completion"));
        let second_question = serde_json::json!({"type":"attention","paneId":pane,"streamEpoch":Uuid::now_v7(),
            "runtimeSequence":3,"reason":"permission","turnId":"turn-2","requestId":"ask-2","timestamp":"t3"})
        .to_string();
        hub.route_agent_from_daemon(second_question).await;
        let allowed = feed.next().await.unwrap();
        assert!(format!("{allowed:?}").contains("question"));
    }

    #[tokio::test]
    async fn a_new_response_has_its_own_notification_and_replays_only_once() {
        let (pool, hub, pane) = fixture().await;
        let cursor = latest_cursor(&pool, access(&pool).await.device.id)
            .await
            .unwrap();
        let message =
            serde_json::json!({"type":"attention","paneId":pane,"streamEpoch":Uuid::now_v7(),
            "runtimeSequence":1,"reason":"response","requestId":"reply","timestamp":"t"})
            .to_string();
        assert_eq!(
            hub.route_agent_from_daemon(message.clone())
                .await
                .completed_pane_id,
            Some(pane)
        );
        assert!(
            hub.route_agent_from_daemon(message)
                .await
                .completed_pane_id
                .is_none()
        );
        let mut rows = completions_after(&pool, &cursor).await.unwrap();
        assert_eq!(rows.len(), 1);
        let completion = rows
            .pop()
            .unwrap()
            .1
            .with_content(&pool, &hub)
            .await
            .unwrap();
        assert_eq!(completion.completion_key, "response:reply");
        assert!(completion.notice.is_none());
    }

    #[tokio::test]
    async fn desktop_feed_carries_only_the_opaque_host_notice() {
        let (pool, hub, pane) = fixture().await;
        event(&pool, pane, "turn").await;
        let wire = format!("e1.1.notice.{}", URL_SAFE_NO_PAD.encode([9_u8; 56]));
        sqlx::query(
            "INSERT INTO agent_notification_contents
            (pane_id,event_key,recipient,sealed,stream_epoch,runtime_sequence)
            VALUES (?,'turn','host',?,?,1)",
        )
        .bind(pane.to_string())
        .bind(&wire)
        .bind(Uuid::now_v7().to_string())
        .execute(&pool)
        .await
        .unwrap();
        let cursor = Cursor {
            position: 0,
            read: latest_read_mark(&pool, access(&pool).await.device.id)
                .await
                .unwrap(),
        };
        let (_, completion) = completions_after(&pool, &cursor).await.unwrap().remove(0);
        let completion = completion.with_content(&pool, &hub).await.unwrap();
        let json = serde_json::to_value(&completion).unwrap();
        assert_eq!(json["notice"], wire);
        assert_eq!(json["paneId"], pane.to_string());
        assert!(json.get("title").is_none() && json.get("body").is_none());
        sqlx::query("DELETE FROM panes WHERE id=?")
            .bind(pane.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert!(completions_after(&pool, &cursor).await.unwrap().is_empty());
    }

    async fn read(pool: &SqlitePool, key: &str, at: &str) {
        sqlx::query("UPDATE notification_receipts SET read_at=? WHERE event_key=? AND NOT outcome")
            .bind(at)
            .bind(key)
            .execute(pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn recalls_each_read_event_once_in_read_order_and_resume_from_the_cursor() {
        let (pool, _, pane) = fixture().await;
        let pane = pane.to_string();
        for key in ["a", "b", "c", "d"] {
            event(&pool, pane.parse().unwrap(), key).await;
        }
        read(&pool, "a", "2026-09-07T00:00:00.000Z").await;
        // One clear reads every unread event of a Pane in the same millisecond.
        read(&pool, "c", "2026-09-07T00:00:00.001Z").await;
        read(&pool, "b", "2026-09-07T00:00:00.001Z").await;
        let start = ReadMark {
            at: "2026-01-01".into(),
            pane_id: String::new(),
            event_key: String::new(),
        };
        let recalls = reads_after(&pool, &start, access(&pool).await.device.id)
            .await
            .unwrap();
        let ids = |recalls: &[(ReadMark, Recall)]| {
            recalls
                .iter()
                .map(|(_, recall)| recall.notification_id.clone())
                .collect::<Vec<_>>()
        };
        let id = |key: &str| notification_ledger::notification_id(&pane, key);
        assert_eq!(ids(&recalls), [id("a"), id("b"), id("c")]);
        // A reconnect resumes inside that millisecond without a list of what it read.
        let cursor = Cursor {
            position: 0,
            read: recalls[1].0.clone(),
        };
        let resumed = Cursor::decode(&cursor.encode()).unwrap();
        assert_eq!(resumed, cursor);
        let mark = resumed.read;
        assert_eq!(
            ids(&reads_after(&pool, &mark, access(&pool).await.device.id)
                .await
                .unwrap()),
            [id("c")]
        );
        let mark = recalls[2].0.clone();
        assert!(
            reads_after(&pool, &mark, access(&pool).await.device.id)
                .await
                .unwrap()
                .is_empty()
        );
        read(&pool, "d", "2026-09-07T00:00:01.000Z").await;
        assert_eq!(
            ids(&reads_after(&pool, &mark, access(&pool).await.device.id)
                .await
                .unwrap()),
            [id("d")]
        );
    }

    #[tokio::test]
    async fn a_shown_event_is_recalled_once_the_person_reads_it() {
        let (pool, hub, pane) = fixture().await;
        let access = access(&pool).await;
        let device = access.device.id;
        let mut feed = Feed {
            access: access.clone(),
            session: hub.watch_sessions(),
            cursor: latest_cursor(&pool, device).await.unwrap(),
            pool: pool.clone(),
            hub: hub.clone(),
            changes: hub.subscribe_completions(),
            pending: VecDeque::new(),
            recalls: VecDeque::new(),
            ready: true,
        };
        let epoch = Uuid::now_v7();
        hub.route_agent_from_daemon(
            serde_json::json!({"type":"attention","paneId":pane,"streamEpoch":epoch,
                "runtimeSequence":1,"reason":"finished","turnId":"turn","timestamp":"t"})
            .to_string(),
        )
        .await;
        let id = notification_ledger::notification_id(&pane.to_string(), "turn");
        let shown = format!("{:?}", feed.next().await.unwrap());
        assert!(shown.contains("completion") && shown.contains(&id));
        let mut changes = hub.subscribe_completions();
        changes.borrow_and_update();
        hub.route_agent_from_daemon(
            serde_json::json!({"type":"attentionCleared","paneId":pane,"streamEpoch":epoch,
                "runtimeSequence":2})
            .to_string(),
        )
        .await;
        assert!(
            reads_after(&pool, &feed.cursor.read, device)
                .await
                .unwrap()
                .is_empty()
        );
        let bundle: String = sqlx::query_scalar("SELECT bundle_id FROM access_devices WHERE id=?")
            .bind(device.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
        notification_ledger::acknowledge(
            &mut pool.acquire().await.unwrap(),
            pane,
            bundle.parse().unwrap(),
            i64::MAX,
        )
        .await
        .unwrap();
        hub.receipts_changed(pane).await.unwrap();
        // The read wakes waiting feeds.
        assert!(changes.has_changed().unwrap());
        let recalled = format!("{:?}", feed.next().await.unwrap());
        assert!(recalled.contains("dismiss") && recalled.contains(&id));
        assert!(feed.recalls.is_empty());
        let mark = feed.cursor.read.clone();
        assert!(reads_after(&pool, &mark, device).await.unwrap().is_empty());
        // A fresh feed starts past this person's already-read personal receipts.
        let fresh = latest_cursor(&pool, device).await.unwrap();
        assert!(
            reads_after(&pool, &fresh.read, device)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rejects_invalid_or_oversized_cursors() {
        assert!(Cursor::decode("not-base64-json").is_err());
        assert!(Cursor::decode(&"x".repeat(8193)).is_err());
    }
}
