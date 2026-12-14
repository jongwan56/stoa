//! Discover and update a Host's configured coding agents.
mod cli;
use std::path::Path;

use crate::error::{DaemonError, DaemonResult};
use crate::login_path::SearchPath;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use stoa_protocol::{HostAgentsAction, HostTitles};

/// An agent every Host offers. It can be turned off but not removed, and other agents can extend
/// it; its own entry in the provider configuration does not name `extends`.
pub(crate) struct Builtin {
    pub id: &'static str,
    pub label: &'static str,
    /// The executable a configured `command` does not replace.
    pub program: &'static str,
    /// The argument Stoa appends to start the agent's ACP server; `None` for an agent Stoa
    /// drives through its own protocol.
    pub acp: Option<&'static str>,
}

/// The built-in agents, in the order Host settings list them.
const BUILTINS: [Builtin; 4] = [
    Builtin {
        id: "claude",
        label: "Claude",
        program: "claude",
        acp: None,
    },
    Builtin {
        id: "codex",
        label: "Codex",
        program: "codex",
        acp: None,
    },
    Builtin {
        id: "copilot",
        label: "Copilot",
        program: "copilot",
        acp: Some("--acp"),
    },
    Builtin {
        id: "antigravity",
        label: "Antigravity",
        program: "agy",
        acp: Some("acp"),
    },
];

pub(crate) fn builtin(id: &str) -> Option<&'static Builtin> {
    BUILTINS.iter().find(|builtin| builtin.id == id)
}

/// Why a built-in agent's configured entry cannot be used.
pub(crate) fn builtin_entry_error(
    id: &str,
    options: &Value,
) -> Option<(String, stoa_protocol::AgentText)> {
    let builtin = builtin(id)?;
    options.get("extends").map(|_| {
        stoa_protocol::agent_text!(
            "daemonAgents.agents.builtinExtends",
            label = builtin.label,
            id = id
        )
    })
}

pub async fn host_agents(
    state_dir: &Path,
    action: Option<HostAgentsAction>,
) -> DaemonResult<Value> {
    let refresh = matches!(
        action,
        Some(HostAgentsAction::Refresh | HostAgentsAction::UpdateCli { .. })
    );
    let search = if refresh {
        crate::login_path::refresh().await
    } else {
        crate::login_path::current().await
    };
    if refresh {
        return cli::check(state_dir, search, action).await;
    }
    if let Some(action) = action {
        if let Some(result) = apply(state_dir, &search, action).await {
            return result;
        }
    } else if let Some(inventory) = standard_inventory(state_dir, &search).await {
        return Ok(inventory);
    }
    Err(DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.agents.settingsUnavailable"
    )))
}

pub(crate) async fn standard_inventory(state: &Path, login: &SearchPath) -> Option<Value> {
    let home = crate::agent_runtime::native::provider_home(state);
    let search_path = login.path.clone();
    let mut agents = stoa_text::spawn_blocking(move || inventory(&home, &search_path))
        .await
        .ok()??;
    if let Some(agy) = agents
        .iter_mut()
        .find(|agent| agent["id"] == "antigravity" && agent["available"] == true)
        && let Some(Err(error)) = super::native::antigravity_version(state).await
    {
        agy["available"] = json!(false);
        agy["error"] = json!(error.user_message());
        if let Some(said) = error.text() {
            agy["errorText"] = json!(said);
        }
    }
    let titles = titles(state).await.ok()?;
    Some(json!({"agents":agents,"searchPathError":login.error,"titles":titles}))
}

pub(crate) async fn apply(
    state: &Path,
    login: &SearchPath,
    action: HostAgentsAction,
) -> Option<DaemonResult<Value>> {
    if action == HostAgentsAction::Refresh {
        return None;
    }
    let home = crate::agent_runtime::native::provider_home(state);
    let path = login.path.clone();
    let changed = stoa_text::spawn_blocking(move || apply_config(&home, &path, &action))
        .await
        .ok()?;
    changed.map(|changed| {
        changed.map(|(agents, titles)| {
            json!({"agents":agents,"searchPathError":login.error,"titles":titles})
        })
    })
}

/// The Host's Titles setting; off until a person sets it ([`HostTitles::default`]).
pub(crate) async fn titles(state: &Path) -> DaemonResult<HostTitles> {
    let home = crate::agent_runtime::native::provider_home(state);
    stoa_text::spawn_blocking(move || stored_titles(&home))
        .await
        .map_err(|error| DaemonError::remote(error.to_string()))?
}

