//! How the Daemon reaches a Host: connecting to its endpoint and, when no service manager runs
//! the Host, starting it. Each Host names its endpoint in its `wire`; the Hosts' own listen
//! loops stay in their `server`.
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

use stoa_domain::DaemonId;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::error::{DaemonError, DaemonResult};

/// A connected local stream to a Host.
pub trait AsyncReadWrite: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncReadWrite for T {}

/// One Host as the Daemon reaches it.
pub(crate) struct HostEndpoint {
    /// How errors name the Host.
    pub name: &'static str,
    /// The hidden `stoa` subcommand that runs it.
    pub command: &'static str,
    #[cfg(unix)]
    pub socket: fn(&Path) -> PathBuf,
    /// The Host's pipe for the endpoint directory the Daemon reaches it by.
    #[cfg(windows)]
    pub pipe: fn(&Path, DaemonId) -> String,
}

impl HostEndpoint {
    /// A stream to the running Host, before its handshake.
    pub(crate) async fn connect(
        &self,
        state_dir: &Path,
        daemon_id: DaemonId,
    ) -> std::io::Result<Box<dyn AsyncReadWrite>> {
        #[cfg(unix)]
        let stream = tokio::net::UnixStream::connect((self.socket)(state_dir)).await?;
        #[cfg(windows)]
        let stream = open_pipe(&(self.pipe)(state_dir, daemon_id)).await?;
        #[cfg(unix)]
        let _ = daemon_id;
        Ok(Box::new(stream))
    }

    async fn available(&self, state_dir: &Path, daemon_id: DaemonId) -> bool {
        self.connect(state_dir, daemon_id).await.is_ok()
    }

