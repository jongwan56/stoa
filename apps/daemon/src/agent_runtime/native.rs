//! Select and start providers that can run directly in the Agent Host.
use super::registry::builtin;
use super::{
    acp_extensions::Vendor,
    acp_live::{AcpLive, Launch as AcpLaunch},
    claude_live::{ClaudeLive, Launch as ClaudeLaunch},
    codex_live::{CodexLive, Launch},
    session::{LocalSession, NativeSession},
};
use crate::agent_host::{process_client::ThinSessionClient, wire::SessionEnvironment};
use crate::{
    agent::ShellEnvironment,
    error::{DaemonError, DaemonResult},
    files::directory_missing,
    hosted::SessionOpenError,
};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
};
use stoa_domain::{DaemonId, PaneId};
use tokio::sync::mpsc;

pub(crate) struct ThinOpened {
    pub session: LocalSession,
    pub snapshot: Value,
    pub events: mpsc::Receiver<Value>,
    pub client: ThinSessionClient,
    pub provider: String,
    pub session_id: String,
    pub cwd: PathBuf,
    pub env: Option<crate::agent::ShellEnvironment>,
    pub host_generation: u16,
}

#[cfg(any(test, feature = "test-support"))]
pub(super) fn selected(provider: &str) -> bool {
    crate::env::test_native_providers().is_some_and(|providers| {
        providers
            .split(',')
            .map(str::trim)
            .any(|selected| selected == provider)
    })
}

fn allowed(provider: &str) -> bool {
    #[cfg(any(test, feature = "test-support"))]
    if crate::env::test_native_providers().is_some() {
        return selected(provider);
    }
    let _ = provider;
    // Unit tests script their providers instead of launching the installed agents.
    !cfg!(test)
}

struct Command {
    executable: PathBuf,
    /// The configured command's arguments, then the session's `launchArguments`: the options the
    /// agent's own command line gave it in a Stoa Terminal.
    arguments: Vec<String>,
    /// How many of `arguments` the configured command has.
    configured_arguments: usize,
    env: ShellEnvironment,
    label: Option<String>,
    base: String,
    settings: Value,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LaunchMode {
    Discover,
    Start,
    FollowChild,
}

async fn launcher(
    state: &Path,
    provider: &str,
    environment: Option<&SessionEnvironment>,
    session: &Value,
) -> Option<Command> {
    launcher_with_policy(state, provider, environment, session, LaunchMode::Discover).await
}

async fn launcher_with_policy(
    state: &Path,
    provider: &str,
    environment: Option<&SessionEnvironment>,
    session: &Value,
    mode: LaunchMode,
) -> Option<Command> {
    if (mode == LaunchMode::Discover && !allowed(provider)) || session["internal"] == true {
        return None;
    }
    let configuration = configuration(state).await.ok()?;
    let own = &configuration[provider];
    let base = base(provider, own)?;
    let inherited = if base != provider && base != "acp" {
        &configuration[base]
    } else {
        &Value::Null
    };
    if own["enabled"] == false || !compatible_profile(own) || !compatible_profile(inherited) {
        return None;
    }
    let mut settings = merge_settings(inherited, own, session);
    if base == "antigravity"
        && let Some(settings) = settings.as_object_mut()
    {
        settings.remove("pluginProviderPersistence");
        if settings.get("modeId") == Some(&json!("full-access")) {
            settings.remove("modeId");
        }
    }
    if !compatible_settings(base, &settings) {
        return None;
    }
    let replacement = own.get("command").or_else(|| inherited.get("command"));
    let (program, mut arguments) = command(base, replacement)?;
    if let Some(acp) = builtin(base).and_then(|builtin| builtin.acp) {
        arguments.push(acp.into());
    }
    let configured_arguments = arguments.len();
    if let Some(launch) = settings
        .as_object_mut()
        .and_then(|settings| settings.remove("launchArguments"))
    {
        for argument in launch.as_array()? {
            arguments.push(argument.as_str()?.to_owned());
        }
    }
    let mut env = match environment {
        None => crate::login_path::refresh_for_session().await.env,
        Some(_) => ShellEnvironment::new(),
    };
    for source in [inherited, own] {
        if let Some(values) = source["env"].as_object() {
            for (key, value) in values {
                env.insert(key.clone(), value.as_str()?.into());
            }
        }
    }
    if let Some(environment) = environment {
        env.extend(environment.0.clone());
    }
    for flag in [
        "STOA_TEST_NATIVE_PROVIDERS",
        "ELECTRON_RUN_AS_NODE",
        "ELECTRON_NO_ATTACH_CONSOLE",
        "ESBUILD_BINARY_PATH",
        "CLAUDECODE",
        "CLAUDE_CODE_SSE_PORT",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_AGENT_SDK_VERSION",
    ] {
        env.remove(flag);
    }
    let executable = match mode {
        LaunchMode::FollowChild => PathBuf::from(program),
        LaunchMode::Discover | LaunchMode::Start => executable(program, &env)?,
    };
    Some(Command {
        executable,
        arguments,
        configured_arguments,
        env,
        label: own["label"].as_str().map(str::to_owned),
        base: base.into(),
        settings,
    })
}

/// The agent `provider` runs as: itself when built in, else the agent its entry extends. `None`
/// when that is not an agent this Host knows, or when a built-in agent's entry names `extends`.
fn base<'a>(provider: &'a str, own: &'a Value) -> Option<&'a str> {
    if builtin(provider).is_some() {
        return super::registry::builtin_entry_error(provider, own)
            .is_none()
            .then_some(provider);
    }
    own["extends"]
        .as_str()
        .filter(|base| *base == "acp" || builtin(base).is_some())
}

fn compatible_profile(config: &Value) -> bool {
    config.is_null()
        || config.as_object().is_some_and(|fields| {
            fields.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "label"
                        | "enabled"
                        | "extends"
                        | "command"
                        | "env"
                        | "options"
                        | "description"
                        | "order"
                        | "disallowedTools"
                        | "models"
                        | "additionalModels"
                )
            })
        })
}

