//! Control connection messages by connection: `client` for Web clients and `daemon` for Daemons,
//! with `http` for the other HTTP request and response bodies. This module holds what both control
//! connections share.
use serde::{Deserialize, Serialize};
use stoa_domain::PaneId;

mod client;
mod daemon;
mod http;

pub use client::*;
pub use daemon::*;
pub use http::*;

pub const PROTOCOL_MAJOR: u16 = 4;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct VersionRange {
    pub minimum: u16,
    pub maximum: u16,
}

impl Default for VersionRange {
    fn default() -> Self {
        Self {
            minimum: PROTOCOL_MAJOR,
            maximum: PROTOCOL_MAJOR,
        }
    }
}

/// The longest executable name a Terminal command carries.
pub const TERMINAL_COMMAND_MAX_CHARS: usize = 64;

/// The executable a Terminal Pane runs in its foreground instead of its shell. Only the name is
/// shared, never arguments or environment.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TerminalCommand {
    pub pane_id: PaneId,
    pub command: String,
}

/// The longest working directory a Terminal directory carries.
pub const TERMINAL_DIRECTORY_MAX_CHARS: usize = 4096;

/// The working directory of a Terminal Pane's shell, with the Host user's home directory written
/// as `~`, the way shell prompts show it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TerminalDirectory {
    pub pane_id: PaneId,
    pub directory: String,
}
