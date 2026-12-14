//! The Agent Host's local wire: the frames a Daemon and the Host exchange over the Host socket,
//! and where that socket is.
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(any(windows, test))]
use stoa_domain::DaemonId;
use stoa_domain::PaneId;
use stoa_protocol::AgentBackgroundTask;
use uuid::Uuid;

pub const PROTOCOL: u16 = 1;

/// Why the Host refused a request or a child stopped, which the Daemon decides by and words in the
/// language of whoever sees it.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostErrorCode {
    /// The Host runs no session of the Pane.
    SessionNotRunning,
    /// The Pane's agent process, or the one a request names, has ended.
    ProcessEnded,
    /// Writing to the agent's input did not finish in time.
    InputTimedOut,
    /// The agent's input was closed before the write.
    InputClosed,
    /// The task writing to the agent's input ended, ending the child.
    InputTaskEnded,
    /// No ACP terminal of that ID.
    TerminalNotFound,
    /// The ACP terminal ended before it reported its exit.
    TerminalEnded,
}

impl HostErrorCode {
    /// The sentence for this code in the language of the work in progress.
    pub fn text(self) -> String {
        match self {
            Self::SessionNotRunning => stoa_text::text!("daemon.agentHost.sessionNotRunning"),
            Self::ProcessEnded => stoa_text::text!("daemon.agent.processEnded"),
            Self::InputTimedOut => stoa_text::text!("daemon.agent.inputTimedOut"),
            Self::InputClosed => stoa_text::text!("daemon.agentHost.inputClosed"),
            Self::InputTaskEnded => stoa_text::text!("daemon.agentHost.inputTaskEnded"),
            Self::TerminalNotFound => stoa_text::text!("daemon.agentHost.terminalNotFound"),
            Self::TerminalEnded => stoa_text::text!("daemon.agentHost.terminalEnded"),
        }
    }
}

/// A code this Daemon knows, or none: a newer Host may send one it does not, whose message then
/// stands for it.
fn known_code<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<HostErrorCode>, D::Error> {
    Ok(Option::<Value>::deserialize(deserializer)?
        .and_then(|code| serde_json::from_value(code).ok()))
}

/// One raw stdio or lifecycle event recorded by the thin Agent Process Host for a child process.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RawEvent {
    /// A JSON frame written by the Daemon to the child's stdin.
    Out { frame: Value },
    /// A JSON frame read from the child's stdout.
    In { frame: Value },
    /// A stdout line that exceeded the child's frame limit.
    Oversized { head: String },
    /// A stdout line that could not be parsed as JSON.
    Malformed { error: String },
    /// The child process exited.
    Exit(ChildExit),
    /// An ACP terminal subprocess in this Pane exited or changed.
    TerminalsChanged,
}

/// A temporary configuration file written and owned by the thin Host for the lifetime of one child
/// process (e.g. Claude's `--mcp-config` / `--settings` files).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempFileSpec {
    pub path: PathBuf,
    pub content: Value,
}

/// How a child process ended, as the Host saw it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    /// What ended the child's output, in words, when reading it failed or the Host ended it.
    pub error: Option<String>,
    /// What `error` says, when the Host itself ended the child.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "known_code"
    )]
    pub reason: Option<HostErrorCode>,
    /// The end of what the child wrote to stderr, in its own words: why it ended, when it said
    /// so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stderr: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinChildState {
    pub process_id: Uuid,
    pub pid: Option<u32>,
    pub running: bool,
    pub oldest_seq: u64,
    pub current_seq: u64,
    pub bootstrap_end_seq: u64,
    pub checkpoint_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<ChildExit>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinSessionState {
    pub pane_id: PaneId,
    pub provider: String,
    pub session_id: String,
    pub cwd: PathBuf,
    #[serde(default)]
    pub settings: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<SessionEnvironment>,
    #[serde(default)]
    pub vendor_meta: Value,
    #[serde(default)]
    pub busy: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child: Option<ThinChildState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub terminals: Vec<AgentBackgroundTask>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Request {
    Hello {
        protocol: u16,
    },
    /// The Panes this Host runs, so a Daemon can close the ones it no longer wants.
    List,
    /// The Panes whose provider is working, for a Daemon deciding whether to replace this Host.
    Activity,
    /// Close a Pane's session and end its child processes.
    Close {
        pane_id: PaneId,
    },
    /// Registers a Pane session in the thin Host without starting a child process yet.
    OpenThinSession {
        pane_id: PaneId,
        provider: String,
        session_id: String,
        cwd: PathBuf,
        #[serde(default)]
        settings: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        env: Option<SessionEnvironment>,
        #[serde(default)]
        vendor_meta: Value,
    },
    /// Reads the state of an existing thin session so a restarted Daemon can reattach.
    AttachThinSession {
        pane_id: PaneId,
    },
    /// Updates opaque metadata, activity flag, or raw-log trim checkpoints for a thin session.
    UpdateThinMeta {
        pane_id: PaneId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        settings: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vendor_meta: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        busy: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        process_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bootstrap_end_seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        checkpoint_seq: Option<u64>,
    },
    /// Spawns a provider CLI subprocess owned by the thin Host for `pane_id`.
    SpawnChild {
        pane_id: PaneId,
        executable: PathBuf,
        args: Vec<String>,
        cwd: PathBuf,
        env: SessionEnvironment,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        temp_files: Vec<TempFileSpec>,
        frame_limit: usize,
    },
    /// Writes one JSON-line frame to a running child's stdin and optionally records it in the raw log.
    WriteChild {
        pane_id: PaneId,
        process_id: Uuid,
        frame: Value,
        #[serde(default = "default_true")]
        record_out: bool,
    },
    /// Closes the child's stdin pipe gracefully.
    EndChildInput {
        pane_id: PaneId,
        process_id: Uuid,
    },
    /// Stops the child process (releasing it while keeping the Pane session registered).
    StopChild {
        pane_id: PaneId,
        process_id: Uuid,
        #[serde(default)]
        force: bool,
        #[serde(default = "default_drain_grace_ms")]
        drain_grace_ms: u64,
    },
    /// Replays retained raw frames after `after` and continues streaming live frames.
    StreamRaw {
        pane_id: PaneId,
        process_id: Uuid,
        after: u64,
    },
    /// ACP terminal subprocesses owned by the thin Host for `pane_id`.
    TerminalCreate {
        pane_id: PaneId,
        request: Value,
        cwd: String,
        env: SessionEnvironment,
    },
    TerminalOutput {
        pane_id: PaneId,
        terminal_id: String,
    },
    TerminalWait {
        pane_id: PaneId,
        terminal_id: String,
    },
    TerminalKill {
        pane_id: PaneId,
        terminal_id: String,
    },
    TerminalRelease {
        pane_id: PaneId,
        terminal_id: String,
    },
    TerminalList {
        pane_id: PaneId,
    },
    TerminalShutdown {
        pane_id: PaneId,
    },
}

const fn default_true() -> bool {
    true
}

const fn default_drain_grace_ms() -> u64 {
    2000
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Response {
    Welcome {
        protocol: u16,
        version: String,
        generation: u16,
    },
    Ok,
    Value {
        value: Value,
    },
    Error {
        /// The refusal in words: all there is without `code`, and what stands for a code the Daemon
        /// does not know.
        message: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "known_code"
        )]
        code: Option<HostErrorCode>,
    },
    ThinSession {
        state: Box<ThinSessionState>,
    },
    ChildSpawned {
        process_id: Uuid,
        pid: Option<u32>,
    },
    RawStreaming {
        oldest: u64,
        current: u64,
        running: bool,
    },
    RawFrame {
        sequence: u64,
        event: RawEvent,
        /// When the Host recorded the frame.
        timestamp: String,
    },
}

