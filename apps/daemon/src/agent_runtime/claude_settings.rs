//! Saves the model, permission mode, thinking effort and Fast mode a person picks for a Claude Code
//! session where Claude Code keeps them itself: the user settings file, written in the form
//! `/model`, `/effort`, `/fast` and `/config` write, so a session started in the terminal sees the
//! same choice. Then names each saved value that another settings layer (project, local or managed
//! policy) or an environment variable overrides, and each choice that only lasts for the session.
use super::json_file::{self, Json};
use crate::{
    agent::{ShellEnvironment, native_claude},
    error::DaemonResult,
};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

type Settings = Map<String, Value>;

/// Saves `choices` for sessions in `cwd`. `advertised` is Claude Code's model menu.
pub(crate) fn save(
    cwd: &Path,
    env: &ShellEnvironment,
    choices: &Value,
    advertised: &[Value],
) -> DaemonResult<Value> {
    save_under(cwd, env, choices, advertised, managed_policy().as_ref())
}

/// [`save`] on a machine whose managed policy is `managed`.
fn save_under(
    cwd: &Path,
    env: &ShellEnvironment,
    choices: &Value,
    advertised: &[Value],
    managed: Option<&Settings>,
) -> DaemonResult<Value> {
    let menu = Menu::of(advertised);
    let mut edits = Vec::new();
    let mut session_only = Vec::new();
    if let Some(model) = choices.get("model") {
        let value = non_empty(model).map(|model| json!(menu.saved_name(model)));
        edits.push(Edit::new(&["model"], value, "model"));
    }
    if let Some(mode) = choices.get("modeId") {
        let value = (!mode.is_null()).then(|| mode.clone());
        edits.push(Edit::new(&["permissions", "defaultMode"], value, "mode"));
    }
    if let Some(effort) = choices.get("thinkingOptionId") {
        let value = match effort {
            Value::Null => Some(None),
            Value::String(level) if level == "default" => Some(None),
            Value::String(level) if EFFORTS.contains(&level.as_str()) => Some(Some(effort.clone())),
            _ => None,
        };
        let target = value.and_then(|value| {
            let model = effort_model(choices, &layers(cwd, env, managed), &menu)?;
            Some((model, value))
        });
        match target {
            Some((model, value)) => edits.push(Edit::new(
                &["modelSettings", &model, "effortLevel"],
                value,
                "thinking",
            )),
            None => {
                session_only.push(json!({"setting": "thinking", "reason": "value-not-persistable"}))
            }
        }
    }
    if let Some(options) = choices.get("options").and_then(Value::as_object) {
        for (name, value) in options {
            if name == "fast_mode" {
                let value = value.as_bool().map(Value::Bool);
                edits.push(Edit::new(&["fastMode"], value, "option:fast_mode"));
            } else {
                session_only
                    .push(json!({"setting": format!("option:{name}"), "reason": "no-mechanism"}));
            }
        }
    }
    if edits.is_empty() {
        return Ok(json!({"saved": [], "overridden": [], "sessionOnly": session_only}));
    }
    json_file::edit(&user_file(cwd, env), |settings| {
        for edit in &edits {
            let path = edit.path.iter().map(String::as_str).collect::<Vec<_>>();
            settings.set(&path, edit.value.as_ref().map(Json::from));
        }
    })?;
    let layers = layers(cwd, env, managed);
    let overridden = edits
        .iter()
        .filter_map(|edit| override_of(edit, env, &layers))
        .collect::<Vec<_>>();
    Ok(json!({
        "saved": edits.iter().map(|edit| edit.setting).collect::<Vec<_>>(),
        "overridden": overridden,
        "sessionOnly": session_only,
    }))
}

const EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];

const MODES: [&str; 6] = [
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "default",
    "dontAsk",
    "plan",
];

