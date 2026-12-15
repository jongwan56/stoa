use super::*;
use crate::tests::harness::agent_pane;
use serde_json::json;

fn header(message: &AgentDaemonMessage) -> AgentDaemonHeader {
    serde_json::from_str(&serde_json::to_string(message).unwrap()).unwrap()
}

fn state(
    pane: PaneId,
    epoch: Uuid,
    sequence: u64,
    turn: &str,
    state: AgentTurnState,
) -> AgentDaemonMessage {
    AgentDaemonMessage::TurnState {
        running_since: None,
        completed_at: None,
        pane_id: pane,
        stream_epoch: epoch,
        runtime_sequence: sequence,
        turn_id: Some(turn.into()),
        state,
    }
}

#[tokio::test]
async fn obsolete_relay_cannot_overwrite_state_or_notification_content() {
    for same_runtime in [false, true] {
        let (pool, hub, daemon, pane) = agent_pane().await;
        let runtime = Uuid::now_v7();
        let (old, _old_receiver, _) = hub.register_daemon_agent(daemon, runtime).await;
        let (new, _new_receiver, _) = hub
            .register_daemon_agent(
                daemon,
                if same_runtime {
                    runtime
                } else {
                    Uuid::now_v7()
                },
            )
            .await;
        let running = state(pane, Uuid::now_v7(), 1, "new-turn", AgentTurnState::Running);
        hub.route_registered_agent(
            daemon,
            new,
            serde_json::to_string(&running).unwrap(),
            &header(&running),
            Some(&running),
            Instant::now(),
        )
        .await;
        let stale = state(
            pane,
            Uuid::now_v7(),
            99,
            "old-turn",
            AgentTurnState::Completed,
        );
        let result = hub
            .route_registered_agent(
                daemon,
                old,
                serde_json::to_string(&stale).unwrap(),
                &header(&stale),
                Some(&stale),
                Instant::now(),
            )
            .await;
        assert_eq!(result, AgentRouteOutcome::default());
        let answer: AgentDaemonMessage = serde_json::from_value(json!({
            "type":"itemUpsert","paneId":pane,"streamEpoch":Uuid::now_v7(),"runtimeSequence":100,
            "item":{"id":"old-answer","turnId":"old-turn","kind":"finalAnswer","status":"completed","text":"obsolete answer"}
        })).unwrap();
        let attention: AgentDaemonMessage = serde_json::from_value(json!({
            "type":"attention","paneId":pane,"streamEpoch":Uuid::now_v7(),"runtimeSequence":101,
            "reason":"finished","turnId":"old-turn","timestamp":"old","preview":"obsolete answer"
        }))
        .unwrap();
        for message in [answer, attention] {
            let result = hub
                .route_registered_agent(
                    daemon,
                    old,
                    serde_json::to_string(&message).unwrap(),
                    &header(&message),
                    Some(&message),
                    Instant::now(),
                )
                .await;
            assert_eq!(result, AgentRouteOutcome::default());
        }
        assert_eq!(hub.agent_statuses().await[0].state, AgentTurnState::Running);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_events")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_notification_contents")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }
}

#[tokio::test]
async fn relay_replacement_is_serialized_with_inflight_message_commit() {
    let (_pool, hub) = crate::tests::harness::hub().await;
    let daemon = DaemonId::new();
    let (old, _receiver, _) = hub.register_daemon_agent(daemon, Uuid::now_v7()).await;
    let guard = hub.current_agent_relay(daemon, old).await.unwrap();
    let replacement = tokio::spawn({
        let hub = hub.clone();
        async move { hub.register_daemon_agent(daemon, Uuid::now_v7()).await }
    });
    tokio::task::yield_now().await;
    assert!(!replacement.is_finished());
    // Other Hosts do not wait for this Host's transaction.
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        hub.register_daemon_agent(DaemonId::new(), Uuid::now_v7()),
    )
    .await
    .unwrap();
    drop(guard);
    let (new, _receiver, _) = replacement.await.unwrap();
    assert!(hub.current_agent_relay(daemon, old).await.is_none());
    assert!(hub.current_agent_relay(daemon, new).await.is_some());
}

