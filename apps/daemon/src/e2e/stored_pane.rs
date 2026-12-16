use serde_json::{Value, json};
use stoa_domain::{DaemonId, PENDING_PROVIDER_SESSION_PREFIX, PaneContent};
use stoa_protocol::{PaneStructure, StoredPaneContent};

use super::{CryptoError, Key, seal_value, sealed_tag};

/// Splits the local model before any of its contents cross the Server boundary.
pub(crate) fn seal_pane(
    key: &Key,
    host: DaemonId,
    generation: u32,
    pane: &PaneContent,
) -> Result<StoredPaneContent, CryptoError> {
    let mut session_tag = None;
    let mut subagent_tag = None;
    let (structure, protected): (PaneStructure, Option<Value>) = match pane {
        PaneContent::Work {
            source_pane_id,
            provider,
            cwd,
            target,
        } => (
            PaneStructure::Work {
                source_pane_id: *source_pane_id,
                host_preview: target_is_html(target),
            },
            Some(json!({ "provider": provider, "cwd": cwd, "target": target })),
        ),
        PaneContent::Browser { url, host_preview } => (
            PaneStructure::Browser {
                host_preview: *host_preview,
            },
            Some(json!({ "url": url })),
        ),
        PaneContent::Git { path } => (PaneStructure::Git, Some(json!({ "path": path }))),
        PaneContent::Terminal => (PaneStructure::Terminal, None),
        PaneContent::RootAgent {
            provider,
            provider_session_id,
            origin,
        } => {
            if let Some(session) = provider_session_id
                .as_ref()
                .filter(|id| !id.starts_with(PENDING_PROVIDER_SESSION_PREFIX))
            {
                session_tag = Some(sealed_tag(
                    key,
                    host,
                    generation,
                    "tag.session",
                    &[provider.as_bytes(), session.as_bytes()],
                )?);
            }
            let mut protected = serde_json::Map::new();
            protected.insert("provider".into(), json!(provider));
            protected.insert("providerSessionId".into(), json!(provider_session_id));
            if let Some(origin) = origin {
                protected.insert("origin".into(), json!(origin));
            }
            (
                PaneStructure::RootAgent {
                    session_bound: session_tag.is_some(),
                },
                Some(Value::Object(protected)),
            )
        }
        PaneContent::SubagentProjection {
            parent_pane_id,
            provider,
            provider_subagent_id,
        } => {
            subagent_tag = Some(sealed_tag(
                key,
                host,
                generation,
                "tag.subagent",
                &[
                    parent_pane_id.as_uuid().as_bytes(),
                    provider.as_bytes(),
                    provider_subagent_id.as_bytes(),
                ],
            )?);
            (
                PaneStructure::SubagentProjection {
                    parent_pane_id: *parent_pane_id,
                },
                Some(json!({"provider": provider, "providerSubagentId": provider_subagent_id})),
            )
        }
    };
    Ok(StoredPaneContent {
        structure,
        sealed: protected
            .map(|value| seal_value(key, host, generation, "pane.content", &value))
            .transpose()?,
        session_tag,
        subagent_tag,
    })
}

pub(super) fn reseal_tag(
    key: &Key,
    host: DaemonId,
    generation: u32,
    basis: Option<stoa_protocol::SealedTagBasis>,
    plaintext: &[u8],
) -> Result<Option<stoa_protocol::SealedTag>, CryptoError> {
    use stoa_protocol::SealedTagBasis;

    let Some(basis) = basis else {
        return Ok(None);
    };
    let value: Value = serde_json::from_slice(plaintext)?;
    let field = |name: &str| {
        value[name]
            .as_str()
            .map(str::as_bytes)
            .ok_or(CryptoError::Format)
    };
    let provider = field("provider")?;
    let tag = match basis {
        SealedTagBasis::Session => sealed_tag(
            key,
            host,
            generation,
            "tag.session",
            &[provider, field("providerSessionId")?],
        ),
        SealedTagBasis::Subagent { parent_pane_id } => sealed_tag(
            key,
            host,
            generation,
            "tag.subagent",
            &[
                parent_pane_id.as_uuid().as_bytes(),
                provider,
                field("providerSubagentId")?,
            ],
        ),
    };
    tag.map(Some)
}

use crate::{
    agent::AgentManager,
    error::{DaemonError, DaemonResult},
};
use stoa_domain::{Name, Pane, Tab, Workspace};
use stoa_protocol::{IdentityView, StoredIdentityView, StoredTab, StoredWorkspace};

