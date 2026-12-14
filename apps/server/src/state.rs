//! The shared state the Server is the authority for: Workspaces, Tabs and Panes, Hosts and settings,
//! and the sequenced change batches every client replays. A mutation runs in one SQLite
//! transaction (`mutation`) that applies its command (`commands`) to the stored aggregates
//! (`aggregates`); the Host runtime work it implies (`effects`) follows. Clients start from a
//! snapshot and replay the batches after it (`snapshot`).
mod aggregates;
mod commands;
mod effects;
mod mutation;
mod ownership;
mod snapshot;
pub(crate) mod stored_layout;
pub(crate) mod stored_names;
pub(crate) mod tab_presentation;
#[cfg(test)]
mod tests;

use axum::{Json, extract::State, http::HeaderMap};
use stoa_domain::DaemonId;
use stoa_protocol::MutationReceipt;

pub(crate) use aggregates::{bump_workspace, bump_workspace_index, host_display_name};
pub(crate) use effects::{ensure_stored_terminal, run as run_effects};
use mutation::{ORPHAN_DAEMON_OFFLINE, delete_daemon_tx, delete_orphan_daemon_tx, to_duplicate};
pub use snapshot::{latest_sequence, oldest_replay_sequence, replay_after};

/// Removes a Host from the Server, closes its Daemon, client and guest streams, and asks every
/// connected client to refresh its scope and snapshot.
pub(crate) async fn delete_daemon(state: &AppState, daemon_id: DaemonId) -> AppResult<()> {
    let (sequence, deleted) = delete_daemon_tx(&state.pool, daemon_id, &state.hub).await?;
    finish_deleted_daemon(state, daemon_id, sequence, deleted).await;
    Ok(())
}

/// Removes Hosts that no bundle may use and that have been offline for 14 days without a live
/// invitation or pending relink session.
pub(crate) async fn sweep_orphan_daemons(state: &AppState) -> AppResult<u64> {
    let statuses = state.hub.daemon_statuses().await;
    let candidates = sqlx::query_scalar::<_, String>(
        "SELECT d.id FROM daemons d
         WHERE COALESCE(d.last_seen_at, d.created_at)
               <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)
           AND NOT EXISTS (SELECT 1 FROM access_grants g WHERE g.daemon_id = d.id)
           AND NOT EXISTS (
               SELECT 1 FROM access_invites i
               WHERE i.daemon_id = d.id
                 AND i.redeemed_at IS NULL
                 AND i.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           )
           AND NOT EXISTS (
               SELECT 1 FROM daemon_install_sessions s
               WHERE s.requested_daemon_id = d.id
                 AND s.status = 'pending'
                 AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           )",
    )
    .bind(ORPHAN_DAEMON_OFFLINE)
    .fetch_all(&state.pool)
    .await?;
    let mut removed = 0;
    for raw in candidates {
        let daemon_id: DaemonId = raw.parse().map_err(|error| {
            crate::error::AppError::internal(format!("stored daemon ID: {error}"))
        })?;
        if statuses
            .get(&daemon_id)
            .is_some_and(|status| *status != stoa_protocol::DaemonConnectionStatus::Offline)
        {
            continue;
        }
        let Some((sequence, deleted)) =
            delete_orphan_daemon_tx(&state.pool, daemon_id, &state.hub).await?
        else {
            continue;
        };
        finish_deleted_daemon(state, daemon_id, sequence, deleted).await;
        removed += 1;
    }
    Ok(removed)
}

async fn finish_deleted_daemon(
    state: &AppState,
    daemon_id: DaemonId,
    sequence: stoa_domain::GlobalSequence,
    deleted: commands::DeletedDaemon,
) {
    for share_id in deleted.share_ids {
        state.shares.revoke(share_id);
    }
    for pane_id in &deleted.pane_ids {
        state.hub.remove_agent_status(*pane_id).await;
    }
    state
        .hub
        .disconnect_terminal_clients(&deleted.pane_ids)
        .await;
    state.hub.disconnect_agent_clients(&deleted.pane_ids).await;
    state.hub.forget_daemon(daemon_id).await;
    state.host_previews.forget_daemon(daemon_id).await;
    state
        .hub
        .send(stoa_protocol::ServerMessage::SnapshotRequired { sequence });
    if deleted.had_pending_installs {
        state
            .hub
            .send(stoa_protocol::ServerMessage::PendingInstallsChanged {
                daemon_id: Some(daemon_id),
            });
    }
}

/// Every Workspace in the Server's order.
pub(crate) async fn workspace_order(
    pool: &sqlx::SqlitePool,
) -> AppResult<Vec<stoa_domain::WorkspaceId>> {
    Ok(
        aggregates::load_workspace_index(&mut *pool.acquire().await?)
            .await?
            .workspace_ids,
    )
}

use crate::{AppState, auth::require_origin, error::AppResult};

