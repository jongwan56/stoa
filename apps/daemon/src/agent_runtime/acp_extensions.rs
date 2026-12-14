//! Capabilities advertised by the ACP agents Stoa supports by name.
use serde_json::{Value, json};
use std::collections::HashSet;
use std::time::Duration;

pub(super) const COMMAND_WAIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Default, Eq, PartialEq)]
pub(crate) enum Vendor {
    #[default]
    Generic,
    Antigravity,
    Copilot,
    Cursor,
    Kimi,
    Kiro,
    Trae,
}

fn version_at_least(identity: Option<&str>, minimum: (u32, u32, u32)) -> bool {
    let Some(identity) = identity else {
        return false;
    };
    identity
        .split(|ch: char| !ch.is_ascii_digit() && ch != '.')
        .find_map(|part| {
            let mut version = part.trim_matches('.').split('.');
            Some((
                version.next()?.parse::<u32>().ok()?,
                version.next()?.parse::<u32>().ok()?,
                version.next()?.parse::<u32>().ok()?,
            ))
        })
        .is_some_and(|version| version >= minimum)
}

impl Vendor {
    pub(super) fn of(id: &str, base: &str) -> Self {
        match (id, base) {
            (_, "copilot") => Self::Copilot,
            (_, "antigravity") => Self::Antigravity,
            ("cursor", _) => Self::Cursor,
            ("kimi", _) => Self::Kimi,
            ("kiro", _) => Self::Kiro,
            ("traecli", _) => Self::Trae,
            _ => Self::Generic,
        }
    }

    pub(super) fn waits_for_commands(self) -> bool {
        matches!(self, Self::Cursor | Self::Kiro | Self::Trae)
    }

    pub(super) fn commands(self, packet: &Value) -> Option<Vec<Value>> {
        if self != Self::Kiro || packet["method"] != "_kiro.dev/commands/available" {
            return None;
        }
        let params = &packet["params"];
        let mut names = HashSet::new();
        Some(["commands","prompts"].iter().flat_map(|key|params[*key].as_array().into_iter().flatten())
            .filter_map(|entry|{
                let name=entry["name"].as_str()?.trim().trim_start_matches('/');
                if name.is_empty()||!names.insert(name) {return None;}
                let skill=entry["serverName"].as_str().is_some_and(|server|server.starts_with("skill:"));
                Some(json!({"name":name,"description":entry["description"].as_str().unwrap_or_default(),
                    "argumentHint":entry["meta"]["hint"].as_str().unwrap_or_default(),
                    "kind":if skill {"skill"}else{"command"},
                }))
            }).collect())
    }

    /// A slash command the agent's CLI runs only in its terminal UI, which its ACP server would
    /// hand the model as words. Antigravity CLI 1.5.21's commands and aliases; the ones `agy acp`
    /// advertises (`/goal`, `/compact`, skills…) and those agy sends to the model are not here.
    pub(super) fn terminal_only(self, name: &str) -> bool {
        self == Self::Antigravity
            && matches!(
                name,
                "add-dir"
                    | "agents"
                    | "artifact"
                    | "branch"
                    | "btw"
                    | "changelog"
                    | "clear"
                    | "codesearch"
                    | "config"
                    | "context"
                    | "copy"
                    | "credits"
                    | "cs"
                    | "diff"
                    | "effort"
                    | "exit"
                    | "feedback"
                    | "fork"
                    | "help"
                    | "hooks"
                    | "keybindings"
                    | "logout"
                    | "mcp"
                    | "model"
                    | "new"
                    | "open"
                    | "permissions"
                    | "plugin"
                    | "projects"
                    | "quit"
                    | "quota"
                    | "record"
                    | "remote-control"
                    | "rename"
                    | "resume"
                    | "rewind"
                    | "search"
                    | "settings"
                    | "skills"
                    | "statusline"
                    | "tasks"
                    | "thinking"
                    | "title"
                    | "undo"
                    | "usage"
                    | "voice"
            )
    }

    pub(super) fn feature(self, option: &Value) -> bool {
        match self {
            Self::Copilot => option["id"] == "agent",
            Self::Cursor => option["id"] == "fast",
            _ => true,
        }
    }

    /// Whether this ACP agent supports forking at a specific assistant message via
    /// `_meta.jetbrains.air.fork`, given its `initialize` response.
    pub(super) fn supports_fork_at_turn(self, init: &Value) -> bool {
        self == Self::Antigravity
            && version_at_least(init["agentInfo"]["version"].as_str(), (1, 5, 28))
    }

    /// Vendor extension `_meta` payload to fork after the turn containing `message_id`.
    pub(super) fn fork_point_meta(self, message_id: &str) -> Option<Value> {
        (self == Self::Antigravity).then(|| {
            json!({
                "jetbrains": {
                    "air": {
                        "fork": {
                            "messageId": message_id,
                        }
                    }
                }
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_antigravity_names_terminal_only_commands() {
        assert!(Vendor::Antigravity.terminal_only("rewind"));
        assert!(Vendor::Antigravity.terminal_only("undo"));
        assert!(!Vendor::Antigravity.terminal_only("compact"));
        assert!(!Vendor::Antigravity.terminal_only("goal"));
        assert!(!Vendor::Generic.terminal_only("rewind"));
    }

    #[test]
    fn antigravity_1_5_28_supports_per_turn_fork_meta() {
        let supported = json!({"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.28"}});
        let newer = json!({"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.29"}});
        let older = json!({"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.27"}});
        assert!(Vendor::Antigravity.supports_fork_at_turn(&supported));
        assert!(Vendor::Antigravity.supports_fork_at_turn(&newer));
        assert!(!Vendor::Antigravity.supports_fork_at_turn(&older));
        assert!(!Vendor::Antigravity.supports_fork_at_turn(&json!({})));
        assert!(!Vendor::Generic.supports_fork_at_turn(&newer));
        assert_eq!(
            Vendor::Antigravity.fork_point_meta("step-1"),
            Some(json!({"jetbrains":{"air":{"fork":{"messageId":"step-1"}}}})),
        );
        assert_eq!(Vendor::Generic.fork_point_meta("step-1"), None);
    }
}
