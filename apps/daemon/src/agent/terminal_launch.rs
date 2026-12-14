//! `claude`, `codex` or `agy` typed in a Stoa Terminal: the session its command line asks for opens
//! in that Terminal's Pane, or the Pane lists stored sessions to choose one from.
use super::*;
use crate::agent_command::{PaneLaunch, SessionChoice};

/// A typed agent command, as the Stoa CLI read it in the calling Terminal.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentLaunchRequest {
    pub operation_id: Uuid,
    pub source_pane_id: PaneId,
    /// The calling shell's directory.
    pub cwd: PathBuf,
    pub launch: PaneLaunch,
    /// As `LocalAgentStartRequest::env`.
    pub env: ShellEnvironment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LocalAgentLaunchResponse {
    /// The Pane shows the agent starting, and becomes it once its session runs.
    Starting { pane_id: PaneId },
    /// Another Pane already runs the session; the Terminal stays.
    Reused { pane_id: PaneId, session_id: String },
    /// The Pane lists stored sessions to choose from.
    Choosing { pane_id: PaneId },
}

/// The program a provider's command is typed as, for messages.
fn program(provider: &str) -> &str {
    crate::agent_command::PROGRAMS
        .iter()
        .find(|(_, id)| *id == provider)
        .map_or(provider, |(program, _)| program)
}

/// What the typed command gives the session chosen from a Pane's list.
#[derive(Clone, Debug)]
pub(super) struct PickerLaunch {
    launch: PaneLaunch,
    env: ShellEnvironment,
}

/// A Pane's list of stored sessions: one choice at a time, as a second press waits for the first
/// to settle, and empty once a session opened from it.
pub(super) type PickerSlot = Arc<Mutex<Option<PickerLaunch>>>;

/// A Pane showing its agent starting: why the start failed, once it has.
#[derive(Default)]
pub(super) struct Launch {
    /// The failure, as its sentence when it is one of the Host's.
    failure: std::sync::Mutex<Option<crate::error::Message>>,
}

impl Launch {
    /// Why the start failed, in the language of the work in progress (the asking device's), or
    /// `None` while it runs and once it succeeded.
    pub(super) fn failure(&self) -> DaemonResult<Option<String>> {
        Ok(self
            .failure
            .lock()
            .map_err(|_| DaemonError::configuration("launch state poisoned"))?
            .as_ref()
            .map(ToString::to_string))
    }
}

pub(super) type LaunchSlot = Arc<Launch>;

/// Stored sessions a Pane is starting from a typed command or its session list, so a second
/// command or choice for one waits for it to run instead of taking another Pane.
pub(super) type StartingSessions = Arc<std::sync::Mutex<std::collections::HashSet<String>>>;

/// A stored session held as starting until this is dropped.
pub(super) struct SessionReservation {
    sessions: StartingSessions,
    session: Option<String>,
}

impl Drop for SessionReservation {
    fn drop(&mut self) {
        if let (Some(session), Ok(mut sessions)) = (&self.session, self.sessions.lock()) {
            sessions.remove(session);
        }
    }
}

/// A stored session a command line names, or the search it starts in the list.
enum Named {
    /// With the directory the session ran in, when the agent lists it.
    Session {
        id: String,
        cwd: Option<PathBuf>,
    },
    Search(String),
}

/// The longest search a Pane's list keeps, as the Web reads it.
const SEARCH_BYTES: usize = 4096;

