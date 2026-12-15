//! `stoa try`: Stoa on this computer alone, in one process. It runs a Server on `127.0.0.1`, a
//! development Daemon registered with it, and invites this computer's browser. Everything lives in
//! a temporary directory that is removed when it stops, and nothing is installed or registered
//! anywhere else.

use std::{
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    time::Duration,
};

use tokio::task::JoinHandle;
use url::Url;

use crate::{
    config::Paths,
    error::{DaemonError, DaemonResult},
};

/// How long the Daemon gets to register and connect before `stoa try` gives up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a Daemon told to stop gets to end its Hosts and give back its credential.
const STOP_TIMEOUT: Duration = Duration::from_secs(15);

pub struct TryOptions {
    /// A Web build to serve instead of the one released with this Daemon.
    pub web_root: Option<PathBuf>,
    /// The loopback port, or 0 for any free one.
    pub port: u16,
    pub open_browser: bool,
}

pub async fn run(options: TryOptions) -> DaemonResult<()> {
    let web_root = crate::web_bundle::resolve(options.web_root).await?;
    // From here on Ctrl-C stops the session instead of the process, which would leave its files.
    let stop = tokio::sync::watch::Sender::new(false);
    let signal = tokio::spawn({
        let interrupted = crate::runtime::shutdown_signal();
        let stop = stop.clone();
        async move {
            interrupted.await;
            stop.send_replace(true);
        }
    });
    let root = TemporaryRoot::create()?;
    // `root` is removed when this returns, so `session` returns only after everything that
    // writes under it has stopped and closed its files.
    let result = session(
        root.path(),
        web_root,
        options.port,
        options.open_browser,
        stop,
    )
    .await;
    signal.abort();
    result
}

async fn session(
    root: &Path,
    web_root: PathBuf,
    port: u16,
    open_browser: bool,
    stop: tokio::sync::watch::Sender<bool>,
) -> DaemonResult<()> {
    let server = LocalServer::start(root, web_root, port).await?;
    // The Daemon stops first and gives its credential back to the Server.
    let result = run_daemon(root, &server.url, open_browser, stop).await;
    server.stop().await;
    result
}

async fn run_daemon(
    root: &Path,
    server_url: &Url,
    open_browser: bool,
    stop: tokio::sync::watch::Sender<bool>,
) -> DaemonResult<()> {
    let daemon_root = root.join("daemon");
    std::fs::create_dir(&daemon_root)?;
    let paths = Paths::from_root(daemon_root.clone())?;
    let mut stopping = stop.subscribe();
    if *stopping.borrow() {
        return Ok(());
    }
    let mut stopped = stop.subscribe();
    let mut daemon = tokio::spawn(crate::install::development_quietly(
        server_url.clone(),
        daemon_root,
        async move {
            let _ = stopping.wait_for(|stopping| *stopping).await;
        },
    ));
    match start(&paths, &mut daemon, &mut stopped, server_url, open_browser).await {
        Ok(Startup::Running) => joined(&mut daemon).await,
        Ok(Startup::Ended(result)) => result,
        Err(error) => {
            stop.send_replace(true);
            if tokio::time::timeout(STOP_TIMEOUT, &mut daemon)
                .await
                .is_err()
            {
                // Dropping its task ends its Hosts too.
                daemon.abort();
                let _ = daemon.await;
            }
            Err(error)
        }
    }
}

enum Startup {
    /// The Daemon is connected and this browser is invited.
    Running,
    /// The Daemon ended, or was stopped, before this browser was invited, with this result.
    Ended(DaemonResult<()>),
}

