//! Keep Codex's native defaults, applying only settings chosen for this pane.
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Map, Value, json};

const MODES: [(&str, &str, &str, &str); 4] = [
    ("read-only", "on-request", "read-only", "user"),
    ("auto", "on-request", "workspace-write", "user"),
    (
        "auto-review",
        "on-request",
        "workspace-write",
        "auto_review",
    ),
    ("full-access", "never", "danger-full-access", "user"),
];

pub(super) fn catalog(inherited_tier: Option<&str>) -> (Vec<Value>, Vec<Value>) {
    let modes = MODES
        .iter()
        .zip(["Read Only", "Auto", "Auto Review", "Full Access"])
        .map(|((id, _, _, _), label)| json!({"id":id,"label":label}))
        .collect();
    let controls = vec![
        json!({"type":"select","key":"service_tier","label":"Speed","desktopTrigger":"icon",
            "inheritsSettings":true,"defaultValue":match inherited_tier {
                Some("priority") => "fast",
                Some(tier) => tier,
                None => "default",
            },
            "choices":[{"value":"default","label":"Standard"},{"value":"fast","label":"Fast"}]}),
        json!({"type":"toggle","key":"plan_mode","label":"Plan Mode"}),
    ];
    (modes, controls)
}

pub(super) struct Options {
    chosen: Value,
    native: Value,
    restore_service_tier: bool,
}

impl Options {
    pub(super) fn new(chosen: Value) -> DaemonResult<Self> {
        preset(&chosen)?;
        Ok(Self {
            chosen,
            native: Value::Null,
            restore_service_tier: false,
        })
    }

    pub(super) fn observe_native(&mut self, reply: &Value) {
        self.restore_service_tier = false;
        self.native = json!({
            "model":reply["model"],
            "reasoningEffort":reply["reasoningEffort"],
            "sandbox":reply["sandbox"],
            "approvalPolicy":reply["approvalPolicy"],
            "approvalsReviewer":reply["approvalsReviewer"],
            "serviceTier":reply["serviceTier"],
        });
    }

    pub(super) fn chosen(&self) -> &Value {
        &self.chosen
    }

    pub(super) fn native(&self) -> &Value {
        &self.native
    }

    pub(super) fn restore_native(&mut self, native: Value) {
        self.native = native;
    }

    pub(super) fn catalog(&self) -> (Vec<Value>, Vec<Value>) {
        catalog(self.native["serviceTier"].as_str())
    }

    pub(super) fn clears_service_tier(settings: &Value) -> bool {
        provider_options(settings)
            .get("service_tier")
            .is_some_and(Value::is_null)
    }

    pub(super) fn restore_service_tier(&mut self, tier: Option<String>) {
        self.set_inherited_service_tier(tier);
        self.restore_service_tier = true;
    }

    pub(super) fn set_inherited_service_tier(&mut self, tier: Option<String>) {
        self.native["serviceTier"] = json!(tier);
    }

    pub(super) fn reported(&self) -> Value {
        let mode = self.chosen["modeId"].as_str().or_else(|| {
            let sandbox = match self.native["sandbox"]["type"].as_str()? {
                "readOnly" => "read-only",
                "workspaceWrite" => "workspace-write",
                "dangerFullAccess" => "danger-full-access",
                _ => return None,
            };
            let policy = self.native["approvalPolicy"].as_str()?;
            let reviewer = match self.native["approvalsReviewer"].as_str().unwrap_or("user") {
                "guardian_subagent" => "auto_review",
                reviewer => reviewer,
            };
            MODES.iter().find_map(|(id, approval, ty, approver)| {
                (*approval == policy && *ty == sandbox && *approver == reviewer).then_some(*id)
            })
        });
        json!({
            "modeId":mode,
            "model":choice(&self.chosen["model"]).or(self.native["model"].as_str()),
            "thinkingOptionId":effort(&self.chosen["thinkingOptionId"]).or(self.native["reasoningEffort"].as_str()),
            "providerOptions":provider_options(&self.chosen),
        })
    }

