//! Each person's conversations in the Daemon's SQLite. They are Stoa's own record: losing them
//! loses nothing of any agent session. A new conversation keeps the earlier ones as history.
use sqlx::{Row, SqlitePool};
use stoa_domain::PaneId;
use stoa_protocol::{ConversationAgent, ConversationEntry, ConversationRole, ConversationSummary};
use uuid::Uuid;

use crate::error::{DaemonError, DaemonResult};

/// Entries kept per conversation.
pub(super) const KEPT: i64 = 500;
/// Conversations kept per person; older ones leave the history whole.
pub(super) const KEPT_CONVERSATIONS: i64 = 50;
/// The longest history title, in characters.
const TITLE_CHARS: usize = 80;

fn role_name(role: ConversationRole) -> &'static str {
    match role {
        ConversationRole::User => "user",
        ConversationRole::Assistant => "assistant",
        ConversationRole::Activity => "activity",
    }
}

fn role_of(name: &str) -> ConversationRole {
    match name {
        "user" => ConversationRole::User,
        "assistant" => ConversationRole::Assistant,
        _ => ConversationRole::Activity,
    }
}

/// A UUID the log stored; anything else is a broken database.
fn stored_id(text: &str) -> DaemonResult<Uuid> {
    text.parse()
        .map_err(|error| DaemonError::Database(sqlx::Error::Decode(Box::new(error))))
}

/// The conversation the person talks in now, started when they have none.
pub(super) async fn current(pool: &SqlitePool, bundle: Uuid) -> DaemonResult<Uuid> {
    sqlx::query(
        "INSERT OR IGNORE INTO conversation_current (bundle_id, conversation_id) VALUES (?, ?)",
    )
    .bind(bundle.to_string())
    .bind(Uuid::now_v7().to_string())
    .execute(pool)
    .await?;
    let id: String =
        sqlx::query_scalar("SELECT conversation_id FROM conversation_current WHERE bundle_id = ?")
            .bind(bundle.to_string())
            .fetch_one(pool)
            .await?;
    stored_id(&id)
}

/// Adds an entry to the person's current conversation.
#[cfg(test)]
pub(super) async fn append(
    pool: &SqlitePool,
    bundle: Uuid,
    entry: &ConversationEntry,
) -> DaemonResult<()> {
    record(pool, bundle, current(pool, bundle).await?, None, entry).await
}

/// Adds an entry to `conversation`, and with a first entry the agent it chose, in one transaction,
/// and drops its entries beyond the newest `KEPT`.
pub(super) async fn record(
    pool: &SqlitePool,
    bundle: Uuid,
    conversation: Uuid,
    agent: Option<&ConversationAgent>,
    entry: &ConversationEntry,
) -> DaemonResult<()> {
    let conversation = conversation.to_string();
    let mut transaction = pool.begin().await?;
    if let Some(agent) = agent {
        sqlx::query(
            "INSERT INTO conversation_agents (conversation_id, provider, model, effort)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (conversation_id) DO UPDATE SET
                 provider = excluded.provider, model = excluded.model, effort = excluded.effort",
        )
        .bind(&conversation)
        .bind(&agent.provider)
        .bind(&agent.model)
        .bind(&agent.effort)
        .execute(&mut *transaction)
        .await?;
    }
    sqlx::query(
        "INSERT OR REPLACE INTO conversation_entries
             (bundle_id, conversation_id, id, role, text, text_text, pane_id, at_ms, spoken)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(bundle.to_string())
    .bind(&conversation)
    .bind(entry.id.to_string())
    .bind(role_name(entry.role))
    .bind(&entry.text)
    .bind(
        entry
            .text_text
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?,
    )
    .bind(entry.pane_id.map(|pane| pane.as_uuid().to_string()))
    .bind(entry.at_ms)
    .bind(entry.spoken)
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "DELETE FROM conversation_entries WHERE conversation_id = ? AND seq NOT IN (
             SELECT seq FROM conversation_entries WHERE conversation_id = ?
             ORDER BY seq DESC LIMIT ?)",
    )
    .bind(&conversation)
    .bind(&conversation)
    .bind(KEPT)
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;
    Ok(())
}

/// The current conversation's newest `limit` entries, oldest first.
#[cfg(test)]
pub(super) async fn recent(
    pool: &SqlitePool,
    bundle: Uuid,
    limit: i64,
) -> DaemonResult<Vec<ConversationEntry>> {
    recent_in(pool, current(pool, bundle).await?, limit).await
}

