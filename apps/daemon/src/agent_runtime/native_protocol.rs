//! Dispatch typed Pane operations to the native session.
use super::session::NativeSession;
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Value, json};

pub(super) async fn call(session: &NativeSession, request: &Value) -> DaemonResult<Value> {
    let kind = request["type"].as_str().unwrap_or_default();
    if !is_catalog_request(kind)
        && !matches!(
            kind,
            "agent_permission_response"
                | "cancel_agent_request"
                | "clear_agent_attention"
                | "set_agent_model_request"
                | "set_agent_mode_request"
                | "set_agent_thinking_request"
                | "agent.config.apply.request"
                | "agent.rewind.request"
                | "agent.task.stop.request"
                | "list_commands_request"
                | "agent.timeline.search.request"
                | "agent.provider_subagents.list.request"
                | "agent.provider_subagents.timeline.get.request"
        )
    {
        return Err(DaemonError::UnsupportedRequest {
            method: kind.to_owned(),
        });
    }
    match dispatch(session, request).await {
        Ok((message, snapshot)) => Ok(json!({"messages":[message],"snapshot":snapshot})),
        Err(error) => {
            let Some(id) = request["requestId"].as_str() else {
                return Err(error);
            };
            Ok(json!({"messages":[{"type":"rpc_error","payload":{
                "requestId":id,"requestType":request["type"],"error":error.user_message(),
            }}]}))
        }
    }
}

async fn dispatch(session: &NativeSession, request: &Value) -> DaemonResult<(Value, Value)> {
    let request_id = request["requestId"].as_str().ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.agents.noRequestId"
        ))
    })?;
    let agent_id = &request["agentId"];
    let kind = request["type"].as_str().unwrap_or_default();
    let mut payload = json!({"requestId":request_id,"agentId":agent_id});
    let mut snapshot = Value::Null;
    let response = match kind {
        "agent_permission_response" => {
            session
                .call("respond", json!([request_id, request["response"]]))
                .await?;
            payload["resolution"] = request["response"].clone();
            snapshot = session.call("snapshot", json!([])).await?;
            "agent_permission_resolved"
        }
        "cancel_agent_request" => {
            session.call("interrupt", json!([])).await?;
            snapshot = session.call("snapshot", json!([])).await?;
            payload["agent"] = snapshot["agent"].clone();
            payload["error"] = Value::Null;
            "cancel_agent_response"
        }
        "clear_agent_attention" => {
            snapshot = session.call("clearAttention", json!([])).await?;
            payload["agents"] = json!([snapshot["agent"]]);
            "clear_agent_attention_response"
        }
        "set_agent_model_request"
        | "set_agent_mode_request"
        | "set_agent_thinking_request"
        | "agent.config.apply.request" => {
            let settings = config(kind, request);
            snapshot = session.call("configure", json!([settings])).await?;
            payload["accepted"] = json!(true);
            payload["error"] = Value::Null;
            if let Some(notice) = snapshot
                .as_object_mut()
                .and_then(|snapshot| snapshot.remove("configureNotice"))
            {
                payload["notice"] = notice;
            }
            match kind {
                "set_agent_model_request" => "set_agent_model_response",
                "set_agent_mode_request" => "set_agent_mode_response",
                "set_agent_thinking_request" => "set_agent_thinking_response",
                _ => "agent.config.apply.response",
            }
        }
        "agent.rewind.request" => {
            snapshot = session
                .call("rewind", json!([request["messageId"], request["mode"]]))
                .await?;
            payload["ok"] = json!(true);
            payload["error"] = Value::Null;
            "agent.rewind.response"
        }
        "agent.task.stop.request" => {
            session.call("stopTask", json!([request["taskId"]])).await?;
            payload["ok"] = json!(true);
            payload["error"] = Value::Null;
            "agent.task.stop.response"
        }
        "list_commands_request" => {
            payload["commands"] = session.call("commands", json!([])).await?;
            if !payload["agentId"].is_string() {
                let state = session.call("snapshot", json!([])).await?;
                payload["agentId"] = state["agent"]["id"].clone();
            }
            payload["error"] = Value::Null;
            "list_commands_response"
        }
        kind if is_catalog_request(kind) => {
            let catalog = session.call("catalog", json!([])).await?;
            let state = session.call("snapshot", json!([])).await?;
            let provider = state["provider"].as_str().unwrap_or_default();
            let cwd = state["agent"]["cwd"].as_str().unwrap_or_default();
            return Ok((catalog_reply(provider, cwd, request, &catalog), Value::Null));
        }
        "agent.timeline.search.request" => {
            let search = session
                .call("search", json!([request["query"], request["cursor"]]))
                .await?;
            payload["epoch"] = search["epoch"].clone();
            payload["locations"] = search["locations"].clone();
            payload["nextCursor"] = search["nextCursor"].clone();
            payload["error"] = Value::Null;
            "agent.timeline.search.response"
        }
        "agent.provider_subagents.list.request" => {
            let state = session.call("snapshot", json!([])).await?;
            payload["parentAgentId"] = request["parentAgentId"].clone();
            payload["subagents"] = state["subagents"].clone();
            payload["error"] = Value::Null;
            "agent.provider_subagents.list.response"
        }
        "agent.provider_subagents.timeline.get.request" => {
            let mut options = json!({});
            for key in ["direction", "cursor", "limit"] {
                if let Some(value) = request.get(key) {
                    options[key] = value.clone();
                }
            }
            payload = session
                .call("subagentHistory", json!([request["subagentId"], options]))
                .await?;
            let state = session.call("snapshot", json!([])).await?;
            payload["requestId"] = json!(request_id);
            payload["parentAgentId"] = request["parentAgentId"].clone();
            payload["subagentId"] = request["subagentId"].clone();
            payload["provider"] = state["provider"].clone();
            payload["projection"] = json!("projected");
            payload["error"] = Value::Null;
            "agent.provider_subagents.timeline.get.response"
        }
        _ => {
            return Err(DaemonError::UnsupportedRequest {
                method: kind.to_owned(),
            });
        }
    };
    let message = json!({"type":response,"payload":payload});
    Ok((message, snapshot))
}