/// A shell environment, which may hold secrets: it stays in memory, between the Agent Host and
/// the Daemon, and its `Debug` names no variable or value.
#[derive(Clone, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SessionEnvironment(pub crate::agent::ShellEnvironment);

impl std::fmt::Debug for SessionEnvironment {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "SessionEnvironment({} variables)", self.0.len())
    }
}

/// A provider session the running Agent Host keeps for a Pane.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostedPane {
    pub pane_id: PaneId,
    pub provider: String,
    pub session_id: String,
    /// Live child process IDs owned by this Pane's provider session (agent process and any
    /// Host-owned ACP terminals). Empty for a released session.
    pub pids: Vec<u32>,
}

#[cfg(unix)]
pub(super) fn socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join("agent-host.sock")
}

/// The pipe of Daemon `daemon_id`'s Agent Host that listens in `endpoint`, as a Unix Host listens
/// on `agent-host.sock` there. The Host in the state directory keeps the name it always had, so one
/// that runs on while its Daemon is upgraded stays reachable; a Host in a slot directory of its own
/// (`agent-host-secondary`, `agent-host-<n>`) is named after that directory.
#[cfg(any(windows, test))]
pub(super) fn pipe_name(endpoint: &Path, daemon_id: DaemonId) -> String {
    let slot = endpoint
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            *name == "agent-host-secondary"
                || name
                    .strip_prefix("agent-host-")
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        });
    match slot {
        Some(slot) => format!(r"\\.\pipe\stoa-{slot}-{daemon_id}"),
        None => format!(r"\\.\pipe\stoa-agent-host-{daemon_id}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every Agent Host slot has a pipe of its own; the first keeps the name Hosts have always
    /// listened on, which a Host already running when the Daemon is upgraded still uses.
    #[test]
    fn each_agent_host_slot_listens_on_a_pipe_of_its_own() {
        let daemon_id: DaemonId = "019c0000-0000-7000-8000-000000000000".parse().unwrap();
        let paths =
            crate::config::Paths::from_root(std::env::temp_dir().join("stoa-pipes")).unwrap();
        let names = (0..crate::config::AGENT_HOST_SLOTS)
            .map(|slot| pipe_name(&paths.agent_slot_endpoint(slot), daemon_id))
            .collect::<Vec<_>>();
        assert_eq!(
            names,
            [
                r"\\.\pipe\stoa-agent-host-019c0000-0000-7000-8000-000000000000",
                r"\\.\pipe\stoa-agent-host-secondary-019c0000-0000-7000-8000-000000000000",
                r"\\.\pipe\stoa-agent-host-2-019c0000-0000-7000-8000-000000000000",
                r"\\.\pipe\stoa-agent-host-3-019c0000-0000-7000-8000-000000000000",
            ]
        );
        // The pipe name proper holds no backslash and the whole name fits Windows' 256 characters.
        for name in &names {
            let proper = name.strip_prefix(r"\\.\pipe\").unwrap();
            assert!(!proper.contains('\\') && name.len() <= 256, "{name}");
        }
        // Only a slot directory names a pipe; any other state directory is the first slot's.
        for state in ["state", "agent-host", "agent-host-", "agent-host-x"] {
            assert_eq!(
                pipe_name(&std::env::temp_dir().join(state), daemon_id),
                names[0]
            );
        }
    }
}
