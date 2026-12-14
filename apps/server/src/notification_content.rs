//! The notification ledger routes opaque Host-generated content.
use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use sqlx::Row;
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{AgentNotice, NoticeLabel, NoticeLocation, Sealed, StoredIdentity};

use crate::{
    AppState,
    error::{AppError, AppResult},
};

pub(crate) async fn location(
    State(state): State<AppState>,
    Path((daemon, pane)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
) -> AppResult<Json<NoticeLocation>> {
    crate::auth::authenticate_daemon(&state, daemon, &headers).await?;
    let row = sqlx::query(
        "SELECT w.sealed_name AS workspace_name, w.forked AS workspace_forked,
                (SELECT count(*) FROM workspaces preceding WHERE preceding.daemon_id = w.daemon_id
                   AND (preceding.position, preceding.id) < (w.position, w.id)) AS workspace_position,
                (SELECT value FROM json_tree(t.layout_json)
                   WHERE key = 'paneId' ORDER BY fullkey LIMIT 1) AS first_tab_pane_id,
                t.forked AS tab_forked, w.sealed_ai_title AS workspace_title, w.sealed_manual_title AS workspace_manual,
                t.sealed_name AS tab_name, t.sealed_ai_title AS tab_title, t.sealed_manual_title AS tab_manual,
                p.sealed_ai_title AS pane_title, p.sealed_ai_description AS pane_description,
                p.sealed_manual_title AS pane_manual, p.sealed_native_title AS pane_native,
                p.native_title_named, d.sealed_profile
         FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
         JOIN daemons d ON d.id = w.daemon_id WHERE d.id = ? AND p.id = ?",
    )
    .bind(daemon.to_string())
    .bind(pane.to_string())
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    let sealed = |key| -> AppResult<Option<Sealed>> {
        row.try_get::<Option<String>, _>(key)?
            .map(|value| {
                value
                    .try_into()
                    .map_err(|_| AppError::internal("invalid stored notification label"))
            })
            .transpose()
    };
    Ok(Json(NoticeLocation {
        workspace: NoticeLabel {
            forked: row.try_get("workspace_forked")?,
            name: sealed("workspace_name")?,
            title: sealed("workspace_title")?,
            manual_title: sealed("workspace_manual")?,
        },
        workspace_position: row.try_get("workspace_position")?,
        first_tab_pane_id: row
            .try_get::<Option<String>, _>("first_tab_pane_id")?
            .map(|id| {
                id.parse()
                    .map_err(|_| AppError::internal("invalid first notification Pane ID"))
            })
            .transpose()?,
        tab: NoticeLabel {
            forked: row.try_get("tab_forked")?,
            name: sealed("tab_name")?,
            title: sealed("tab_title")?,
            manual_title: sealed("tab_manual")?,
        },
        pane: StoredIdentity {
            ai_title: sealed("pane_title")?,
            ai_description: sealed("pane_description")?,
            manual_title: sealed("pane_manual")?,
            native_title: sealed("pane_native")?,
            native_title_named: row.try_get("native_title_named")?,
        },
        host_profile: sealed("sealed_profile")?,
    }))
}

pub(crate) async fn store(
    state: &AppState,
    daemon: DaemonId,
    notice: &AgentNotice,
) -> AppResult<()> {
    let (generation, purpose, _) = notice.host.parts();
    if purpose != "notice" || notice.event_key.is_empty() || notice.android.len() > 256 {
        return Err(AppError::invalid("invalid Agent notice"));
    }
    let sequence = i64::try_from(notice.runtime_sequence)
        .map_err(|_| AppError::invalid("invalid notice sequence"))?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::host_keys::require_active_generation(&mut tx, daemon, generation).await?;
    let pane = notice.pane_id.to_string();
    let epoch = notice.stream_epoch.to_string();
    let host = daemon.to_string();
    let latest = sqlx::query(
        "INSERT INTO agent_notification_contents (pane_id, event_key, recipient, sealed, stream_epoch, runtime_sequence)
         SELECT p.id, ?3, 'host', ?4, ?5, ?6
         FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
         WHERE p.id = ?1 AND w.daemon_id = ?2
         ON CONFLICT(pane_id,event_key,recipient) DO UPDATE SET sealed = excluded.sealed,
            stream_epoch = excluded.stream_epoch, runtime_sequence = excluded.runtime_sequence
         WHERE agent_notification_contents.stream_epoch < excluded.stream_epoch
            OR (agent_notification_contents.stream_epoch = excluded.stream_epoch
                AND agent_notification_contents.runtime_sequence < excluded.runtime_sequence)",
    ).bind(&pane).bind(&host).bind(&notice.event_key).bind(notice.host.as_str())
        .bind(&epoch).bind(sequence).execute(&mut *tx).await?.rows_affected();
    if latest > 0 {
        for target in &notice.android {
            let envelope = serde_json::to_string(target)
                .map_err(|_| AppError::invalid("invalid Android notice"))?;
            if envelope.len() > 4096 {
                continue;
            }
            sqlx::query(
                "INSERT INTO agent_notification_contents (pane_id, event_key, recipient, sealed, stream_epoch, runtime_sequence)
                 SELECT ?1, ?2, ci.id, ?4, ?5, ?6
                 FROM client_installations ci JOIN access_devices d ON d.id = ci.device_id
                   JOIN access_grants a ON a.bundle_id = d.bundle_id WHERE ci.id = ?3 AND a.daemon_id = ?7
                 ON CONFLICT(pane_id,event_key,recipient) DO UPDATE SET sealed = excluded.sealed,
                    stream_epoch = excluded.stream_epoch, runtime_sequence = excluded.runtime_sequence",
            ).bind(&pane).bind(&notice.event_key).bind(target.installation_id.to_string())
                .bind(envelope).bind(&epoch).bind(sequence).bind(&host).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}