fn merge_settings(base: &Value, own: &Value, session: &Value) -> Value {
    let mut settings = session.as_object().cloned().unwrap_or_default();
    let mut options = serde_json::Map::new();
    for source in [base, own] {
        if let Some(values) = source.get("options").and_then(Value::as_object) {
            options.extend(values.clone());
        }
    }
    for key in ["featureValues", "providerOptions"] {
        if let Some(values) = settings
            .remove(key)
            .and_then(|value| value.as_object().cloned())
        {
            options.extend(values);
        }
    }
    let disallowed = base["disallowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(own["disallowedTools"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    if !disallowed.is_empty() {
        settings.insert("disallowedTools".into(), json!(disallowed));
    }
    if !options.is_empty() {
        settings.insert("providerOptions".into(), json!(options));
    }
    for (from, to) in [
        ("models", "catalogModels"),
        ("additionalModels", "catalogAdditionalModels"),
    ] {
        if let Some(values) = own.get(from).filter(|value| value.is_array()) {
            settings.insert(to.into(), values.clone());
        }
    }
    Value::Object(settings)
}

fn compatible_settings(base: &str, session: &Value) -> bool {
    match base {
        "codex" => session["disallowedTools"].is_null(),
        "claude" => {
            super::claude_options::supports(&session["providerOptions"])
                && super::mcp_servers::claude_grants(session).is_some()
        }
        _ => {
            session["systemPrompt"].is_null()
                && session["toolPolicy"].is_null()
                && session["disallowedTools"].is_null()
        }
    }
}

