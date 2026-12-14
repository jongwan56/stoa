//! The model, mode, thinking and feature settings an Agent session runs with. A Pane keeps only the
//! settings its user chose, in the Pane's runtime preferences, and a restarted Agent Host resumes the
//! session with them; everything else follows the agent's own configuration, as the CLI resumed in a
//! terminal would. Stoa remembers no choice beyond the Pane it was made in.
use super::*;

/// Requests that change an agent's live settings.
const SETTINGS_REQUESTS: [&str; 4] = [
    "set_agent_mode_request",
    "set_agent_model_request",
    "set_agent_thinking_request",
    "agent.config.apply.request",
];

pub(super) fn changes_settings(request: &Value) -> bool {
    request["type"]
        .as_str()
        .is_some_and(|kind| SETTINGS_REQUESTS.contains(&kind))
}

/// Restart settings from the live mode, configured model, thinking option, and provider choices.
pub(super) fn session_settings(agent: &Value) -> Option<Value> {
    let mut settings = serde_json::Map::new();
    for (key, field) in [
        ("modeId", "currentModeId"),
        ("model", "model"),
        ("thinkingOptionId", "thinkingOptionId"),
    ] {
        if let Some(value) = agent[field].as_str().filter(|value| !value.is_empty()) {
            settings.insert(key.into(), json!(value));
        }
    }
    if let Some(options) = agent["options"]
        .as_object()
        .filter(|options| !options.is_empty())
    {
        settings.insert("featureValues".into(), Value::Object(options.clone()));
    }
    (!settings.is_empty()).then_some(Value::Object(settings))
}

/// Follows the session's reported values for the settings the Pane's user chose, so the session
/// resumes as it last ran, a mode the agent left included; true when they changed. A setting nobody
/// chose is not kept, and a payload without it leaves the kept value alone.
pub(super) fn track_settings(runtime: &mut AgentRuntime, agent: &Value) -> bool {
    if runtime.projection_parent.is_some() {
        return false;
    }
    let (Some(kept), Some(live)) = (runtime.settings.as_ref(), session_settings(agent)) else {
        return false;
    };
    let mut next = kept.clone();
    for key in ["modeId", "model", "thinkingOptionId"] {
        if next.get(key).is_some()
            && let Some(value) = live.get(key)
        {
            next[key] = value.clone();
        }
    }
    if let Some(features) = next.get_mut("featureValues").and_then(Value::as_object_mut) {
        for (feature, value) in features.iter_mut() {
            if let Some(live) = live["featureValues"].get(feature) {
                *value = live.clone();
            }
        }
    }
    if &next == kept {
        return false;
    }
    runtime.settings = Some(next);
    true
}

/// Adds settings the user chose to the ones the Pane keeps.
pub(super) fn keep_chosen(runtime: &mut AgentRuntime, chosen: &Value) {
    let settings = runtime.settings.get_or_insert_with(|| json!({}));
    for (key, value) in chosen.as_object().into_iter().flatten() {
        if key == "featureValues" {
            let features = settings
                .as_object_mut()
                .expect("Pane settings are an object")
                .entry("featureValues")
                .or_insert_with(|| json!({}));
            for (feature, value) in value.as_object().into_iter().flatten() {
                features[feature] = value.clone();
            }
        } else {
            settings[key] = value.clone();
        }
    }
}

/// What an accepted settings request chose, in the create settings' shape (`modeId`, `model`,
/// `thinkingOptionId`, `featureValues`). A thinking option chosen without a model leaves the model
/// to the agent.
fn chosen(request: &Value) -> Option<Value> {
    let mut update = json!({});
    match request["type"].as_str()? {
        "set_agent_mode_request" => {
            let mode = request["modeId"].as_str().filter(|mode| !mode.is_empty())?;
            update["modeId"] = json!(mode);
        }
        "set_agent_model_request" => update["model"] = request["modelId"].clone(),
        "set_agent_thinking_request" => {
            update["thinkingOptionId"] = request["thinkingOptionId"].clone();
        }
        "agent.config.apply.request" => {
            let config = &request["config"];
            if let Some(model) = config.get("modelId") {
                update["model"] = model.clone();
            }
            if let Some(mode) = config["modeId"].as_str().filter(|mode| !mode.is_empty()) {
                update["modeId"] = json!(mode);
            }
            if let Some(option) = config.get("thinkingOptionId") {
                update["thinkingOptionId"] = option.clone();
            }
            if let Some(values) = config.get("options").filter(|values| values.is_object()) {
                update["featureValues"] = values.clone();
            }
        }
        _ => return None,
    }
    (update != json!({})).then_some(update)
}

