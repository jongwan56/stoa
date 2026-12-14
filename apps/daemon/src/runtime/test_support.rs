//! Fixtures for the tests that run this Daemon against the real Server (`tests/integration`).
//! Only the `test-support` feature builds them; release builds never enable it.
use std::path::Path;

use uuid::Uuid;

use crate::error::DaemonResult;
pub use crate::file_download::FileDownloads;
#[cfg(unix)]
pub use hosted::{ControlConnection, HostedDaemon};

/// Opens a download session for the file at `path` with the grant that a consumed the Host download
/// token carries, and returns the session ID that the Server's download URL names.
pub async fn open_download_session(
    downloads: &FileDownloads,
    path: &Path,
    file_name: &str,
    mime_type: &str,
) -> DaemonResult<Uuid> {
    let session = open_file_session(downloads, path, file_name, mime_type, false).await?;
    Ok(serde_json::from_value(session["sessionId"].clone())?)
}

pub async fn open_file_session(
    downloads: &FileDownloads,
    path: &Path,
    file_name: &str,
    mime_type: &str,
    preview: bool,
) -> DaemonResult<serde_json::Value> {
    let grant = serde_json::from_value(serde_json::json!({
        "absolutePath": path.to_string_lossy(),
        "fileName": file_name,
        "mimeType": mime_type,
    }))?;
    downloads.register(grant, preview).await
}

/// The fixture Hosts listen on Unix sockets.
#[cfg(unix)]
mod hosted {
    use std::{path::Path, sync::Arc};

    use stoa_domain::DaemonId;
    use url::Url;
    use uuid::Uuid;

    use crate::{
        agent::recovery::tests::Fixture,
        config::{DaemonConfig, Paths},
        db,
        direct::TicketStore,
        error::DaemonResult,
        relay::Relays,
        runtime::{ControlContext, RuntimeStatus, connect_once, read_status},
        terminal::{TerminalManager, tests::TerminalHostFixture},
        webrtc::WebRtcManager,
    };

    /// A Daemon whose Agent Host and Terminal Host run in the test process. The Agent Host's
    /// scripted Codex provider resumes `thread` and `side-thread` in `/fixture` as running turns
    /// with a pending approval, and fails to resume every thread named `failing-thread…`.
    pub struct HostedDaemon {
        agents: Fixture,
        paths: Paths,
        runtime_id: Uuid,
        web_rtc: Arc<WebRtcManager>,
        terminals: Arc<TerminalManager>,
        /// Runs the Terminal Host until the fixture is dropped.
        _terminal_host: TerminalHostFixture,
    }

    impl HostedDaemon {
        pub async fn start() -> Self {
            Self::start_with_agents(Fixture::new().await).await
        }

        pub async fn start_with_server(server_url: Url, credential: &str) -> Self {
            let api = crate::api::ServerApi::new(server_url).unwrap();
            Self::start_with_agents(Fixture::new_with_api(api, credential.to_owned()).await).await
        }

        async fn start_with_agents(agents: Fixture) -> Self {
            let root = agents.root.clone();
            let paths = Paths {
                config_dir: root.clone(),
                state_dir: root.clone(),
                log_dir: root.clone(),
                config_file: root.join("config.json"),
                credential_file: root.join("credential"),
                status_file: root.join("status.json"),
                binary: root.join("stoa"),
                agent_binary: root.join("agent"),
                terminal_binary: root.join("terminal"),
                uploads_dir: root.join("uploads"),
            };
            let terminal_host =
                TerminalHostFixture::for_daemon(agents.manager.daemon_id_for_test()).await;
            let terminals = Arc::new(terminal_host.manager());
            let web_rtc = WebRtcManager::new(terminals.clone()).expect("fixture WebRTC manager");
            Self {
                agents,
                paths,
                runtime_id: Uuid::now_v7(),
                web_rtc,
                terminals,
                _terminal_host: terminal_host,
            }
        }