impl AgentManager {
    pub async fn launch_agent(
        self: &Arc<Self>,
        request: LocalAgentLaunchRequest,
    ) -> DaemonResult<LocalAgentLaunchResponse> {
        let LocalAgentLaunchRequest {
            operation_id,
            source_pane_id,
            cwd,
            launch,
            env,
        } = request;
        let program = program(&launch.provider).to_owned();
        // The Terminal is already a draft: a command that reached the Daemon after an earlier one
        // turned it into one, before its PTY closed.
        if self
            .session_pickers
            .lock()
            .await
            .contains_key(&source_pane_id)
            || self.launches.lock().await.contains_key(&source_pane_id)
        {
            return Err(DaemonError::configuration(format!(
                "{program}: this Pane is no longer a Terminal"
            )));
        }
        // A directory the command line names (`codex -C`) is the session's, even when resuming.
        let explicit = launch.cwd.is_some();
        let here = match &launch.cwd {
            Some(directory) => cwd.join(directory),
            None => cwd,
        };
        if !here.is_dir() {
            return Err(DaemonError::configuration(format!(
                "{program}: no such directory: {}",
                here.display()
            )));
        }
        if let Some(arguments) = launch.settings.get("launchArguments")
            && !arguments
                .as_array()
                .is_some_and(|arguments| arguments.iter().all(Value::is_string))
        {
            return Err(DaemonError::configuration(format!(
                "{program}: invalid launch arguments"
            )));
        }
        let at = |stored: Option<PathBuf>, here: PathBuf| match stored {
            Some(stored) if !explicit => stored,
            _ => here,
        };
        let (session, cwd) = match &launch.session {
            SessionChoice::New => (None, here),
            SessionChoice::Resume { session } => {
                match self
                    .named_session(&launch.provider, &here, session, &env)
                    .await?
                {
                    Named::Session { id, cwd: stored } => (Some(id), at(stored, here)),
                    Named::Search(query) => {
                        return self
                            .open_session_choice(
                                operation_id,
                                source_pane_id,
                                here,
                                launch,
                                env,
                                false,
                                Some(query),
                            )
                            .await;
                    }
                }
            }
            SessionChoice::Latest { all } => {
                let latest = self
                    .list_provider_sessions(
                        &launch.provider,
                        &here,
                        *all,
                        Some(&env),
                        super::native_claude::Listing::Resume,
                    )
                    .await?
                    .into_iter()
                    .max_by_key(|session| session.updated_at)
                    .ok_or_else(|| {
                        DaemonError::configuration(format!(
                            "{program}: no conversation to continue in {}",
                            here.display()
                        ))
                    })?;
                (Some(latest.thread_id), at(Some(latest.cwd), here))
            }
            SessionChoice::Pick { all, query } => {
                let (all, query) = (*all, query.clone());
                return self
                    .open_session_choice(
                        operation_id,
                        source_pane_id,
                        here,
                        launch,
                        env,
                        all,
                        query,
                    )
                    .await;
            }
        };
        // Another Pane starting the same session gets it once it runs; until then this Terminal
        // stays, as it does for a session already open. Held before looking for the open one, so
        // a start that ends in between is found open.
        let reservation = self.reserve_session(session.as_deref()).ok_or_else(|| {
            DaemonError::configuration(format!(
                "{program}: this session is starting in another Pane"
            ))
        })?;
        // A named session already open in another Pane takes the prompt there, as the CLI would,
        // and the Terminal stays.
        let open = match &session {
            Some(id) => self.thread_panes.lock().await.get(id).copied(),
            None => None,
        };
        if let (Some(pane_id), Some(thread_id)) = (open, session.clone()) {
            let started = LocalAgentStartResponse {
                pane_id,
                thread_id,
                reused: true,
            };
            drop(reservation);
            self.send_launch_prompt(&started, launch.prompt).await?;
            return Ok(LocalAgentLaunchResponse::Reused {
                pane_id: started.pane_id,
                session_id: started.thread_id,
            });
        }
        self.open_launch(
            operation_id,
            source_pane_id,
            cwd,
            session,
            launch,
            env,
            reservation,
        )
        .await
    }

