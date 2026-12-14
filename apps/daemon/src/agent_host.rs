//! The Agent Process Host, a process of its own that outlives Daemon restarts and upgrades.
//!
//! - `wire`: the frames both sides exchange over the Host socket.
//! - `server` and `acp_terminals`: the Host process itself, owning CLI subprocesses, raw stdio
//!   replay and ACP child terminals.
//! - `client` and `process_client`: the Daemon's side, speaking to a Host of
//!   `COMPATIBLE_GENERATION` or newer.
pub(crate) mod acp_terminals;
mod client;
#[cfg(all(unix, any(test, feature = "test-support")))]
mod fixture;
pub(crate) mod process_client;
mod server;
pub(crate) mod wire;

pub(crate) use client::{ExitReason, exit_error, inventory};
pub use client::{
    HostStatus, busy_panes, close, ensure_running, list, listening, session_not_running, status,
    update_required,
};
#[cfg(all(test, unix))]
pub(crate) use fixture::serve_fixture_at;
#[cfg(all(unix, any(test, feature = "test-support")))]
pub(crate) use fixture::{fixture_at, serve_fixture};
pub use server::run;
#[cfg(all(test, unix))]
pub(crate) use server::serve_thin;
#[cfg(all(unix, any(test, feature = "test-support")))]
pub(crate) use server::serve_thin_at;
pub use wire::{
    HostedPane, PROTOCOL, RawEvent, SessionEnvironment, TempFileSpec, ThinChildState,
    ThinSessionState,
};

/// Generation of the Agent Host's implementation. When Host-side behavior changes, the
/// Daemon starts new sessions in the new generation and can move released sessions into it.
/// The fingerprint test guards the implementation inputs for each generation.
pub const GENERATION: u16 = 113;

/// Oldest Agent Host generation the Daemon is allowed to attach to.
pub const COMPATIBLE_GENERATION: u16 = 112;