    pub(super) fn configure(&mut self, settings: &Value) -> DaemonResult<()> {
        let mut configured = self.chosen.clone();
        for key in ["model", "modeId", "thinkingOptionId"] {
            if let Some(value) = settings.get(key) {
                if !value.is_null() && !value.is_string() {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.codex.invalidSetting",
                        key = key
                    )));
                }
                configured[key] = value.clone();
            }
        }
        preset(&configured)?;
        let mut provided = provider_options(&configured);
        for (key, value) in provider_options(settings) {
            if value.is_null() {
                provided.remove(&key);
            } else {
                provided.insert(key, value);
            }
        }
        configured["providerOptions"] = Value::Object(provided);
        if let Some(config) = configured.as_object_mut() {
            config.remove("featureValues");
        }
        self.chosen = configured;
        Ok(())
    }

    pub(super) fn thread(&self, cwd: &str) -> DaemonResult<Value> {
        let mut params = json!({"cwd":cwd});
        let mut config = provider_options(&self.chosen);
        config.remove("plan_mode");
        if let Some(tier) = config.remove("service_tier") {
            params["serviceTier"] = tier;
        }
        if let Some(effort) = effort(&self.chosen["thinkingOptionId"]) {
            config.insert("model_reasoning_effort".into(), json!(effort));
        }
        if let Some(model) = choice(&self.chosen["model"]) {
            params["model"] = json!(model);
        }
        if let Some(instructions) = choice(&self.chosen["systemPrompt"]) {
            params["developerInstructions"] = json!(instructions);
        }
        if let Some((_, approval, sandbox, reviewer)) = preset(&self.chosen)? {
            if !config.contains_key("approval_policy") {
                params["approvalPolicy"] = json!(approval);
            }
            if !config.contains_key("sandbox_mode") {
                params["sandbox"] = json!(sandbox);
            }
            params["approvalsReviewer"] = json!(reviewer);
        }
        super::mcp_servers::codex(&self.chosen, &mut config)?;
        if !config.is_empty() {
            params["config"] = Value::Object(config);
        }
        Ok(params)
    }

    pub(super) fn turn(&self, cwd: &str) -> DaemonResult<Value> {
        let mut params = json!({"cwd":cwd});
        let options = Value::Object(provider_options(&self.chosen));
        if let Some(model) = choice(&self.chosen["model"]) {
            params["model"] = json!(model);
        }
        if let Some(effort) = effort(&self.chosen["thinkingOptionId"]) {
            params["effort"] = json!(effort);
        }
        if let Some(tier) = choice(&options["service_tier"]) {
            params["serviceTier"] = json!(tier);
        } else if self.restore_service_tier {
            // Omission keeps the tier set by an earlier turn. Null clears a thread override.
            params["serviceTier"] = self.native["serviceTier"].clone();
        }

        let preset = preset(&self.chosen)?;
        if !options["approval_policy"].is_null() {
            params["approvalPolicy"] = options["approval_policy"].clone();
        } else if let Some((_, approval, _, _)) = preset {
            params["approvalPolicy"] = json!(approval);
        }
        if let Some((_, _, _, reviewer)) = preset {
            params["approvalsReviewer"] = json!(reviewer);
        }
        if let Some(sandbox) =
            choice(&options["sandbox_mode"]).or(preset.map(|(_, _, sandbox, _)| sandbox))
        {
            params["sandboxPolicy"] = self.sandbox(sandbox, &options["sandbox_workspace_write"])?;
        }
        if options["plan_mode"] == true {
            let effective = self.reported();
            let mut settings = json!({"model":effective["model"],"reasoning_effort":effective["thinkingOptionId"],"developer_instructions":null});
            if !settings["model"].is_string() {
                settings["model"] = json!("");
            }
            params["collaborationMode"] = json!({"mode":"plan","settings":settings});
        }
        Ok(params)
    }

    fn sandbox(&self, mode: &str, options: &Value) -> DaemonResult<Value> {
        let kind = match mode {
            "read-only" => "readOnly",
            "workspace-write" => "workspaceWrite",
            "danger-full-access" => "dangerFullAccess",
            _ => {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.codex.sandboxUnreadable",
                    mode = mode
                )));
            }
        };
        let mut policy = if self.native["sandbox"]["type"] == kind {
            self.native["sandbox"].clone()
        } else if kind == "workspaceWrite" {
            json!({"type":kind,"writableRoots":[],"networkAccess":false,
                "excludeSlashTmp":false,"excludeTmpdirEnvVar":false})
        } else {
            json!({"type":kind})
        };
        if mode == "workspace-write" {
            for (native, codex) in [
                ("networkAccess", "network_access"),
                ("writableRoots", "writable_roots"),
                ("excludeSlashTmp", "exclude_slash_tmp"),
                ("excludeTmpdirEnvVar", "exclude_tmpdir_env_var"),
            ] {
                if let Some(value) = options.get(codex).filter(|value| !value.is_null()) {
                    policy[native] = value.clone();
                }
            }
        }
        Ok(policy)
    }
}

