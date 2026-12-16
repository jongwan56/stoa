mod calls;
mod checkout;
mod closed_items;
mod commands;
mod conversation;
pub(crate) mod directory_search;
mod drafts;
pub(crate) mod handover;
mod host_agents;
mod identity;
mod job_events;
pub(crate) use job_events::{JobEvents, PaneEvent};
mod local_control;
pub(crate) mod native_claude;
pub(crate) mod native_codex;
pub(crate) mod native_codex_rollout;
pub(crate) mod native_records;
mod pane_cli;
mod projection;
pub(crate) mod recovery;
mod search;
mod search_backfill;
mod sent_images;
mod servers;
mod sessions;
mod settings;
mod snapshot_delta;
mod state;
mod stoa_claude;
mod stored_writes;
mod terminal_launch;
mod uploads;
mod utility;
mod work_panes;
mod workspace_entries;
mod workspace_files;
mod workspace_watch;

use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use stoa_domain::{DaemonId, PENDING_PROVIDER_SESSION_PREFIX, PaneId};
use stoa_protocol::{
    AgentAttachment, AgentAttentionReason, AgentBackgroundTask, AgentClientMessage,
    AgentDaemonMessage, AgentForkPlacement, AgentItemKind, AgentItemStatus, AgentPaneHostUpdate,
    AgentPendingQuestion, AgentProviderAction, AgentProviderActionResult, AgentRuntimeMetadata,
    AgentRuntimeSnapshot, AgentText, AgentTimelineItem, AgentTurnState,
    DaemonAgentForkCreateRequest, DaemonAgentPaneCreateRequest,
    DaemonSubagentProjectionCreateRequest,
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Mutex, broadcast},
};
use uuid::Uuid;

use crate::{
    api::ServerApi,
    db,
    error::{DaemonError, DaemonResult},
    hosted::{AgentHostEvent, HostedAgentSession},
};

pub use local_control::{
    LocalAgentChoiceOption, LocalAgentControlRequest, LocalAgentControlResponse,
    LocalAgentInfoRequest, LocalAgentInfoResponse, LocalAgentModelInfo, LocalAgentOptionInfo,
    LocalAgentSessionSummary, LocalAgentStartRequest, LocalAgentStartResponse,
    LocalPaneCloseRequest, LocalPaneCloseResponse, LocalPaneListRequest, LocalPaneListResponse,
    LocalPaneOpenPlacement, LocalPaneOpenRequest, LocalPaneOpenResponse, LocalPanePendingRequest,
    LocalPaneReadEntry, LocalPaneReadRequest, LocalPaneReadResponse, LocalPaneReadTurn,
    LocalPaneSendRequest, LocalPaneSendResponse, LocalPaneSetRequest, LocalPaneSetResponse,
    LocalPaneSettings, LocalPaneStatus, LocalPaneStopRequest, LocalPaneStopResponse,
    LocalPaneSummary, LocalPaneWaitRequest, LocalPaneWaitResponse, LocalPaneWaitStatus,
    LocalTabSummary, LocalWorkspaceSummary,
};
pub(crate) use pane_cli::parse_cursor_completed_turns;
pub use terminal_launch::{LocalAgentLaunchRequest, LocalAgentLaunchResponse};

/// The environment of the shell the Stoa CLI ran in, which an agent it starts runs in. Held in
/// memory only: a shell environment may hold secrets.
pub type ShellEnvironment = BTreeMap<String, String>;

/// A request for a Pane whose agent this Daemon does not hold: a page can still send one while the
/// Pane closes, or before the Daemon has taken the Pane back after it started.
fn unknown_pane() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!("daemon.agent.paneNotFound"))
}

/// A request that needs the Pane's working directory before its agent has reported one.
fn unknown_directory() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!("daemon.agent.directoryUnknown"))
}

/// The environment this process runs in, as an agent started from it takes it: without the
/// terminal screen's and Stoa's variables.
pub fn calling_shell_environment() -> ShellEnvironment {
    crate::login_path::agent_environment(
        std::env::vars_os(),
        crate::login_path::EnvironmentSource::CallingShell,
    )
}

/// The calling shell's working directory as the shell names it (`pwd -L`): its `PWD` when that is
/// an absolute path without `.` or `..` that reaches the process's directory, perhaps through a
/// symbolic link, else the physical directory. An agent started from the shell gets the same
/// directory as its `PWD` says.
pub fn calling_shell_directory() -> std::io::Result<PathBuf> {
    Ok(logical_directory(
        crate::env::pwd(),
        std::env::current_dir()?,
    ))
}

fn logical_directory(pwd: Option<PathBuf>, physical: PathBuf) -> PathBuf {
    let Some(pwd) = pwd.filter(|pwd| {
        pwd.is_absolute()
            && !pwd.components().any(|component| {
                matches!(
                    component,
                    std::path::Component::CurDir | std::path::Component::ParentDir
                )
            })
    }) else {
        return physical;
    };
    if same_directory(&pwd, &physical) {
        pwd
    } else {
        physical
    }
}

