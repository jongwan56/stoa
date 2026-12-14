use std::collections::BTreeMap;

use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use stoa_domain::{ClientId, DaemonId, MutationId, PaneId, TabId, WorkspaceId};
use stoa_protocol::{
    AgentForkPlacement, AgentPaneNotificationsUpdate, DaemonAgentForkCreateResponse,
    DaemonAgentPaneCreateResponse, DaemonAgentPanePlacement, DaemonPaneCloseResponse,
    DaemonRootAgentPaneOpenResponse, DaemonSubagentProjectionCreateResponse, MutationRequest,
};

use crate::{
    AppState,
    auth::authenticate_daemon,
    error::{AppError, AppResult},
    metadata::daemon_identities,
    panes::PaneLocation,
};

async fn scoped_pane(
    db: &mut sqlx::SqliteConnection,
    daemon: DaemonId,
    id: PaneId,
) -> AppResult<(TabId, stoa_protocol::PaneStructure)> {
    use sqlx::Row;
    let row = sqlx::query(
        "SELECT p.tab_id, p.structure_json FROM panes p JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id WHERE p.id = ? AND w.daemon_id = ?",
    )
    .bind(id.to_string())
    .bind(daemon.to_string())
    .fetch_optional(db)
    .await?
    .ok_or(AppError::NotFound)?;
    let tab = row
        .try_get::<String, _>("tab_id")?
        .parse()
        .map_err(|_| AppError::internal("invalid stored Tab ID"))?;
    let structure = serde_json::from_str(row.try_get("structure_json")?)
        .map_err(|_| AppError::internal("invalid stored Pane structure"))?;
    Ok((tab, structure))
}

pub async fn create(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredAgentCreate>,
) -> AppResult<Json<DaemonAgentPaneCreateResponse>> {
    use stoa_protocol::PaneStructure;
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::stored_agents::validate(&mut tx, daemon_id, &request.content).await?;
    crate::stored_agents::link_retiring_tags(
        &mut tx,
        daemon_id,
        &request.content,
        &request.retiring_tags,
    )
    .await?;
    if !matches!(request.content.structure, PaneStructure::RootAgent { .. }) {
        return Err(AppError::invalid("expected sealed Root Agent"));
    }
    let pane_id = request.source_pane_id;
    if let Some(existing) =
        crate::stored_agents::existing(&mut tx, daemon_id, &request.content).await?
    {
        return Ok(Json(DaemonAgentPaneCreateResponse {
            daemon_id,
            pane_id: existing,
        }));
    }
    let (tab, structure) = scoped_pane(&mut tx, daemon_id, pane_id).await?;
    if structure == request.content.structure {
        return Ok(Json(DaemonAgentPaneCreateResponse { daemon_id, pane_id }));
    }
    if !matches!(
        structure,
        PaneStructure::Terminal | PaneStructure::Work { .. }
    ) {
        return Err(AppError::invalid("Pane cannot become an Agent"));
    }
    crate::stored_agents::replace(&mut tx, pane_id, structure, &request.content, true).await?;
    sqlx::query("UPDATE tabs SET revision = revision + 1 WHERE id = ?")
        .bind(tab.to_string())
        .execute(&mut *tx)
        .await?;
    crate::stored_agents::publish(&state, tx).await?;
    if structure == PaneStructure::Terminal {
        let _ = state
            .hub
            .send_daemon_control(
                daemon_id,
                stoa_protocol::DaemonServerMessage::CloseTerminal {
                    request_id: uuid::Uuid::now_v7(),
                    pane_id,
                },
            )
            .await;
    }
    state
        .hub
        .send(stoa_protocol::ServerMessage::IdentitiesChanged);
    Ok(Json(DaemonAgentPaneCreateResponse { daemon_id, pane_id }))
}