fn stored_titles(home: &Path) -> DaemonResult<HostTitles> {
    match std::fs::read(home.join("config.json")) {
        Ok(bytes) => Ok(serde_json::from_slice::<Config>(&bytes)?
            .titles
            .unwrap_or_default()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HostTitles::default()),
        Err(error) => Err(error.into()),
    }
}

/// The agent and names the setting carries. The model and effort are what the agent's catalog
/// offered, so they are checked only as names: the agent decides what it takes.
fn validate_titles(titles: &HostTitles) -> DaemonResult<()> {
    if !matches!(titles.agent.as_str(), "codex" | "claude") {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.titles.agentChoice"
        )));
    }
    let named = |value: &Option<String>| {
        value.as_ref().is_none_or(|value| {
            !value.trim().is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
        })
    };
    if !named(&titles.model) || !named(&titles.effort) {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.titles.namesTooLong"
        )));
    }
    Ok(())
}

pub(super) async fn save_provider_option(
    state: &Path,
    provider: &str,
    key: &str,
    value: Value,
) -> DaemonResult<()> {
    let home = crate::agent_runtime::native::provider_home(state);
    let provider = provider.to_owned();
    let key = key.to_owned();
    stoa_text::spawn_blocking(move || save_provider_option_at(&home, &provider, &key, &value))
        .await
        .map_err(|error| crate::error::DaemonError::remote(error.to_string()))?
}

fn save_provider_option_at(
    home: &Path,
    provider: &str,
    key: &str,
    value: &Value,
) -> DaemonResult<()> {
    use crate::error::DaemonError;
    create_home(home)?;
    let config_path = home.join("config.json");
    if config_path
        .symlink_metadata()
        .is_ok_and(|info| !info.is_file())
    {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.agents.settingsNotFile"
        )));
    }
    let _lock = lock_config(home)?;
    for _ in 0..3 {
        let current = match std::fs::read(&config_path) {
            Ok(content) => Some(content),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let mut config = match current.as_ref() {
            Some(bytes) => serde_json::from_slice::<Config>(bytes)?,
            None => Config {
                version: Some(1),
                ..Config::default()
            },
        };
        if config.version.is_some_and(|version| version != 1) {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.agents.settingsVersion"
            )));
        }
        let providers = &mut config.agents.get_or_insert_with(Agents::default).providers;
        providers.set_option(provider, key, value)?;
        if save_config(&config_path, &config, current.as_deref())? {
            return Ok(());
        }
    }
    Err(DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.agents.settingsChanged"
    )))
}

fn apply_config(
    home: &Path,
    search: &std::ffi::OsStr,
    action: &HostAgentsAction,
) -> Option<DaemonResult<(Vec<Value>, HostTitles)>> {
    inventory(home, search)?;
    let config_path = home.join("config.json");
    if config_path
        .symlink_metadata()
        .is_ok_and(|info| !info.is_file())
    {
        return None;
    }
    create_home(home).ok()?;
    let _lock = lock_config(home).ok()?;
    for _ in 0..3 {
        let current = match std::fs::read(&config_path) {
            Ok(content) => Some(content),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return None,
        };
        let mut config = match current.as_ref() {
            Some(bytes) => serde_json::from_slice::<Config>(bytes).ok()?,
            None => Config {
                version: Some(1),
                ..Config::default()
            },
        };
        let path = search_directories(search);
        if config.version.is_some_and(|version| version != 1)
            || agents_from_config(&config, &path).is_none()
        {
            return None;
        }
        let changed = match action {
            HostAgentsAction::SetTitles { titles } => {
                validate_titles(titles).map(|()| config.titles = Some(titles.clone()))
            }
            action => config
                .agents
                .get_or_insert_with(Agents::default)
                .providers
                .change(action)?,
        };
        if let Err(error) = changed {
            return Some(Err(error));
        }
        let changed = save_config(&config_path, &config, current.as_deref());
        match changed {
            Ok(true) => {
                return Some(
                    agents_from_config(&config, &path)
                        .map(|agents| (agents, config.titles.clone().unwrap_or_default()))
                        .ok_or_else(|| {
                            crate::error::DaemonError::said(stoa_protocol::agent_text!(
                                "daemonAgents.agents.settingsReread"
                            ))
                        }),
                );
            }
            Ok(false) => {}
            Err(error) => return Some(Err(error)),
        }
    }
    None
}