#[cfg(unix)]
fn same_directory(left: &Path, right: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(left), std::fs::metadata(right)) {
        (Ok(left), Ok(right)) => left.dev() == right.dev() && left.ino() == right.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_directory(left: &Path, right: &Path) -> bool {
    matches!(
        (std::fs::canonicalize(left), std::fs::canonicalize(right)),
        (Ok(left), Ok(right)) if left == right
    )
}
use state::{
    AgentRuntime, AgentSubagent, AgentSubagentStatus, OperationResult, ProviderAttention,
    empty_timeline_item, snapshot, upsert,
};
use uploads::UploadState;

/// An Agent Pane the Server's stored layout lists for this Host, opened from its sealed content.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPaneInventory {
    pub pane_id: PaneId,
    pub provider: String,
    pub provider_session_id: String,
    pub parent_pane_id: Option<PaneId>,
    /// Working directory retained for a restored Root Agent when its Daemon has no local record.
    pub cwd: Option<String>,
    /// How this Root Agent Pane was opened when it was not started directly by the user.
    pub origin: Option<stoa_domain::PaneOrigin>,
}

pub struct AgentManager {
    api: ServerApi,
    daemon_id: DaemonId,
    credential: String,
    pool: SqlitePool,
    relay_key: std::sync::RwLock<crate::terminal::TerminalRelayKey>,
    stored_keys: std::sync::RwLock<std::collections::BTreeMap<u32, crate::e2e::Key>>,
    /// Every Agent Pane's session on its provider in the Agent Host.
    hosted_sessions: Mutex<HashMap<PaneId, HostedAgentSession>>,
    /// Each Agent Pane's runtime state.
    ///
    /// Lock order: `runtimes`, then `thread_panes`, then `pending_draft_panes`. Holding one of
    /// them, take only a later one, never an earlier one: projecting a session's identity holds
    /// `runtimes` while it updates `thread_panes` and then reads `pending_draft_panes`.
    runtimes: Mutex<HashMap<PaneId, AgentRuntime>>,
    /// The Pane each native session belongs to. Locked after `runtimes`; see there.
    thread_panes: Mutex<HashMap<String, PaneId>>,
    events: broadcast::Sender<AgentDaemonMessage>,
    server_ports: Mutex<servers::Cache>,
    job_events: std::sync::OnceLock<JobEvents>,
    /// Where uploaded attachments are kept for the agent to read; see `uploads`.
    uploads_root: PathBuf,
    provider_state_dir: PathBuf,
    staging: Mutex<HashMap<Uuid, UploadState>>,
    resume_lock: Mutex<()>,
    #[cfg(any(test, feature = "test-support"))]
    utility_runtime: Mutex<Option<crate::agent_fixture::ProviderFixture>>,
    work_attachments: Mutex<HashMap<(PaneId, Uuid), stoa_domain::PaneContent>>,
    work_file_watches: Mutex<workspace_watch::Watches>,
    /// The Agent Host slots and which one new sessions start in; see `handover`.
    hosts: handover::HostSlots,
    /// Held while a Pane's session moves between Agent Hosts; its calls wait meanwhile.
    pane_gates: std::sync::Mutex<HashMap<PaneId, Arc<tokio::sync::RwLock<()>>>>,
    /// What keeps an older Agent Host running, reported to the Server.
    host_update_wait: tokio::sync::watch::Sender<Option<stoa_protocol::DaemonHostWait>>,
    /// Wakes the Agent Host handover loop immediately when a Pane closes, releases its process,
    /// finishes a turn on an outdated Host, or moves slots.
    handover_notify: Arc<tokio::sync::Notify>,
    /// Until the Server's Pane inventory has been applied, an empty runtime map proves nothing.
    inventory_reconciled: AtomicBool,
    /// Notifies local control callers and resumed Host jobs as soon as initial reconciliation lands.
    reconciled_tx: tokio::sync::watch::Sender<bool>,
    /// Counts changes to any Pane's background tasks, for the report that relays them.
    background_changes: tokio::sync::watch::Sender<u64>,
    /// Grace window after Daemon startup during which local control waits for initial reconciliation.
    startup_reconcile_deadline: std::sync::Mutex<Option<Instant>>,
    draft_creation_locks: Mutex<HashMap<PaneId, Arc<Mutex<()>>>>,
    /// Panes listing stored sessions for a typed agent command, with what that command gives the
    /// session chosen. Memory only, as the calling shell's environment is.
    session_pickers: Mutex<HashMap<PaneId, terminal_launch::PickerSlot>>,
    /// Panes showing the agent a typed command starts until it runs, with why it did not. Memory
    /// only: after a restart the Pane asks for the command again.
    launches: Mutex<HashMap<PaneId, terminal_launch::LaunchSlot>>,
    /// Stored sessions being started from a typed command or a session list.
    starting_sessions: terminal_launch::StartingSessions,
    /// Drafts whose session runs before the Server shows their Pane. Locked last; see `runtimes`.
    pending_draft_panes: Mutex<std::collections::HashSet<PaneId>>,
    file_downloads: Arc<crate::file_download::FileDownloads>,
    /// Panes this Daemon just published. A Pane inventory the Server sent before the publication
    /// may arrive after it; these Panes are not stale by it. Never held across an await.
    published: std::sync::Mutex<HashMap<PaneId, Instant>>,
    /// Whether closed sessions are being read for search; see `search_backfill`.
    backfilling: AtomicBool,
    /// Each person's Stoa conversation; see `conversation`.
    conversations: conversation::Conversations,
}