fn non_empty(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

/// One key of the user settings file to set (or remove, with no value).
struct Edit {
    path: Vec<String>,
    value: Option<Value>,
    setting: &'static str,
}

impl Edit {
    fn new(path: &[&str], value: Option<Value>, setting: &'static str) -> Self {
        Edit {
            path: path.iter().map(|key| (*key).to_owned()).collect(),
            value,
            setting,
        }
    }
}

/// What overrides a saved edit: an environment variable, or a layer above the user file.
fn override_of(edit: &Edit, env: &ShellEnvironment, layers: &[Layer]) -> Option<Value> {
    let variable = match edit.setting {
        "model" => Some("ANTHROPIC_MODEL"),
        "thinking" => Some("CLAUDE_CODE_EFFORT_LEVEL"),
        _ => None,
    };
    if let Some(variable) = variable
        && native_claude::variable(env, variable).is_some_and(|value| !value.is_empty())
    {
        return Some(json!({"setting": edit.setting, "by": "environment", "variable": variable}));
    }
    let layer = layers
        .iter()
        .rev()
        .find(|layer| contains(&layer.settings, &edit.path))?;
    if layer.kind == "user" {
        return None;
    }
    let mut found = json!({"setting": edit.setting, "by": layer.kind});
    if let Some(path) = &layer.path {
        found["path"] = json!(path.to_string_lossy());
    }
    Some(found)
}

fn contains(settings: &Settings, path: &[String]) -> bool {
    let Some((last, parents)) = path.split_last() else {
        return false;
    };
    let mut current = settings;
    for key in parents {
        match current.get(key) {
            Some(Value::Object(next)) => current = next,
            _ => return false,
        }
    }
    current.contains_key(last)
}

// ---------------------------------------------------------------------------------------------
// Models

/// Claude Code's model menu: the account's default model and the aliases it offers.
struct Menu {
    default: Option<String>,
    aliases: Vec<(String, String)>,
}

impl Menu {
    fn of(advertised: &[Value]) -> Self {
        let mut menu = Menu {
            default: None,
            aliases: Vec::new(),
        };
        for item in advertised {
            let Some(resolved) = non_empty(&item["resolvedModel"]) else {
                continue;
            };
            let value = item["value"].as_str().unwrap_or_default();
            if value == "default" {
                menu.default = Some(resolved.to_owned());
            } else if value != resolved {
                menu.aliases.push((value.to_owned(), resolved.to_owned()));
            }
        }
        menu
    }

    fn resolved(&self, alias: &str) -> Option<&str> {
        self.aliases
            .iter()
            .find(|(name, _)| name == alias)
            .map(|(_, resolved)| resolved.as_str())
    }

    /// The name `/model` saves for `model`: its alias when the menu has one.
    fn saved_name(&self, model: &str) -> String {
        if self.resolved(model).is_some() {
            return model.to_owned();
        }
        self.aliases
            .iter()
            .find(|(_, resolved)| resolved == model)
            .map_or(model, |(name, _)| name.as_str())
            .to_owned()
    }
}

/// The canonical name of the model an effort choice is for, read from the settings as they were
/// before saving.
fn effort_model(choices: &Value, layers: &[Layer], menu: &Menu) -> Option<String> {
    let configured = || {
        layers
            .iter()
            .rev()
            .find_map(|layer| layer.settings.get("model").and_then(Value::as_str))
            .filter(|model| !model.is_empty())
            .map(str::to_owned)
    };
    let name = non_empty(&choices["thinkingModel"])
        .or_else(|| non_empty(&choices["model"]))
        .map(str::to_owned)
        .or_else(configured)
        .or_else(|| menu.default.clone())?;
    let model = if name == "default" {
        menu.default.clone()?
    } else {
        menu.resolved(&name).map_or(name.clone(), str::to_owned)
    };
    Some(canonical(&model))
}

/// The name `/effort` keys a model's settings under: without a `[1m]` window suffix or a date.
fn canonical(model: &str) -> String {
    let mut name = model.trim();
    if let Some(start) = name.len().checked_sub(4)
        && let Some(suffix) = name.get(start..)
        && suffix.eq_ignore_ascii_case("[1m]")
    {
        name = &name[..start];
    }
    if let Some((base, date)) = name.rsplit_once('-')
        && date.len() == 8
        && date.bytes().all(|byte| byte.is_ascii_digit())
    {
        name = base;
    }
    name.to_owned()
}

// ---------------------------------------------------------------------------------------------
// Settings layers

struct Layer {
    kind: &'static str,
    path: Option<PathBuf>,
    settings: Settings,
}

/// Match the settings layers of the native updater, run from the user's home.
pub(super) fn update_channel(cwd: &Path, env: &ShellEnvironment) -> Option<&'static str> {
    channel_from(&layers(cwd, env, managed_policy().as_ref()))
}

