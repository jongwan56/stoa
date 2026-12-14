//! Local control socket request and response payloads for `stoa job`.
use std::{collections::BTreeMap, path::PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use stoa_domain::{PaneId, TabId, WorkspaceId};
use stoa_protocol::LocalizedText;
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobSummary {
    pub id: Uuid,
    pub name: String,
    pub enabled: bool,
    pub path: PathBuf,
    #[serde(default)]
    pub triggers: Vec<String>,
    #[serde(default)]
    pub has_gate: bool,
    pub target: String,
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
    #[serde(default)]
    pub active_runs: usize,
    #[serde(default)]
    pub total_runs: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInvalidJobFile {
    pub path: PathBuf,
    pub error: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobListResponse {
    pub jobs_dir: PathBuf,
    pub state_dir: PathBuf,
    #[serde(default)]
    pub jobs: Vec<LocalJobSummary>,
    #[serde(default)]
    pub invalid: Vec<LocalInvalidJobFile>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobRunRecord {
    pub id: Uuid,
    pub job_id: Uuid,
    pub job_name: String,
    pub run_number: i64,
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
    /// `summary` as the Host's sentence (why a run was skipped), for a device to show in its own
    /// language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_localized: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `error` as the Host's sentence, for a device to show in its own language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_localized: Option<LocalizedText>,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobGateState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobPaneAnchor {
    pub pane_id: PaneId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobShowRequest {
    pub name_or_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobShowResponse {
    pub job: LocalJobSummary,
    pub front_matter: Value,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_state: Option<LocalJobGateState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_auth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_anchor: Option<LocalJobPaneAnchor>,
    #[serde(default)]
    pub recent_runs: Vec<LocalJobRunRecord>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobSummaryResponse {
    pub job: LocalJobSummary,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobCreateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_pane_id: Option<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_markdown: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catch_up: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_glob: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub watch_events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_debounce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_pane_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_job: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_job_event: Option<String>,
    #[serde(default)]
    pub webhook: bool,
    #[serde(default)]
    pub webhook_url_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_verify: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_timeout: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub options: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<stoa_protocol::AgentNotificationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlap: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobCreateResponse {
    pub job: LocalJobSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook: Option<LocalJobHookResponse>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobUpdateRequest {
    pub name_or_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_pane_id: Option<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_markdown: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catch_up: Option<String>,
    #[serde(default)]
    pub clear_schedule: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(default)]
    pub clear_once: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_glob: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub watch_events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_debounce: Option<String>,
    #[serde(default)]
    pub clear_watch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_pane_event: Option<String>,
    #[serde(default)]
    pub clear_on_pane: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_job: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_job_event: Option<String>,
    #[serde(default)]
    pub clear_after_job: bool,
    #[serde(default)]
    pub webhook: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_url_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_verify: Option<String>,
    #[serde(default)]
    pub clear_webhook: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_timeout: Option<String>,
    #[serde(default)]
    pub clear_gate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default)]
    pub clear_workspace: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub options: BTreeMap<String, Value>,
    #[serde(default)]
    pub clear_options: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<stoa_protocol::AgentNotificationMode>,
    #[serde(default)]
    pub clear_notifications: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlap: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_limit: Option<u32>,
    #[serde(default)]
    pub clear_daily_limit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<u32>,
    #[serde(default)]
    pub clear_max_runs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub clear_expires_at: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobSetEnabledRequest {
    pub name_or_id: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobRunRequest {
    pub name_or_id: String,
    #[serde(default)]
    pub skip_gate: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobRunResponse {
    pub run: LocalJobRunRecord,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobRunsRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_or_id: Option<String>,
    #[serde(default = "default_runs_limit")]
    pub limit: usize,
}

fn default_runs_limit() -> usize {
    20
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobRunsResponse {
    pub runs: Vec<LocalJobRunRecord>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobHookRequest {
    pub name_or_id: String,
    #[serde(default)]
    pub rotate: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobHookResponse {
    pub job_id: Uuid,
    pub job_name: String,
    pub hook_id: String,
    pub url: String,
    pub secret: String,
    pub auth_mode: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobDeleteRequest {
    pub name_or_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobDeleteResponse {
    pub id: Uuid,
    pub name: String,
    pub path: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobPathResponse {
    pub config_dir: PathBuf,
    pub state_dir: PathBuf,
}
