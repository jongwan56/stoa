//! Convert the Pane's explicit MCP servers to each native client's configuration.
use crate::error::{DaemonError, DaemonResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Server {
    Stdio {
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always_load: Option<bool>,
    },
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always_load: Option<bool>,
    },
    Sse {
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        always_load: Option<bool>,
    },
}

fn read(settings: &Value) -> DaemonResult<BTreeMap<String, Server>> {
    if settings["mcpServers"].is_null() {
        Ok(BTreeMap::new())
    } else {
        Ok(serde_json::from_value(settings["mcpServers"].clone())?)
    }
}

pub(super) fn claude(settings: &Value) -> DaemonResult<Option<Value>> {
    let servers = read(settings)?;
    Ok((!servers.is_empty()).then(|| json!({"mcpServers":servers})))
}

/// Pass only exact MCP tool names to Claude's permission policy.
pub(super) fn claude_grants(settings: &Value) -> Option<Vec<String>> {
    let policy = &settings["toolPolicy"];
    if policy.is_null() {
        return Some(Vec::new());
    }
    let exact = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    };
    policy["preapproved"]
        .as_array()?
        .iter()
        .map(|entry| {
            let server = entry["server"].as_str().filter(|part| exact(part))?;
            let tool = entry["tool"].as_str().filter(|part| exact(part))?;
            (entry["kind"] == "mcp").then(|| format!("mcp__{server}__{tool}"))
        })
        .collect()
}

pub(super) fn codex(settings: &Value, config: &mut Map<String, Value>) -> DaemonResult<()> {
    let servers = read(settings)?;
    if !servers.is_empty() {
        let servers = servers
            .into_iter()
            .map(|(name, server)| {
                let value = match server {
                    Server::Stdio {
                        command, args, env, ..
                    } => json!({"command":command,"args":args,"env":env}),
                    Server::Http { url, headers, .. } | Server::Sse { url, headers, .. } => {
                        json!({"url":url,"http_headers":headers})
                    }
                };
                (name, value)
            })
            .collect::<Map<_, _>>();
        config.insert("mcp_servers".into(), Value::Object(servers));
    }

    let mut grants = BTreeMap::<String, Vec<String>>::new();
    for grant in settings["toolPolicy"]["preapproved"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if grant["kind"] == "mcp"
            && let (Some(server), Some(tool)) = (grant["server"].as_str(), grant["tool"].as_str())
        {
            grants.entry(server.into()).or_default().push(tool.into());
        }
    }
    if !grants.is_empty() {
        let servers = config
            .entry("mcp_servers")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| DaemonError::configuration("Invalid MCP server configuration"))?;
        for (name, tools) in grants {
            let bindings = tools
                .iter()
                .map(|tool| (tool.clone(), json!({"approval_mode":"approve"})))
                .collect::<Map<_, _>>();
            let server = servers
                .entry(name)
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| DaemonError::configuration("Invalid MCP tool policy"))?;
            server.insert("enabled_tools".into(), json!(tools));
            server.insert("default_tools_approval_mode".into(), json!("prompt"));
            server.insert("tools".into(), Value::Object(bindings));
        }
    }
    Ok(())
}

pub(super) fn acp(settings: &Value) -> DaemonResult<Vec<Value>> {
    let servers = read(settings)?;
    Ok(servers
        .into_iter()
        .map(|(name, server)| match server {
            Server::Stdio {
                command, args, env, ..
            } => json!({"name":name,"command":command,"args":args,"env":pairs(env)}),
            Server::Http { url, headers, .. } => {
                json!({"name":name,"type":"http","url":url,"headers":pairs(headers)})
            }
            Server::Sse { url, headers, .. } => {
                json!({"name":name,"type":"sse","url":url,"headers":pairs(headers)})
            }
        })
        .collect())
}

fn pairs(fields: BTreeMap<String, String>) -> Vec<Value> {
    fields
        .into_iter()
        .map(|(name, value)| json!({"name":name,"value":value}))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_configuration_preserves_server_types_and_grants_only_selected_tools() {
        let settings = json!({
            "mcpServers":{"local":{"type":"stdio","command":"/tools/local","env":{"MY_MODE":"test"}},
                "remote":{"type":"http","url":"https://example.test","headers":{"Accept":"application/json"}}},
            "toolPolicy":{"preapproved":[{"kind":"mcp","server":"local","tool":"list"}]},
        });
        let mut config = Map::new();
        codex(&settings, &mut config).unwrap();
        assert_eq!(
            config["mcp_servers"]["local"]["enabled_tools"],
            json!(["list"])
        );
        assert_eq!(
            config["mcp_servers"]["local"]["default_tools_approval_mode"],
            "prompt"
        );
        assert_eq!(
            config["mcp_servers"]["local"]["tools"]["list"]["approval_mode"],
            "approve"
        );
        assert_eq!(
            config["mcp_servers"]["remote"]["http_headers"]["Accept"],
            "application/json"
        );
        assert_eq!(
            claude(&settings).unwrap().unwrap()["mcpServers"]["local"]["command"],
            "/tools/local"
        );
        assert_eq!(
            acp(&settings).unwrap()[0]["env"],
            json!([{"name":"MY_MODE","value":"test"}])
        );
    }
}