fn save_config(path: &Path, config: &Config, expected: Option<&[u8]>) -> DaemonResult<bool> {
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt as _;
    let temp = path.with_file_name(format!(".config.{}.json", uuid::Uuid::new_v4()));
    let save = || -> DaemonResult<bool> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&temp)?;
        serde_json::to_writer_pretty(&mut file, config)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        let file_changed = match std::fs::read(path) {
            Ok(bytes) => Some(bytes.as_slice()) != expected,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => expected.is_some(),
            Err(error) => return Err(error.into()),
        };
        if file_changed {
            return Ok(false);
        }
        std::fs::rename(&temp, path)?;
        Ok(true)
    };
    let result = save();
    let _ = std::fs::remove_file(temp);
    result
}

fn inventory(home: &Path, path: &std::ffi::OsStr) -> Option<Vec<Value>> {
    let config = match std::fs::read(home.join("config.json")) {
        Ok(bytes) => serde_json::from_slice::<Config>(&bytes).ok()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Config::default(),
        Err(_) => return None,
    };
    if config.version.is_some_and(|version| version != 1) {
        return None;
    }
    agents_from_config(&config, &search_directories(path))
}

fn search_directories(path: &std::ffi::OsStr) -> Vec<std::path::PathBuf> {
    std::env::split_paths(path)
        .filter(|directory| directory.is_absolute())
        .collect()
}

fn agents_from_config(config: &Config, search: &[std::path::PathBuf]) -> Option<Vec<Value>> {
    let providers = config
        .agents
        .as_ref()
        .map_or(&[][..], |agents| agents.providers.0.as_slice());
    let mut agents = Vec::new();
    for Builtin {
        id, label, program, ..
    } in &BUILTINS
    {
        let options = providers
            .iter()
            .find(|(configured, _)| configured == id)
            .map_or(&Value::Null, |(_, options)| options);
        let shown = options["label"].as_str().unwrap_or(label);
        let enabled = options.get("enabled").map_or(Some(true), Value::as_bool)?;
        let mut agent =
            json!({"id":id,"label":shown,"enabled":enabled,"available":false,"custom":false});
        // The inventory reaches every device of the Host, each of which reads the sentence in its
        // own language.
        if let Some((error, said)) = builtin_entry_error(id, options) {
            agent["error"] = json!(error);
            agent["errorText"] = json!(said);
        } else {
            let program = first_command(options).unwrap_or(program);
            agent["available"] = json!(available_program(program, search, &Value::Null, options));
        }
        agents.push(agent);
    }
    for (id, options) in providers {
        if builtin(id).is_some() {
            continue;
        }
        let Some(base) = options["extends"].as_str() else {
            continue;
        };
        let configured = providers
            .iter()
            .find(|(candidate, _)| candidate == base)
            .map_or(&Value::Null, |(_, options)| options);
        let enabled = options.get("enabled").map_or(Some(true), Value::as_bool)?;
        let label = options["label"]
            .as_str()
            .filter(|label| !label.trim().is_empty())
            .unwrap_or(id);
        let known = base == "acp" || builtin(base).is_some();
        let mut agent =
            json!({"id":id,"label":label,"enabled":enabled,"available":false,"custom":true});
        if known {
            let program = first_command(options)
                .or_else(|| first_command(configured))
                .or(builtin(base).map(|builtin| builtin.program));
            agent["available"] = json!(
                program
                    .is_some_and(|program| available_program(program, search, configured, options))
            );
        } else {
            let (error, said) = stoa_protocol::agent_text!(
                "daemonAgents.agents.baseMissingEntry",
                label = label,
                base = base
            );
            agent["error"] = json!(error);
            agent["errorText"] = json!(said);
        }
        if let Some(command) = options.get("command") {
            agent["command"] = command.clone();
        }
        agents.push(agent);
    }
    Some(agents)
}

fn first_command(options: &Value) -> Option<&str> {
    options["command"]
        .as_array()?
        .first()?
        .as_str()
        .filter(|name| !name.trim().is_empty())
}

fn available_program(
    program: &str,
    search: &[std::path::PathBuf],
    base: &Value,
    own: &Value,
) -> bool {
    let path = own["env"]["PATH"]
        .as_str()
        .or_else(|| base["env"]["PATH"].as_str());
    if let Some(path) = path {
        executable(program, &search_directories(path.as_ref()))
    } else {
        executable(program, search)
    }
}