pub(super) fn is_catalog_request(kind: &str) -> bool {
    matches!(
        kind,
        "get_providers_snapshot_request"
            | "refresh_providers_snapshot_request"
            | "provider.controls.list.request"
    )
}

pub(super) fn catalog_reply(provider: &str, cwd: &str, request: &Value, catalog: &Value) -> Value {
    let request_id = &request["requestId"];
    let time = format!("{:.3}", jiff::Timestamp::now());
    match request["type"].as_str() {
        Some("refresh_providers_snapshot_request") => json!({
            "type":"refresh_providers_snapshot_response",
            "payload":{"requestId":request_id,"acknowledged":true},
        }),
        Some("provider.controls.list.request") => {
            let mut options = catalog["options"].as_object().cloned().unwrap_or_default();
            if let Some(chosen) = request["draftConfig"]["providerOptions"].as_object() {
                options.extend(chosen.clone());
            }
            json!({"type":"provider.controls.list.response","payload":{
                "provider":provider,"requestId":request_id,"fetchedAt":time,"error":null,
                "controls":catalog["controls"],"options":options,
            }})
        }
        _ => {
            let label = catalog["label"].as_str().unwrap_or(
                super::registry::builtin(provider).map_or(provider, |builtin| builtin.label),
            );
            let mut entry = json!({
                "provider":provider,"status":"ready","enabled":true,"label":label,
                "models":catalog["models"],"modes":catalog["modes"],"defaultModeId":catalog["defaultModeId"],
                "imageMimeTypes":catalog["imageMimeTypes"],"fetchedAt":time,
            });
            if let Some(saves) = catalog
                .get("supportsNativeSettings")
                .and_then(Value::as_bool)
            {
                entry["supportsNativeSettings"] = json!(saves);
            }
            json!({"type":"get_providers_snapshot_response","payload":{
                "requestId":request_id,"generatedAt":time,"entries":[entry],
                "cwd":request["cwd"].as_str().unwrap_or(cwd),
            }})
        }
    }
}

fn config(method: &str, request: &Value) -> Value {
    match method {
        "set_agent_model_request" => json!({"model":request["modelId"]}),
        "set_agent_mode_request" => json!({"modeId":request["modeId"]}),
        "set_agent_thinking_request" => json!({"thinkingOptionId":request["thinkingOptionId"]}),
        _ => {
            let config = &request["config"];
            let mut settings = json!({});
            for (wire, value) in [
                ("model", "modelId"),
                ("modeId", "modeId"),
                ("thinkingOptionId", "thinkingOptionId"),
                ("providerOptions", "options"),
            ] {
                if let Some(value) = config.get(value) {
                    settings[wire] = value.clone();
                }
            }
            settings
        }
    }
}