async fn start(
    paths: &Paths,
    daemon: &mut JoinHandle<DaemonResult<()>>,
    stopped: &mut tokio::sync::watch::Receiver<bool>,
    server_url: &Url,
    open_browser: bool,
) -> DaemonResult<Startup> {
    let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
    loop {
        tokio::select! {
            result = &mut *daemon => return Ok(Startup::Ended(flatten(result))),
            () = tokio::time::sleep(Duration::from_millis(200)) => {}
        }
        if crate::runtime::read_status(&paths.status_file).is_ok_and(|status| status.connected) {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(DaemonError::installation(
                "the Daemon did not connect to the local Server in time",
            ));
        }
    }
    // Stopping drops the request to the Server, which holds no files. Remembering an invitation the
    // Server made opens the Daemon's database, so it runs to its end and closes it.
    let requested = tokio::select! {
        biased;
        _ = stopped.wait_for(|stopped| *stopped) => None,
        requested = crate::install::request_invitation(paths) => Some(requested),
    };
    let invited = match requested {
        Some(requested) => Some(async { requested?.remember(paths).await }.await),
        None => None,
    };
    // A session stopped before its link is shown ends as stopped, whatever the invitation came to.
    // The Daemon hears Ctrl-C only through `stop`, so an invitation that failed because the stopping
    // Daemon gave its credential back always finds the session stopped here.
    let invite = match invited {
        Some(invited) if !*stopped.borrow() => invited?,
        _ => return Ok(Startup::Ended(joined(daemon).await)),
    };
    println!("Stoa is running at {server_url} for this computer only.");
    println!("Open this link once, within 10 minutes, to register this browser:");
    println!("{}", invite.url);
    println!(
        "Press Ctrl-C to stop. Stopping deletes this session's Stoa state; what the agents and \
         shells changed on this computer stays."
    );
    if open_browser && crate::install::should_open_browser() && open::that(&invite.url).is_err() {
        eprintln!("Could not open a browser; use the link above.");
    }
    Ok(Startup::Running)
}

async fn joined(daemon: &mut JoinHandle<DaemonResult<()>>) -> DaemonResult<()> {
    flatten(daemon.await)
}

fn flatten(result: Result<DaemonResult<()>, tokio::task::JoinError>) -> DaemonResult<()> {
    result.map_err(|error| DaemonError::installation(format!("Daemon task: {error}")))?
}

/// The session's Server. Its database is under the session's root.
struct LocalServer {
    url: Url,
    database: sqlx::SqlitePool,
    task: JoinHandle<std::io::Result<()>>,
}

impl LocalServer {
    async fn start(root: &Path, web_root: PathBuf, port: u16) -> DaemonResult<Self> {
        // The link names the address the Server listens on, which `localhost` might not resolve to.
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
        let address = listener.local_addr()?;
        let url = Url::parse(&format!("http://{address}/"))?;
        let config = stoa_server::config::ServeConfig {
            listen: address,
            database_url: format!("sqlite://{}?mode=rwc", root.join("server.db").display()),
            public_url: url.to_string(),
            browser_base: None,
            web_root,
            host_registration: stoa_server::config::HostRegistration::Open,
            push_token_key: None,
            fcm_service_account: None,
            push_relay_url: None,
            push_relay_service: false,
            release_dir: root.join("releases"),
            releases_url: None,
            daemon_auto_update: true,
            otlp_endpoint: None,
            otlp_authorization: None,
        }
        .validate()
        .map_err(|error| DaemonError::configuration(format!("local Server: {error}")))?;
        let database = stoa_server::db::connect(&config.database_url)
            .await
            .map_err(|error| {
                DaemonError::configuration(format!("local Server database: {error}"))
            })?;
        let state = stoa_server::AppState::new(database.clone(), config);
        state.spawn_background_tasks();
        let app = stoa_server::router(state).into_make_service_with_connect_info::<SocketAddr>();
        let task = tokio::spawn(async move { axum::serve(listener, app).await });
        Ok(Self {
            url,
            database,
            task,
        })
    }

    /// Stops serving and closes the database, which the Server's background tasks and open
    /// connections still share.
    async fn stop(self) {
        self.task.abort();
        let _ = self.task.await;
        self.database.close().await;
    }
}

/// A fresh directory that only this user can enter, removed on drop. It holds the Server's
/// database and the Daemon's local sockets.
struct TemporaryRoot(PathBuf);