    /// Waits up to five seconds for the Host's endpoint. Only without a service manager
    /// (`allow_fallback_spawn`) does the Daemon start the Host itself, from `binary` if it is a
    /// file and this executable otherwise, detached so it outlives the Daemon.
    pub(crate) async fn ensure_running(
        &self,
        state_dir: &Path,
        daemon_id: DaemonId,
        binary: Option<&Path>,
        allow_fallback_spawn: bool,
    ) -> DaemonResult<()> {
        if self.available(state_dir, daemon_id).await {
            return Ok(());
        }
        if !allow_fallback_spawn {
            for _ in 0..50 {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if self.available(state_dir, daemon_id).await {
                    return Ok(());
                }
            }
            return Err(DaemonError::configuration(format!(
                "managed {} did not become ready",
                self.name
            )));
        }
        let executable = binary
            .filter(|path| path.is_file())
            .map(Path::to_path_buf)
            .unwrap_or(std::env::current_exe()?);
        crate::process::async_command(executable)
            .args([self.command, "run", "--state-dir"])
            .arg(state_dir)
            .arg("--daemon-id")
            .arg(daemon_id.to_string())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(false)
            .spawn()?;
        for _ in 0..50 {
            if self.available(state_dir, daemon_id).await {
                return Ok(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        Err(DaemonError::configuration(format!(
            "{} did not become ready",
            self.name
        )))
    }
}

/// Opens a Host's pipe. A Host listens on one pipe instance at a time and creates the next once a
/// client has taken it, so a client that comes in between finds every instance busy
/// (`ERROR_PIPE_BUSY`) and, as a Windows pipe client does, waits for the next one. A Unix socket
/// queues such a client instead. Only a Host that never listens again makes it fail.
#[cfg(windows)]
async fn open_pipe(
    name: &str,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(name) {
            Err(error)
                if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)
                    && tokio::time::Instant::now() < deadline => {}
            opened => return opened,
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{future::Future, os::unix::fs::PermissionsExt, path::PathBuf, time::Duration};

    use stoa_domain::DaemonId;
    use tokio::net::UnixListener;

    use crate::error::DaemonResult;

    struct Fixture {
        root: PathBuf,
        socket: PathBuf,
        binary: PathBuf,
        arguments: PathBuf,
    }

    /// A state directory whose Host binary only records how it was started.
    fn fixture(socket: &str) -> Fixture {
        let root = PathBuf::from(format!(
            "/tmp/stoa-he-{}",
            &uuid::Uuid::now_v7().simple().to_string()[20..]
        ));
        std::fs::create_dir_all(&root).unwrap();
        let binary = root.join("host");
        let arguments = root.join("arguments");
        std::fs::write(
            &binary,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n",
                arguments.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        Fixture {
            socket: root.join(socket),
            root,
            binary,
            arguments,
        }
    }

    /// Listens on `socket` once `started` exists, as a Host does once it runs.
    fn listen_after(
        started: Option<PathBuf>,
        socket: PathBuf,
    ) -> tokio::task::JoinHandle<UnixListener> {
        tokio::spawn(async move {
            match started {
                Some(started) => {
                    while !started.exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
                None => tokio::time::sleep(Duration::from_millis(300)).await,
            }
            UnixListener::bind(&socket).unwrap()
        })
    }

    /// Without a service manager the Daemon starts the Host from its binary and waits for its
    /// endpoint; a Host the service manager runs is only waited for.
    async fn starts_only_without_a_service_manager<F, Run>(
        ensure_running: F,
        socket: &str,
        command: &str,
        name: &str,
    ) where
        F: Fn(PathBuf, DaemonId, Option<PathBuf>, bool) -> Run,
        Run: Future<Output = DaemonResult<()>>,
    {
        let daemon_id = DaemonId::new();
        let host = fixture(socket);
        let ensure = |fixture: &Fixture, fallback: bool| {
            ensure_running(
                fixture.root.clone(),
                daemon_id,
                Some(fixture.binary.clone()),
                fallback,
            )
        };

        // A running Host is used as it is.
        let listener = UnixListener::bind(&host.socket).unwrap();
        ensure(&host, true).await.unwrap();
        ensure(&host, false).await.unwrap();
        assert!(!host.arguments.exists());
        drop(listener);
        std::fs::remove_file(&host.socket).unwrap();

        // Without a service manager its binary starts it.
        let listening = listen_after(Some(host.arguments.clone()), host.socket.clone());
        ensure(&host, true).await.unwrap();
        let arguments = std::fs::read_to_string(&host.arguments).unwrap();
        assert_eq!(
            arguments.lines().collect::<Vec<_>>(),
            [
                command,
                "run",
                "--state-dir",
                host.root.to_str().unwrap(),
                "--daemon-id",
                &daemon_id.to_string(),
            ]
        );
        drop(listening.await.unwrap());

        // A managed Host is waited for, and never started by the Daemon.
        let managed = fixture(socket);
        let listening = listen_after(None, managed.socket.clone());
        ensure(&managed, false).await.unwrap();
        assert!(!managed.arguments.exists());
        drop(listening.await.unwrap());

        // A Host that never listens is an error after five seconds.
        let (absent, silent) = (fixture(socket), fixture(socket));
        let (waited, started) = tokio::join!(ensure(&absent, false), ensure(&silent, true));
        assert_eq!(
            waited.unwrap_err().to_string(),
            format!("configuration error: managed {name} did not become ready")
        );
        assert!(!absent.arguments.exists());
        assert_eq!(
            started.unwrap_err().to_string(),
            format!("configuration error: {name} did not become ready")
        );
        assert!(silent.arguments.exists());
        for root in [host.root, managed.root, absent.root, silent.root] {
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[tokio::test]
    async fn the_agent_host_starts_only_without_a_service_manager() {
        starts_only_without_a_service_manager(
            |root: PathBuf, daemon_id, binary: Option<PathBuf>, fallback| async move {
                crate::agent_host::ensure_running(&root, daemon_id, binary.as_deref(), fallback)
                    .await
            },
            "agent-host.sock",
            "agent-host",
            "Agent Host",
        )
        .await;
    }

    #[tokio::test]
    async fn the_terminal_host_starts_only_without_a_service_manager() {
        starts_only_without_a_service_manager(
            |root: PathBuf, daemon_id, binary: Option<PathBuf>, fallback| async move {
                crate::terminal_host::ensure_running(&root, daemon_id, binary.as_deref(), fallback)
                    .await
            },
            "terminal-host.sock",
            "terminal-host",
            "Terminal Host",
        )
        .await;
    }
}