/// `conversation`'s newest `limit` entries, oldest first.
pub(super) async fn recent_in(
    pool: &SqlitePool,
    conversation: Uuid,
    limit: i64,
) -> DaemonResult<Vec<ConversationEntry>> {
    let rows = sqlx::query(
        "SELECT id, role, text, text_text, pane_id, at_ms, spoken FROM conversation_entries
         WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?",
    )
    .bind(conversation.to_string())
    .bind(limit)
    .fetch_all(pool)
    .await?;
    let mut entries = rows
        .into_iter()
        .map(|row| {
            Ok(ConversationEntry {
                id: stored_id(&row.get::<String, _>("id"))?,
                role: role_of(&row.get::<String, _>("role")),
                text: row.get("text"),
                text_text: row
                    .get::<Option<String>, _>("text_text")
                    .map(|said| serde_json::from_str(&said))
                    .transpose()?,
                at_ms: row.get("at_ms"),
                pane_id: row
                    .get::<Option<String>, _>("pane_id")
                    .map(|pane| stored_id(&pane).map(PaneId::from_uuid))
                    .transpose()?,
                spoken: row.get("spoken"),
            })
        })
        .collect::<DaemonResult<Vec<_>>>()?;
    entries.reverse();
    Ok(entries)
}

/// Starts a new, empty conversation on the agent of the current one, which stays in the history.
/// Only the newest `KEPT_CONVERSATIONS` stay.
pub(super) async fn start_new(pool: &SqlitePool, bundle: Uuid) -> DaemonResult<()> {
    let conversation = Uuid::now_v7().to_string();
    let bundle = bundle.to_string();
    // One transaction: another person's cleanup must not see the new agent before its
    // conversation is current.
    let mut transaction = pool.begin().await?;
    sqlx::query(
        "INSERT INTO conversation_agents (conversation_id, provider, model, effort)
         SELECT ?, provider, model, effort FROM conversation_agents
         WHERE conversation_id =
             (SELECT conversation_id FROM conversation_current WHERE bundle_id = ?)",
    )
    .bind(&conversation)
    .bind(&bundle)
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "INSERT INTO conversation_current (bundle_id, conversation_id) VALUES (?, ?)
         ON CONFLICT (bundle_id) DO UPDATE SET conversation_id = excluded.conversation_id",
    )
    .bind(&bundle)
    .bind(&conversation)
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        "DELETE FROM conversation_entries WHERE bundle_id = ? AND conversation_id NOT IN (
             SELECT conversation_id FROM conversation_entries WHERE bundle_id = ?
             GROUP BY conversation_id ORDER BY MAX(seq) DESC LIMIT ?)",
    )
    .bind(&bundle)
    .bind(&bundle)
    .bind(KEPT_CONVERSATIONS)
    .execute(&mut *transaction)
    .await?;
    // Conversations left without entries, other than someone's current one, are gone.
    sqlx::query(
        "DELETE FROM conversation_agents
         WHERE conversation_id NOT IN (SELECT conversation_id FROM conversation_entries)
           AND conversation_id NOT IN (SELECT conversation_id FROM conversation_current)",
    )
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;
    Ok(())
}

/// The agent `conversation` runs on, once it has one.
pub(super) async fn agent(
    pool: &SqlitePool,
    conversation: Uuid,
) -> DaemonResult<Option<ConversationAgent>> {
    let row = sqlx::query(
        "SELECT provider, model, effort FROM conversation_agents WHERE conversation_id = ?",
    )
    .bind(conversation.to_string())
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|row| ConversationAgent {
        provider: row.get("provider"),
        model: row.get("model"),
        effort: row.get("effort"),
    }))
}

/// Gives a conversation that has not begun the choice it inherits, as `start_new` copies one.
#[cfg(test)]
pub(super) async fn set_agent(
    pool: &SqlitePool,
    conversation: Uuid,
    agent: &ConversationAgent,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO conversation_agents (conversation_id, provider, model, effort)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (conversation_id) DO UPDATE SET
             provider = excluded.provider, model = excluded.model, effort = excluded.effort",
    )
    .bind(conversation.to_string())
    .bind(&agent.provider)
    .bind(&agent.model)
    .bind(&agent.effort)
    .execute(pool)
    .await?;
    Ok(())
}

/// Whether `conversation` has begun: it has an entry.
pub(super) async fn started(pool: &SqlitePool, conversation: Uuid) -> DaemonResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM conversation_entries WHERE conversation_id = ?)",
    )
    .bind(conversation.to_string())
    .fetch_one(pool)
    .await?)
}

