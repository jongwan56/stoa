use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use sqlx::{Row, SqliteConnection};
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{
    IdentityRename, IdentityRenameReceipt, MetadataWrite, NativeIdentityWrite, PaneStructure,
    Sealed, ServerMessage, StoredIdentity, StoredIdentityView, StoredMetadataWork, StoredTab,
};

use crate::{
    AppError, AppResult, AppState,
    auth::{authenticate_daemon, require_origin},
    sealed_sites::ClientSite,
    state::stored_layout::{load, sealed_column},
};

pub async fn work(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
) -> AppResult<Json<Vec<StoredMetadataWork>>> {
    authenticate_daemon(&state, daemon, &headers).await?;
    let mut tx = state.pool.begin().await?;
    let layout = load(&mut tx, Some(daemon)).await?;
    let identities = daemon_identities(&mut tx, daemon).await?;
    tx.commit().await?;

    let mut by_workspace = HashMap::<_, Vec<StoredTab>>::new();
    for mut tab in layout.tabs {
        let browser: Vec<_> = tab
            .panes
            .values()
            .filter(|pane| matches!(pane.content.structure, PaneStructure::Browser { .. }))
            .map(|pane| pane.id)
            .collect();
        let revision = tab.revision;
        if browser
            .into_iter()
            .any(|id| tab.close_pane(id).unwrap_or(true))
        {
            continue;
        }
        tab.revision = revision;
        by_workspace.entry(tab.workspace_id).or_default().push(tab);
    }
    let mut result = Vec::new();
    let mut owners = HashMap::new();
    for mut workspace in layout.workspaces {
        let Some(tabs) = by_workspace.remove(&workspace.id) else {
            continue;
        };
        owners.insert(workspace.id.as_uuid(), result.len());
        workspace.tab_ids = tabs.iter().map(|tab| tab.id).collect();
        for tab in &tabs {
            owners.insert(tab.id.as_uuid(), result.len());
            for pane in tab.panes.keys() {
                owners.insert(pane.as_uuid(), result.len());
            }
        }
        result.push(StoredMetadataWork {
            workspace,
            tabs,
            identities: Vec::new(),
        });
    }
    for identity in identities {
        if let Some(&index) = owners.get(&identity.id) {
            result[index].identities.push(identity);
        }
    }
    Ok(Json(result))
}

const IDENTITIES: &str = "SELECT w.id, w.sealed_ai_title AS ai_title, w.sealed_ai_description AS ai_description,
    w.sealed_manual_title AS manual_title, NULL AS native_title, 0 AS native_title_named,
    w.identity_revision, w.daemon_id
    FROM workspaces w JOIN daemons d ON d.id = w.daemon_id
    UNION ALL SELECT t.id, t.sealed_ai_title, t.sealed_ai_description, t.sealed_manual_title, NULL, 0,
    t.identity_revision, w.daemon_id FROM tabs t JOIN workspaces w ON w.id = t.workspace_id
    JOIN daemons d ON d.id = w.daemon_id
    UNION ALL SELECT p.id, p.sealed_ai_title, p.sealed_ai_description, p.sealed_manual_title,
    p.sealed_native_title, p.native_title_named, p.identity_revision, w.daemon_id
    FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
    JOIN daemons d ON d.id = w.daemon_id";

const IDENTITY_DAEMON: &str = "SELECT w.daemon_id, 'workspace' FROM workspaces w WHERE w.id = ?1
    UNION ALL SELECT w.daemon_id, 'tab' FROM tabs t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?1
    UNION ALL SELECT w.daemon_id, 'pane' FROM panes p JOIN tabs t ON t.id = p.tab_id
    JOIN workspaces w ON w.id = t.workspace_id WHERE p.id = ?1";

