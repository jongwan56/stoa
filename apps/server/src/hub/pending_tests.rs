use super::*;
use std::time::Duration;

async fn connected(hub: &Hub, daemon: DaemonId) -> (Uuid, mpsc::Receiver<DaemonServerMessage>) {
    let (registration, commands, _) = hub
        .register_daemon_control_with(
            daemon,
            Uuid::now_v7(),
            DaemonConnectionStatus::Online,
            DaemonCapabilities {
                agent_direct: Some(43210),
                ..DaemonCapabilities::default()
            },
        )
        .await;
    hub.mark_daemon_ready(daemon, registration, 0).await;
    (registration, commands)
}

/// Every caller's own result for "no answer because the connection closed".
#[derive(Debug, PartialEq)]
enum Outcome {
    Message(String),
    Refused,
}

fn ensure(pane_id: PaneId) -> (Uuid, DaemonServerMessage) {
    let request_id = Uuid::now_v7();
    (
        request_id,
        DaemonServerMessage::EnsureStoredTerminal {
            request_id,
            pane_id,
            source_pane_id: None,
            recovery_cwd: None,
            rows: 24,
            cols: 80,
        },
    )
}

fn spawn_requests(hub: &Hub, daemon: DaemonId) -> Vec<tokio::task::JoinHandle<Outcome>> {
    let mut tasks = Vec::new();
    let copy = hub.clone();
    tasks.push(tokio::spawn(async move {
        if copy
            .authorize_agent_route(daemon, "ticket".into(), u64::MAX, "https://o".into())
            .await
            .is_some()
        {
            Outcome::Message("authorized".into())
        } else {
            Outcome::Refused
        }
    }));
    let copy = hub.clone();
    tasks.push(tokio::spawn(async move {
        let (request_id, message) = ensure(PaneId::new());
        if copy.ensure_terminal(daemon, request_id, message).await {
            Outcome::Message("ready".into())
        } else {
            Outcome::Refused
        }
    }));
    let copy = hub.clone();
    tasks.push(tokio::spawn(async move {
        Outcome::Message(
            stoa_text::scope(
                stoa_text::Language::Ko,
                copy.preview_state(
                    daemon,
                    Uuid::now_v7(),
                    stoa_protocol::PreviewStateAction::GetCookies,
                ),
            )
            .await
            .map(|_| "answered".to_owned())
            .unwrap_or_else(|error| error),
        )
    }));
    let copy = hub.clone();
    tasks.push(tokio::spawn(async move {
        match copy
            .deliver_job_hook(
                daemon,
                "hook-1".into(),
                "POST".into(),
                std::collections::BTreeMap::new(),
                String::new(),
                "https://stoa.example/api/hooks/x/hook-1".into(),
            )
            .await
        {
            Ok(_) => Outcome::Message("delivered".into()),
            Err(JobHookFailure::Disconnected) => Outcome::Refused,
            Err(_) => Outcome::Message("unavailable".into()),
        }
    }));
    tasks
}

async fn commands_for(commands: &mut mpsc::Receiver<DaemonServerMessage>, count: usize) {
    for _ in 0..count {
        tokio::time::timeout(Duration::from_secs(2), commands.recv())
            .await
            .expect("request reached the Daemon")
            .expect("connection open");
    }
}

#[tokio::test]
async fn requests_fail_as_soon_as_the_connection_that_carried_them_closes() {
    let (_pool, hub) = crate::tests::harness::hub().await;
    let daemon = DaemonId::new();
    let (registration, mut commands) = connected(&hub, daemon).await;
    let tasks = spawn_requests(&hub, daemon);
    commands_for(&mut commands, tasks.len()).await;

    hub.unregister_daemon_control(daemon, registration).await;
    let mut outcomes = Vec::new();
    for task in tasks {
        outcomes.push(
            tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .expect("the caller waited out its time limit")
                .unwrap(),
        );
    }
    assert_eq!(
        outcomes,
        [
            Outcome::Refused,
            Outcome::Refused,
            Outcome::Message("Host의 미리보기 상태에 연결할 수 없습니다.".into()),
            Outcome::Refused,
        ]
    );
    // Nothing waits any more, so a reconnected Host is not reported busy.
    assert!(hub.agent_route_answers.read().await.is_empty());
    assert!(hub.terminal_ensures.read().await.is_empty());
    assert!(hub.preview_state_results.read().await.is_empty());
    assert!(hub.job_hook_results.read().await.is_empty());
}

#[tokio::test]
async fn terminal_ensures_accept_answers_only_from_the_asked_daemon() {
    let (_pool, hub) = crate::tests::harness::hub().await;
    let daemon = DaemonId::new();
    let (_, mut commands) = connected(&hub, daemon).await;
    let (request_id, message) = ensure(PaneId::new());
    let copy = hub.clone();
    let waiting =
        tokio::spawn(async move { copy.ensure_terminal(daemon, request_id, message).await });
    assert!(matches!(
        commands.recv().await,
        Some(DaemonServerMessage::EnsureStoredTerminal { .. })
    ));
    hub.resolve_terminal_ensure(DaemonId::new(), request_id, true)
        .await;
    assert_eq!(hub.terminal_ensures.read().await.len(), 1);
    hub.resolve_terminal_ensure(daemon, request_id, true).await;
    assert!(waiting.await.unwrap());
}

#[tokio::test]
async fn a_superseded_connection_closing_leaves_requests_sent_over_its_successor() {
    let (_pool, hub) = crate::tests::harness::hub().await;
    let daemon = DaemonId::new();
    let (old, _old_commands) = connected(&hub, daemon).await;
    let (_, mut commands) = connected(&hub, daemon).await;
    let (request_id, message) = ensure(PaneId::new());
    let copy = hub.clone();
    let waiting =
        tokio::spawn(async move { copy.ensure_terminal(daemon, request_id, message).await });
    assert!(matches!(
        commands.recv().await,
        Some(DaemonServerMessage::EnsureStoredTerminal { .. })
    ));
    hub.unregister_daemon_control(daemon, old).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!waiting.is_finished());
    hub.resolve_terminal_ensure(daemon, request_id, true).await;
    assert!(waiting.await.unwrap());
}
