//! Central environment variable access for the Daemon, CLI and local Hosts.
//!
//! Direct `std::env::var` / `std::env::var_os` calls outside this module are disallowed by
//! `apps/daemon/clippy.toml` so every runtime input has one declared definition.
use std::{ffi::OsString, path::PathBuf, time::Duration};

#[expect(clippy::disallowed_methods)]
fn var(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

#[expect(clippy::disallowed_methods)]
fn var_os(name: &str) -> Option<OsString> {
    std::env::var_os(name)
}

/// Optional explicit Daemon root directory used by development Daemons and local tools.
pub fn daemon_root() -> Option<PathBuf> {
    var_os("STOA_DAEMON_ROOT").map(PathBuf::from)
}

/// Raw `STOA_DAEMON_ROOT` value forwarded into spawned Terminal shells.
pub fn daemon_root_os() -> Option<OsString> {
    var_os("STOA_DAEMON_ROOT")
}

/// Raw `STOA_DAEMON_CLI` value forwarded into spawned Terminal shells.
pub fn daemon_cli_os() -> Option<OsString> {
    var_os("STOA_DAEMON_CLI")
}

/// The zsh startup directory (`ZDOTDIR`) a Terminal's zsh would read without Stoa's.
pub fn zdotdir() -> Option<OsString> {
    var_os("ZDOTDIR")
}

/// Current Stoa terminal Pane ID (`STOA_PANE_ID`), if running inside a Stoa Terminal.
pub fn pane_id() -> Option<String> {
    var("STOA_PANE_ID")
}

/// Development-only handover delay (`STOA_DEV_AGENT_HOST_HANDOVER_DELAY_MS`).
pub fn dev_agent_host_handover_delay() -> Duration {
    var("STOA_DEV_AGENT_HOST_HANDOVER_DELAY_MS")
        .and_then(|value| value.parse().ok())
        .map_or(Duration::ZERO, Duration::from_millis)
}

/// Development-only replacement Agent Host binary (`STOA_DEV_AGENT_HOST_BINARY`).
pub fn dev_agent_host_binary() -> Option<PathBuf> {
    var_os("STOA_DEV_AGENT_HOST_BINARY").map(PathBuf::from)
}

/// Process `PATH` environment variable.
pub fn path() -> Option<OsString> {
    var_os("PATH")
}

/// Calling shell's logical `PWD` path, if present.
pub fn pwd() -> Option<PathBuf> {
    var_os("PWD").map(PathBuf::from)
}

/// Hostname from standard OS environment variables (`HOSTNAME` / `COMPUTERNAME`).
pub fn env_hostname() -> Option<String> {
    var("HOSTNAME")
        .or_else(|| var("COMPUTERNAME"))
        .filter(|value| !value.trim().is_empty())
}

/// Current Unix user name (`USER`), if set.
#[cfg(target_os = "linux")]
pub fn unix_user() -> Option<String> {
    var("USER")
}

/// Current Windows user name (`USERNAME`), if set and non-empty.
#[cfg(windows)]
pub fn windows_username() -> Option<String> {
    var("USERNAME").filter(|value| !value.is_empty())
}

/// Current Windows domain (`USERDOMAIN`), if set and non-empty.
#[cfg(windows)]
pub fn windows_userdomain() -> Option<String> {
    var("USERDOMAIN").filter(|value| !value.is_empty())
}

/// Whether this process runs in an SSH session (`SSH_CONNECTION` or `SSH_TTY`), where macOS does
/// not let a program use a locked login keychain.
pub fn ssh_session() -> bool {
    var_os("SSH_CONNECTION").is_some() || var_os("SSH_TTY").is_some()
}

/// Whether a Linux desktop display server is advertised (`DISPLAY` or `WAYLAND_DISPLAY`).
pub fn has_linux_display() -> bool {
    var_os("DISPLAY").is_some() || var_os("WAYLAND_DISPLAY").is_some()
}

/// Comma-separated native provider allowlist for live provider tests (`STOA_TEST_NATIVE_PROVIDERS`).
#[cfg(any(test, feature = "test-support"))]
pub fn test_native_providers() -> Option<String> {
    var("STOA_TEST_NATIVE_PROVIDERS")
}
