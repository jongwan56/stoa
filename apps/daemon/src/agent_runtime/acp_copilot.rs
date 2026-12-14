//! Copilot maps a separate ACP permission option to its Allow All mode.
use serde_json::{Value, json};

pub(super) const AGENT: &str = "https://agentclientprotocol.com/protocol/session-modes#agent";
const PLAN: &str = "https://agentclientprotocol.com/protocol/session-modes#plan";
const AUTOPILOT: &str = "https://agentclientprotocol.com/protocol/session-modes#autopilot";
pub(super) const ALLOW_ALL: &str = "allow-all";
pub(super) const CONFIG: &str = "allow_all";

pub(super) fn normalize(mode: &str) -> &str {
    if mode == AUTOPILOT { AGENT } else { mode }
}

pub(super) fn requests_allow_all(mode: &str) -> bool {
    matches!(mode, ALLOW_ALL | AUTOPILOT)
}

pub(super) fn allow_all(configs: &Value) -> bool {
    configs
        .as_array()
        .into_iter()
        .flatten()
        .any(|option| option["id"] == CONFIG && option["currentValue"] == "on")
}

pub(super) fn modes(mut provided: Vec<Value>) -> Vec<Value> {
    provided.retain(|mode| {
        mode["id"]
            .as_str()
            .is_some_and(|id| !requests_allow_all(id))
    });
    if provided.is_empty() {
        provided.extend([
            json!({"id":AGENT,"label":"Agent","description":"Default agent mode for conversational interactions"}),
            json!({"id":PLAN,"label":"Plan","description":"Plan mode for creating and executing multi-step plans"}),
        ]);
    }
    provided.push(json!({"id":ALLOW_ALL,"label":"Allow All",
        "description":"Automatically approves all Copilot tool, path, and URL requests.",
    }));
    provided
}
