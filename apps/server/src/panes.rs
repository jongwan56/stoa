//! Where Panes are stored: the Tab and Host of each Pane, and the Panes on a Host.
use sqlx::SqlitePool;
#[cfg(test)]
use stoa_domain::PaneContent;
use stoa_domain::{DaemonId, PaneId, TabId, WorkspaceId};

use crate::error::{AppError, AppResult};

/// A stored Pane with its Tab and the Host of that Tab's Workspace. Each part is read from its
/// stored text only when asked for, so a lookup fails only on the parts it uses.
pub(crate) struct PaneLocation {
    daemon_id: String,
    workspace_id: String,
    tab_id: String,
    structure: Option<String>,
}

impl PaneLocation {
    /// `None` when the Pane does not exist.
    pub(crate) async fn find<'e>(
        pool: impl sqlx::SqliteExecutor<'e>,
        pane_id: PaneId,
    ) -> AppResult<Option<Self>> {
        let row: Option<(String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT workspaces.daemon_id, tabs.workspace_id, panes.tab_id, panes.structure_json
             FROM panes JOIN tabs ON tabs.id = panes.tab_id JOIN workspaces ON workspaces.id = tabs.workspace_id
             WHERE panes.id = ?",
        ).bind(pane_id.to_string()).fetch_optional(pool).await?;
        Ok(
            row.map(|(daemon_id, workspace_id, tab_id, structure)| Self {
                daemon_id,
                workspace_id,
                tab_id,
                structure,
            }),
        )
    }

    /// Fails with `NotFound` when the Pane does not exist.
    pub(crate) async fn load<'e>(
        pool: impl sqlx::SqliteExecutor<'e>,
        pane_id: PaneId,
    ) -> AppResult<Self> {
        Self::find(pool, pane_id).await?.ok_or(AppError::NotFound)
    }

    /// The Host of the Pane's Workspace.
    pub(crate) fn daemon_id(&self) -> AppResult<DaemonId> {
        self.daemon_id
            .parse()
            .map_err(|error| AppError::internal(format!("stored daemon id: {error}")))
    }

    /// Whether the Pane's Workspace is on `daemon_id`, comparing the stored text as a query
    /// would.
    pub(crate) fn is_on(&self, daemon_id: DaemonId) -> bool {
        self.daemon_id == daemon_id.to_string()
    }

    pub(crate) fn workspace_id(&self) -> AppResult<WorkspaceId> {
        self.workspace_id
            .parse()
            .map_err(|error| AppError::internal(format!("stored workspace id: {error}")))
    }

    pub(crate) fn tab_id(&self) -> AppResult<TabId> {
        self.tab_id
            .parse()
            .map_err(|error| AppError::internal(format!("stored tab id: {error}")))
    }

    pub(crate) fn structure(&self) -> AppResult<stoa_protocol::PaneStructure> {
        let structure = self
            .structure
            .as_deref()
            .ok_or_else(|| AppError::invalid("Pane conversion is pending"))?;
        serde_json::from_str(structure)
            .map_err(|_| AppError::internal("invalid stored Pane structure"))
    }
}

/// The Host of a Terminal Pane.
pub(crate) async fn terminal_daemon<'e>(
    pool: impl sqlx::SqliteExecutor<'e>,
    pane_id: PaneId,
) -> AppResult<DaemonId> {
    let pane = PaneLocation::load(pool, pane_id).await?;
    if pane.structure()? != stoa_protocol::PaneStructure::Terminal {
        return Err(AppError::invalid("Pane is not a terminal"));
    }
    pane.daemon_id()
}

/// The Host of any Pane; its content is not read.
pub(crate) async fn pane_daemon(pool: &SqlitePool, pane_id: PaneId) -> AppResult<DaemonId> {
    PaneLocation::load(pool, pane_id).await?.daemon_id()
}

/// The Host of a Root Agent, Subagent projection or the Host Pane.
pub(crate) async fn agent_daemon(pool: &SqlitePool, pane_id: PaneId) -> AppResult<DaemonId> {
    let pane = PaneLocation::load(pool, pane_id).await?;
    if !matches!(
        pane.structure()?,
        stoa_protocol::PaneStructure::RootAgent { .. }
            | stoa_protocol::PaneStructure::SubagentProjection { .. }
            | stoa_protocol::PaneStructure::Work { .. }
    ) {
        return Err(AppError::invalid("Pane is not a root agent"));
    }
    pane.daemon_id()
}

