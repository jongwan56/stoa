use crate::{AppError, AppResult, AppState, auth::authenticate_daemon, panes::PaneLocation};
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use stoa_domain::DaemonId;
use stoa_protocol::{DaemonAgentPaneCreateResponse, PaneStructure, StoredGitPaneCreate};

pub async fn create(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<StoredGitPaneCreate>,
) -> AppResult<Json<DaemonAgentPaneCreateResponse>> {
    authenticate_daemon(&state, daemon, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let pane_id = request.source_pane_id;
    let pane = PaneLocation::load(&mut *tx, pane_id).await?;
    if !pane.is_on(daemon) {
        return Err(AppError::NotFound);
    }
    let structure = pane.structure()?;
    if structure == PaneStructure::Git {
        return Ok(Json(DaemonAgentPaneCreateResponse {
            daemon_id: daemon,
            pane_id,
        }));
    }
    crate::stored_agents::validate(&mut tx, daemon, &request.content).await?;
    let generation = request.title.parts().0;
    if structure != PaneStructure::Terminal
        || request.content.structure != PaneStructure::Git
        || request.title.parts().1 != "identity.aiTitle"
        || request.title.as_str().len() > 4096
    {
        return Err(AppError::invalid(stoa_text::text!(
            "server.panes.gitUnavailable"
        )));
    }
    crate::host_keys::require_active_generation(&mut tx, daemon, generation).await?;
    crate::stored_agents::replace(&mut tx, pane_id, structure, &request.content, true).await?;
    sqlx::query("UPDATE panes SET sealed_ai_title = ? WHERE id = ?")
        .bind(request.title.as_str())
        .bind(pane_id.to_string())
        .execute(&mut *tx)
        .await?;
    let tab = pane.tab_id()?.to_string();
    sqlx::query("UPDATE tabs SET revision = revision + 1 WHERE id = ?")
        .bind(&tab)
        .execute(&mut *tx)
        .await?;
    if let Some(name) = request.default_tab_name.as_ref() {
        if name.parts().1 != "tab.name"
            || name.parts().0 != generation
            || name.as_str().len() > 4096
        {
            return Err(AppError::invalid("invalid sealed Git Tab name"));
        }
        sqlx::query(
            "UPDATE tabs SET sealed_name = ?1, sealed_ai_title = ?2, sealed_ai_description = NULL
            WHERE id = ?3 AND (SELECT COUNT(*) FROM panes WHERE tab_id = ?3) = 1",
        )
        .bind(name.as_str())
        .bind(request.title.as_str())
        .bind(&tab)
        .execute(&mut *tx)
        .await?;
    }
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

    #[tokio::test]
    async fn conversion_copies_only_sealed_git_state_and_announces_it_once() {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host_with_credential(&pool, "git-daemon").await;
        let workspace = WorkspaceId::new();
        let tab = TabId::new();
        let pane = PaneId::new();
        sqlx::query(
            "INSERT INTO host_key_generations
            (daemon_id,generation,removal_revision,previous_active,commitment,signature,state)
            VALUES (?,1,0,0,'fixture','fixture','active')",
        )
        .bind(daemon.to_string())
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO workspaces(id,daemon_id,position) VALUES (?, ?, 0)")
            .bind(workspace.to_string())
            .bind(daemon.to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO tabs(id,workspace_id,position,layout_json) VALUES (?, ?, 0, ?)")
            .bind(tab.to_string())
            .bind(workspace.to_string())
            .bind(serde_json::json!({"type":"leaf","paneId":pane}).to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO panes(id,tab_id,structure_json) VALUES (?, ?, ?)")
            .bind(pane.to_string())
            .bind(tab.to_string())
            .bind(r#"{"type":"terminal"}"#)
            .execute(&pool)
            .await
            .unwrap();

        let state = AppState::new(pool.clone(), crate::tests::harness::config());
        let mut messages = state.hub.subscribe();
        let app = crate::router(state);
        let seal = |purpose: &str| -> Sealed {
            format!("e1.1.{purpose}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                .try_into()
                .unwrap()
        };
        let title = seal("identity.aiTitle");
        let request = StoredGitPaneCreate {
            operation_id: uuid::Uuid::now_v7(),
            source_pane_id: pane,
            content: StoredPaneContent {
                structure: PaneStructure::Git,
                sealed: Some(seal("pane.content")),
                session_tag: None,
                subagent_tag: None,
            },
            title: title.clone(),
            default_tab_name: Some(seal("tab.name")),
        };
        for _ in 0..2 {
            let result = app
                .clone()
                .oneshot(
                    Request::post(format!("/api/daemons/{daemon}/git-panes"))
                        .header(header::AUTHORIZATION, "Bearer git-daemon")
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(serde_json::to_vec(&request).unwrap()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(result.status(), StatusCode::OK);
        }
        let row: (String, String) =
            sqlx::query_as("SELECT sealed_ai_title, sealed_content FROM panes")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            row,
            (String::from(title), String::from(seal("pane.content")))
        );
        assert!(
            crate::panes::terminal_panes_for_daemon(&pool, daemon)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            crate::panes::agent_pane_ids(&pool, daemon)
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
}