pub async fn bootstrap(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> AppResult<axum::response::Response> {
    use crate::{error::AppError, sealed_sites::ClientSite};
    use sqlx::Row;
    use stoa_protocol::{
        BootstrapSnapshot, DaemonConnectionStatus, Sealed, StoredDaemonProjection,
    };

    let started = std::time::Instant::now();
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    let stored = delivery.stored(&access.session_hash).await?;
    let mut tx = state.pool.begin().await?;
    let sequence = snapshot::current_sequence(&mut tx).await?;
    let mut workspace_index = aggregates::load_workspace_index(&mut tx).await?;
    let layout = stored_layout::load(&mut tx, None).await?;
    let rows = sqlx::query(
        "SELECT id, sealed_profile, revision, last_seen_at FROM daemons ORDER BY created_at, id",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;

    let check = |host, site, value: Option<Sealed>| {
        value
            .map(|value| stored.check(host, site, value))
            .transpose()
    };
    let live = state.hub.daemon_runtime_info().await;
    let mut daemons = Vec::new();
    for row in rows {
        let id = aggregates::parse_id(row.try_get("id")?)?;
        if !access.allows(id) {
            continue;
        }
        daemons.push(StoredDaemonProjection {
            id,
            profile: check(
                id,
                ClientSite::HostProfile,
                stored_layout::sealed_column(&row, "sealed_profile")?,
            )?,
            revision: aggregates::parse_revision(row.try_get("revision")?)?,
            status: live
                .get(&id)
                .map_or(DaemonConnectionStatus::Offline, |entry| entry.status),
            sleeping: state.hub.daemon_sleeping(id).await,
            last_seen_at: row.try_get("last_seen_at")?,
        });
    }

    let (mut workspaces, mut tabs) = (Vec::new(), Vec::new());
    let mut owners = std::collections::HashMap::new();
    let mut visible_panes = std::collections::HashSet::new();
    for workspace in layout.workspaces {
        let host = workspace.daemon_id;
        if !access.allows(host) {
            continue;
        }
        owners.insert(workspace.id, host);
        workspaces.push(stoa_domain::Workspace {
            id: workspace.id,
            daemon_id: host,
            revision: workspace.revision,
            tab_ids: workspace.tab_ids,
            forked: workspace.forked,
            name: check(host, ClientSite::WorkspaceName, workspace.name)?,
        });
    }
    for tab in layout.tabs {
        let Some(&host) = owners.get(&tab.workspace_id) else {
            continue;
        };
        let panes = tab
            .panes
            .into_iter()
            .map(|(id, pane)| {
                visible_panes.insert(id);
                Ok((
                    id,
                    stoa_domain::Pane {
                        id,
                        content: stoa_protocol::StoredPaneContent {
                            structure: pane.content.structure,
                            sealed: check(host, ClientSite::PaneContent, pane.content.sealed)?,
                            session_tag: pane.content.session_tag,
                            subagent_tag: pane.content.subagent_tag,
                        },
                    },
                ))
            })
            .collect::<Result<_, AppError>>()?;
        tabs.push(stoa_domain::Tab {
            id: tab.id,
            workspace_id: tab.workspace_id,
            revision: tab.revision,
            layout: tab.layout,
            panes,
            name: check(host, ClientSite::TabName, tab.name)?,
            forked: tab.forked,
        });
    }
    workspace_index
        .workspace_ids
        .retain(|id| owners.contains_key(id));
    let mut agent_statuses = state.hub.agent_statuses().await;
    agent_statuses.retain(|status| visible_panes.contains(&status.pane_id));
    crate::visibility::View::new(&state.pool, &access.scope, access.device.bundle_id)
        .personalize(&mut agent_statuses)
        .await?;
    let mut sealed_runtime = Vec::new();
    for report in state.hub.sealed_runtime(&access.scope).await {
        if let Ok(sealed) = delivery.check(report.daemon_id, report.sealed, None).await {
            sealed_runtime.push(stoa_protocol::SealedRuntimeProjection {
                daemon_id: report.daemon_id,
                sealed,
            });
        }
    }
    let mut jobs = state.hub.host_jobs_summaries().await;
    jobs.retain(|entry| access.allows(entry.daemon_id));
    tracing::info!(
        elapsed_ms = started.elapsed().as_millis(),
        workspaces = workspaces.len(),
        tabs = tabs.len(),
        daemons = daemons.len(),
        "bootstrap snapshot ready"
    );
    crate::key_delivery::response(
        BootstrapSnapshot {
            daemons,
            workspaces,
            tabs,
            workspace_index,
            sequence,
            agent_statuses,
            sealed_runtime,
            host_jobs: jobs,
            terminal_commands: Vec::new(),
            terminal_directories: Vec::new(),
            host_agents: Vec::new(),
            host_preview_enabled: state.config.browser_base.is_some(),
            host_preview_embed_enabled: state.config.can_embed_host_preview(),
        },
        delivery,
    )
}

pub async fn mutate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<stoa_protocol::StoredMutationRequest>,
) -> AppResult<Json<MutationReceipt>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_access(&state, &headers).await?;
    Ok(Json(stored_names::apply(&state, request, &access).await?))
}
/// A receipt is safe to recover after its target disappears. It identifies the same
/// device and Web client that submitted the command and contains no command payload.
pub async fn mutation_result(
    State(state): State<AppState>,
    axum::extract::Path((client_id, mutation_id)): axum::extract::Path<(
        stoa_domain::ClientId,
        stoa_domain::MutationId,
    )>,
    headers: HeaderMap,
) -> AppResult<Json<Option<MutationReceipt>>> {
    let access = crate::access::require_access(&state, &headers).await?;
    let receipt: Option<String> = sqlx::query_scalar(
        "SELECT receipt_json FROM mutation_receipts WHERE mutation_id = ? AND client_id = ? AND device_id = ?",
    ).bind(mutation_id.to_string()).bind(client_id.to_string()).bind(access.device.id.to_string())
        .fetch_optional(&state.pool).await?;
    let receipt = receipt
        .map(|json| {
            serde_json::from_str::<MutationReceipt>(&json)
                .map(to_duplicate)
                .map_err(|_| crate::error::AppError::internal("invalid mutation receipt"))
        })
        .transpose()?;
    Ok(Json(receipt))
}
