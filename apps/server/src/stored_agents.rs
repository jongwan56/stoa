//! Writes Daemon-owned Pane state using only structure, authenticated Host values and tags.
use sqlx::{Sqlite, SqliteConnection, Transaction};
use stoa_domain::{DaemonId, LayoutNode, PaneId, SplitAxis, TabId, WorkspaceId};
use stoa_protocol::{
    PaneStructure, Sealed, SealedTag, ServerMessage, StoredPane, StoredPaneContent,
};

use crate::{
    AppError, AppResult, AppState,
    state::{
        stored_names::{load_tab, persist_layout, snapshot_boundary},
        tab_presentation::TabPresentation,
    },
};

pub(crate) async fn link_tags(
    db: &mut SqliteConnection,
    host: &str,
    previous: &str,
    current: &str,
) -> AppResult<()> {
    sqlx::query("INSERT OR IGNORE INTO pane_tag_aliases(daemon_id, previous_tag, current_tag) VALUES (?, ?, ?)")
        .bind(host).bind(previous).bind(current).execute(db).await?;
    Ok(())
}

fn identity_tag(content: &StoredPaneContent) -> Option<&SealedTag> {
    content
        .session_tag
        .as_ref()
        .or(content.subagent_tag.as_ref())
}

pub(crate) async fn link_retiring_tags(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    content: &StoredPaneContent,
    retiring: &[SealedTag],
) -> AppResult<()> {
    let Some(current) = identity_tag(content) else {
        return if retiring.is_empty() {
            Ok(())
        } else {
            Err(AppError::invalid("unexpected retiring Pane tags"))
        };
    };
    let mut generations = std::collections::BTreeMap::new();
    for tag in retiring {
        if tag.generation() >= current.generation()
            || generations.insert(tag.generation(), tag).is_some()
        {
            return Err(AppError::invalid("invalid retiring Pane tags"));
        }
    }
    let host = daemon.to_string();
    let required: Vec<u32> = sqlx::query_scalar(
        "SELECT generation FROM host_key_generations WHERE daemon_id = ? AND state = 'retiring'",
    )
    .bind(&host)
    .fetch_all(&mut *db)
    .await?;
    for generation in required {
        let prior = generations
            .get(&generation)
            .ok_or(AppError::KeyGenerationStale)?;
        link_tags(db, &host, prior.as_str(), current.as_str()).await?;
    }
    Ok(())
}

pub(crate) async fn existing(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    content: &StoredPaneContent,
) -> AppResult<Option<PaneId>> {
    let Some(tag) = identity_tag(content) else {
        return Ok(None);
    };
    let result: Option<String> = sqlx::query_scalar(
        "WITH RECURSIVE equivalent(tag) AS (
            SELECT ?3 UNION
            SELECT CASE WHEN a.previous_tag = e.tag THEN a.current_tag ELSE a.previous_tag END
              FROM equivalent e JOIN pane_tag_aliases a ON a.daemon_id = ?1
               AND (a.previous_tag = e.tag OR a.current_tag = e.tag)
         )
         SELECT p.id FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
         WHERE w.daemon_id = ?1 AND CASE WHEN ?2 THEN p.session_tag ELSE p.subagent_tag END IN (SELECT tag FROM equivalent)
         ORDER BY p.id LIMIT 1",
    ).bind(daemon.to_string()).bind(content.session_tag.is_some()).bind(tag.as_str()).fetch_optional(db).await?;
    result
        .map(|id| {
            id.parse()
                .map_err(|_| AppError::internal("invalid stored Pane ID"))
        })
        .transpose()
}

pub(crate) async fn validate(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    content: &StoredPaneContent,
) -> AppResult<()> {
    if !content.is_valid() {
        return Err(AppError::invalid("invalid sealed Pane"));
    }
    if let Some(value) = &content.sealed {
        crate::host_keys::require_active_generation(db, daemon, value.parts().0).await?;
    }
    Ok(())
}