/// Fails unless `conversation` is one of the person's kept conversations.
pub(super) async fn ensure_kept(
    pool: &SqlitePool,
    bundle: Uuid,
    conversation: Uuid,
) -> DaemonResult<()> {
    let known: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM conversation_entries
                        WHERE bundle_id = ? AND conversation_id = ?)",
    )
    .bind(bundle.to_string())
    .bind(conversation.to_string())
    .fetch_one(pool)
    .await?;
    if known {
        Ok(())
    } else {
        Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.assistant.conversationNotFound"
        )))
    }
}

/// Makes `conversation` the one the person talks in.
pub(super) async fn make_current(
    pool: &SqlitePool,
    bundle: Uuid,
    conversation: Uuid,
) -> DaemonResult<()> {
    sqlx::query(
        "INSERT INTO conversation_current (bundle_id, conversation_id) VALUES (?, ?)
         ON CONFLICT (bundle_id) DO UPDATE SET conversation_id = excluded.conversation_id",
    )
    .bind(bundle.to_string())
    .bind(conversation.to_string())
    .execute(pool)
    .await?;
    Ok(())
}

/// The person's conversations with entries, the latest active first.
pub(super) async fn history(
    pool: &SqlitePool,
    bundle: Uuid,
) -> DaemonResult<Vec<ConversationSummary>> {
    let rows = sqlx::query(
        "SELECT conversation_id, MAX(at_ms) AS last_at_ms,
                COALESCE(
                    (SELECT text FROM conversation_entries AS first
                     WHERE first.conversation_id = entries.conversation_id AND first.role = 'user'
                     ORDER BY first.seq LIMIT 1),
                    (SELECT text FROM conversation_entries AS first
                     WHERE first.conversation_id = entries.conversation_id
                     ORDER BY first.seq LIMIT 1)) AS title
         FROM conversation_entries AS entries WHERE bundle_id = ?
         GROUP BY conversation_id ORDER BY MAX(seq) DESC LIMIT ?",
    )
    .bind(bundle.to_string())
    .bind(KEPT_CONVERSATIONS)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| {
            Ok(ConversationSummary {
                id: stored_id(&row.get::<String, _>("conversation_id"))?,
                title: title_of(&row.get::<String, _>("title")),
                last_at_ms: row.get("last_at_ms"),
            })
        })
        .collect()
}