impl AgentManager {
    #[cfg(test)]
    pub(crate) const FIXTURE_HOST_KEY: crate::e2e::Key = [0x5a; 32];

    #[cfg(test)]
    pub(crate) fn set_fixture_host_key(&self) {
        self.set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, Self::FIXTURE_HOST_KEY)),
            rotating: false,
        });
        self.set_stored_keys(BTreeMap::from([(1, Self::FIXTURE_HOST_KEY)]));
    }

    #[cfg(all(test, unix))]
    pub(crate) fn fixture_stored_layout(
        daemon_id: DaemonId,
        layout: stoa_protocol::DaemonLayoutResponse,
    ) -> stoa_protocol::StoredDaemonLayout {
        use stoa_protocol::{StoredDaemonLayout, StoredLayout};
        assert!(layout.identities.is_empty());
        let seal_name = |purpose, name: stoa_domain::Name| {
            Some(
                crate::e2e::seal_value(&Self::FIXTURE_HOST_KEY, daemon_id, 1, purpose, &name)
                    .unwrap(),
            )
        };
        StoredDaemonLayout {
            layout: StoredLayout {
                workspaces: layout
                    .workspaces
                    .into_iter()
                    .map(|workspace| stoa_domain::Workspace {
                        forked: workspace.forked,
                        id: workspace.id,
                        daemon_id: workspace.daemon_id,
                        name: seal_name("workspace.name", workspace.name),
                        revision: workspace.revision,
                        tab_ids: workspace.tab_ids,
                    })
                    .collect(),
                tabs: layout
                    .tabs
                    .into_iter()
                    .map(|tab| stoa_domain::Tab {
                        forked: tab.forked,
                        id: tab.id,
                        workspace_id: tab.workspace_id,
                        name: seal_name("tab.name", tab.name),
                        revision: tab.revision,
                        panes: tab
                            .panes
                            .into_iter()
                            .map(|(id, pane)| {
                                let content = crate::e2e::stored_pane::seal_pane(
                                    &Self::FIXTURE_HOST_KEY,
                                    daemon_id,
                                    1,
                                    &pane.content,
                                )
                                .unwrap();
                                (id, stoa_domain::Pane { id, content })
                            })
                            .collect(),
                        layout: tab.layout,
                    })
                    .collect(),
            },
            identities: Vec::new(),
            pane_notifications: layout.pane_notifications,
        }
    }

    pub(crate) fn set_relay_key(&self, state: crate::terminal::TerminalRelayKey) {
        *self.relay_key.write().expect("agent relay keys lock") = state;
    }

    pub(crate) fn relay_key(&self) -> crate::terminal::TerminalRelayKey {
        *self.relay_key.read().expect("agent relay keys lock")
    }

    pub(crate) fn set_stored_keys(&self, keys: std::collections::BTreeMap<u32, crate::e2e::Key>) {
        *self.stored_keys.write().expect("Host stored keys lock") = keys;
    }

    pub(crate) fn open_stored<T: serde::de::DeserializeOwned>(
        &self,
        purpose: &str,
        sealed: &stoa_protocol::Sealed,
    ) -> crate::error::DaemonResult<T> {
        let generation = sealed.parts().0;
        let key = self
            .stored_keys
            .read()
            .expect("Host stored keys lock")
            .get(&generation)
            .copied()
            .or_else(|| {
                self.relay_key()
                    .active
                    .filter(|(active, _)| *active == generation)
                    .map(|(_, key)| key)
            })
            .ok_or_else(|| {
                crate::error::DaemonError::configuration("stored Host key unavailable")
            })?;
        crate::e2e::open_value(&key, self.daemon_id, generation, purpose, sealed)
            .map_err(|error| crate::error::DaemonError::configuration(error.to_string()))
    }

    pub(crate) async fn stored_pane_content(
        &self,
        pane: PaneId,
    ) -> DaemonResult<stoa_domain::PaneContent> {
        let content = self
            .api
            .pane_content(self.daemon_id, &self.credential, pane)
            .await?;
        self.open_pane(content)
    }

    pub(crate) async fn terminal_source_directory(
        &self,
        source: stoa_domain::PaneId,
    ) -> Option<std::path::PathBuf> {
        let mut visited = std::collections::HashSet::new();
        let mut current = source;
        while visited.insert(current) {
            if let Some(cwd) = self.cwd(current).await {
                return Some(cwd);
            }
            let content = self
                .api
                .pane_content(self.daemon_id, &self.credential, current)
                .await
                .ok()?;
            match self.open_pane(content).ok()? {
                stoa_domain::PaneContent::Work { cwd, .. } => return Some(cwd.into()),
                stoa_domain::PaneContent::Git { path } => return Some(path.into()),
                stoa_domain::PaneContent::SubagentProjection { parent_pane_id, .. } => {
                    current = parent_pane_id
                }
                _ => return None,
            }
        }
        None
    }

    pub(crate) fn relay_daemon_id(&self) -> stoa_domain::DaemonId {
        self.daemon_id
    }

    pub(crate) fn relay_database(&self) -> &SqlitePool {
        &self.pool
    }

    pub(crate) async fn relay_background_tasks(
        &self,
    ) -> std::collections::BTreeMap<stoa_domain::PaneId, Vec<stoa_protocol::AgentBackgroundTask>>
    {
        self.runtimes
            .lock()
            .await
            .iter()
            .filter(|(_, runtime)| !runtime.background_tasks.is_empty())
            .map(|(pane, runtime)| (*pane, runtime.background_tasks.clone()))
            .collect()
    }

    /// Changes whenever a Pane's background tasks may have changed.
    pub(crate) fn background_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.background_changes.subscribe()
    }

    fn background_changed(&self) {
        self.background_changes.send_modify(|count| *count += 1);
    }

    pub(crate) async fn notice_background(&self, pane: PaneId) -> bool {
        self.runtimes
            .lock()
            .await
            .get(&pane)
            .is_some_and(|runtime| !runtime.background_tasks.is_empty())
    }

    pub fn new(
        api: ServerApi,
        daemon_id: DaemonId,
        credential: String,
        pool: SqlitePool,
        uploads_root: PathBuf,
        provider_state_dir: PathBuf,
    ) -> Arc<Self> {
        // Unfinished uploads are not resumed.
        let _ = std::fs::remove_dir_all(uploads_root.join(uploads::STAGING));
        let (events, _) = broadcast::channel(512);
        let hosts = handover::HostSlots::new(&provider_state_dir);
        Arc::new(Self {
            api,
            daemon_id,
            credential,
            pool,
            relay_key: Default::default(),
            stored_keys: Default::default(),
            hosted_sessions: Mutex::new(HashMap::new()),
            runtimes: Mutex::new(HashMap::new()),
            thread_panes: Mutex::new(HashMap::new()),
            events,
            server_ports: Default::default(),
            job_events: Default::default(),
            uploads_root,
            provider_state_dir,
            staging: Mutex::new(HashMap::new()),
            resume_lock: Mutex::new(()),
            #[cfg(any(test, feature = "test-support"))]
            utility_runtime: Mutex::new(None),
            work_attachments: Mutex::new(HashMap::new()),
            work_file_watches: Mutex::new(HashMap::new()),
            hosts,
            pane_gates: std::sync::Mutex::default(),
            host_update_wait: tokio::sync::watch::channel(None).0,
            handover_notify: Arc::new(tokio::sync::Notify::new()),
            inventory_reconciled: AtomicBool::new(false),
            reconciled_tx: tokio::sync::watch::channel(false).0,
            background_changes: tokio::sync::watch::Sender::new(0),
            startup_reconcile_deadline: std::sync::Mutex::new(None),
            draft_creation_locks: Mutex::new(HashMap::new()),
            session_pickers: Mutex::new(HashMap::new()),
            launches: Mutex::new(HashMap::new()),
            starting_sessions: Arc::default(),
            pending_draft_panes: Mutex::new(std::collections::HashSet::new()),
            file_downloads: Arc::default(),
            published: std::sync::Mutex::default(),
            backfilling: AtomicBool::new(false),
            conversations: conversation::Conversations::new(),
        })
    }

    pub fn file_downloads(&self) -> Arc<crate::file_download::FileDownloads> {
        self.file_downloads.clone()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AgentDaemonMessage> {
        self.events.subscribe()
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn emit_fixture_event(&self, message: AgentDaemonMessage) {
        self.emit(message);
    }

    pub(crate) fn job_events(&self) -> &JobEvents {
        self.job_events.get_or_init(JobEvents::default)
    }

    fn emit(&self, message: AgentDaemonMessage) {
        if let Some(events) = self.job_events.get() {
            events.record(&message);
        }
        let _ = self.events.send(message);
    }

    /// Until the Server's Pane inventory has been applied, a Pane missing here may still be open.
    pub(crate) fn inventory_reconciled(&self) -> bool {
        self.inventory_reconciled.load(Ordering::Acquire)
    }

    /// Marks that this Daemon expects the Server's initial stored layout within `grace` so local
    /// CLI requests and resumed Host jobs wait briefly instead of seeing an empty startup map.
    pub(crate) fn enable_startup_reconcile_wait(&self, grace: Duration) {
        if let Ok(mut guard) = self.startup_reconcile_deadline.lock() {
            *guard = Some(Instant::now() + grace);
        }
    }

    /// Waits for initial Server Pane reconciliation when the Daemon just started and is still
    /// within its startup grace window. Returns immediately once reconciled, outside the grace
    /// window, or if `shutdown` triggers.
    pub(crate) async fn wait_for_initial_reconcile(
        &self,
        max_wait: Option<Duration>,
        shutdown: Option<&mut tokio::sync::watch::Receiver<bool>>,
    ) {
        if self.inventory_reconciled() {
            return;
        }
        let Some(grace_deadline) = self
            .startup_reconcile_deadline
            .lock()
            .ok()
            .and_then(|guard| *guard)
        else {
            return;
        };
        let now = Instant::now();
        let deadline = match max_wait {
            Some(cap) => grace_deadline.min(now + cap),
            None => grace_deadline,
        };
        if now >= deadline {
            return;
        }
        let mut rx = self.reconciled_tx.subscribe();
        let sleep = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline));
        tokio::pin!(sleep);
        match shutdown {
            Some(shutdown) => {
                if *shutdown.borrow() {
                    return;
                }
                tokio::select! {
                    _ = rx.wait_for(|reconciled| *reconciled) => {}
                    _ = &mut sleep => {}
                    _ = shutdown.wait_for(|stopping| *stopping) => {}
                }
            }
            None => {
                tokio::select! {
                    _ = rx.wait_for(|reconciled| *reconciled) => {}
                    _ = &mut sleep => {}
                }
            }
        }
    }

    /// Waits briefly for a Pane that is currently reattaching to its Agent Host after a Daemon
    /// restart to settle out of `Recovering`. Returns immediately if the Pane is already settled
    /// or absent.
    pub(crate) async fn wait_until_pane_settled(
        &self,
        pane_id: PaneId,
        max_wait: Duration,
        mut shutdown: Option<&mut tokio::sync::watch::Receiver<bool>>,
    ) {
        let mut rx = self.events.subscribe();
        let deadline = tokio::time::Instant::now() + max_wait;
        loop {
            let recovering = {
                let runtimes = self.runtimes.lock().await;
                runtimes.get(&pane_id).is_some_and(AgentRuntime::recovering)
            };
            if !recovering {
                return;
            }
            if let Some(ref shutdown) = shutdown
                && *shutdown.borrow()
            {
                return;
            }
            let sleep = tokio::time::sleep_until(deadline);
            tokio::pin!(sleep);
            match shutdown.as_deref_mut() {
                Some(stop) => {
                    tokio::select! {
                        event = rx.recv() => {
                            if matches!(event, Err(broadcast::error::RecvError::Closed)) {
                                return;
                            }
                        }
                        () = &mut sleep => return,
                        _ = stop.wait_for(|stopping| *stopping) => return,
                    }
                }
                None => {
                    tokio::select! {
                        event = rx.recv() => {
                            if matches!(event, Err(broadcast::error::RecvError::Closed)) {
                                return;
                            }
                        }
                        () = &mut sleep => return,
                    }
                }
            }
        }
    }

    pub(crate) fn notify_handover(&self) {
        self.handover_notify.notify_one();
    }

    pub(crate) fn handover_notify(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.handover_notify)
    }

    #[cfg(test)]
    pub(crate) async fn test_insert_runtime(
        &self,
        pane_id: PaneId,
        provider: &str,
        thread_id: &str,
        recovering: bool,
    ) {
        self.insert_runtime_with_recovery(
            pane_id,
            provider.to_owned(),
            thread_id.to_owned(),
            recovering,
        )
        .await;
    }

    #[cfg(test)]
    pub(crate) async fn test_install_snapshot(&self, pane_id: PaneId, value: Value) {
        self.install_provider_snapshot(pane_id, value)
            .await
            .unwrap();
    }

    #[cfg(test)]
    pub(crate) async fn test_consume_event(self: &Arc<Self>, pane_id: PaneId, envelope: Value) {
        self.consume_provider_event(pane_id, envelope).await;
    }

    #[cfg(test)]
    pub(crate) fn test_mark_reconciled(&self) {
        self.inventory_reconciled.store(true, Ordering::Release);
        let _ = self.reconciled_tx.send(true);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[tokio::test]
    async fn terminal_inheritance_opens_stored_work_and_git_paths_and_follows_projection_parents() {
        use axum::{Json, Router, extract::Path, http::StatusCode, routing::get};
        use stoa_domain::PaneContent;
        let daemon = DaemonId::new();
        let [
            git,
            files,
            file,
            draft,
            terminal,
            root,
            projection,
            browser,
            cycle,
        ] = [(); 9].map(|_| PaneId::new());
        let subagent = |parent_pane_id| PaneContent::SubagentProjection {
            parent_pane_id,
            provider: "codex".into(),
            provider_subagent_id: "child".into(),
        };
        let work = |kind| PaneContent::Work {
            source_pane_id: root,
            provider: "codex".into(),
            cwd: "/repo/work".into(),
            target: serde_json::json!({"kind":kind}),
        };
        let contents = Arc::new(HashMap::from([
            (
                git,
                PaneContent::Git {
                    path: "/repo/git".into(),
                },
            ),
            (files, work("files")),
            (file, work("file")),
            (draft, work("draft")),
            (terminal, PaneContent::Terminal),
            (
                root,
                PaneContent::RootAgent {
                    provider: "codex".into(),
                    provider_session_id: None,
                    origin: None,
                },
            ),
            (projection, subagent(root)),
            (
                browser,
                PaneContent::Browser {
                    url: "https://example.com".into(),
                    host_preview: false,
                },
            ),
            (cycle, subagent(cycle)),
        ]));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let app = Router::new().route(
            "/api/daemons/{daemon}/panes/{pane}/content",
            get(move |Path((host, pane)): Path<(DaemonId, PaneId)>| {
                let contents = Arc::clone(&contents);
                async move {
                    assert_eq!(host, daemon);
                    let pane = contents.get(&pane).ok_or(StatusCode::NOT_FOUND)?;
                    Ok::<_, StatusCode>(Json(
                        crate::e2e::stored_pane::seal_pane(
                            &AgentManager::FIXTURE_HOST_KEY,
                            daemon,
                            1,
                            pane,
                        )
                        .unwrap(),
                    ))
                }
            }),
        );
        let _server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap()
        }));
        let root_dir =
            std::env::temp_dir().join(format!("stoa-sealed-directory-{}", Uuid::now_v7()));
        let manager = AgentManager::new(
            ServerApi::new(url).unwrap(),
            daemon,
            "fixture".into(),
            crate::db::test_pool().await,
            root_dir.join("uploads"),
            root_dir.clone(),
        );
        manager.set_fixture_host_key();
        manager
            .insert_runtime(root, "codex".into(), "root-thread".into())
            .await;
        manager.runtimes.lock().await.get_mut(&root).unwrap().cwd = Some("/root/work".into());
        for (pane, expected) in [
            (git, Some("/repo/git")),
            (files, Some("/repo/work")),
            (file, Some("/repo/work")),
            (draft, Some("/repo/work")),
            (terminal, None),
            (root, Some("/root/work")),
            (projection, Some("/root/work")),
            (browser, None),
            (cycle, None),
            (PaneId::new(), None),
        ] {
            assert_eq!(
                manager.terminal_source_directory(pane).await,
                expected.map(std::path::PathBuf::from),
                "{pane}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_started_from_a_shell_gets_the_directory_the_shell_names() {
        let root = std::env::temp_dir().join(format!("stoa-pwd-{}", Uuid::now_v7()));
        let physical = root.join("project");
        std::fs::create_dir_all(&physical).unwrap();
        let physical = std::fs::canonicalize(physical).unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&physical, &link).unwrap();
        // The shell reached the directory through a link, as `cd /tmp/x` does on macOS.
        assert_eq!(
            logical_directory(Some(link.clone()), physical.clone()),
            link
        );
        // A stale, relative or unnormalized PWD names another place than the shell's directory.
        assert_eq!(
            logical_directory(Some(root.clone()), physical.clone()),
            physical
        );
        assert_eq!(
            logical_directory(Some("link".into()), physical.clone()),
            physical
        );
        assert_eq!(
            logical_directory(Some(link.join("..").join("link")), physical.clone()),
            physical
        );
        assert_eq!(logical_directory(None, physical.clone()), physical);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The fixture Agent Host listens on a Unix socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn direct_agent_socket_requires_a_ticket_and_streams_a_fresh_snapshot() {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        use futures_util::{SinkExt, StreamExt};
        use sha2::{Digest, Sha256};
        use stoa_protocol::{AgentDirectAuth, AgentRelayMessage};
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{Message, client::IntoClientRequest},
        };
        let fixture = recovery::tests::Fixture::new().await;
        let pane = PaneId::new();
        fixture.reconcile(pane).await;
        let manager = Arc::clone(&fixture.manager);
        let tickets = crate::agent_direct::Tickets::default();
        tickets.online(true);
        let (port, server) = crate::agent_direct::start(tickets.clone(), Arc::clone(&manager), 0)
            .await
            .unwrap();
        let request = |origin: &str| {
            let mut req = format!("ws://127.0.0.1:{port}/agents")
                .into_client_request()
                .unwrap();
            req.headers_mut().insert("origin", origin.parse().unwrap());
            req
        };
        assert!(
            connect_async(request("https://foreign.example"))
                .await
                .is_err()
        );
        tickets.authorize(
            URL_SAFE_NO_PAD.encode(Sha256::digest(b"upgrade-test")),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs()
                + 30,
            "https://stoa.example.com".into(),
        );
        let (mut unauth, _) = connect_async(request("https://stoa.example.com"))
            .await
            .unwrap();
        unauth
            .send(Message::Text(
                r#"{"type":"authorize","ticket":"wrong"}"#.into(),
            ))
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), unauth.next())
            .await
            .unwrap();
        assert!(!matches!(reply, Some(Ok(Message::Text(_)))));
        let expires = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 80;
        tickets.authorize(
            URL_SAFE_NO_PAD.encode(Sha256::digest(b"one-use")),
            expires,
            "https://stoa.example.com".into(),
        );
        let (mut socket, _) = connect_async(request("https://stoa.example.com"))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                r#"{"type":"authorize","ticket":"one-use"}"#.into(),
            ))
            .await
            .unwrap();
        let response = socket.next().await.unwrap().unwrap();
        assert!(
            matches!(serde_json::from_str::<AgentDirectAuth>(response.to_text().unwrap()).unwrap(),AgentDirectAuth::Authorized{expires_at} if expires_at==expires)
        );
        use crate::e2e::{
            StreamContext, StreamDirection, StreamKeyRef, StreamKind, StreamOpener, StreamSealer,
            agent_aad,
        };
        let root = [11; 32];
        manager.set_relay_key(crate::terminal::TerminalRelayKey {
            active: Some((1, root)),
            rotating: false,
        });
        let attachment = Uuid::now_v7();
        let client_salt = [9; 16];
        let offer = stoa_protocol::AgentWireClient::Attach {
            pane_id: pane,
            attachment_id: attachment,
            client_salt: URL_SAFE_NO_PAD.encode(client_salt),
            g: Some(1),
            share: None,
            language: None,
        };
        socket
            .send(Message::Text(serde_json::to_string(&offer).unwrap().into()))
            .await
            .unwrap();
        let response = socket.next().await.unwrap().unwrap();
        let AgentRelayMessage::Event { text, .. } =
            serde_json::from_str(response.to_text().unwrap()).unwrap()
        else {
            panic!("expected keyed reply")
        };
        let stoa_protocol::AgentKeyAgreement::Keyed { host_salt, .. } =
            serde_json::from_str(&text).unwrap();
        let context = StreamContext {
            kind: StreamKind::Agent,
            pane_id: pane,
            attachment_id: attachment,
            key_ref: StreamKeyRef::Host {
                daemon_id: manager.relay_daemon_id(),
                generation: 1,
            },
            client_salt,
            host_salt: URL_SAFE_NO_PAD
                .decode(host_salt)
                .unwrap()
                .try_into()
                .unwrap(),
        };
        let attach = AgentClientMessage::Attach {
            pane_id: pane,
            attachment_id: attachment,
            stream_epoch: None,
            after_sequence: None,
            snapshot_base: None,
        };
        let sealed = StreamSealer::new(&context.key(&root, StreamDirection::Up))
            .seal(
                &agent_aad(pane, attachment, "command"),
                &serde_json::to_vec(&attach).unwrap(),
            )
            .unwrap();
        let command = stoa_protocol::AgentWireClient::Command {
            pane_id: pane,
            attachment_id: attachment,
            operation_id: None,
            sequence: None,
            sealed: URL_SAFE_NO_PAD.encode(sealed),
        };
        socket
            .send(Message::Text(
                serde_json::to_string(&command).unwrap().into(),
            ))
            .await
            .unwrap();
        let message = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let AgentRelayMessage::Event {
            pane_id,
            attachment_id,
            text,
        } = serde_json::from_str(message.to_text().unwrap()).unwrap()
        else {
            panic!("expected event")
        };
        assert_eq!(pane_id, pane);
        assert_eq!(attachment_id, attachment);
        let wire: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(wire.get("snapshot").is_none());
        let kind = wire["type"].as_str().unwrap();
        let plaintext = StreamOpener::new(&context.key(&root, StreamDirection::Down))
            .open(
                &agent_aad(pane, attachment, kind),
                &URL_SAFE_NO_PAD
                    .decode(wire["sealed"].as_str().unwrap())
                    .unwrap(),
            )
            .unwrap();
        assert!(matches!(
            serde_json::from_slice::<AgentDaemonMessage>(&plaintext).unwrap(),
            AgentDaemonMessage::Snapshot { .. }
        ));
        // Lease renewal stays on the same socket and one-use credentials cannot be replayed.
        tickets.authorize(
            URL_SAFE_NO_PAD.encode(Sha256::digest(b"renew")),
            expires,
            "https://stoa.example.com".into(),
        );
        socket
            .send(Message::Text(
                r#"{"type":"authorize","ticket":"renew"}"#.into(),
            ))
            .await
            .unwrap();
        // Runtime metadata may arrive between attach and lease renewal on the same socket.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                let text = frame.to_text().unwrap();
                if matches!(
                    serde_json::from_str::<AgentDirectAuth>(text),
                    Ok(AgentDirectAuth::Authorized { .. })
                ) {
                    break;
                }
                assert!(matches!(
                    serde_json::from_str::<AgentRelayMessage>(text),
                    Ok(AgentRelayMessage::Event { .. })
                ));
            }
        })
        .await
        .unwrap();
        let (mut replay, _) = connect_async(request("https://stoa.example.com"))
            .await
            .unwrap();
        replay
            .send(Message::Text(
                r#"{"type":"authorize","ticket":"one-use"}"#.into(),
            ))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(2), replay.next())
            .await
            .unwrap();
        assert!(!matches!(response, Some(Ok(Message::Text(_)))));
        // An already-authorized connection can still obtain an authoritative snapshot
        // during a central outage. New authorizations are blocked until reconnection.
        tickets.online(false);
        let new_attachment = Uuid::now_v7();
        let offer = stoa_protocol::AgentWireClient::Attach {
            pane_id: pane,
            attachment_id: new_attachment,
            client_salt: URL_SAFE_NO_PAD.encode(client_salt),
            g: Some(1),
            share: None,
            language: None,
        };
        socket
            .send(Message::Text(serde_json::to_string(&offer).unwrap().into()))
            .await
            .unwrap();
        let host_salt = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let message = socket.next().await.unwrap().unwrap();
                let event: AgentRelayMessage =
                    serde_json::from_str(message.to_text().unwrap()).unwrap();
                if let AgentRelayMessage::Event {
                    attachment_id,
                    text,
                    ..
                } = event
                    && attachment_id == new_attachment
                {
                    let stoa_protocol::AgentKeyAgreement::Keyed { host_salt, .. } =
                        serde_json::from_str(&text).unwrap();
                    break host_salt;
                }
            }
        })
        .await
        .unwrap();
        let context = StreamContext {
            attachment_id: new_attachment,
            host_salt: URL_SAFE_NO_PAD
                .decode(host_salt)
                .unwrap()
                .try_into()
                .unwrap(),
            ..context
        };
        let resume = AgentClientMessage::Attach {
            pane_id: pane,
            attachment_id: new_attachment,
            stream_epoch: None,
            after_sequence: None,
            snapshot_base: None,
        };
        let seal = StreamSealer::new(&context.key(&root, StreamDirection::Up))
            .seal(
                &agent_aad(pane, new_attachment, "command"),
                &serde_json::to_vec(&resume).unwrap(),
            )
            .unwrap();
        let command = stoa_protocol::AgentWireClient::Command {
            pane_id: pane,
            attachment_id: new_attachment,
            operation_id: None,
            sequence: None,
            sealed: URL_SAFE_NO_PAD.encode(seal),
        };
        socket
            .send(Message::Text(
                serde_json::to_string(&command).unwrap().into(),
            ))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let message = socket.next().await.unwrap().unwrap();
                let event: AgentRelayMessage =
                    serde_json::from_str(message.to_text().unwrap()).unwrap();
                if let AgentRelayMessage::Event {
                    attachment_id,
                    text,
                    ..
                } = event
                    && attachment_id == new_attachment
                {
                    let wire: serde_json::Value = serde_json::from_str(&text).unwrap();
                    assert_eq!(wire["type"], "snapshot");
                    assert!(wire["sealed"].is_string());
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(
            connect_async(request("https://stoa.example.com"))
                .await
                .is_err()
        );
        tickets.online(true);
        tickets.revoke();
        let response = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .unwrap();
        assert!(!matches!(response, Some(Ok(Message::Text(_)))));
        server.abort();
        drop(manager);
        fixture.stop().await;
    }

    pub(crate) async fn test_manager() -> Arc<AgentManager> {
        // Host sockets live in this directory; macOS's default temp dir is too long for SUN_LEN.
        #[cfg(unix)]
        let base = std::path::PathBuf::from("/tmp");
        #[cfg(not(unix))]
        let base = std::env::temp_dir();
        let state_dir = base.join(format!("stoa-agent-test-{}", Uuid::now_v7()));
        AgentManager::new(
            ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            DaemonId::new(),
            String::new(),
            db::test_pool().await,
            state_dir.join("uploads"),
            state_dir,
        )
    }

    #[cfg(unix)]
    impl AgentManager {
        /// An idle Agent Pane working in `cwd`, as if restored from the inventory.
        pub(crate) async fn insert_idle_pane(&self, pane_id: PaneId, cwd: &str) {
            self.insert_runtime(pane_id, "codex".into(), format!("thread-{pane_id}"))
                .await;
            if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane_id) {
                runtime.cwd = Some(cwd.into());
            }
        }
    }
}