impl AgentManager {
    /// Keeps what an accepted settings request through the Pane chose, for that Pane's session to
    /// resume with. `result` is the Host's answer: the original response and the session after the
    /// change.
    pub(super) async fn record_choice(&self, pane_id: PaneId, request: &Value, result: &Value) {
        let Some(response) = request["type"]
            .as_str()
            .map(|kind| kind.replace("request", "response"))
        else {
            return;
        };
        let accepted = result["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|message| {
                message["type"] == response.as_str() && message["payload"]["accepted"] == true
            });
        let Some(update) = chosen(request).filter(|_| accepted) else {
            return;
        };
        {
            let mut runtimes = self.runtimes.lock().await;
            let Some(runtime) = runtimes
                .get_mut(&pane_id)
                .filter(|runtime| runtime.projection_parent.is_none())
            else {
                return;
            };
            keep_chosen(runtime, &update);
            track_settings(runtime, &result["snapshot"]["agent"]);
        }
        if let Err(error) = self.persist_runtime_preferences(pane_id).await {
            tracing::warn!(%error, %pane_id, "The Pane's chosen settings could not be kept");
        }
    }

    /// Saves a choice made in the Pane into its agent's own settings, as the CLI saves it, and
    /// answers what was saved, what another layer overrides and what stays with the session.
    pub(super) async fn save_native_settings(
        &self,
        pane_id: PaneId,
        request: &Value,
    ) -> DaemonResult<Value> {
        let (provider, cwd, live) = {
            let runtimes = self.runtimes.lock().await;
            let runtime = runtimes
                .get(&pane_id)
                .ok_or_else(|| DaemonError::configuration("Agent Pane is not running"))?;
            let reported = runtime.reported_agent();
            let live = crate::agent_runtime::antigravity_settings::LiveSelection {
                model: reported
                    .and_then(|agent| agent["model"].as_str())
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned),
                thinking: reported
                    .and_then(|agent| agent["thinkingOptionId"].as_str())
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned),
            };
            (runtime.provider.clone(), runtime.cwd.clone(), live)
        };
        let cwd = cwd.ok_or_else(unknown_directory)?;
        self.save_directory_settings_with_live(
            Path::new(&cwd),
            &provider,
            &request["choices"],
            live,
        )
        .await
    }

    pub(super) async fn save_directory_settings(
        &self,
        cwd: &Path,
        provider: &str,
        choices: &Value,
    ) -> DaemonResult<Value> {
        self.save_directory_settings_with_live(
            cwd,
            provider,
            choices,
            crate::agent_runtime::antigravity_settings::LiveSelection::default(),
        )
        .await
    }

    async fn save_directory_settings_with_live(
        &self,
        cwd: &Path,
        provider: &str,
        choices: &Value,
        live: crate::agent_runtime::antigravity_settings::LiveSelection,
    ) -> DaemonResult<Value> {
        if let Some(codex) =
            super::native_codex::Launcher::for_provider(&self.provider_state_dir, provider).await
        {
            return codex.save_settings(cwd, choices).await;
        }
        if let Some(outcome) = crate::agent_runtime::native::save_claude_settings(
            &self.provider_state_dir,
            provider,
            cwd,
            choices,
        )
        .await
        {
            return outcome;
        }
        if let Some(outcome) = crate::agent_runtime::native::save_acp_settings(
            &self.provider_state_dir,
            provider,
            cwd,
            choices,
            live,
        )
        .await
        {
            return outcome;
        }
        if let Some(outcome) = self
            .provider_fixture("saveNativeSettings", json!([cwd, provider, choices]))
            .await
        {
            return outcome;
        }
        Err(crate::agent_runtime::native::provider_error(&self.provider_state_dir, provider).await)
    }

    /// Opens the Pane's session on `provider`, resuming the native session `resume` when given.
    /// `env` is the calling shell's environment when the Stoa CLI starts it.
    pub(super) async fn start_hosted_session(
        &self,
        pane_id: PaneId,
        provider: &str,
        cwd: PathBuf,
        resume: Option<String>,
        settings: Option<Value>,
        env: Option<ShellEnvironment>,
    ) -> DaemonResult<HostedAgentSession> {
        self.start_hosted_session_in(
            self.current_host_endpoint(),
            pane_id,
            provider,
            cwd,
            resume,
            settings,
            env,
        )
        .await
    }

    /// Starts the Pane's session in the Agent Host at `state_dir`.
    #[expect(clippy::too_many_arguments)]
    pub(super) async fn start_hosted_session_in(
        &self,
        state_dir: PathBuf,
        pane_id: PaneId,
        provider: &str,
        cwd: PathBuf,
        resume: Option<String>,
        settings: Option<Value>,
        env: Option<ShellEnvironment>,
    ) -> DaemonResult<HostedAgentSession> {
        self.start_hosted_session_with(
            state_dir, pane_id, provider, cwd, resume, settings, env, false,
        )
        .await
    }

    /// `start_hosted_session_in` for a Pane whose agent process had ended (`released`): its
    /// session opens without starting one, as when it moves to another Agent Host while idle.
    #[expect(clippy::too_many_arguments)]
    pub(super) async fn start_hosted_session_with(
        &self,
        endpoint: PathBuf,
        pane_id: PaneId,
        provider: &str,
        cwd: PathBuf,
        resume: Option<String>,
        settings: Option<Value>,
        env: Option<ShellEnvironment>,
        released: bool,
    ) -> DaemonResult<HostedAgentSession> {
        if provider == "codex" {
            HostedAgentSession::start_codex(
                self.provider_state_dir.clone(),
                endpoint,
                self.daemon_id,
                pane_id,
                cwd,
                resume,
                settings,
                env,
                released,
            )
            .await
        } else {
            HostedAgentSession::start_with_state(
                self.provider_state_dir.clone(),
                endpoint,
                self.daemon_id,
                pane_id,
                provider.into(),
                cwd,
                resume,
                settings,
                env,
                released,
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_runs_with_the_live_mode_configured_choices_and_feature_values() {
        let agent = json!({"currentModeId":"bypassPermissions","model":"claude-opus-5-5",
            "thinkingOptionId":"ultracode","runtimeInfo":{"model":"claude-opus-5-5"},
            "options":{"fast_mode":true}});
        assert_eq!(
            session_settings(&agent),
            Some(
                json!({"modeId":"bypassPermissions","model":"claude-opus-5-5",
                "thinkingOptionId":"ultracode","featureValues":{"fast_mode":true}})
            )
        );
        // A session on the provider's default model and thinking option resumes on them again.
        assert_eq!(
            session_settings(&json!({"currentModeId":"default","model":null,"features":[]})),
            Some(json!({"modeId":"default"}))
        );
        assert_eq!(session_settings(&Value::Null), None);
    }

    #[test]
    fn accepted_requests_choose_create_settings() {
        assert_eq!(
            chosen(&json!({"type":"set_agent_mode_request","modeId":"full-access"})),
            Some(json!({"modeId":"full-access"}))
        );
        assert_eq!(
            chosen(&json!({"type":"set_agent_model_request","modelId":null})),
            Some(json!({"model":null}))
        );
        // A thinking option chosen alone leaves the model to the agent.
        assert_eq!(
            chosen(&json!({"type":"set_agent_thinking_request","thinkingOptionId":"max"})),
            Some(json!({"thinkingOptionId":"max"}))
        );
        assert_eq!(
            chosen(
                &json!({"type":"agent.config.apply.request","config":{"options":{"goals":true}}})
            ),
            Some(json!({"featureValues":{"goals":true}}))
        );
        assert_eq!(
            chosen(&json!({"type":"agent.config.apply.request","config":{
                "modelId":"gpt-6.1-sol","modeId":"auto","thinkingOptionId":"high",
                "options":{"goals":false}}})),
            Some(
                json!({"model":"gpt-6.1-sol","modeId":"auto","thinkingOptionId":"high",
                "featureValues":{"goals":false}})
            )
        );
        assert_eq!(
            chosen(&json!({"type":"set_agent_mode_request","modeId":""})),
            None
        );
    }

    #[tokio::test]
    async fn a_choice_is_saved_for_the_panes_agent_and_directory() {
        let manager = super::super::tests::test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "claude".into(), "session".into())
            .await;
        manager.runtimes.lock().await.get_mut(&pane).unwrap().cwd = Some("/workspace".into());
        super::super::utility::install_utility_fixture(
            &manager,
            crate::agent_fixture::ProviderFixture::fixture_handler(|method, args| {
                assert_eq!(method, "saveNativeSettings");
                // The Pane's own agent and directory, whatever the client named.
                assert_eq!(args, json!(["/workspace", "claude", {"model":"opus"}]));
                json!({"saved":["model"],"overridden":[],"sessionOnly":[]})
            }),
        )
        .await;
        let outcome = manager
            .save_native_settings(
                pane,
                &json!({"provider":"codex","choices":{"model":"opus"}}),
            )
            .await
            .unwrap();
        assert_eq!(outcome["saved"], json!(["model"]));
        assert!(
            manager
                .save_native_settings(PaneId::new(), &json!({"choices":{}}))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_pane_keeps_only_the_settings_its_user_chose_as_they_last_ran() {
        let manager = super::super::tests::test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "claude".into(), "session".into())
            .await;
        let mut runtimes = manager.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane).unwrap();
        let live = json!({"currentModeId":"acceptEdits","model":"claude-opus-5-5",
            "thinkingOptionId":"high",
            "options":{"fast_mode":true,"other":false}});
        // Nothing chosen: the agent's own defaults are not kept.
        assert!(!track_settings(runtime, &live));
        assert_eq!(runtime.settings, None);
        // The user chose plan mode and turned Fast off; the agent then left plan mode.
        keep_chosen(
            runtime,
            &json!({"modeId":"plan","featureValues":{"fast_mode":false}}),
        );
        assert!(track_settings(runtime, &live));
        assert_eq!(
            runtime.settings,
            Some(json!({"modeId":"acceptEdits","featureValues":{"fast_mode":true}}))
        );
    }
}