fn executable(program: &str, path: &[std::path::PathBuf]) -> bool {
    let filename = Path::new(program);
    if filename.is_absolute() {
        return runnable(filename);
    }
    !program.contains(['/', '\\'])
        && path
            .iter()
            .any(|directory| runnable(&directory.join(filename)))
}

#[cfg(unix)]
fn runnable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    file.metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(windows)]
fn runnable(file: &Path) -> bool {
    if file.extension().is_some() {
        return file.is_file();
    }
    ["exe", "com", "cmd", "bat"]
        .into_iter()
        .any(|extension| file.with_extension(extension).is_file())
}

fn create_home(home: &Path) -> std::io::Result<()> {
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(home)
}

fn lock_config(home: &Path) -> std::io::Result<std::fs::File> {
    use fs2::FileExt as _;
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW).mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let lock = options.open(home.join(".stoa-config.lock"))?;
    if !lock.metadata()?.is_file() {
        return Err(std::io::Error::other(
            "Provider configuration needs a regular lock file",
        ));
    }
    lock.lock_exclusive()?;
    Ok(lock)
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agents: Option<Agents>,
    /// Stoa's Titles setting for this Host.
    #[serde(skip_serializing_if = "Option::is_none")]
    titles: Option<HostTitles>,
    #[serde(flatten)]
    rest: BTreeMap<String, Value>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Agents {
    #[serde(default)]
    providers: Providers,
    #[serde(flatten)]
    rest: BTreeMap<String, Value>,
}

#[derive(Default)]
struct Providers(Vec<(String, Value)>);

impl Providers {
    fn change(&mut self, action: &HostAgentsAction) -> Option<DaemonResult<()>> {
        use crate::error::DaemonError;
        let result = match action {
            // The title setting is the Host's, not an agent's.
            HostAgentsAction::UpdateCli { .. } => return None,
            HostAgentsAction::Refresh | HostAgentsAction::SetTitles { .. } => Ok(()),
            HostAgentsAction::SetEnabled { id, enabled } => {
                if let Some((_, provider)) = self.0.iter_mut().find(|(key, _)| key == id) {
                    provider["enabled"] = json!(enabled);
                } else if builtin(id).is_some() {
                    self.0.push((id.clone(), json!({"enabled":enabled})));
                } else {
                    return Some(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.agents.unknown",
                        id = id
                    ))));
                }
                Ok(())
            }
            HostAgentsAction::Remove { id } => {
                if builtin(id).is_some() {
                    return Some(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.agents.removeCustomOnly"
                    ))));
                }
                let Some(index) = self.0.iter().position(|(key, _)| key == id) else {
                    return Some(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.agents.unknown",
                        id = id
                    ))));
                };
                self.0.remove(index);
                Ok(())
            }
            HostAgentsAction::AddCustom { label, command } => {
                let label = label.trim();
                if label.is_empty() {
                    return Some(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.agents.nameRequired"
                    ))));
                }
                let command = command
                    .iter()
                    .map(|part| part.trim())
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>();
                if command.is_empty() {
                    return Some(Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.agents.commandRequired"
                    ))));
                }
                let id = self.new_id(label);
                let provider = json!({"label":label,"extends":"acp","command":command});
                self.0.push((id, provider));
                Ok(())
            }
        };
        Some(result)
    }

    fn set_option(&mut self, id: &str, key: &str, value: &Value) -> DaemonResult<()> {
        use crate::error::DaemonError;
        if let Some((_, provider)) = self.0.iter_mut().find(|(entry, _)| entry == id) {
            let Some(object) = provider.as_object_mut() else {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.agents.entryInvalid",
                    id = id
                )));
            };
            let field = "options";
            if value.is_null() {
                if let Some(options) = object.get_mut(field).and_then(Value::as_object_mut) {
                    options.remove(key);
                    if options.is_empty() {
                        object.remove(field);
                    }
                }
                return Ok(());
            }
            let options = match object.get_mut(field) {
                Some(existing) if existing.is_object() => {
                    existing.as_object_mut().expect("object checked above")
                }
                Some(existing) if existing.is_null() => {
                    *existing = json!({});
                    existing.as_object_mut().expect("fresh object")
                }
                None => {
                    object.insert(field.into(), json!({}));
                    object
                        .get_mut(field)
                        .and_then(Value::as_object_mut)
                        .expect("inserted object")
                }
                Some(_) => {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.agents.optionsInvalid",
                        id = id
                    )));
                }
            };
            options.insert(key.into(), value.clone());
            return Ok(());
        }
        if builtin(id).is_some() {
            if !value.is_null() {
                self.0.push((id.to_owned(), json!({"options":{key:value}})));
            }
            return Ok(());
        }
        Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.agents.unknown",
            id = id
        )))
    }

    fn new_id(&self, label: &str) -> String {
        use unicode_normalization::UnicodeNormalization;
        let normalized = label
            .nfkd()
            .flat_map(char::to_lowercase)
            .collect::<String>();
        let slug = normalized
            .split(|ch: char| !ch.is_ascii_alphanumeric())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        let base = if slug.is_empty() {
            "agent".to_owned()
        } else if slug.as_bytes()[0].is_ascii_digit() {
            format!("agent-{slug}")
        } else {
            slug
        };
        let mut candidate = base.clone();
        for suffix in 2.. {
            if candidate != "acp"
                && builtin(&candidate).is_none()
                && !self.0.iter().any(|(id, _)| id == &candidate)
            {
                break;
            }
            candidate = format!("{base}-{suffix}");
        }
        candidate
    }
}

