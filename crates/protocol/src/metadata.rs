use serde::{Deserialize, Serialize};
use stoa_domain::{Tab, Workspace};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataWork {
    pub workspace: Workspace,
    pub tabs: Vec<Tab>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub identities: Vec<IdentityView>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GeneratedIdentity {
    pub id: Uuid,
    pub title: String,
    pub description: String,
}

impl GeneratedIdentity {
    /// An identity that clears the generated title and description, for an item without the
    /// activity a title would describe.
    pub fn cleared(id: Uuid) -> Self {
        Self {
            id,
            title: String::new(),
            description: String::new(),
        }
    }

    pub fn is_cleared(&self) -> bool {
        self.title.trim().is_empty() && self.description.trim().is_empty()
    }

    /// A title within limits, or a clear.
    pub fn valid(&self) -> bool {
        (self.is_cleared() || !self.title.trim().is_empty())
            && self.title.chars().count() <= 80
            && self.description.chars().count() <= 240
            && !self
                .title
                .chars()
                .chain(self.description.chars())
                .any(char::is_control)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataResult {
    pub source: MetadataWork,
    pub identities: Vec<GeneratedIdentity>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct IdentityView {
    pub id: Uuid,
    pub title: Option<String>,
    pub description: Option<String>,
    pub manual_title: Option<String>,
    /// An Agent Pane's title in its agent's own records: shown under `manual_title` and over the
    /// generated `title` when a person set it, otherwise only in place of a generated title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_title: Option<String>,
    /// Whether a person set `native_title` (a rename in Stoa or in the agent's CLI) rather than
    /// the agent making it up itself. A named title shows over the generated `title`; an unnamed
    /// one only stands in while there is no generated title.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub native_title_named: bool,
    pub revision: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IdentityRename {
    pub id: Uuid,
    pub title: Option<crate::Sealed>,
    pub expected_revision: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMetadataWork {
    pub workspace: crate::StoredWorkspace,
    pub tabs: Vec<crate::StoredTab>,
    pub identities: Vec<StoredIdentityView>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StoredIdentityView<S = crate::Sealed> {
    pub id: Uuid,
    pub daemon_id: stoa_domain::DaemonId,
    pub fields: crate::StoredIdentity<S>,
    pub revision: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MetadataWrite {
    pub workspace: stoa_domain::WorkspaceId,
    pub workspace_revision: stoa_domain::Revision,
    pub tabs: Vec<(stoa_domain::TabId, stoa_domain::Revision)>,
    pub identities: Vec<GeneratedIdentityWrite>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GeneratedIdentityWrite {
    pub id: Uuid,
    pub title: Option<crate::Sealed>,
    pub description: Option<crate::Sealed>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeIdentityWrite {
    pub title: Option<crate::Sealed>,
    pub named: bool,
    pub clear_manual: bool,
    pub expected_revision: i64,
    pub generation: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDaemonLayout {
    #[serde(flatten)]
    pub layout: crate::StoredLayout,
    pub identities: Vec<StoredIdentityView>,
    pub pane_notifications:
        std::collections::BTreeMap<stoa_domain::PaneId, crate::AgentNotificationMode>,
}