impl TemporaryRoot {
    fn create() -> DaemonResult<Self> {
        for _ in 0..8 {
            let name = format!("stoa-try-{:08x}", rand::random::<u32>());
            let path = temporary_base().join(name);
            match private_directory().create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
        Err(DaemonError::configuration(
            "could not make a temporary directory for this session",
        ))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TemporaryRoot {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            eprintln!("Could not remove {}: {error}", self.0.display());
        }
    }
}

/// Makes directories only their owner can enter (on Windows the temporary directory is the user's own).
fn private_directory() -> std::fs::DirBuilder {
    #[cfg_attr(not(unix), expect(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
}

/// Where sessions live. On Unix it is `/tmp`, because macOS's per-user temporary directory is too
/// long for the Daemon's socket paths.
fn temporary_base() -> PathBuf {
    #[cfg(unix)]
    let base = PathBuf::from("/tmp");
    #[cfg(not(unix))]
    let base = std::env::temp_dir();
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_session_is_private_and_leaves_room_for_every_host_socket() {
        use std::os::unix::fs::PermissionsExt;
        let root = TemporaryRoot::create().unwrap();
        let mode = std::fs::metadata(root.path()).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);

        // macOS's `sun_path` holds 103 bytes and a NUL; Linux's one more.
        let paths = Paths::from_root(root.path().join("daemon")).unwrap();
        let sockets = (0..crate::config::AGENT_HOST_SLOTS)
            .map(|slot| paths.agent_slot_endpoint(slot).join("agent-host.sock"))
            .chain([
                crate::terminal_host::socket_path(&paths.state_dir),
                paths.state_dir.join("control.sock"),
                paths.state_dir.join("terminal.sock"),
            ]);
        for socket in sockets {
            assert!(
                socket.as_os_str().len() <= 103,
                "{} is too long for a socket",
                socket.display()
            );
        }
    }

