//! PATH and environment for the user-installed CLIs a Host launches (Codex, Claude Code and other
//! agents). LaunchAgents and other services do not inherit the user's interactive shell
//! configuration, so on Unix both come from the user's login shell. Nothing is assumed about where
//! tools are installed: an agent is found exactly when the user's own shell would find it, and runs
//! in the environment a new terminal would give it.
use std::{
    collections::BTreeMap,
    ffi::OsString,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
#[cfg(unix)]
use {
    crate::error::{DaemonError, DaemonResult},
    std::path::Path,
    tokio::{io::AsyncReadExt, process::Command},
};

#[cfg(unix)]
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(unix)]
const MAX_PROBE_OUTPUT: u64 = 64 * 1024;
/// Sessions opening this soon after a read use it instead of running the login shell again.
const SESSION_REUSE: Duration = Duration::from_secs(10);

/// The PATH a Host passes to the CLIs it starts, the environment agents started from Stoa's
/// screen run in, and why the login shell's could not be used.
#[derive(Clone, Debug)]
pub(crate) struct SearchPath {
    pub path: OsString,
    /// The login shell's environment without the shell's own bookkeeping and Stoa's variables
    /// (see [`agent_environment`]), with `path` as its PATH.
    pub env: BTreeMap<String, String>,
    pub error: Option<String>,
}

/// Variables a terminal screen or Stoa set, which a CLI started from Stoa does not take: the
/// terminal's type and program, and Stoa's own `STOA_*` (such as the Terminal's Pane).
const SCREEN_VARIABLES: [&str; 6] = [
    "TERM",
    "COLORTERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TERM_SESSION_ID",
    "_",
];

/// What a shell keeps about itself rather than hands a new terminal: the working directories and
/// nesting depth of the shell that was read.
const SHELL_BOOKKEEPING: [&str; 3] = ["PWD", "OLDPWD", "SHLVL"];

/// Whose environment an agent takes over.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum EnvironmentSource {
    /// A login shell read for agents started from Stoa's screen.
    LoginShell,
    /// The shell an agent command was typed in; its working directories are the agent's.
    CallingShell,
}

/// The variables of `vars` an agent runs with: all of them but the screen's and Stoa's, and for a
/// login shell its bookkeeping too. Variables that are not UTF-8 cannot cross to the runtime.
/// A development Daemon's root (`STOA_DAEMON_ROOT`, never set for an installed one) stays, so an
/// agent's `stoa` commands reach that Daemon rather than the installed one.
pub(crate) fn agent_environment(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    source: EnvironmentSource,
) -> BTreeMap<String, String> {
    vars.into_iter()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        // A Stoa Terminal's agent commands are the Terminal's, never an agent's.
        .map(|(name, value)| {
            let value = if name == "PATH" {
                crate::agent_command::without_shims(&value)
            } else {
                value
            };
            (name, value)
        })
        .filter(|(name, _)| {
            !name.is_empty()
                && (!name.starts_with("STOA_") || name == "STOA_DAEMON_ROOT")
                && !SCREEN_VARIABLES.contains(&name.as_str())
                && (source == EnvironmentSource::CallingShell
                    || !SHELL_BOOKKEEPING.contains(&name.as_str()))
        })
        .collect()
}

/// The PATH in use and when the login shell last finished running for it, successfully or not.
struct Cached {
    search_path: SearchPath,
    read_at: Instant,
}

impl Cached {
    async fn read() -> Self {
        let search_path = read().await;
        Self {
            search_path,
            read_at: Instant::now(),
        }
    }
}

/// Cached login-shell search path (locked briefly, never held across shell probes).
static CURRENT: std::sync::Mutex<Option<Cached>> = std::sync::Mutex::new(None);
/// Serializes login-shell probes so concurrent callers do not execute duplicate startup files
/// while allowing readers of an already-cached [`current`] value to proceed without waiting.
static PROBE: Mutex<()> = Mutex::const_new(());