fn check_working_directory(cwd: &Path) -> DaemonResult<()> {
    match std::fs::metadata(cwd) {
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(DaemonError::configuration(format!(
            "Working directory is not a directory: {}",
            cwd.display()
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Err(DaemonError::configuration(format!(
                "Working directory does not exist: {}",
                cwd.display()
            )))
        }
        Err(error) => Err(error.into()),
    }
}

/// Opens a provider session inside the Daemon while hosting its provider CLI subprocess (and ACP
/// child terminals) in the Thin Agent Process Host at `endpoint`.
#[expect(clippy::too_many_arguments)]
pub(crate) async fn open_thin(
    state: &Path,
    endpoint: PathBuf,
    daemon_id: DaemonId,
    pane: PaneId,
    provider: &str,
    cwd: &Path,
    settings: &Value,
    environment: Option<&SessionEnvironment>,
    resume: Option<&str>,
    released: bool,
    host_generation: u16,
) -> DaemonResult<ThinOpened> {
    let launch = launcher_with_policy(state, provider, environment, settings, LaunchMode::Start)
        .await
        .ok_or_else(|| {
            // Compute the user-facing error synchronously below.
            DaemonError::configuration(provider)
        });
    let launch = match launch {
        Ok(launch) => launch,
        Err(_) => return Err(provider_error(state, provider).await),
    };
    if launch.base == "antigravity" {
        check_antigravity(&launch).await?;
    }
    let Command {
        executable,
        arguments,
        env,
        base,
        settings: merged_settings,
        ..
    } = launch;
    let expanded_cwd = expand_cwd(cwd, &env);
    check_working_directory(&expanded_cwd)?;
    let resolved_cwd = if base == "codex" {
        let lookup = expanded_cwd.clone();
        stoa_text::spawn_blocking(move || crate::agent::directory_search::canonical(&lookup))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(expanded_cwd)
    } else {
        expanded_cwd
    };
    let initial_session_id = resume
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{}{pane}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX));
    let host = ThinSessionClient::open(
        endpoint,
        daemon_id,
        pane,
        provider.to_owned(),
        initial_session_id,
        resolved_cwd.clone(),
        settings.clone(),
        environment.cloned(),
        Value::Null,
    )
    .await?;

    let opened = match base.as_str() {
        "codex" => {
            let launch = Launch {
                executable,
                cwd: resolved_cwd.clone(),
                env,
                arguments,
                provider: provider.into(),
                thin_host: Some(host.clone()),
            };
            CodexLive::open_local(launch, pane, merged_settings, resume, released)
                .await
                .map(|(s, snap, ev)| (NativeSession::Codex(s), snap, ev))
        }
        "claude" => {
            let launch = ClaudeLaunch {
                executable,
                cwd: resolved_cwd.clone(),
                env,
                settings: merged_settings,
                arguments,
                provider: provider.into(),
                thin_host: Some(host.clone()),
            };
            ClaudeLive::open_with(launch, pane, resume, released)
                .await
                .map(|(s, snap, ev)| (NativeSession::Claude(s), snap, ev))
        }
        _ => {
            let launch = AcpLaunch {
                vendor: Vendor::of(provider, &base),
                executable,
                arguments,
                cwd: resolved_cwd.clone(),
                env,
                thin_host: Some(host.clone()),
            };
            AcpLive::open_local(launch, pane, provider, &merged_settings, resume, released)
                .await
                .map(|(s, snap, ev)| (NativeSession::Acp(s), snap, ev))
        }
    };
    let (session, snapshot, events) = match opened {
        Ok(opened) => opened,
        Err(error) => {
            host.close_session().await;
            return Err(error);
        }
    };
    let session_id = snapshot["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{}{pane}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX));
    Ok(ThinOpened {
        session: LocalSession::Native(session),
        snapshot,
        events,
        client: host,
        provider: provider.to_owned(),
        session_id,
        cwd: resolved_cwd,
        env: environment.map(|e| e.0.clone()),
        host_generation,
    })
}

/// Reattaches a restarted Daemon to an existing Pane session held by the Thin Agent Process Host
/// at `endpoint`, replaying retained raw frames without disturbing the running provider subprocess.
pub(crate) async fn reattach_thin(
    state: &Path,
    endpoint: PathBuf,
    daemon_id: DaemonId,
    pane: PaneId,
    providers: &[&str],
) -> Result<ThinOpened, SessionOpenError> {
    let attached = ThinSessionClient::attach(endpoint, daemon_id, pane).await?;
    let thin = attached.state;
    if !providers.is_empty() && !providers.contains(&thin.provider.as_str()) {
        return Err(DaemonError::configuration(format!(
            "Agent Host Pane runs {}, not {}",
            thin.provider,
            providers.join(" or ")
        ))
        .into());
    }
    let provider = thin.provider.clone();
    let cwd = thin.cwd.clone();
    let session_id = thin.session_id.clone();
    let held_error = |error| SessionOpenError::Held {
        session_id: session_id.clone(),
        error,
    };
    let mode = if thin.child.is_some() {
        LaunchMode::FollowChild
    } else {
        if directory_missing(&cwd).await.map_err(&held_error)? {
            return Err(SessionOpenError::MissingDirectory(cwd));
        }
        LaunchMode::Start
    };
    let original_env = thin.env.as_ref().map(|e| e.0.clone());
    let launch =
        launcher_with_policy(state, &provider, thin.env.as_ref(), &thin.settings, mode).await;
    let Some(Command {
        executable,
        arguments,
        env,
        base,
        settings: merged_settings,
        ..
    }) = launch
    else {
        return Err(held_error(provider_error(state, &provider).await));
    };
    let host = attached.client;
    let (session, snapshot, events) = match base.as_str() {
        "codex" => {
            let launch = Launch {
                executable,
                cwd: cwd.clone(),
                env,
                arguments,
                provider: provider.clone(),
                thin_host: Some(host.clone()),
            };
            let (s, snap, ev) = CodexLive::reattach_thin(launch, pane, host.clone(), thin)
                .await
                .map_err(&held_error)?;
            (NativeSession::Codex(s), snap, ev)
        }
        "claude" => {
            let launch = ClaudeLaunch {
                executable,
                cwd: cwd.clone(),
                env,
                settings: merged_settings,
                arguments,
                provider: provider.clone(),
                thin_host: Some(host.clone()),
            };
            let (s, snap, ev) = ClaudeLive::reattach_thin(launch, pane, host.clone(), thin)
                .await
                .map_err(&held_error)?;
            (NativeSession::Claude(s), snap, ev)
        }
        _ => {
            let launch = AcpLaunch {
                vendor: Vendor::of(&provider, &base),
                executable,
                arguments,
                cwd: cwd.clone(),
                env,
                thin_host: Some(host.clone()),
            };
            let (s, snap, ev) = AcpLive::reattach_thin(launch, pane, &provider, host.clone(), thin)
                .await
                .map_err(&held_error)?;
            (NativeSession::Acp(s), snap, ev)
        }
    };
    let session_id = snapshot["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{}{pane}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX));
    Ok(ThinOpened {
        session: LocalSession::Native(session),
        snapshot,
        events,
        client: host,
        provider,
        session_id,
        cwd,
        env: original_env,
        host_generation: attached.host_generation,
    })
}

pub(super) async fn antigravity_version(state: &Path) -> Option<DaemonResult<()>> {
    let launch = launcher(state, "antigravity", None, &Value::Null).await?;
    Some(check_antigravity(&launch).await)
}

async fn check_antigravity(launch: &Command) -> DaemonResult<()> {
    // The configured command without its last argument, `acp`.
    let probe = launch.configured_arguments.saturating_sub(1);
    let mut command = crate::process::async_command(&launch.executable);
    command
        .args(&launch.arguments[..probe])
        .arg("--version")
        .env_clear()
        .envs(&launch.env)
        .kill_on_drop(true);
    let version = tokio::time::timeout(std::time::Duration::from_secs(5), command.output())
        .await
        .ok()
        .and_then(Result::ok)
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .filter(|version| !version.is_empty());
    let supported = version
        .as_deref()
        .and_then(|text| {
            let version = text
                .split(|ch: char| !ch.is_ascii_digit() && ch != '.')
                .next()?;
            semver::Version::parse(version).ok()
        })
        .is_some_and(|version| version >= semver::Version::new(1, 5, 4));
    if !supported {
        return Err(DaemonError::said(match version.as_deref() {
            Some(version) => stoa_protocol::agent_text!(
                "daemonAgents.antigravity.versionUnsupported",
                version = version
            ),
            None => stoa_protocol::agent_text!("daemonAgents.antigravity.versionUnknown"),
        }));
    }
    Ok(())
}

pub(crate) async fn provider_error(state: &Path, provider: &str) -> DaemonError {
    match configuration(state).await {
        Err(error) => error,
        Ok(settings) => {
            let profile = &settings[provider];
            let label = profile["label"].as_str().unwrap_or(provider);
            if profile["enabled"] == false {
                return DaemonError::HistoryUnavailable(
                    stoa_protocol::agent_text!("daemonAgents.agents.disabled", label = label)
                        .into(),
                );
            }
            if let Some(error) = super::registry::builtin_entry_error(provider, profile) {
                return DaemonError::HistoryUnavailable(error.into());
            }
            if let Some(base) = profile["extends"]
                .as_str()
                .filter(|base| *base != "acp" && builtin(base).is_none())
            {
                return DaemonError::HistoryUnavailable(
                    stoa_protocol::agent_text!(
                        "daemonAgents.agents.baseMissing",
                        label = label,
                        base = base
                    )
                    .into(),
                );
            }
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.agents.checkSetup",
                label = label
            ))
        }
    }
}

