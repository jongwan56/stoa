//! The Terminal Host's local wire: the frames a Daemon and the Host exchange over the Host
//! socket, and where that socket is.
#[cfg(unix)]
use std::path::Path;
use std::{collections::HashSet, path::PathBuf};

use serde::{Deserialize, Serialize};
#[cfg(windows)]
use stoa_domain::DaemonId;
use stoa_domain::PaneId;
use uuid::Uuid;

use crate::resources::FileDescriptorUsage;

pub const PROTOCOL: u16 = 1;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Request {
    RecoveryContexts {
        pane_ids: Vec<PaneId>,
    },
    IdentityWorkloads,
    ForegroundCommands,
    Hello {
        protocol: u16,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        list_running_panes: bool,
    },
    Ensure {
        pane_id: PaneId,
        source_pane_id: Option<PaneId>,
        fallback_cwd: Option<PathBuf>,
        rows: u16,
        cols: u16,
    },
    Close {
        pane_id: PaneId,
    },
    Reconcile {
        pane_ids: Vec<PaneId>,
    },
    Input {
        pane_id: PaneId,
        generation_id: Uuid,
        operation_id: Uuid,
        payload: Vec<u8>,
    },
    Resize {
        pane_id: PaneId,
        generation_id: Uuid,
        rows: u16,
        cols: u16,
    },
    Stream {
        pane_id: PaneId,
        generation_id: Uuid,
        after: u64,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Response {
    RecoveryContexts {
        contexts: std::collections::BTreeMap<PaneId, String>,
    },
    IdentityWorkloads {
        workloads: std::collections::BTreeMap<PaneId, Vec<String>>,
    },
    ForegroundCommands {
        commands: std::collections::BTreeMap<PaneId, String>,
    },
    Welcome {
        protocol: u16,
        /// Whether the platform lets the Host tell each PTY's foreground command.
        foreground_commands: bool,
        /// The Host's file descriptors, where the platform reports them.
        file_descriptors: Option<FileDescriptorUsage>,
        sessions: usize,
        exited_sessions: usize,
        /// Every running PTY by Pane ID, when the Hello asked for it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        running_panes: Option<HashSet<PaneId>>,
        version: String,
        generation: u16,
    },
    Ensured {
        info: SessionInfo,
    },
    Ok,
    Streaming {
        oldest: u64,
        current: u64,
    },
    /// Followed immediately by exactly `length` PTY bytes on this stream.
    OutputBytes {
        sequence: u64,
        length: usize,
    },
    Event {
        event: Event,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub pane_id: PaneId,
    pub generation_id: Uuid,
    pub current_sequence: u64,
    pub oldest_sequence: u64,
    pub cwd: PathBuf,
    pub rows: u16,
    pub cols: u16,
    pub exited: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Output {
        pane_id: PaneId,
        generation_id: Uuid,
        sequence: u64,
        payload: Vec<u8>,
    },
    Exit {
        pane_id: PaneId,
        generation_id: Uuid,
        sequence: u64,
        code: Option<u32>,
    },
}

impl Event {
    pub fn sequence(&self) -> u64 {
        match self {
            Self::Output { sequence, .. } | Self::Exit { sequence, .. } => *sequence,
        }
    }
}

#[cfg(unix)]
pub fn socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join("terminal-host.sock")
}

#[cfg(windows)]
pub fn pipe_name(daemon_id: DaemonId) -> String {
    format!(r"\\.\pipe\stoa-terminal-host-{daemon_id}")
}
