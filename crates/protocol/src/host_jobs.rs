//! Host job status board payloads: lightweight live summaries and stateless Daemon RPC queries
//! and actions (`list`, `show`, `setEnabled`, `run`, `delete`).
//!
//! Webhook URLs and secrets are deliberately excluded from these types and remain CLI-only via
//! `stoa job hook`.
use serde::{Deserialize, Serialize};
use stoa_domain::{DaemonId, PaneId, TabId, WorkspaceId};
use uuid::Uuid;

use crate::LocalizedText;

/// Lightweight summary of a Host's configured jobs, pushed over control sockets to keep sidebar
/// indicators current without polling or persisting job definitions on the Server.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJobsSummary {
    pub total: u32,
    pub enabled: u32,
    /// Currently active or waiting job runs on the Host.
    pub running: u32,
    /// Enabled or one-shot jobs whose most recent run failed.
    pub failed: u32,
    /// Markdown files in `<config>/jobs/` that failed to parse or validate.
    pub invalid: u32,
}

/// The last job summary one Daemon reported.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonHostJobsSummary {
    pub daemon_id: DaemonId,
    pub summary: HostJobsSummary,
}

/// A `.md` file in `<config>/jobs/` that could not be parsed or validated.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostInvalidJobFile {
    pub path: String,
    pub error: String,
}

/// Summary of one configured Host job for the status board list.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJobSummary {
    pub id: Uuid,
    pub name: String,
    pub enabled: bool,
    pub path: String,
    #[serde(default)]
    pub triggers: Vec<String>,
    #[serde(default)]
    pub has_gate: bool,
    pub target: String,
    /// Linked or most recently used Pane for quick navigation when still open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_summary: Option<String>,
    /// `last_run_summary` as the Host's sentence (why the run was skipped), which a page shows in
    /// its own language. Absent for a command's output and for runs kept before it was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_summary_localized: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_error: Option<String>,
    /// `last_run_error` as the Host's sentence, which a page shows in its own language. Absent
    /// for anyone else's words (the command's, the operating system's) and for runs kept before
    /// it was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_error_localized: Option<LocalizedText>,
    #[serde(default)]
    pub active_runs: u32,
    #[serde(default)]
    pub total_runs: u64,
}

/// Configured pre-check shell gate on a Host job.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJobGateConfig {
    pub command: String,
    pub when: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout: Option<String>,
}

/// Last observed shell gate evaluation state.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJobGateState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<String>,
}

/// One recorded execution of a Host job.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJobRun {
    pub id: Uuid,
    pub job_id: Uuid,
    pub run_number: u64,
    pub trigger_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_detail: Option<String>,
    pub target_kind: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<TabId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// `summary` as the Host's sentence (why the run was skipped), which a page shows in its own
    /// language. Absent for a command's output and for runs kept before it was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_localized: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `error` as the Host's sentence, which a page shows in its own language. Absent for anyone
    /// else's words (the command's, the operating system's) and for runs kept before it was
    /// recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_localized: Option<LocalizedText>,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

/// Read-only inspection view of one Host job (excluding webhook URLs and secrets).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJobDetail {
    pub job: HostJobSummary,
    pub target_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub overlap: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate: Option<HostJobGateConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_state: Option<HostJobGateState>,
    /// Webhook authentication mode label (`secret/hmac`, `urlOnly`, `verify`), when configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_auth: Option<String>,
    pub body: String,
    #[serde(default)]
    pub recent_runs: Vec<HostJobRun>,
}

/// Action sent from the Web jobs status board to a connected Host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostJobsAction {
    List,
    Show {
        job_id: Uuid,
    },
    SetEnabled {
        job_id: Uuid,
        enabled: bool,
    },
    Run {
        job_id: Uuid,
        #[serde(default)]
        skip_gate: bool,
    },
    Delete {
        job_id: Uuid,
    },
}

/// Response returned by a Host for a `HostJobsAction`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostJobsResponse {
    List {
        jobs_dir: String,
        #[serde(default)]
        jobs: Vec<HostJobSummary>,
        #[serde(default)]
        invalid: Vec<HostInvalidJobFile>,
    },
    Show {
        detail: Box<HostJobDetail>,
    },
    SetEnabled {
        job: HostJobSummary,
    },
    Run {
        run: HostJobRun,
    },
    Delete {
        job_id: Uuid,
    },
}