fn channel_from(settings: &[Layer]) -> Option<&'static str> {
    match settings
        .iter()
        .rev()
        .find_map(|layer| layer.settings.get("autoUpdatesChannel"))
    {
        None => Some("latest"),
        Some(value) => match value.as_str()? {
            "latest" => Some("latest"),
            "stable" => Some("stable"),
            _ => None,
        },
    }
}

fn user_file(cwd: &Path, env: &ShellEnvironment) -> PathBuf {
    cwd.join(native_claude::config_dir(env))
        .join("settings.json")
}

/// The settings layers that supply something, lowest precedence first. A file that two of the
/// paths name (the user file, when `cwd` is the home folder) is read once, for the first of them.
fn layers(cwd: &Path, env: &ShellEnvironment, managed: Option<&Settings>) -> Vec<Layer> {
    let project = cwd.join(".claude");
    let candidates = [
        ("user", user_file(cwd, env)),
        ("project", project.join("settings.json")),
        ("local", project.join("settings.local.json")),
    ];
    let mut identities = HashSet::new();
    candidates
        .into_iter()
        .filter(|(_, path)| identities.insert(file_identity(path)))
        .filter_map(|(kind, path)| {
            let settings = read_settings(&path)?;
            Some(Layer {
                kind,
                path: Some(path),
                settings,
            })
        })
        .chain(managed.map(|settings| Layer {
            kind: "managed",
            path: None,
            settings: settings.clone(),
        }))
        .collect()
}

/// What tells two paths to the same file apart from others: where its links lead, or the path
/// itself for a file not there.
fn file_identity(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

const LARGEST_FILE: u64 = 2 * 1024 * 1024;

/// A settings file as Claude Code takes it, or `None` when it supplies nothing.
fn read_settings(path: &Path) -> Option<Settings> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > LARGEST_FILE {
        return None;
    }
    let text = json_file::decode(&std::fs::read(path).ok()?)?;
    if text.trim().is_empty() {
        return None;
    }
    validated(serde_json::from_str(&text).ok()?)
}

/// What a checked value must be.
#[derive(Clone, Copy)]
enum Expect {
    Text,
    Flag,
    Object,
    /// An object holding only objects.
    ObjectOfObjects,
    OneOf(&'static [&'static str]),
}

impl Expect {
    fn accepts(self, value: &Value) -> bool {
        match self {
            Expect::Text => value.is_string(),
            Expect::Flag => value.is_boolean(),
            Expect::Object => value.is_object(),
            Expect::ObjectOfObjects => value
                .as_object()
                .is_some_and(|fields| fields.values().all(Value::is_object)),
            Expect::OneOf(allowed) => value.as_str().is_some_and(|text| allowed.contains(&text)),
        }
    }
}

/// What Claude Code does with a file holding a value it does not accept.
#[derive(Clone, Copy, PartialEq)]
enum Otherwise {
    IgnoreFile,
    DropValue,
}

/// One schema rule: the key path it checks (`*` stands for every key of an object), an older
/// spelling read as the current one, what the value must be, and what happens when it is not.
struct Check {
    path: &'static [&'static str],
    renamed: Option<(&'static str, &'static str)>,
    expect: Expect,
    otherwise: Otherwise,
}