pub(crate) async fn insert(
    db: &mut SqliteConnection,
    tab: TabId,
    id: PaneId,
    content: &StoredPaneContent,
) -> AppResult<()> {
    let structure = serde_json::to_string(&content.structure)
        .map_err(|_| AppError::internal("invalid Pane structure"))?;
    sqlx::query("INSERT INTO panes(id, tab_id, structure_json, sealed_content, session_tag, subagent_tag) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id.to_string()).bind(tab.to_string()).bind(structure)
        .bind(content.sealed.as_ref().map(Sealed::as_str))
        .bind(content.session_tag.as_ref().map(SealedTag::as_str))
        .bind(content.subagent_tag.as_ref().map(SealedTag::as_str))
        .execute(db).await?;
    Ok(())
}

pub(crate) async fn replace(
    db: &mut SqliteConnection,
    id: PaneId,
    old: PaneStructure,
    content: &StoredPaneContent,
    clear_identity: bool,
) -> AppResult<()> {
    let structure = serde_json::to_string(&content.structure)
        .map_err(|_| AppError::internal("invalid Pane structure"))?;
    let changed = sqlx::query(
        "UPDATE panes SET structure_json = ?1, sealed_content = ?2,
                     session_tag = ?3, subagent_tag = ?4,
                     sealed_ai_title = CASE WHEN ?5 THEN NULL ELSE sealed_ai_title END,
                     sealed_ai_description = CASE WHEN ?5 THEN NULL ELSE sealed_ai_description END,
                     sealed_native_title = CASE WHEN ?5 THEN NULL ELSE sealed_native_title END,
                     native_title_named = CASE WHEN ?5 THEN 0 ELSE native_title_named END
         WHERE id = ?6 AND json_extract(structure_json, '$.type') = json_extract(?7, '$.type')
           AND json_extract(structure_json, '$.sessionBound') IS json_extract(?7, '$.sessionBound')",
    ).bind(structure).bind(content.sealed.as_ref().map(Sealed::as_str))
      .bind(content.session_tag.as_ref().map(SealedTag::as_str)).bind(content.subagent_tag.as_ref().map(SealedTag::as_str))
      .bind(clear_identity).bind(id.to_string())
      .bind(serde_json::to_string(&old).map_err(|_| AppError::internal("invalid original Pane structure"))?)
      .execute(db).await?.rows_affected();
    if changed != 1 {
        return Err(AppError::Conflict("Pane structure changed".into()));
    }
    Ok(())
}

pub(crate) async fn split(
    db: &mut SqliteConnection,
    daemon: DaemonId,
    tab_id: TabId,
    target: PaneId,
    pane_id: PaneId,
    content: StoredPaneContent,
    axis: SplitAxis,
) -> AppResult<()> {
    let mut tab = load_tab(db, daemon, tab_id).await?;
    tab.split_pane(
        target,
        StoredPane {
            id: pane_id,
            content: content.clone(),
        },
        axis,
        5000,
    )
    .map_err(|error| AppError::invalid(error.to_string()))?;
    insert(db, tab.id, pane_id, &content).await?;
    persist_layout(db, &tab).await
}

pub(crate) async fn new_tab(
    db: &mut SqliteConnection,
    workspace: WorkspaceId,
    tab: TabId,
    pane: PaneId,
    content: &StoredPaneContent,
) -> AppResult<()> {
    TabPresentation::default()
        .insert(
            db,
            workspace,
            tab,
            &LayoutNode::Leaf { pane_id: pane },
            None,
        )
        .await?;
    insert(db, tab, pane, content).await
}

async fn insert_workspace(
    tx: &mut Transaction<'_, Sqlite>,
    daemon: DaemonId,
    workspace: WorkspaceId,
    name: Option<&str>,
    forked: bool,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO workspaces(id, daemon_id, sealed_name, position, forked)
         VALUES (?, ?, ?, (SELECT COUNT(*) FROM workspaces), ?)",
    )
    .bind(workspace.to_string())
    .bind(daemon.to_string())
    .bind(name)
    .bind(forked)
    .execute(&mut **tx)
    .await?;
    crate::state::bump_workspace_index(tx).await?;
    Ok(())
}

pub(crate) async fn new_workspace(
    tx: &mut Transaction<'_, Sqlite>,
    daemon: DaemonId,
    workspace: WorkspaceId,
    tab: TabId,
    pane: PaneId,
    name: Option<&Sealed>,
    content: &StoredPaneContent,
) -> AppResult<()> {
    let name = crate::state::stored_names::name_for(tx, daemon, "workspace.name", name).await?;
    insert_workspace(tx, daemon, workspace, name, false).await?;
    new_tab(tx, workspace, tab, pane, content).await
}

pub(crate) async fn new_fork_workspace(
    tx: &mut Transaction<'_, Sqlite>,
    daemon: DaemonId,
    workspace: WorkspaceId,
    tab: TabId,
    pane: PaneId,
    content: &StoredPaneContent,
) -> AppResult<()> {
    insert_workspace(tx, daemon, workspace, None, true).await?;
    TabPresentation {
        forked: true,
        ..Default::default()
    }
    .insert(
        tx,
        workspace,
        tab,
        &LayoutNode::Leaf { pane_id: pane },
        None,
    )
    .await?;
    insert(tx, tab, pane, content).await
}

