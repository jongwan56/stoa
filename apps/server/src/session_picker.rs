//! A Stoa Terminal's agent command: the Terminal Pane becomes that agent's draft, either listing
//! stored sessions for a command that resumes one it did not name, such as `claude --resume`, or
//! showing the agent starting. The session chosen or started opens in the same Pane as a draft's
//! first message does.
use crate::{AppError, AppResult, AppState, auth::authenticate_daemon, panes::PaneLocation};
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use stoa_domain::DaemonId;
use stoa_protocol::{DaemonAgentPaneCreateResponse, PaneStructure, StoredSessionPickerCreate};

pub async fn create(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<StoredSessionPickerCreate>,
) -> AppResult<Json<DaemonAgentPaneCreateResponse>> {
    authenticate_daemon(&state, daemon, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let pane_id = request.source_pane_id;
    let pane = PaneLocation::load(&mut *tx, pane_id).await?;
    if !pane.is_on(daemon) {
        return Err(AppError::NotFound);
    }
    let structure = pane.structure()?;
    let draft = PaneStructure::Work {
        source_pane_id: pane_id,
        host_preview: false,
    };
    if structure == draft {
        // A retry of a conversion that already happened carries the same sealed content; another
        // command for the Pane, such as one from a process that outlived its Terminal, does not.
        let stored: Option<String> =
            sqlx::query_scalar("SELECT sealed_content FROM panes WHERE id = ?")
                .bind(pane_id.to_string())
                .fetch_one(&mut *tx)
                .await?;
        if stored.as_deref()
            != request
                .content
                .sealed
                .as_ref()
                .map(|sealed| sealed.as_str())
        {
            return Err(AppError::Conflict(stoa_text::text!(
                "server.panes.sessionListElsewhere"
            )));
        }
        return Ok(Json(DaemonAgentPaneCreateResponse {
            daemon_id: daemon,
            pane_id,
        }));
    }
    crate::stored_agents::validate(&mut tx, daemon, &request.content).await?;
    if structure != PaneStructure::Terminal || request.content.structure != draft {
        return Err(AppError::invalid(stoa_text::text!(
            "server.panes.sessionListUnavailable"
        )));
    }
    crate::stored_agents::replace(&mut tx, pane_id, structure, &request.content, true).await?;
    sqlx::query("UPDATE tabs SET revision = revision + 1 WHERE id = ?")
        .bind(pane.tab_id()?.to_string())
        .execute(&mut *tx)
        .await?;
    crate::stored_agents::publish(&state, tx).await?;
    let _ = state
        .hub
        .send_daemon_control(
            daemon,
            stoa_protocol::DaemonServerMessage::CloseTerminal {
                request_id: uuid::Uuid::now_v7(),
                pane_id,
            },
        )
        .await;
    // The Terminal's titles are gone with it.
    state
        .hub
        .send(stoa_protocol::ServerMessage::IdentitiesChanged);
    Ok(Json(DaemonAgentPaneCreateResponse {
        daemon_id: daemon,
        pane_id,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{Request, StatusCode, header},
    };
    use stoa_domain::{PaneId, TabId, WorkspaceId};
    use stoa_protocol::{Sealed, ServerMessage, StoredPaneContent};
    use tower::ServiceExt;

    async fn terminal(pool: &sqlx::SqlitePool, daemon: DaemonId) -> PaneId {
        let workspace = WorkspaceId::new();
        let tab = TabId::new();
        let pane = PaneId::new();
        sqlx::query(
            "INSERT INTO host_key_generations
            (daemon_id,generation,removal_revision,previous_active,commitment,signature,state)
            VALUES (?,1,0,0,'fixture','fixture','active')",
        )
        .bind(daemon.to_string())
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO workspaces(id,daemon_id,position) VALUES (?, ?, 0)")
            .bind(workspace.to_string())
            .bind(daemon.to_string())
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO tabs(id,workspace_id,position,layout_json) VALUES (?, ?, 0, ?)")
            .bind(tab.to_string())
            .bind(workspace.to_string())
            .bind(serde_json::json!({"type":"leaf","paneId":pane}).to_string())
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO panes(id,tab_id,structure_json) VALUES (?, ?, ?)")
            .bind(pane.to_string())
            .bind(tab.to_string())
            .bind(r#"{"type":"terminal"}"#)
            .execute(pool)
            .await
            .unwrap();
        pane
    }

    fn request(pane: PaneId, source: PaneId) -> StoredSessionPickerCreate {
        let sealed: Sealed =
            String::from("e1.1.pane.content.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                .try_into()
                .unwrap();
        StoredSessionPickerCreate {
            operation_id: uuid::Uuid::now_v7(),
            source_pane_id: pane,
            content: StoredPaneContent {
                structure: PaneStructure::Work {
                    source_pane_id: source,
                    host_preview: false,
                },
                sealed: Some(sealed),
                session_tag: None,
                subagent_tag: None,
            },
        }
    }

    async fn post(
        app: &axum::Router,
        daemon: DaemonId,
        request: &StoredSessionPickerCreate,
    ) -> StatusCode {
        app.clone()
            .oneshot(
                Request::post(format!("/api/daemons/{daemon}/session-picker-panes"))
                    .header(header::AUTHORIZATION, "Bearer picker-daemon")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::to_vec(request).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn a_terminal_becomes_its_own_draft_once_and_closes_its_terminal() {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host_with_credential(&pool, "picker-daemon").await;
        let pane = terminal(&pool, daemon).await;
        let state = AppState::new(pool.clone(), crate::tests::harness::config());
        let mut messages = state.hub.subscribe();
        let app = crate::router(state);
        let request = request(pane, pane);
        for _ in 0..2 {
            assert_eq!(post(&app, daemon, &request).await, StatusCode::OK);
        }
        // Another command's list for the converted Pane is not a retry.
        let mut other = request.clone();
        other.content.sealed = Some(
            String::from("e1.1.pane.content.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA")
                .try_into()
                .unwrap(),
        );
        assert_eq!(post(&app, daemon, &other).await, StatusCode::CONFLICT);
        let structure: String = sqlx::query_scalar("SELECT structure_json FROM panes")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<PaneStructure>(&structure).unwrap(),
            PaneStructure::Work {
                source_pane_id: pane,
                host_preview: false
            }
        );
        assert!(
            crate::panes::terminal_panes_for_daemon(&pool, daemon)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            messages.try_recv().unwrap(),
            ServerMessage::SnapshotRequired { .. }
        ));
        assert_eq!(
            messages.try_recv().unwrap(),
            ServerMessage::IdentitiesChanged
        );
        assert!(messages.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_draft_of_another_pane_is_refused() {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host_with_credential(&pool, "picker-daemon").await;
        let pane = terminal(&pool, daemon).await;
        let app = crate::router(AppState::new(pool.clone(), crate::tests::harness::config()));
        assert_eq!(
            post(&app, daemon, &request(pane, PaneId::new())).await,
            StatusCode::BAD_REQUEST
        );
    }
}