pub async fn bind_session(
    State(state): State<AppState>,
    Path((daemon_id, pane_id)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredAgentBind>,
) -> AppResult<Json<()>> {
    use stoa_protocol::PaneStructure;
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::stored_agents::validate(&mut tx, daemon_id, &request.content).await?;
    crate::stored_agents::link_retiring_tags(
        &mut tx,
        daemon_id,
        &request.content,
        &request.retiring_tags,
    )
    .await?;
    if request.content.structure
        != (PaneStructure::RootAgent {
            session_bound: true,
        })
    {
        return Err(AppError::invalid("expected bound Agent session"));
    }
    if let Some(existing) =
        crate::stored_agents::existing(&mut tx, daemon_id, &request.content).await?
    {
        return if existing == pane_id {
            Ok(Json(()))
        } else {
            Err(AppError::Conflict(
                "Another Pane already shows this agent session".into(),
            ))
        };
    }
    let (tab, structure) = scoped_pane(&mut tx, daemon_id, pane_id).await?;
    if structure
        != (PaneStructure::RootAgent {
            session_bound: false,
        })
    {
        return Err(AppError::Conflict("Agent session is already bound".into()));
    }
    crate::stored_agents::replace(&mut tx, pane_id, structure, &request.content, false).await?;
    sqlx::query("UPDATE tabs SET revision = revision + 1 WHERE id = ?")
        .bind(tab.to_string())
        .execute(&mut *tx)
        .await?;
    crate::stored_agents::publish(&state, tx).await?;
    Ok(Json(()))
}

pub async fn create_projection(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredSubagentCreate>,
) -> AppResult<Json<DaemonSubagentProjectionCreateResponse>> {
    use stoa_protocol::PaneStructure;
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::stored_agents::validate(&mut tx, daemon_id, &request.content).await?;
    crate::stored_agents::link_retiring_tags(
        &mut tx,
        daemon_id,
        &request.content,
        &request.retiring_tags,
    )
    .await?;
    if request.content.structure
        != (PaneStructure::SubagentProjection {
            parent_pane_id: request.parent_pane_id,
        })
    {
        return Err(AppError::invalid("invalid sealed Subagent projection"));
    }
    let (tab, parent) = scoped_pane(&mut tx, daemon_id, request.parent_pane_id).await?;
    if !matches!(parent, PaneStructure::RootAgent { .. }) {
        return Err(AppError::invalid("Subagent parent is not a Root Agent"));
    }
    if let Some(existing) =
        crate::stored_agents::existing(&mut tx, daemon_id, &request.content).await?
    {
        return Ok(Json(DaemonSubagentProjectionCreateResponse {
            pane_id: existing,
        }));
    }
    crate::stored_agents::split(
        &mut tx,
        daemon_id,
        tab,
        request.parent_pane_id,
        request.pane_id,
        request.content,
        stoa_domain::SplitAxis::Horizontal,
    )
    .await?;
    crate::stored_agents::publish(&state, tx).await?;
    Ok(Json(DaemonSubagentProjectionCreateResponse {
        pane_id: request.pane_id,
    }))
}

pub async fn create_fork(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredAgentFork>,
) -> AppResult<Json<DaemonAgentForkCreateResponse>> {
    use stoa_protocol::PaneStructure;
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::stored_agents::validate(&mut tx, daemon_id, &request.content).await?;
    crate::stored_agents::link_retiring_tags(
        &mut tx,
        daemon_id,
        &request.content,
        &request.retiring_tags,
    )
    .await?;
    if request.content.structure
        != (PaneStructure::RootAgent {
            session_bound: true,
        })
    {
        return Err(AppError::invalid("A fork opens its native session"));
    }
    let (tab, source) = scoped_pane(&mut tx, daemon_id, request.source_pane_id).await?;
    if !matches!(source, PaneStructure::RootAgent { .. }) {
        return Err(AppError::invalid("Only a Root Agent forks"));
    }
    if let Some(existing) =
        crate::stored_agents::existing(&mut tx, daemon_id, &request.content).await?
    {
        return Ok(Json(DaemonAgentForkCreateResponse { pane_id: existing }));
    }
    match request.placement {
        AgentForkPlacement::Beside => {
            crate::stored_agents::split(
                &mut tx,
                daemon_id,
                tab,
                request.source_pane_id,
                request.pane_id,
                request.content,
                stoa_domain::SplitAxis::Horizontal,
            )
            .await?;
        }
        AgentForkPlacement::Workspace => {
            crate::stored_agents::new_fork_workspace(
                &mut tx,
                daemon_id,
                WorkspaceId::new(),
                TabId::new(),
                request.pane_id,
                &request.content,
            )
            .await?;
        }
    }
    crate::stored_agents::publish(&state, tx).await?;
    Ok(Json(DaemonAgentForkCreateResponse {
        pane_id: request.pane_id,
    }))
}

pub(crate) async fn tag_origin(
    State(state): State<AppState>,
    Path((daemon_id, pane)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
) -> AppResult<Json<PaneId>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let origin: String = sqlx::query_scalar(
        "SELECT COALESCE(p.recovery_origin, p.id) FROM panes p JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id WHERE p.id = ? AND w.daemon_id = ?",
    )
    .bind(pane.to_string())
    .bind(daemon_id.to_string())
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    Ok(Json(
        origin
            .parse()
            .map_err(|_| AppError::internal("invalid Pane origin"))?,
    ))
}

/// Daemon checks the synchronized destination before allocating a provider session.
pub async fn work_content(
    State(state): State<AppState>,
    Path((daemon_id, pane_id)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
) -> AppResult<Json<stoa_protocol::StoredPaneContent>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let row = sqlx::query(
        "SELECT p.id, p.structure_json, p.sealed_content, p.session_tag, p.subagent_tag
         FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
         WHERE p.id = ? AND w.daemon_id = ?",
    )
    .bind(pane_id.to_string())
    .bind(daemon_id.to_string())
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    Ok(Json(crate::state::stored_layout::pane(&row)?.content))
}

/// Every Workspace, Tab, Pane and display identity on `daemon_id`, in bootstrap order.
pub async fn layout(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Json<stoa_protocol::StoredDaemonLayout>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin().await?;
    let layout = crate::state::stored_layout::load(&mut tx, Some(daemon_id)).await?;
    let identities = daemon_identities(&mut tx, daemon_id).await?;
    let rows = sqlx::query_as::<_, (String, String)>(
        "SELECT p.id, p.notification_mode
         FROM panes p
         JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id
         WHERE w.daemon_id = ? AND p.notification_mode != 'all'
           AND json_extract(p.structure_json, '$.type') = 'rootAgent'",
    )
    .bind(daemon_id.to_string())
    .fetch_all(&mut *tx)
    .await?;
    let mut pane_notifications = BTreeMap::new();
    for (raw_id, raw_mode) in rows {
        let pane_id = raw_id
            .parse()
            .map_err(|error| AppError::internal(format!("stored pane id: {error}")))?;
        let mode = crate::sql_text::parse(&raw_mode)
            .ok_or_else(|| AppError::internal(format!("stored notification mode: {raw_mode}")))?;
        pane_notifications.insert(pane_id, mode);
    }
    tx.commit().await?;
    Ok(Json(stoa_protocol::StoredDaemonLayout {
        layout,
        identities,
        pane_notifications,
    }))
}

/// Opens a new Root Agent Pane directly at `request.placement` on `daemon_id`. A retried request
/// returns the Pane the first one opened.
pub async fn open(
    State(state): State<AppState>,
    Path(daemon_id): Path<DaemonId>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredAgentOpen>,
) -> AppResult<Json<DaemonRootAgentPaneOpenResponse>> {
    use stoa_domain::{LayoutNode, SplitAxis};
    use stoa_protocol::PaneStructure;
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::stored_agents::validate(&mut tx, daemon_id, &request.content).await?;
    crate::stored_agents::link_retiring_tags(
        &mut tx,
        daemon_id,
        &request.content,
        &request.retiring_tags,
    )
    .await?;
    if !matches!(request.content.structure, PaneStructure::RootAgent { .. }) {
        return Err(AppError::invalid("expected sealed Root Agent"));
    }
    let existing = crate::stored_agents::existing(&mut tx, daemon_id, &request.content).await?;
    let pane_id = existing.unwrap_or(request.pane_id);
    let (workspace_id, tab_id) = if let Some(location) =
        PaneLocation::find(&mut *tx, pane_id).await?
    {
        if !location.is_on(daemon_id) {
            return Err(AppError::NotFound);
        }
        (location.workspace_id()?, location.tab_id()?)
    } else {
        match request.placement {
            DaemonAgentPanePlacement::NewWorkspace { name } => {
                let (workspace, tab) = (WorkspaceId::new(), TabId::new());
                crate::stored_agents::new_workspace(
                    &mut tx,
                    daemon_id,
                    workspace,
                    tab,
                    pane_id,
                    name.as_ref(),
                    &request.content,
                )
                .await?;
                (workspace, tab)
            }
            DaemonAgentPanePlacement::NewTab { workspace_id } => {
                match crate::state::stored_names::workspace_daemon(&mut tx, workspace_id).await {
                    Ok(owner) if owner == daemon_id => {}
                    Ok(_) | Err(AppError::NotFound) => return Err(AppError::WorkspaceNotFound),
                    Err(error) => return Err(error),
                }
                let tab = TabId::new();
                crate::stored_agents::new_tab(
                    &mut tx,
                    workspace_id,
                    tab,
                    pane_id,
                    &request.content,
                )
                .await?;
                crate::state::bump_workspace(&mut tx, workspace_id).await?;
                (workspace_id, tab)
            }
            DaemonAgentPanePlacement::Beside { pane_id: target }
            | DaemonAgentPanePlacement::Below { pane_id: target } => {
                let location = PaneLocation::load(&mut *tx, target).await?;
                if !location.is_on(daemon_id) {
                    return Err(AppError::NotFound);
                }
                let tab = location.tab_id()?;
                let axis = if matches!(request.placement, DaemonAgentPanePlacement::Below { .. }) {
                    SplitAxis::Vertical
                } else {
                    SplitAxis::Horizontal
                };
                crate::stored_agents::split(
                    &mut tx,
                    daemon_id,
                    tab,
                    target,
                    pane_id,
                    request.content,
                    axis,
                )
                .await?;
                (location.workspace_id()?, tab)
            }
            DaemonAgentPanePlacement::InTab { tab_id } => {
                let tab = crate::state::stored_names::load_tab(&mut tx, daemon_id, tab_id).await?;
                let mut right = &tab.layout;
                while let LayoutNode::Split { second, .. } = right {
                    right = second;
                }
                let LayoutNode::Leaf { pane_id: target } = right else {
                    unreachable!("layout's rightmost leaf");
                };
                crate::stored_agents::split(
                    &mut tx,
                    daemon_id,
                    tab_id,
                    *target,
                    pane_id,
                    request.content,
                    SplitAxis::Horizontal,
                )
                .await?;
                (tab.workspace_id, tab_id)
            }
        }
    };
    let notifications = match request.notifications {
        Some(mode) => {
            sqlx::query("UPDATE panes SET notification_mode = ? WHERE id = ?")
                .bind(crate::sql_text::text(mode))
                .bind(pane_id.to_string())
                .execute(&mut *tx)
                .await?;
            mode
        }
        None => crate::notification_ledger::pane_notification_mode(&mut tx, pane_id)
            .await?
            .ok_or(AppError::NotFound)?,
    };
    crate::stored_agents::publish(&state, tx).await?;
    Ok(Json(DaemonRootAgentPaneOpenResponse {
        daemon_id,
        workspace_id,
        tab_id,
        pane_id,
        notifications,
    }))
}

pub async fn set_notifications(
    State(state): State<AppState>,
    Path((daemon_id, pane_id)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
    Json(request): Json<AgentPaneNotificationsUpdate>,
) -> AppResult<Json<AgentPaneNotificationsUpdate>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let pane = PaneLocation::load(&state.pool, pane_id).await?;
    if !pane.is_on(daemon_id) {
        return Err(AppError::Forbidden);
    }
    if !matches!(
        pane.structure()?,
        stoa_protocol::PaneStructure::RootAgent { .. }
    ) {
        return Err(AppError::invalid(stoa_text::text!(
            "server.agents.notificationsAgentOnly"
        )));
    }
    state
        .hub
        .set_pane_notifications(pane_id, request.notifications)
        .await?
        .ok_or(AppError::NotFound)?;
    Ok(Json(AgentPaneNotificationsUpdate {
        notifications: request.notifications,
    }))
}

pub async fn mark_read(
    State(state): State<AppState>,
    Path((daemon_id, pane_id)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::DaemonPaneReadRequest>,
) -> AppResult<Json<()>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    scoped_pane(&mut tx, daemon_id, pane_id).await?;
    if let Some(opener) = request.opener {
        scoped_pane(&mut tx, daemon_id, opener).await?;
    }
    if !crate::notification_ledger::read_delegated_turn(&mut tx, daemon_id, pane_id, &request)
        .await?
    {
        return Err(AppError::Conflict(
            "Cannot identify a single requester for --mark-read".into(),
        ));
    }
    tx.commit().await?;
    state.hub.receipts_changed(pane_id).await?;
    Ok(Json(()))
}

/// Closes a Pane using the summary and recovery contexts sealed by its owning Daemon.
pub async fn close(
    State(state): State<AppState>,
    Path((daemon_id, pane_id)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredDaemonClose>,
) -> AppResult<Json<DaemonPaneCloseResponse>> {
    authenticate_daemon(&state, daemon_id, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(location) = PaneLocation::find(&mut *tx, pane_id).await? else {
        return Ok(Json(DaemonPaneCloseResponse {
            pane_id,
            closed: false,
        }));
    };
    if !location.is_on(daemon_id) {
        return Err(AppError::NotFound);
    }
    let mutation = MutationRequest {
        client_id: ClientId::from_uuid(daemon_id.as_uuid()),
        mutation_id: MutationId::from_uuid(request.operation_id),
        preconditions: Vec::new(),
        command: stoa_protocol::StoredNameCommand::TabClosePane {
            tab_id: location.tab_id()?,
            pane_id,
            summary: request.summary,
            contexts: request.contexts,
        },
    };
    let (_, effects) =
        crate::state::stored_names::close_sealed(&mut tx, daemon_id, &mutation).await?;
    crate::stored_agents::publish(&state, tx).await?;
    crate::state::run_effects(&state.hub, effects).await;
    Ok(Json(DaemonPaneCloseResponse {
        pane_id,
        closed: true,
    }))
}