    /// Turns the Terminal into its agent starting at once, as the CLI shows its screen before
    /// its session is ready, and starts the session there in the background: the Pane becomes
    /// the Agent once the session runs, and shows why if it does not.
    #[expect(clippy::too_many_arguments)]
    async fn open_launch(
        self: &Arc<Self>,
        operation_id: Uuid,
        pane_id: PaneId,
        cwd: PathBuf,
        session: Option<String>,
        launch: PaneLaunch,
        env: ShellEnvironment,
        reservation: SessionReservation,
    ) -> DaemonResult<LocalAgentLaunchResponse> {
        let slot = LaunchSlot::default();
        {
            let mut launches = self.launches.lock().await;
            if launches.contains_key(&pane_id) {
                return Err(DaemonError::configuration(
                    "this Pane already starts an agent",
                ));
            }
            launches.insert(pane_id, Arc::clone(&slot));
        }
        let target = json!({
            "kind":"draft",
            "draftId":pane_id,
            "attachments":[],
            "newAgent":true,
            "launching":true,
        });
        if let Err(error) = self
            .become_draft(operation_id, pane_id, &launch.provider, &cwd, target)
            .await
        {
            let mut launches = self.launches.lock().await;
            if launches
                .get(&pane_id)
                .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                launches.remove(&pane_id);
            }
            return Err(error);
        }
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let started = manager
                .start_launched(Uuid::now_v7(), pane_id, cwd, session, &launch, env)
                .await;
            // A Pane closed while its agent started has nothing to show the agent in, and its
            // command's prompt is not sent. The session stays held until its agent is closed, so
            // no other command finds it open in the closed Pane.
            let closed = async || !manager.launches.lock().await.contains_key(&pane_id);
            let failure = match started {
                Ok(started) if closed().await => {
                    if !started.reused {
                        manager.close(pane_id).await;
                    }
                    return;
                }
                Ok(started) => {
                    // The session takes prompts in its Pane now.
                    drop(reservation);
                    match manager.send_launch_prompt(&started, launch.prompt).await {
                        Ok(()) if started.reused => Some(
                            stoa_protocol::agent_text!("daemonAgents.terminalLaunch.openElsewhere")
                                .into(),
                        ),
                        Ok(()) => None,
                        Err(error) => Some(error.message()),
                    }
                }
                Err(error) => Some(error.message()),
            };
            match failure {
                None => {
                    if manager.launches.lock().await.remove(&pane_id).is_none() {
                        manager.close(pane_id).await;
                    }
                }
                Some(_) if closed().await => manager.close(pane_id).await,
                Some(message) => manager.launch_failed(pane_id, &slot, message).await,
            }
        });
        Ok(LocalAgentLaunchResponse::Starting { pane_id })
    }

    /// Records why a Pane's agent did not start and tells the clients showing it.
    async fn launch_failed(
        &self,
        pane_id: PaneId,
        slot: &LaunchSlot,
        failure: crate::error::Message,
    ) {
        tracing::warn!(%pane_id, error = %failure, "Terminal agent command did not start");
        // Each device showing the Pane reads a Host sentence in its own language.
        let mut payload = json!({"message":failure.to_string()});
        if let Some(said) = failure.text() {
            payload["messageText"] = json!(said);
        }
        if let Ok(mut kept) = slot.failure.lock() {
            *kept = Some(failure);
        }
        let attachments = self
            .work_attachments
            .lock()
            .await
            .keys()
            .filter(|(pane, _)| *pane == pane_id)
            .map(|(_, attachment)| *attachment)
            .collect::<Vec<_>>();
        for attachment in attachments {
            self.emit(AgentDaemonMessage::Provider {
                pane_id,
                stream_epoch: attachment,
                runtime_sequence: 0,
                envelope: json!({"attachmentId":attachment,"workspaceMessage":{
                    "type":"launch.failed","payload":payload,
                }}),
            });
        }
    }

    /// Holds `session` as starting, or `None` when another Pane is starting it.
    pub(super) fn reserve_session(&self, session: Option<&str>) -> Option<SessionReservation> {
        if let Some(session) = session {
            let mut sessions = self.starting_sessions.lock().ok()?;
            if !sessions.insert(session.to_owned()) {
                return None;
            }
        }
        Some(SessionReservation {
            sessions: Arc::clone(&self.starting_sessions),
            session: session.map(str::to_owned),
        })
    }

    /// Whether the agent a Pane shows starting failed to: `failed` is why, or null while it starts
    /// and once it runs.
    pub(super) async fn launch_status(&self, pane_id: PaneId) -> DaemonResult<Value> {
        let slot = self.launches.lock().await.get(&pane_id).cloned();
        let failed = match slot {
            Some(slot) => slot.failure()?,
            None if self.runtimes.lock().await.contains_key(&pane_id) => None,
            None => Some(stoa_text::text!(
                "daemonAgents.terminalLaunch.commandForgotten"
            )),
        };
        Ok(json!({"failed":failed}))
    }

    /// Turns the Terminal `pane_id` into a draft of `provider` the Pane itself is the source of.
    async fn become_draft(
        &self,
        operation_id: Uuid,
        pane_id: PaneId,
        provider: &str,
        cwd: &Path,
        target: Value,
    ) -> DaemonResult<()> {
        let content = stoa_domain::PaneContent::Work {
            source_pane_id: pane_id,
            provider: provider.to_owned(),
            cwd: cwd.to_string_lossy().into_owned(),
            target,
        };
        let stored = stoa_protocol::StoredSessionPickerCreate {
            operation_id,
            source_pane_id: pane_id,
            content: self.seal_pane_content(&content)?,
        };
        let Err(error) = self
            .api
            .create_session_picker_pane(self.daemon_id, &self.credential, &stored)
            .await
        else {
            return Ok(());
        };
        // The Server may have made the draft and closed the Terminal before its answer was lost.
        match self
            .api
            .pane_content(self.daemon_id, &self.credential, pane_id)
            .await
            .and_then(|stored| self.open_pane(stored))
        {
            Ok(stored) if stored == content => Ok(()),
            _ => Err(error),
        }
    }

    /// Starts the session a command line chose in `pane_id`.
    async fn start_launched(
        self: &Arc<Self>,
        operation_id: Uuid,
        pane_id: PaneId,
        cwd: PathBuf,
        session: Option<String>,
        launch: &PaneLaunch,
        env: ShellEnvironment,
    ) -> DaemonResult<LocalAgentStartResponse> {
        self.start_agent_with_publication(
            LocalAgentStartRequest {
                operation_id,
                source_pane_id: pane_id,
                cwd,
                provider: launch.provider.clone(),
                provider_session_id: session,
                env: Some(env),
            },
            true,
            Some(Value::Object(launch.settings.clone())),
        )
        .await
    }

    /// Sends a command line's prompt to the Pane that runs its session.
    async fn send_launch_prompt(
        self: &Arc<Self>,
        started: &LocalAgentStartResponse,
        prompt: Option<String>,
    ) -> DaemonResult<()> {
        let Some(prompt) = prompt.filter(|prompt| !prompt.trim().is_empty()) else {
            return Ok(());
        };
        self.cli_pane_send(LocalPaneSendRequest {
            operation_id: Uuid::now_v7(),
            pane_id: started.pane_id,
            text: prompt,
            images: Vec::new(),
            // A Pane that already ran the session may be busy; a new one waits for nothing.
            force: !started.reused,
            wait: false,
            timeout_secs: None,
        })
        .await?;
        Ok(())
    }

    /// The stored session `value` names: its ID or its name, with the directory it ran in, from
    /// the agent's list in `env`. A name in `cwd` comes before the same name elsewhere. Claude
    /// Code reads a value that names none as a search in its session list.
    async fn named_session(
        &self,
        provider: &str,
        cwd: &Path,
        value: &str,
        env: &ShellEnvironment,
    ) -> DaemonResult<Named> {
        let value = value.trim();
        if value.is_empty() {
            return Ok(Named::Search(String::new()));
        }
        let listed = self
            .list_provider_sessions(
                provider,
                cwd,
                true,
                Some(env),
                super::native_claude::Listing::Every,
            )
            .await;
        // An agent without a session list resumes by ID alone.
        let sessions = match listed {
            Ok(sessions) => sessions,
            Err(_) if provider == "antigravity" => Vec::new(),
            Err(error) => return Err(error),
        };
        let claude_id = (provider == "claude")
            .then(|| Uuid::parse_str(value).ok().map(|id| id.to_string()))
            .flatten();
        let id = claude_id.as_deref().unwrap_or(value);
        if let Some(session) = sessions.iter().find(|session| session.thread_id == id) {
            return Ok(Named::Session {
                id: session.thread_id.clone(),
                cwd: Some(session.cwd.clone()),
            });
        }
        if claude_id.is_some() || provider == "antigravity" {
            return Ok(Named::Session {
                id: id.to_owned(),
                cwd: None,
            });
        }
        let named = sessions
            .iter()
            .filter(|session| session.name.as_deref() == Some(value))
            .collect::<Vec<_>>();
        let here = named
            .iter()
            .copied()
            .filter(|session| session.cwd == cwd)
            .collect::<Vec<_>>();
        let unique = match (here.as_slice(), named.as_slice()) {
            ([session], _) | ([], [session]) => Some(*session),
            _ => None,
        };
        match unique {
            Some(session) => Ok(Named::Session {
                id: session.thread_id.clone(),
                cwd: Some(session.cwd.clone()),
            }),
            None if provider == "claude" => Ok(Named::Search(value.to_owned())),
            None if named.is_empty() => Err(DaemonError::configuration(format!(
                "{}: no session with the ID or name {value}",
                program(provider)
            ))),
            None => Err(DaemonError::configuration(format!(
                "{}: more than one session is named {value}; resume it by ID",
                program(provider)
            ))),
        }
    }

    /// Turns the Terminal into the agent's draft listing stored sessions; the one chosen there
    /// starts as the command line would have started it.
    #[expect(clippy::too_many_arguments)]
    async fn open_session_choice(
        self: &Arc<Self>,
        operation_id: Uuid,
        pane_id: PaneId,
        cwd: PathBuf,
        launch: PaneLaunch,
        env: ShellEnvironment,
        all: bool,
        query: Option<String>,
    ) -> DaemonResult<LocalAgentLaunchResponse> {
        let mut resume = json!({"all":all});
        if let Some(query) = query.filter(|query| !query.is_empty()) {
            if query.len() > SEARCH_BYTES || query.chars().any(char::is_control) {
                return Err(DaemonError::configuration(format!(
                    "{}: a session search is one line of at most {SEARCH_BYTES} bytes",
                    program(&launch.provider)
                )));
            }
            resume["query"] = json!(query);
        }
        let target = json!({
            "kind":"draft",
            "draftId":pane_id,
            "attachments":[],
            "newAgent":true,
            "resume":resume,
        });
        let provider = launch.provider.clone();
        let slot: PickerSlot = Arc::new(Mutex::new(Some(PickerLaunch { launch, env })));
        {
            let mut pickers = self.session_pickers.lock().await;
            if pickers.contains_key(&pane_id) {
                return Err(DaemonError::configuration(
                    "this Pane already lists sessions to resume",
                ));
            }
            pickers.insert(pane_id, Arc::clone(&slot));
        }
        if let Err(error) = self
            .become_draft(operation_id, pane_id, &provider, &cwd, target)
            .await
        {
            let mut pickers = self.session_pickers.lock().await;
            if pickers
                .get(&pane_id)
                .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                pickers.remove(&pane_id);
            }
            return Err(error);
        }
        Ok(LocalAgentLaunchResponse::Choosing { pane_id })
    }

    /// The stored sessions a Pane lists to choose from, newest first, as the agent lists them in
    /// the shell the command was typed in.
    pub(super) async fn picker_sessions(
        &self,
        pane_id: PaneId,
        provider: &str,
        cwd: &Path,
        request: &Value,
    ) -> DaemonResult<Value> {
        let all = request["all"].as_bool().unwrap_or(false);
        let slot = self.session_pickers.lock().await.get(&pane_id).cloned();
        let env = match &slot {
            Some(slot) => slot.lock().await.as_ref().map(|picked| picked.env.clone()),
            None => None,
        };
        let mut sessions = self
            .list_provider_sessions(
                provider,
                cwd,
                all,
                env.as_ref(),
                super::native_claude::Listing::Resume,
            )
            .await?;
        sessions.sort_by_key(|session| std::cmp::Reverse(session.updated_at));
        sessions.truncate(PICKER_SESSIONS);
        Ok(serde_json::to_value(sessions)?)
    }

    /// Starts the session chosen in a Pane's list there, as the command that opened the list asked:
    /// in the directory the session ran in, unless the command named one.
    pub(super) async fn resume_picked(
        self: &Arc<Self>,
        pane_id: PaneId,
        cwd: &Path,
        request: &Value,
    ) -> DaemonResult<Value> {
        let session = request["sessionId"]
            .as_str()
            .map(str::trim)
            .filter(|session| !session.is_empty())
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.terminalLaunch.noSession"
                ))
            })?
            .to_owned();
        let reservation = self.reserve_session(Some(&session)).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.terminalLaunch.sessionStarting"
            ))
        })?;
        let slot = self
            .session_pickers
            .lock()
            .await
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.terminalLaunch.pickerForgotten"
                ))
            })?;
        let mut held = slot.lock().await;
        let picked = held.clone().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.terminalLaunch.alreadyOpened"
            ))
        })?;
        let stored = match picked.launch.cwd {
            Some(_) => None,
            None => {
                self.native_session_cwd(&picked.launch.provider, &session, Some((cwd, &picked.env)))
                    .await?
            }
        };
        let started = self
            .start_launched(
                Uuid::now_v7(),
                pane_id,
                stored.unwrap_or_else(|| cwd.to_path_buf()),
                Some(session),
                &picked.launch,
                picked.env.clone(),
            )
            .await?;
        if started.reused {
            // The session stays where it is open, and the list for another choice.
            return Ok(json!({"paneId":started.pane_id,"reused":true}));
        }
        *held = None;
        drop(held);
        self.session_pickers.lock().await.remove(&pane_id);
        // The session takes prompts in this Pane now.
        drop(reservation);
        self.send_launch_prompt(&started, picked.launch.prompt)
            .await?;
        Ok(json!({"paneId":started.pane_id,"reused":false}))
    }
}

