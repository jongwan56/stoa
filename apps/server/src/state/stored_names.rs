use sqlx::{Sqlite, SqliteConnection, Transaction};
use stoa_domain::{DaemonId, GlobalSequence, LayoutNode, PaneId, TabId, WorkspaceId};
use stoa_protocol::{
    AggregateRef, AggregateRevision, MutationReceipt, MutationRequest, PaneStructure, Sealed,
    ServerMessage, StoredNameCommand, StoredPaneContent,
};

use super::tab_presentation::TabPresentation;
use super::{
    aggregates::{bump_workspace, bump_workspace_index, parse_id, parse_sequence},
    mutation::{check_preconditions, existing_receipt, store_receipt, to_duplicate},
};
use crate::{AppError, AppResult, AppState, access::Access};

pub(crate) async fn apply(
    state: &AppState,
    request: MutationRequest<StoredNameCommand>,
    access: &Access,
) -> AppResult<MutationReceipt> {
    let permit = state.hub.key_delivery.read(&state.pool).await;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let device = Some(access.device.id);
    if let Some(receipt) = existing_receipt(&mut tx, &request, device).await? {
        return Ok(to_duplicate(receipt));
    }
    let daemon = match request.command {
        StoredNameCommand::ClosedItemRestore { closed_item_id } => {
            let host: String = sqlx::query_scalar("SELECT daemon_id FROM closed_items WHERE id = ? AND sealed_snapshot_json IS NOT NULL")
                .bind(closed_item_id.to_string()).fetch_optional(&mut *tx).await?.ok_or(AppError::NotFound)?;
            parse_id(host)?
        }
        StoredNameCommand::WorkspaceCreate { daemon_id, .. } => daemon_id,
        StoredNameCommand::WorkspaceRename { workspace_id, .. }
        | StoredNameCommand::WorkspaceDelete { workspace_id, .. }
        | StoredNameCommand::WorkspaceReorder { workspace_id, .. }
        | StoredNameCommand::TabReorder { workspace_id, .. }
        | StoredNameCommand::TabMovePane { workspace_id, .. }
        | StoredNameCommand::TabMovePaneToNewTab { workspace_id, .. }
        | StoredNameCommand::TabMoveToWorkspace { workspace_id, .. }
        | StoredNameCommand::TabMoveToNewWorkspace { workspace_id, .. }
        | StoredNameCommand::TabCreate { workspace_id, .. } => {
            workspace_daemon(&mut tx, workspace_id).await?
        }
        StoredNameCommand::TabRename { tab_id, .. }
        | StoredNameCommand::TabDelete { tab_id, .. }
        | StoredNameCommand::TabClosePane { tab_id, .. }
        | StoredNameCommand::TabOpenWorkPane { tab_id, .. }
        | StoredNameCommand::TabReplaceRootAgentWithDraft { tab_id, .. }
        | StoredNameCommand::TabResizeSplit { tab_id, .. }
        | StoredNameCommand::TabSplitPane { tab_id, .. } => {
            let id: String = sqlx::query_scalar(
                "SELECT w.daemon_id FROM tabs t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?",
            ).bind(tab_id.to_string()).fetch_optional(&mut *tx).await?.ok_or(AppError::NotFound)?;
            parse_id(id)?
        }
    };
    access.require_daemon(daemon)?;
    let conflicts = check_preconditions(&mut tx, &request).await?;
    if !conflicts.is_empty() {
        let receipt = MutationReceipt::Conflict { conflicts };
        store_receipt(&mut tx, &request, &receipt, device).await?;
        tx.commit().await?;
        return Ok(receipt);
    }
    let restoring = matches!(request.command, StoredNameCommand::ClosedItemRestore { .. });
    let terminal = match request.command {
        StoredNameCommand::WorkspaceCreate { pane_id, .. } => Some((pane_id, None)),
        StoredNameCommand::TabCreate {
            pane_id,
            source_pane_id,
            ref content,
            ..
        } if content.structure == PaneStructure::Terminal => Some((pane_id, source_pane_id)),
        StoredNameCommand::TabSplitPane {
            pane_id,
            new_pane_id,
            ref content,
            ..
        } if content.structure == PaneStructure::Terminal => Some((new_pane_id, Some(pane_id))),
        _ => None,
    };
    let mut changed = Vec::new();
    let mut effects = Vec::new();
    let mut restored_agent_modes = Vec::new();
    let mut moved_tab_identity = false;
    match &request.command {
        StoredNameCommand::WorkspaceDelete { .. }
        | StoredNameCommand::TabDelete { .. }
        | StoredNameCommand::TabClosePane { .. }
        | StoredNameCommand::TabReplaceRootAgentWithDraft { .. } => {
            (changed, effects) = close_sealed(&mut tx, daemon, &request).await?;
        }
        StoredNameCommand::ClosedItemRestore { closed_item_id } => {
            (changed, restored_agent_modes) =
                crate::closed_items::restore_sealed(&mut tx, *closed_item_id).await?;
        }
        StoredNameCommand::WorkspaceCreate {
            workspace_id,
            name,
            tab_id,
            pane_id,
            ..
        } => {
            let name = name_for(&mut tx, daemon, "workspace.name", name.as_ref()).await?;
            sqlx::query(
                "INSERT INTO workspaces(id,daemon_id,sealed_name,position,revision)
                 VALUES (?, ?, ?, (SELECT COUNT(*) FROM workspaces), 0)",
            )
            .bind(workspace_id.to_string())
            .bind(daemon.to_string())
            .bind(name)
            .execute(&mut *tx)
            .await?;
            insert_tab(&mut tx, *workspace_id, *tab_id, *pane_id, None, &TERMINAL).await?;
            bump_workspace_index(&mut tx).await?;
            changed.extend([
                AggregateRef::WorkspaceIndex,
                AggregateRef::Workspace { id: *workspace_id },
                AggregateRef::Tab { id: *tab_id },
            ]);
        }
        StoredNameCommand::WorkspaceRename { workspace_id, name } => {
            let name = name_for(&mut tx, daemon, "workspace.name", name.as_ref()).await?;
            sqlx::query(
                "UPDATE workspaces SET sealed_name = ?, revision = revision + 1 WHERE id = ?",
            )
            .bind(name)
            .bind(workspace_id.to_string())
            .execute(&mut *tx)
            .await?;
            changed.push(AggregateRef::Workspace { id: *workspace_id });
        }
        StoredNameCommand::TabCreate {
            workspace_id,
            tab_id,
            pane_id,
            name,
            source_pane_id,
            content,
        } => {
            if let Some(source) = source_pane_id
                && !crate::panes::PaneLocation::load(&mut *tx, *source)
                    .await?
                    .is_on(daemon)
            {
                return Err(AppError::NotFound);
            }
            name_for(&mut tx, daemon, "tab.name", name.as_ref()).await?;
            validate_pane_creation(
                &mut tx,
                daemon,
                *source_pane_id,
                content,
                "invalid first Pane content",
            )
            .await?;
            insert_tab(
                &mut tx,
                *workspace_id,
                *tab_id,
                *pane_id,
                name.clone(),
                content,
            )
            .await?;
            bump_workspace(&mut tx, *workspace_id).await?;
            changed.extend([
                AggregateRef::Workspace { id: *workspace_id },
                AggregateRef::Tab { id: *tab_id },
            ]);
        }
        StoredNameCommand::WorkspaceReorder {
            workspace_id,
            position,
        } => {
            let rows: Vec<(String, String)> = sqlx::query_as(
                "SELECT w.id, w.daemon_id FROM workspaces w JOIN daemons d ON d.id = w.daemon_id
                 ORDER BY w.position, w.id",
            )
            .fetch_all(&mut *tx)
            .await?;
            let visible = rows
                .into_iter()
                .filter_map(|(id, host)| {
                    host.parse()
                        .ok()
                        .filter(|host| access.allows(*host))
                        .map(|_| id)
                })
                .filter(|id| *id != workspace_id.to_string())
                .collect::<Vec<_>>();
            let full: Vec<String> =
                sqlx::query_scalar("SELECT id FROM workspaces WHERE id != ? ORDER BY position, id")
                    .bind(workspace_id.to_string())
                    .fetch_all(&mut *tx)
                    .await?;
            let target = visible
                .get(*position as usize)
                .and_then(|id| full.iter().position(|other| other == id))
                .or_else(|| {
                    visible
                        .last()
                        .and_then(|id| full.iter().position(|other| other == id))
                        .map(|index| index + 1)
                })
                .unwrap_or(0);
            super::commands::reorder_workspaces(&mut tx, *workspace_id, target).await?;
            bump_workspace_index(&mut tx).await?;
            changed.push(AggregateRef::WorkspaceIndex);
        }
        StoredNameCommand::TabReorder {
            workspace_id,
            tab_id,
            position,
        } => {
            super::commands::reorder_tabs(&mut tx, *workspace_id, *tab_id, *position as usize)
                .await?;
            bump_workspace(&mut tx, *workspace_id).await?;
            changed.push(AggregateRef::Workspace { id: *workspace_id });
        }
        StoredNameCommand::TabResizeSplit { tab_id, layout } => {
            let mut tab = load_tab(&mut tx, daemon, *tab_id).await?;
            tab.layout = layout.clone();
            tab.validate()
                .map_err(|error| AppError::invalid(error.to_string()))?;
            tab.revision = tab
                .revision
                .next()
                .map_err(super::aggregates::domain_internal)?;
            persist_layout(&mut tx, &tab).await?;
            changed.push(AggregateRef::Tab { id: *tab_id });
        }
        StoredNameCommand::TabMovePane {
            workspace_id,
            source_tab_id,
            target_tab_id,
            pane_id,
            target_pane_id,
            axis,
            before,
        } => {
            let mut source = load_tab(&mut tx, daemon, *source_tab_id).await?;
            let mut target = load_tab(&mut tx, daemon, *target_tab_id).await?;
            if source.workspace_id != *workspace_id || target.workspace_id != *workspace_id {
                return Err(AppError::invalid(
                    "Pane Tabs must belong to the selected Workspace",
                ));
            }
            let removed = source
                .transfer_pane_to(&mut target, *pane_id, *target_pane_id, *axis, *before)
                .map_err(|error| AppError::invalid(error.to_string()))?;
            persist_layout(&mut tx, &target).await?;
            move_pane(&mut tx, *pane_id, *source_tab_id, *target_tab_id).await?;
            if removed {
                remove_tab(&mut tx, &source).await?;
                bump_workspace(&mut tx, *workspace_id).await?;
                changed.push(AggregateRef::Workspace { id: *workspace_id });
            } else {
                persist_layout(&mut tx, &source).await?;
                changed.push(AggregateRef::Tab { id: *source_tab_id });
            }
            changed.push(AggregateRef::Tab { id: *target_tab_id });
        }
        StoredNameCommand::TabMovePaneToNewTab {
            workspace_id,
            source_tab_id,
            tab_id,
            pane_id,
            name,
        } => {
            let mut source = load_tab(&mut tx, daemon, *source_tab_id).await?;
            if source.workspace_id != *workspace_id {
                return Err(AppError::invalid(
                    "Pane Tab must belong to the selected Workspace",
                ));
            }
            name_for(&mut tx, daemon, "tab.name", name.as_ref()).await?;
            let mut presentation = TabPresentation::load(&mut tx, *source_tab_id).await?;
            if presentation.name.is_none() {
                presentation.name = name.clone();
            }
            moved_tab_identity = presentation.has_identity();
            let (target, removed) = source
                .transfer_pane_to_new_tab(*tab_id, None, *pane_id)
                .map_err(|error| AppError::invalid(error.to_string()))?;
            presentation
                .insert(&mut tx, *workspace_id, *tab_id, &target.layout, None)
                .await?;
            move_pane(&mut tx, *pane_id, *source_tab_id, *tab_id).await?;
            if removed {
                remove_tab(&mut tx, &source).await?;
            } else {
                persist_layout(&mut tx, &source).await?;
                changed.push(AggregateRef::Tab { id: *source_tab_id });
            }
            bump_workspace(&mut tx, *workspace_id).await?;
            changed.extend([
                AggregateRef::Workspace { id: *workspace_id },
                AggregateRef::Tab { id: *tab_id },
            ]);
        }
        StoredNameCommand::TabMoveToWorkspace {
            workspace_id,
            tab_id,
            target_workspace_id,
            position,
        } => {
            let target = workspace_daemon(&mut tx, *target_workspace_id).await?;
            access.require_daemon(target)?;
            if target != daemon {
                return Err(AppError::invalid(
                    "a Tab moves only between Workspaces of one Host",
                ));
            }
            if target_workspace_id == workspace_id {
                return Err(AppError::invalid(
                    "a Tab moves within its Workspace by reordering",
                ));
            }
            changed.push(
                move_tab(
                    &mut tx,
                    *tab_id,
                    *workspace_id,
                    *target_workspace_id,
                    *position as usize,
                )
                .await?,
            );
            bump_workspace(&mut tx, *target_workspace_id).await?;
            changed.extend([
                AggregateRef::Workspace {
                    id: *target_workspace_id,
                },
                AggregateRef::Tab { id: *tab_id },
            ]);
        }
        StoredNameCommand::TabMoveToNewWorkspace {
            workspace_id,
            tab_id,
            new_workspace_id,
            name,
        } => {
            let tabs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tabs WHERE workspace_id = ?")
                .bind(workspace_id.to_string())
                .fetch_one(&mut *tx)
                .await?;
            if tabs < 2 {
                return Err(AppError::invalid(
                    "only one of several Tabs moves to a new Workspace",
                ));
            }
            let name = name_for(&mut tx, daemon, "workspace.name", name.as_ref()).await?;
            sqlx::query(
                "INSERT INTO workspaces(id,daemon_id,sealed_name,position,revision)
                 VALUES (?, ?, ?, (SELECT COUNT(*) FROM workspaces), 0)",
            )
            .bind(new_workspace_id.to_string())
            .bind(daemon.to_string())
            .bind(name)
            .execute(&mut *tx)
            .await?;
            changed.push(move_tab(&mut tx, *tab_id, *workspace_id, *new_workspace_id, 0).await?);
            bump_workspace_index(&mut tx).await?;
            changed.extend([
                AggregateRef::WorkspaceIndex,
                AggregateRef::Workspace {
                    id: *new_workspace_id,
                },
                AggregateRef::Tab { id: *tab_id },
            ]);
        }
        StoredNameCommand::TabOpenWorkPane {
            tab_id,
            new_workspace_id,
            new_tab_id,
            source_pane_id,
            beside_pane_id,
            pane_id,
            content,
        } => {
            crate::stored_agents::validate(&mut tx, daemon, content).await?;
            if !matches!(content.structure, stoa_protocol::PaneStructure::Work { source_pane_id: source, .. } if source == *source_pane_id)
            {
                return Err(AppError::invalid("invalid work Pane structure"));
            }
            let source = crate::panes::PaneLocation::load(&mut *tx, *source_pane_id).await?;
            if !source.is_on(daemon)
                || !matches!(
                    source.structure()?,
                    stoa_protocol::PaneStructure::RootAgent { .. }
                        | stoa_protocol::PaneStructure::SubagentProjection { .. }
                        | stoa_protocol::PaneStructure::Work { .. }
                )
            {
                return Err(AppError::NotFound);
            }
            match (*new_workspace_id, *new_tab_id) {
                (Some(workspace), Some(tab)) => {
                    crate::stored_agents::new_fork_workspace(
                        &mut tx, daemon, workspace, tab, *pane_id, content,
                    )
                    .await?;
                    changed.extend([
                        AggregateRef::WorkspaceIndex,
                        AggregateRef::Workspace { id: workspace },
                        AggregateRef::Tab { id: tab },
                    ]);
                }
                (None, None) => {
                    crate::stored_agents::split(
                        &mut tx,
                        daemon,
                        *tab_id,
                        *beside_pane_id,
                        *pane_id,
                        content.clone(),
                        stoa_domain::SplitAxis::Horizontal,
                    )
                    .await?;
                    changed.push(AggregateRef::Tab { id: *tab_id });
                }
                _ => return Err(AppError::invalid("incomplete work Pane destination")),
            }
        }
        StoredNameCommand::TabSplitPane {
            tab_id,
            pane_id,
            new_pane_id,
            axis,
            ratio,
            content,
        } => {
            validate_pane_creation(
                &mut tx,
                daemon,
                Some(*pane_id),
                content,
                "invalid split Pane content",
            )
            .await?;
            let mut tab = super::stored_layout::load(&mut tx, Some(daemon))
                .await?
                .tabs
                .into_iter()
                .find(|tab| tab.id == *tab_id)
                .ok_or(AppError::NotFound)?;
            tab.split_pane(
                *pane_id,
                stoa_domain::Pane {
                    id: *new_pane_id,
                    content: content.clone(),
                },
                *axis,
                *ratio,
            )
            .map_err(|error| AppError::invalid(error.to_string()))?;
            sqlx::query("UPDATE tabs SET layout_json = ?, revision = ? WHERE id = ?")
                .bind(
                    serde_json::to_string(&tab.layout)
                        .map_err(|_| AppError::internal("invalid Tab layout"))?,
                )
                .bind(tab.revision.get() as i64)
                .bind(tab_id.to_string())
                .execute(&mut *tx)
                .await?;
            crate::stored_agents::insert(&mut tx, *tab_id, *new_pane_id, content).await?;
            changed.push(AggregateRef::Tab { id: *tab_id });
        }
        StoredNameCommand::TabRename { tab_id, name } => {
            let name = name_for(&mut tx, daemon, "tab.name", name.as_ref()).await?;
            sqlx::query("UPDATE tabs SET sealed_name = ?, revision = revision + 1 WHERE id = ?")
                .bind(name)
                .bind(tab_id.to_string())
                .execute(&mut *tx)
                .await?;
            changed.push(AggregateRef::Tab { id: *tab_id });
        }
    }
    // These Web-created Work Panes can become Root Agents in place. Capture the opening
    // person's choice in the layout transaction, before another device can start the draft.
    let agent_draft = match &request.command {
        StoredNameCommand::TabCreate {
            pane_id, content, ..
        }
        | StoredNameCommand::TabOpenWorkPane {
            pane_id, content, ..
        }
        | StoredNameCommand::TabSplitPane {
            new_pane_id: pane_id,
            content,
            ..
        } if matches!(content.structure, PaneStructure::Work { .. }) => Some(*pane_id),
        _ => None,
    };
    if let Some(pane) = agent_draft {
        sqlx::query(
            "UPDATE panes SET notification_mode = access_bundles.agent_notification_mode
             FROM access_bundles WHERE access_bundles.id = ? AND panes.id = ?",
        )
        .bind(access.device.bundle_id.to_string())
        .bind(pane.to_string())
        .execute(&mut *tx)
        .await?;
    }
    let mut revisions = Vec::new();
    for aggregate in changed {
        let revision = super::mutation::aggregate_revision(&mut tx, &aggregate).await?;
        revisions.push(AggregateRevision {
            aggregate,
            revision,
        });
    }
    let sequence = snapshot_boundary(&mut tx).await?;
    let receipt = MutationReceipt::Applied {
        sequence,
        revisions,
    };
    store_receipt(&mut tx, &request, &receipt, device).await?;
    tx.commit().await?;
    drop(permit);
    super::effects::run(&state.hub, effects).await;
    if let Some((pane, source)) = terminal
        && !super::effects::ensure_stored_terminal(&state.hub, daemon, pane, source, None).await
    {
        tracing::warn!(daemon_id = %daemon, pane_id = %pane, "Terminal runtime was not ready before Pane publication");
    }
    state.hub.send(ServerMessage::SnapshotRequired { sequence });
    if moved_tab_identity {
        state.hub.send(ServerMessage::IdentitiesChanged);
    }
    if restoring {
        if state.hub.daemon_connected(daemon).await {
            let inventory = super::stored_layout::inventory(&state.pool, daemon).await?;
            state.hub.send_daemon_control(daemon, inventory).await;
        }
        state.hub.send(ServerMessage::IdentitiesChanged);
        for pane in restored_agent_modes {
            state.hub.receipts_changed(pane).await?;
        }
    }
    Ok(receipt)
}

