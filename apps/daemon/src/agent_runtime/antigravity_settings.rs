//! Read and write Antigravity CLI's own `settings.json` (`model` and `agentMode`).
//!
//! `agy acp` does not read `model` or `agentMode` from `~/.gemini/antigravity-cli/settings.json`
//! when opening or resuming a session and has no ACP RPC to persist defaults. Stoa keeps choices
//! in `agy`'s own settings file so terminal `agy` and Stoa share the same defaults, and applies
//! only keys explicitly present in that file for fields the session did not explicitly choose.
use crate::{
    agent::ShellEnvironment,
    error::{DaemonError, DaemonResult},
};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

const EFFORT_ORDER: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Explicitly saved model label and execution mode from `agy`'s `settings.json`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct SavedSettings {
    /// Non-empty `"model"` label saved by `/model` or `/effort` (e.g. `"Gemini 4 Neon (XHigh)"`).
    pub model: Option<String>,
    /// Explicitly saved `"agentMode"` mapped to ACP mode ID (`""` -> `"default"`).
    /// Absent key stays `None` so Stoa never guesses `"auto"` where `agy acp` defaults to `default`.
    pub mode_id: Option<String>,
}

/// The running Pane's current model and effort, used when saving a model pick on a live session.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct LiveSelection {
    pub model: Option<String>,
    pub thinking: Option<String>,
}

/// One concrete model variant advertised in `agy acp`'s `models.availableModels`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ModelVariant {
    pub model_id: String,
    pub name: String,
    pub base_id: String,
    pub effort: Option<String>,
}

/// Antigravity's model catalog from a `session/new` response, mapping base models and effort
/// levels to the exact labels `agy` writes in `settings.json`.
#[derive(Debug, Default, Clone)]
pub(crate) struct Catalog {
    pub variants: Vec<ModelVariant>,
    pub default_base_model: Option<String>,
    pub default_effort: Option<String>,
    effort_labels: HashMap<String, String>,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Catalog>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Catalog>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn remember_catalog(path: &Path, catalog: Catalog) {
    if catalog.variants.is_empty() {
        return;
    }
    if let Ok(mut entries) = cache().lock() {
        entries.insert(path.to_path_buf(), catalog);
    }
}

pub(crate) fn cached_catalog(path: &Path) -> Option<Catalog> {
    cache().lock().ok()?.get(path).cloned()
}

/// Locate `agy`'s app data directory using the same directory flags `agy acp` accepts.
pub(crate) fn app_data_dir(env: &ShellEnvironment, arguments: &[String]) -> Option<PathBuf> {
    let home = env
        .get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().into()))?;
    let mut gemini_dir = ".gemini";
    let mut app_data_dir = "antigravity-cli";
    let mut cli_dir_name: Option<&str> = None;

    let mut iter = arguments.iter().peekable();
    while let Some(arg) = iter.next() {
        if arg == "--" {
            break;
        }
        let Some(rest) = arg.strip_prefix("--") else {
            continue;
        };
        let (flag, inline) = match rest.split_once('=') {
            Some((flag, value)) => (flag, Some(value)),
            None => (rest, None),
        };
        let mut take = || -> Option<&str> { inline.or_else(|| iter.next().map(String::as_str)) };
        match flag {
            "gemini-dir" | "gemini_dir" => {
                if let Some(value) = take().filter(|value| !value.is_empty()) {
                    gemini_dir = value;
                }
            }
            "app-data-dir" | "app_data_dir" => {
                if let Some(value) = take().filter(|value| !value.is_empty()) {
                    app_data_dir = value;
                }
            }
            "cli_dir_name" | "cli-dir-name" => {
                cli_dir_name = take().filter(|value| !value.is_empty());
            }
            _ => {}
        }
    }

    let gemini = join_maybe_absolute(&home, gemini_dir);
    let app_data = join_maybe_absolute(&gemini, app_data_dir);
    let directory = match cli_dir_name {
        Some(sub) => join_maybe_absolute(&app_data, sub),
        None => app_data,
    };
    Some(directory)
}

/// Locate `agy`'s `settings.json` using the same directory flags `agy acp` accepts.
pub(crate) fn settings_path(env: &ShellEnvironment, arguments: &[String]) -> Option<PathBuf> {
    app_data_dir(env, arguments).map(|directory| directory.join("settings.json"))
}

