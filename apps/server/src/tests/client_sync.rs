//! The client control WebSocket: change batches, replay and the runtime messages clients ask for.
use axum::http::{StatusCode, header};
use futures_util::{SinkExt, StreamExt};
use stoa_domain::{GlobalSequence, PaneId, TabId, WorkspaceId};
use stoa_protocol::{
    MutationReceipt, ServerMessage, StoredBootstrap, StoredNameCommand, VersionRange,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use tower::ServiceExt;
use uuid::Uuid;

use super::harness::{
    LiveServer, WebSocket, add_host, add_host_with_credential, add_key, add_session, add_workspace,
    database, get, hello, post_json, receive_server, receive_welcome, response_json, seal,
    send_hello, stored_request,
};

#[tokio::test]
async fn two_clients_receive_the_same_snapshot_boundary_live_and_after_reconnect() {
    let pool = database().await;
    let session_token = "shared-test-session";
    let cookie = add_session(&pool, session_token).await;
    let daemon_id = add_host(&pool).await;
    add_key(&pool, daemon_id).await;
    let server = LiveServer::start(pool).await;

    let mut first = server.client(session_token).await;
    let mut second = server.client(session_token).await;
    send_hello(&mut first, GlobalSequence::default()).await;
    send_hello(&mut second, GlobalSequence::default()).await;
    receive_welcome(&mut first).await;
    receive_welcome(&mut second).await;

    let workspace_id = WorkspaceId::new();
    let mutation = stored_request(StoredNameCommand::WorkspaceCreate {
        workspace_id,
        daemon_id,
        name: Some(seal("workspace.name", "Shared")),
        tab_id: TabId::new(),
        pane_id: PaneId::new(),
    });
    let response = server
        .app()
        .oneshot(post_json(
            "/api/mutations",
            &mutation,
            Some(&server.origin),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let MutationReceipt::Applied { sequence, .. } = response_json(response).await else {
        panic!("expected the applied mutation receipt");
    };
    assert_eq!(sequence.get(), 1);
    for socket in [&mut first, &mut second] {
        assert_eq!(
            receive_server(socket).await,
            ServerMessage::SnapshotRequired { sequence }
        );
        let snapshot: StoredBootstrap = response_json(
            server
                .app()
                .oneshot(get("/api/bootstrap", Some(&cookie)))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(snapshot.sequence, sequence);
        assert_eq!(
            snapshot
                .workspaces
                .iter()
                .map(|work| work.id)
                .collect::<Vec<_>>(),
            [workspace_id]
        );
        assert_eq!(
            super::harness::open::<String>(
                snapshot.workspaces[0].name.as_ref().unwrap(),
                "workspace.name"
            ),
            "Shared"
        );
    }

    drop(first);
    let mut reconnected = server.client(session_token).await;
    send_hello(&mut reconnected, GlobalSequence::default()).await;
    receive_welcome(&mut reconnected).await;
    assert!(matches!(
        receive_server(&mut reconnected).await,
        ServerMessage::SnapshotRequired { sequence: found } if found == sequence
    ));
}

#[tokio::test]
async fn terminal_runtime_is_sealed_and_the_previous_wire_is_refused() {
    use stoa_protocol::{DaemonMessage, DaemonServerMessage};
    let pool = database().await;
    let credential = "terminal-commands-daemon";
    let daemon_id = add_host_with_credential(&pool, credential).await;
    let other_daemon = add_host(&pool).await;
    add_workspace(&pool, daemon_id, "Terminals").await;
    let cookie = super::harness::add_device(&pool, "terminal-member", &[daemon_id]).await;
    super::harness::add_device(&pool, "terminal-outsider", &[other_daemon]).await;
    sqlx::query(
        "INSERT INTO host_key_generations
        (daemon_id, generation, removal_revision, previous_active, commitment, signature, state)
        VALUES (?, 1, 0, 0, 'commitment', 'signature', 'active')",
    )
    .bind(daemon_id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let server = LiveServer::start(pool.clone()).await;

    let mut member = server.client("terminal-member").await;
    let mut outsider = server.client("terminal-outsider").await;
    for socket in [&mut member, &mut outsider] {
        socket.send(hello(GlobalSequence::default())).await.unwrap();
        receive_welcome(socket).await;
    }
    let attempt = |versions| {
        let uri = format!(
            "ws://{}/ws/daemon/{daemon_id}?runtimeId={}",
            server.address,
            Uuid::now_v7()
        );
        async move {
            let mut request = uri.into_client_request().unwrap();
            request.headers_mut().insert(
                header::AUTHORIZATION,
                format!("Bearer {credential}").parse().unwrap(),
            );
            let mut daemon = connect_async(request).await.unwrap().0;
            let hello = DaemonMessage::Hello {
                daemon_id,
                versions,
                capabilities: Vec::new(),
                platform: "linux".into(),
                version: "0.0.0".into(),
                hosts: Vec::new(),
            };
            daemon
                .send(Message::Text(serde_json::to_string(&hello).unwrap().into()))
                .await
                .unwrap();
            daemon
        }
    };
    let connect = || async move {
        let mut daemon = attempt(VersionRange::default()).await;
        let welcome = tokio::time::timeout(std::time::Duration::from_secs(2), daemon.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(
            serde_json::from_str::<DaemonServerMessage>(welcome.to_text().unwrap()).unwrap(),
            DaemonServerMessage::Welcome { .. }
        ));
        daemon
    };

    let mut previous_wire = attempt(VersionRange {
        minimum: 2,
        maximum: 2,
    })
    .await;
    let closed = tokio::time::timeout(std::time::Duration::from_secs(2), previous_wire.next())
        .await
        .expect("the previous wire must be rejected promptly");
    assert!(matches!(
        closed,
        None | Some(Err(_)) | Some(Ok(Message::Close(_)))
    ));
    assert!(
        !server
            .state
            .hub
            .daemon_statuses()
            .await
            .contains_key(&daemon_id)
    );

    let mut daemon = connect().await;
    let sealed: stoa_protocol::Sealed =
        "e1.1.runtime.terminalCommands.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            .to_owned()
            .try_into()
            .unwrap();
    let wire =
        |message: &DaemonMessage| Message::Text(serde_json::to_string(message).unwrap().into());
    daemon
        .send(wire(&DaemonMessage::SealedRuntime {
            sealed: sealed.clone(),
            bundle_id: None,
            device_id: None,
        }))
        .await
        .unwrap();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if let ServerMessage::SealedRuntime {
                daemon_id: host,
                sealed: payload,
                ..
            } = receive_server(&mut member).await
            {
                assert_eq!((host, payload), (daemon_id, sealed.clone()));
                break;
            }
        }
    })
    .await
    .unwrap();
    let bootstrap: stoa_protocol::StoredBootstrap = response_json(
        server
            .app()
            .oneshot(get("/api/bootstrap", Some(&cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert!(bootstrap.terminal_commands.is_empty());
    assert_eq!(bootstrap.sealed_runtime.len(), 1);
    assert_eq!(bootstrap.sealed_runtime[0].sealed, sealed);
    while let Ok(Some(Ok(message))) =
        tokio::time::timeout(std::time::Duration::from_millis(200), outsider.next()).await
    {
        assert!(!matches!(
            serde_json::from_str::<ServerMessage>(message.to_text().unwrap()).unwrap(),
            ServerMessage::SealedRuntime { .. }
        ));
    }
}

#[tokio::test]
async fn a_connected_daemon_updates_what_its_agent_host_update_waits_for() {
    use stoa_protocol::{
        DaemonHostKind, DaemonHostUpdate, DaemonHostVersion, DaemonHostWait, DaemonHostWaitReason,
        DaemonMessage, DaemonServerMessage,
    };
    let pool = database().await;
    let cookie = add_session(&pool, "host-versions-session").await;
    let credential = "host-versions-daemon";
    let daemon_id = add_host_with_credential(&pool, credential).await;
    let server = LiveServer::start(pool).await;
    let mut request = format!(
        "ws://{}/ws/daemon/{daemon_id}?runtimeId={}",
        server.address,
        Uuid::now_v7()
    )
    .into_client_request()
    .unwrap();
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {credential}").parse().unwrap(),
    );
    let agent_host = |waiting| DaemonHostVersion {
        kind: DaemonHostKind::Agent,
        version: Some("0.2.136".into()),
        generation: Some(15),
        target_generation: 16,
        compatible_generation: None,
        update: DaemonHostUpdate::Automatic,
        waiting,
    };
    let send = async |daemon: &mut WebSocket, message: &DaemonMessage| {
        daemon
            .send(Message::Text(
                serde_json::to_string(message).unwrap().into(),
            ))
            .await
            .unwrap();
    };
    let mut daemon = connect_async(request).await.unwrap().0;
    send(
        &mut daemon,
        &DaemonMessage::Hello {
            daemon_id,
            versions: VersionRange::default(),
            capabilities: Vec::new(),
            platform: "macos".into(),
            version: "0.2.137".into(),
            hosts: vec![agent_host(None)],
        },
    )
    .await;
    let welcome = tokio::time::timeout(std::time::Duration::from_secs(2), daemon.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        serde_json::from_str::<DaemonServerMessage>(welcome.to_text().unwrap()).unwrap(),
        DaemonServerMessage::Welcome { .. }
    ));
    let waiting = DaemonHostWait {
        reason: DaemonHostWaitReason::NotResumable,
        pane_id: Some(PaneId::new()),
        pane_count: None,
        since: 1_793_000_000,
    };
    send(
        &mut daemon,
        &DaemonMessage::HostVersions {
            hosts: vec![agent_host(Some(waiting.clone()))],
        },
    )
    .await;
    // The Server applies control messages in order; Versions shows the latest report.
    for _ in 0..50 {
        let versions: stoa_protocol::Versions = response_json(
            server
                .app()
                .oneshot(get("/api/versions", Some(&cookie)))
                .await
                .unwrap(),
        )
        .await;
        if versions.daemons[&daemon_id].hosts[0].waiting.as_ref() == Some(&waiting) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("Versions never showed what the Agent Host update waits for");
}

#[tokio::test]
async fn identity_changes_and_new_hosts_awaiting_approval_reach_a_device() {
    let pool = database().await;
    let session_token = "identity-changes-session";
    add_session(&pool, session_token).await;
    let server = LiveServer::start(pool).await;
    let hub = server.state.hub.clone();

    let mut socket = server.client(session_token).await;
    socket.send(hello(GlobalSequence::default())).await.unwrap();
    receive_welcome(&mut socket).await;
    // The Server subscribes to the hub before its Welcome, so neither can be missed.
    hub.send(ServerMessage::IdentitiesChanged);
    hub.send(ServerMessage::PendingInstallsChanged { daemon_id: None });
    let mut identities = false;
    loop {
        match receive_server(&mut socket).await {
            ServerMessage::IdentitiesChanged => identities = true,
            ServerMessage::PendingInstallsChanged { daemon_id: None } => break,
            _ => {}
        }
    }
    assert!(identities);
}

#[tokio::test]
async fn foreground_checks_replay_a_gap_and_recheck_grants_at_an_unchanged_cursor() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let cookie = add_session(&pool, "focus").await;
    let server = LiveServer::start(pool.clone()).await;
    let mut socket = server.client("focus").await;
    let workspace_id = WorkspaceId::new();
    let command = stored_request(StoredNameCommand::WorkspaceCreate {
        daemon_id: host,
        workspace_id,
        tab_id: TabId::new(),
        pane_id: PaneId::new(),
        name: None,
    });
    let response = server
        .app()
        .oneshot(post_json(
            "/api/mutations",
            &command,
            Some(&server.origin),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let MutationReceipt::Applied {
        sequence: current, ..
    } = response_json(response).await
    else {
        panic!("expected workspace creation");
    };
    send_hello(&mut socket, current).await;
    receive_welcome(&mut socket).await;
    let check = |after| {
        Message::Text(
            serde_json::to_string(&stoa_protocol::ClientMessage::Ping {
                nonce: "focus".into(),
                after_sequence: Some(after),
            })
            .unwrap()
            .into(),
        )
    };
    socket.send(check(current)).await.unwrap();
    assert!(matches!(
        receive_server(&mut socket).await,
        ServerMessage::Pong { .. }
    ));
    socket.send(check(GlobalSequence::default())).await.unwrap();
    assert!(
        matches!(receive_server(&mut socket).await,ServerMessage::SnapshotRequired{sequence} if sequence == current)
    );
    assert!(matches!(
        receive_server(&mut socket).await,
        ServerMessage::Pong { .. }
    ));
    let visible: StoredBootstrap = response_json(
        server
            .app()
            .oneshot(get("/api/bootstrap", Some(&cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(visible.workspace_index.workspace_ids, [workspace_id]);
    sqlx::query("DELETE FROM access_grants WHERE daemon_id=?")
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    socket.send(check(current)).await.unwrap();
    assert!(
        matches!(receive_server(&mut socket).await,ServerMessage::SnapshotRequired{sequence} if sequence == current)
    );
    let hidden: StoredBootstrap = response_json(
        server
            .app()
            .oneshot(get("/api/bootstrap", Some(&cookie)))
            .await
            .unwrap(),
    )
    .await;
    assert!(hidden.workspace_index.workspace_ids.is_empty());
    assert!(hidden.workspaces.is_empty());
}

/// A superseded Host loses its grants with only a key change to tell of it.
#[tokio::test]
async fn a_key_change_that_takes_a_host_away_requires_a_snapshot() {
    let pool = database().await;
    let host = add_host(&pool).await;
    add_session(&pool, "keys").await;
    let server = LiveServer::start(pool.clone()).await;
    let mut socket = server.client("keys").await;
    send_hello(&mut socket, GlobalSequence::default()).await;
    receive_welcome(&mut socket).await;
    sqlx::query("DELETE FROM access_grants WHERE daemon_id=?")
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    server.state.hub.host_keys_changed(host);
    assert!(matches!(
        receive_server(&mut socket).await,
        ServerMessage::SnapshotRequired { .. }
    ));
}

#[tokio::test]
async fn reconnecting_across_a_deleted_host_requests_a_fresh_snapshot() {
    let pool = database().await;
    let host = add_host(&pool).await;
    let keep = add_host(&pool).await;
    let credential = "reconnect-purge-secret";
    sqlx::query("UPDATE daemons SET credential_hash = ? WHERE id = ?")
        .bind(crate::crypto::token_hash(credential))
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let _session_cookie = add_session(&pool, "reconnect").await;
    add_workspace(&pool, host, "Gone").await;
    add_workspace(&pool, keep, "Kept").await;
    let before_delete = crate::state::latest_sequence(&pool).await.unwrap();
    let server = LiveServer::start(pool.clone()).await;

    let deleted = server
        .app()
        .oneshot(
            axum::http::Request::builder()
                .method(axum::http::Method::POST)
                .uri(format!("/api/daemons/{host}/credential/revoke"))
                .header(
                    axum::http::header::AUTHORIZATION,
                    format!("Bearer {credential}"),
                )
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(deleted.status(), axum::http::StatusCode::NO_CONTENT);
    let after_delete = crate::state::latest_sequence(&pool).await.unwrap();
    assert!(after_delete.get() > before_delete.get());

    // A client that was offline while the Host was deleted resumes from before the deletion.
    // Because its refreshed scope no longer includes the deleted Host, replaying a filtered batch
    // would skip the Daemon delete; the Server must require a fresh snapshot instead.
    let mut socket = server.client("reconnect").await;
    send_hello(&mut socket, before_delete).await;
    receive_welcome(&mut socket).await;
    assert!(matches!(
        receive_server(&mut socket).await,
        ServerMessage::SnapshotRequired { sequence } if sequence == after_delete
    ));
}

/// Marks the Host's key generation 1 active, so sealed runtime reports of that generation pass.
async fn activate_key_generation(pool: &sqlx::SqlitePool, host: stoa_domain::DaemonId) {
    sqlx::query(
        "INSERT INTO host_key_generations
        (daemon_id, generation, removal_revision, previous_active, commitment, signature, state)
        VALUES (?, 1, 0, 0, 'commitment', 'signature', 'active')",
    )
    .bind(host.to_string())
    .execute(pool)
    .await
    .unwrap();
}

/// Whether a sealed runtime report of `host` arrives on `socket` within a short wait.
async fn receives_sealed_runtime(socket: &mut WebSocket, host: stoa_domain::DaemonId) -> bool {
    while let Ok(Some(Ok(message))) =
        tokio::time::timeout(std::time::Duration::from_millis(300), socket.next()).await
    {
        if matches!(
            serde_json::from_str::<ServerMessage>(message.to_text().unwrap()).unwrap(),
            ServerMessage::SealedRuntime { daemon_id, .. } if daemon_id == host
        ) {
            return true;
        }
    }
    false
}

#[tokio::test]
async fn a_persons_conversation_reports_reach_only_that_persons_devices() {
    let pool = database().await;
    let host = add_host(&pool).await;
    activate_key_generation(&pool, host).await;
    add_session(&pool, "person-a").await;
    add_session(&pool, "person-b").await;
    let person_a: Uuid = sqlx::query_scalar::<_, String>(
        "SELECT bundle_id FROM access_devices WHERE token_hash = ?",
    )
    .bind(crate::crypto::token_hash("person-a"))
    .fetch_one(&pool)
    .await
    .unwrap()
    .parse()
    .unwrap();
    let server = LiveServer::start(pool.clone()).await;
    let mut own = server.client("person-a").await;
    let mut other = server.client("person-b").await;
    for socket in [&mut own, &mut other] {
        socket.send(hello(GlobalSequence::default())).await.unwrap();
        receive_welcome(socket).await;
    }
    server
        .state
        .hub
        .set_sealed_runtime(host, sealed_conversation(), Some(person_a), None)
        .await;
    assert!(receives_sealed_runtime(&mut own, host).await);
    assert!(!receives_sealed_runtime(&mut other, host).await);
}

#[tokio::test]
async fn a_conversation_report_for_one_device_reaches_only_that_device() {
    let pool = database().await;
    let host = add_host(&pool).await;
    activate_key_generation(&pool, host).await;
    add_session(&pool, "phone").await;
    let (phone, person): (String, String) =
        sqlx::query_as("SELECT id, bundle_id FROM access_devices WHERE token_hash = ?")
            .bind(crate::crypto::token_hash("phone"))
            .fetch_one(&pool)
            .await
            .unwrap();
    let (phone, person) = (
        phone.parse::<Uuid>().unwrap(),
        person.parse::<Uuid>().unwrap(),
    );
    // A second device of the same person.
    sqlx::query(
        "INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, encryption_key)
         VALUES (?, ?, 'Mac', 'device', ?, 'key')",
    )
    .bind(Uuid::now_v7().to_string())
    .bind(person.to_string())
    .bind(crate::crypto::token_hash("mac"))
    .execute(&pool)
    .await
    .unwrap();
    let server = LiveServer::start(pool.clone()).await;
    let mut on_phone = server.client("phone").await;
    let mut on_mac = server.client("mac").await;
    for socket in [&mut on_phone, &mut on_mac] {
        socket.send(hello(GlobalSequence::default())).await.unwrap();
        receive_welcome(socket).await;
    }
    server
        .state
        .hub
        .set_sealed_runtime(host, sealed_conversation(), Some(person), Some(phone))
        .await;
    assert!(receives_sealed_runtime(&mut on_phone, host).await);
    assert!(!receives_sealed_runtime(&mut on_mac, host).await);
}

fn sealed_conversation() -> stoa_protocol::Sealed {
    "e1.1.runtime.conversation.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        .to_owned()
        .try_into()
        .unwrap()
}

#[tokio::test]
async fn deleted_workspace_receipt_survives_only_for_the_submitting_device_and_client() {
    let pool = database().await;
    let daemon_id = add_host(&pool).await;
    let cookie = add_session(&pool, "delete-receipt").await;
    let other = add_session(&pool, "unrelated-receipt").await;
    let (workspace_id, _, _) = add_workspace(&pool, daemon_id, "Removed").await;
    let server = LiveServer::start(pool.clone()).await;
    add_key(&pool, daemon_id).await;
    let delete = stored_request(StoredNameCommand::WorkspaceDelete {
        workspace_id,
        summary: seal("closed.summary", "Removed"),
        contexts: Default::default(),
    });
    let response = server
        .app()
        .oneshot(post_json(
            "/api/mutations",
            &delete,
            Some(&server.origin),
            Some(&cookie),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let still_present: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM workspaces WHERE id = ?)")
            .bind(workspace_id.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!still_present);
    let path = format!("/api/mutations/{}/{}", delete.client_id, delete.mutation_id);
    let response = server
        .app()
        .oneshot(get(&path, Some(&cookie)))
        .await
        .unwrap();
    assert!(matches!(
        response_json::<Option<stoa_protocol::MutationReceipt>>(response).await,
        Some(stoa_protocol::MutationReceipt::Duplicate { .. }),
    ));
    let response = server
        .app()
        .oneshot(get(&path, Some(&other)))
        .await
        .unwrap();
    assert!(
        response_json::<Option<stoa_protocol::MutationReceipt>>(response)
            .await
            .is_none()
    );
    let wrong_client = format!("/api/mutations/{}/{}", Uuid::now_v7(), delete.mutation_id);
    let response = server
        .app()
        .oneshot(get(&wrong_client, Some(&cookie)))
        .await
        .unwrap();
    assert!(
        response_json::<Option<stoa_protocol::MutationReceipt>>(response)
            .await
            .is_none()
    );
}

#[tokio::test]
async fn personal_drafts_isolate_people_and_claim_exactly_one_revision() {
    use serde_json::{Value, json};
    let pool = database().await;
    let host = add_host(&pool).await;
    let (_, _, pane) = add_workspace(&pool, host, "drafts").await;
    sqlx::query("UPDATE panes SET structure_json=? WHERE id=?")
        .bind(json!({"type":"rootAgent","sessionBound":false}).to_string())
        .bind(pane.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let mut devices = Vec::new();
    for token in ["phone", "desktop", "other"] {
        let cookie = add_session(&pool, token).await;
        let id: String = sqlx::query_scalar("SELECT id FROM access_devices WHERE token_hash=?")
            .bind(crate::crypto::token_hash(token))
            .fetch_one(&pool)
            .await
            .unwrap();
        devices.push((cookie, id));
    }
    sqlx::query("UPDATE access_devices SET bundle_id=(SELECT bundle_id FROM access_devices WHERE id=?) WHERE id=?")
      .bind(&devices[0].1).bind(&devices[1].1).execute(&pool).await.unwrap();
    let server = LiveServer::start(pool.clone()).await;
    let enroll = |index: usize, key: &str, reset: bool| {
        let (cookie, id) = &devices[index];
        let mut req = post_json(
            "/api/access/draft-keys",
            &json!({"commitment":key,"proof":"A".repeat(43),"reset":reset,
               "offers":[{"to":devices[1].1,"sealed":"YWJj"},{"to":devices[2].1,"sealed":"ZGVm"}]}),
            Some(&server.origin),
            Some(cookie),
        );
        req.headers_mut()
            .insert("x-stoa-device", id.parse().unwrap());
        server.app().oneshot(req)
    };
    let key = "A".repeat(43);
    let wrong = "B".repeat(42) + "A";
    assert_eq!(
        enroll(0, &key, false).await.unwrap().status(),
        StatusCode::OK
    );
    let denied: Value = response_json(enroll(1, &wrong, false).await.unwrap()).await;
    assert_eq!(
        denied,
        json!({"pair":true,"orphaned":false,"offers":[{"from":devices[0].1,"sealed":"YWJj"}]})
    );
    let recipients: Vec<String> = sqlx::query_scalar("SELECT recipient FROM draft_key_offers")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(recipients, [devices[1].1.clone()]);
    assert_eq!(
        enroll(1, &wrong, true).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    for index in [1, 2] {
        assert_eq!(
            enroll(index, &key, false).await.unwrap().status(),
            StatusCode::OK
        );
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM draft_key_offers")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    let request = |index: usize, mut body: Value| {
        body["first"] = json!(false);
        body["commitment"] = json!("A".repeat(43));
        let (cookie, id) = &devices[index];
        let mut req = post_json(
            &format!("/api/panes/{pane}/personal-draft"),
            &body,
            Some(&server.origin),
            Some(cookie),
        );
        req.headers_mut()
            .insert("x-stoa-device", id.parse().unwrap());
        server.app().oneshot(req)
    };
    let part = Uuid::now_v7();
    let get_part = json!({"action":"get","id":part});
    let read = json!({"action":"read"});
    let data = "A".repeat(699092);
    let save = |revision: i64, sending: bool| json!({"action":"save","revision":revision,"operation":Uuid::now_v7(),"sealed":data,"parts":[part],"sending":sending});
    assert_eq!(
        request(0, json!({"action":"put","id":part,"data":data}))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        request(0, save(0, false)).await.unwrap().status(),
        StatusCode::OK
    );
    let peer: Value = response_json(request(1, read.clone()).await.unwrap()).await;
    assert_eq!(peer["sealed"], data);
    let file: Value = response_json(request(1, get_part.clone()).await.unwrap()).await;
    assert_eq!(file["data"], data);
    let other: Value = response_json(request(2, read.clone()).await.unwrap()).await;
    assert_eq!(other, json!({"revision":0}));
    assert_eq!(
        request(2, get_part).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let local = Uuid::now_v7();
    let reserve = json!({"action":"reserve","revision":1,"operation":local});
    assert_eq!(
        request(0, reserve.clone()).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        request(1, reserve).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(0, json!({"action":"release","revision":1,"claim":local}))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let claim = save(1, true);
    assert_eq!(
        request(0, claim.clone()).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        request(1, save(1, true)).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(1, save(2, false)).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let clear = json!({"action":"save","revision":2,"claim":claim["operation"],"operation":Uuid::now_v7(),"sending":false,"parts":[]});
    assert_eq!(request(0, clear).await.unwrap().status(), StatusCode::OK);
    let empty: Value = response_json(request(1, read.clone()).await.unwrap()).await;
    assert_eq!(empty["revision"], 3);
    assert!(empty["sealed"].is_null());
    sqlx::query("DELETE FROM access_devices WHERE id=?")
        .bind(&devices[1].1)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        !request(1, read.clone())
            .await
            .unwrap()
            .status()
            .is_success()
    );
    let blocked: Value = response_json(request(0, read).await.unwrap()).await;
    assert_eq!(blocked["refresh"], true);
    sqlx::query("DELETE FROM draft_members WHERE device_id=?")
        .bind(&devices[0].1)
        .execute(&pool)
        .await
        .unwrap();
    let orphaned: Value = response_json(enroll(0, &wrong, false).await.unwrap()).await;
    assert_eq!(orphaned, json!({"pair":true,"orphaned":true}));
    assert_eq!(
        enroll(0, &wrong, true).await.unwrap().status(),
        StatusCode::OK
    );
}
