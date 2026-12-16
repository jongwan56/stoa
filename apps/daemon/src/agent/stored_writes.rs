use super::*;
use stoa_domain::PaneContent;
use stoa_protocol::{
    DaemonAgentForkCreateRequest, DaemonAgentForkCreateResponse, DaemonAgentPaneCreateRequest,
    DaemonAgentPaneCreateResponse, DaemonAgentPanePlacement, DaemonRootAgentPaneOpenRequest,
    DaemonRootAgentPaneOpenResponse, DaemonSubagentProjectionCreateRequest,
    DaemonSubagentProjectionCreateResponse, StoredAgentCreate, StoredAgentFork, StoredAgentOpen,
    StoredPaneContent, StoredSubagentCreate,
};

impl AgentManager {
    pub(super) fn seal_pane_content(
        &self,
        content: &PaneContent,
    ) -> DaemonResult<StoredPaneContent> {
        let (generation, root) = self
            .relay_key()
            .active
            .ok_or_else(|| DaemonError::configuration("Host key unavailable for Pane write"))?;
        crate::e2e::stored_pane::seal_pane(&root, self.daemon_id, generation, content)
            .map_err(|error| DaemonError::configuration(error.to_string()))
    }

    pub(super) fn seal_root_agent(
        &self,
        provider: &str,
        session: &str,
        origin: Option<stoa_domain::PaneOrigin>,
    ) -> DaemonResult<(StoredPaneContent, Vec<stoa_protocol::SealedTag>)> {
        self.seal_agent_identity(&PaneContent::RootAgent {
            provider: provider.into(),
            provider_session_id: Some(session.into()),
            origin,
        })
    }

    fn seal_agent_identity(
        &self,
        content: &PaneContent,
    ) -> DaemonResult<(StoredPaneContent, Vec<stoa_protocol::SealedTag>)> {
        use crate::e2e::{Key, sealed_tag};
        let keys = self.stored_keys.read().expect("Host stored keys lock");
        let sealed = self.seal_pane_content(content)?;
        let Some(active) = sealed.sealed.as_ref().map(|value| value.parts().0) else {
            return Ok((sealed, Vec::new()));
        };
        let retiring = keys
            .range(..active)
            .map(|(&g, key): (&u32, &Key)| match content {
                PaneContent::RootAgent {
                    provider,
                    provider_session_id: Some(session),
                    ..
                } if sealed.session_tag.is_some() => sealed_tag(
                    key,
                    self.daemon_id,
                    g,
                    "tag.session",
                    &[provider.as_bytes(), session.as_bytes()],
                )
                .map(Some),
                PaneContent::SubagentProjection {
                    parent_pane_id,
                    provider,
                    provider_subagent_id,
                } => sealed_tag(
                    key,
                    self.daemon_id,
                    g,
                    "tag.subagent",
                    &[
                        parent_pane_id.as_uuid().as_bytes(),
                        provider.as_bytes(),
                        provider_subagent_id.as_bytes(),
                    ],
                )
                .map(Some),
                _ => Ok(None),
            })
            .filter_map(Result::transpose)
            .collect::<Result<_, _>>()
            .map_err(|error| DaemonError::configuration(error.to_string()))?;
        Ok((sealed, retiring))
    }

    pub(super) async fn publish_agent(
        &self,
        local: &DaemonAgentPaneCreateRequest,
    ) -> DaemonResult<DaemonAgentPaneCreateResponse> {
        let (content, retiring_tags) =
            self.seal_root_agent(&local.provider, &local.provider_session_id, None)?;
        let request = StoredAgentCreate {
            operation_id: local.operation_id,
            source_pane_id: local.source_pane_id,
            content,
            retiring_tags,
        };
        self.api
            .create_agent_pane(self.daemon_id, &self.credential, &request)
            .await
    }