pub(crate) async fn close_sealed(
    tx: &mut Transaction<'_, Sqlite>,
    daemon: DaemonId,
    request: &MutationRequest<StoredNameCommand>,
) -> AppResult<(Vec<AggregateRef>, Vec<super::effects::RuntimeEffect>)> {
    use super::effects::RuntimeEffect;
    use std::collections::{HashMap, HashSet};
    use stoa_protocol::{
        PaneStructure, StoredClosedPane, StoredClosedSnapshot, StoredClosedTab, StoredIdentity,
    };

    let layout = super::stored_layout::load(tx, Some(daemon)).await?;
    let (kind, workspace_id, only_tab, only_pane, summary, contexts, replacement) =
        match &request.command {
            StoredNameCommand::WorkspaceDelete {
                workspace_id,
                summary,
                contexts,
            } => (
                "workspace",
                *workspace_id,
                None,
                None,
                summary,
                contexts,
                None,
            ),
            StoredNameCommand::TabDelete {
                tab_id,
                summary,
                contexts,
            }
            | StoredNameCommand::TabClosePane {
                tab_id,
                summary,
                contexts,
                ..
            }
            | StoredNameCommand::TabReplaceRootAgentWithDraft {
                tab_id,
                summary,
                contexts,
                ..
            } => {
                let tab = layout
                    .tabs
                    .iter()
                    .find(|tab| tab.id == *tab_id)
                    .ok_or(AppError::NotFound)?;
                match &request.command {
                    StoredNameCommand::TabClosePane { pane_id, .. }
                        if tab.panes.contains_key(pane_id) =>
                    {
                        (
                            "pane",
                            tab.workspace_id,
                            Some(*tab_id),
                            Some(*pane_id),
                            summary,
                            contexts,
                            None,
                        )
                    }
                    StoredNameCommand::TabClosePane { .. } => return Err(AppError::NotFound),
                    StoredNameCommand::TabReplaceRootAgentWithDraft {
                        pane_id,
                        new_pane_id,
                        content,
                        ..
                    } => {
                        if !matches!(
                            tab.panes.get(pane_id).map(|pane| pane.content.structure),
                            Some(PaneStructure::RootAgent { .. })
                        ) || !matches!(content.structure, PaneStructure::Work { .. })
                        {
                            return Err(AppError::invalid("invalid cleared Agent replacement"));
                        }
                        crate::stored_agents::validate(tx, daemon, content).await?;
                        (
                            "pane",
                            tab.workspace_id,
                            Some(*tab_id),
                            Some(*pane_id),
                            summary,
                            contexts,
                            Some((*new_pane_id, content)),
                        )
                    }
                    _ => (
                        "tab",
                        tab.workspace_id,
                        Some(*tab_id),
                        None,
                        summary,
                        contexts,
                        None,
                    ),
                }
            }
            _ => return Err(AppError::invalid("expected a close command")),
        };
    let (generation, purpose, _) = summary.parts();
    if purpose != "closed.summary" {
        return Err(AppError::invalid("invalid close summary"));
    }
    crate::host_keys::require_active_generation(tx, daemon, generation).await?;
    for value in contexts.values() {
        let (current, purpose, _) = value.parts();
        if current != generation || purpose != "pane.recoveryCwd" || value.as_str().len() > 8192 {
            return Err(AppError::invalid("invalid sealed recovery context"));
        }
    }
    let workspace = layout
        .workspaces
        .into_iter()
        .find(|entry| entry.id == workspace_id)
        .ok_or(AppError::NotFound)?;
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT p.id, COALESCE(p.recovery_origin, p.id)
         FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE t.workspace_id = ?",
    )
    .bind(workspace_id.to_string())
    .fetch_all(&mut **tx)
    .await?;
    let ancestry: HashMap<String, String> = rows.into_iter().collect();
    let mut identities: HashMap<_, _> = crate::metadata::daemon_identities(tx, daemon)
        .await?
        .into_iter()
        .map(|identity| (identity.id, identity.fields))
        .collect();
    let mut identity = |id| {
        identities.remove(&id).unwrap_or(StoredIdentity {
            ai_title: None,
            ai_description: None,
            manual_title: None,
            native_title: None,
            native_title_named: false,
        })
    };
    let workspace_origin: String =
        sqlx::query_scalar("SELECT COALESCE(recovery_origin, id) FROM workspaces WHERE id = ?")
            .bind(workspace_id.to_string())
            .fetch_one(&mut **tx)
            .await?;
    let mut saved = StoredClosedSnapshot {
        daemon_id: daemon,
        origin: workspace_origin,
        name: workspace.name.clone(),
        forked: workspace.forked,
        identity: identity(workspace_id.as_uuid()),
        tabs: Vec::new(),
    };
    let mut removed_panes = HashSet::new();
    let mut effects = Vec::new();
    let mut remaining_tab = None;
    let mut archived_count = 0i64;
    for mut tab in layout
        .tabs
        .into_iter()
        .filter(|tab| tab.workspace_id == workspace_id && only_tab.is_none_or(|id| id == tab.id))
    {
        let dependency =
            only_pane.and_then(
                |pane| match tab.panes.get(&pane).map(|p| &p.content.structure) {
                    Some(PaneStructure::SubagentProjection { parent_pane_id }) => {
                        Some(*parent_pane_id)
                    }
                    _ => None,
                },
            );
        let mut archived_panes = Vec::new();
        for (&id, pane) in &tab.panes {
            let dependent_on_closed = matches!(pane.content.structure, PaneStructure::SubagentProjection { parent_pane_id } if Some(parent_pane_id) == only_pane);
            let removed = only_pane.is_none_or(|target| id == target) || dependent_on_closed;
            if !removed && dependency != Some(id) {
                continue;
            }
            let mut content = pane.content.clone();
            if removed {
                removed_panes.insert(id);
                let effect = match content.structure {
                    PaneStructure::Terminal | PaneStructure::Git => RuntimeEffect::CloseTerminal {
                        daemon_id: daemon,
                        pane_id: id,
                    },
                    PaneStructure::RootAgent { .. }
                    | PaneStructure::SubagentProjection { .. }
                    | PaneStructure::Work { .. } => RuntimeEffect::CloseAgent {
                        daemon_id: daemon,
                        pane_id: id,
                    },
                    PaneStructure::Browser { .. } => RuntimeEffect::ForgetPreview {
                        daemon_id: daemon,
                        pane_id: id,
                    },
                };
                effects.push(effect);
            }
            archived_count += i64::from(removed);
            if let PaneStructure::SubagentProjection { parent_pane_id } = &mut content.structure
                && let Some(origin) = ancestry.get(&parent_pane_id.to_string())
            {
                *parent_pane_id = parse_id(origin.clone())?;
            }
            let row = sqlx::query(
                "SELECT sealed_recovery_cwd, notification_mode FROM panes WHERE id = ?",
            )
            .bind(id.to_string())
            .fetch_one(&mut **tx)
            .await?;
            let mode: String = sqlx::Row::try_get(&row, "notification_mode")?;
            let recovery = super::stored_layout::sealed_column(&row, "sealed_recovery_cwd")?;
            archived_panes.push(StoredClosedPane {
                origin: ancestry
                    .get(&id.to_string())
                    .cloned()
                    .ok_or(AppError::NotFound)?,
                content,
                identity: identity(id.as_uuid()),
                recovery_cwd: contexts.get(&id).cloned().or(recovery),
                notifications: crate::sql_text::parse(&mode)
                    .ok_or_else(|| AppError::internal("invalid notification mode"))?,
            });
        }
        let origin: String =
            sqlx::query_scalar("SELECT COALESCE(recovery_origin, id) FROM tabs WHERE id = ?")
                .bind(tab.id.to_string())
                .fetch_one(&mut **tx)
                .await?;
        if !archived_panes.is_empty() {
            saved.tabs.push(StoredClosedTab {
                origin,
                name: tab.name.clone(),
                forked: tab.forked,
                identity: identity(tab.id.as_uuid()),
                panes: archived_panes,
            });
        }
        if let Some(closed) = only_pane {
            if let Some((new_id, content)) = replacement {
                tab.replace_pane(
                    closed,
                    stoa_domain::Pane {
                        id: new_id,
                        content: content.clone(),
                    },
                )
                .map_err(super::aggregates::domain_internal)?;
                crate::stored_agents::insert(tx, tab.id, new_id, content).await?;
                sqlx::query(
                    "UPDATE panes SET notification_mode =
                        (SELECT notification_mode FROM panes WHERE id = ?)
                     WHERE id = ?",
                )
                .bind(closed.to_string())
                .bind(new_id.to_string())
                .execute(&mut **tx)
                .await?;
                sqlx::query("DELETE FROM panes WHERE id = ?")
                    .bind(closed.to_string())
                    .execute(&mut **tx)
                    .await?;
            }
            let selected: Vec<_> = tab
                .panes
                .keys()
                .filter(|id| removed_panes.contains(id))
                .copied()
                .collect();
            if selected.len() != tab.panes.len() {
                for id in selected {
                    tab.close_pane(id)
                        .map_err(super::aggregates::domain_internal)?;
                    sqlx::query("DELETE FROM panes WHERE id = ?")
                        .bind(id.to_string())
                        .execute(&mut **tx)
                        .await?;
                }
                persist_layout(tx, &tab).await?;
                remaining_tab = Some(tab.id);
            }
        }
    }
    if removed_panes.is_empty() {
        return Err(AppError::NotFound);
    }
    let json =
        serde_json::to_string(&saved).map_err(|_| AppError::internal("invalid closed layout"))?;
    sqlx::query(
        "INSERT INTO closed_items(id, kind, pane_count, daemon_id,
              sealed_summary, sealed_snapshot_json) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(request.mutation_id.to_string())
    .bind(kind)
    .bind(archived_count)
    .bind(daemon.to_string())
    .bind(summary.as_str())
    .bind(json)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "DELETE FROM closed_items WHERE sequence IN
            (SELECT sequence FROM closed_items ORDER BY sequence DESC LIMIT -1 OFFSET ?)",
    )
    .bind(crate::closed_items::HISTORY_LIMIT)
    .execute(&mut **tx)
    .await?;
    if let Some(id) = remaining_tab {
        return Ok((vec![AggregateRef::Tab { id }], effects));
    }
    if let Some(id) = only_tab {
        sqlx::query("DELETE FROM tabs WHERE id = ?")
            .bind(id.to_string())
            .execute(&mut **tx)
            .await?;
        if workspace.tab_ids.len() > 1 {
            super::commands::normalize_tab_positions(tx, workspace_id).await?;
            bump_workspace(tx, workspace_id).await?;
            return Ok((vec![AggregateRef::Workspace { id: workspace_id }], effects));
        }
    }
    sqlx::query("DELETE FROM workspaces WHERE id = ?")
        .bind(workspace_id.to_string())
        .execute(&mut **tx)
        .await?;
    super::commands::normalize_workspace_positions(tx).await?;
    bump_workspace_index(tx).await?;
    Ok((vec![AggregateRef::WorkspaceIndex], effects))
}