/// The schema rules for the keys this module reads, applied in order; a rule only sees what the
/// rules before it left. Other keys are not checked.
const CHECKS: &[Check] = &[
    Check {
        path: &["model"],
        renamed: None,
        expect: Expect::Text,
        otherwise: Otherwise::IgnoreFile,
    },
    Check {
        path: &["fastMode"],
        renamed: None,
        expect: Expect::Flag,
        otherwise: Otherwise::IgnoreFile,
    },
    Check {
        path: &["permissions"],
        renamed: None,
        expect: Expect::Object,
        otherwise: Otherwise::IgnoreFile,
    },
    Check {
        path: &["permissions", "defaultMode"],
        renamed: Some(("manual", "default")),
        expect: Expect::OneOf(&MODES),
        otherwise: Otherwise::IgnoreFile,
    },
    Check {
        path: &["modelSettings"],
        renamed: None,
        expect: Expect::ObjectOfObjects,
        otherwise: Otherwise::DropValue,
    },
    Check {
        path: &["modelSettings", "*", "effortLevel"],
        renamed: None,
        expect: Expect::OneOf(&EFFORTS),
        otherwise: Otherwise::DropValue,
    },
];

/// Settings with the values Claude Code would drop dropped, or `None` when it would ignore them all.
fn validated(value: Value) -> Option<Settings> {
    let Value::Object(mut settings) = value else {
        return None;
    };
    for check in CHECKS {
        if !enforce(&mut settings, check.path, check) {
            return None;
        }
    }
    (!settings.is_empty()).then_some(settings)
}

/// Applies `check` to whatever `path` reaches inside `object`; `false` when the file is ignored.
fn enforce(object: &mut Settings, path: &[&str], check: &Check) -> bool {
    let Some((step, rest)) = path.split_first() else {
        return true;
    };
    if rest.is_empty() {
        let Some(value) = object.get_mut(*step) else {
            return true;
        };
        if let Some((old, new)) = check.renamed
            && *value == old
        {
            *value = json!(new);
        }
        if check.expect.accepts(value) {
            return true;
        }
        object.remove(*step);
        return check.otherwise == Otherwise::DropValue;
    }
    let children: Vec<&mut Value> = if *step == "*" {
        object.values_mut().collect()
    } else {
        object.get_mut(*step).into_iter().collect()
    };
    children
        .into_iter()
        .filter_map(Value::as_object_mut)
        .all(|child| enforce(child, rest, check))
}

// ---------------------------------------------------------------------------------------------
// Managed policy

/// Where managed policy can come from, highest priority first.
#[derive(Clone, Copy)]
enum PolicySource {
    /// Device management: a configuration profile on macOS, the machine's registry on Windows.
    Device,
    /// `managed-settings.json` and `managed-settings.d` in the system folder.
    Files,
    /// The user's own registry policy on Windows, read only when no other source has policy.
    #[cfg(windows)]
    UserRegistry,
}

impl PolicySource {
    fn all() -> Vec<PolicySource> {
        #[cfg_attr(not(windows), expect(unused_mut))]
        let mut sources = vec![PolicySource::Device, PolicySource::Files];
        #[cfg(windows)]
        sources.push(PolicySource::UserRegistry);
        sources
    }

    fn only_without_others(self) -> bool {
        match self {
            PolicySource::Device | PolicySource::Files => false,
            #[cfg(windows)]
            PolicySource::UserRegistry => true,
        }
    }

    fn read(self) -> Option<Settings> {
        match self {
            PolicySource::Device => device_policy(),
            PolicySource::Files => managed_files(&managed_folder()),
            #[cfg(windows)]
            PolicySource::UserRegistry => {
                registry_policy(winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER))
            }
        }
    }
}

/// The managed-policy layer this machine has, if any.
fn managed_policy() -> Option<Settings> {
    let mut with_policy: Vec<Settings> = Vec::new();
    for source in PolicySource::all() {
        if source.only_without_others() && !with_policy.is_empty() {
            continue;
        }
        with_policy.extend(source.read().filter(has_policy));
    }
    combine_policy(with_policy)
}