        pub fn id(&self) -> DaemonId {
            self.agents.manager.daemon_id_for_test()
        }

        pub fn paths(&self) -> &Paths {
            &self.paths
        }

        pub fn active_host_key(&self) -> Option<(u32, crate::e2e::Key)> {
            self.agents.manager.relay_key().active
        }

        pub fn emit_agent_event(&self, event: stoa_protocol::AgentDaemonMessage) {
            self.agents.manager.emit_fixture_event(event);
        }

        /// The state directory, which also holds `agent-recovery.json`; `stop` removes it.
        pub fn state_dir(&self) -> &Path {
            &self.paths.state_dir
        }

        /// What the runtime last wrote to its `status.json`.
        pub fn status(&self) -> DaemonResult<RuntimeStatus> {
            read_status(&self.paths.status_file)
        }

        pub async fn recovery_pending_count(&self) -> usize {
            self.agents.manager.recovery_pending_count().await
        }

        /// Replaces the Agent manager and the runtime ID as a Daemon restart does, keeping the
        /// database and both Hosts.
        pub async fn restart(&mut self) {
            self.agents.restart_manager().await;
            self.runtime_id = Uuid::now_v7();
        }

        /// Opens one control connection to `server_url` and follows it until it ends. The fixture
        /// has no loopback or Agent direct listener and never sleeps.
        pub fn connect(&self, server_url: Url, credential: &str) -> ControlConnection {
            let config = DaemonConfig {
                server_url,
                daemon_id: self.id(),
            };
            let relays = Arc::new(Relays::new(
                &config,
                credential,
                self.runtime_id,
                self.terminals.clone(),
                self.agents.manager.clone(),
            ));
            let (_, power) = tokio::sync::watch::channel(crate::power::Change::default());
            let task = tokio::spawn({
                let credential = credential.to_owned();
                let paths = self.paths.clone();
                let runtime_id = self.runtime_id;
                let terminals = self.terminals.clone();
                let agents = self.agents.manager.clone();
                let web_rtc = self.web_rtc.clone();
                let relays = relays.clone();
                async move {
                    let (tickets, direct_tickets) =
                        (TicketStore::new(), crate::agent_direct::Tickets::default());
                    let pool = db::connect(&paths.state_dir.join("stoa.db")).await?;
                    let reconcile_guard =
                        Arc::new(crate::reconcile_guard::ReconcileGuard::new(pool.clone()));
                    let jobs = crate::jobs::JobService::new_for_test(
                        paths.config_dir.clone(),
                        paths.state_dir.clone(),
                        config.server_url.clone(),
                        config.daemon_id,
                        pool.clone(),
                        Arc::clone(&agents),
                    );
                    let context = ControlContext {
                        database: &pool,
                        config: &config,
                        credential: &credential,
                        paths: &paths,
                        runtime_id,
                        terminals: &terminals,
                        agents: &agents,
                        jobs: &jobs,
                        tickets: &tickets,
                        direct_tickets: &direct_tickets,
                        web_rtc: &web_rtc,
                        relays: &relays,
                        direct_port: None,
                        loopback_available: false,
                        automatic_agent_host: false,
                        reconcile_guard: &reconcile_guard,
                    };
                    connect_once(&context, power).await
                }
            });
            ControlConnection { task, relays }
        }

        /// Detaches from the Hosts, stops them and removes the state directory.
        pub async fn stop(self) {
            self.agents.stop().await;
        }
    }

    /// One control connection of a `HostedDaemon`.
    pub struct ControlConnection {
        task: tokio::task::JoinHandle<DaemonResult<()>>,
        relays: Arc<Relays>,
    }

    impl ControlConnection {
        /// Whether the connection ended on its own, for example when the Server closed it.
        pub fn is_finished(&self) -> bool {
            self.task.is_finished()
        }

        /// Drops the connection and its relays, as a Daemon runtime that goes away does.
        pub async fn close(self) {
            self.task.abort();
            let _ = self.task.await;
            self.relays.enable(false);
        }
    }
}