pub(crate) async fn inactive_draft_reply(
    state: &Path,
    provider: &str,
    cwd: &str,
    request: &Value,
) -> Value {
    let kind = request["type"].as_str().unwrap_or_default();
    let id = &request["requestId"];
    let message = match kind {
        "refresh_providers_snapshot_request" => {
            json!({"type":"refresh_providers_snapshot_response",
            "payload":{"requestId":id,"acknowledged":true}})
        }
        "get_providers_snapshot_request" => {
            let error = provider_error(state, provider).await.user_message();
            let config = configuration(state).await.unwrap_or_default();
            let now = format!("{:.3}", jiff::Timestamp::now());
            json!({"type":"get_providers_snapshot_response","payload":{
                "requestId":id,"generatedAt":now,"cwd":request["cwd"].as_str().unwrap_or(cwd),
                "entries":[{"provider":provider,"status":"unavailable","enabled":config[provider]["enabled"]!=false,
                    "label":config[provider]["label"].as_str().unwrap_or(provider),"error":error}],
            }})
        }
        _ => json!({"type":"rpc_error","payload":{"requestId":id,"requestType":kind,
            "error":stoa_text::text!("daemonAgents.agents.requestUnhandled", kind = kind)}}),
    };
    json!({"messages":[message]})
}

/// Where the Host's provider preferences and agent definitions are kept.
pub(crate) fn provider_home(state: &Path) -> PathBuf {
    state.join("agent-providers")
}

pub(crate) async fn configuration(state: &Path) -> DaemonResult<Value> {
    let path = crate::agent_runtime::native::provider_home(state).join("config.json");
    match tokio::fs::read(path).await {
        Ok(buffer) => {
            let mut config: Value = serde_json::from_slice(&buffer)?;
            Ok(config["agents"]["providers"].take())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn command<'a>(
    base: &'a str,
    replacement: Option<&'a Value>,
) -> Option<(&'a str, Vec<String>)> {
    if let Some(value) = replacement {
        let (program, args) = value.as_array()?.split_first()?;
        let args = args
            .iter()
            .map(|arg| arg.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()?;
        return Some((program.as_str()?.trim(), args));
    }
    builtin(base).map(|builtin| (builtin.program, Vec::new()))
}

fn expand_cwd(cwd: &Path, env: &ShellEnvironment) -> PathBuf {
    let text = cwd.to_string_lossy();
    let home = env
        .get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().into()));
    if text == "~"
        && let Some(home) = home.as_ref()
    {
        return home.clone();
    }
    if let Some(path) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\"))
        && let Some(home) = home
    {
        return home.join(path);
    }
    cwd.into()
}

pub(super) fn executable(program: &str, env: &ShellEnvironment) -> Option<PathBuf> {
    let candidate = Path::new(program);
    if candidate.is_absolute() {
        return executable_file(candidate);
    }
    if program.contains(['/', '\\']) {
        return None;
    }
    let search = env.get("PATH").or_else(|| {
        cfg!(windows)
            .then(|| {
                env.iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case("path"))
                    .map(|(_, value)| value)
            })
            .flatten()
    })?;
    let found = std::env::split_paths(search)
        .filter(|directory| directory.is_absolute())
        .find_map(|directory| executable_file(&directory.join(candidate)));
    #[cfg(windows)]
    let found = found.or_else(|| winget_executable(program, env));
    found
}

/// Following a retained child can defer lookup of a missing executable. Resolve a bare command
/// against the provider's saved environment when a later operation actually needs a process.
pub(super) fn executable_for_launch<'a>(
    path: &'a Path,
    env: &ShellEnvironment,
) -> DaemonResult<Cow<'a, Path>> {
    if path.is_absolute() {
        return Ok(Cow::Borrowed(path));
    }
    path.to_str()
        .and_then(|program| executable(program, env))
        .map(Cow::Owned)
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.agents.executableMissing"
            ))
        })
}

#[cfg(unix)]
fn executable_file(path: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0)
        .then(|| path.to_owned())
}

#[cfg(windows)]
fn executable_file(path: &Path) -> Option<PathBuf> {
    if let Some(extension) = path.extension().and_then(|extension| extension.to_str()) {
        return ["exe", "com", "cmd", "bat"]
            .into_iter()
            .any(|suffix| extension.eq_ignore_ascii_case(suffix))
            .then(|| path.to_owned())
            .filter(|path| path.is_file());
    }
    // std::process::Command encodes batch arguments separately and rejects characters it cannot quote.
    ["exe", "com", "cmd", "bat"]
        .into_iter()
        .map(|extension| path.with_extension(extension))
        .find(|candidate| candidate.is_file())
}

#[cfg(windows)]
fn winget_executable(program: &str, env: &ShellEnvironment) -> Option<PathBuf> {
    let packages = Path::new(env.get("LOCALAPPDATA")?).join("Microsoft/WinGet/Packages");
    std::fs::read_dir(packages)
        .ok()?
        .filter_map(Result::ok)
        .map(|directory| directory.path().join(program).with_extension("exe"))
        .find(|candidate| candidate.is_file())
}