#[tokio::test]
async fn failed_completion_does_not_advance_watermark_and_exact_replay_succeeds_once() {
    let (pool, hub, _daemon, pane) = agent_pane().await;
    let epoch = Uuid::now_v7();
    let running = state(pane, epoch, 1, "turn", AgentTurnState::Running);
    hub.route_agent_from_daemon(serde_json::to_string(&running).unwrap())
        .await;
    let (_, mut frames) = hub
        .register_agent_client(pane, Uuid::now_v7(), String::new())
        .await;
    sqlx::raw_sql("CREATE TRIGGER fail_outcome BEFORE INSERT ON agent_outcomes BEGIN SELECT RAISE(FAIL, 'injected persistence failure'); END; CREATE TRIGGER fail_completion BEFORE INSERT ON agent_completion_events BEGIN SELECT RAISE(FAIL, 'injected persistence failure'); END").execute(&pool).await.unwrap();
    let completed =
        serde_json::to_string(&state(pane, epoch, 2, "turn", AgentTurnState::Completed)).unwrap();
    let finished = json!({"type":"attention","paneId":pane,"streamEpoch":epoch,"runtimeSequence":3,
        "reason":"finished","turnId":"turn","timestamp":"t"})
    .to_string();
    for message in [&completed, &finished] {
        let failed = hub.route_agent_from_daemon(message.clone()).await;
        assert!(failed.retry_required);
        assert!(!failed.delivered);
    }
    assert!(frames.try_recv().is_err());
    assert_eq!(hub.agent_statuses().await[0].state, AgentTurnState::Running);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_outcomes")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    sqlx::raw_sql("DROP TRIGGER fail_outcome; DROP TRIGGER fail_completion")
        .execute(&pool)
        .await
        .unwrap();
    let recovered = hub.route_agent_from_daemon(completed).await;
    assert!(!recovered.retry_required);
    assert_eq!(
        hub.agent_statuses().await[0].state,
        AgentTurnState::Completed
    );
    assert_eq!(
        hub.route_agent_from_daemon(finished.clone())
            .await
            .completed_pane_id,
        Some(pane)
    );
    assert_eq!(
        hub.route_agent_from_daemon(finished)
            .await
            .completed_pane_id,
        None
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_events")
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn question_failure_retry_preserves_the_question() {
    let (pool, hub, _daemon, pane) = agent_pane().await;
    let epoch = Uuid::now_v7();
    hub.route_agent_from_daemon(
        serde_json::to_string(&state(pane, epoch, 1, "turn", AgentTurnState::Running)).unwrap(),
    )
    .await;
    sqlx::raw_sql("CREATE TRIGGER fail_question BEFORE INSERT ON agent_completion_events BEGIN SELECT RAISE(FAIL, 'injected question failure'); END").execute(&pool).await.unwrap();
    let question = json!({"type":"attention","paneId":pane,"streamEpoch":epoch,"runtimeSequence":2,
        "reason":"permission","turnId":"turn","requestId":"ask","timestamp":"t","preview":"Proceed?"})
    .to_string();
    assert!(
        hub.route_agent_from_daemon(question.clone())
            .await
            .retry_required
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_notification_contents")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    sqlx::raw_sql("DROP TRIGGER fail_question")
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        hub.route_agent_from_daemon(question.clone())
            .await
            .question_created
    );
    assert!(!hub.route_agent_from_daemon(question).await.question_created);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_notification_contents")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn old_runtime_cannot_reconnect_after_a_new_control_runtime_takes_over() {
    let (_pool, hub) = crate::tests::harness::hub().await;
    let daemon = DaemonId::new();
    let old_runtime = Uuid::now_v7();
    // Relays may precede control after a Server restart.
    let (old_relay, mut old_outbound, _) = hub
        .register_current_daemon_agent(daemon, old_runtime)
        .await
        .unwrap();
    let current_runtime = Uuid::now_v7();
    hub.register_daemon_control(
        daemon,
        current_runtime,
        None,
        DaemonConnectionStatus::Reconnecting,
    )
    .await;
    assert!(old_outbound.recv().await.is_none());
    assert!(hub.current_agent_relay(daemon, old_relay).await.is_none());
    assert!(
        hub.register_current_daemon_agent(daemon, old_runtime)
            .await
            .is_none()
    );
    assert!(
        hub.register_current_daemon_agent(daemon, current_runtime)
            .await
            .is_some()
    );
}

#[tokio::test]
async fn snapshot_commit_is_atomic_across_outcome_and_question_expiry() {
    let (pool, hub, _daemon, pane) = agent_pane().await;
    let epoch = Uuid::now_v7();
    hub.route_agent_from_daemon(
        serde_json::to_string(&state(pane, epoch, 1, "turn", AgentTurnState::Running)).unwrap(),
    )
    .await;
    assert!(
        hub.route_agent_from_daemon(
            json!({"type":"attention","paneId":pane,"streamEpoch":epoch,"runtimeSequence":2,
                "reason":"permission","turnId":"turn","requestId":"ask","timestamp":"t",
                "preview":"Question"})
            .to_string()
        )
        .await
        .question_created
    );
    sqlx::raw_sql("CREATE TRIGGER fail_expiry BEFORE UPDATE ON agent_completion_events WHEN OLD.event_key LIKE 'question:%' BEGIN SELECT RAISE(FAIL, 'injected expiry failure'); END").execute(&pool).await.unwrap();
    let message = AgentDaemonMessage::Snapshot {
        pane_id: pane, attachment_id: Uuid::now_v7(), transfer_id: Uuid::now_v7(), chunk_index: 0, chunk_count: 1,
        snapshot: Box::new(stoa_protocol::AgentRuntimeSnapshot {
                provider_state: None,
            stream_epoch: epoch, runtime_sequence: 3, turn_id: Some("turn".into()),
            state: AgentTurnState::Completed,
            items: vec![serde_json::from_value(json!({"id":"final","turnId":"turn","kind":"finalAnswer","status":"completed","text":"Final answer"})).unwrap()],
            history_complete: true, metadata: Default::default(), message_images: Vec::new(),
        }),
    };
    let text = serde_json::to_string(&message).unwrap();
    assert!(
        hub.route_agent_from_daemon(text.clone())
            .await
            .retry_required
    );
    assert_eq!(hub.agent_statuses().await[0].state, AgentTurnState::Running);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_outcomes")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM agent_notification_contents WHERE event_key = 'turn'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    sqlx::raw_sql("DROP TRIGGER fail_expiry")
        .execute(&pool)
        .await
        .unwrap();
    // The outcome and the question's expiry commit together; the Host's
    // attention, not the snapshot, notifies.
    let committed = hub.route_agent_from_daemon(text).await;
    assert!(!committed.retry_required);
    assert_eq!(committed.completed_pane_id, None);
    assert_eq!(
        hub.agent_statuses().await[0].state,
        AgentTurnState::Completed
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM agent_notification_contents WHERE event_key = 'turn'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_events WHERE read_at IS NULL AND event_key LIKE 'question:%'").fetch_one(&pool).await.unwrap(), 0);
}
