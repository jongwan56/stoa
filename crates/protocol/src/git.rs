use serde::{Deserialize, Serialize};
use std::time::Duration;
use stoa_domain::PaneId;
use uuid::Uuid;

/// Maximum runtime of the fetch, pull or push command itself.
pub const GIT_TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);
/// Also allow for the repository, branch, upstream and worktree checks before the command.
pub const GIT_TRANSFER_OPERATION_TIMEOUT: Duration =
    GIT_TRANSFER_TIMEOUT.saturating_add(Duration::from_secs(60));

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GitQuery {
    History {
        limit: u32,
    },
    Commit {
        oid: String,
    },
    Changes,
    Workbench {
        limit: u32,
    },
    Files {
        revision: GitRevision,
    },
    FileDiff {
        revision: GitRevision,
        path: String,
    },
    Network {
        action: GitNetworkAction,
        operation_id: Uuid,
        expected_head: String,
        expected_branch: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub oid: String,
    pub parents: Vec<String>,
    pub refs: String,
    pub subject: String,
    pub author: String,
    pub date: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GitResult {
    Workbench {
        commits: Vec<GitCommit>,
        branch: String,
        head: String,
        refs: Vec<GitRef>,
        remotes: Vec<String>,
        upstream: Option<String>,
        ahead: u32,
        behind: u32,
        staged: Vec<GitFile>,
        unstaged: Vec<GitFile>,
        has_more: bool,
    },
    Files {
        files: Vec<GitFile>,
    },
    Operation {
        message: String,
    },
    History {
        commits: Vec<GitCommit>,
        branch: String,
        status: String,
        has_more: bool,
    },
    Diff {
        text: String,
    },
    Error {
        message: String,
    },
}

/// The fields of a sealed `gitQuery` Host request: what the Git Pane asks of its repository.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct GitQueryRequest {
    pub pane_id: PaneId,
    pub path: String,
    pub query: GitQuery,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPaneCreateRequest {
    pub operation_id: Uuid,
    pub source_pane_id: PaneId,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum GitRevision {
    Commit { oid: String },
    Staged,
    Unstaged,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum GitNetworkAction {
    Fetch,
    Pull,
    Push,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct GitRef {
    pub name: String,
    pub oid: String,
    pub kind: String,
    pub current: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct GitFile {
    pub path: String,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredGitPaneCreate {
    pub operation_id: uuid::Uuid,
    pub source_pane_id: stoa_domain::PaneId,
    pub content: crate::StoredPaneContent,
    pub title: crate::Sealed,
    pub default_tab_name: Option<crate::Sealed>,
}
