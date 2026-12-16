//! The shared Terminal and Agent relay sockets and the Pane ownership they route by.
use axum::http::{StatusCode, header};
use futures_util::{SinkExt, StreamExt};
use stoa_domain::{PaneContent, PaneId, SplitAxis};
use stoa_protocol::{StoredNameCommand, TerminalFrame, TerminalFrameKind};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use uuid::Uuid;

use super::harness::{
    LiveServer, add_host, add_host_with_credential, add_key, add_session, add_workspace, config,
    database, mutate_layout, receive_agent_relay, replace_fixture_pane, seal_pane, session_cookie,
    stored_request,
};

#[tokio::test]
async fn converted_agent_pane_keeps_daemon_ownership_for_late_terminal_frames() {
    let pool = database().await;
    let daemon_id = add_host_with_credential(&pool, "converted-fixture").await;
    add_key(&pool, daemon_id).await;
    let (_, _, pane_id) = add_workspace(&pool, daemon_id, "Converted").await;

    assert_eq!(
        crate::panes::terminal_panes_for_daemon(&pool, daemon_id)
            .await
            .unwrap(),
        vec![pane_id]
    );
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        "Bearer converted-fixture".parse().unwrap(),
    );
    let axum::Json(converted) = crate::agent_panes::create(
        axum::extract::State(crate::AppState::new(pool.clone(), config())),
        axum::extract::Path(daemon_id),
        headers,
        axum::Json(stoa_protocol::StoredAgentCreate {
            operation_id: Uuid::now_v7(),
            source_pane_id: pane_id,
            retiring_tags: Vec::new(),
            content: seal_pane(&PaneContent::RootAgent {
                provider: "codex".into(),
                provider_session_id: Some("thread-1".into()),
                origin: None,
            }),
        }),
    )
    .await
    .unwrap();
    assert_eq!(converted.pane_id, pane_id);

    assert!(
        crate::panes::terminal_panes_for_daemon(&pool, daemon_id)
            .await
            .unwrap()
            .is_empty()
    );

    assert!(crate::panes::terminal_daemon(&pool, pane_id).await.is_err());
    assert_eq!(
        crate::panes::pane_daemon(&pool, pane_id).await.unwrap(),
        daemon_id
    );
}

