//! The Stoa CLI's requests over the local control socket: open a typed agent command's session in
//! the calling Terminal's Pane, open a Git Pane, and inspect and drive this Host's Agent Panes.
use super::*;
use stoa_protocol::AgentNotificationMode;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentStartRequest {
    pub operation_id: Uuid,
    pub source_pane_id: PaneId,
    pub cwd: PathBuf,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub provider_session_id: Option<String>,
    /// The calling shell's environment without the terminal screen's and Stoa's variables, which
    /// the agent runs in as the CLI started there would.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<ShellEnvironment>,
}

fn default_provider() -> String {
    "codex".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentStartResponse {
    pub pane_id: PaneId,
    pub thread_id: String,
    pub reused: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentSessionSummary {
    pub thread_id: String,
    pub name: Option<String>,
    pub preview: String,
    pub cwd: PathBuf,
    pub model_provider: String,
    pub git_branch: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub status: String,
    pub open_pane_id: Option<PaneId>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentInfoRequest {
    pub provider: String,
    pub cwd: PathBuf,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentChoiceOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentModelInfo {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thinking_options: Vec<LocalAgentChoiceOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_thinking_option_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentOptionInfo {
    pub id: String,
    pub label: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<LocalAgentChoiceOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_value: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentInfoResponse {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub cwd: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_mode_id: Option<String>,
    #[serde(default)]
    pub models: Vec<LocalAgentModelInfo>,
    #[serde(default)]
    pub modes: Vec<LocalAgentChoiceOption>,
    #[serde(default)]
    pub options: Vec<LocalAgentOptionInfo>,
    #[serde(default)]
    pub image_mime_types: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalPaneStatus {
    Idle,
    Running,
    WaitingApproval,
    BackgroundTasks,
    Recovering,
    Error,
    Unavailable,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub options: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneListRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_pane_id: Option<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<stoa_domain::WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<stoa_domain::TabId>,
    #[serde(default)]
    pub current_workspace: bool,
    #[serde(default)]
    pub current_tab: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<LocalPaneStatus>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneSummary {
    pub id: PaneId,
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<LocalPaneStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_preview: Option<String>,
    #[serde(default)]
    pub pending_requests: usize,
    #[serde(default)]
    pub background_tasks: usize,
    #[serde(default)]
    pub current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<AgentNotificationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<LocalPaneSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTabSummary {
    pub id: stoa_domain::TabId,
    pub title: String,
    pub panes: Vec<LocalPaneSummary>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWorkspaceSummary {
    pub id: stoa_domain::WorkspaceId,
    pub title: String,
    pub tabs: Vec<LocalTabSummary>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneListResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_workspace_id: Option<stoa_domain::WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_tab_id: Option<stoa_domain::TabId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_pane_id: Option<PaneId>,
    pub workspaces: Vec<LocalWorkspaceSummary>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LocalPaneOpenPlacement {
    #[default]
    Auto,
    NewWorkspace {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    NewTab {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_id: Option<stoa_domain::WorkspaceId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_name: Option<String>,
    },
    Beside {
        pane_id: PaneId,
    },
    Below {
        pane_id: PaneId,
    },
    BesideSelf,
    BelowSelf,
    InTab {
        tab_id: stoa_domain::TabId,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneOpenRequest {
    pub operation_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_pane_id: Option<PaneId>,
    pub provider: String,
    pub cwd: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_session_id: Option<String>,
    #[serde(default)]
    pub placement: LocalPaneOpenPlacement,
    #[serde(default)]
    pub settings: LocalPaneSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<AgentNotificationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default)]
    pub images: Vec<PathBuf>,
    #[serde(default)]
    pub wait: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<ShellEnvironment>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneOpenResponse {
    pub workspace_id: stoa_domain::WorkspaceId,
    pub tab_id: stoa_domain::TabId,
    pub pane_id: PaneId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub provider: String,
    pub session_id: String,
    pub cwd: PathBuf,
    pub opened_by: String,
    #[serde(default)]
    pub notifications: AgentNotificationMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<LocalPaneSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<LocalPaneWaitResponse>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneSetRequest {
    pub pane_id: PaneId,
    #[serde(default)]
    pub settings: LocalPaneSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<AgentNotificationMode>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneSetResponse {
    pub pane_id: PaneId,
    pub settings: LocalPaneSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<AgentNotificationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneSendRequest {
    pub operation_id: Uuid,
    pub pane_id: PaneId,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Vec<PathBuf>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub wait: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneSendResponse {
    pub pane_id: PaneId,
    pub operation_id: Uuid,
    pub cursor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<LocalPaneWaitResponse>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalPaneWaitStatus {
    Completed,
    BackgroundTasks,
    WaitingApproval,
    Failed,
    Aborted,
    Unavailable,
    Timeout,
}

impl LocalPaneWaitStatus {
    pub const fn exit_code(self) -> i32 {
        match self {
            Self::Completed | Self::BackgroundTasks => 0,
            Self::WaitingApproval => 2,
            Self::Failed | Self::Aborted | Self::Unavailable => 3,
            Self::Timeout => 124,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanePendingRequest {
    pub id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneWaitRequest {
    pub pane_id: PaneId,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pane_ids: Vec<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub since_by_pane: BTreeMap<PaneId, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneWaitResponse {
    pub pane_id: PaneId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<stoa_domain::WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<stoa_domain::TabId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub status: LocalPaneWaitStatus,
    pub cursor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_requests: Vec<LocalPanePendingRequest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub background_tasks: Vec<AgentBackgroundTask>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneReadRequest {
    pub pane_id: PaneId,
    #[serde(default)]
    pub turns: Option<usize>,
    #[serde(default)]
    pub all: bool,
    #[serde(default)]
    pub include_tools: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneReadEntry {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

fn is_zero_usize(value: &usize) -> bool {
    *value == 0
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneReadTurn {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub tool_calls: usize,
    pub entries: Vec<LocalPaneReadEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneReadResponse {
    pub pane_id: PaneId,
    pub provider: String,
    pub status: LocalPaneStatus,
    pub total_turns: usize,
    pub turns: Vec<LocalPaneReadTurn>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_requests: Vec<LocalPanePendingRequest>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneStopRequest {
    pub pane_id: PaneId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneStopResponse {
    pub pane_id: PaneId,
    pub stopped: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneCloseRequest {
    pub operation_id: Uuid,
    pub pane_id: PaneId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_pane_id: Option<PaneId>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPaneCloseResponse {
    pub pane_id: PaneId,
    pub closed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LocalAgentControlRequest {
    Git(stoa_protocol::GitPaneCreateRequest),
    Launch(Box<super::terminal_launch::LocalAgentLaunchRequest>),
    AgentInfo(LocalAgentInfoRequest),
    PaneList(LocalPaneListRequest),
    PaneOpen(Box<LocalPaneOpenRequest>),
    PaneSet(LocalPaneSetRequest),
    PaneSend(LocalPaneSendRequest),
    PaneWait(LocalPaneWaitRequest),
    PaneRead(LocalPaneReadRequest),
    PaneMarkRead {
        terminal_pane_id: Option<PaneId>,
        pane_id: PaneId,
        turn_id: String,
    },
    PaneStop(LocalPaneStopRequest),
    PaneClose(LocalPaneCloseRequest),
    JobList,
    JobShow(crate::jobs::rpc::LocalJobShowRequest),
    JobCreate(Box<crate::jobs::rpc::LocalJobCreateRequest>),
    JobUpdate(Box<crate::jobs::rpc::LocalJobUpdateRequest>),
    JobSetEnabled(crate::jobs::rpc::LocalJobSetEnabledRequest),
    JobRun(crate::jobs::rpc::LocalJobRunRequest),
    JobRuns(crate::jobs::rpc::LocalJobRunsRequest),
    JobHook(crate::jobs::rpc::LocalJobHookRequest),
    JobDelete(crate::jobs::rpc::LocalJobDeleteRequest),
    JobPath,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum LocalAgentControlResponse {
    Agent(LocalAgentStartResponse),
    Launch(super::terminal_launch::LocalAgentLaunchResponse),
    AgentInfo(LocalAgentInfoResponse),
    PaneList(LocalPaneListResponse),
    PaneOpen(LocalPaneOpenResponse),
    PaneSet(LocalPaneSetResponse),
    PaneSend(LocalPaneSendResponse),
    PaneWait(LocalPaneWaitResponse),
    PaneRead(LocalPaneReadResponse),
    PaneMarkedRead,
    PaneStop(LocalPaneStopResponse),
    PaneClose(LocalPaneCloseResponse),
    JobList(crate::jobs::rpc::LocalJobListResponse),
    JobShow(Box<crate::jobs::rpc::LocalJobShowResponse>),
    JobCreate(crate::jobs::rpc::LocalJobCreateResponse),
    JobUpdate(crate::jobs::rpc::LocalJobCreateResponse),
    JobSetEnabled(crate::jobs::rpc::LocalJobSummaryResponse),
    JobRun(crate::jobs::rpc::LocalJobRunResponse),
    JobRuns(crate::jobs::rpc::LocalJobRunsResponse),
    JobHook(crate::jobs::rpc::LocalJobHookResponse),
    JobDelete(crate::jobs::rpc::LocalJobDeleteResponse),
    JobPath(crate::jobs::rpc::LocalJobPathResponse),
}

impl AgentManager {
    pub async fn open_git(
        &self,
        mut request: stoa_protocol::GitPaneCreateRequest,
    ) -> DaemonResult<LocalAgentStartResponse> {
        request.path = crate::git::repository(std::path::Path::new(&request.path)).await?;
        let (generation, key) = self
            .relay_key()
            .active
            .ok_or_else(|| DaemonError::configuration("Host key unavailable for Git conversion"))?;
        let repository_name: String = request
            .path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("Repository")
            .chars()
            .take(60)
            .collect();
        let title = format!("Git · {repository_name}");
        let seal = |purpose: &str| {
            crate::e2e::seal_value(&key, self.daemon_id, generation, purpose, &title)
                .map_err(|error| DaemonError::configuration(error.to_string()))
        };
        let layout = self.daemon_layout().await?;
        let default = layout.tabs.iter().any(|tab| {
            tab.panes.contains_key(&request.source_pane_id)
                && tab.panes.len() == 1
                && tab.name.as_str() == "Terminal"
        });
        let stored = stoa_protocol::StoredGitPaneCreate {
            operation_id: request.operation_id,
            source_pane_id: request.source_pane_id,
            content: self
                .seal_pane_content(&stoa_domain::PaneContent::Git { path: request.path })?,
            title: seal("identity.aiTitle")?,
            default_tab_name: default.then(|| seal("tab.name")).transpose()?,
        };
        let response = self
            .api
            .create_git_pane(self.daemon_id, &self.credential, &stored)
            .await?;
        Ok(LocalAgentStartResponse {
            pane_id: response.pane_id,
            thread_id: String::new(),
            reused: false,
        })
    }

    /// Tests start a Pane's session as a typed agent command without options does: with the
    /// agent's own settings.
    #[cfg(any(test, feature = "test-support"))]
    pub async fn start_agent(
        self: &Arc<Self>,
        request: LocalAgentStartRequest,
    ) -> DaemonResult<LocalAgentStartResponse> {
        self.start_agent_with_publication(request, true, None).await
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[tokio::test]
    async fn session_list_uses_recency_and_marks_open_threads() {
        let manager = test_manager().await;
        let open_pane_id = PaneId::new();
        manager
            .thread_panes
            .lock()
            .await
            .insert("thread-open".into(), open_pane_id);
        super::super::utility::install_utility_fixture(&manager, crate::agent_fixture::ProviderFixture::fixture_handler(
            |method, args| {
                assert_eq!(method, "listSessions");
                assert_eq!(
                    args,
                    json!([{"provider":"codex","cwd":"/workspace/project"}, false])
                );
                json!([
                    {"threadId":"thread-old","cwd":"/workspace/project","title":null,"preview":"older","updatedAt":100},
                    {"threadId":"thread-open","cwd":"/workspace/project","title":"Existing work","preview":"first prompt","updatedAt":200},
                    {"threadId":"no-directory","title":"skipped","preview":"","updatedAt":300}
                ])
            },
        )).await;
        let sessions: Vec<LocalAgentSessionSummary> = serde_json::from_value(
            manager
                .picker_sessions(
                    PaneId::new(),
                    "codex",
                    Path::new("/workspace/project"),
                    &json!({"all":false}),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].thread_id, "thread-open");
        assert_eq!(sessions[0].name.as_deref(), Some("Existing work"));
        assert_eq!(sessions[0].updated_at, 200);
        assert_eq!(sessions[0].model_provider, "codex");
        assert_eq!(sessions[0].open_pane_id, Some(open_pane_id));
        assert_eq!(sessions[1].open_pane_id, None);
    }

    #[test]
    fn local_control_requests_are_explicitly_tagged() {
        let source_pane_id = PaneId::new();
        let request = LocalAgentControlRequest::Launch(Box::new(
            super::super::terminal_launch::LocalAgentLaunchRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id,
                cwd: "/work".into(),
                launch: crate::agent_command::PaneLaunch {
                    provider: "claude".into(),
                    session: crate::agent_command::SessionChoice::Resume {
                        session: "thread-1".into(),
                    },
                    prompt: None,
                    cwd: None,
                    settings: serde_json::Map::new(),
                },
                env: ShellEnvironment::new(),
            },
        ));
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["type"], "launch");
        assert_eq!(json["sourcePaneId"], source_pane_id.to_string());
        assert_eq!(json["launch"]["session"]["kind"], "resume");
        assert!(matches!(
            serde_json::from_value::<LocalAgentControlRequest>(json).unwrap(),
            LocalAgentControlRequest::Launch(request) if request.source_pane_id == source_pane_id
        ));
    }
}
