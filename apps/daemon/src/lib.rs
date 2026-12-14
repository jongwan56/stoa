// Tests may build commands directly; production code goes through crate::process.
#![cfg_attr(test, expect(clippy::disallowed_methods))]

/// Release version of the Daemon, derived from `STOA_RELEASE_VERSION` at build time
/// (falling back to Cargo's workspace version for local development builds).
pub const DAEMON_VERSION: &str = env!("STOA_DAEMON_VERSION");
/// HTTP and WebSocket `User-Agent` header sent by the Daemon.
pub const USER_AGENT: &str = concat!("stoa/", env!("STOA_DAEMON_VERSION"));

pub mod agent;
mod agent_attachments;
pub mod agent_command;
mod agent_direct;
#[cfg(any(test, feature = "test-support"))]
mod agent_fixture;
pub mod agent_host;
mod agent_queue;
pub mod agent_runtime;
mod agent_sealed;
mod agent_wire;
mod api;
mod browser;
mod caller_pid;
mod cli_path;
pub mod config;
pub mod control;
mod db;
mod direct;
pub mod e2e;
pub mod env;
pub mod error;
mod file_download;
mod files;
mod git;
#[cfg(target_os = "macos")]
mod host_bundle;
mod host_endpoint;
#[cfg(test)]
mod host_fingerprint;
pub mod host_upgrade;
mod hosted;
pub mod install;
mod ipc;
pub mod jobs;
mod local_wire;
mod login_path;
mod metadata;
mod native_provider_process;
mod native_stdio;
mod power;
mod preview_state;
mod process;
mod provider_rpc;
mod reconcile_guard;
mod relay;
mod resources;
pub mod runtime;
mod service;
pub mod telemetry;
mod terminal;
pub mod terminal_host;
pub mod try_out;
pub mod update;
mod web_bundle;
mod webrtc;
#[cfg(test)]
mod wire_fixtures;