    pub(super) async fn publish_subagent(
        &self,
        local: &DaemonSubagentProjectionCreateRequest,
    ) -> DaemonResult<DaemonSubagentProjectionCreateResponse> {
        let lineage = self
            .api
            .pane_tag_origin(self.daemon_id, &self.credential, local.parent_pane_id)
            .await?;
        let (mut content, retiring_tags) =
            self.seal_agent_identity(&PaneContent::SubagentProjection {
                parent_pane_id: lineage,
                provider: local.provider.clone(),
                provider_subagent_id: local.provider_subagent_id.clone(),
            })?;
        content.structure = stoa_protocol::PaneStructure::SubagentProjection {
            parent_pane_id: local.parent_pane_id,
        };
        let request = StoredSubagentCreate {
            operation_id: local.operation_id,
            parent_pane_id: local.parent_pane_id,
            pane_id: local.pane_id,
            content,
            retiring_tags,
        };
        self.api
            .create_subagent_projection(self.daemon_id, &self.credential, &request)
            .await
    }

    pub(super) async fn publish_fork(
        &self,
        local: &DaemonAgentForkCreateRequest,
    ) -> DaemonResult<DaemonAgentForkCreateResponse> {
        let (content, retiring_tags) =
            self.seal_root_agent(&local.provider, &local.provider_session_id, None)?;
        let request = StoredAgentFork {
            operation_id: local.operation_id,
            source_pane_id: local.source_pane_id,
            pane_id: local.pane_id,
            content,
            retiring_tags,
            placement: local.placement,
        };
        self.api
            .create_agent_fork(self.daemon_id, &self.credential, &request)
            .await
    }

    pub(super) async fn publish_opened_agent(
        &self,
        local: &DaemonRootAgentPaneOpenRequest,
    ) -> DaemonResult<DaemonRootAgentPaneOpenResponse> {
        let (generation, root) = self
            .relay_key()
            .active
            .ok_or_else(|| DaemonError::configuration("Host key unavailable for Pane write"))?;
        let placement = match &local.placement {
            DaemonAgentPanePlacement::NewWorkspace { name } => {
                DaemonAgentPanePlacement::NewWorkspace {
                    name: name
                        .as_ref()
                        .map(|name| {
                            crate::e2e::seal_value(
                                &root,
                                self.daemon_id,
                                generation,
                                "workspace.name",
                                &name.as_str(),
                            )
                            .map_err(|error| DaemonError::configuration(error.to_string()))
                        })
                        .transpose()?,
                }
            }
            DaemonAgentPanePlacement::NewTab { workspace_id } => DaemonAgentPanePlacement::NewTab {
                workspace_id: *workspace_id,
            },
            DaemonAgentPanePlacement::Beside { pane_id } => {
                DaemonAgentPanePlacement::Beside { pane_id: *pane_id }
            }
            DaemonAgentPanePlacement::Below { pane_id } => {
                DaemonAgentPanePlacement::Below { pane_id: *pane_id }
            }
            DaemonAgentPanePlacement::InTab { tab_id } => {
                DaemonAgentPanePlacement::InTab { tab_id: *tab_id }
            }
        };
        let (content, retiring_tags) = self.seal_root_agent(
            &local.provider,
            &local.provider_session_id,
            local.origin.clone(),
        )?;
        let request = StoredAgentOpen {
            operation_id: local.operation_id,
            pane_id: local.pane_id,
            content,
            retiring_tags,
            notifications: local.notifications,
            placement,
        };
        self.api
            .open_root_agent_pane(self.daemon_id, &self.credential, &request)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2e::sealed_tag;

    #[tokio::test]
    async fn a_bound_agent_derives_lookup_tags_for_all_retiring_keys() {
        let manager = super::super::tests::test_manager().await;
        let active = [23; 32];
        let retiring = [47; 32];
        let older = [91; 32];
        manager.set_stored_keys(BTreeMap::from([(2, older), (3, retiring), (4, active)]));
        manager.set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((4, active)),
            rotating: false,
        });
        let (bound, lookup) = manager.seal_root_agent("codex", "native", None).unwrap();
        let tag = |key, generation| {
            sealed_tag(
                key,
                manager.daemon_id,
                generation,
                "tag.session",
                &[b"codex", b"native"],
            )
            .unwrap()
        };
        assert_eq!(bound.session_tag, Some(tag(&active, 4)));
        assert_eq!(lookup, [tag(&older, 2), tag(&retiring, 3)]);
        assert!(!lookup.contains(bound.session_tag.as_ref().unwrap()));
        let (pending, lookup) = manager
            .seal_root_agent("codex", "stoa-pending:draft", None)
            .unwrap();
        assert!(pending.session_tag.is_none());
        assert!(lookup.is_empty());
    }
}
