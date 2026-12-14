//! Translate a configured Claude profile into CLI settings and arguments.
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Map, Value, json};
use std::path::Path;
use tokio::io::AsyncReadExt;

pub(super) fn supports(options: &Value) -> bool {
    options.is_null()
        || options.as_object().is_some_and(|options| {
            options.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "fast_mode"
                        | "allowedTools"
                        | "disallowedTools"
                        | "additionalDirectories"
                        | "extraArgs"
                        | "sandbox"
                        | "settings"
                )
            })
        })
}

pub(super) async fn arguments(
    config: &Value,
    cwd: &Path,
) -> DaemonResult<(Vec<String>, Option<Value>)> {
    let options = &config["providerOptions"];
    let mut flags = Vec::new();
    let mut allows = list(&options["allowedTools"])?;
    allows.extend(super::mcp_servers::claude_grants(config).ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.claude.mcpApprovalUnreadable"
        ))
    })?);
    if !allows.is_empty() {
        flags.push(format!("--allowedTools={}", allows.join(",")));
    }
    let mut denies = list(&options["disallowedTools"])?;
    denies.extend(list(&config["disallowedTools"])?);
    if !denies.is_empty() {
        flags.push(format!("--disallowedTools={}", denies.join(",")));
    }
    for directory in list(&options["additionalDirectories"])? {
        flags.push(format!("--add-dir={directory}"));
    }
    let mut settings = Map::new();
    if let Some(extra) = options["extraArgs"].as_object() {
        for (argument, value) in extra {
            if argument == "settings" {
                if let Some(value) = value.as_str() {
                    settings.extend(read_settings(value, cwd).await?);
                }
            } else if !argument.is_empty()
                && argument
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            {
                flags.push(match value.as_str() {
                    Some(value) => format!("--{argument}={value}"),
                    None if value.is_null() => format!("--{argument}"),
                    None => return Err(invalid()),
                });
            } else {
                return Err(invalid());
            }
        }
    }
    if let Some(explicit) = options["settings"].as_object() {
        settings.extend(explicit.clone());
    }
    if let Some(sandbox) = options["sandbox"].as_object() {
        let mut combined = settings
            .get("sandbox")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        combined.extend(sandbox.clone());
        settings.insert("sandbox".into(), Value::Object(combined));
    }
    if config["thinkingOptionId"] == "ultracode" {
        flags.push("--thinking-display=summarized".into());
        settings.insert("ultracode".into(), json!(true));
    }
    Ok((
        flags,
        (!settings.is_empty()).then_some(Value::Object(settings)),
    ))
}

fn list(value: &Value) -> DaemonResult<Vec<String>> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    value
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|value| value.as_str().map(str::to_owned).ok_or_else(invalid))
        .collect()
}

async fn read_settings(value: &str, cwd: &Path) -> DaemonResult<Map<String, Value>> {
    if value.trim_start().starts_with('{') {
        return Ok(serde_json::from_str(value)?);
    }
    let path = tokio::fs::canonicalize(cwd.join(value)).await?;
    let file = crate::file_download::open(&path).await?;
    if !file.metadata().await?.is_file() {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(4 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err(invalid());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn invalid() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.claude.runSettingsUnreadable"
    ))
}
