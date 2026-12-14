//! The parts of a Pane that can cross the Server boundary.
use serde::{Deserialize, Serialize};
use stoa_domain::PaneId;

use crate::{Sealed, SealedTag};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PaneStructure {
    Work {
        source_pane_id: PaneId,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        host_preview: bool,
    },
    Browser {
        host_preview: bool,
    },
    Git,
    Terminal,
    RootAgent {
        session_bound: bool,
    },
    SubagentProjection {
        parent_pane_id: PaneId,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredPaneContent<S = Sealed> {
    pub structure: PaneStructure,
    pub sealed: Option<S>,
    pub session_tag: Option<SealedTag>,
    pub subagent_tag: Option<SealedTag>,
}

impl StoredPaneContent {
    pub fn is_valid(&self) -> bool {
        let encrypted = self.structure != PaneStructure::Terminal;
        if encrypted != self.sealed.is_some() {
            return false;
        }
        let Some(sealed) = &self.sealed else {
            return self.session_tag.is_none() && self.subagent_tag.is_none();
        };
        let (generation, purpose, _) = sealed.parts();
        purpose == "pane.content"
            && self.session_tag.as_ref().map(SealedTag::generation)
                == matches!(
                    self.structure,
                    PaneStructure::RootAgent {
                        session_bound: true
                    }
                )
                .then_some(generation)
            && self.subagent_tag.as_ref().map(SealedTag::generation)
                == matches!(self.structure, PaneStructure::SubagentProjection { .. })
                    .then_some(generation)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredIdentity<S = Sealed> {
    pub ai_title: Option<S>,
    pub ai_description: Option<S>,
    pub manual_title: Option<S>,
    pub native_title: Option<S>,
    pub native_title_named: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostProfile {
    pub name: String,
}

/// A closed layout keeps the original sealed values so that recovery can allocate new IDs.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredClosedSnapshot {
    pub daemon_id: stoa_domain::DaemonId,
    pub origin: String,
    pub name: Option<Sealed>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forked: bool,
    pub identity: StoredIdentity,
    pub tabs: Vec<StoredClosedTab>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredClosedTab {
    pub origin: String,
    pub name: Option<Sealed>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forked: bool,
    pub identity: StoredIdentity,
    pub panes: Vec<StoredClosedPane>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredClosedPane {
    pub origin: String,
    pub content: StoredPaneContent,
    pub identity: StoredIdentity,
    pub recovery_cwd: Option<Sealed>,
    pub notifications: crate::AgentNotificationMode,
}

/// An opaque Workspace uses the same layout operations as the open device projection.
///
/// ```compile_fail
/// fn rename(workspace: &mut stoa_protocol::StoredWorkspace) {
///     workspace.name = Some(stoa_domain::Name::new("private").unwrap());
/// }
/// ```
pub type StoredWorkspace<S = Sealed> = stoa_domain::Workspace<Option<S>>;
pub type StoredTab<S = Sealed> = stoa_domain::Tab<Option<S>, StoredPaneContent<S>>;
/// The payload written to storage has no fields for clear provider identifiers or paths.
///
/// ```compile_fail
/// fn replace(pane: &mut stoa_protocol::StoredPane) {
///     pane.content = stoa_domain::PaneContent::Git { path: "private".into() };
/// }
/// ```
pub type StoredPane<S = Sealed> = stoa_domain::Pane<StoredPaneContent<S>>;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredLayout<S = Sealed> {
    pub workspaces: Vec<StoredWorkspace<S>>,
    pub tabs: Vec<StoredTab<S>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredClosedItem<S = Sealed> {
    pub id: String,
    pub daemon_id: stoa_domain::DaemonId,
    pub kind: crate::ClosedItemKind,
    pub pane_count: i64,
    pub closed_at: String,
    pub summary: S,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDaemonClosedItem {
    pub item: StoredClosedItem,
    pub layout: StoredClosedSnapshot,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostProfileUpdate {
    pub profile: Sealed,
    pub expected_revision: stoa_domain::Revision,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredAgentCreate {
    pub operation_id: uuid::Uuid,
    pub source_pane_id: stoa_domain::PaneId,
    pub content: StoredPaneContent,
    /// Equality tags under any retiring keys. Only the active tag is part of the Pane value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retiring_tags: Vec<SealedTag>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredAgentBind {
    pub content: StoredPaneContent,
    /// Equality tags under any retiring keys. Only the active tag is part of the Pane value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retiring_tags: Vec<SealedTag>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredSubagentCreate {
    pub operation_id: uuid::Uuid,
    pub parent_pane_id: stoa_domain::PaneId,
    pub pane_id: stoa_domain::PaneId,
    pub content: StoredPaneContent,
    /// Equality tags under any retiring keys. Only the active tag is part of the Pane value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retiring_tags: Vec<SealedTag>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredAgentFork {
    pub operation_id: uuid::Uuid,
    pub source_pane_id: stoa_domain::PaneId,
    pub pane_id: stoa_domain::PaneId,
    pub content: StoredPaneContent,
    /// Equality tags under any retiring keys. Only the active tag is part of the Pane value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retiring_tags: Vec<SealedTag>,
    pub placement: crate::AgentForkPlacement,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredAgentOpen {
    pub operation_id: uuid::Uuid,
    pub pane_id: stoa_domain::PaneId,
    pub content: StoredPaneContent,
    /// Equality tags under any retiring keys. Only the active tag is part of the Pane value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retiring_tags: Vec<SealedTag>,
    pub placement: crate::DaemonAgentPanePlacement<Sealed>,
    pub notifications: Option<crate::AgentNotificationMode>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredDaemonClose {
    pub operation_id: uuid::Uuid,
    pub summary: Sealed,
    pub contexts: std::collections::BTreeMap<stoa_domain::PaneId, Sealed>,
}

/// A Stoa Terminal's agent command that resumes a session it did not name: the Terminal Pane
/// becomes that agent's draft, which lists stored sessions to resume in the same Pane.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredSessionPickerCreate {
    pub operation_id: uuid::Uuid,
    pub source_pane_id: PaneId,
    /// A `Work` Pane whose source is the Pane itself.
    pub content: StoredPaneContent,
}