    /// The files of a connected Daemon whose Server is at `server`.
    fn connected_daemon(root: &Path, server: std::net::SocketAddr) -> Paths {
        let paths = Paths::from_root(root.join("daemon")).unwrap();
        for file in [&paths.config_file, &paths.status_file] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        }
        let config = crate::config::DaemonConfig {
            server_url: format!("http://{server}/").parse().unwrap(),
            daemon_id: stoa_domain::DaemonId::new(),
        };
        std::fs::write(&paths.config_file, serde_json::to_vec(&config).unwrap()).unwrap();
        std::fs::write(&paths.credential_file, "credential").unwrap();
        let status = crate::runtime::RuntimeStatus {
            daemon_id: config.daemon_id,
            pid: std::process::id(),
            connected: true,
            local_ready: true,
            recovery_pending: 0,
            updated_at: 0,
            detail: None,
            version: None,
            build_commit: None,
        };
        std::fs::write(&paths.status_file, serde_json::to_vec(&status).unwrap()).unwrap();
        paths
    }

    /// A Daemon task that ends, successfully, when `stop` says so.
    fn stoppable_daemon(stop: &tokio::sync::watch::Sender<bool>) -> JoinHandle<DaemonResult<()>> {
        let mut stopping = stop.subscribe();
        tokio::spawn(async move {
            let _ = stopping.wait_for(|stopping| *stopping).await;
            Ok(())
        })
    }

    /// Ctrl-C while the browser is being invited stops the session as it would later, rather than
    /// failing the invitation the stopping Daemon no longer has a credential for.
    #[tokio::test]
    async fn stopping_while_inviting_ends_with_the_daemon() {
        let root = TemporaryRoot::create().unwrap();
        // A Server that takes the invitation request and never answers it.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let paths = connected_daemon(root.path(), silent.local_addr().unwrap());
        let stop = tokio::sync::watch::Sender::new(false);
        let mut daemon = stoppable_daemon(&stop);
        let mut stopped = stop.subscribe();
        let url: Url = "http://127.0.0.1:1/".parse().unwrap();
        let starting = start(&paths, &mut daemon, &mut stopped, &url, false);
        tokio::pin!(starting);
        tokio::select! {
            _ = &mut starting => panic!("the invitation never had an answer"),
            accepted = silent.accept() => drop(accepted.unwrap()),
        }
        stop.send_replace(true);
        let started = tokio::time::timeout(Duration::from_secs(5), starting)
            .await
            .expect("stopping ends the invitation");
        assert!(matches!(started, Ok(Startup::Ended(Ok(())))));
    }

    /// Ctrl-C after the Server made the invitation lets the Daemon finish remembering it, so the
    /// session's directory is removed only after the database it opened for that is closed.
    #[tokio::test]
    async fn stopping_while_remembering_an_invitation_waits_for_its_database() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let root = TemporaryRoot::create().unwrap();
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let paths = connected_daemon(root.path(), server.local_addr().unwrap());
        let invite_id = uuid::Uuid::now_v7();
        // Answers the invitation request once and waits until the Daemon has read the answer.
        let answered = tokio::spawn(async move {
            let (mut connection, _) = server.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            loop {
                let read = connection.read(&mut buffer).await.unwrap();
                request.extend_from_slice(&buffer[..read]);
                let text = String::from_utf8_lossy(&request);
                if let Some(headers) = text.find("\r\n\r\n") {
                    let length: usize = text[..headers]
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    if request.len() >= headers + 4 + length {
                        break;
                    }
                }
            }
            let body = serde_json::to_string(&stoa_protocol::AccessInvite {
                invite_id,
                code: "code".into(),
                url: "http://127.0.0.1:1/invite".into(),
                expires_at: "2099-01-01T00:00:00Z".into(),
            })
            .unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            connection.write_all(response.as_bytes()).await.unwrap();
            while connection.read(&mut buffer).await.unwrap() > 0 {}
        });
        // Remembering waits for the database while another opener holds its migration lock.
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(paths.state_dir.join("stoa.db-migrate.lock"))
            .unwrap();
        fs2::FileExt::lock_exclusive(&lock).unwrap();

        let stop = tokio::sync::watch::Sender::new(false);
        let mut daemon = stoppable_daemon(&stop);
        let mut stopped = stop.subscribe();
        let url: Url = "http://127.0.0.1:1/".parse().unwrap();
        let starting = start(&paths, &mut daemon, &mut stopped, &url, false);
        tokio::pin!(starting);
        tokio::select! {
            _ = &mut starting => panic!("the invitation is still being remembered"),
            answered = answered => answered.unwrap(),
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(500), &mut starting)
                .await
                .is_err(),
            "the invitation is still being remembered"
        );
        stop.send_replace(true);
        assert!(
            tokio::time::timeout(Duration::from_millis(500), &mut starting)
                .await
                .is_err(),
            "stopping waits for the invitation to be remembered"
        );
        fs2::FileExt::unlock(&lock).unwrap();
        let started = tokio::time::timeout(Duration::from_secs(10), starting)
            .await
            .expect("remembering ends once the database opens");
        assert!(matches!(started, Ok(Startup::Ended(Ok(())))));
        // SQLite removes the write-ahead log when the last connection closes.
        assert!(!paths.state_dir.join("stoa.db-wal").exists());
        let database = crate::db::connect(&paths.state_dir.join("stoa.db"))
            .await
            .unwrap();
        let remembered: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM e2e_invite_keys WHERE invite_id = ?")
                .bind(invite_id.to_string())
                .fetch_one(&database)
                .await
                .unwrap();
        database.close().await;
        assert_eq!(remembered, 1);
    }

    #[tokio::test]
    async fn the_local_server_registers_its_host_without_a_setup_code_and_closes_its_database() {
        let root = TemporaryRoot::create().unwrap();
        let web = root.path().join("web");
        std::fs::create_dir(&web).unwrap();
        std::fs::write(web.join("index.html"), "<title>Stoa</title>").unwrap();
        let server = LocalServer::start(root.path(), web, 0).await.unwrap();
        assert_eq!(server.url.host_str(), Some("127.0.0.1"));
        let health = reqwest::get(server.url.join("api/healthz").unwrap())
            .await
            .unwrap();
        assert!(health.status().is_success());
        assert!(root.path().join("server.db-wal").exists());
        // Its Daemon registers as an empty Server's first Host, as `development_quietly` does,
        // with nobody to ask for a setup code.
        crate::install::register(server.url.clone(), None, crate::install::SetupCode::none())
            .await
            .unwrap();

        server.stop().await;
        // SQLite removes the write-ahead log when the last connection closes.
        assert!(!root.path().join("server.db-wal").exists());
    }
}
