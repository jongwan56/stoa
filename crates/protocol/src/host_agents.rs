use serde::{Deserialize, Serialize};
use stoa_domain::DaemonId;

/// One agent of a Host's provider registry.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostAgent {
    /// The Host provider ID, which an Agent Pane names as its provider.
    pub id: String,
    pub label: String,
    /// Present on an explicit version check or update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<HostCli>,
    pub enabled: bool,
    /// Whether the agent can launch on the Host: the Host's own launch check under the Host's PATH.
    pub available: bool,
    /// A user-defined ACP agent, the only kind that can be removed.
    #[serde(default)]
    pub custom: bool,
    /// A user-defined agent's launch command.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub command: Vec<String>,
    /// Why the launch check itself failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The Host sentence `error` is, which each device renders in its own language: the
    /// inventory reaches every device of the Host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_text: Option<crate::AgentText>,
}

/// The executable and release the person saw before choosing to update.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostCli {
    pub path: String,
    pub installed: Option<String>,
    pub latest: Option<String>,
    pub updater: Option<String>,
    pub outdated: bool,
}

/// The agents a Host can run, in its the Host registry's order.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostAgentInventory {
    pub agents: Vec<HostAgent>,
    /// Why the user's login shell PATH could not be read; agents were looked up with the Host's
    /// inherited PATH instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_path_error: Option<String>,
    /// How the Host names Workspaces, Tabs and Panes.
    pub titles: HostTitles,
}

/// The Host's Titles setting: whether it generates titles and descriptions, and with which of
/// its agents, model and effort. Stoa's own setting, kept in the Daemon's state.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostTitles {
    pub enabled: bool,
    /// The Host provider ID: `codex` or `claude`.
    pub agent: String,
    /// The agent's model ID; `None` uses the agent's default model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The model's reasoning effort ID; `None` uses the model's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// A Host names nothing until a person turns titles on, then with Codex at low effort unless they
/// choose otherwise.
impl Default for HostTitles {
    fn default() -> Self {
        Self {
            enabled: false,
            agent: "codex".into(),
            model: None,
            effort: Some("low".into()),
        }
    }
}

/// The last agents one Daemon reported.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonHostAgents {
    pub daemon_id: DaemonId,
    pub inventory: HostAgentInventory,
}

/// A change to a Host's agents from Stoa's settings.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostAgentsAction {
    /// Reads the Host's PATH again and checks every agent.
    Refresh,
    UpdateCli {
        id: String,
        expected: HostCli,
    },
    SetEnabled {
        id: String,
        enabled: bool,
    },
    /// Adds an ACP agent Stoa does not know: its name and launch command.
    AddCustom {
        label: String,
        command: Vec<String>,
    },
    /// Removes a user-defined agent.
    Remove {
        id: String,
    },
    /// Changes the Host's Titles setting.
    SetTitles {
        titles: HostTitles,
    },
}