/// Read on first use, including a failure, so recovery retries cannot repeatedly execute shell
/// startup files. No process-global environment is modified.
pub(crate) async fn current() -> SearchPath {
    if let Some(cached) = CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
    {
        return cached.search_path.clone();
    }
    let _probe = PROBE.lock().await;
    if let Some(cached) = CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
    {
        return cached.search_path.clone();
    }
    let next = Cached::read().await;
    let search_path = next.search_path.clone();
    *CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(next);
    search_path
}

/// Reads the PATH again, for a user who installed an agent since the Host started.
pub(crate) async fn refresh() -> SearchPath {
    let _probe = PROBE.lock().await;
    let next = Cached::read().await;
    let search_path = next.search_path.clone();
    *CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(next);
    search_path
}

/// Reads the PATH again as a session opens, so a tool installed since the Host started reaches new
/// sessions without restarting it. Sessions opening within `SESSION_REUSE` of the last read share
/// it, so Panes opening together or starting again cannot repeatedly execute shell startup files.
pub(crate) async fn refresh_for_session() -> SearchPath {
    if let Some(cached) = CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .filter(|cached| cached.read_at.elapsed() < SESSION_REUSE)
    {
        return cached.search_path.clone();
    }
    let _probe = PROBE.lock().await;
    if let Some(cached) = CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .filter(|cached| cached.read_at.elapsed() < SESSION_REUSE)
    {
        return cached.search_path.clone();
    }
    let next = Cached::read().await;
    let mut current = CURRENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let next = kept_for_sessions(current.take(), next);
    let search_path = next.search_path.clone();
    *current = Some(next);
    search_path
}

/// A failed read keeps the PATH sessions already use; it still counts as the last read.
fn kept_for_sessions(previous: Option<Cached>, next: Cached) -> Cached {
    match previous {
        Some(previous) if next.search_path.error.is_some() => Cached {
            read_at: next.read_at,
            ..previous
        },
        _ => next,
    }
}

async fn read() -> SearchPath {
    let inherited = crate::env::path().unwrap_or_default();
    #[cfg(unix)]
    {
        let shell = portable_pty::CommandBuilder::new_default_prog().get_shell();
        let home = directories::BaseDirs::new().map(|base| base.home_dir().to_path_buf());
        let shell_env = match &home {
            Some(home) => read_shell_environment(Path::new(&shell), home, &inherited).await,
            None => Err(DaemonError::configuration(
                "the user's home directory is unknown",
            )),
        };
        match shell_env {
            Ok(shell_env) => {
                let shell_path = shell_env
                    .iter()
                    .find(|(name, _)| name == "PATH")
                    .map(|(_, path)| path.clone())
                    .filter(|path| !path.is_empty());
                let path = search_path(&inherited, shell_path.as_deref());
                with_path(
                    agent_environment(shell_env, EnvironmentSource::LoginShell),
                    path,
                    None,
                )
            }
            Err(error) => {
                tracing::warn!(target: "stoa_local::process", %error, "Could not read the login shell environment; using the inherited one");
                with_path(
                    agent_environment(std::env::vars_os(), EnvironmentSource::LoginShell),
                    search_path(&inherited, None),
                    Some(reason(error)),
                )
            }
        }
    }
    #[cfg(not(unix))]
    with_path(
        agent_environment(std::env::vars_os(), EnvironmentSource::LoginShell),
        inherited,
        None,
    )
}

/// Why the login shell's environment could not be read, as Host settings show it after their own
/// sentence: the reason or the system's text, without the category the Daemon files it under.
#[cfg(unix)]
fn reason(error: DaemonError) -> String {
    error.user_message()
}

fn with_path(
    mut env: BTreeMap<String, String>,
    path: OsString,
    error: Option<String>,
) -> SearchPath {
    let path = crate::agent_command::without_shims_os(&path);
    if let Some(text) = path.to_str() {
        env.insert("PATH".into(), text.into());
    }
    SearchPath { path, env, error }
}

