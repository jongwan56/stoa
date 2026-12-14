//! The Terminal Host, a process of its own that keeps each Pane's PTY and shell across Daemon
//! restarts and upgrades.
//!
//! - `wire`: the frames both sides exchange over the Host socket.
//! - `server` and `workloads`: the Host process itself, the only code that runs inside it.
//! - `client`: the Daemon's side, which starts and connects to the Host.
mod client;
mod server;
#[cfg(unix)]
pub(crate) mod shell;
mod wire;
mod workloads;

pub(crate) use client::running_panes;
pub use client::{AsyncReadWrite, TerminalHostStatus, connect, ensure_running, status};
pub use server::run;
#[cfg(all(unix, any(test, feature = "test-support")))]
pub(crate) use server::run_unix;
#[cfg(windows)]
pub use wire::pipe_name;
#[cfg(unix)]
pub use wire::socket_path;
pub use wire::{Event, PROTOCOL, Request, Response, SessionInfo};

/// Behavior generation of the Terminal Host. Bump it with Host-side changes; the Daemon reports
/// an older running Host as deferred because replacing it ends every PTY. `host_fingerprint`
/// fails when Host-side inputs change while this stays the recorded value.
pub const GENERATION: u16 = 7;

/// Oldest Terminal Host generation the Daemon works with. An older running Host keeps its PTYs
/// but serves nothing until it is replaced (`stoa daemon restart --terminal-host`), which ends
/// them; raise this only when the Daemon can no longer speak to older Hosts.
pub const COMPATIBLE_GENERATION: u16 = 7;
