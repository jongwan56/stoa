use serde::{Deserialize, Serialize};
use stoa_domain::PaneId;

/// The longest query a conversation search takes, in characters.
pub const AGENT_SEARCH_QUERY_MAX_CHARS: usize = 200;

/// `POST /api/daemons/{id}/agent-search`: the words to look for in the Host's open Agent
/// conversations.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct AgentSearchRequest {
    pub query: String,
}

/// What a Host found: each Agent Pane whose conversation holds a word of the query.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchResult {
    pub panes: Vec<AgentSearchPane>,
    /// The agent sessions, open or closed, whose kept requests and final answers hold a word of
    /// the query. A Daemon that keeps none sends none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sessions: Vec<AgentSearchSession>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchSession {
    pub provider: String,
    /// The session's ID in its agent's own records.
    pub session_id: String,
    pub excerpts: Vec<String>,
}

/// An agent session by its agent and its ID in that agent's own records.
#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionRef {
    pub provider: String,
    pub session_id: String,
}

/// `POST /api/closed-items/search`: the words to look for in the conversations of closed items.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ClosedItemSearchRequest {
    pub query: String,
    pub daemon_ids: Vec<stoa_domain::DaemonId>,
}

/// The closed items whose agent conversations hold a word of the query.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClosedItemSearchResult {
    pub items: Vec<ClosedItemExcerpts>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClosedItemExcerpts {
    /// The closed item's ID.
    pub id: String,
    pub excerpts: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentSearchPane {
    pub pane_id: PaneId,
    /// The stretches of the user's requests and the agent's final answers the words were found
    /// in, newest first.
    pub excerpts: Vec<String>,
}
