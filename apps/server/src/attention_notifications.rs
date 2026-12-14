//! the Host decides when an agent needs the user and what the notification says. Its attention, which
//! every Daemon reports, alone creates the notification events; turn outcomes only update the
//! Pane's status.
use stoa_protocol::{AgentAttentionReason, AgentDaemonMessage};

use crate::notification_ledger;

/// What a new attention event asks the delivery paths to do.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct AttentionCreated {
    pub(crate) completion: bool,
    pub(crate) question: bool,
}

fn key(
    reason: AgentAttentionReason,
    turn: Option<&str>,
    request: Option<&str>,
    timestamp: &str,
) -> Option<String> {
    Some(match reason {
        // A finished turn keeps the turn key its outcome uses, so the badge's read state follows.
        AgentAttentionReason::Finished => notification_ledger::finished_key(turn, timestamp),
        AgentAttentionReason::Response => format!("response:{}", request?),
        AgentAttentionReason::Permission => {
            notification_ledger::question_key(turn.unwrap_or_default(), request?)
        }
        AgentAttentionReason::Error => notification_ledger::error_key(turn, timestamp),
    })
}

/// Records the event an attention raises, with its preview.
pub(crate) async fn observe_on(
    connection: &mut sqlx::SqliteConnection,
    message: &AgentDaemonMessage,
) -> Result<AttentionCreated, sqlx::Error> {
    let AgentDaemonMessage::Attention {
        pane_id,
        reason,
        turn_id,
        request_id,
        timestamp,
        ..
    } = message
    else {
        return Ok(AttentionCreated::default());
    };
    let Some(key) = key(
        *reason,
        turn_id.as_deref(),
        request_id.as_deref(),
        timestamp,
    ) else {
        return Ok(AttentionCreated::default());
    };
    // A replayed request whose turn already ended must not notify again.
    let ended = *reason == AgentAttentionReason::Permission
        && notification_ledger::turn_ended(connection, *pane_id, turn_id.as_deref()).await?;
    if !notification_ledger::record(connection, *pane_id, &key, turn_id.as_deref(), ended).await? {
        return Ok(AttentionCreated::default());
    }
    if matches!(
        reason,
        AgentAttentionReason::Finished | AgentAttentionReason::Error
    ) {
        notification_ledger::finish_requests(
            connection,
            *pane_id,
            turn_id.as_deref().unwrap_or(&key),
        )
        .await?;
    }
    Ok(AttentionCreated {
        completion: *reason != AgentAttentionReason::Permission,
        question: *reason == AgentAttentionReason::Permission,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    // Event keys are stored with their events and in Android notification IDs.
    #[test]
    fn attention_keys_keep_their_stored_forms() {
        use AgentAttentionReason::{Error, Finished, Permission};
        assert_eq!(key(Finished, Some("t1"), None, "a").as_deref(), Some("t1"));
        assert_eq!(
            key(Finished, None, None, "a").as_deref(),
            Some("attention:a")
        );
        assert_eq!(
            key(Permission, Some("t1"), Some("ask"), "a").as_deref(),
            Some(r#"question:["t1","ask"]"#)
        );
        assert_eq!(
            key(Permission, None, Some("ask"), "a").as_deref(),
            Some(r#"question:["","ask"]"#)
        );
        assert_eq!(key(Permission, Some("t1"), None, "a"), None);
        assert_eq!(
            key(Error, Some("t1"), None, "a").as_deref(),
            Some(r#"error:["t1"]"#)
        );
        assert_eq!(
            key(Error, None, None, "a").as_deref(),
            Some(r#"error:["a"]"#)
        );
    }

    #[tokio::test]
    async fn questions_are_durable_deduplicated_and_cannot_be_resurrected() {
        let (pool, hub, _, pane) = crate::tests::harness::agent_pane().await;
        let epoch = Uuid::now_v7();
        let sequence = std::sync::atomic::AtomicU64::new(0);
        let send = |mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] =
                serde_json::json!(sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1);
            serde_json::to_string(&value).unwrap()
        };
        let ask = |request: &str| {
            send(
                serde_json::json!({"type":"attention","reason":"permission","turnId":"turn",
                "requestId":request,"timestamp":"t"}),
            )
        };
        let unread = || async {
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM agent_completion_events WHERE read_at IS NULL",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"turnState","turnId":"turn","state":"running"}),
        ))
        .await;
        assert!(
            hub.route_agent_from_daemon(ask("ask"))
                .await
                .question_created
        );
        assert!(
            !hub.route_agent_from_daemon(ask("ask"))
                .await
                .question_created
        );
        // An answered request closes, and a replay of it does not reopen it.
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"attentionResolved","requestId":"ask"}),
        ))
        .await;
        assert!(
            !hub.route_agent_from_daemon(ask("ask"))
                .await
                .question_created
        );
        assert_eq!(unread().await, 0);
        assert!(
            hub.route_agent_from_daemon(ask("second"))
                .await
                .question_created
        );
        // The turn that asked is still running, so its question stays open.
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"statusSnapshot","turnId":"turn","state":"running"}),
        ))
        .await;
        assert_eq!(unread().await, 1);
        // Questions never record an Agent outcome.
        let outcomes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agent_outcomes")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(outcomes, 0);
        // The turn ended: its questions close, and neither a replay nor a late request reopens one.
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"turnState","turnId":"turn","state":"completed"}),
        ))
        .await;
        assert_eq!(unread().await, 0);
        assert!(
            !hub.route_agent_from_daemon(ask("second"))
                .await
                .question_created
        );
        assert!(
            !hub.route_agent_from_daemon(ask("late"))
                .await
                .question_created
        );
        assert_eq!(unread().await, 0);
    }
}
