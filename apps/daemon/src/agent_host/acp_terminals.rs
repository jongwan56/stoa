//! The terminal subprocesses the ACP client runs on behalf of a Pane.
use super::wire::HostErrorCode;
use crate::{
    agent::ShellEnvironment,
    error::{DaemonError, DaemonResult},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use stoa_protocol::AgentBackgroundTask;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Child,
    sync::{mpsc, watch},
};
use uuid::Uuid;

#[cfg(unix)]
const TERMINATE_GRACE: Duration = Duration::from_secs(2);

pub(crate) struct Terminals {
    entries: HashMap<String, Terminal>,
    changed: mpsc::Receiver<()>,
    notify: mpsc::Sender<()>,
}

#[derive(Clone)]
pub(crate) struct Terminal {
    command: String,
    pid: Option<u32>,
    output: Arc<Mutex<Output>>,
    exit: watch::Receiver<Option<Value>>,
    kill: mpsc::Sender<()>,
}

struct Output {
    bytes: VecDeque<u8>,
    limit: Option<usize>,
    truncated: bool,
}

impl Terminals {
    pub(crate) fn new() -> Self {
        let (notify, changed) = mpsc::channel(16);
        Self {
            entries: HashMap::new(),
            changed,
            notify,
        }
    }

    pub(crate) fn with_notifier(notify: mpsc::Sender<()>) -> Self {
        let (_, changed) = mpsc::channel(1);
        Self {
            entries: HashMap::new(),
            changed,
            notify,
        }
    }

    pub(crate) async fn changed(&mut self) {
        let _ = self.changed.recv().await;
    }

    pub(crate) fn create(
        &mut self,
        request: &Value,
        cwd: &str,
        env: &ShellEnvironment,
    ) -> DaemonResult<Value> {
        let executable = request["command"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| DaemonError::configuration("ACP terminal command is required"))?;
        let args = request["args"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|value| {
                value
                    .as_str()
                    .ok_or_else(|| DaemonError::configuration("Invalid ACP terminal arguments"))
            })
            .collect::<DaemonResult<Vec<_>>>()?;
        let shell = args.is_empty()
            && executable.trim().chars().any(char::is_whitespace)
            && !Path::new(executable).is_file();
        let mut environment = env.clone();
        for entry in request["env"].as_array().into_iter().flatten() {
            if let (Some(name), Some(value)) = (entry["name"].as_str(), entry["value"].as_str()) {
                environment.insert(name.into(), value.into());
            }
        }
        if shell {
            environment.remove("BASH_ENV");
        }
        let working_dir = request["cwd"].as_str().unwrap_or(cwd);
        let mut process = if shell {
            shell_command(executable)
        } else {
            let mut process = crate::process::async_command(executable);
            process.args(args);
            process
        };
        process
            .env_clear()
            .envs(&environment)
            .current_dir(working_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        process.process_group(0);
        let mut child = process.spawn()?;
        let pid = child.id();
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let limit = request["outputByteLimit"]
            .as_u64()
            .filter(|limit| *limit > 0)
            .and_then(|limit| usize::try_from(limit).ok());
        let output = Arc::new(Mutex::new(Output {
            bytes: VecDeque::new(),
            limit,
            truncated: false,
        }));
        let (stop, wait) = mpsc::channel(1);
        let (report, exit) = watch::channel(None);
        let readers = [
            tokio::spawn(capture(stdout, output.clone())),
            tokio::spawn(capture(stderr, output.clone())),
        ];
        let notify = self.notify.clone();
        tokio::spawn(async move {
            let result = wait_for_process(&mut child, wait).await;
            for mut reader in readers {
                if tokio::time::timeout(Duration::from_secs(2), &mut reader)
                    .await
                    .is_err()
                {
                    reader.abort();
                }
            }
            report.send_replace(Some(
                result
                    .map(exit_fields)
                    .unwrap_or_else(|error| json!({"error":error.to_string()})),
            ));
            let _ = notify.try_send(());
        });
        let id = Uuid::new_v4().to_string();
        self.entries.insert(
            id.clone(),
            Terminal {
                command: executable.into(),
                pid,
                output,
                exit,
                kill: stop,
            },
        );
        Ok(json!({"terminalId":id}))
    }

    pub(crate) fn get(&self, id: &str) -> DaemonResult<Terminal> {
        self.entries
            .get(id)
            .cloned()
            .ok_or(DaemonError::AgentHost(HostErrorCode::TerminalNotFound))
    }

    pub(crate) async fn release(&mut self, id: &str) -> DaemonResult<()> {
        let terminal = self
            .entries
            .remove(id)
            .ok_or(DaemonError::AgentHost(HostErrorCode::TerminalNotFound))?;
        terminal.stop().await
    }

    pub(crate) async fn shutdown(&mut self) {
        let terminals = std::mem::take(&mut self.entries);
        futures_util::future::join_all(terminals.into_values().map(Terminal::stop)).await;
    }

    pub(crate) fn background(&self) -> Vec<AgentBackgroundTask> {
        self.entries
            .iter()
            .filter(|(_, terminal)| terminal.exit.borrow().is_none())
            .map(|(id, terminal)| AgentBackgroundTask {
                id: id.clone(),
                kind: "terminal".into(),
                description: terminal.command.clone(),
            })
            .collect()
    }

    pub(super) fn live_pids(&self) -> Vec<u32> {
        self.entries
            .values()
            .filter(|terminal| terminal.exit.borrow().is_none())
            .filter_map(|terminal| terminal.pid)
            .collect()
    }
}

impl Terminal {
    pub(crate) fn output(&self) -> Value {
        let ring = self
            .output
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let bytes = ring.bytes.iter().copied().collect::<Vec<_>>();
        let mut result =
            json!({"output":String::from_utf8_lossy(&bytes),"truncated":ring.truncated});
        if let Some(exit) = self
            .exit
            .borrow()
            .as_ref()
            .filter(|exit| exit.get("error").is_none())
        {
            result["exitStatus"] = exit.clone();
        }
        result
    }