#[tokio::test]
async fn one_terminal_socket_multiplexes_multiple_panes() {
    let pool = database().await;
    let session_token = "terminal-multiplex-session";
    add_session(&pool, session_token).await;
    let daemon_id = add_host(&pool).await;
    let (_, tab_id, first_pane) = add_workspace(&pool, daemon_id, "Shared terminals").await;
    let second_pane = PaneId::new();
    let split = mutate_layout(
        &crate::AppState::new(pool.clone(), config()),
        stored_request(StoredNameCommand::TabSplitPane {
            tab_id,
            pane_id: first_pane,
            new_pane_id: second_pane,
            axis: SplitAxis::Horizontal,
            ratio: 5_000,
            content: seal_pane(&PaneContent::Terminal),
        }),
    )
    .await
    .unwrap();
    assert!(matches!(
        split,
        stoa_protocol::MutationReceipt::Applied { .. }
    ));

    sqlx::query(
        "INSERT INTO host_key_generations (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
         VALUES (?, 1, 'active', 0, 0, 'example', 'example')",
    )
    .bind(daemon_id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let server = LiveServer::start(pool).await;
    let state = &server.state;
    let (_relay_registration, mut daemon_frames, _) = state
        .hub
        .register_daemon_terminal(daemon_id, Uuid::now_v7())
        .await;
    let mut client = server.websocket(session_token, "/ws/terminals").await;
    let first_attachment = Uuid::now_v7();
    let second_attachment = Uuid::now_v7();
    for (pane_id, attachment_id) in [
        (first_pane, first_attachment),
        (second_pane, second_attachment),
    ] {
        let mut attach = TerminalFrame::new(TerminalFrameKind::Attach, pane_id);
        attach.attachment_id = attachment_id;
        attach.rows = 24;
        attach.cols = 80;
        attach.payload = [[0; 16].as_slice(), &1_u32.to_be_bytes()].concat();
        client
            .send(Message::Binary(attach.encode().unwrap().into()))
            .await
            .unwrap();
        let forwarded = TerminalFrame::decode(
            &tokio::time::timeout(std::time::Duration::from_secs(2), daemon_frames.recv())
                .await
                .unwrap()
                .unwrap()
                .frame,
        )
        .unwrap();
        assert_eq!(forwarded.kind, TerminalFrameKind::Attach);
        assert_eq!(forwarded.pane_id, pane_id);
        assert_eq!(forwarded.attachment_id, attachment_id);
    }

    let mut attached = TerminalFrame::new(TerminalFrameKind::Attached, second_pane);
    attached.attachment_id = second_attachment;
    attached.payload = vec![7; 16];
    let attached_bytes = attached.encode().unwrap();
    assert!(
        state
            .hub
            .route_terminal_from_daemon(attached_bytes.clone())
            .await
    );
    let received = tokio::time::timeout(std::time::Duration::from_secs(2), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(received.into_data(), attached_bytes);

    let mut input = TerminalFrame::new(TerminalFrameKind::Input, second_pane);
    input.attachment_id = second_attachment;
    input.operation_id = Uuid::now_v7();
    input.sealed = true;
    input.payload = vec![0; 32];
    client
        .send(Message::Binary(input.encode().unwrap().into()))
        .await
        .unwrap();
    let forwarded = TerminalFrame::decode(
        &tokio::time::timeout(std::time::Duration::from_secs(2), daemon_frames.recv())
            .await
            .unwrap()
            .unwrap()
            .frame,
    )
    .unwrap();
    assert_eq!(forwarded.kind, TerminalFrameKind::Input);
    assert_eq!(forwarded.pane_id, second_pane);

    // Closing one Terminal Pane drops only its attachment and tolerates late client frames;
    // the shared socket and the remaining Pane stay open.
    state
        .hub
        .close_terminal_clients(&std::collections::HashSet::from([first_pane]))
        .await;
    let mut stale_input = TerminalFrame::new(TerminalFrameKind::Input, first_pane);
    stale_input.attachment_id = first_attachment;
    stale_input.operation_id = Uuid::now_v7();
    stale_input.sealed = true;
    stale_input.payload = vec![0; 32];
    client
        .send(Message::Binary(stale_input.encode().unwrap().into()))
        .await
        .unwrap();

    let mut second_output = TerminalFrame::new(TerminalFrameKind::Output, second_pane);
    second_output.attachment_id = second_attachment;
    second_output.sealed = true;
    second_output.payload = vec![0; 32];
    let second_output_bytes = second_output.encode().unwrap();
    assert!(
        state
            .hub
            .route_terminal_from_daemon(second_output_bytes.clone())
            .await
    );
    let received = tokio::time::timeout(std::time::Duration::from_secs(2), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(received.into_data(), second_output_bytes);

    // Replacing the Daemon's terminal relay still disconnects clients attached to that Daemon.
    state
        .hub
        .disconnect_terminal_clients(&std::collections::HashSet::from([second_pane]))
        .await;
    let ended = tokio::time::timeout(std::time::Duration::from_secs(2), client.next())
        .await
        .unwrap();
    assert!(matches!(ended, None | Some(Ok(Message::Close(_)))));
}

#[tokio::test]
async fn one_agent_socket_isolates_attachments_and_reuses_the_connection() {
    use stoa_protocol::{AgentClientMessage, AgentDaemonMessage, AgentRelayMessage};
    let pool = database().await;
    let session_token = "agent-multiplex-session";
    add_session(&pool, session_token).await;
    let daemon_id = add_host(&pool).await;
    let (_, tab_id, first_pane) = add_workspace(&pool, daemon_id, "Shared agents").await;
    let second_pane = PaneId::new();
    let split = mutate_layout(
        &crate::AppState::new(pool.clone(), config()),
        stored_request(StoredNameCommand::TabSplitPane {
            tab_id,
            pane_id: first_pane,
            new_pane_id: second_pane,
            axis: SplitAxis::Horizontal,
            ratio: 5_000,
            content: seal_pane(&PaneContent::Terminal),
        }),
    )
    .await
    .unwrap();
    assert!(matches!(
        split,
        stoa_protocol::MutationReceipt::Applied { .. }
    ));
    for pane_id in [first_pane, second_pane] {
        replace_fixture_pane(
            &pool,
            pane_id,
            PaneContent::RootAgent {
                provider: "codex".into(),
                provider_session_id: Some(format!("test-{pane_id}")),
                origin: None,
            },
        )
        .await;
    }
    sqlx::query(
        "INSERT INTO host_key_generations (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
         VALUES (?, 1, 'active', 0, 0, 'example', 'example')",
    )
    .bind(daemon_id.to_string()).execute(&pool).await.unwrap();
    let server = LiveServer::start(pool).await;
    let state = &server.state;
    let (address, origin) = (server.address, server.origin.as_str());
    for (request_origin, token, expected) in [
        ("http://untrusted", session_token, StatusCode::FORBIDDEN),
        (origin, "invalid-session", StatusCode::UNAUTHORIZED),
    ] {
        let mut request = format!(
            "ws://{address}/ws/agents?protocol={}",
            super::harness::TEST_PROTOCOL
        )
        .into_client_request()
        .unwrap();
        request
            .headers_mut()
            .insert(header::ORIGIN, request_origin.parse().unwrap());
        request
            .headers_mut()
            .insert(header::COOKIE, session_cookie(token).parse().unwrap());
        let error = connect_async(request).await.unwrap_err();
        let tokio_tungstenite::tungstenite::Error::Http(response) = error else {
            panic!("expected rejected upgrade");
        };
        assert_eq!(response.status(), expected);
    }
    let mut client = server.websocket(session_token, "/ws/agents").await;
    // During a Server restart the Web can reconnect before the Daemon's Agent relay.
    let early = Uuid::now_v7();
    let attach_request = |pane_id, attachment_id| stoa_protocol::AgentWireClient::Attach {
        pane_id,
        attachment_id,
        client_salt: "AAAAAAAAAAAAAAAAAAAAAA".into(),
        g: Some(1),
        share: None,
        language: None,
    };
    let attempt = attach_request(first_pane, early);
    client
        .send(Message::Text(
            serde_json::to_string(&attempt).unwrap().into(),
        ))
        .await
        .unwrap();
    assert_eq!(
        receive_agent_relay(&mut client).await,
        AgentRelayMessage::Closed {
            pane_id: first_pane,
            attachment_id: early,
        }
    );
    let (_, mut daemon_messages, _) = state
        .hub
        .register_daemon_agent(daemon_id, Uuid::now_v7())
        .await;

    let a = Uuid::now_v7();
    let b = Uuid::now_v7();
    let c = Uuid::now_v7();
    for (pane_id, attachment_id) in [(first_pane, a), (second_pane, b), (first_pane, c)] {
        let attach = attach_request(pane_id, attachment_id);
        client
            .send(Message::Text(
                serde_json::to_string(&attach).unwrap().into(),
            ))
            .await
            .unwrap();
        let text = tokio::time::timeout(std::time::Duration::from_secs(2), daemon_messages.recv())
            .await
            .unwrap()
            .unwrap()
            .frame;
        assert_eq!(
            serde_json::from_str::<stoa_protocol::AgentWireClient>(&text).unwrap(),
            in_english(attach)
        );
    }
    let snapshot = AgentDaemonMessage::Snapshot {
        pane_id: first_pane,
        attachment_id: a,
        transfer_id: Uuid::now_v7(),
        chunk_index: 0,
        chunk_count: 1,
        snapshot: Box::new(stoa_protocol::AgentRuntimeSnapshot {
            provider_state: None,
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 1,
            turn_id: None,
            state: stoa_protocol::AgentTurnState::Idle,
            items: vec![],
            history_complete: true,
            metadata: Default::default(),
            message_images: Vec::new(),
        }),
    };
    let snapshot_text = serde_json::to_string(&snapshot).unwrap();
    state
        .hub
        .route_agent_from_daemon(snapshot_text.clone())
        .await;
    assert_eq!(
        receive_agent_relay(&mut client).await,
        AgentRelayMessage::Event {
            pane_id: first_pane,
            attachment_id: a,
            text: snapshot_text.clone()
        }
    );
    let timing = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if let Some(event) = stoa_telemetry::testing::events().into_iter().find(|event| {
                event.name == "server.agent_attach" && event.trace == Some(a.as_u128())
            }) {
                break event;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(timing.strings["result"], "snapshot");
    assert_eq!(timing.numbers["bytes"], snapshot_text.len() as f64);
    assert_eq!(timing.numbers["chunks"], 1.0);
    assert!(timing.numbers.contains_key("relayMs"));
    assert!(timing.numbers.contains_key("ingressMs"));
    let command = stoa_protocol::AgentWireClient::Command {
        pane_id: second_pane,
        attachment_id: b,
        operation_id: Some(Uuid::now_v7()),
        sequence: Some("2".into()),
        sealed: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
    };
    client
        .send(Message::Text(
            serde_json::to_string(&command).unwrap().into(),
        ))
        .await
        .unwrap();
    let text = tokio::time::timeout(std::time::Duration::from_secs(2), daemon_messages.recv())
        .await
        .unwrap()
        .unwrap()
        .frame;
    assert_eq!(
        serde_json::from_str::<stoa_protocol::AgentWireClient>(&text).unwrap(),
        command
    );
    // Events this Server does not model (older or newer Daemons) are still relayed.
    let unmodeled = serde_json::json!({
        "type": "subagentsUpdated",
        "paneId": second_pane,
        "streamEpoch": Uuid::now_v7(),
        "runtimeSequence": 2,
        "subagents": [{ "id": "legacy", "removedField": true }]
    })
    .to_string();
    assert!(
        state
            .hub
            .route_agent_from_daemon(unmodeled.clone())
            .await
            .delivered
    );
    assert_eq!(
        receive_agent_relay(&mut client).await,
        AgentRelayMessage::Event {
            pane_id: second_pane,
            attachment_id: b,
            text: unmodeled
        }
    );
    let broadcast = AgentDaemonMessage::Error {
        pane_id: first_pane,
        attachment_id: None,
        code: "test".into(),
        message: "broadcast".into(),
        message_text: None,
    };
    assert!(
        state
            .hub
            .route_agent_from_daemon(serde_json::to_string(&broadcast).unwrap())
            .await
            .delivered
    );
    let mut recipients = std::collections::HashSet::new();
    for _ in 0..2 {
        let message = receive_agent_relay(&mut client).await;
        let AgentRelayMessage::Event {
            pane_id,
            attachment_id,
            text,
        } = message
        else {
            panic!("expected event");
        };
        assert_eq!(pane_id, first_pane);
        assert_eq!(text, serde_json::to_string(&broadcast).unwrap());
        recipients.insert(attachment_id);
    }
    assert_eq!(recipients, std::collections::HashSet::from([a, c]));

    let detach = AgentClientMessage::Detach {
        pane_id: first_pane,
        attachment_id: a,
    };
    client
        .send(Message::Text(
            serde_json::to_string(&detach).unwrap().into(),
        ))
        .await
        .unwrap();
    let text = tokio::time::timeout(std::time::Duration::from_secs(2), daemon_messages.recv())
        .await
        .unwrap()
        .unwrap()
        .frame;
    assert_eq!(
        serde_json::from_str::<AgentClientMessage>(&text).unwrap(),
        detach
    );
    state
        .hub
        .disconnect_agent_clients(&std::collections::HashSet::from([first_pane]))
        .await;
    assert_eq!(
        receive_agent_relay(&mut client).await,
        AgentRelayMessage::Closed {
            pane_id: first_pane,
            attachment_id: c
        }
    );

    // The second Pane still streams, and a new attachment can use this same socket.
    let event = AgentDaemonMessage::Error {
        pane_id: second_pane,
        attachment_id: Some(b),
        code: "test".into(),
        message: "still connected".into(),
        message_text: None,
    };
    let mut event_value = serde_json::to_value(&event).unwrap();
    event_value["futureField"] = serde_json::json!({"preserved": true});
    let event_text = event_value.to_string();
    state.hub.route_agent_from_daemon(event_text.clone()).await;
    assert_eq!(
        receive_agent_relay(&mut client).await,
        AgentRelayMessage::Event {
            pane_id: second_pane,
            attachment_id: b,
            text: event_text.clone()
        }
    );
    let attach = stoa_protocol::AgentWireClient::Attach {
        pane_id: first_pane,
        attachment_id: a,
        client_salt: "AAAAAAAAAAAAAAAAAAAAAA".into(),
        g: Some(1),
        share: None,
        language: None,
    };
    client
        .send(Message::Text(
            serde_json::to_string(&attach).unwrap().into(),
        ))
        .await
        .unwrap();
    let forwarded = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let text = daemon_messages.recv().await.unwrap().frame;
            let wire: stoa_protocol::AgentWireClient = serde_json::from_str(&text).unwrap();
            if matches!(wire, stoa_protocol::AgentWireClient::Attach { .. }) {
                break wire;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(forwarded, in_english(attach));

    // Unregistering the device also prevents adding attachments on an already-open connection.
    let attach = stoa_protocol::AgentWireClient::Attach {
        pane_id: first_pane,
        attachment_id: Uuid::now_v7(),
        client_salt: "AAAAAAAAAAAAAAAAAAAAAA".into(),
        g: Some(1),
        share: None,
        language: None,
    };
    sqlx::query("DELETE FROM access_devices")
        .execute(&state.pool)
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::to_string(&attach).unwrap().into(),
        ))
        .await
        .unwrap();
    let end = tokio::time::timeout(std::time::Duration::from_secs(2), client.next())
        .await
        .unwrap();
    assert!(!matches!(end, Some(Ok(Message::Text(_)))));
    // Socket cleanup must remove the remaining registrations.
    for _ in 0..20 {
        if state
            .hub
            .agent_client_attaches(&std::collections::HashSet::from([first_pane, second_pane]))
            .await
            .is_empty()
        {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        state
            .hub
            .agent_client_attaches(&std::collections::HashSet::from([first_pane, second_pane]))
            .await
            .is_empty()
    );
}

#[tokio::test]
async fn sealed_agent_relay_updates_questions_and_completion_times_without_an_attachment() {
    use serde_json::json;
    use stoa_protocol::{DaemonConnectionStatus, ServerMessage};

    let pool = database().await;
    let credential = "question-status-fixture";
    let daemon_id = add_host_with_credential(&pool, credential).await;
    add_key(&pool, daemon_id).await;
    let (_, _, pane_id) = add_workspace(&pool, daemon_id, "Questions").await;
    replace_fixture_pane(
        &pool,
        pane_id,
        PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: Some("question-thread".into()),
            origin: None,
        },
    )
    .await;
    let server = LiveServer::start(pool).await;
    let hub = &server.state.hub;
    let runtime_id = Uuid::now_v7();
    let (_, _control, _) = hub
        .register_daemon_control_with(
            daemon_id,
            runtime_id,
            DaemonConnectionStatus::Online,
            crate::hub::DaemonCapabilities::default(),
        )
        .await;
    let mut changes = hub.subscribe();
    let mut request = format!(
        "ws://{}/ws/daemon/{daemon_id}/agent?runtimeId={runtime_id}",
        server.address
    )
    .into_client_request()
    .unwrap();
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {credential}").parse().unwrap(),
    );
    let (mut daemon, response) = connect_async(request).await.unwrap();
    assert_eq!(response.headers()["stoa-agent-pending-question"], "1");
    let epoch = Uuid::now_v7();
    assert_eq!(response.headers()["stoa-agent-completed-at"], "1");
    assert_eq!(response.headers()["stoa-agent-running-since"], "1");
    let at = 1_796_119_217_123_i64;
    for (sequence, kind, turn, state, since, time) in [
        (1, "statusSnapshot", "active", "running", Some(123), None),
        (2, "statusSnapshot", "active", "running", None, None),
        // A legacy live frame had no time. The next snapshot supplies it for the same outcome.
        (3, "turnState", "active", "completed", None, None),
        (4, "statusSnapshot", "active", "completed", None, Some(at)),
        (5, "turnState", "next", "completed", None, Some(at + 1)),
    ] {
        let sealed = super::harness::seal(&format!("runtime.{kind}"), json!({"opaque": true}));
        let mut snapshot = json!({
            "type":kind, "paneId":pane_id, "streamEpoch":epoch,
            "runtimeSequence":sequence.to_string(), "turnId":turn, "state":state, "sealed":sealed
        });
        if sequence == 1 {
            snapshot["runningSince"] = json!(100);
        }
        if let Some(since) = since {
            snapshot["pendingQuestion"] = json!({"since": since});
        }
        if let Some(time) = time {
            snapshot["completedAt"] = json!(time);
        }
        daemon
            .send(Message::Text(snapshot.to_string().into()))
            .await
            .unwrap();
        let status = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let ServerMessage::AgentStatus { status } = changes.recv().await.unwrap()
                    && status.pane_id == pane_id
                {
                    break status;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(status.pending_question, since.is_some());
        assert_eq!(status.pending_question_since, since);
        assert_eq!(status.running_since, (state == "running").then_some(100));
        assert_eq!(status.completed_at, time);
    }
}

/// `attach` as the Server forwards it from a page that names no language: in English.
fn in_english(mut attach: stoa_protocol::AgentWireClient) -> stoa_protocol::AgentWireClient {
    let stoa_protocol::AgentWireClient::Attach { language, .. } = &mut attach else {
        panic!("not an attach");
    };
    *language = Some("en".into());
    attach
}
