use serde::{Deserialize, Serialize};
use stoa_domain::DaemonId;

pub const AGENT_DIRECT_PORT: u16 = 57325;
pub const AGENT_DIRECT_LEASE_SECONDS: u64 = 90;

/// A one-use owner-authorized lease for the selected Host, never placed in a URL.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentDirectRoute {
    pub daemon_id: DaemonId,
    pub port: u16,
    pub ticket: String,
    pub expires_at: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentDirectAuth {
    Authorize { ticket: String },
    Authorized { expires_at: u64 },
}