/// One layer from the sources that have policy, highest priority first: the first of them, or all
/// of them merged (higher priority winning) when the first asks for a merge.
fn combine_policy(with_policy: Vec<Settings>) -> Option<Settings> {
    let merges = with_policy
        .first()?
        .get("managedSourcesBehavior")
        .is_some_and(|behavior| behavior == "merge");
    if !merges {
        return with_policy.into_iter().next();
    }
    with_policy.into_iter().rev().reduce(|mut lower, higher| {
        merge(&mut lower, &higher);
        lower
    })
}

/// Whether a source sets anything beyond how sources combine.
fn has_policy(settings: &Settings) -> bool {
    fn sets_something(value: &Value) -> bool {
        value
            .as_object()
            .is_none_or(|fields| fields.values().any(sets_something))
    }
    const ABOUT_SOURCES: [&str; 2] = ["managedSourcesBehavior", "wslInheritsWindowsSettings"];
    settings
        .iter()
        .filter(|(key, _)| !ABOUT_SOURCES.contains(&key.as_str()))
        .any(|(_, value)| sets_something(value))
}

/// Merges `higher` over `lower`, object by object.
fn merge(lower: &mut Settings, higher: &Settings) {
    for (key, value) in higher {
        match (lower.get_mut(key), value) {
            (Some(Value::Object(below)), Value::Object(above)) => merge(below, above),
            _ => {
                lower.insert(key.clone(), value.clone());
            }
        }
    }
}

fn managed_folder() -> PathBuf {
    if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/ClaudeCode")
    } else if cfg!(windows) {
        PathBuf::from(r"C:\Program Files\ClaudeCode")
    } else {
        PathBuf::from("/etc/claude-code")
    }
}

/// `managed-settings.json` and the `.json` files of `managed-settings.d`, merged in name order.
fn managed_files(folder: &Path) -> Option<Settings> {
    std::iter::once(folder.join("managed-settings.json"))
        .chain(drop_ins(&folder.join("managed-settings.d")))
        .filter_map(|file| read_settings(&file))
        .reduce(|mut merged, next| {
            merge(&mut merged, &next);
            merged
        })
}

/// The visible `.json` files of a drop-in folder, in name order.
fn drop_ins(folder: &Path) -> Vec<PathBuf> {
    let mut files = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|item| is_drop_in(&item.file_name()))
        .map(|item| item.path())
        .collect::<Vec<_>>();
    files.sort();
    files
}

/// Whether a file of a drop-in folder is read: a visible `.json` file whose name is valid UTF-8.
fn is_drop_in(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .is_some_and(|name| name.ends_with(".json") && !name.starts_with('.'))
}

#[cfg(target_os = "macos")]
fn device_policy() -> Option<Settings> {
    let folder = Path::new("/Library/Managed Preferences");
    let name = "com.anthropic.claudecode.plist";
    let user_plist = account_name().map(|user| folder.join(user).join(name));
    let json = user_plist
        .into_iter()
        .chain([folder.join(name)])
        .find_map(|plist| plist_json(&plist))?;
    validated(serde_json::from_slice(&json).ok()?)
}

/// A configuration profile's contents as JSON, when it is a file `plutil` can convert.
#[cfg(target_os = "macos")]
fn plist_json(plist: &Path) -> Option<Vec<u8>> {
    if !std::fs::metadata(plist).ok()?.is_file() {
        return None;
    }
    let output = crate::process::command("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-", "--"])
        .arg(plist)
        .output()
        .ok()?;
    output.status.success().then_some(output.stdout)
}

/// The current user's account name.
#[cfg(target_os = "macos")]
fn account_name() -> Option<String> {
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: an all-zero `passwd` is a valid value for `getpwuid_r` to fill in.
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer is valid for the call and `buffer.len()` is the buffer's real length.
    let status = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut entry,
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut found,
        )
    };
    if status != 0 || found.is_null() || entry.pw_name.is_null() {
        return None;
    }
    // SAFETY: `pw_name` points at a NUL-terminated string inside `buffer`, which is still alive.
    let name = unsafe { std::ffi::CStr::from_ptr(entry.pw_name) };
    Some(name.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn device_policy() -> Option<Settings> {
    registry_policy(winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE))
}