fn join_maybe_absolute(base: &Path, segment: &str) -> PathBuf {
    let candidate = Path::new(segment);
    if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    }
}

pub(crate) fn read_saved(env: &ShellEnvironment, arguments: &[String]) -> SavedSettings {
    settings_path(env, arguments)
        .map(|path| read_saved_from(&path))
        .unwrap_or_default()
}

pub(crate) fn read_saved_from(path: &Path) -> SavedSettings {
    let Ok(bytes) = std::fs::read(path) else {
        return SavedSettings::default();
    };
    let text = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(text) else {
        return SavedSettings::default();
    };
    let model = map
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let mode_id = map
        .get("agentMode")
        .and_then(Value::as_str)
        .and_then(agent_mode_to_acp)
        .map(str::to_owned);
    SavedSettings { model, mode_id }
}

fn agent_mode_to_acp(mode: &str) -> Option<&'static str> {
    match mode {
        "" => Some("default"),
        "accept-edits" => Some("accept-edits"),
        "auto" => Some("auto"),
        "plan" => Some("plan"),
        _ => None,
    }
}

fn acp_mode_to_agent_mode(mode: &str) -> Option<&'static str> {
    match mode {
        "default" => Some(""),
        "accept-edits" => Some("accept-edits"),
        "auto" => Some("auto"),
        "plan" => Some("plan"),
        _ => None,
    }
}

fn default_effort_label(effort: &str) -> &'static str {
    match effort {
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "Extra",
        "max" => "Max",
        _ => "Medium",
    }
}