/// The Terminal Panes on the Host: those whose stored content is exactly the serialized
/// Terminal content.
pub(crate) async fn terminal_panes_for_daemon(
    pool: &SqlitePool,
    daemon_id: DaemonId,
) -> AppResult<Vec<PaneId>> {
    pane_ids_for_host(pool, daemon_id, "terminal", "terminal").await
}

pub(crate) async fn agent_pane_ids(
    pool: &SqlitePool,
    daemon_id: DaemonId,
) -> AppResult<Vec<PaneId>> {
    pane_ids_for_host(pool, daemon_id, "rootAgent", "subagentProjection").await
}

/// Every Pane whose browser attachments ride the Host's Agent relay: its agents and its work
/// Panes (file views and drafts).
pub(crate) async fn agent_relay_pane_ids(
    pool: &SqlitePool,
    daemon_id: DaemonId,
) -> AppResult<Vec<PaneId>> {
    let mut panes = agent_pane_ids(pool, daemon_id).await?;
    panes.extend(pane_ids_for_host(pool, daemon_id, "work", "work").await?);
    Ok(panes)
}

async fn pane_ids_for_host(
    pool: &SqlitePool,
    host: DaemonId,
    first: &str,
    second: &str,
) -> AppResult<Vec<PaneId>> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT panes.id FROM panes JOIN tabs ON tabs.id = panes.tab_id
         JOIN workspaces ON workspaces.id = tabs.workspace_id
         WHERE workspaces.daemon_id = ? AND json_extract(panes.structure_json, '$.type') IN (?, ?)
         ORDER BY workspaces.position, tabs.position, panes.rowid",
    )
    .bind(host.to_string())
    .bind(first)
    .bind(second)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|value| {
            value
                .parse()
                .map_err(|_| AppError::internal("invalid stored Pane ID"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_domain::{TabId, WorkspaceId};

    use crate::tests::harness::{open, open_pane, seal, seal_pane};

    /// Inventory queries only read the stored Pane rows and deliberately never decode the Tab layout.
    async fn tab(pool: &SqlitePool, daemon: DaemonId, panes: &[(String, serde_json::Value)]) {
        let workspace = WorkspaceId::new();
        let tab = TabId::new();
        sqlx::query("INSERT INTO workspaces(id, daemon_id, position) VALUES (?, ?, (SELECT COUNT(*) FROM workspaces))")
            .bind(workspace.to_string()).bind(daemon.to_string()).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO tabs(id, workspace_id, position, layout_json) VALUES (?, ?, 0, '{}')",
        )
        .bind(tab.to_string())
        .bind(workspace.to_string())
        .execute(pool)
        .await
        .unwrap();
        for (id, content) in panes {
            let stored = serde_json::from_value::<PaneContent>(content.clone())
                .ok()
                .map(|content| seal_pane(&content));
            let structure = stored.as_ref().map_or_else(
                || content.to_string(),
                |pane| serde_json::to_string(&pane.structure).unwrap(),
            );
            sqlx::query("INSERT INTO panes(id, tab_id, structure_json, sealed_content, session_tag, subagent_tag) VALUES (?, ?, ?, ?, ?, ?)")
                .bind(id).bind(tab.to_string()).bind(structure)
                .bind(stored.as_ref().and_then(|pane| pane.sealed.as_ref()).map(stoa_protocol::Sealed::as_str))
                .bind(stored.as_ref().and_then(|pane| pane.session_tag.as_ref()).map(stoa_protocol::SealedTag::as_str))
                .bind(stored.as_ref().and_then(|pane| pane.subagent_tag.as_ref()).map(stoa_protocol::SealedTag::as_str))
                .execute(pool).await.unwrap();
        }
    }

    fn stored(pane: PaneId, content: &PaneContent) -> (String, serde_json::Value) {
        (pane.to_string(), serde_json::to_value(content).unwrap())
    }

    async fn agents(
        pool: &SqlitePool,
        daemon: DaemonId,
    ) -> AppResult<Vec<stoa_protocol::StoredAgentPaneInventory>> {
        let stoa_protocol::DaemonServerMessage::ReconcileStoredState { agents, .. } =
            crate::state::stored_layout::inventory(pool, daemon).await?
        else {
            unreachable!()
        };
        Ok(agents)
    }

    fn root_agent(session: Option<&str>) -> PaneContent {
        PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: session.map(Into::into),
            origin: None,
        }
    }

    const UNREADABLE: &str = r#"{"type":"futurePane"}"#;

    #[tokio::test]
    async fn single_pane_lookups_check_the_kind_before_the_host() {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host(&pool).await;
        let [terminal, agent, git, unreadable] = [(); 4].map(|()| PaneId::new());
        tab(
            &pool,
            daemon,
            &[
                stored(terminal, &PaneContent::Terminal),
                stored(agent, &root_agent(None)),
                stored(
                    git,
                    &PaneContent::Git {
                        path: "/repo".into(),
                    },
                ),
                (
                    unreadable.to_string(),
                    serde_json::from_str(UNREADABLE).unwrap(),
                ),
            ],
        )
        .await;
        let invalid = |result: AppResult<DaemonId>, expected: &str| matches!(result, Err(AppError::InvalidRequest(message)) if message == expected);
        let internal = |result: AppResult<DaemonId>| matches!(result, Err(AppError::Internal(_)));

        assert_eq!(terminal_daemon(&pool, terminal).await.unwrap(), daemon);
        assert_eq!(agent_daemon(&pool, agent).await.unwrap(), daemon);
        // The Host of any Pane, whatever its content says.
        for pane in [terminal, agent, git, unreadable] {
            assert_eq!(pane_daemon(&pool, pane).await.unwrap(), daemon);
        }
        let missing = PaneId::new();
        assert!(matches!(
            terminal_daemon(&pool, missing).await,
            Err(AppError::NotFound)
        ));
        assert!(matches!(
            agent_daemon(&pool, missing).await,
            Err(AppError::NotFound)
        ));
        assert!(matches!(
            pane_daemon(&pool, missing).await,
            Err(AppError::NotFound)
        ));
        for pane in [agent, git] {
            assert!(invalid(
                terminal_daemon(&pool, pane).await,
                "Pane is not a terminal"
            ));
        }
        for pane in [terminal, git] {
            assert!(invalid(
                agent_daemon(&pool, pane).await,
                "Pane is not a root agent"
            ));
        }
        assert!(internal(terminal_daemon(&pool, unreadable).await));
        assert!(internal(agent_daemon(&pool, unreadable).await));
    }

    #[tokio::test]
    async fn host_lookups_return_their_panes_in_stored_order() {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host(&pool).await;
        let other = crate::tests::harness::add_host(&pool).await;
        // Pane IDs grow with time, so storing later IDs first tells stored order from ID order.
        let [first, second, root, pending, projection, work, git] = [(); 7].map(|()| PaneId::new());
        tab(
            &pool,
            daemon,
            &[
                stored(second, &PaneContent::Terminal),
                stored(root, &root_agent(Some("thread"))),
                stored(pending, &root_agent(None)),
                stored(first, &PaneContent::Terminal),
                stored(
                    projection,
                    &PaneContent::SubagentProjection {
                        parent_pane_id: root,
                        provider: "codex".into(),
                        provider_subagent_id: "subagent".into(),
                    },
                ),
                stored(
                    work,
                    &PaneContent::Work {
                        source_pane_id: root,
                        provider: "codex".into(),
                        cwd: "/repo".into(),
                        target: serde_json::json!({"kind": "draft"}),
                    },
                ),
                stored(
                    git,
                    &PaneContent::Git {
                        path: "/repo".into(),
                    },
                ),
            ],
        )
        .await;
        let [other_terminal, other_agent] = [(); 2].map(|()| PaneId::new());
        tab(
            &pool,
            other,
            &[
                stored(other_terminal, &PaneContent::Terminal),
                stored(other_agent, &root_agent(Some("other"))),
            ],
        )
        .await;
        // Structure is queried as JSON, so harmless formatting does not change the Pane kind.
        let spaced = PaneId::new();
        tab(&pool, daemon, &[stored(spaced, &PaneContent::Terminal)]).await;
        sqlx::query("UPDATE panes SET structure_json = ? WHERE id = ?")
            .bind(r#"{"type": "terminal"}"#)
            .bind(spaced.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            terminal_panes_for_daemon(&pool, daemon).await.unwrap(),
            [second, first, spaced]
        );
        // A relay reconnect ends every attachment on the Agent relay, work Panes' too.
        assert_eq!(
            agent_relay_pane_ids(&pool, daemon).await.unwrap(),
            [root, pending, projection, work]
        );
        sqlx::query("UPDATE panes SET sealed_recovery_cwd = ? WHERE id = ?")
            .bind(seal("pane.recoveryCwd", "/restored/work").as_str())
            .bind(root.to_string())
            .execute(&pool)
            .await
            .unwrap();
        let inventory = agents(&pool, daemon).await.unwrap();
        assert_eq!(
            inventory
                .iter()
                .map(|item| item.pane_id)
                .collect::<Vec<_>>(),
            [root, pending, projection]
        );
        assert_eq!(open_pane(&inventory[0].content), root_agent(Some("thread")));
        assert_eq!(
            open::<String>(
                inventory[0].recovery_cwd.as_ref().unwrap(),
                "pane.recoveryCwd"
            ),
            "/restored/work"
        );
        assert_eq!(open_pane(&inventory[1].content), root_agent(None));
        assert!(
            !inventory[1]
                .content
                .structure
                .eq(&stoa_protocol::PaneStructure::RootAgent {
                    session_bound: true
                })
        );
        assert_eq!(
            open_pane(&inventory[2].content),
            PaneContent::SubagentProjection {
                parent_pane_id: root,
                provider: "codex".into(),
                provider_subagent_id: "subagent".into(),
            }
        );
        assert!(inventory[2].recovery_cwd.is_none());
        assert_eq!(
            terminal_panes_for_daemon(&pool, other).await.unwrap(),
            [other_terminal]
        );
        assert_eq!(
            agents(&pool, other)
                .await
                .unwrap()
                .into_iter()
                .map(|agent| agent.pane_id)
                .collect::<Vec<_>>(),
            [other_agent]
        );
        assert!(
            terminal_panes_for_daemon(&pool, DaemonId::new())
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn host_lookups_read_only_the_rows_they_return() {
        let pool = crate::tests::harness::database().await;
        let daemon = crate::tests::harness::add_host(&pool).await;
        let terminal = PaneId::new();
        tab(
            &pool,
            daemon,
            &[
                (
                    "not-a-pane-id".into(),
                    serde_json::json!({"type":"git","path":"/repo"}),
                ),
                stored(terminal, &PaneContent::Terminal),
            ],
        )
        .await;
        // Neither lookup returns the Git Pane, so its unreadable ID fails neither.
        assert_eq!(
            terminal_panes_for_daemon(&pool, daemon).await.unwrap(),
            [terminal]
        );
        assert!(agents(&pool, daemon).await.unwrap().is_empty());

        // Both queries skip unknown kinds, but reconciliation validates content of a returned Agent.
        tab(
            &pool,
            daemon,
            &[(
                PaneId::new().to_string(),
                serde_json::from_str(UNREADABLE).unwrap(),
            )],
        )
        .await;
        assert_eq!(
            terminal_panes_for_daemon(&pool, daemon).await.unwrap(),
            [terminal]
        );
        assert!(agents(&pool, daemon).await.unwrap().is_empty());
        let invalid = PaneId::new();
        tab(
            &pool,
            daemon,
            &[stored(invalid, &root_agent(Some("broken")))],
        )
        .await;
        sqlx::query("UPDATE panes SET sealed_content = 'invalid' WHERE id = ?")
            .bind(invalid.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            terminal_panes_for_daemon(&pool, daemon).await.unwrap(),
            [terminal]
        );
        assert!(matches!(
            agents(&pool, daemon).await,
            Err(AppError::Internal(_))
        ));

        // The ID of a returned Pane must be readable.
        let other = crate::tests::harness::add_host(&pool).await;
        tab(
            &pool,
            other,
            &[(
                "not-a-terminal-id".into(),
                serde_json::json!({"type":"terminal"}),
            )],
        )
        .await;
        assert!(matches!(
            terminal_panes_for_daemon(&pool, other).await,
            Err(AppError::Internal(_))
        ));
        let agent = crate::tests::harness::add_host(&pool).await;
        tab(
            &pool,
            agent,
            &[(
                "not-an-agent-id".into(),
                serde_json::json!({"type":"rootAgent","provider":"codex","providerSessionId":"thread"}),
            )],
        )
        .await;
        assert!(matches!(
            agents(&pool, agent).await,
            Err(AppError::Internal(_))
        ));
    }
}