impl serde::Serialize for Providers {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut result = serializer.serialize_map(Some(self.0.len()))?;
        for (id, config) in &self.0 {
            result.serialize_entry(id, config)?;
        }
        result.end()
    }
}

impl<'de> serde::Deserialize<'de> for Providers {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        struct ProviderEntries;
        impl<'de> serde::de::Visitor<'de> for ProviderEntries {
            type Value = Providers;

            fn expecting(&self, text: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                text.write_str("a provider settings object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut items: A,
            ) -> Result<Providers, A::Error> {
                let mut providers = Vec::new();
                while let Some(setting) = items.next_entry()? {
                    providers.push(setting);
                }
                Ok(Providers(providers))
            }
        }
        input.deserialize_map(ProviderEntries)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn titles_stay_off_until_a_person_sets_them() {
        let home =
            std::env::temp_dir().join(format!("stoa-title-setting-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&home).unwrap();
        assert_eq!(stored_titles(&home).unwrap(), HostTitles::default());
        assert!(!HostTitles::default().enabled);
        let claude = HostTitles {
            enabled: true,
            agent: "claude".into(),
            model: Some("haiku".into()),
            effort: None,
        };
        let set = |titles: HostTitles| {
            apply_config(
                &home,
                "/usr/bin:/bin".as_ref(),
                &HostAgentsAction::SetTitles { titles },
            )
            .unwrap()
        };
        let (agents, titles) = set(claude.clone()).unwrap();
        assert_eq!(agents[0]["id"], "claude");
        assert_eq!(titles, claude);
        assert_eq!(stored_titles(&home).unwrap(), claude);
        let other = HostTitles {
            agent: "grok".into(),
            ..claude.clone()
        };
        assert!(set(other).is_err());
        // An effort the model's catalog advertises is taken whatever its name.
        let ultra = HostTitles {
            effort: Some("ultra".into()),
            ..claude.clone()
        };
        assert_eq!(set(ultra.clone()).unwrap().1, ultra);
        let blank = HostTitles {
            effort: Some(" ".into()),
            ..claude.clone()
        };
        assert!(set(blank).is_err());
        set(claude.clone()).unwrap();
        assert_eq!(stored_titles(&home).unwrap(), claude);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn absolute_custom_launchers_are_listed_in_configured_order() {
        let root =
            std::env::temp_dir().join(format!("stoa-custom-inventory-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("config.json"), br#"{
            "version":1,"agents":{"providers":{
                "z-provider":{"extends":"acp","label":"First","command":["/bin/sh","custom"]},
                "a-provider":{"extends":"acp","label":"Second","command":["/missing/command"],"enabled":false}
            }}
        }"#).unwrap();
        let agents = inventory(&root, "/usr/bin:/bin".as_ref()).unwrap();
        assert_eq!(agents[4]["id"], "z-provider");
        assert_eq!(agents[4]["available"], true);
        assert_eq!(agents[4]["command"], json!(["/bin/sh", "custom"]));
        assert_eq!(agents[5]["id"], "a-provider");
        assert_eq!(agents[5]["available"], false);
        assert_eq!(agents[5]["enabled"], false);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn antigravity_is_built_in_and_its_entry_cannot_extend_another_agent() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("stoa-agy-inventory-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("agy"), "").unwrap();
        std::fs::set_permissions(root.join("agy"), std::fs::Permissions::from_mode(0o700)).unwrap();
        let agents = inventory(&root, root.as_os_str()).unwrap();
        assert_eq!(
            agents[3],
            json!({
                "id":"antigravity","label":"Antigravity","enabled":true,"available":true,
                "custom":false
            })
        );
        std::fs::write(
            root.join("config.json"),
            br#"{"agents":{"providers":{
                "antigravity":{"extends":"acp","label":"Antigravity","command":["agy","acp"]}
            }}}"#,
        )
        .unwrap();
        let agents = inventory(&root, root.as_os_str()).unwrap();
        assert_eq!(agents.len(), 4);
        assert_eq!(agents[3]["available"], false);
        assert_eq!(agents[3]["custom"], false);
        assert!(agents[3]["error"].as_str().unwrap().contains("extends"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn standard_inventory_keeps_enabled_state_and_reports_launch_availability() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("stoa-host-registry-{}", uuid::Uuid::now_v7()));
        let home = crate::agent_runtime::native::provider_home(&root);
        let bin = root.join("bin");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(
            home.join("config.json"),
            br#"{"agents":{"providers":{"claude":{"enabled":false}}}}"#,
        )
        .unwrap();
        std::fs::write(bin.join("claude"), []).unwrap();
        std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o700))
            .unwrap();
        let login = SearchPath {
            path: bin.into_os_string(),
            env: Default::default(),
            error: Some("fixture".into()),
        };
        let inventory = standard_inventory(&root, &login).await.unwrap();
        assert_eq!(inventory["searchPathError"], "fixture");
        assert_eq!(
            inventory["agents"][0],
            json!({
                "id":"claude","label":"Claude","enabled":false,"available":true,"custom":false
            })
        );
        assert_eq!(inventory["agents"][1]["available"], false);
        assert_eq!(inventory["agents"][2]["id"], "copilot");
        assert_eq!(inventory["agents"][3]["id"], "antigravity");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn adding_disabling_and_removing_acp_agents_keeps_their_order_and_settings() {
        let root = std::env::temp_dir().join(format!("stoa-acp-config-{}", uuid::Uuid::now_v7()));
        let home = crate::agent_runtime::native::provider_home(&root);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.json"),
            br#"{
            "version":1,"agents":{"workspaceDefault":"kept","providers":{
                "z-agent":{"extends":"acp","label":"First","command":["/bin/sh","first"]},
                "a-agent":{"extends":"acp","label":"Second","command":["/bin/sh","second"]}
            }}
        }"#,
        )
        .unwrap();
        let login = SearchPath {
            path: "/usr/bin:/bin".into(),
            env: Default::default(),
            error: None,
        };
        let add = apply(
            &root,
            &login,
            HostAgentsAction::AddCustom {
                label: "  Z Agent  ".into(),
                command: vec!["  sh ".into(), "".into(), " third ".into()],
            },
        )
        .await
        .unwrap()
        .unwrap();
        let agents = add["agents"].as_array().unwrap();
        assert_eq!(agents[4]["id"], "z-agent");
        assert_eq!(agents[5]["id"], "a-agent");
        assert_eq!(agents[6]["id"], "z-agent-2");
        assert_eq!(agents[6]["available"], true);
        assert_eq!(agents[6]["command"], json!(["sh", "third"]));
        assert!(
            apply(
                &root,
                &login,
                HostAgentsAction::Remove { id: "codex".into() }
            )
            .await
            .unwrap()
            .is_err()
        );
        let disabled = apply(
            &root,
            &login,
            HostAgentsAction::SetEnabled {
                id: "z-agent-2".into(),
                enabled: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(disabled["agents"][6]["enabled"], false);
        let removed = apply(
            &root,
            &login,
            HostAgentsAction::Remove {
                id: "a-agent".into(),
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(removed["agents"][4]["id"], "z-agent");
        assert_eq!(removed["agents"][5]["id"], "z-agent-2");
        let saved: Value =
            serde_json::from_slice(&std::fs::read(home.join("config.json")).unwrap()).unwrap();
        assert_eq!(saved["agents"]["workspaceDefault"], "kept");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn changing_builtin_preferences_keeps_unrelated_settings_and_concurrent_changes() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("stoa-registry-save-{}", uuid::Uuid::now_v7()));
        let home = crate::agent_runtime::native::provider_home(&root);
        std::fs::create_dir_all(&home).unwrap();
        let original = json!({"version":1,"daemon":{"listen":"127.0.0.1:0"}});
        let filename = home.join("config.json");
        std::fs::write(&filename, serde_json::to_vec(&original).unwrap()).unwrap();
        let login = SearchPath {
            path: root.join("bin").into_os_string(),
            env: Default::default(),
            error: None,
        };
        let (claude, codex) = tokio::join!(
            apply(
                &root,
                &login,
                HostAgentsAction::SetEnabled {
                    id: "claude".into(),
                    enabled: false
                }
            ),
            apply(
                &root,
                &login,
                HostAgentsAction::SetEnabled {
                    id: "codex".into(),
                    enabled: false
                }
            ),
        );
        claude.unwrap().unwrap();
        codex.unwrap().unwrap();
        let updated: Value = serde_json::from_slice(&std::fs::read(&filename).unwrap()).unwrap();
        assert_eq!(updated["daemon"], original["daemon"]);
        assert_eq!(updated["agents"]["providers"]["claude"]["enabled"], false);
        assert_eq!(updated["agents"]["providers"]["codex"]["enabled"], false);
        assert_eq!(
            filename.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn saving_provider_options_persists_acp_auto_accept_and_preserves_config() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!(
            "stoa-registry-provider-option-{}",
            uuid::Uuid::now_v7()
        ));
        let home = crate::agent_runtime::native::provider_home(&root);
        let filename = home.join("config.json");

        // Builtin copilot creates config.json on demand with 0600 permissions.
        save_provider_option(&root, "copilot", "auto_accept", json!(true))
            .await
            .unwrap();
        let created: Value = serde_json::from_slice(&std::fs::read(&filename).unwrap()).unwrap();
        assert_eq!(created["version"], 1);
        assert_eq!(
            created["agents"]["providers"]["copilot"]["options"]["auto_accept"],
            true
        );
        assert_eq!(
            filename.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        let agents = inventory(&home, "/usr/bin:/bin".as_ref()).unwrap();
        assert_eq!(agents[2]["id"], "copilot");
        assert_eq!(agents[2]["enabled"], true);

        // Providers keep their order, command, unrelated fields, and existing options.
        std::fs::write(
            &filename,
            br#"{
            "version":1,"agents":{"workspaceDefault":"kept","providers":{
                "antigravity":{"command":["/opt/agy/bin/agy"]},
                "custom":{"extends":"acp","label":"Custom","command":["/bin/sh"],"options":{"other":"yes"}}
            }}
        }"#,
        )
        .unwrap();
        save_provider_option(&root, "antigravity", "auto_accept", json!(true))
            .await
            .unwrap();
        save_provider_option(&root, "custom", "auto_accept", json!(true))
            .await
            .unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(&filename).unwrap()).unwrap();
        assert_eq!(saved["agents"]["workspaceDefault"], "kept");
        assert_eq!(
            saved["agents"]["providers"]["antigravity"]["command"],
            json!(["/opt/agy/bin/agy"])
        );
        assert_eq!(
            saved["agents"]["providers"]["antigravity"]["options"]["auto_accept"],
            true
        );
        assert_eq!(
            saved["agents"]["providers"]["custom"]["options"],
            json!({"other": "yes", "auto_accept": true})
        );

        // Turning off writes explicit false; null removes the key and cleans up empty options.
        save_provider_option(&root, "antigravity", "auto_accept", json!(false))
            .await
            .unwrap();
        let toggled: Value = serde_json::from_slice(&std::fs::read(&filename).unwrap()).unwrap();
        assert_eq!(
            toggled["agents"]["providers"]["antigravity"]["options"]["auto_accept"],
            false
        );
        save_provider_option(&root, "antigravity", "auto_accept", Value::Null)
            .await
            .unwrap();
        let cleared: Value = serde_json::from_slice(&std::fs::read(&filename).unwrap()).unwrap();
        assert!(
            cleared["agents"]["providers"]["antigravity"]
                .get("options")
                .is_none()
        );

        // Unknown non-builtin provider is rejected.
        assert!(
            save_provider_option(&root, "missing", "auto_accept", json!(true))
                .await
                .is_err()
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
