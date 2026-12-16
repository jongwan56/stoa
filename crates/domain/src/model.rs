use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{DaemonId, PaneId, TabId, WorkspaceId};

pub const JSON_SAFE_INTEGER_MAX: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(try_from = "String", into = "String")]
pub struct Name(String);

impl Name {
    pub fn new(value: impl Into<String>) -> Result<Self, DomainError> {
        let value = value.into().trim().to_owned();
        if value.is_empty() {
            return Err(DomainError::EmptyName);
        }
        if value.len() > 512 {
            return Err(DomainError::NameTooLong);
        }
        Ok(Self(value))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Name {
    type Error = DomainError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<Name> for String {
    fn from(value: Name) -> Self {
        value.0
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "u64", into = "u64")]
pub struct Revision(u64);

impl Revision {
    pub fn new(value: u64) -> Result<Self, DomainError> {
        if value > JSON_SAFE_INTEGER_MAX {
            return Err(DomainError::UnsafeJsonInteger);
        }
        Ok(Self(value))
    }

    pub fn next(self) -> Result<Self, DomainError> {
        Self::new(
            self.0
                .checked_add(1)
                .ok_or(DomainError::UnsafeJsonInteger)?,
        )
    }

    #[must_use]
    pub const fn get(self) -> u64 {
        self.0
    }
}

impl TryFrom<u64> for Revision {
    type Error = DomainError;

    fn try_from(value: u64) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<Revision> for u64 {
    fn from(value: Revision) -> Self {
        value.0
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "u64", into = "u64")]
pub struct GlobalSequence(u64);

impl GlobalSequence {
    pub fn new(value: u64) -> Result<Self, DomainError> {
        if value > JSON_SAFE_INTEGER_MAX {
            return Err(DomainError::UnsafeJsonInteger);
        }
        Ok(Self(value))
    }

    #[must_use]
    pub const fn get(self) -> u64 {
        self.0
    }
}

impl TryFrom<u64> for GlobalSequence {
    type Error = DomainError;

    fn try_from(value: u64) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<GlobalSequence> for u64 {
    fn from(value: GlobalSequence) -> Self {
        value.0
    }
}

#[cfg(feature = "schema")]
macro_rules! impl_json_safe_integer_schema {
    ($type:ty, $name:literal) => {
        impl schemars::JsonSchema for $type {
            fn schema_name() -> std::borrow::Cow<'static, str> {
                $name.into()
            }

            fn json_schema(
                _generator: &mut schemars::SchemaGenerator,
            ) -> schemars::Schema {
                schemars::json_schema!({
                    "type": "integer",
                    "minimum": 0,
                    "maximum": JSON_SAFE_INTEGER_MAX
                })
            }
        }
    };
}

#[cfg(feature = "schema")]
impl_json_safe_integer_schema!(Revision, "Revision");
#[cfg(feature = "schema")]
impl_json_safe_integer_schema!(GlobalSequence, "GlobalSequence");

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum SplitAxis {
    Horizontal,
    Vertical,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LayoutNode {
    Leaf {
        pane_id: PaneId,
    },
    Split {
        axis: SplitAxis,
        ratio: u16,
        first: Box<LayoutNode>,
        second: Box<LayoutNode>,
    },
}

impl LayoutNode {
    fn replace_leaf(&mut self, pane_id: PaneId, replacement: LayoutNode) -> bool {
        match self {
            Self::Leaf { pane_id: current } if *current == pane_id => {
                *self = replacement;
                true
            }
            Self::Leaf { .. } => false,
            Self::Split { first, second, .. } => {
                first.replace_leaf(pane_id, replacement.clone())
                    || second.replace_leaf(pane_id, replacement)
            }
        }
    }

    fn remove_leaf(self, pane_id: PaneId) -> Result<Option<Self>, DomainError> {
        match self {
            Self::Leaf { pane_id: current } if current == pane_id => Ok(None),
            Self::Leaf { .. } => Ok(Some(self)),
            Self::Split {
                axis,
                ratio,
                first,
                second,
            } => {
                let first = first.remove_leaf(pane_id)?;
                let second = second.remove_leaf(pane_id)?;
                match (first, second) {
                    (None, None) => Err(DomainError::InvalidLayout),
                    (Some(remaining), None) | (None, Some(remaining)) => Ok(Some(remaining)),
                    (Some(first), Some(second)) => Ok(Some(Self::Split {
                        axis,
                        ratio,
                        first: Box::new(first),
                        second: Box::new(second),
                    })),
                }
            }
        }
    }

    fn collect_leaf_ids(&self, ids: &mut Vec<PaneId>) {
        match self {
            Self::Leaf { pane_id } => ids.push(*pane_id),
            Self::Split { first, second, .. } => {
                first.collect_leaf_ids(ids);
                second.collect_leaf_ids(ids);
            }
        }
    }

    fn validate_ratios(&self) -> bool {
        match self {
            Self::Leaf { .. } => true,
            Self::Split {
                ratio,
                first,
                second,
                ..
            } => (1..=9_999).contains(ratio) && first.validate_ratios() && second.validate_ratios(),
        }
    }
}

/// The session identity a Root Agent shows until its provider allocates a native one: Claude
/// Code names its session only when the first prompt is written.
/// Serialized prefix used for pending provider session IDs in stored layouts.
pub const PENDING_PROVIDER_SESSION_PREFIX: &str = "stoa-pending:";

/// How a Root Agent Pane was opened when it was not started directly by the user.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PaneOrigin {
    /// Opened by a Host automation job (`target: open` or reopening a closed job anchor).
    Job {
        job_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        job_name: Option<String>,
    },
    /// Opened by another Agent Pane via `stoa pane open`.
    Agent { pane_id: PaneId },
    /// Opened by Stoa's Assistant.
    Assistant,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PaneContent {
    /// A work screen placed in Stoa's synchronized layout.
    Work {
        source_pane_id: PaneId,
        provider: String,
        cwd: String,
        target: serde_json::Value,
    },
    /// A Host preview. The Host marks every one it creates.
    Browser {
        url: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        host_preview: bool,
    },
    Git {
        path: String,
    },
    Terminal,
    RootAgent {
        provider: String,
        /// Starts with [`PENDING_PROVIDER_SESSION_PREFIX`] until the provider allocates its own.
        provider_session_id: Option<String>,
        /// Present when opened by a Host job, another Agent Pane or Stoa's Assistant.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin: Option<PaneOrigin>,
    },
    SubagentProjection {
        parent_pane_id: PaneId,
        provider: String,
        provider_subagent_id: String,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Pane<C = PaneContent> {
    pub id: PaneId,
    pub content: C,
}

impl Pane {
    #[must_use]
    pub fn terminal(id: PaneId) -> Self {
        Self {
            id,
            content: PaneContent::Terminal,
        }
    }

    #[must_use]
    pub fn root_agent(
        id: PaneId,
        provider: impl Into<String>,
        provider_session_id: String,
    ) -> Self {
        Self {
            id,
            content: PaneContent::RootAgent {
                provider: provider.into(),
                provider_session_id: Some(provider_session_id),
                origin: None,
            },
        }
    }

    #[must_use]
    pub fn subagent_projection(
        id: PaneId,
        parent_pane_id: PaneId,
        provider: impl Into<String>,
        provider_subagent_id: String,
    ) -> Self {
        Self {
            id,
            content: PaneContent::SubagentProjection {
                parent_pane_id,
                provider: provider.into(),
                provider_subagent_id,
            },
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Tab<N = Name, C = PaneContent> {
    pub id: TabId,
    pub workspace_id: WorkspaceId,
    pub name: N,
    /// Whether to use the fork label when the device opens an unnamed item.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forked: bool,
    pub revision: Revision,
    pub panes: BTreeMap<PaneId, Pane<C>>,
    pub layout: LayoutNode,
}

impl Tab {
    pub fn new_terminal(id: TabId, workspace_id: WorkspaceId, pane_id: PaneId, name: Name) -> Self {
        Self {
            id,
            workspace_id,
            name,
            forked: false,
            revision: Revision::default(),
            panes: BTreeMap::from([(pane_id, Pane::terminal(pane_id))]),
            layout: LayoutNode::Leaf { pane_id },
        }
    }

    pub fn new_root_agent(
        id: TabId,
        workspace_id: WorkspaceId,
        pane_id: PaneId,
        name: Name,
        provider: impl Into<String>,
        provider_session_id: String,
    ) -> Self {
        Self {
            id,
            workspace_id,
            name,
            forked: false,
            revision: Revision::default(),
            panes: BTreeMap::from([(
                pane_id,
                Pane::root_agent(pane_id, provider, provider_session_id),
            )]),
            layout: LayoutNode::Leaf { pane_id },
        }
    }

    pub fn convert_terminal_to_git(
        &mut self,
        pane_id: PaneId,
        path: String,
    ) -> Result<(), DomainError> {
        self.convert_terminal(pane_id, PaneContent::Git { path })
    }

    fn convert_terminal(
        &mut self,
        pane_id: PaneId,
        content: PaneContent,
    ) -> Result<(), DomainError> {
        let pane = self
            .panes
            .get_mut(&pane_id)
            .ok_or(DomainError::PaneNotFound)?;
        if pane.content != PaneContent::Terminal {
            return Err(DomainError::PaneIsNotTerminal);
        }
        pane.content = content;
        self.revision = self.revision.next()?;
        self.validate()
    }

    pub fn convert_terminal_to_root_agent(
        &mut self,
        pane_id: PaneId,
        provider: impl Into<String>,
        provider_session_id: String,
    ) -> Result<(), DomainError> {
        let pane = self
            .panes
            .get_mut(&pane_id)
            .ok_or(DomainError::PaneNotFound)?;
        if pane.content != PaneContent::Terminal
            && !matches!(&pane.content, PaneContent::Work { target, .. } if target["kind"] == "draft")
        {
            return Err(DomainError::PaneIsNotTerminal);
        }
        pane.content = PaneContent::RootAgent {
            provider: provider.into(),
            provider_session_id: Some(provider_session_id),
            origin: None,
        };
        self.revision = self.revision.next()?;
        self.validate()
    }

    /// Records the native session a Root Agent's provider allocated after the Pane was created.
    /// Only a pending identity is replaced; a native one never changes.
    pub fn bind_root_agent_session(
        &mut self,
        pane_id: PaneId,
        provider: &str,
        provider_session_id: String,
    ) -> Result<(), DomainError> {
        let pane = self
            .panes
            .get_mut(&pane_id)
            .ok_or(DomainError::PaneNotFound)?;
        match &mut pane.content {
            PaneContent::RootAgent {
                provider: current_provider,
                provider_session_id: current @ Some(_),
                ..
            } if current_provider == provider
                && current
                    .as_deref()
                    .is_some_and(|id| id.starts_with(PENDING_PROVIDER_SESSION_PREFIX))
                && !provider_session_id.starts_with(PENDING_PROVIDER_SESSION_PREFIX)
                && !provider_session_id.trim().is_empty() =>
            {
                *current = Some(provider_session_id);
            }
            _ => return Err(DomainError::AgentSessionNotPending),
        }
        self.revision = self.revision.next()?;
        self.validate()
    }

    /// Puts `pane` in the place of the Root Agent `pane_id`, as the agent's `/clear` asks. The
    /// Root Agent leaves the Tab; its projections are closed separately. A refused replacement
    /// leaves the Tab unchanged.
    pub fn replace_root_agent(&mut self, pane_id: PaneId, pane: Pane) -> Result<(), DomainError> {
        match self.panes.get(&pane_id).map(|current| &current.content) {
            None => return Err(DomainError::PaneNotFound),
            Some(PaneContent::RootAgent { .. }) => {}
            Some(_) => return Err(DomainError::PaneIsNotRootAgent),
        }
        self.replace_pane(pane_id, pane)
    }
}

impl<N: Clone, C: Clone> Tab<N, C> {
    /// Splits `target` along `axis`, `target` keeping `ratio` ten-thousandths of it, and puts
    /// `pane` second. A refused split leaves the Tab unchanged.
    pub fn split_pane(
        &mut self,
        target: PaneId,
        pane: Pane<C>,
        axis: SplitAxis,
        ratio: u16,
    ) -> Result<(), DomainError> {
        if !(1..=9_999).contains(&ratio) {
            return Err(DomainError::InvalidSplitRatio);
        }
        if !self.panes.contains_key(&target) {
            return Err(DomainError::PaneNotFound);
        }
        if self.panes.contains_key(&pane.id) {
            return Err(DomainError::DuplicatePane);
        }
        let replacement = LayoutNode::Split {
            axis,
            ratio,
            first: Box::new(LayoutNode::Leaf { pane_id: target }),
            second: Box::new(LayoutNode::Leaf { pane_id: pane.id }),
        };
        if !self.layout.replace_leaf(target, replacement) {
            return Err(DomainError::InvalidLayout);
        }
        self.panes.insert(pane.id, pane);
        self.revision = self.revision.next()?;
        self.validate()
    }

    pub fn replace_pane(&mut self, pane_id: PaneId, pane: Pane<C>) -> Result<(), DomainError> {
        if !self.panes.contains_key(&pane_id) {
            return Err(DomainError::PaneNotFound);
        }
        if self.panes.contains_key(&pane.id) {
            return Err(DomainError::DuplicatePane);
        }
        if !self
            .layout
            .replace_leaf(pane_id, LayoutNode::Leaf { pane_id: pane.id })
        {
            return Err(DomainError::InvalidLayout);
        }
        self.panes.remove(&pane_id);
        self.panes.insert(pane.id, pane);
        self.revision = self.revision.next()?;
        self.validate()
    }

    pub fn close_pane(&mut self, pane_id: PaneId) -> Result<bool, DomainError> {
        if !self.panes.contains_key(&pane_id) {
            return Err(DomainError::PaneNotFound);
        }
        if self.panes.len() == 1 {
            return Ok(true);
        }
        self.layout = self
            .layout
            .clone()
            .remove_leaf(pane_id)?
            .ok_or(DomainError::InvalidLayout)?;
        self.panes.remove(&pane_id);
        self.revision = self.revision.next()?;
        self.validate()?;
        Ok(false)
    }

    pub fn transfer_pane_to(
        &mut self,
        target: &mut Self,
        pane_id: PaneId,
        target_pane_id: PaneId,
        axis: SplitAxis,
        before: bool,
    ) -> Result<bool, DomainError> {
        if self.id == target.id || self.workspace_id != target.workspace_id {
            return Err(DomainError::InvalidPaneTransfer);
        }
        let pane = self
            .panes
            .get(&pane_id)
            .cloned()
            .ok_or(DomainError::PaneNotFound)?;
        if target.panes.contains_key(&pane_id) {
            return Err(DomainError::DuplicatePane);
        }
        if !target.panes.contains_key(&target_pane_id) {
            return Err(DomainError::PaneNotFound);
        }

        let mut next_source = self.clone();
        let mut next_target = target.clone();
        let source_empty = next_source.panes.len() == 1;
        if !source_empty {
            next_source.layout = next_source
                .layout
                .clone()
                .remove_leaf(pane_id)?
                .ok_or(DomainError::InvalidLayout)?;
        }
        next_source.panes.remove(&pane_id);
        next_source.revision = next_source.revision.next()?;

        let moved_leaf = LayoutNode::Leaf { pane_id };
        let target_leaf = LayoutNode::Leaf {
            pane_id: target_pane_id,
        };
        let replacement = LayoutNode::Split {
            axis,
            ratio: 5_000,
            first: Box::new(if before {
                moved_leaf.clone()
            } else {
                target_leaf.clone()
            }),
            second: Box::new(if before { target_leaf } else { moved_leaf }),
        };
        if !next_target.layout.replace_leaf(target_pane_id, replacement) {
            return Err(DomainError::InvalidLayout);
        }
        next_target.panes.insert(pane_id, pane);
        next_target.revision = next_target.revision.next()?;
        if !source_empty {
            next_source.validate()?;
        }
        next_target.validate()?;

        *self = next_source;
        *target = next_target;
        Ok(source_empty)
    }

    pub fn transfer_pane_to_new_tab(
        &mut self,
        target_tab_id: TabId,
        name: N,
        pane_id: PaneId,
    ) -> Result<(Self, bool), DomainError> {
        if self.id == target_tab_id {
            return Err(DomainError::InvalidPaneTransfer);
        }
        let pane = self
            .panes
            .get(&pane_id)
            .cloned()
            .ok_or(DomainError::PaneNotFound)?;
        let source_empty = self.panes.len() == 1;
        let mut next_source = self.clone();
        if !source_empty {
            next_source.layout = next_source
                .layout
                .clone()
                .remove_leaf(pane_id)?
                .ok_or(DomainError::InvalidLayout)?;
        }
        next_source.panes.remove(&pane_id);
        next_source.revision = next_source.revision.next()?;
        if !source_empty {
            next_source.validate()?;
        }
        let target = Self {
            id: target_tab_id,
            workspace_id: self.workspace_id,
            name,
            forked: false,
            revision: Revision::default(),
            panes: BTreeMap::from([(pane_id, pane)]),
            layout: LayoutNode::Leaf { pane_id },
        };
        target.validate()?;
        *self = next_source;
        Ok((target, source_empty))
    }

    pub fn rename(&mut self, name: N) -> Result<(), DomainError> {
        self.name = name;
        self.revision = self.revision.next()?;
        Ok(())
    }

    pub fn validate(&self) -> Result<(), DomainError> {
        if self.panes.is_empty() || !self.layout.validate_ratios() {
            return Err(DomainError::InvalidLayout);
        }
        let mut leaves = Vec::new();
        self.layout.collect_leaf_ids(&mut leaves);
        let leaf_set = leaves.iter().copied().collect::<BTreeSet<_>>();
        let pane_set = self.panes.keys().copied().collect::<BTreeSet<_>>();
        if leaves.len() != leaf_set.len() || leaf_set != pane_set {
            return Err(DomainError::InvalidLayout);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Workspace<N = Name> {
    pub id: WorkspaceId,
    pub daemon_id: DaemonId,
    pub name: N,
    /// Whether to use the fork label when the device opens an unnamed item.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forked: bool,
    pub revision: Revision,
    pub tab_ids: Vec<TabId>,
}

impl<N> Workspace<N> {
    pub fn new(id: WorkspaceId, daemon_id: DaemonId, name: N, first_tab: TabId) -> Self {
        Self {
            id,
            daemon_id,
            name,
            forked: false,
            revision: Revision::default(),
            tab_ids: vec![first_tab],
        }
    }

    pub fn rename(&mut self, name: N) -> Result<(), DomainError> {
        self.name = name;
        self.revision = self.revision.next()?;
        Ok(())
    }
}

#[derive(Debug, Error, Eq, PartialEq)]
pub enum DomainError {
    #[error("name must not be empty")]
    EmptyName,
    #[error("name exceeds 512 UTF-8 bytes")]
    NameTooLong,
    #[error("integer cannot be represented exactly in JSON")]
    UnsafeJsonInteger,
    #[error("split ratio must be between 1 and 9999")]
    InvalidSplitRatio,
    #[error("pane does not exist")]
    PaneNotFound,
    #[error("pane already exists")]
    DuplicatePane,
    #[error("pane is not a terminal")]
    PaneIsNotTerminal,
    #[error("pane is not a root agent")]
    PaneIsNotRootAgent,
    #[error("pane is not an agent waiting for its provider session")]
    AgentSessionNotPending,
    #[error("layout and pane map do not match")]
    InvalidLayout,
    #[error("pane transfer requires different tabs in the same workspace")]
    InvalidPaneTransfer,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_trims_and_limits_utf8_bytes() {
        assert_eq!(Name::new("  Work  ").unwrap().as_str(), "Work");
        assert_eq!(Name::new("   "), Err(DomainError::EmptyName));
        assert_eq!(Name::new("한".repeat(171)), Err(DomainError::NameTooLong));
    }

    #[test]
    fn splitting_and_closing_preserve_layout_invariants() {
        let workspace_id = WorkspaceId::new();
        let original = PaneId::new();
        let added = PaneId::new();
        let mut tab = Tab::new_terminal(
            TabId::new(),
            workspace_id,
            original,
            Name::new("Shell").unwrap(),
        );

        tab.split_pane(
            original,
            Pane::terminal(added),
            SplitAxis::Horizontal,
            5_000,
        )
        .unwrap();
        assert_eq!(tab.panes.len(), 2);
        assert!(!tab.close_pane(added).unwrap());
        assert_eq!(tab.layout, LayoutNode::Leaf { pane_id: original });
        assert!(tab.close_pane(original).unwrap());
    }

    #[test]
    fn pane_transfer_preserves_both_layouts_and_reports_an_empty_source() {
        let workspace_id = WorkspaceId::new();
        let source_pane = PaneId::new();
        let sibling = PaneId::new();
        let target_pane = PaneId::new();
        let mut source = Tab::new_terminal(
            TabId::new(),
            workspace_id,
            source_pane,
            Name::new("Source").unwrap(),
        );
        source
            .split_pane(
                source_pane,
                Pane::terminal(sibling),
                SplitAxis::Horizontal,
                5_000,
            )
            .unwrap();
        let mut target = Tab::new_terminal(
            TabId::new(),
            workspace_id,
            target_pane,
            Name::new("Target").unwrap(),
        );

        assert!(
            !source
                .transfer_pane_to(
                    &mut target,
                    source_pane,
                    target_pane,
                    SplitAxis::Vertical,
                    true,
                )
                .unwrap()
        );
        assert_eq!(source.layout, LayoutNode::Leaf { pane_id: sibling });
        assert_eq!(
            target.layout,
            LayoutNode::Split {
                axis: SplitAxis::Vertical,
                ratio: 5_000,
                first: Box::new(LayoutNode::Leaf {
                    pane_id: source_pane,
                }),
                second: Box::new(LayoutNode::Leaf {
                    pane_id: target_pane,
                }),
            }
        );

        let new_tab_id = TabId::new();
        let (new_tab, source_empty) = source
            .transfer_pane_to_new_tab(new_tab_id, Name::new("Moved").unwrap(), sibling)
            .unwrap();
        assert!(source_empty);
        assert_eq!(new_tab.layout, LayoutNode::Leaf { pane_id: sibling });
        assert!(new_tab.panes.contains_key(&sibling));
    }

    #[test]
    fn terminal_conversion_preserves_layout_and_provider_thread() {
        let workspace_id = WorkspaceId::new();
        let source = PaneId::new();
        let mut tab = Tab::new_terminal(
            TabId::new(),
            workspace_id,
            source,
            Name::new("Shell").unwrap(),
        );
        let layout = tab.layout.clone();
        tab.convert_terminal_to_root_agent(source, "codex", "thread-1".into())
            .unwrap();
        assert_eq!(tab.layout, layout);
        assert_eq!(
            tab.panes[&source].content,
            PaneContent::RootAgent {
                provider: "codex".into(),
                provider_session_id: Some("thread-1".into()),
                origin: None,
            }
        );
        assert_eq!(
            tab.convert_terminal_to_root_agent(source, "codex", "thread-2".into()),
            Err(DomainError::PaneIsNotTerminal)
        );
    }

    #[test]
    fn only_a_pending_root_agent_session_is_bound() {
        let source = PaneId::new();
        let mut tab = Tab::new_terminal(
            TabId::new(),
            WorkspaceId::new(),
            source,
            Name::new("Shell").unwrap(),
        );
        let pending = format!("{PENDING_PROVIDER_SESSION_PREFIX}{source}");
        tab.convert_terminal_to_root_agent(source, "claude", pending.clone())
            .unwrap();
        assert_eq!(
            tab.bind_root_agent_session(source, "codex", "session-1".into()),
            Err(DomainError::AgentSessionNotPending)
        );
        assert_eq!(
            tab.bind_root_agent_session(source, "claude", pending),
            Err(DomainError::AgentSessionNotPending)
        );
        let revision = tab.revision;
        tab.bind_root_agent_session(source, "claude", "session-1".into())
            .unwrap();
        assert_eq!(tab.revision, revision.next().unwrap());
        assert_eq!(
            tab.panes[&source].content,
            PaneContent::RootAgent {
                provider: "claude".into(),
                provider_session_id: Some("session-1".into()),
                origin: None,
            }
        );
        assert_eq!(
            tab.bind_root_agent_session(source, "claude", "session-2".into()),
            Err(DomainError::AgentSessionNotPending)
        );
    }

    #[test]
    fn a_root_agent_gives_its_place_to_the_replacement_and_nothing_else_does() {
        let terminal = PaneId::new();
        let agent = PaneId::new();
        let mut tab = Tab::new_terminal(
            TabId::new(),
            WorkspaceId::new(),
            terminal,
            Name::new("Work").unwrap(),
        );
        tab.split_pane(
            terminal,
            Pane::root_agent(agent, "claude", "session-1".into()),
            SplitAxis::Vertical,
            3_000,
        )
        .unwrap();
        let draft = |id| Pane {
            id,
            content: PaneContent::Work {
                source_pane_id: agent,
                provider: "claude".into(),
                cwd: "/work".into(),
                target: serde_json::json!({ "kind": "draft", "draftId": "draft", "attachments": [] }),
            },
        };
        let unchanged = tab.clone();
        for (target, replacement, error) in [
            (terminal, PaneId::new(), DomainError::PaneIsNotRootAgent),
            (PaneId::new(), PaneId::new(), DomainError::PaneNotFound),
            (agent, terminal, DomainError::DuplicatePane),
        ] {
            assert_eq!(
                tab.replace_root_agent(target, draft(replacement)),
                Err(error)
            );
            assert_eq!(tab, unchanged);
        }

        let replacement = PaneId::new();
        tab.replace_root_agent(agent, draft(replacement)).unwrap();
        assert_eq!(
            tab.layout,
            LayoutNode::Split {
                axis: SplitAxis::Vertical,
                ratio: 3_000,
                first: Box::new(LayoutNode::Leaf { pane_id: terminal }),
                second: Box::new(LayoutNode::Leaf {
                    pane_id: replacement
                }),
            }
        );
        assert!(!tab.panes.contains_key(&agent));
        assert_eq!(tab.panes[&replacement], draft(replacement));
        assert_eq!(tab.revision, unchanged.revision.next().unwrap());
    }

    #[test]
    fn fork_tab_and_subagent_projection_preserve_agent_identity() {
        let workspace = WorkspaceId::new();
        let root_pane = PaneId::new();
        let mut tab = Tab::new_root_agent(
            TabId::new(),
            workspace,
            root_pane,
            Name::new("Fork").unwrap(),
            "codex",
            "thread-fork".into(),
        );
        let projection = PaneId::new();
        tab.split_pane(
            root_pane,
            Pane::subagent_projection(projection, root_pane, "codex", "thread-child".into()),
            SplitAxis::Horizontal,
            5_000,
        )
        .unwrap();
        assert!(matches!(
            &tab.panes[&projection].content,
            PaneContent::SubagentProjection {
                parent_pane_id,
                provider_subagent_id,
                ..
            } if *parent_pane_id == root_pane && provider_subagent_id == "thread-child"
        ));
    }

    #[test]
    fn invalid_ratio_does_not_mutate_tab() {
        let pane = PaneId::new();
        let mut tab = Tab::new_terminal(
            TabId::new(),
            WorkspaceId::new(),
            pane,
            Name::new("Shell").unwrap(),
        );
        let before = tab.clone();
        assert_eq!(
            tab.split_pane(pane, Pane::terminal(PaneId::new()), SplitAxis::Vertical, 0),
            Err(DomainError::InvalidSplitRatio)
        );
        assert_eq!(tab, before);
    }

    #[test]
    fn splits_put_the_new_pane_second_and_refuse_without_changing_the_tab() {
        let (first, second, third) = (PaneId::new(), PaneId::new(), PaneId::new());
        let mut tab = Tab::new_terminal(
            TabId::new(),
            WorkspaceId::new(),
            first,
            Name::new("Shell").unwrap(),
        );
        let projection = Pane::subagent_projection(third, first, "codex", "child".into());
        tab.split_pane(first, Pane::terminal(second), SplitAxis::Vertical, 3_000)
            .unwrap();
        tab.split_pane(first, projection.clone(), SplitAxis::Horizontal, 5_000)
            .unwrap();
        assert_eq!(tab.revision, Revision::new(2).unwrap());
        assert_eq!(tab.panes[&second], Pane::terminal(second));
        assert_eq!(tab.panes[&third], projection);
        assert_eq!(
            tab.layout,
            LayoutNode::Split {
                axis: SplitAxis::Vertical,
                ratio: 3_000,
                first: Box::new(LayoutNode::Split {
                    axis: SplitAxis::Horizontal,
                    ratio: 5_000,
                    first: Box::new(LayoutNode::Leaf { pane_id: first }),
                    second: Box::new(LayoutNode::Leaf { pane_id: third }),
                }),
                second: Box::new(LayoutNode::Leaf { pane_id: second }),
            }
        );
        let before = tab.clone();
        let unknown = PaneId::new();
        // The ratio is checked first, then the target, then the new Pane's ID.
        let existing = Pane::subagent_projection(second, first, "codex", "x".into());
        for (result, error) in [
            (
                tab.split_pane(unknown, existing.clone(), SplitAxis::Vertical, 0),
                DomainError::InvalidSplitRatio,
            ),
            (
                tab.split_pane(unknown, existing.clone(), SplitAxis::Vertical, 1),
                DomainError::PaneNotFound,
            ),
            (
                tab.split_pane(first, existing.clone(), SplitAxis::Vertical, 1),
                DomainError::DuplicatePane,
            ),
            (
                tab.split_pane(unknown, existing.clone(), SplitAxis::Horizontal, 5_000),
                DomainError::PaneNotFound,
            ),
            (
                tab.split_pane(first, existing, SplitAxis::Horizontal, 5_000),
                DomainError::DuplicatePane,
            ),
        ] {
            assert_eq!(result, Err(error));
            assert_eq!(tab, before);
        }
    }
}