pub(crate) async fn publish(
    state: &AppState,
    mut tx: Transaction<'static, Sqlite>,
) -> AppResult<()> {
    let sequence = snapshot_boundary(&mut tx).await?;
    tx.commit().await?;
    state.hub.send(ServerMessage::SnapshotRequired { sequence });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::harness::{
        add_host_with_credential, add_key, add_workspace, config, database, mutate_layout, seal,
        seal_generation, seal_pane, stored_request, tag,
    };
    use axum::{
        Json,
        extract::{Path, State},
        http::HeaderMap,
    };
    use stoa_domain::PaneContent;
    use stoa_protocol::{StoredAgentCreate, StoredNameCommand};
    use uuid::Uuid;

    fn previous_session(session: &str) -> StoredPaneContent {
        seal_pane(&PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: Some(session.into()),
            origin: None,
        })
    }

    fn active_session(session: &str) -> StoredPaneContent {
        StoredPaneContent {
            structure: PaneStructure::RootAgent {
                session_bound: true,
            },
            sealed: Some(seal_generation(
                2,
                "pane.content",
                serde_json::json!({
                    "provider":"codex", "providerSessionId":session,
                }),
            )),
            session_tag: Some(tag(2, "session", ("codex", session))),
            subagent_tag: None,
        }
    }

    async fn rotate(pool: &sqlx::SqlitePool, host: DaemonId) {
        sqlx::query("UPDATE host_key_generations SET state = 'retiring' WHERE daemon_id = ?")
            .bind(host.to_string())
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO host_key_generations (daemon_id,generation,removal_revision,previous_active,commitment,signature,state)
                     VALUES (?,2,0,1,'next','next','active')")
            .bind(host.to_string()).execute(pool).await.unwrap();
    }

    async fn create(
        state: &AppState,
        daemon: DaemonId,
        pane: PaneId,
        session: &str,
        match_previous: bool,
    ) -> AppResult<PaneId> {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer rotating-agent".parse().unwrap());
        Ok(crate::agent_panes::create(
            State(state.clone()),
            Path(daemon),
            headers,
            Json(StoredAgentCreate {
                operation_id: Uuid::now_v7(),
                source_pane_id: pane,
                content: active_session(session),
                retiring_tags: previous_session(session)
                    .session_tag
                    .into_iter()
                    .filter(|_| match_previous)
                    .collect(),
            }),
        )
        .await?
        .0
        .pane_id)
    }

    #[tokio::test]
    async fn active_agent_publication_matches_the_open_retiring_session() {
        let pool = database().await;
        let host = add_host_with_credential(&pool, "rotating-agent").await;
        add_key(&pool, host).await;
        let (_, _, existing_pane) = add_workspace(&pool, host, "Existing").await;
        let (_, _, incoming) = add_workspace(&pool, host, "Incoming").await;
        crate::tests::harness::replace_fixture_pane(
            &pool,
            existing_pane,
            PaneContent::RootAgent {
                provider: "codex".into(),
                provider_session_id: Some("same".into()),
                origin: None,
            },
        )
        .await;
        rotate(&pool, host).await;
        let state = AppState::new(pool.clone(), config());

        assert_ne!(
            active_session("same").session_tag,
            previous_session("same").session_tag
        );
        assert!(matches!(
            create(&state, host, incoming, "same", false).await,
            Err(AppError::KeyGenerationStale)
        ));
        assert_eq!(
            create(&state, host, incoming, "same", true).await.unwrap(),
            existing_pane
        );
        assert_eq!(
            crate::panes::PaneLocation::load(&pool, incoming)
                .await
                .unwrap()
                .structure()
                .unwrap(),
            PaneStructure::Terminal
        );
        assert_eq!(
            create(&state, host, incoming, "different", true)
                .await
                .unwrap(),
            incoming
        );
    }

    #[tokio::test]
    async fn restore_matches_a_retiring_archive_against_a_new_active_pane() {
        let pool = database().await;
        let host = add_host_with_credential(&pool, "rotating-agent").await;
        add_key(&pool, host).await;
        let (workspace, _, old) = add_workspace(&pool, host, "Old").await;
        crate::tests::harness::replace_fixture_pane(
            &pool,
            old,
            PaneContent::RootAgent {
                provider: "codex".into(),
                provider_session_id: Some("same".into()),
                origin: None,
            },
        )
        .await;
        let state = AppState::new(pool.clone(), config());
        let close = stored_request(StoredNameCommand::WorkspaceDelete {
            workspace_id: workspace,
            summary: seal("closed.summary", "old"),
            contexts: Default::default(),
        });
        let closed = close.mutation_id.as_uuid();
        mutate_layout(&state, close).await.unwrap();
        rotate(&pool, host).await;
        let (_, _, new) = add_workspace(&pool, host, "New").await;
        assert_eq!(create(&state, host, new, "same", true).await.unwrap(), new);

        let restore = stored_request(StoredNameCommand::ClosedItemRestore {
            closed_item_id: closed,
        });
        assert!(matches!(
            mutate_layout(&state, restore).await,
            Err(AppError::Conflict(_))
        ));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM workspaces")
            .fetch_one(&pool)
            .await
            .unwrap();
        let archived: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM closed_items")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!((count, archived), (1, 1));
    }
}