pub(crate) async fn load_tab(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    id: TabId,
) -> AppResult<stoa_protocol::StoredTab> {
    super::stored_layout::load(db, Some(daemon))
        .await?
        .tabs
        .into_iter()
        .find(|tab| tab.id == id)
        .ok_or(AppError::NotFound)
}

pub(crate) async fn persist_layout(
    db: &mut SqliteConnection,
    tab: &stoa_protocol::StoredTab,
) -> AppResult<()> {
    let layout =
        serde_json::to_string(&tab.layout).map_err(|_| AppError::internal("invalid Tab layout"))?;
    sqlx::query("UPDATE tabs SET layout_json = ?, revision = ? WHERE id = ?")
        .bind(layout)
        .bind(tab.revision.get() as i64)
        .bind(tab.id.to_string())
        .execute(db)
        .await?;
    Ok(())
}

async fn move_pane(
    db: &mut SqliteConnection,
    pane: PaneId,
    from: TabId,
    to: TabId,
) -> AppResult<()> {
    let changed = sqlx::query("UPDATE panes SET tab_id = ? WHERE id = ? AND tab_id = ?")
        .bind(to.to_string())
        .bind(pane.to_string())
        .bind(from.to_string())
        .execute(db)
        .await?
        .rows_affected();
    super::aggregates::ensure_affected(changed)
}