#[cfg(unix)]
fn search_path(inherited: &std::ffi::OsStr, shell: Option<&std::ffi::OsStr>) -> OsString {
    let mut directories = Vec::new();
    // Keep the user shell's ordering: a version manager's Node must precede an
    // older system Node. Inherited paths remain available after it.
    for directory in shell
        .into_iter()
        .flat_map(std::env::split_paths)
        .chain(std::env::split_paths(inherited))
    {
        // A service must not resolve tools relative to an incidental working directory.
        if directory.is_absolute()
            && std::env::join_paths([&directory]).is_ok()
            && !directories.contains(&directory)
        {
            directories.push(directory);
        }
    }
    std::env::join_paths(directories).expect("PATH entries cannot contain the path separator")
}

#[cfg(unix)]
async fn read_shell_environment(
    shell: &Path,
    home: &Path,
    inherited: &std::ffi::OsStr,
) -> DaemonResult<Vec<(OsString, OsString)>> {
    use std::os::unix::ffi::OsStringExt;
    // env -0 prints the exported environment in sh, bash, zsh and fish alike, each variable ended
    // by a NUL. Framing ignores startup banners around it.
    const SCRIPT: &str =
        "printf '\\000stoa-env\\000'; /usr/bin/env -0; printf '\\000stoa-end\\000'";
    let mut command = crate::process::async_command(shell);
    command
        .args(["-i", "-l", "-c", SCRIPT])
        .current_dir(home)
        .env("HOME", home)
        .env("PATH", inherited);
    let output = bounded_output(command, PROBE_TIMEOUT).await?;
    let variables = framed(&output)
        .ok_or_else(|| DaemonError::configuration("login shell did not print its environment"))?;
    let env: Vec<_> = variables
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            let at = entry.iter().position(|byte| *byte == b'=')?;
            Some((
                OsString::from_vec(entry[..at].to_vec()),
                OsString::from_vec(entry[at + 1..].to_vec()),
            ))
        })
        .collect();
    if env.is_empty() {
        return Err(DaemonError::configuration(
            "login shell printed an empty environment",
        ));
    }
    Ok(env)
}

/// The bytes between the last start frame and the end frame after it.
#[cfg(unix)]
fn framed(output: &[u8]) -> Option<&[u8]> {
    const START: &[u8] = b"\0stoa-env\0";
    const END: &[u8] = b"\0stoa-end\0";
    let start = output
        .windows(START.len())
        .rposition(|part| part == START)?;
    let rest = &output[start + START.len()..];
    let end = rest.windows(END.len()).position(|part| part == END)?;
    Some(&rest[..end])
}

/// Bound both runtime and output. Kill the probe's process group, including descendants
/// holding stdout open, on completion, failure or future cancellation.
#[cfg(unix)]
async fn bounded_output(mut command: Command, timeout: Duration) -> DaemonResult<Vec<u8>> {
    use std::process::Stdio;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // Start a new session with no controlling terminal so an interactive login shell (`-i -l`)
    // never stops on SIGTTOU/SIGTTIN when invoked from a PTY. `setsid()` also makes the child the
    // leader of its own process group (`pgid == pid`), which `ProbeGroup` kills cleanly on drop.
    // SAFETY: `setsid` is async-signal-safe and takes no pointers or locks.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    let _group = ProbeGroup(child.id().expect("newly spawned probe has a PID"));
    let mut stdout = child
        .stdout
        .take()
        .expect("probe stdout is piped")
        .take(MAX_PROBE_OUTPUT + 1);
    tokio::time::timeout(timeout, async {
        let mut output = Vec::new();
        stdout.read_to_end(&mut output).await?;
        if output.len() as u64 > MAX_PROBE_OUTPUT {
            return Err(DaemonError::configuration("CLI environment/version probe exceeded its output limit"));
        }
        let status = child.wait().await?;
        if !status.success() {
            return Err(DaemonError::configuration(format!("CLI environment/version probe exited with {status}; check the CLI interpreter and user shell configuration")));
        }
        Ok(output)
    }).await.map_err(|_| DaemonError::configuration("CLI environment/version probe timed out"))?
}