impl Catalog {
    /// Extract Antigravity's model and effort variant catalog from a `session/new` reply.
    pub(crate) fn from_ready(ready: &Value) -> Self {
        let configs = ready["configOptions"].as_array();
        let model_option = configs
            .into_iter()
            .flatten()
            .find(|option| option["category"] == "model");
        let thought_option = configs
            .into_iter()
            .flatten()
            .find(|option| option["category"] == "thought_level");

        let base_ids: Vec<String> = model_option
            .and_then(|option| option["options"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|item| item["value"].as_str().map(str::to_owned))
            .collect();

        let mut effort_labels = HashMap::new();
        for item in thought_option
            .and_then(|option| option["options"].as_array())
            .into_iter()
            .flatten()
        {
            if let (Some(id), Some(name)) = (item["value"].as_str(), item["name"].as_str()) {
                effort_labels.insert(id.to_owned(), name.to_owned());
            }
        }

        let mut variants = Vec::new();
        for entry in ready["models"]["availableModels"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let (Some(model_id), Some(name)) = (entry["modelId"].as_str(), entry["name"].as_str())
            else {
                continue;
            };
            let (base_id, effort) = split_variant(model_id, &base_ids);
            variants.push(ModelVariant {
                model_id: model_id.to_owned(),
                name: name.to_owned(),
                base_id,
                effort,
            });
        }

        Self {
            variants,
            default_base_model: model_option
                .and_then(|option| option["currentValue"].as_str())
                .map(str::to_owned),
            default_effort: thought_option
                .and_then(|option| option["currentValue"].as_str())
                .map(str::to_owned),
            effort_labels,
        }
    }

    /// Resolve a `settings.json` `"model"` label (e.g. `"Gemini 4 Neon (XHigh)"`) to
    /// `(base_model_id, effort_id)`.
    pub(crate) fn resolve_saved_model(&self, label: &str) -> Option<(&str, Option<&str>)> {
        let wanted = label.trim();
        if wanted.is_empty() {
            return None;
        }
        let matched = self
            .variants
            .iter()
            .find(|variant| variant.name == wanted)
            .or_else(|| {
                self.variants
                    .iter()
                    .find(|variant| variant.name.eq_ignore_ascii_case(wanted))
            })
            .or_else(|| {
                self.variants
                    .iter()
                    .find(|variant| variant.model_id == wanted)
            })?;
        Some((matched.base_id.as_str(), matched.effort.as_deref()))
    }

    /// `settings` with an `agy --model` choice split as ACP takes it: the CLI names a model with
    /// its effort, as `agy models` lists it (`gemini-4-neon-xhigh`), and ACP chooses the two
    /// apart. An effort chosen on its own stays.
    pub(crate) fn split_cli_model(&self, settings: &Value) -> Value {
        let mut settings = settings.clone();
        let resolved = settings["model"].as_str().and_then(|model| {
            self.resolve_saved_model(model)
                .filter(|(base, _)| *base != model)
                .map(|(base, effort)| (base.to_owned(), effort.map(str::to_owned)))
        });
        if let Some((base, effort)) = resolved {
            settings["model"] = json!(base);
            if let Some(effort) = effort
                && settings["thinkingOptionId"]
                    .as_str()
                    .is_none_or(str::is_empty)
            {
                settings["thinkingOptionId"] = json!(effort);
            }
        }
        settings
    }

    /// Look up the exact `settings.json` label for `(base_id, effort)`.
    pub(crate) fn label_for(&self, base_id: &str, effort: Option<&str>) -> Option<&str> {
        self.variants
            .iter()
            .find(|variant| variant.base_id == base_id && variant.effort.as_deref() == effort)
            .map(|variant| variant.name.as_str())
    }

    /// Ordered thinking levels supported by `base_id`. Empty for fixed-effort models.
    pub(crate) fn efforts_for(&self, base_id: &str) -> Vec<(&'static str, String)> {
        let available: Vec<&str> = self
            .variants
            .iter()
            .filter(|variant| variant.base_id == base_id)
            .filter_map(|variant| variant.effort.as_deref())
            .collect();
        if available.is_empty() {
            return Vec::new();
        }
        EFFORT_ORDER
            .into_iter()
            .filter(|level| available.contains(level))
            .map(|level| {
                let label = self
                    .effort_labels
                    .get(level)
                    .cloned()
                    .unwrap_or_else(|| default_effort_label(level).into());
                (level, label)
            })
            .collect()
    }

    /// The default effort for `base_id` when none was chosen.
    pub(crate) fn default_effort_for(&self, base_id: &str) -> Option<&str> {
        let efforts: Vec<&str> = self
            .variants
            .iter()
            .filter(|variant| variant.base_id == base_id)
            .filter_map(|variant| variant.effort.as_deref())
            .collect();
        if efforts.is_empty() {
            return None;
        }
        if self.default_base_model.as_deref() == Some(base_id)
            && let Some(current) = self.default_effort.as_deref()
            && efforts.contains(&current)
        {
            return Some(current);
        }
        // `agy` lists Gemini defaults first (`high`/`medium`) and Claude variants ascending
        // (`low`, `medium`, `high`) while defaulting Claude models to `medium`.
        let first = efforts[0];
        if first == "low" && efforts.contains(&"medium") {
            Some("medium")
        } else {
            Some(first)
        }
    }

    pub(crate) fn has_base_model(&self, base_id: &str) -> bool {
        self.variants
            .iter()
            .any(|variant| variant.base_id == base_id)
    }

    /// Build Stoa's model catalog entries with exact per-model `thinkingOptions`,
    /// `defaultThinkingOptionId`, and `isDefault` (reflecting `saved` when provided).
    pub(crate) fn build_models(
        &self,
        provider: &str,
        ready: &Value,
        saved: Option<&SavedSettings>,
    ) -> Option<Vec<Value>> {
        if self.variants.is_empty() {
            return None;
        }
        let model_options = ready["configOptions"]
            .as_array()?
            .iter()
            .find(|option| option["category"] == "model")
            .and_then(|option| option["options"].as_array())?;
        if model_options.is_empty() {
            return None;
        }
        let saved_choice = saved
            .and_then(|settings| settings.model.as_deref())
            .and_then(|label| self.resolve_saved_model(label));
        let default_model = saved_choice
            .map(|(base, _)| base)
            .or(self.default_base_model.as_deref());

        let models = model_options
            .iter()
            .filter_map(|model| {
                let id = model["value"].as_str()?;
                let label = model["name"].as_str()?;
                let mut entry = json!({"provider":provider,"id":id,"label":label});
                if let Some(description) = model["description"].as_str() {
                    entry["description"] = json!(description);
                }
                let efforts = self.efforts_for(id);
                if !efforts.is_empty() {
                    let default_effort = saved_choice
                        .filter(|(saved_base, _)| *saved_base == id)
                        .and_then(|(_, effort)| effort)
                        .filter(|effort| efforts.iter().any(|(level, _)| level == effort))
                        .or_else(|| self.default_effort_for(id));
                    entry["thinkingOptions"] = json!(
                        efforts
                            .iter()
                            .map(|(level, name)| json!({"id":level,"label":name}))
                            .collect::<Vec<_>>()
                    );
                    if let Some(effort) = default_effort {
                        entry["defaultThinkingOptionId"] = json!(effort);
                    }
                }
                if default_model == Some(id) {
                    entry["isDefault"] = json!(true);
                }
                Some(entry)
            })
            .collect::<Vec<_>>();
        (!models.is_empty()).then_some(models)
    }

    /// Compute settings from `saved` that should be applied to an `agy acp` session
    /// without overriding any explicit user choice in `explicit`.
    pub(crate) fn initial_defaults(
        &self,
        saved: &SavedSettings,
        modes: &[Value],
        current_mode: Option<&str>,
        explicit: &Value,
    ) -> Value {
        let mut patch = Map::new();
        let has_explicit = |field: &str| explicit.get(field).is_some_and(|value| !value.is_null());

        if !has_explicit("modeId")
            && let Some(saved_mode) = saved.mode_id.as_deref()
            && modes.iter().any(|mode| mode["id"] == saved_mode)
            && current_mode != Some(saved_mode)
        {
            patch.insert("modeId".into(), json!(saved_mode));
        }

        let explicit_thinking = explicit
            .get("thinkingOptionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        if !has_explicit("model")
            && let Some(label) = saved.model.as_deref()
            && let Some((saved_base, saved_effort)) = self.resolve_saved_model(label)
        {
            let compatible_with_thinking = explicit_thinking.is_none_or(|wanted| {
                self.efforts_for(saved_base)
                    .iter()
                    .any(|(level, _)| *level == wanted)
            });
            let switching_model =
                compatible_with_thinking && self.default_base_model.as_deref() != Some(saved_base);
            if switching_model {
                patch.insert("model".into(), json!(saved_base));
            }
            if !has_explicit("thinkingOptionId")
                && let Some(effort) = saved_effort
                && (switching_model || self.default_effort.as_deref() != Some(effort))
            {
                patch.insert("thinkingOptionId".into(), json!(effort));
            }
        }

        Value::Object(patch)
    }
}

fn split_variant(model_id: &str, base_ids: &[String]) -> (String, Option<String>) {
    if base_ids.iter().any(|base| base == model_id) {
        return (model_id.to_owned(), None);
    }
    let mut best: Option<(&str, &str)> = None;
    for base in base_ids {
        if let Some(rest) = model_id.strip_prefix(base.as_str())
            && let Some(effort) = rest.strip_prefix('-')
            && EFFORT_ORDER.contains(&effort)
            && best.is_none_or(|(prev, _)| base.len() > prev.len())
        {
            best = Some((base.as_str(), effort));
        }
    }
    match best {
        Some((base, effort)) => (base.to_owned(), Some(effort.to_owned())),
        None => (model_id.to_owned(), None),
    }
}

/// Whether saving `choices` needs the Antigravity model variant catalog to map IDs to labels.
pub(crate) fn needs_catalog(choices: &Value) -> bool {
    let needs_model = choices
        .get("model")
        .is_some_and(|value| value.as_str().is_some_and(|s| !s.trim().is_empty()));
    let needs_thinking = choices.get("thinkingOptionId").is_some();
    needs_model || needs_thinking
}

/// Check if `catalog` already contains the target model named in `choices` (so a cache hit avoids
/// spawning `agy acp`).
pub(crate) fn catalog_covers(catalog: &Catalog, choices: &Value, live: &LiveSelection) -> bool {
    if let Some(model) = choices
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return catalog.has_base_model(model);
    }
    if choices.get("thinkingOptionId").is_some() {
        let target = choices
            .get("thinkingModel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or(live.model.as_deref());
        return match target {
            Some(model) => catalog.has_base_model(model),
            None => !catalog.variants.is_empty(),
        };
    }
    true
}

/// Save Stoa's chosen model, effort, and/or mode into Antigravity's `settings.json`.
pub(crate) fn save_settings(
    path: &Path,
    choices: &Value,
    live: &LiveSelection,
    catalog: Option<&Catalog>,
) -> DaemonResult<Value> {
    let mut saved: Vec<&'static str> = Vec::new();
    let mut session_only: Vec<Value> = Vec::new();
    let mut model_edit: Option<Option<String>> = None;
    let mut mode_edit: Option<Option<String>> = None;

    let existing = read_saved_from(path);
    let existing_model = existing
        .model
        .as_deref()
        .and_then(|label| catalog.and_then(|cat| cat.resolve_saved_model(label)));

    if let Some(model_choice) = choices.get("model") {
        let chosen = model_choice
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        match chosen {
            None => {
                model_edit = Some(None);
                saved.push("model");
            }
            Some(base_id) => {
                let explicit_effort = choices
                    .get("thinkingOptionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && *value != "default");
                if let Some(cat) = catalog {
                    let efforts = cat.efforts_for(base_id);
                    let target_effort = if efforts.is_empty() {
                        None
                    } else {
                        explicit_effort
                            .filter(|level| efforts.iter().any(|(offered, _)| offered == level))
                            .or_else(|| {
                                live.thinking
                                    .as_deref()
                                    .filter(|_| live.model.as_deref() == Some(base_id))
                                    .filter(|level| {
                                        efforts.iter().any(|(offered, _)| offered == level)
                                    })
                            })
                            .or_else(|| {
                                existing_model
                                    .filter(|(existing_base, _)| *existing_base == base_id)
                                    .and_then(|(_, effort)| effort)
                                    .filter(|level| {
                                        efforts.iter().any(|(offered, _)| offered == level)
                                    })
                            })
                            .or_else(|| cat.default_effort_for(base_id))
                    };
                    if let Some(label) = cat.label_for(base_id, target_effort) {
                        model_edit = Some(Some(label.to_owned()));
                        saved.push("model");
                        if choices.get("thinkingOptionId").is_some() {
                            saved.push("thinking");
                        }
                    } else {
                        session_only
                            .push(json!({"setting":"model","reason":"value-not-persistable"}));
                    }
                } else {
                    session_only.push(json!({"setting":"model","reason":"no-mechanism"}));
                }
            }
        }
    } else if let Some(effort_choice) = choices.get("thinkingOptionId") {
        if let Some(cat) = catalog {
            let base_id = choices
                .get("thinkingModel")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .or(live.model.as_deref())
                .or_else(|| existing_model.map(|(base, _)| base))
                .or(cat.default_base_model.as_deref());
            let wanted = effort_choice
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty() && *value != "default");
            let label = base_id.and_then(|base| {
                let effort = wanted.or_else(|| cat.default_effort_for(base))?;
                cat.label_for(base, Some(effort))
            });
            if let Some(label) = label {
                model_edit = Some(Some(label.to_owned()));
                saved.push("thinking");
            } else {
                session_only.push(json!({"setting":"thinking","reason":"value-not-persistable"}));
            }
        } else {
            session_only.push(json!({"setting":"thinking","reason":"no-mechanism"}));
        }
    }

    if let Some(mode_choice) = choices.get("modeId") {
        if mode_choice.is_null() {
            mode_edit = Some(None);
            saved.push("mode");
        } else if let Some(mapped) = mode_choice.as_str().and_then(acp_mode_to_agent_mode) {
            mode_edit = Some(Some(mapped.to_owned()));
            saved.push("mode");
        } else {
            session_only.push(json!({"setting":"mode","reason":"value-not-persistable"}));
        }
    }

    if let Some(options) = choices["options"].as_object() {
        for key in options.keys() {
            session_only.push(json!({"setting":format!("option:{key}"),"reason":"no-mechanism"}));
        }
    }

    if model_edit.is_some() || mode_edit.is_some() {
        edit_json_file(path, |object| {
            if let Some(edit) = &model_edit {
                match edit {
                    Some(label) => {
                        object.insert("model".into(), json!(label));
                    }
                    None => {
                        object.remove("model");
                    }
                }
            }
            if let Some(edit) = &mode_edit {
                match edit {
                    Some(mode) => {
                        object.insert("agentMode".into(), json!(mode));
                    }
                    None => {
                        object.remove("agentMode");
                    }
                }
            }
        })?;
    }

    Ok(json!({"saved":saved,"overridden":[],"sessionOnly":session_only}))
}

fn edit_json_file(path: &Path, mutate: impl Fn(&mut Map<String, Value>)) -> DaemonResult<()> {
    use std::io::Write;
    let target = resolve_write_target(path)?;
    if let Some(parent) = target.parent() {
        create_dir_secure(parent)?;
    }
    for _ in 0..3 {
        let original = match std::fs::read(&target) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let mut object = match &original {
            Some(bytes) => {
                let text = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
                let parsed: Value = serde_json::from_slice(text).map_err(|error| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.antigravity.settingsUnreadable",
                        error = error
                    ))
                })?;
                parsed.as_object().cloned().ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.antigravity.settingsNotObject"
                    ))
                })?
            }
            None => Map::new(),
        };
        mutate(&mut object);
        let serialized = serde_json::to_vec_pretty(&Value::Object(object))?;

        let temp = target.with_file_name(format!(".settings.{}.json", uuid::Uuid::new_v4()));
        let write_result = (|| -> DaemonResult<bool> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
                let mode = std::fs::metadata(&target)
                    .ok()
                    .map(|meta| meta.permissions().mode() & 0o777)
                    .unwrap_or(0o600);
                options.mode(mode);
            }
            let mut file = options.open(&temp)?;
            file.write_all(&serialized)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            let changed = match std::fs::read(&target) {
                Ok(bytes) => Some(bytes) != original,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => original.is_some(),
                Err(error) => return Err(error.into()),
            };
            if changed {
                return Ok(false);
            }
            std::fs::rename(&temp, &target)?;
            Ok(true)
        })();
        let _ = std::fs::remove_file(&temp);
        if write_result? {
            return Ok(());
        }
    }
    Err(DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.antigravity.settingsChanged"
    )))
}