/// The configured tier, or the default advertised for the model Codex would use.
pub(super) fn inherited_service_tier<'a>(
    config: &'a Value,
    model: Option<&str>,
    models: &'a Value,
) -> Option<&'a str> {
    choice(&config["service_tier"]).or_else(|| {
        let model = model.or_else(|| choice(&config["model"]));
        models["data"]
            .as_array()?
            .iter()
            .find(|entry| match model {
                Some(model) => entry["model"] == model || entry["id"] == model,
                None => entry["isDefault"] == true,
            })?["defaultServiceTier"]
            .as_str()
    })
}

fn provider_options(config: &Value) -> Map<String, Value> {
    let mut options = config["featureValues"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(explicit) = config["providerOptions"].as_object() {
        options.extend(explicit.clone());
    }
    options
}

fn preset(
    config: &Value,
) -> DaemonResult<Option<(&'static str, &'static str, &'static str, &'static str)>> {
    let Some(id) = config["modeId"].as_str() else {
        return Ok(None);
    };
    MODES
        .iter()
        .copied()
        .find(|mode| mode.0 == id)
        .map(Some)
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.modeUnreadable",
                id = id
            ))
        })
}

fn choice(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn effort(value: &Value) -> Option<&str> {
    choice(value).filter(|text| *text != "default")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_standard_speed_restores_the_resolved_native_tier_or_clears_it() {
        let mut options = Options::new(json!({})).unwrap();
        options.observe_native(&json!({"serviceTier":"fast"}));
        assert!(options.turn("/cwd").unwrap().get("serviceTier").is_none());
        assert_eq!(options.catalog().1[0]["defaultValue"], "fast");

        options
            .configure(&json!({"providerOptions":{"service_tier":"default"}}))
            .unwrap();
        assert_eq!(options.turn("/cwd").unwrap()["serviceTier"], "default");
        assert_eq!(
            options.reported()["providerOptions"]["service_tier"],
            "default"
        );

        let reset = json!({"providerOptions":{"service_tier":null}});
        assert!(Options::clears_service_tier(&reset));
        options.configure(&reset).unwrap();
        options.restore_service_tier(Some("priority".to_owned()));
        assert_eq!(options.turn("/cwd").unwrap()["serviceTier"], "priority");
        assert!(
            options.reported()["providerOptions"]
                .get("service_tier")
                .is_none()
        );
        assert_eq!(options.catalog().1[0]["defaultValue"], "fast");

        options.restore_service_tier(None);
        assert_eq!(
            options.turn("/cwd").unwrap().get("serviceTier"),
            Some(&Value::Null)
        );
        options.observe_native(&json!({}));
        assert!(options.turn("/cwd").unwrap().get("serviceTier").is_none());
    }

    #[test]
    fn explicit_native_config_wins_over_the_models_speed_default() {
        let models = json!({"data":[{"model":"other","isDefault":true,"defaultServiceTier":"default"},
            {"model":"picked","defaultServiceTier":"fast"}]});
        assert_eq!(
            inherited_service_tier(&json!({"service_tier":"default"}), Some("picked"), &models),
            Some("default")
        );
        assert_eq!(
            inherited_service_tier(&json!({}), Some("picked"), &models),
            Some("fast")
        );
        assert_eq!(
            inherited_service_tier(&json!({}), None, &models),
            Some("default")
        );
    }

    #[test]
    fn no_choice_preserves_the_cli_defaults_and_explicit_settings_apply_to_the_turn() {
        let mut options = Options::new(json!({})).unwrap();
        options.observe_native(&json!({
            "model":"cli-model","reasoningEffort":"high","sandbox":{"type":"readOnly"},
            "approvalPolicy":"on-request","approvalsReviewer":"user",
        }));
        assert_eq!(options.thread("/cwd").unwrap(), json!({"cwd":"/cwd"}));
        assert_eq!(options.turn("/cwd").unwrap(), json!({"cwd":"/cwd"}));
        assert_eq!(options.reported()["modeId"], "read-only");
        assert_eq!(options.reported()["model"], "cli-model");
        options
            .configure(
                &json!({"model":"chosen","thinkingOptionId":"medium","modeId":"auto-review",
                    "providerOptions":{"sandbox_workspace_write":{"writable_roots":["/open"]}},
                }),
            )
            .unwrap();
        let turn = options.turn("/cwd").unwrap();
        assert_eq!(turn["model"], "chosen");
        assert_eq!(turn["effort"], "medium");
        assert_eq!(turn["approvalsReviewer"], "auto_review");
        assert_eq!(turn["sandboxPolicy"]["networkAccess"], false);
        assert_eq!(turn["sandboxPolicy"]["writableRoots"], json!(["/open"]));
    }
}