pub(crate) async fn daemon_identities(
    connection: &mut SqliteConnection,
    daemon: DaemonId,
) -> AppResult<Vec<StoredIdentityView>> {
    let rows = sqlx::QueryBuilder::new("SELECT * FROM (")
        .push(IDENTITIES)
        .push(") WHERE daemon_id = ")
        .push_bind(daemon.to_string())
        .build()
        .fetch_all(connection)
        .await?;
    rows.into_iter().map(identity_view).collect()
}

fn identity_view(row: sqlx::sqlite::SqliteRow) -> AppResult<StoredIdentityView> {
    let invalid = |_| AppError::internal("invalid stored identity ID");
    Ok(StoredIdentityView {
        id: row
            .try_get::<String, _>("id")?
            .parse()
            .map_err(|_| AppError::internal("invalid stored identity ID"))?,
        daemon_id: row
            .try_get::<String, _>("daemon_id")?
            .parse()
            .map_err(invalid)?,
        fields: StoredIdentity {
            ai_title: sealed_column(&row, "ai_title")?,
            ai_description: sealed_column(&row, "ai_description")?,
            manual_title: sealed_column(&row, "manual_title")?,
            native_title: sealed_column(&row, "native_title")?,
            native_title_named: row.try_get("native_title_named")?,
        },
        revision: row.try_get("identity_revision")?,
    })
}

pub async fn list(State(state): State<AppState>, headers: HeaderMap) -> AppResult<Response> {
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    let stored = delivery.stored(&access.session_hash).await?;
    let mut result = Vec::new();
    let mut connection = state.pool.acquire().await?;
    for &daemon in access.scope.daemons() {
        for item in daemon_identities(&mut connection, daemon).await? {
            let check = |site, value: Option<Sealed>| {
                value
                    .map(|value| stored.check(daemon, site, value))
                    .transpose()
            };
            let fields = item.fields;
            result.push(StoredIdentityView {
                id: item.id,
                daemon_id: daemon,
                revision: item.revision,
                fields: StoredIdentity {
                    ai_title: check(ClientSite::AiTitle, fields.ai_title)?,
                    ai_description: check(ClientSite::AiDescription, fields.ai_description)?,
                    manual_title: check(ClientSite::ManualTitle, fields.manual_title)?,
                    native_title: check(ClientSite::NativeTitle, fields.native_title)?,
                    native_title_named: fields.native_title_named,
                },
            });
        }
    }
    crate::key_delivery::response(result, delivery)
}

async fn validate(
    connection: &mut SqliteConnection,
    daemon: DaemonId,
    purpose: &str,
    value: Option<&Sealed>,
) -> AppResult<()> {
    if let Some(value) = value {
        let (generation, actual, _) = value.parts();
        if actual != purpose || value.as_str().len() > 4096 {
            return Err(AppError::invalid("invalid sealed title"));
        }
        crate::host_keys::require_active_generation(connection, daemon, generation).await?;
    }
    Ok(())
}

pub async fn rename(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<IdentityRename>,
) -> AppResult<Json<IdentityRenameReceipt>> {
    require_origin(&headers, &state.config.allowed_origin)?;
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let (daemon, kind): (String, String) = sqlx::query_as(IDENTITY_DAEMON)
        .bind(input.id.to_string())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound)?;
    let daemon = daemon
        .parse()
        .map_err(|_| AppError::internal("invalid identity Host"))?;
    access.require_daemon(daemon)?;
    validate(
        &mut tx,
        daemon,
        "identity.manualTitle",
        input.title.as_ref(),
    )
    .await?;
    let sql = match kind.as_str() {
        "workspace" => {
            "UPDATE workspaces SET sealed_manual_title = ?, identity_revision = identity_revision + 1 WHERE id = ? AND identity_revision = ?"
        }
        "tab" => {
            "UPDATE tabs SET sealed_manual_title = ?, identity_revision = identity_revision + 1 WHERE id = ? AND identity_revision = ?"
        }
        "pane" => {
            "UPDATE panes SET sealed_manual_title = ?, identity_revision = identity_revision + 1 WHERE id = ? AND identity_revision = ?"
        }
        _ => return Err(AppError::internal("invalid identity kind")),
    };
    let changed = sqlx::query(sql)
        .bind(input.title.as_ref().map(Sealed::as_str))
        .bind(input.id.to_string())
        .bind(input.expected_revision)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if changed != 1 {
        return Err(AppError::Conflict(stoa_text::text!(
            "server.panes.titleChanged"
        )));
    }
    tx.commit().await?;
    drop(delivery);
    state.hub.send(ServerMessage::IdentitiesChanged);
    Ok(Json(IdentityRenameReceipt { ok: true }))
}