async fn remove_tab(
    tx: &mut Transaction<'_, Sqlite>,
    tab: &stoa_protocol::StoredTab,
) -> AppResult<()> {
    sqlx::query("DELETE FROM tabs WHERE id = ?")
        .bind(tab.id.to_string())
        .execute(&mut **tx)
        .await?;
    super::commands::normalize_tab_positions(tx, tab.workspace_id).await
}

/// Moves a Tab with its Panes to `position` among the Tabs of another Workspace. The Workspace it
/// leaves without Tabs is deleted with its index entry. Returns the source aggregate that changed.
async fn move_tab(
    tx: &mut Transaction<'_, Sqlite>,
    tab: TabId,
    from: WorkspaceId,
    to: WorkspaceId,
    position: usize,
) -> AppResult<AggregateRef> {
    let owner: String = sqlx::query_scalar("SELECT workspace_id FROM tabs WHERE id = ?")
        .bind(tab.to_string())
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(AppError::NotFound)?;
    if owner != from.to_string() {
        return Err(AppError::invalid(
            "the Tab must belong to the selected Workspace",
        ));
    }
    sqlx::query(
        "UPDATE tabs SET workspace_id = ?1, revision = revision + 1,
             position = (SELECT COUNT(*) FROM tabs WHERE workspace_id = ?1)
         WHERE id = ?2",
    )
    .bind(to.to_string())
    .bind(tab.to_string())
    .execute(&mut **tx)
    .await?;
    super::commands::reorder_tabs(tx, to, tab, position).await?;
    super::commands::normalize_tab_positions(tx, from).await?;
    let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tabs WHERE workspace_id = ?")
        .bind(from.to_string())
        .fetch_one(&mut **tx)
        .await?;
    if remaining > 0 {
        bump_workspace(tx, from).await?;
        return Ok(AggregateRef::Workspace { id: from });
    }
    sqlx::query("DELETE FROM workspaces WHERE id = ?")
        .bind(from.to_string())
        .execute(&mut **tx)
        .await?;
    super::commands::normalize_workspace_positions(tx).await?;
    bump_workspace_index(tx).await?;
    Ok(AggregateRef::WorkspaceIndex)
}