/// How many stored sessions a Pane lists, newest first.
const PICKER_SESSIONS: usize = 50;

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[tokio::test]
    async fn a_named_session_is_found_with_its_directory_and_claude_searches_otherwise() {
        let manager = test_manager().await;
        super::super::utility::install_utility_fixture(
            &manager,
            crate::agent_fixture::ProviderFixture::fixture_handler(|_, _| {
                json!([
                    {"threadId":"thread-1","cwd":"/elsewhere","title":"Release","preview":"","updatedAt":100},
                    {"threadId":"thread-2","cwd":"/work","title":"Twice","preview":"","updatedAt":200},
                    {"threadId":"thread-3","cwd":"/work","title":"Twice","preview":"","updatedAt":300},
                    {"threadId":"thread-4","cwd":"/elsewhere","title":"Shared","preview":"","updatedAt":400},
                    {"threadId":"thread-5","cwd":"/work","title":"Shared","preview":"","updatedAt":500}
                ])
            }),
        )
        .await;
        let cwd = Path::new("/work");
        let env = ShellEnvironment::new();
        let found = |named: Named| match named {
            Named::Session { id, cwd } => (id, cwd),
            Named::Search(query) => panic!("searched for {query}"),
        };
        // A session resumes in the directory it ran in.
        assert_eq!(
            found(
                manager
                    .named_session("codex", cwd, "Release", &env)
                    .await
                    .unwrap()
            ),
            ("thread-1".into(), Some(PathBuf::from("/elsewhere")))
        );
        assert_eq!(
            found(
                manager
                    .named_session("codex", cwd, "thread-3", &env)
                    .await
                    .unwrap()
            )
            .0,
            "thread-3"
        );
        // A name in this directory comes before the same name elsewhere.
        assert_eq!(
            found(
                manager
                    .named_session("codex", cwd, "Shared", &env)
                    .await
                    .unwrap()
            )
            .0,
            "thread-5"
        );
        let twice = manager.named_session("codex", cwd, "Twice", &env).await;
        assert!(twice.is_err_and(|error| error.user_message().contains("more than one")));
        assert!(
            manager
                .named_session("codex", cwd, "missing", &env)
                .await
                .is_err()
        );
    }

    /// Claude Code's `/resume` leaves out a session a program ran, as Stoa's own did before it
    /// named itself, but resumes it by ID; so do the Pane's commands and its recovery.
    #[tokio::test]
    async fn a_session_left_out_of_claude_codes_list_is_still_found_by_its_id() {
        let manager = test_manager().await;
        let root = std::env::temp_dir().join(format!("stoa-claude-hidden-{}", Uuid::now_v7()));
        let cwd = root.join("work");
        let config = root.join("config");
        std::fs::create_dir_all(&cwd).unwrap();
        let cwd = cwd.canonicalize().unwrap();
        let folder = config.join("projects").join(
            cwd.to_string_lossy()
                .replace(|c: char| !c.is_ascii_alphanumeric(), "-"),
        );
        std::fs::create_dir_all(&folder).unwrap();
        let id = Uuid::new_v4().to_string();
        std::fs::write(
            folder.join(format!("{id}.jsonl")),
            format!(
                "{}\n",
                json!({"type":"user","parentUuid":null,"entrypoint":"sdk-ts","cwd":cwd,"sessionId":id,
                    "message":{"role":"user","content":"Started in Stoa"}})
            ),
        )
        .unwrap();
        let env = ShellEnvironment::from([(
            "CLAUDE_CONFIG_DIR".into(),
            config.to_string_lossy().into_owned(),
        )]);
        let listed = manager
            .list_provider_sessions(
                "claude",
                &cwd,
                false,
                Some(&env),
                super::native_claude::Listing::Resume,
            )
            .await
            .unwrap();
        assert!(listed.is_empty(), "{listed:?}");
        let elsewhere = root.join("elsewhere");
        match manager
            .named_session("claude", &elsewhere, &id, &env)
            .await
            .unwrap()
        {
            Named::Session {
                id: found,
                cwd: found_cwd,
            } => {
                assert_eq!((found, found_cwd), (id.clone(), Some(cwd.clone())));
            }
            Named::Search(query) => panic!("searched for {query}"),
        }
        assert_eq!(
            manager
                .native_session_cwd("claude", &id, Some((&elsewhere, &env)))
                .await
                .unwrap(),
            Some(cwd)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_pane_that_lists_sessions_takes_no_other_command() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        let launch = PaneLaunch {
            provider: "codex".into(),
            session: SessionChoice::New,
            prompt: None,
            cwd: None,
            settings: serde_json::Map::new(),
        };
        manager.session_pickers.lock().await.insert(
            pane,
            Arc::new(Mutex::new(Some(PickerLaunch {
                launch: launch.clone(),
                env: ShellEnvironment::new(),
            }))),
        );
        let refused = manager
            .launch_agent(LocalAgentLaunchRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: pane,
                cwd: std::env::temp_dir(),
                launch,
                env: ShellEnvironment::new(),
            })
            .await;
        assert!(refused.is_err_and(|error| error.user_message().contains("no longer a Terminal")));
    }

    #[tokio::test]
    async fn a_session_search_is_one_line_the_web_can_keep() {
        let manager = test_manager().await;
        for query in ["two\nlines".to_owned(), "x".repeat(SEARCH_BYTES + 1)] {
            let refused = manager
                .launch_agent(LocalAgentLaunchRequest {
                    operation_id: Uuid::now_v7(),
                    source_pane_id: PaneId::new(),
                    cwd: std::env::temp_dir(),
                    launch: PaneLaunch {
                        provider: "claude".into(),
                        session: SessionChoice::Pick {
                            all: false,
                            query: Some(query),
                        },
                        prompt: None,
                        cwd: None,
                        settings: serde_json::Map::new(),
                    },
                    env: ShellEnvironment::new(),
                })
                .await;
            assert!(refused.is_err_and(|error| error.user_message().contains("one line")));
        }
    }

    /// A typed command turns its Terminal into the agent starting before the session opens; the
    /// Pane becomes the Agent once it runs, and otherwise says why it did not start.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_typed_command_shows_its_agent_starting_and_why_it_did_not() {
        use axum::{Json, Router, routing::post};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let daemon_id = DaemonId::new();
        let events = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let drafted = Arc::clone(&events);
        let published = Arc::clone(&events);
        // The Pane the Server closes as it makes it the Agent, before the Daemon hears back.
        let closing = PaneId::new();
        let closer = Arc::new(std::sync::OnceLock::<Arc<AgentManager>>::new());
        let closes = Arc::clone(&closer);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/session-picker-panes",
                post(
                    move |Json(request): Json<stoa_protocol::StoredSessionPickerCreate>| {
                        let drafted = Arc::clone(&drafted);
                        async move {
                            let content: Value = crate::e2e::open_value(
                                &AgentManager::FIXTURE_HOST_KEY,
                                daemon_id,
                                1,
                                "pane.content",
                                request.content.sealed.as_ref().unwrap(),
                            )
                            .unwrap();
                            assert_eq!(content["target"]["launching"], true);
                            drafted.lock().unwrap().push("draft".into());
                            Json(json!({"daemonId":daemon_id,"paneId":request.source_pane_id}))
                        }
                    },
                ),
            )
            .route(
                "/api/daemons/{daemon}/agent-panes",
                post(
                    move |Json(request): Json<stoa_protocol::StoredAgentCreate>| {
                        let published = Arc::clone(&published);
                        let closes = Arc::clone(&closes);
                        async move {
                            if request.source_pane_id == closing {
                                closes.get().unwrap().close(closing).await;
                            }
                            published.lock().unwrap().push("agent".into());
                            Json(json!({"daemonId":daemon_id,"paneId":request.source_pane_id}))
                        }
                    },
                ),
            );
        let _api = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let state_dir = PathBuf::from("/tmp").join(format!("stoa-launch-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let snapshot = json!({"sessionId":"launched","sequence":0,"lifecycle":"idle",
            "timeline":{"epoch":"launched","rows":[]},"pendingPermissions":[],"subagents":[],
            "agent":{"model":"test-model","thinkingOptionId":"medium","currentModeId":"default"}});
        let opens = AtomicUsize::new(0);
        let opened = Arc::clone(&events);
        let runtime =
            crate::agent_fixture::ProviderFixture::fixture_results(move |method, _| match method {
                "open" => {
                    opened.lock().unwrap().push("open".into());
                    // The second start fails, as an agent that is not signed in does.
                    if opens.fetch_add(1, Ordering::SeqCst) == 1 {
                        Err(DaemonError::remote("not signed in"))
                    } else {
                        Ok(snapshot.clone())
                    }
                }
                "snapshot" => Ok(snapshot.clone()),
                method => {
                    opened.lock().unwrap().push(method.to_owned());
                    Ok(Value::Null)
                }
            });
        let _host = crate::agent_host::serve_fixture(&state_dir, runtime);
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            db::test_pool().await,
            state_dir.join("uploads"),
            state_dir.clone(),
        );
        manager.set_fixture_host_key();
        assert!(closer.set(Arc::clone(&manager)).is_ok());
        let launch = |pane| LocalAgentLaunchRequest {
            operation_id: Uuid::now_v7(),
            source_pane_id: pane,
            cwd: state_dir.clone(),
            launch: PaneLaunch {
                provider: "codex".into(),
                session: SessionChoice::New,
                prompt: None,
                cwd: None,
                settings: serde_json::Map::new(),
            },
            env: ShellEnvironment::new(),
        };
        let status = async |pane| manager.launch_status(pane).await.unwrap()["failed"].clone();

        let started = PaneId::new();
        assert_eq!(
            manager.launch_agent(launch(started)).await.unwrap(),
            LocalAgentLaunchResponse::Starting { pane_id: started }
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while manager.launches.lock().await.contains_key(&started) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let launched = |events: &[String]| {
            events
                .iter()
                .filter(|event| ["draft", "open", "agent", "close"].contains(&event.as_str()))
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(
            launched(&events.lock().unwrap()),
            ["draft", "open", "agent"]
        );
        assert!(manager.runtimes.lock().await.contains_key(&started));
        assert_eq!(status(started).await, Value::Null);

        let failed = PaneId::new();
        assert_eq!(
            manager.launch_agent(launch(failed)).await.unwrap(),
            LocalAgentLaunchResponse::Starting { pane_id: failed }
        );
        let reason = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Value::String(reason) = status(failed).await {
                    break reason;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(reason.contains("not signed in"), "{reason}");
        assert!(!manager.runtimes.lock().await.contains_key(&failed));
        // A restarted Host no longer knows the command.
        manager.launches.lock().await.remove(&failed);
        assert!(
            stoa_text::scope(stoa_text::Language::Ko, status(failed))
                .await
                .as_str()
                .unwrap()
                .contains("다시 실행")
        );

        // A Pane closed as its agent started leaves no agent running.
        events.lock().unwrap().clear();
        let mut closed = launch(closing);
        closed.launch.prompt = Some("hello".into());
        assert_eq!(
            manager.launch_agent(closed).await.unwrap(),
            LocalAgentLaunchResponse::Starting { pane_id: closing }
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while !events.lock().unwrap().iter().any(|event| event == "close") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            launched(&events.lock().unwrap()),
            ["draft", "open", "agent", "close"]
        );
        assert!(!manager.runtimes.lock().await.contains_key(&closing));
        let sent = events.lock().unwrap().clone();
        assert!(
            !sent
                .iter()
                .any(|event| event.contains("send") || event.contains("prompt")),
            "{sent:?}"
        );
    }

    /// While a Terminal's draft starts its command's agent, nothing else starts one there, and
    /// another Terminal resuming the same session stays a Terminal.
    #[tokio::test]
    async fn a_starting_agent_takes_no_other_start() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .launches
            .lock()
            .await
            .insert(pane, LaunchSlot::default());
        let starting = manager.reserve_session(Some("conversation")).unwrap();
        let resumed = manager
            .launch_agent(LocalAgentLaunchRequest {
                operation_id: Uuid::now_v7(),
                source_pane_id: PaneId::new(),
                cwd: std::env::temp_dir(),
                launch: PaneLaunch {
                    provider: "antigravity".into(),
                    session: SessionChoice::Resume {
                        session: "conversation".into(),
                    },
                    prompt: None,
                    cwd: None,
                    settings: serde_json::Map::new(),
                },
                env: ShellEnvironment::new(),
            })
            .await;
        assert!(resumed.is_err_and(|error| error.user_message().contains("starting in another")));
        // A session list choosing it waits too.
        let picked = stoa_text::scope(
            stoa_text::Language::Ko,
            manager.resume_picked(
                pane,
                &std::env::temp_dir(),
                &json!({"sessionId":"conversation"}),
            ),
        )
        .await;
        assert!(picked.is_err_and(|error| {
            stoa_text::sync_scope(stoa_text::Language::Ko, || error.user_message())
                .contains("시작하는 중")
        }));
        drop(starting);
        let draft = json!({"workspaceId":pane});
        let refused = stoa_text::scope(
            stoa_text::Language::Ko,
            manager.create_agent_draft(pane, &draft),
        )
        .await;
        assert!(refused.is_err_and(|error| {
            stoa_text::sync_scope(stoa_text::Language::Ko, || error.user_message())
                .contains("시작하는 중")
        }));
        // Once it failed, the draft's composer may start one, and the Pane still says why the
        // command's agent did not start.
        *manager.launches.lock().await[&pane].failure.lock().unwrap() =
            Some("failed".to_owned().into());
        let _ = manager.create_agent_draft(pane, &draft).await;
        assert_eq!(
            manager.launch_status(pane).await.unwrap()["failed"],
            "failed"
        );
        // A Host sentence is kept as one and read in the language of whoever asks.
        *manager.launches.lock().await[&pane].failure.lock().unwrap() =
            Some(stoa_protocol::agent_text!("daemonAgents.terminalLaunch.openElsewhere").into());
        for language in stoa_text::Language::ALL {
            assert_eq!(
                stoa_text::scope(language, manager.launch_status(pane))
                    .await
                    .unwrap()["failed"],
                stoa_text::text_in(language, "daemonAgents.terminalLaunch.openElsewhere", &[])
            );
        }
    }
}