pub async fn complete(
    State(state): State<AppState>,
    Path(daemon): Path<DaemonId>,
    headers: HeaderMap,
    Json(input): Json<MetadataWrite>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon, &headers).await?;
    if input.identities.len() > 500 {
        return Err(AppError::invalid("too many generated identities"));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let workspace = input.workspace.to_string();
    let matches: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id = ? AND daemon_id = ? AND revision = ?)",
    )
    .bind(&workspace)
    .bind(daemon.to_string())
    .bind(input.workspace_revision.get() as i64)
    .fetch_one(&mut *tx)
    .await?;
    if !matches {
        return Err(AppError::Conflict("metadata source changed".into()));
    }
    let actual: Vec<(String, i64)> = sqlx::query_as(
        "SELECT t.id, t.revision FROM tabs t WHERE t.workspace_id = ?
         AND EXISTS(SELECT 1 FROM panes p WHERE p.tab_id = t.id AND json_extract(p.structure_json, '$.type') != 'browser')",
    ).bind(&workspace).fetch_all(&mut *tx).await?;
    if actual.len() != input.tabs.len()
        || input
            .tabs
            .iter()
            .any(|(id, revision)| !actual.contains(&(id.to_string(), revision.get() as i64)))
    {
        return Err(AppError::Conflict("metadata layout changed".into()));
    }
    let mut seen = HashSet::new();
    for identity in input.identities {
        if !seen.insert(identity.id) || identity.title.is_some() != identity.description.is_some() {
            return Err(AppError::invalid("invalid generated identity"));
        }
        validate(&mut tx, daemon, "identity.aiTitle", identity.title.as_ref()).await?;
        validate(
            &mut tx,
            daemon,
            "identity.aiDescription",
            identity.description.as_ref(),
        )
        .await?;
        let id = identity.id.to_string();
        let mut affected = 0;
        for sql in [
            "UPDATE workspaces SET sealed_ai_title = ?1, sealed_ai_description = ?2 WHERE id = ?3 AND id = ?4",
            "UPDATE tabs SET sealed_ai_title = ?1, sealed_ai_description = ?2 WHERE id = ?3 AND workspace_id = ?4
               AND EXISTS(SELECT 1 FROM panes p WHERE p.tab_id = tabs.id AND json_extract(p.structure_json, '$.type') != 'browser')",
            "UPDATE panes SET sealed_ai_title = ?1, sealed_ai_description = ?2
               WHERE id = ?3 AND tab_id IN (SELECT id FROM tabs WHERE workspace_id = ?4)
                 AND json_extract(structure_json, '$.type') != 'browser'",
        ] {
            affected += sqlx::query(sql).bind(identity.title.as_ref().map(Sealed::as_str))
                .bind(identity.description.as_ref().map(Sealed::as_str)).bind(&id).bind(&workspace)
                .execute(&mut *tx).await?.rows_affected();
        }
        if affected != 1 {
            return Err(AppError::invalid("identity outside source"));
        }
    }
    tx.commit().await?;
    state.hub.send(ServerMessage::IdentitiesChanged);
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn native(
    State(state): State<AppState>,
    Path((daemon, pane)): Path<(DaemonId, PaneId)>,
    headers: HeaderMap,
    Json(input): Json<NativeIdentityWrite>,
) -> AppResult<StatusCode> {
    authenticate_daemon(&state, daemon, &headers).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::host_keys::require_active_generation(&mut tx, daemon, input.generation).await?;
    validate(
        &mut tx,
        daemon,
        "identity.nativeTitle",
        input.title.as_ref(),
    )
    .await?;
    if (input.named || input.clear_manual) && input.title.is_none() {
        return Err(AppError::invalid("missing named native title"));
    }
    let rows = sqlx::query(
        "UPDATE panes SET sealed_native_title = ?1, native_title_named = ?2,
              sealed_manual_title = CASE WHEN ?3 THEN NULL ELSE sealed_manual_title END,
              identity_revision = identity_revision + 1
         WHERE id = ?4 AND identity_revision = ?5 AND tab_id IN (
            SELECT t.id FROM tabs t JOIN workspaces w ON w.id = t.workspace_id WHERE w.daemon_id = ?6
         ) AND json_extract(structure_json, '$.type') = 'rootAgent'",
    ).bind(input.title.as_ref().map(Sealed::as_str)).bind(input.named).bind(input.clear_manual)
     .bind(pane.to_string()).bind(input.expected_revision).bind(daemon.to_string())
     .execute(&mut *tx).await?.rows_affected();
    if rows != 1 {
        return Err(AppError::Conflict("metadata source changed".into()));
    }
    tx.commit().await?;
    state.hub.send(ServerMessage::IdentitiesChanged);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header;
    use stoa_domain::{PaneId, Revision, TabId};
    use stoa_protocol::{GeneratedIdentityWrite, PaneStructure, StoredPaneContent};
    use tower::ServiceExt;

    #[tokio::test]
    async fn generated_identity_updates_accept_a_valid_workspace_over_the_default_body_limit() {
        use crate::tests::harness;
        let pool = harness::database().await;
        let host = harness::add_host_with_credential(&pool, "metadata-fixture").await;
        harness::add_key(&pool, host).await;
        let (workspace, tab, pane) = harness::add_workspace(&pool, host, "Large").await;
        let title = harness::seal("identity.aiTitle", "🧩".repeat(80));
        let description = harness::seal("identity.aiDescription", "🧩".repeat(240));
        let identity = |pane: PaneId| GeneratedIdentityWrite {
            id: pane.as_uuid(),
            title: Some(title.clone()),
            description: Some(description.clone()),
        };
        let mut update = MetadataWrite {
            workspace,
            workspace_revision: Revision::default(),
            tabs: vec![(tab, Revision::default())],
            identities: vec![identity(pane)],
        };
        let mut tx = pool.begin().await.unwrap();
        let terminal = StoredPaneContent {
            structure: PaneStructure::Terminal,
            sealed: None,
            session_tag: None,
            subagent_tag: None,
        };
        for _ in 0..200 {
            let (tab, pane) = (TabId::new(), PaneId::new());
            crate::stored_agents::new_tab(&mut tx, workspace, tab, pane, &terminal)
                .await
                .unwrap();
            update.tabs.push((tab, Revision::default()));
            update.identities.push(identity(pane));
        }
        tx.commit().await.unwrap();
        assert!(serde_json::to_vec(&update).unwrap().len() > 256 * 1024);
        let mut request = harness::post_json(
            &format!("/api/daemons/{host}/identities"),
            &update,
            None,
            None,
        );
        request.headers_mut().insert(
            header::AUTHORIZATION,
            "Bearer metadata-fixture".parse().unwrap(),
        );
        let app = crate::router(AppState::new(pool.clone(), harness::config()));
        assert_eq!(
            app.oneshot(request).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        let saved: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM panes WHERE sealed_ai_title = ? AND sealed_ai_description = ?",
        )
        .bind(title.as_str())
        .bind(description.as_str())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(saved, update.identities.len() as i64);
    }
}