pub(crate) async fn name_for<'a>(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    purpose: &str,
    name: Option<&'a Sealed>,
) -> AppResult<Option<&'a str>> {
    let Some(name) = name else {
        return Ok(None);
    };
    let (generation, actual, _) = name.parts();
    if actual != purpose || name.as_str().len() > 4096 {
        return Err(AppError::invalid("invalid sealed layout name"));
    }
    crate::host_keys::require_active_generation(db, daemon, generation).await?;
    Ok(Some(name.as_str()))
}

pub(crate) async fn workspace_daemon(
    db: &mut SqliteConnection,
    workspace: WorkspaceId,
) -> AppResult<DaemonId> {
    let id: String = sqlx::query_scalar("SELECT daemon_id FROM workspaces WHERE id = ?")
        .bind(workspace.to_string())
        .fetch_optional(db)
        .await?
        .ok_or(AppError::NotFound)?;
    parse_id(id)
}

const TERMINAL: StoredPaneContent = StoredPaneContent {
    structure: PaneStructure::Terminal,
    sealed: None,
    session_tag: None,
    subagent_tag: None,
};

/// The same Host-prepared content can start a Tab or split an existing one.
async fn validate_pane_creation(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    source: Option<PaneId>,
    content: &StoredPaneContent,
    invalid_message: &'static str,
) -> AppResult<()> {
    let allowed = match content.structure {
        PaneStructure::Terminal => true,
        PaneStructure::Git | PaneStructure::Browser { host_preview: true } => source.is_some(),
        PaneStructure::Work { source_pane_id, .. } => Some(source_pane_id) == source,
        _ => false,
    };
    if !allowed {
        return Err(AppError::invalid(invalid_message));
    }
    match crate::stored_agents::validate(db, daemon, content).await {
        Err(AppError::InvalidRequest(_)) => Err(AppError::invalid(invalid_message)),
        result => result,
    }
}

async fn insert_tab(
    db: &mut SqliteConnection,
    workspace: WorkspaceId,
    tab: TabId,
    pane: PaneId,
    name: Option<Sealed>,
    content: &StoredPaneContent,
) -> AppResult<()> {
    TabPresentation {
        name,
        ..Default::default()
    }
    .insert(
        db,
        workspace,
        tab,
        &LayoutNode::Leaf { pane_id: pane },
        None,
    )
    .await?;
    crate::stored_agents::insert(db, tab, pane, content).await
}

/// A missing sequence forces resuming clients to read the stored projection.
pub(crate) async fn snapshot_boundary(
    tx: &mut Transaction<'_, Sqlite>,
) -> AppResult<GlobalSequence> {
    let sequence: i64 = sqlx::query_scalar(
        "INSERT INTO change_log(mutation_id,batch_json) VALUES(NULL,'{}') RETURNING sequence",
    )
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query("DELETE FROM change_log WHERE sequence = ?")
        .bind(sequence)
        .execute(&mut **tx)
        .await?;
    parse_sequence(sequence)
}