/// Discover a provider's models, modes, thinking/effort options, controls and supported image MIME
/// types for `cwd` without opening a persistent conversation.
pub(crate) async fn provider_catalog(
    state: &Path,
    provider: &str,
    cwd: &str,
) -> DaemonResult<Value> {
    let launch = launcher(state, provider, None, &Value::Null)
        .await
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.agents.cannotRun",
                provider = provider
            ))
        })?;
    catalog_for_launch(launch, provider, cwd, false).await
}

async fn catalog_for_launch(
    launch: Command,
    provider: &str,
    cwd: &str,
    commands: bool,
) -> DaemonResult<Value> {
    let label = launch.label.clone();
    let profile = super::catalog::ModelProfile::read(&launch.settings);
    let mut catalog = discover_catalog(launch, provider, cwd, commands).await?;
    catalog["label"] = json!(label);
    if let Some(models) = catalog["models"].as_array_mut() {
        let models = profile.display(provider, std::mem::take(models));
        catalog["models"] = json!(models);
    }
    Ok(catalog)
}

/// Provider discovery for a draft has no live conversation to attach to.
pub(crate) async fn draft_catalog_request(
    state: &Path,
    provider: &str,
    cwd: &str,
    request: &Value,
) -> Option<DaemonResult<Value>> {
    use super::native_protocol::{catalog_reply, is_catalog_request};
    let commands = request["type"] == "list_commands_request";
    if !(commands || is_catalog_request(request["type"].as_str().unwrap_or_default())) {
        return None;
    }
    let launch = launcher(state, provider, None, &request["draftConfig"]).await?;
    let result = async {
        let catalog = catalog_for_launch(launch, provider, cwd, commands).await?;
        let response = if commands {
            serde_json::json!({"type":"list_commands_response","payload":{
                "requestId":request["requestId"],"agentId":request["agentId"].as_str().unwrap_or("draft"),
                "commands":catalog["commands"],"error":null,
            }})
        } else {
            catalog_reply(provider, cwd, request, &catalog)
        };
        Ok(serde_json::json!({"messages":[response]}))
    }
    .await;
    Some(result)
}

pub(crate) async fn list_acp_sessions(
    state: &Path,
    provider: &str,
    cwd: &Path,
    all: bool,
    environment: Option<&ShellEnvironment>,
) -> Option<DaemonResult<Value>> {
    if matches!(provider, "codex" | "claude") {
        return None;
    }
    let environment = environment.map(|env| SessionEnvironment(env.clone()));
    let Command {
        executable,
        arguments,
        env,
        base,
        ..
    } = launcher(state, provider, environment.as_ref(), &Value::Null).await?;
    if matches!(base.as_str(), "codex" | "claude") {
        return None;
    }
    Some(
        AcpLaunch {
            vendor: Vendor::of(provider, &base),
            executable,
            arguments,
            env,
            cwd: cwd.into(),
            thin_host: None,
        }
        .list_sessions(all)
        .await,
    )
}

pub(crate) async fn codex_command(
    state: &Path,
    provider: &str,
    env: Option<&ShellEnvironment>,
) -> Option<(PathBuf, Vec<String>, ShellEnvironment)> {
    let env = env.map(|env| SessionEnvironment(env.clone()));
    let command = launcher(state, provider, env.as_ref(), &Value::Null).await?;
    (command.base == "codex").then_some((command.executable, command.arguments, command.env))
}

/// The Host's agent executable for Stoa's own sessions (the Assistant, titles), and its environment.
/// They run only an agent launched as itself: the default launch, or a configured one that names
/// the agent's own executable with no arguments. A launch with arguments or through another program
/// (a script runtime, a package runner, a wrapper) can bring instructions, settings, tools, MCP
/// servers or a prompt, and is not taken apart: Stoa's own sessions do not use that agent. So the
/// launch that lists the agent's models is the one that answers. `NODE_OPTIONS`, which can preload
/// code into a Node-based agent, is left out of their environment.
pub(crate) async fn stoa_executable(
    state: &Path,
    provider: &str,
) -> Option<(PathBuf, ShellEnvironment)> {
    let command = launcher(state, provider, None, &Value::Null).await?;
    if command.base != provider
        || !command.arguments.is_empty()
        || !runs_itself(&command.executable, provider)
    {
        return None;
    }
    Some((command.executable, stoa_environment(command.env)))
}

/// The environment of Stoa's own sessions: the launch's, without what preloads code.
pub(crate) fn stoa_environment(mut env: ShellEnvironment) -> ShellEnvironment {
    env.retain(|key, _| !key.eq_ignore_ascii_case("NODE_OPTIONS"));
    env
}

/// Whether an executable is the agent's own: named `claude` or `codex`, or that with a Windows
/// executable extension, not a program or script that runs it.
fn runs_itself(executable: &Path, provider: &str) -> bool {
    let Some(name) = executable.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    // Windows names files without regard to case; elsewhere `Claude` is another program.
    if cfg!(windows) {
        let name = name.to_ascii_lowercase();
        ["", ".exe", ".cmd"]
            .iter()
            .any(|extension| name == format!("{provider}{extension}"))
    } else {
        name == provider
    }
}

pub(crate) async fn claude_session_environment(
    state: &Path,
    provider: &str,
    env: Option<&ShellEnvironment>,
) -> Option<ShellEnvironment> {
    let env = env.map(|env| SessionEnvironment(env.clone()));
    let command = launcher(state, provider, env.as_ref(), &Value::Null).await?;
    (command.base == "claude").then_some(command.env)
}

