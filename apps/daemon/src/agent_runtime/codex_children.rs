//! Child threads announced by Codex's cooperation tools and thread notifications.
use serde_json::{Value, json};

pub(super) fn updates(frame: &Value, parent: &str, root: &str) -> Vec<(String, Value)> {
    if frame["method"] == "thread/started" {
        let thread = &frame["params"]["thread"];
        let Some(id) = thread["id"].as_str().filter(|id| *id != root) else {
            return Vec::new();
        };
        if thread["parentThreadId"] != parent {
            return Vec::new();
        }
        let mut patch = json!({"parentSubagentId":if parent == root { None } else {Some(parent)}});
        for (native, display) in [
            ("agentNickname", "title"),
            ("agentRole", "description"),
            ("cwd", "cwd"),
        ] {
            if let Some(field) = thread.get(native).filter(|field| field.is_string()) {
                patch[display] = field.clone();
            }
        }
        return vec![(id.into(), patch)];
    }
    if !matches!(
        frame["method"].as_str(),
        Some("item/started" | "item/completed")
    ) {
        return Vec::new();
    }
    item_updates(&frame["params"]["item"], parent, root)
}

pub(super) fn item_updates(item: &Value, parent: &str, root: &str) -> Vec<(String, Value)> {
    let parent_id = (parent != root).then_some(parent);
    match item["type"].as_str() {
        Some("collabAgentToolCall") => {
            let mut ids = item["receiverThreadIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            if let Some(states) = item["agentsStates"].as_object() {
                for key in states.keys() {
                    if !ids.contains(&key.as_str()) {
                        ids.push(key);
                    }
                }
            }
            ids.into_iter()
                .filter(|id| !id.is_empty() && *id != root)
                .map(|id| {
                    let mut patch = json!({});
                    if item["tool"] == "spawnAgent" {
                        patch["parentSubagentId"] = json!(parent_id);
                        patch["toolCallId"] = item["id"].clone();
                        patch["description"] = item["prompt"].clone();
                    }
                    let state = &item["agentsStates"][id];
                    if let Some(status) = state["status"].as_str().and_then(status) {
                        patch["status"] = json!(status);
                    }
                    if let Some(message) = state["message"].as_str() {
                        patch["subtitle"] = json!(message);
                    }
                    (id.into(), patch)
                })
                .collect()
        }
        Some("subAgentActivity") => {
            let Some(id) = item["agentThreadId"]
                .as_str()
                .filter(|id| !id.is_empty() && *id != root)
            else {
                return Vec::new();
            };
            // `interacted` says the parent wrote to the child; the child's own turn reports
            // whether that made it run again.
            let mut patch = json!({});
            if let Some(state) = match item["kind"].as_str() {
                Some("started") => Some("running"),
                Some("completed") => Some("completed"),
                Some("interrupted") => Some("canceled"),
                _ => None,
            } {
                patch["status"] = json!(state);
            }
            if item["kind"] == "started" {
                patch["parentSubagentId"] = json!(parent_id);
                patch["toolCallId"] = item["id"].clone();
                patch["title"] = item["agentPath"].clone();
            }
            vec![(id.into(), patch)]
        }
        _ => Vec::new(),
    }
}

fn status(value: &str) -> Option<&'static str> {
    match value {
        "pendingInit" | "running" | "idle" => Some("running"),
        "completed" => Some("completed"),
        "errored" => Some("failed"),
        "shutdown" | "interrupted" => Some("canceled"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn activity(kind: &str) -> Value {
        json!({
            "type":"subAgentActivity","id":format!("subagent-{kind}"),"kind":kind,
            "agentThreadId":"child","agentPath":"/root/worker"
        })
    }

    #[test]
    fn sub_agent_activity_follows_codex_kinds() {
        let status = |kind| item_updates(&activity(kind), "root", "root")[0].1["status"].clone();
        assert_eq!(status("started"), "running");
        assert_eq!(status("completed"), "completed");
        assert_eq!(status("interrupted"), "canceled");
        assert!(status("interacted").is_null());
        let started = &item_updates(&activity("started"), "root", "root")[0].1;
        assert_eq!(started["title"], "/root/worker");
        assert_eq!(started["toolCallId"], "subagent-started");
    }
}