    pub(crate) async fn wait(mut self) -> DaemonResult<Value> {
        let exit = self
            .exit
            .wait_for(|exit| exit.is_some())
            .await
            .map_err(|_| DaemonError::AgentHost(HostErrorCode::TerminalEnded))?;
        let status = exit.as_ref().expect("exit status is present");
        if let Some(error) = status["error"].as_str() {
            Err(DaemonError::remote(error))
        } else {
            Ok(status.clone())
        }
    }

    pub(crate) async fn stop(self) -> DaemonResult<()> {
        if self.exit.borrow().is_none() {
            let _ = self.kill.try_send(());
        }
        self.wait().await.map(|_| ())
    }
}

async fn capture(mut read: impl AsyncRead + Unpin, output: Arc<Mutex<Output>>) {
    let mut chunk = [0u8; 8192];
    while let Ok(n) = read.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        let mut output = output
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        output.bytes.extend(&chunk[..n]);
        if let Some(limit) = output.limit
            && output.bytes.len() > limit
        {
            let discard = output.bytes.len() - limit;
            output.bytes.drain(..discard);
            while output.bytes.front().is_some_and(|byte| byte & 0xc0 == 0x80) {
                output.bytes.pop_front();
            }
            output.truncated = true;
        }
    }
}

async fn wait_for_process(
    child: &mut Child,
    mut kill: mpsc::Receiver<()>,
) -> std::io::Result<ExitStatus> {
    tokio::select! {
        result=child.wait()=>result,
        _=kill.recv()=>{
            terminate_tree(child).await;
            child.wait().await
        }
    }
}

/// Asks the process group to end with `SIGTERM`, as a terminal's user would, so the process can
/// clean up what it started in other groups (Claude Code's background commands run in their own
/// sessions and outlive a group `SIGKILL`). Kills the group if it is still running after the grace.
pub(crate) async fn terminate_tree(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|id| i32::try_from(id).ok()) {
        unsafe { libc::kill(-pid, libc::SIGTERM) };
        if tokio::time::timeout(TERMINATE_GRACE, child.wait())
            .await
            .is_ok()
        {
            return;
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(5), stop_tree(child)).await;
    let _ = child.start_kill();
}

pub(crate) async fn stop_tree(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let _ = crate::process::async_command("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .kill_on_drop(true)
            .output()
            .await;
    }
    let _ = child.start_kill();
}

fn exit_fields(exit: ExitStatus) -> Value {
    #[cfg(unix)]
    use std::os::unix::process::ExitStatusExt;
    #[cfg(unix)]
    let signal = match exit.signal() {
        Some(libc::SIGTERM) => Some("SIGTERM"),
        Some(libc::SIGKILL) => Some("SIGKILL"),
        Some(libc::SIGINT) => Some("SIGINT"),
        Some(libc::SIGPIPE) => Some("SIGPIPE"),
        Some(libc::SIGHUP) => Some("SIGHUP"),
        _ => None,
    };
    #[cfg(windows)]
    let signal: Option<&str> = None;
    json!({"exitCode":exit.code(),"signal":signal})
}

#[cfg(unix)]
fn shell_command(text: &str) -> tokio::process::Command {
    let mut command = crate::process::async_command("bash");
    command.args(["-c", text]);
    command
}

#[cfg(windows)]
fn shell_command(text: &str) -> tokio::process::Command {
    use std::os::windows::process::CommandExt;
    let mut command = crate::process::command("cmd.exe");
    command
        .args(["/D", "/S", "/C"])
        .raw_arg(format!("\"{text}\""));
    command.into()
}

pub(crate) async fn read_text(request: &Value) -> DaemonResult<Value> {
    let path = request["path"]
        .as_str()
        .ok_or_else(|| DaemonError::configuration("ACP file path is required"))?;
    let bytes = tokio::fs::read(path).await?;
    let content = String::from_utf8_lossy(&bytes);
    let line = request["line"].as_u64().unwrap_or_default();
    let limit = request["limit"]
        .as_u64()
        .filter(|limit| *limit > 0)
        .and_then(|limit| usize::try_from(limit).ok());
    if line == 0 && limit.is_none() {
        return Ok(json!({"content":content}));
    }
    let mut segments = content.split('\n').peekable();
    let mut selected = std::iter::from_fn(move || {
        let part = segments.next()?;
        if segments.peek().is_some() {
            Some(part.strip_suffix('\r').unwrap_or(part))
        } else {
            Some(part)
        }
    })
    .skip(usize::try_from(line.saturating_sub(1)).unwrap_or(usize::MAX));
    let result = selected
        .by_ref()
        .take(limit.unwrap_or(usize::MAX))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(json!({"content":result}))
}

pub(crate) async fn write_text(request: &Value) -> DaemonResult<Value> {
    let path = request["path"]
        .as_str()
        .map(Path::new)
        .ok_or_else(|| DaemonError::configuration("ACP file path is required"))?;
    let content = request["content"]
        .as_str()
        .ok_or_else(|| DaemonError::configuration("ACP file text is required"))?;
    if let Some(directory) = path
        .parent()
        .filter(|directory| !directory.as_os_str().is_empty())
    {
        tokio::fs::create_dir_all(directory).await?;
    }
    tokio::fs::write(path, content).await?;
    Ok(json!({}))
}