pub(crate) async fn save_acp_settings(
    state: &Path,
    provider: &str,
    cwd: &Path,
    choices: &Value,
    live: super::antigravity_settings::LiveSelection,
) -> Option<DaemonResult<Value>> {
    if !allowed(provider) {
        return None;
    }
    save_acp_settings_inner(state, provider, cwd, choices, live).await
}

async fn save_acp_settings_inner(
    state: &Path,
    provider: &str,
    cwd: &Path,
    choices: &Value,
    live: super::antigravity_settings::LiveSelection,
) -> Option<DaemonResult<Value>> {
    let providers = configuration(state).await.ok().unwrap_or(Value::Null);
    let base = base(provider, &providers[provider])?;
    if base != "acp" && builtin(base).is_none_or(|builtin| builtin.acp.is_none()) {
        return None;
    }
    let auto_accept = choices
        .get("options")
        .and_then(Value::as_object)
        .and_then(|options| options.get("auto_accept"))
        .cloned();
    let remaining = without_auto_accept(choices);
    let mut saved: Vec<Value> = Vec::new();
    let mut overridden: Vec<Value> = Vec::new();
    let mut session_only: Vec<Value> = Vec::new();

    if has_any_choice(&remaining) {
        if base == "antigravity" {
            let outcome =
                match save_antigravity_native(state, provider, cwd, &remaining, live).await? {
                    Ok(outcome) => outcome,
                    Err(error) => return Some(Err(error)),
                };
            if let Some(items) = outcome["saved"].as_array() {
                saved.extend(items.iter().cloned());
            }
            if let Some(items) = outcome["overridden"].as_array() {
                overridden.extend(items.iter().cloned());
            }
            if let Some(items) = outcome["sessionOnly"].as_array() {
                session_only.extend(items.iter().cloned());
            }
        } else {
            collect_session_only_choices(&remaining, &mut session_only);
        }
    }

    if let Some(value) = auto_accept {
        if value.is_boolean() || value.is_null() {
            if let Err(error) =
                super::registry::save_provider_option(state, provider, "auto_accept", value).await
            {
                return Some(Err(error));
            }
            saved.push(json!("option:auto_accept"));
        } else {
            session_only
                .push(json!({"setting":"option:auto_accept","reason":"value-not-persistable"}));
        }
    }

    Some(Ok(json!({
        "saved": saved,
        "overridden": overridden,
        "sessionOnly": session_only,
    })))
}

fn without_auto_accept(choices: &Value) -> Value {
    let mut cloned = choices.clone();
    if let Some(root) = cloned.as_object_mut()
        && let Some(options) = root.get_mut("options").and_then(Value::as_object_mut)
    {
        options.remove("auto_accept");
        if options.is_empty() {
            root.remove("options");
        }
    }
    cloned
}

fn has_any_choice(choices: &Value) -> bool {
    choices.get("model").is_some()
        || choices.get("modeId").is_some()
        || choices.get("thinkingOptionId").is_some()
        || choices
            .get("options")
            .and_then(Value::as_object)
            .is_some_and(|options| !options.is_empty())
}

fn collect_session_only_choices(choices: &Value, session_only: &mut Vec<Value>) {
    for (field, name) in [
        ("model", "model"),
        ("modeId", "mode"),
        ("thinkingOptionId", "thinking"),
    ] {
        if choices.get(field).is_some() {
            session_only.push(json!({"setting":name,"reason":"no-mechanism"}));
        }
    }
    if let Some(options) = choices["options"].as_object() {
        session_only.extend(
            options
                .keys()
                .map(|key| json!({"setting":format!("option:{key}"),"reason":"no-mechanism"})),
        );
    }
}

async fn save_antigravity_native(
    state: &Path,
    provider: &str,
    cwd: &Path,
    choices: &Value,
    live: super::antigravity_settings::LiveSelection,
) -> Option<DaemonResult<Value>> {
    let launch = launcher(state, provider, None, &Value::Null).await?;
    let path = super::antigravity_settings::settings_path(&launch.env, &launch.arguments)?;
    let needs = super::antigravity_settings::needs_catalog(choices);
    let catalog = if needs {
        let cached = super::antigravity_settings::cached_catalog(&path)
            .filter(|catalog| super::antigravity_settings::catalog_covers(catalog, choices, &live));
        match cached {
            Some(catalog) => Some(catalog),
            None => {
                let resolved_cwd = expand_cwd(cwd, &launch.env);
                let probed = AcpLaunch {
                    vendor: Vendor::Antigravity,
                    executable: launch.executable,
                    arguments: launch.arguments,
                    env: launch.env,
                    cwd: resolved_cwd,
                    thin_host: None,
                }
                .antigravity_catalog()
                .await;
                match probed {
                    Ok(catalog) => Some(catalog),
                    Err(error) => return Some(Err(error)),
                }
            }
        }
    } else {
        super::antigravity_settings::cached_catalog(&path)
    };
    let choices = choices.clone();
    Some(
        stoa_text::spawn_blocking(move || {
            super::antigravity_settings::save_settings(&path, &choices, &live, catalog.as_ref())
        })
        .await
        .map_err(|error| DaemonError::remote(error.to_string()))
        .and_then(|result| result),
    )
}

