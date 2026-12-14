//! The Daemon's side of the Terminal Host: starting it when no service manager does and
//! connecting to it. The Daemon's Terminals follow it through `crate::terminal`.
use std::{collections::HashSet, path::Path};

use stoa_domain::{DaemonId, PaneId};

#[cfg(windows)]
use super::wire::pipe_name;
#[cfg(unix)]
use super::wire::socket_path;
use super::wire::{PROTOCOL, Request, Response};
pub use crate::host_endpoint::AsyncReadWrite;
use crate::{
    error::{DaemonError, DaemonResult},
    host_endpoint::HostEndpoint,
    local_wire,
    resources::FileDescriptorUsage,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TerminalHostStatus {
    pub foreground_commands: bool,
    pub file_descriptors: Option<FileDescriptorUsage>,
    pub sessions: usize,
    pub exited_sessions: usize,
    running_panes: Option<HashSet<PaneId>>,
    pub version: String,
    pub generation: u16,
}

/// The Terminal Host's endpoint, named by its wire.
const ENDPOINT: HostEndpoint = HostEndpoint {
    name: "Terminal Host",
    command: "terminal-host",
    #[cfg(unix)]
    socket: socket_path,
    #[cfg(windows)]
    pipe,
};

/// The Terminal Host's pipe, which one Terminal Host per Daemon names by the Daemon alone.
#[cfg(windows)]
fn pipe(_state_dir: &Path, daemon_id: DaemonId) -> String {
    pipe_name(daemon_id)
}

pub async fn ensure_running(
    state_dir: &Path,
    daemon_id: DaemonId,
    terminal_binary: Option<&Path>,
    allow_fallback_spawn: bool,
) -> DaemonResult<()> {
    ENDPOINT
        .ensure_running(state_dir, daemon_id, terminal_binary, allow_fallback_spawn)
        .await
}

/// A connection to a Host of `COMPATIBLE_GENERATION` or newer, the only ones this Daemon uses.
pub async fn connect(
    state_dir: &Path,
    daemon_id: DaemonId,
) -> DaemonResult<Box<dyn AsyncReadWrite>> {
    let (stream, status) = connect_with_status(state_dir, daemon_id, false).await?;
    require_compatible(&status)?;
    Ok(stream)
}

/// What the running Host reports about itself, whatever its generation, so an outdated one can
/// still be reported and replaced.
pub async fn status(state_dir: &Path, daemon_id: DaemonId) -> DaemonResult<TerminalHostStatus> {
    let (_, status) = connect_with_status(state_dir, daemon_id, false).await?;
    Ok(status)
}

/// Every PTY the Host runs, by Pane ID.
pub(crate) async fn running_panes(
    state_dir: &Path,
    daemon_id: DaemonId,
) -> DaemonResult<HashSet<PaneId>> {
    let (_, status) = connect_with_status(state_dir, daemon_id, true).await?;
    require_compatible(&status)?;
    status
        .running_panes
        .ok_or_else(|| DaemonError::configuration("Terminal Host did not list its PTYs"))
}

fn require_compatible(status: &TerminalHostStatus) -> DaemonResult<()> {
    if status.generation < super::COMPATIBLE_GENERATION {
        return Err(DaemonError::configuration(format!(
            "Terminal Host generation {} is older than this Daemon uses ({}); restart it with \
             `stoa daemon restart --terminal-host`, which ends its Terminals",
            status.generation,
            super::COMPATIBLE_GENERATION
        )));
    }
    Ok(())
}

async fn connect_with_status(
    state_dir: &Path,
    daemon_id: DaemonId,
    list_running_panes: bool,
) -> DaemonResult<(Box<dyn AsyncReadWrite>, TerminalHostStatus)> {
    let mut stream = ENDPOINT.connect(state_dir, daemon_id).await?;
    local_wire::write(
        &mut stream,
        &Request::Hello {
            protocol: PROTOCOL,
            list_running_panes,
        },
    )
    .await?;
    match local_wire::read(&mut stream).await? {
        Response::Welcome {
            protocol: PROTOCOL,
            foreground_commands,
            file_descriptors,
            sessions,
            exited_sessions,
            running_panes,
            version,
            generation,
        } => Ok((
            stream,
            TerminalHostStatus {
                foreground_commands,
                file_descriptors,
                sessions,
                exited_sessions,
                running_panes,
                version,
                generation,
            },
        )),
        Response::Error { message } => Err(DaemonError::configuration(message)),
        _ => Err(DaemonError::configuration(
            "Terminal Host did not send welcome",
        )),
    }
}