/// Follow an existing symlink target so saving preserves the symlink itself.
fn resolve_write_target(path: &Path) -> DaemonResult<PathBuf> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => match std::fs::canonicalize(path) {
            Ok(resolved) => Ok(resolved),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let link = std::fs::read_link(path)?;
                if link.is_absolute() {
                    Ok(link)
                } else {
                    Ok(path.parent().unwrap_or_else(|| Path::new(".")).join(link))
                }
            }
            Err(error) => Err(error.into()),
        },
        Ok(meta) if !meta.is_file() => Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.antigravity.settingsNotFile"
        ))),
        Ok(_) => Ok(path.to_path_buf()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(path.to_path_buf()),
        Err(error) => Err(error.into()),
    }
}

fn create_dir_secure(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder.create(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ready() -> Value {
        json!({
            "models": {
                "currentModelId": "gemini-4-neon-high",
                "availableModels": [
                    {"modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"},
                    {"modelId": "gemini-4-neon-xhigh", "name": "Gemini 4 Neon (XHigh)"},
                    {"modelId": "gemini-4-neon-medium", "name": "Gemini 4 Neon (Medium)"},
                    {"modelId": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)"},
                    {"modelId": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)"},
                    {"modelId": "claude-opus-5-5-low", "name": "Claude Opus 5.5 (Low)"},
                    {"modelId": "claude-opus-5-5-medium", "name": "Claude Opus 5.5 (Medium)"},
                    {"modelId": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)"},
                    {"modelId": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)"}
                ]
            },
            "modes": {
                "currentModeId": "default",
                "availableModes": [
                    {"id": "default", "name": "Default"},
                    {"id": "accept-edits", "name": "Accept edits"},
                    {"id": "auto", "name": "Auto"},
                    {"id": "plan", "name": "Plan"}
                ]
            },
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "currentValue": "gemini-4-neon",
                    "options": [
                        {"value": "gemini-4-neon", "name": "Gemini 4 Neon"},
                        {"value": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)"},
                        {"value": "claude-opus-5-5", "name": "Claude Opus 5.5"},
                        {"value": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)"}
                    ]
                },
                {
                    "id": "thought_level",
                    "category": "thought_level",
                    "currentValue": "high",
                    "options": [
                        {"value": "low", "name": "Low"},
                        {"value": "medium", "name": "Medium"},
                        {"value": "high", "name": "High"},
                        {"value": "xhigh", "name": "Extra"}
                    ]
                },
                {
                    "id": "mode",
                    "category": "mode",
                    "currentValue": "default",
                    "options": [
                        {"value": "default", "name": "Default"},
                        {"value": "accept-edits", "name": "Accept edits"},
                        {"value": "auto", "name": "Auto"},
                        {"value": "plan", "name": "Plan"}
                    ]
                }
            ]
        })
    }

    #[test]
    fn resolves_default_and_flag_overridden_settings_paths() {
        let env = ShellEnvironment::from([("HOME".into(), "/home/tester".into())]);
        assert_eq!(
            settings_path(&env, &["acp".into()]),
            Some(PathBuf::from(
                "/home/tester/.gemini/antigravity-cli/settings.json"
            ))
        );
        assert_eq!(
            settings_path(
                &env,
                &[
                    "acp".into(),
                    "--gemini-dir=.custom-gemini".into(),
                    "--app-data-dir".into(),
                    "alt-cli".into(),
                    "--cli_dir_name=sub".into(),
                ]
            ),
            Some(PathBuf::from(
                "/home/tester/.custom-gemini/alt-cli/sub/settings.json"
            ))
        );
    }

    #[test]
    fn a_cli_model_with_its_effort_splits_as_acp_takes_them() {
        let catalog = Catalog::from_ready(&sample_ready());
        assert_eq!(
            catalog.split_cli_model(&json!({"model":"gemini-4-neon-xhigh"})),
            json!({"model":"gemini-4-neon","thinkingOptionId":"xhigh"})
        );
        assert_eq!(
            catalog
                .split_cli_model(&json!({"model":"gemini-4-neon-xhigh","thinkingOptionId":"low"})),
            json!({"model":"gemini-4-neon","thinkingOptionId":"low"})
        );
        // A base model is already what ACP takes.
        assert_eq!(
            catalog.split_cli_model(&json!({"model":"gemini-4-neon"})),
            json!({"model":"gemini-4-neon"})
        );
    }

    #[test]
    fn builds_per_model_thinking_options_and_applies_saved_defaults() {
        let ready = sample_ready();
        let catalog = Catalog::from_ready(&ready);
        let saved = SavedSettings {
            model: Some("Claude Opus 5.5 (High)".into()),
            mode_id: Some("auto".into()),
        };
        let models = catalog
            .build_models("antigravity", &ready, Some(&saved))
            .unwrap();
        // Gemini 4 Neon has 4 efforts, not marked default when Claude is saved.
        assert!(models[0].get("isDefault").is_none());
        assert_eq!(models[0]["thinkingOptions"].as_array().unwrap().len(), 4);
        assert_eq!(models[0]["defaultThinkingOptionId"], "high");
        // Orchestrator has no thinkingOptions.
        assert!(models[1].get("thinkingOptions").is_none());
        // Claude Opus has 3 efforts (no xhigh) and carries the saved default + effort.
        assert_eq!(models[2]["isDefault"], true);
        assert_eq!(models[2]["defaultThinkingOptionId"], "high");
        assert_eq!(models[2]["thinkingOptions"].as_array().unwrap().len(), 3);
        // GPT-OSS has no thinkingOptions.
        assert!(models[3].get("thinkingOptions").is_none());
    }

    #[test]
    fn computes_initial_defaults_only_for_unchosen_explicitly_saved_fields() {
        let ready = sample_ready();
        let catalog = Catalog::from_ready(&ready);
        let modes = ready["modes"]["availableModes"].as_array().unwrap();
        let saved = SavedSettings {
            model: Some("Claude Opus 5.5 (Low)".into()),
            mode_id: Some("auto".into()),
        };
        assert_eq!(
            catalog.initial_defaults(&saved, modes, Some("default"), &json!({})),
            json!({"modeId": "auto", "model": "claude-opus-5-5", "thinkingOptionId": "low"})
        );
        // Explicit thinking overrides saved effort while keeping saved model.
        assert_eq!(
            catalog.initial_defaults(
                &saved,
                modes,
                Some("default"),
                &json!({"thinkingOptionId": "high"})
            ),
            json!({"modeId": "auto", "model": "claude-opus-5-5"})
        );
        // Explicit model overrides both saved model and saved effort.
        assert_eq!(
            catalog.initial_defaults(
                &saved,
                modes,
                Some("default"),
                &json!({"model": "gemini-pro-orchestrator-neon"})
            ),
            json!({"modeId": "auto"})
        );
        // Absent agentMode in settings.json never guesses auto.
        let no_mode = SavedSettings {
            model: Some("Gemini 4 Neon (XHigh)".into()),
            mode_id: None,
        };
        assert_eq!(
            catalog.initial_defaults(&no_mode, modes, Some("default"), &json!({})),
            json!({"thinkingOptionId": "xhigh"})
        );
        // Saved model incompatible with an explicit thinking level is not forced over it.
        assert_eq!(
            catalog.initial_defaults(
                &saved,
                modes,
                Some("default"),
                &json!({"thinkingOptionId": "xhigh"})
            ),
            json!({"modeId": "auto"})
        );
        let orchestrator = SavedSettings {
            model: Some("Orchestrator (Neon)".into()),
            mode_id: Some("auto".into()),
        };
        assert_eq!(
            catalog.initial_defaults(
                &orchestrator,
                modes,
                Some("default"),
                &json!({"thinkingOptionId": "xhigh"})
            ),
            json!({"modeId": "auto"})
        );
    }

    #[test]
    fn saves_model_effort_and_mode_in_agy_format_keeping_unknown_keys() {
        let root = std::env::temp_dir().join(format!("stoa-agy-settings-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("settings.json");
        std::fs::write(
            &path,
            b"\xEF\xBB\xBF{\"$schema\":\"https://antigravity.google/schemas/v1/settings.json\",\"colorScheme\":\"tokyo night\"}\n",
        )
        .unwrap();
        let catalog = Catalog::from_ready(&sample_ready());

        // Save model pick on a draft (uses model's default effort).
        let outcome = save_settings(
            &path,
            &json!({"model": "claude-opus-5-5"}),
            &LiveSelection::default(),
            Some(&catalog),
        )
        .unwrap();
        assert_eq!(outcome["saved"], json!(["model"]));
        let parsed: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed["model"], "Claude Opus 5.5 (Medium)");
        assert_eq!(parsed["colorScheme"], "tokyo night");
        assert_eq!(
            parsed["$schema"],
            "https://antigravity.google/schemas/v1/settings.json"
        );

        // Save effort pick without thinkingModel (reads existing saved model from settings.json).
        let outcome = save_settings(
            &path,
            &json!({"thinkingOptionId": "high"}),
            &LiveSelection::default(),
            Some(&catalog),
        )
        .unwrap();
        assert_eq!(outcome["saved"], json!(["thinking"]));
        assert_eq!(
            read_saved_from(&path),
            SavedSettings {
                model: Some("Claude Opus 5.5 (High)".into()),
                mode_id: None,
            }
        );

        // Save fixed-effort model (Orchestrator) and auto mode.
        let outcome = save_settings(
            &path,
            &json!({"model": "gemini-pro-orchestrator-neon", "modeId": "auto"}),
            &LiveSelection::default(),
            Some(&catalog),
        )
        .unwrap();
        assert_eq!(outcome["saved"], json!(["model", "mode"]));
        assert_eq!(
            read_saved_from(&path),
            SavedSettings {
                model: Some("Orchestrator (Neon)".into()),
                mode_id: Some("auto".into()),
            }
        );

        // Saving default mode writes explicit empty string `""` as agy /config does.
        let outcome = save_settings(
            &path,
            &json!({"modeId": "default"}),
            &LiveSelection::default(),
            Some(&catalog),
        )
        .unwrap();
        assert_eq!(outcome["saved"], json!(["mode"]));
        let parsed: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed["agentMode"], "");
        assert_eq!(read_saved_from(&path).mode_id.as_deref(), Some("default"));

        // Non-persistable option reports sessionOnly without erroring.
        let outcome = save_settings(
            &path,
            &json!({"options": {"auto_accept": true}}),
            &LiveSelection::default(),
            Some(&catalog),
        )
        .unwrap();
        assert_eq!(
            outcome["sessionOnly"],
            json!([{"setting": "option:auto_accept", "reason": "no-mechanism"}])
        );

        // Saving a model pick on a running Pane uses the live effort agy acp settled on.
        let outcome = save_settings(
            &path,
            &json!({"model": "claude-opus-5-5"}),
            &LiveSelection {
                model: Some("claude-opus-5-5".into()),
                thinking: Some("low".into()),
            },
            Some(&catalog),
        )
        .unwrap();
        assert_eq!(outcome["saved"], json!(["model"]));
        assert_eq!(
            read_saved_from(&path).model.as_deref(),
            Some("Claude Opus 5.5 (Low)")
        );

        // Corrupted settings.json is left untouched.
        std::fs::write(&path, b"{not json").unwrap();
        assert!(
            save_settings(
                &path,
                &json!({"modeId": "plan"}),
                &LiveSelection::default(),
                Some(&catalog),
            )
            .is_err()
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"{not json");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn saving_preserves_symlinks_and_private_permissions() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};
        let root = std::env::temp_dir().join(format!("stoa-agy-link-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("real-settings.json");
        let link = root.join("settings.json");
        symlink(&target, &link).unwrap();

        save_settings(
            &link,
            &json!({"modeId": "accept-edits"}),
            &LiveSelection::default(),
            None,
        )
        .unwrap();
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            read_saved_from(&link).mode_id.as_deref(),
            Some("accept-edits")
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