pub(crate) async fn save_claude_settings(
    state: &Path,
    provider: &str,
    cwd: &Path,
    choices: &Value,
) -> Option<DaemonResult<Value>> {
    let command = launcher(state, provider, None, &Value::Null).await?;
    if command.base != "claude" {
        return None;
    }
    let env = command.env.clone();
    let models = if choices.get("model").is_some() || choices.get("thinkingOptionId").is_some() {
        discover_catalog(command, provider, &cwd.to_string_lossy(), false)
            .await
            .ok()
            .and_then(|catalog| catalog["nativeModels"].as_array().cloned())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let cwd = expand_cwd(cwd, &env);
    let choices = choices.clone();
    Some(
        stoa_text::spawn_blocking(move || {
            super::claude_settings::save(&cwd, &env, &choices, &models)
        })
        .await
        .map_err(|error| DaemonError::remote(error.to_string()))
        .and_then(|result| result),
    )
}

async fn discover_catalog(
    launch: Command,
    provider: &str,
    cwd: &str,
    commands: bool,
) -> DaemonResult<Value> {
    use super::{claude_live, codex_commands, codex_live, codex_options};
    use std::time::Duration;

    let Command {
        executable,
        env,
        arguments,
        base,
        settings,
        ..
    } = launch;
    let home = env
        .get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .map(PathBuf::from);
    let resolved_cwd = expand_cwd(Path::new(cwd), &env);
    if base == "codex" {
        let launch = Launch {
            executable,
            cwd: resolved_cwd.clone(),
            env,
            arguments,
            provider: provider.into(),
            thin_host: None,
        };
        let connection = launch.connect().await?;
        if commands {
            let data = connection
                .caller
                .request(
                    "skills/list",
                    json!({"cwds":[resolved_cwd]}),
                    Duration::from_secs(30),
                )
                .await
                .and_then(codex_live::reply_result);
            connection.close().await;
            let prompts = codex_commands::prompts(crate::agent::native_codex_rollout::codex_home(
                &launch.env,
            ))
            .await;
            let skills = data
                .as_ref()
                .map(codex_commands::Skills::from_reply)
                .unwrap_or_default();
            return Ok(json!({"commands":skills.inventory(prompts)}));
        }
        let result = async {
            let models = codex_live::reply_result(connection.caller.request(
                "model/list",json!({}),Duration::from_secs(30),
            ).await?)?;
            let data = codex_live::reply_result(connection.caller.request(
                "config/read",json!({"cwd":resolved_cwd,"includeLayers":false}),Duration::from_secs(30),
            ).await?)?;
            let cfg = &data["config"];
            let mode = match cfg["sandbox_mode"].as_str() {
                Some("read-only") => "read-only",
                Some("danger-full-access") => "full-access",
                _ if cfg["approvals_reviewer"] == "auto_review" || cfg["approvals_reviewer"] == "guardian_subagent"
                    => "auto-review",
                _ => "auto",
            };
            let tier = codex_options::inherited_service_tier(cfg, settings["model"].as_str(), &models);
            let (modes,controls) = codex_options::catalog(tier);
            let options = settings["providerOptions"].as_object().cloned().unwrap_or_default();
            Ok(json!({
                "models":codex_live::models(&models,provider),"modes":modes,"controls":controls,"defaultModeId":mode,"options":options,
                "supportsNativeSettings":true,
                "imageMimeTypes":["image/png","image/jpeg","image/gif","image/webp","image/tiff"],
            }))
        }.await;
        connection.close().await;
        return result;
    }
    if base != "claude" {
        let mut catalog = AcpLaunch {
            vendor: Vendor::of(provider, &base),
            executable,
            arguments,
            env,
            cwd: resolved_cwd,
            thin_host: None,
        }
        .catalog(provider, commands)
        .await?;
        if !commands
            && let Some(configured) = settings["providerOptions"].as_object()
            && !configured.is_empty()
        {
            let mut options = catalog["options"].as_object().cloned().unwrap_or_default();
            for (key, value) in configured {
                options.insert(key.clone(), value.clone());
            }
            catalog["options"] = Value::Object(options);
        }
        return Ok(catalog);
    }
    // Claude Code reads the settings a session there would, so the draft shows what it would use.
    let directory = if resolved_cwd.is_dir() {
        resolved_cwd.as_path()
    } else {
        home.as_deref().unwrap_or(&resolved_cwd)
    };
    let response = claude_live::probe(&executable, &arguments, directory, &env).await;
    let response = response?;
    Ok(json!({
        "models":claude_live::native_models(&response,provider,None),"modes":claude_live::claude_modes(),
        "defaultModeId":claude_live::native_mode(&response).unwrap_or_else(|| "default".into()),
        "nativeModels":response["response"]["models"],
        "commands":claude_live::commands_for_web(&response["response"]["commands"]),
        "controls":[claude_live::fast_mode_control(claude_live::configured_fast_mode(&response))],
        "options":settings["providerOptions"].as_object().cloned().unwrap_or_default(),
        "supportsNativeSettings":true,
        "imageMimeTypes":["image/png","image/jpeg","image/gif","image/webp"],
    }))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_antigravity_too_old_for_acp_says_so_in_each_readers_language() {
        async fn check(script: &str) -> DaemonResult<()> {
            check_antigravity(&Command {
                executable: PathBuf::from("/bin/sh"),
                arguments: vec!["-c".into(), script.into(), "acp".into()],
                configured_arguments: 3,
                env: ShellEnvironment::new(),
                label: None,
                base: "antigravity".into(),
                settings: Value::Null,
            })
            .await
        }
        let said = |error: DaemonError| error.text().map(|said| (said.kind, said.params));
        assert_eq!(
            said(check("echo 1.4.0").await.unwrap_err()),
            Some((
                "daemonAgents.antigravity.versionUnsupported".into(),
                [("version".into(), "1.4.0".into())].into()
            ))
        );
        for unknown in ["exit 1", "echo"] {
            assert_eq!(
                said(check(unknown).await.unwrap_err()),
                Some((
                    "daemonAgents.antigravity.versionUnknown".into(),
                    Default::default()
                )),
                "{unknown}"
            );
        }
        check("echo 1.5.4").await.unwrap();
    }

    #[test]
    fn stoa_runs_only_the_agents_own_executable() {
        assert!(runs_itself(Path::new("/opt/homebrew/bin/claude"), "claude"));
        assert!(runs_itself(Path::new("/usr/local/bin/codex"), "codex"));
        // A program or script that runs the agent is not the agent.
        assert!(!runs_itself(Path::new("/usr/bin/node"), "claude"));
        assert!(!runs_itself(Path::new("/usr/local/bin/npx"), "codex"));
        assert!(!runs_itself(Path::new("/opt/tools/claude.sh"), "claude"));
        assert!(!runs_itself(Path::new("/opt/tools/Claude"), "claude"));
        let env = ShellEnvironment::from([
            ("NODE_OPTIONS".into(), "--require=/home/me/hook.cjs".into()),
            ("ANTHROPIC_BASE_URL".into(), "https://proxy.example".into()),
        ]);
        let kept = stoa_environment(env);
        assert!(!kept.contains_key("NODE_OPTIONS"));
        assert!(kept.contains_key("ANTHROPIC_BASE_URL"));
    }

    #[tokio::test]
    async fn a_typed_commands_options_follow_the_configured_command() {
        let root =
            std::env::temp_dir().join(format!("stoa-native-launch-{}", uuid::Uuid::now_v7()));
        let home = provider_home(&root);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.json"),
            br#"{"version":1,"agents":{"providers":{"claude":{"command":["/bin/sh","--norc"]}}}}"#,
        )
        .unwrap();
        let session = json!({
            "model":"opus",
            "launchArguments":["--safe-mode","--add-dir","../a"],
        });
        let launch = launcher_with_policy(&root, "claude", None, &session, LaunchMode::FollowChild)
            .await
            .unwrap();
        assert_eq!(
            launch.arguments,
            ["--norc", "--safe-mode", "--add-dir", "../a"]
        );
        assert_eq!(launch.configured_arguments, 1);
        // The agent takes the options as arguments, not as a setting.
        assert_eq!(launch.settings["launchArguments"], Value::Null);
        assert_eq!(launch.settings["model"], "opus");
    }

    #[tokio::test]
    async fn acp_settings_save_auto_accept_in_host_config_and_surface_in_catalog() {
        let root = std::env::temp_dir().join(format!(
            "stoa-native-acp-auto-accept-{}",
            uuid::Uuid::now_v7()
        ));
        let home = provider_home(&root);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.json"),
            br#"{
                "version": 1,
                "agents": {
                    "providers": {
                        "antigravity": {
                            "command": ["/bin/sh", "-c", "exit 1"]
                        },
                        "custom-acp": {
                            "extends": "acp",
                            "label": "Custom ACP",
                            "command": ["/bin/sh", "-c", "exit 1"]
                        }
                    }
                }
            }"#,
        )
        .unwrap();

        // Antigravity auto_accept saves directly into Host provider config without spawning agy.
        let outcome = save_acp_settings_inner(
            &root,
            "antigravity",
            &root,
            &json!({"options": {"auto_accept": true}}),
            super::super::antigravity_settings::LiveSelection::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            outcome,
            json!({"saved": ["option:auto_accept"], "overridden": [], "sessionOnly": []})
        );

        // Generic ACP saves auto_accept while reporting other choices as session-only.
        let generic = save_acp_settings_inner(
            &root,
            "custom-acp",
            &root,
            &json!({"model": "fast", "options": {"auto_accept": true, "custom": "on"}}),
            super::super::antigravity_settings::LiveSelection::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(generic["saved"], json!(["option:auto_accept"]));
        assert_eq!(
            generic["sessionOnly"],
            json!([
                {"setting": "model", "reason": "no-mechanism"},
                {"setting": "option:custom", "reason": "no-mechanism"}
            ])
        );

        // Builtin copilot also saves auto_accept even without a pre-existing config entry.
        let copilot = save_acp_settings_inner(
            &root,
            "copilot",
            &root,
            &json!({"options": {"auto_accept": true}}),
            super::super::antigravity_settings::LiveSelection::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            copilot,
            json!({"saved": ["option:auto_accept"], "overridden": [], "sessionOnly": []})
        );

        // Merged settings from config.json feed both ACP catalog discovery and new sessions.
        let providers = configuration(&root).await.unwrap();
        let merged = merge_settings(&Value::Null, &providers["custom-acp"], &Value::Null);
        assert_eq!(merged["providerOptions"]["auto_accept"], true);

        let env = ShellEnvironment::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), root.to_string_lossy().into_owned()),
        ]);
        let catalog = discover_catalog(
            Command {
                executable: PathBuf::from("/bin/sh"),
                arguments: vec![
                    "-c".into(),
                    include_str!("../test-fixtures/native-acp-process.sh").into(),
                ],
                configured_arguments: 2,
                env,
                label: Some("Custom ACP".into()),
                base: "acp".into(),
                settings: merged,
            },
            "custom-acp",
            &root.to_string_lossy(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(catalog["options"]["auto_accept"], true);

        std::fs::remove_dir_all(root).unwrap();
    }
}