#[cfg(windows)]
fn registry_policy(root: winreg::RegKey) -> Option<Settings> {
    let key = root.open_subkey(r"SOFTWARE\Policies\ClaudeCode").ok()?;
    let text: String = key.get_value("Settings").ok()?;
    validated(serde_json::from_str(&text).ok()?)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn device_policy() -> Option<Settings> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("stoa-claude-settings-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn menu() -> Vec<Value> {
        vec![
            json!({"value": "default", "resolvedModel": "claude-opus-5-5[1m]"}),
            json!({"value": "sonnet", "resolvedModel": "claude-sonnet-5-5-20261101"}),
            json!({"value": "claude-haiku-5-5", "resolvedModel": "claude-haiku-5-5"}),
        ]
    }

    fn env(pairs: &[(&str, &Path)]) -> ShellEnvironment {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.to_string_lossy().into_owned()))
            .collect()
    }

    fn save(cwd: &Path, env: &ShellEnvironment, choices: Value) -> Value {
        save_under(cwd, env, &choices, &menu(), None).unwrap()
    }

    #[test]
    fn saving_writes_the_user_file_like_the_terminal_and_reports_what_wins_over_it() {
        let root = folder();
        let config = root.join("config");
        let project = root.join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".claude")).unwrap();
        std::fs::write(
            config.join("settings.json"),
            r#"{"theme":"dark","model":"opus"}"#,
        )
        .unwrap();
        let local = project.join(".claude/settings.local.json");
        std::fs::write(
            &local,
            "\u{feff}{\"permissions\":{\"defaultMode\":\"manual\"}}",
        )
        .unwrap();
        let mut env = env(&[("CLAUDE_CONFIG_DIR", &config)]);
        env.insert("CLAUDE_CODE_EFFORT_LEVEL".into(), "high".into());
        let outcome = save(
            &project,
            &env,
            json!({
                "model": "claude-sonnet-5-5-20261101",
                "modeId": "plan",
                "thinkingOptionId": "xhigh",
                "options": {"fast_mode": true, "other": 1},
            }),
        );
        assert_eq!(
            std::fs::read_to_string(config.join("settings.json")).unwrap(),
            "{\n  \"theme\": \"dark\",\n  \"model\": \"sonnet\",\n  \"permissions\": {\n    \"defaultMode\": \"plan\"\n  },\n  \"modelSettings\": {\n    \"claude-sonnet-5-5\": {\n      \"effortLevel\": \"xhigh\"\n    }\n  },\n  \"fastMode\": true\n}\n"
        );
        assert_eq!(
            outcome,
            json!({
                "saved": ["model", "mode", "thinking", "option:fast_mode"],
                "overridden": [
                    {"setting": "mode", "by": "local", "path": local.to_string_lossy()},
                    {"setting": "thinking", "by": "environment", "variable": "CLAUDE_CODE_EFFORT_LEVEL"},
                ],
                "sessionOnly": [{"setting": "option:other", "reason": "no-mechanism"}],
            })
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_effort_is_filed_under_the_model_in_use_or_the_account_default() {
        let root = folder();
        let config = root.join("config");
        std::fs::create_dir_all(&config).unwrap();
        let file = config.join("settings.json");
        let env = env(&[("CLAUDE_CONFIG_DIR", &config)]);
        let read = || serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap();
        save(&root, &env, json!({"thinkingOptionId": "low"}));
        assert_eq!(
            read()["modelSettings"],
            json!({"claude-opus-5-5": {"effortLevel": "low"}})
        );
        std::fs::write(&file, r#"{"model":"sonnet"}"#).unwrap();
        save(&root, &env, json!({"thinkingOptionId": "medium"}));
        assert_eq!(
            read()["modelSettings"],
            json!({"claude-sonnet-5-5": {"effortLevel": "medium"}})
        );
        let before = std::fs::read(&file).unwrap();
        assert_eq!(
            save(&root, &env, json!({"thinkingOptionId": "max"})),
            json!({
                "saved": [],
                "overridden": [],
                "sessionOnly": [{"setting": "thinking", "reason": "value-not-persistable"}],
            })
        );
        assert_eq!(std::fs::read(&file).unwrap(), before);
        save(
            &root,
            &env,
            json!({"thinkingOptionId": "default", "model": null}),
        );
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "{\n  \"modelSettings\": {\n    \"claude-sonnet-5-5\": {}\n  }\n}\n"
        );
        save(
            &root,
            &env,
            json!({"thinkingOptionId": "high", "thinkingModel": "claude-haiku-5-5", "model": "opus"}),
        );
        assert_eq!(
            read()["modelSettings"]["claude-haiku-5-5"],
            json!({"effortLevel": "high"})
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn canonical_names_drop_the_context_window_and_release_date() {
        for (model, expected) in [
            ("claude-opus-5-5[1M]", "claude-opus-5-5"),
            ("claude-sonnet-5-5-20261101", "claude-sonnet-5-5"),
            ("모델명", "모델명"),
            ("a가나", "a가나"),
        ] {
            assert_eq!(canonical(model), expected);
        }
    }

    #[test]
    fn invalid_settings_files_contribute_no_layer() {
        let root = folder();
        let file = root.join("settings.json");
        for text in [
            r#"{"model":null}"#,
            r#"{"model":"opus","permissions":{"defaultMode":"bogus"}}"#,
            "[1]",
            "  ",
            "{}",
        ] {
            std::fs::write(&file, text).unwrap();
            assert_eq!(read_settings(&file), None, "{text}");
        }
        for (text, expected) in [
            (
                r#"{"modelSettings":{"m":{"effortLevel":"bogus"}},"model":"opus"}"#,
                json!({"model": "opus", "modelSettings": {"m": {}}}),
            ),
            (
                "\u{feff}{\"permissions\":{\"defaultMode\":\"manual\"}}",
                json!({"permissions": {"defaultMode": "default"}}),
            ),
            (
                r#"{"modelSettings":{"m":"high"},"model":"opus"}"#,
                json!({"model": "opus"}),
            ),
        ] {
            std::fs::write(&file, text).unwrap();
            assert_eq!(
                read_settings(&file).map(Value::Object),
                Some(expected),
                "{text}"
            );
        }
        let mut large = r#"{"model":"opus","pad":""#.to_owned();
        large.push_str(&" ".repeat(LARGEST_FILE as usize));
        large.push_str("\"}");
        std::fs::write(&file, large).unwrap();
        assert_eq!(read_settings(&file), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn home_as_the_working_directory_gives_a_single_user_layer() {
        let root = folder();
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        std::fs::write(root.join(".claude/settings.json"), r#"{"model":"opus"}"#).unwrap();
        let env = env(&[("HOME", &root), ("USERPROFILE", &root)]);
        let kinds = layers(&root, &env, None)
            .iter()
            .map(|layer| layer.kind)
            .collect::<Vec<_>>();
        assert_eq!(kinds, ["user"]);
        assert_eq!(channel_from(&layers(&root, &env, None)), Some("latest"));
        std::fs::write(
            root.join(".claude/settings.json"),
            r#"{"autoUpdatesChannel":"stable"}"#,
        )
        .unwrap();
        assert_eq!(channel_from(&layers(&root, &env, None)), Some("stable"));
        let policy = Settings::from_iter([("autoUpdatesChannel".into(), json!("latest"))]);
        assert_eq!(
            channel_from(&layers(&root, &env, Some(&policy))),
            Some("latest")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn removals_and_the_layers_and_variables_over_them_are_reported() {
        let root = folder();
        let config = root.join("config");
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        std::fs::create_dir_all(&config).unwrap();
        let file = config.join("settings.json");
        std::fs::write(
            &file,
            r#"{"model":"opus","permissions":{"defaultMode":"plan"},"fastMode":true}"#,
        )
        .unwrap();
        let project = root.join(".claude/settings.json");
        std::fs::write(&project, r#"{"fastMode":false}"#).unwrap();
        let mut env = env(&[("CLAUDE_CONFIG_DIR", &config)]);
        env.insert("ANTHROPIC_MODEL".into(), "claude-opus-5-5".into());
        let managed = validated(json!({"permissions": {"defaultMode": "default"}})).unwrap();
        let outcome = save_under(
            &root,
            &env,
            &json!({"model": "sonnet", "modeId": null, "options": {"fast_mode": "yes"}}),
            &menu(),
            Some(&managed),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "{\n  \"model\": \"sonnet\",\n  \"permissions\": {}\n}\n"
        );
        assert_eq!(
            outcome["overridden"],
            json!([
                {"setting": "model", "by": "environment", "variable": "ANTHROPIC_MODEL"},
                {"setting": "mode", "by": "managed"},
                {"setting": "option:fast_mode", "by": "project", "path": project.to_string_lossy()},
            ])
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// The policy the sources give, as [`managed_policy`] combines them.
    fn choose(sources: Vec<Option<Settings>>) -> Option<Settings> {
        combine_policy(sources.into_iter().flatten().filter(has_policy).collect())
    }

    #[cfg(unix)]
    #[test]
    fn a_drop_in_whose_name_is_not_utf8_is_never_read() {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        let unreadable = OsStr::from_bytes(b"20-\xff.json");
        assert!(unreadable.to_string_lossy().ends_with(".json"));
        assert!(!is_drop_in(unreadable));
        assert!(is_drop_in(OsStr::new("10-a.json")));
        // macOS file systems refuse such a name; Linux ones keep it.
        #[cfg(target_os = "linux")]
        {
            let root = folder();
            std::fs::create_dir_all(root.join("managed-settings.d")).unwrap();
            std::fs::write(
                root.join("managed-settings.d/10-a.json"),
                r#"{"fastMode":true}"#,
            )
            .unwrap();
            std::fs::write(
                root.join("managed-settings.d").join(unreadable),
                r#"{"model":"opus"}"#,
            )
            .unwrap();
            assert_eq!(managed_files(&root), validated(json!({"fastMode": true})));
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn the_first_policy_source_wins_unless_it_asks_to_merge() {
        let source = |value: Value| validated(value);
        assert_eq!(
            choose(vec![
                source(json!({"managedSourcesBehavior": "merge", "permissions": {}})),
                source(json!({"model": "opus"})),
                source(json!({"model": "haiku", "fastMode": true})),
            ]),
            source(json!({"model": "opus"}))
        );
        assert_eq!(
            choose(vec![
                source(
                    json!({"managedSourcesBehavior": "merge", "permissions": {"defaultMode": "plan"}})
                ),
                None,
                source(
                    json!({"model": "haiku", "fastMode": true, "permissions": {"defaultMode": "auto", "allow": ["Bash"]}})
                ),
            ]),
            source(json!({
                "managedSourcesBehavior": "merge",
                "model": "haiku",
                "fastMode": true,
                "permissions": {"defaultMode": "plan", "allow": ["Bash"]},
            }))
        );
        assert_eq!(
            choose(vec![
                source(json!({"wslInheritsWindowsSettings": true})),
                None
            ]),
            None
        );
        let root = folder();
        std::fs::create_dir_all(root.join("managed-settings.d")).unwrap();
        std::fs::write(
            root.join("managed-settings.json"),
            r#"{"model":"opus","fastMode":true}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("managed-settings.d/20-b.json"),
            r#"{"model":"sonnet"}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("managed-settings.d/10-a.json"),
            r#"{"model":"haiku"}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("managed-settings.d/.hidden.json"),
            r#"{"model":"x"}"#,
        )
        .unwrap();
        assert_eq!(
            managed_files(&root),
            source(json!({"model": "sonnet", "fastMode": true}))
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