#[cfg(unix)]
struct ProbeGroup(u32);
#[cfg(unix)]
impl Drop for ProbeGroup {
    fn drop(&mut self) {
        // The probe was spawned in its own process group; never signal the Host's group.
        unsafe {
            libc::kill(-(self.0 as i32), libc::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cached(path: &str, error: Option<&str>) -> Cached {
        Cached {
            search_path: SearchPath {
                path: path.into(),
                env: BTreeMap::new(),
                error: error.map(str::to_owned),
            },
            read_at: Instant::now(),
        }
    }

    /// A session's read replaces the PATH when the login shell answered, and otherwise keeps the
    /// PATH sessions already use instead of falling back to the service's.
    #[test]
    fn a_session_keeps_the_last_path_when_the_login_shell_fails() {
        let installed = kept_for_sessions(
            Some(cached("/usr/bin", None)),
            cached("/opt/tools/bin:/usr/bin", None),
        );
        assert_eq!(installed.search_path.path, "/opt/tools/bin:/usr/bin");

        let failed = cached("/usr/bin", Some("login shell timed out"));
        let read_at = failed.read_at;
        let kept = kept_for_sessions(Some(installed), failed);
        assert_eq!(kept.search_path.path, "/opt/tools/bin:/usr/bin");
        assert!(kept.search_path.error.is_none());
        assert_eq!(kept.read_at, read_at);

        let first = kept_for_sessions(None, cached("/usr/bin", Some("login shell timed out")));
        assert_eq!(first.search_path.path, "/usr/bin");
        assert!(first.search_path.error.is_some());
    }

    fn vars(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).into(), (*value).into()))
            .collect()
    }

    /// An agent takes the shell's environment but not the terminal screen's or Stoa's variables,
    /// and from a login shell read for it not that shell's working directories and depth.
    #[test]
    fn agents_take_the_shells_environment_without_the_screens_or_stoas() {
        let shell = vars(&[
            ("HOME", "/Users/me"),
            ("LANG", "ko_KR.UTF-8"),
            ("SSH_AUTH_SOCK", "/tmp/agent.sock"),
            ("PWD", "/Users/me/repo"),
            ("OLDPWD", "/Users/me"),
            ("SHLVL", "2"),
            ("_", "/usr/local/bin/stoa"),
            ("TERM", "xterm-256color"),
            ("COLORTERM", "truecolor"),
            ("TERM_PROGRAM", "Stoa"),
            ("STOA_PANE_ID", "00000000-0000-4000-8000-000000000001"),
            ("STOA_DAEMON_CLI", "/usr/local/bin/stoa"),
            ("STOA_DAEMON_ROOT", "/tmp/stoa-dev"),
        ]);
        let login = agent_environment(shell.clone(), EnvironmentSource::LoginShell);
        assert_eq!(
            login.keys().map(String::as_str).collect::<Vec<_>>(),
            ["HOME", "LANG", "SSH_AUTH_SOCK", "STOA_DAEMON_ROOT"]
        );
        let calling = agent_environment(shell, EnvironmentSource::CallingShell);
        assert_eq!(
            calling.keys().map(String::as_str).collect::<Vec<_>>(),
            [
                "HOME",
                "LANG",
                "OLDPWD",
                "PWD",
                "SHLVL",
                "SSH_AUTH_SOCK",
                "STOA_DAEMON_ROOT"
            ]
        );
    }

    /// The probe's environment is read between its frames, past any banner a startup file prints.
    #[cfg(unix)]
    #[test]
    fn the_login_shells_environment_is_read_between_its_frames() {
        let output = b"Welcome!\0stoa-env\0HOME=/Users/me\0MULTI=a\nb=c\0\0stoa-end\0bye";
        let inner = framed(output).unwrap();
        let entries: Vec<_> = inner
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
            .collect();
        assert_eq!(entries, [&b"HOME=/Users/me"[..], &b"MULTI=a\nb=c"[..]]);
        assert!(framed(b"no frames here").is_none());
    }

    /// Host settings put the reason after their own sentence: the reason or the system's text,
    /// never the category the Daemon files the error under.
    #[cfg(unix)]
    #[test]
    fn the_reason_the_login_shell_failed_has_no_category() {
        assert_eq!(
            reason(DaemonError::configuration(
                "login shell did not print its environment"
            )),
            "login shell did not print its environment"
        );
        let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
        let system = missing.to_string();
        assert_eq!(reason(missing.into()), system);
    }
}