/// A message's first line, cut to `TITLE_CHARS`.
fn title_of(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or_default().trim();
    match line.char_indices().nth(TITLE_CHARS) {
        Some((cut, _)) => format!("{}…", line[..cut].trim_end()),
        None => line.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(role: ConversationRole, text: &str) -> ConversationEntry {
        ConversationEntry {
            id: Uuid::now_v7(),
            role,
            text: text.into(),
            text_text: None,
            at_ms: 1,
            pane_id: None,
            spoken: false,
        }
    }

    #[tokio::test]
    async fn keeps_each_persons_newest_entries_in_order() {
        let pool = crate::db::test_pool().await;
        let (me, other) = (Uuid::now_v7(), Uuid::now_v7());
        for index in 0..KEPT + 3 {
            append(
                &pool,
                me,
                &entry(ConversationRole::User, &index.to_string()),
            )
            .await
            .unwrap();
        }
        let pane = PaneId::new();
        // An activity keeps the sentence each device reads in its own language.
        let (text, said) =
            stoa_protocol::agent_text!("daemonAgents.assistant.activity.stopped", title = "araso");
        let mut activity = entry(ConversationRole::Activity, &text);
        activity.text_text = Some(said);
        activity.pane_id = Some(pane);
        append(&pool, other, &activity).await.unwrap();
        let mut said = entry(ConversationRole::Assistant, "보냈어.");
        said.spoken = true;
        append(&pool, other, &said).await.unwrap();

        let mine = recent(&pool, me, 1000).await.unwrap();
        assert_eq!(mine.len() as i64, KEPT);
        assert_eq!(mine.first().unwrap().text, "3");
        assert_eq!(mine.last().unwrap().text, (KEPT + 2).to_string());
        let last_two = recent(&pool, me, 2).await.unwrap();
        assert_eq!(
            last_two.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(),
            [(KEPT + 1).to_string(), (KEPT + 2).to_string()]
        );
        let theirs = recent(&pool, other, 10).await.unwrap();
        assert_eq!(theirs, [activity, said]);
    }

    #[tokio::test]
    async fn a_new_conversation_keeps_the_last_in_the_history_to_open_again() {
        let pool = crate::db::test_pool().await;
        let (me, other) = (Uuid::now_v7(), Uuid::now_v7());
        append(
            &pool,
            me,
            &entry(ConversationRole::Assistant, "무엇을 도와드릴까요?"),
        )
        .await
        .unwrap();
        let first_message = format!("  {}\n둘째 줄", "가".repeat(TITLE_CHARS + 5));
        append(&pool, me, &entry(ConversationRole::User, &first_message))
            .await
            .unwrap();
        append(&pool, other, &entry(ConversationRole::User, "남의 대화"))
            .await
            .unwrap();
        let first = current(&pool, me).await.unwrap();

        start_new(&pool, me).await.unwrap();
        let second = current(&pool, me).await.unwrap();
        assert_ne!(first, second);
        assert!(recent(&pool, me, 10).await.unwrap().is_empty());
        // An empty conversation is not history; the earlier one is, titled by the person.
        let history = history(&pool, me).await.unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, first);
        assert_eq!(history[0].title, format!("{}…", "가".repeat(TITLE_CHARS)));

        append(&pool, me, &entry(ConversationRole::Activity, "패널 열기"))
            .await
            .unwrap();
        assert_eq!(
            super::history(&pool, me)
                .await
                .unwrap()
                .iter()
                .map(|summary| (summary.id, summary.title.as_str()))
                .collect::<Vec<_>>(),
            [(second, "패널 열기"), (first, history[0].title.as_str())]
        );

        ensure_kept(&pool, me, first).await.unwrap();
        make_current(&pool, me, first).await.unwrap();
        assert_eq!(recent(&pool, me, 10).await.unwrap().len(), 2);
        // Another person's conversation, or one never kept, is not this person's to open.
        let theirs = current(&pool, other).await.unwrap();
        assert!(ensure_kept(&pool, me, theirs).await.is_err());
        assert!(ensure_kept(&pool, me, Uuid::now_v7()).await.is_err());
        assert_eq!(current(&pool, me).await.unwrap(), first);
    }

    #[tokio::test]
    async fn only_the_newest_conversations_stay() {
        let pool = crate::db::test_pool().await;
        let me = Uuid::now_v7();
        for index in 0..KEPT_CONVERSATIONS + 2 {
            append(
                &pool,
                me,
                &entry(ConversationRole::User, &index.to_string()),
            )
            .await
            .unwrap();
            start_new(&pool, me).await.unwrap();
        }
        let history = history(&pool, me).await.unwrap();
        assert_eq!(history.len() as i64, KEPT_CONVERSATIONS);
        assert_eq!(history[0].title, (KEPT_CONVERSATIONS + 1).to_string());
        assert_eq!(history.last().unwrap().title, "2");
    }

    #[tokio::test]
    async fn a_new_conversation_runs_on_the_agent_of_the_last_one() {
        let pool = crate::db::test_pool().await;
        let me = Uuid::now_v7();
        let first = current(&pool, me).await.unwrap();
        assert_eq!(agent(&pool, first).await.unwrap(), None);
        let claude = ConversationAgent {
            provider: "claude".into(),
            model: Some("haiku".into()),
            effort: Some("low".into()),
        };
        set_agent(&pool, first, &claude).await.unwrap();
        assert!(!started(&pool, first).await.unwrap());
        append(&pool, me, &entry(ConversationRole::User, "안녕"))
            .await
            .unwrap();
        assert!(started(&pool, first).await.unwrap());

        start_new(&pool, me).await.unwrap();
        let second = current(&pool, me).await.unwrap();
        assert_ne!(second, first);
        assert_eq!(agent(&pool, second).await.unwrap(), Some(claude.clone()));
        assert_eq!(agent(&pool, first).await.unwrap(), Some(claude.clone()));
        // A conversation left without entries goes with its agent once another one starts.
        start_new(&pool, me).await.unwrap();
        assert_eq!(agent(&pool, second).await.unwrap(), None);
        assert_eq!(agent(&pool, first).await.unwrap(), Some(claude));
    }

    #[tokio::test]
    async fn a_first_entry_and_its_agent_are_kept_together_or_not_at_all() {
        let pool = crate::db::test_pool().await;
        let me = Uuid::now_v7();
        let conversation = current(&pool, me).await.unwrap();
        let codex = ConversationAgent {
            provider: "codex".into(),
            model: None,
            effort: Some("low".into()),
        };
        sqlx::query(
            "CREATE TRIGGER refuse BEFORE INSERT ON conversation_entries
             BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        let first = entry(ConversationRole::User, "안녕");
        assert!(
            record(&pool, me, conversation, Some(&codex), &first)
                .await
                .is_err()
        );
        assert_eq!(agent(&pool, conversation).await.unwrap(), None);
        sqlx::query("DROP TRIGGER refuse")
            .execute(&pool)
            .await
            .unwrap();
        record(&pool, me, conversation, Some(&codex), &first)
            .await
            .unwrap();
        assert_eq!(agent(&pool, conversation).await.unwrap(), Some(codex));
        assert!(started(&pool, conversation).await.unwrap());
    }
}