impl AgentManager {
    pub(crate) fn open_optional_title(
        &self,
        purpose: &str,
        value: Option<stoa_protocol::Sealed>,
    ) -> DaemonResult<Option<String>> {
        value
            .as_ref()
            .map(|value| self.open_stored(purpose, value))
            .transpose()
    }

    pub(crate) fn open_workspace(&self, stored: StoredWorkspace) -> DaemonResult<Workspace> {
        let name = self.open_optional_title("workspace.name", stored.name)?;
        Ok(Workspace {
            id: stored.id,
            daemon_id: stored.daemon_id,
            revision: stored.revision,
            tab_ids: stored.tab_ids,
            name: opened_name(name, if stored.forked { "Fork" } else { "Workspace" })?,
            forked: stored.forked,
        })
    }

    pub(crate) fn open_tab(&self, stored: StoredTab) -> DaemonResult<Tab> {
        let panes: std::collections::BTreeMap<_, Pane> = stored
            .panes
            .into_iter()
            .map(|(id, pane)| {
                Ok((
                    id,
                    Pane {
                        id,
                        content: self.open_pane(pane.content)?,
                    },
                ))
            })
            .collect::<DaemonResult<_>>()?;
        let name = self.open_optional_title("tab.name", stored.name)?;
        let browser = stoa_text::text!("daemon.pane.kind.browser");
        let fallback = match stored.layout {
            stoa_domain::LayoutNode::Leaf { pane_id } => {
                match panes.get(&pane_id).map(|p| &p.content) {
                    Some(PaneContent::Git { .. }) => "Git",
                    Some(PaneContent::RootAgent { .. }) => "Agent",
                    Some(PaneContent::SubagentProjection { .. }) => "Subagent",
                    Some(PaneContent::Work { target, .. }) if target["kind"] == "draft" => "Fork",
                    Some(PaneContent::Work { .. }) => "Work",
                    Some(PaneContent::Browser { .. }) => browser.as_str(),
                    _ => "Terminal",
                }
            }
            _ => "Terminal",
        };
        Ok(Tab {
            id: stored.id,
            workspace_id: stored.workspace_id,
            revision: stored.revision,
            panes,
            layout: stored.layout,
            name: opened_name(name, if stored.forked { "Fork" } else { fallback })?,
            forked: stored.forked,
        })
    }

    pub(crate) fn open_pane(&self, stored: StoredPaneContent) -> DaemonResult<PaneContent> {
        if !stored.is_valid() {
            return Err(DaemonError::configuration("invalid stored Pane structure"));
        }
        let mut structure = serde_json::to_value(stored.structure)?;
        if let Some(sealed) = &stored.sealed {
            let fields =
                self.open_stored::<serde_json::Map<String, Value>>("pane.content", sealed)?;
            let structural = structure
                .as_object_mut()
                .expect("Pane structure serializes as object");
            for (key, value) in fields {
                if !structural.contains_key(&key) {
                    structural.insert(key, value);
                }
            }
        }
        serde_json::from_value(structure)
            .map_err(|_| DaemonError::configuration("invalid opened Pane"))
    }

    pub(crate) fn open_identity(&self, stored: StoredIdentityView) -> DaemonResult<IdentityView> {
        Ok(IdentityView {
            id: stored.id,
            revision: stored.revision,
            title: self.open_optional_title("identity.aiTitle", stored.fields.ai_title)?,
            description: self
                .open_optional_title("identity.aiDescription", stored.fields.ai_description)?,
            manual_title: self
                .open_optional_title("identity.manualTitle", stored.fields.manual_title)?,
            native_title: self
                .open_optional_title("identity.nativeTitle", stored.fields.native_title)?,
            native_title_named: stored.fields.native_title_named,
        })
    }
}

fn opened_name(name: Option<String>, fallback: &str) -> DaemonResult<Name> {
    Name::new(name.unwrap_or_else(|| fallback.to_owned()))
        .map_err(|_| DaemonError::configuration("invalid opened name"))
}

pub(crate) fn target_is_html(target: &Value) -> bool {
    target["kind"] == "file"
        && target["view"] != "source"
        && target.get("lineStart").is_none()
        && target
            .get("path")
            .and_then(Value::as_str)
            .is_some_and(stoa_protocol::is_preview_html_file)
}
