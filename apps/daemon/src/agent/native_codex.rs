//! Queries and native settings for the installed Codex app-server.
use super::*;
use crate::provider_rpc::Connection;
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    time::Duration,
};
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const FRAME_LIMIT: usize = 128 * 1024 * 1024;
const THREAD_WINDOW: usize = 500;
static STARTUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) struct Launcher {
    program: PathBuf,
    environment: ShellEnvironment,
    arguments: Vec<String>,
}

impl Launcher {
    pub(super) async fn for_provider(state: &Path, provider: &str) -> Option<Self> {
        Self::for_provider_in(state, provider, None).await
    }

    /// The provider's Codex as it runs in `env`, such as the shell an agent command was typed
    /// in: found on its `PATH`, with the provider's configured environment under it.
    pub(super) async fn for_provider_in(
        state: &Path,
        provider: &str,
        env: Option<&ShellEnvironment>,
    ) -> Option<Self> {
        if provider == "codex"
            && let Some(standard) = Self::standard(state, env).await
        {
            return Some(standard);
        }
        let (program, arguments, environment) =
            crate::agent_runtime::native::codex_command(state, provider, env).await?;
        Some(Self {
            program,
            environment,
            arguments,
        })
    }

    /// Use the same executable as the user's shell when Stoa's provider settings leave
    /// the launch to Codex. An override still uses the registry that knows its migration rules.
    async fn standard(state: &Path, env: Option<&ShellEnvironment>) -> Option<Self> {
        if super::utility::has_provider_override(state, "codex").await {
            return None;
        }
        let (path, environment) = match env {
            Some(env) => (
                std::ffi::OsString::from(env.get("PATH").cloned().unwrap_or_default()),
                env.clone(),
            ),
            None => {
                let crate::login_path::SearchPath { path, env, .. } =
                    crate::login_path::current().await;
                (path, env)
            }
        };
        let program = stoa_text::spawn_blocking(move || find_codex(&path))
            .await
            .ok()??;
        Some(Self {
            program,
            environment,
            arguments: Vec::new(),
        })
    }

    /// The Host's Codex for Stoa's own sessions (the Assistant, titles): the executable the person's
    /// shell finds, or a configured launch that is Codex itself with no arguments
    /// ([`stoa_executable`](crate::agent_runtime::native::stoa_executable)). Codex reaches its
    /// model through its own configuration.
    pub(super) async fn for_stoa(state: &Path) -> Option<Self> {
        let (program, environment) = match Self::standard(state, None).await {
            Some(standard) => (
                standard.program,
                crate::agent_runtime::native::stoa_environment(standard.environment),
            ),
            None => crate::agent_runtime::native::stoa_executable(state, "codex").await?,
        };
        Some(Self {
            program,
            environment,
            arguments: STOA_LAUNCH.map(str::to_owned).to_vec(),
        })
    }

    pub(super) fn command(&self) -> tokio::process::Command {
        let mut command = crate::process::async_command(&self.program);
        command
            .args(&self.arguments)
            .arg("app-server")
            .env_clear()
            .envs(&self.environment);
        for key in [
            "ELECTRON_RUN_AS_NODE",
            "ELECTRON_NO_ATTACH_CONSOLE",
            "ESBUILD_BINARY_PATH",
        ] {
            command.env_remove(key);
        }
        command
    }

    pub(super) async fn list(&self, cwd: &Path, include_all: bool) -> DaemonResult<Value> {
        let mut codex = AppServer::start(self.command()).await?;
        let cwd = (!include_all).then_some(cwd);
        let result = tokio::time::timeout(
            Duration::from_secs(50),
            list_threads(&mut codex, cwd, THREAD_WINDOW),
        )
        .await;
        codex.close().await;
        Ok(json!(result.map_err(|_| DaemonError::said(
            stoa_protocol::agent_text!("daemonAgents.sessions.codexListTimeout")
        ))??))
    }

    /// The requests and final answers of each of `threads`, read through one app-server: empty
    /// for a thread Codex no longer has, `None` for one that could not be read this time.
    pub(super) async fn conversation_texts(
        &self,
        threads: &[String],
    ) -> Vec<Option<Vec<crate::db::ConversationText>>> {
        let mut read = Vec::with_capacity(threads.len());
        let Ok(mut app) = AppServer::start(self.command()).await else {
            read.resize_with(threads.len(), || None);
            return read;
        };
        for thread in threads {
            read.push(conversation_texts(&mut app, thread).await);
        }
        app.close().await;
        read
    }

    pub(super) async fn save_settings(&self, cwd: &Path, choices: &Value) -> DaemonResult<Value> {
        let (edits, session_only) = settings_edits(choices);
        if edits.is_empty() {
            return Ok(json!({"saved":[],"overridden":[],"sessionOnly":session_only}));
        }
        let mut app = AppServer::start(self.command()).await?;
        let result = save_settings(&mut app, cwd, &edits, session_only).await;
        app.close().await;
        result
    }

    pub(super) async fn generate_metadata(
        &self,
        cwd: &Path,
        instructions: &str,
        facts: &Value,
        schema: &Value,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> DaemonResult<Value> {
        let mut command = self.command();
        command.current_dir(cwd);
        let mut app = AppServer::start(command).await?;
        let result = tokio::time::timeout(
            Duration::from_secs(60),
            generate_metadata(&mut app, cwd, instructions, facts, schema, model, effort),
        )
        .await;
        app.close().await;
        result.map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.titles.timeout"))
        })?
    }
}

/// What Stoa's own Codex launches set before Codex reads anything: no OpenTelemetry export, which
/// would send their messages to the person's collector. They apply from the start, before a thread.
const STOA_LAUNCH: [&str; 8] = [
    "-c",
    "otel.exporter=\"none\"",
    "-c",
    "otel.trace_exporter=\"none\"",
    "-c",
    "otel.metrics_exporter=\"none\"",
    "-c",
    "otel.log_user_prompt=false",
];

/// The Codex features Stoa's own sessions (the Assistant, titles) turn off: everything that runs, reads
/// or reaches beyond the tools Stoa gives them. It also keeps their input small, most of which is
/// not what they are asked. Codex ignores names it does not know.
const STOA_SESSION_FEATURES_OFF: [&str; 23] = [
    "apps",
    "browser",
    "browser_use",
    "browser_use_external",
    "code_mode_host",
    "computer_use",
    "goals",
    "hooks",
    "image_generation",
    "in_app_browser",
    "in_app_local_automation",
    "memories",
    "multi_agent",
    "multi_agent_v2",
    "plugins",
    "request_permissions",
    "request_user_input",
    "shell_tool",
    "skill_search",
    "sleep_tool",
    "tool_suggest",
    "unified_exec",
    "view_image",
];

/// The thread `config` of Stoa's own Codex sessions: the features above off, no web search, no
/// project documents, none of the person's MCP servers (named in `effective`, from `config/read`),
/// and no `notify` program, which would otherwise be handed each turn's messages.
pub(super) fn stoa_session_config(effective: &Value, effort: Option<&str>) -> Value {
    let mut config = json!({
        "web_search":"disabled","project_doc_max_bytes":0,"notify":[],
        "mcp_servers":mcp_servers_off(effective),
        "features":STOA_SESSION_FEATURES_OFF
            .iter()
            .map(|name| ((*name).to_owned(), Value::Bool(false)))
            .collect::<serde_json::Map<_, _>>(),
    });
    if let Some(effort) = effort {
        config["model_reasoning_effort"] = json!(effort);
    }
    config
}

async fn generate_metadata(
    app: &mut AppServer,
    cwd: &Path,
    instructions: &str,
    facts: &Value,
    schema: &Value,
    model: Option<&str>,
    effort: Option<&str>,
) -> DaemonResult<Value> {
    let effective = app
        .request("config/read", json!({"cwd":cwd,"includeLayers":false}))
        .await?;
    let config = stoa_session_config(&effective, effort);
    let thread = app
        .request(
            "thread/start",
            json!({
                "cwd":cwd, "model":model, "ephemeral":true, "developerInstructions":instructions,
                "baseInstructions":super::identity::TITLE_BASE,
                "approvalPolicy":"on-request", "sandbox":"read-only", "config":config,
            }),
        )
        .await?;
    let thread_id = thread["thread"]["id"].as_str().ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.titles.codexSession"
        ))
    })?;
    let prompt = super::identity::title_prompt(facts);
    let correction = "The last answer did not match the JSON schema. Return only a JSON object that matches the supplied schema.";
    for input in [&prompt, correction, correction] {
        let output = app
            .structured_turn(thread_id, cwd, input, schema, model, effort)
            .await?;
        if let Ok(value) = serde_json::from_str::<Value>(&output)
            && matches_schema(&value, schema)
        {
            return Ok(value);
        }
    }
    Err(DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.titles.codexFormat"
    )))
}

/// Every MCP server the person's Codex configuration names, turned off for a session of Stoa's
/// own, from `config/read`'s answer. A nested table keeps literal dots in server names.
pub(super) fn mcp_servers_off(effective: &Value) -> Value {
    Value::Object(
        effective
            .pointer("/config/mcp_servers")
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|servers| servers.keys())
            .map(|name| (name.clone(), json!({"enabled":false})))
            .collect(),
    )
}

// The identity plan declares objects, arrays, strings and the set of target IDs.
pub(super) fn matches_schema(value: &Value, schema: &Value) -> bool {
    match schema["type"].as_str() {
        Some("object") => value.as_object().is_some_and(|fields| {
            let properties = schema["properties"].as_object();
            let required = schema["required"].as_array().into_iter().flatten();
            required
                .filter_map(Value::as_str)
                .all(|key| fields.contains_key(key))
                && fields.iter().all(|(key, value)| {
                    if let Some(schema) = properties.and_then(|properties| properties.get(key)) {
                        matches_schema(value, schema)
                    } else {
                        schema["additionalProperties"] != false
                    }
                })
        }),
        Some("array") => value.as_array().is_some_and(|items| {
            items
                .iter()
                .all(|value| matches_schema(value, &schema["items"]))
        }),
        Some("string") => {
            value.is_string()
                && schema["enum"]
                    .as_array()
                    .is_none_or(|allowed| allowed.contains(value))
        }
        _ => false,
    }
}

struct SettingEdit {
    key: &'static str,
    setting: &'static str,
    value: Value,
}

fn settings_edits(choices: &Value) -> (Vec<SettingEdit>, Vec<Value>) {
    let mut edits = Vec::new();
    let mut session_only = Vec::new();
    let mut add = |key, setting, value| {
        edits.push(SettingEdit {
            key,
            setting,
            value,
        })
    };
    if let Some(value) = choices.get("model") {
        add("model", "model", value.clone());
    }
    if let Some(effort) = choices.get("thinkingOptionId") {
        let value = effort
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty() && *value != "default");
        add("model_reasoning_effort", "thinking", json!(value));
    }
    if let Some(mode) = choices.get("modeId") {
        let values = match mode.as_str().or_else(|| mode.is_null().then_some("")) {
            Some("") => Some([None, None, None]),
            Some("read-only") => Some([Some("on-request"), Some("read-only"), Some("user")]),
            Some("auto") => Some([Some("on-request"), Some("workspace-write"), Some("user")]),
            Some("auto-review") => Some([
                Some("on-request"),
                Some("workspace-write"),
                Some("auto_review"),
            ]),
            Some("full-access") => Some([Some("never"), Some("danger-full-access"), Some("user")]),
            _ => None,
        };
        if let Some(values) = values {
            for (key, value) in ["approval_policy", "sandbox_mode", "approvals_reviewer"]
                .into_iter()
                .zip(values)
            {
                add(key, "mode", json!(value));
            }
        } else {
            session_only.push(json!({"setting":"mode","reason":"value-not-persistable"}));
        }
    }
    if let Some(options) = choices["options"].as_object() {
        for (option, value) in options {
            if option == "service_tier" {
                add("service_tier", "option:service_tier", json!(value.as_str()));
            } else {
                session_only
                    .push(json!({"setting":format!("option:{option}"),"reason":"no-mechanism"}));
            }
        }
    }
    (edits, session_only)
}

async fn save_settings(
    app: &mut AppServer,
    cwd: &Path,
    edits: &[SettingEdit],
    session_only: Vec<Value>,
) -> DaemonResult<Value> {
    let cwd = tokio::fs::canonicalize(cwd)
        .await
        .unwrap_or_else(|_| cwd.to_path_buf());
    let read = json!({"cwd":cwd,"includeLayers":true});
    let replacements: Vec<_> = edits
        .iter()
        .map(|edit| {
            json!({
                "keyPath": edit.key, "value": edit.value, "mergeStrategy": "replace",
            })
        })
        .collect();
    for attempt in 0..3 {
        let config = app.request("config/read", read.clone()).await?;
        let version = config["layers"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|layer| layer["name"]["type"] == "user")
            .and_then(|layer| layer["version"].as_str());
        let reply = app.exchange("config/batchWrite", json!({
            "edits": replacements, "filePath": null, "expectedVersion": version, "reloadUserConfig": true,
        })).await?;
        if reply["error"]["data"]["config_write_error_code"] == "configVersionConflict"
            && attempt < 2
        {
            continue;
        }
        reply_result(reply)?;
        break;
    }
    let config = app.request("config/read", read).await?;
    let mut saved = Vec::new();
    let mut overridden = Vec::new();
    let mut reported_overrides = HashSet::new();
    for edit in edits {
        if !saved.contains(&edit.setting) {
            saved.push(edit.setting);
        }
        let source = &config["origins"][edit.key]["name"];
        let Some(layer) = source["type"].as_str().filter(|layer| *layer != "user") else {
            continue;
        };
        if !reported_overrides.insert(edit.setting) {
            continue;
        }
        let mut setting = json!({"setting": edit.setting, "by": layer});
        if let Some(file) = source["file"].as_str() {
            setting["path"] = json!(file);
        } else if let Some(folder) = source["dotCodexFolder"].as_str() {
            setting["path"] = json!(Path::new(folder).join("config.toml"));
        }
        overridden.push(setting);
    }
    Ok(json!({"saved":saved,"overridden":overridden,"sessionOnly":session_only}))
}

fn find_codex(search_path: &std::ffi::OsStr) -> Option<PathBuf> {
    for directory in std::env::split_paths(search_path) {
        if !directory.is_absolute() {
            continue;
        }
        #[cfg(windows)]
        {
            let executable = directory.join("codex.exe");
            if executable.is_file() {
                return Some(executable);
            }
            // The registry can launch these with the correct Windows command-line quoting.
            if ["codex.com", "codex.cmd", "codex.bat"]
                .into_iter()
                .any(|name| directory.join(name).is_file())
            {
                return None;
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let executable = directory.join("codex");
            if executable.metadata().is_ok_and(|metadata| {
                metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
            }) {
                return Some(executable);
            }
        }
    }
    None
}

/// One thread's requests and final answers, from its turns or, for a thread with paged history,
/// from its items.
async fn conversation_texts(
    app: &mut AppServer,
    thread: &str,
) -> Option<Vec<crate::db::ConversationText>> {
    let mut texts = super::search_backfill::CodexTexts::default();
    let info = match app
        .request(
            "thread/read",
            json!({"threadId":thread,"includeTurns":false}),
        )
        .await
    {
        Ok(info) => info,
        // Codex answers a request about a thread it does not have with an error; a connection
        // that ended says nothing about the thread.
        Err(DaemonError::Remote(_) | DaemonError::Said(_)) => return Some(Vec::new()),
        Err(_) => return None,
    };
    if info["thread"]["historyMode"] == "paginated" {
        let mut cursor = Value::Null;
        let mut cursors = HashSet::new();
        loop {
            let page = app
                .request(
                    "thread/items/list",
                    json!({"threadId":thread,"limit":100,"sortDirection":"asc","cursor":cursor}),
                )
                .await
                .ok()?;
            for entry in page["data"].as_array().into_iter().flatten() {
                texts.read(entry["turnId"].as_str().unwrap_or_default(), &entry["item"]);
            }
            match page["nextCursor"].as_str() {
                Some(next) if cursors.insert(next.to_owned()) => cursor = json!(next),
                _ => break,
            }
        }
    } else {
        let full = app
            .request(
                "thread/read",
                json!({"threadId":thread,"includeTurns":true}),
            )
            .await
            .ok()?;
        for turn in full["thread"]["turns"].as_array().into_iter().flatten() {
            for item in turn["items"].as_array().into_iter().flatten() {
                texts.read(turn["id"].as_str().unwrap_or_default(), item);
            }
        }
    }
    Some(texts.finish())
}

async fn list_threads(
    app: &mut AppServer,
    cwd: Option<&Path>,
    limit: usize,
) -> DaemonResult<Vec<Value>> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor: Option<String> = None;
    let physical = cwd.and_then(|path| path.canonicalize().ok());
    while seen.len() < limit {
        let mut params = json!({"limit": limit - seen.len(), "sortKey":"updated_at"});
        if let Some(cwd) = cwd {
            params["cwd"] = json!(cwd);
        }
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let reply = app.request("thread/list", params).await?;
        let before = seen.len();
        for thread in reply["data"].as_array().into_iter().flatten() {
            let Some(id) = thread["id"].as_str() else {
                continue;
            };
            if !seen.insert(id.to_owned()) {
                continue;
            }
            let Some(path) = thread["cwd"].as_str() else {
                continue;
            };
            if let Some(cwd) = cwd
                && path != cwd.to_string_lossy()
                && !physical.as_ref().is_some_and(|cwd| {
                    Path::new(path)
                        .canonicalize()
                        .is_ok_and(|path| path == *cwd)
                })
            {
                continue;
            }
            let preview = thread["preview"].as_str().unwrap_or_default();
            let name = thread["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty());
            let updated = thread["updatedAt"]
                .as_i64()
                .or_else(|| thread["createdAt"].as_i64())
                .unwrap_or_default();
            found.push(json!({
                "threadId": id, "cwd": path,
                "title": name.or_else(|| thread["preview"].as_str()), "preview": preview,
                "updatedAt": updated.saturating_mul(1000),
            }));
        }
        cursor = reply["nextCursor"]
            .as_str()
            .filter(|cursor| !cursor.is_empty())
            .map(str::to_owned);
        if cursor.is_none() || seen.len() == before {
            break;
        }
    }
    found.truncate(limit);
    Ok(found)
}

struct AppServer {
    connection: Connection,
}

pub(crate) async fn connect_local_app_server(
    command: tokio::process::Command,
) -> DaemonResult<Connection> {
    Ok(AppServer::start(command).await?.connection)
}

/// Runs the Codex app-server `initialize` + `initialized` handshake over an already-spawned
/// connection (such as one hosted in the Thin Agent Process Host).
pub(crate) async fn initialize_app_server(connection: Connection) -> DaemonResult<Connection> {
    let _startup = tokio::time::timeout(Duration::from_secs(60), STARTUP.lock())
        .await
        .map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.startTimeout"
            ))
        })?;
    Ok(AppServer::handshake(connection).await?.connection)
}

impl AppServer {
    async fn start(command: tokio::process::Command) -> DaemonResult<Self> {
        let _startup = tokio::time::timeout(Duration::from_secs(60), STARTUP.lock())
            .await
            .map_err(|_| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.codex.startTimeout"
                ))
            })?;
        let connection = Connection::launch(command, FRAME_LIMIT)
            .map_err(|error| error.during(stoa_text::text!("daemonAgents.codex.startFailed")))?;
        Self::handshake(connection).await
    }

    async fn handshake(connection: Connection) -> DaemonResult<Self> {
        let mut app = Self { connection };
        let initialized = app
            .request(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "codex_app_server_daemon", "title": "Codex App Server Daemon", "version": "0.0.0"
                    },
                    "capabilities": {"experimentalApi":true,"mcpServerOpenaiFormElicitation":true},
                }),
            )
            .await;
        let identity = match initialized {
            Ok(identity) => identity,
            Err(error) => {
                app.close().await;
                return Err(error);
            }
        };
        app.connection.server_identity = identity["userAgent"].as_str().map(str::to_owned);
        app.write(json!({"method":"initialized","params":{}}))
            .await?;
        Ok(app)
    }

    async fn write(&self, message: Value) -> DaemonResult<()> {
        self.connection.caller.send(message).await
    }

    async fn request(&mut self, method: &str, params: Value) -> DaemonResult<Value> {
        reply_result(self.exchange(method, params).await?)
    }

    async fn exchange(&mut self, method: &str, params: Value) -> DaemonResult<Value> {
        self.exchange_observing(method, params, |_| Ok(())).await
    }

    async fn exchange_observing(
        &mut self,
        method: &str,
        params: Value,
        mut observe: impl FnMut(Value) -> DaemonResult<()>,
    ) -> DaemonResult<Value> {
        let caller = self.connection.caller.clone();
        let reply = caller.request(method, params, REQUEST_TIMEOUT);
        tokio::pin!(reply);
        loop {
            tokio::select! {
                biased;
                result = &mut reply => return result,
                message = self.read() => {
                    let message = message?;
                    if let Some(request_id) = message.get("id") {
                        // These queries never approve a provider's requests.
                        caller.send(json!({"id":request_id,"error":{
                            "code":-32601,"message":"This connection reads Codex settings and sessions."
                        }})).await?;
                    }
                    observe(message)?;
                }
            }
        }
    }

    async fn read(&mut self) -> DaemonResult<Value> {
        self.connection.next().await
    }

    async fn structured_turn(
        &mut self,
        thread: &str,
        cwd: &Path,
        prompt: &str,
        schema: &Value,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> DaemonResult<String> {
        let mut early = VecDeque::new();
        let started = self
            .exchange_observing(
                "turn/start",
                json!({
                    "threadId":thread,"cwd":cwd,"model":model,"effort":effort,"outputSchema":schema,
                    "input":[{"type":"text","text":prompt}],
                }),
                |message| {
                    refuse_title_input(&message)?;
                    if is_title_event(&message, thread) {
                        early.push_back(message);
                    }
                    Ok(())
                },
            )
            .await
            .and_then(reply_result)?;
        let turn = started["turn"]["id"].as_str().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.titles.codexNotStarted"
            ))
        })?;
        let mut final_text = None;
        loop {
            let message = if let Some(message) = early.pop_front() {
                message
            } else {
                self.read().await?
            };
            refuse_title_input(&message)?;
            if !is_title_event(&message, thread) {
                continue;
            }
            let params = &message["params"];
            let event_turn = params["turnId"]
                .as_str()
                .or_else(|| params["turn"]["id"].as_str());
            if event_turn != Some(turn) {
                continue;
            }
            if message["method"] == "item/completed" && params["item"]["type"] == "agentMessage" {
                final_text = params["item"]["text"].as_str().map(str::to_owned);
            } else if message["method"] == "turn/completed" {
                if params["turn"]["status"] != "completed" {
                    return Err(params["turn"]["error"]["message"].as_str().map_or_else(
                        || {
                            DaemonError::said(stoa_protocol::agent_text!(
                                "daemonAgents.titles.codexUnfinished"
                            ))
                        },
                        DaemonError::remote,
                    ));
                }
                return final_text.ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.titles.codexNoTitle"
                    ))
                });
            }
        }
    }

    async fn close(self) {
        self.connection.close().await;
    }
}

fn is_title_event(message: &Value, thread: &str) -> bool {
    message["params"]["threadId"] == thread
        && matches!(
            message["method"].as_str(),
            Some("item/completed" | "turn/completed")
        )
}

fn refuse_title_input(message: &Value) -> DaemonResult<()> {
    if message.get("method").is_some() && message.get("id").is_some() {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.titles.codexAskedInput"
        )));
    }
    Ok(())
}

pub(super) fn reply_result(mut reply: Value) -> DaemonResult<Value> {
    if let Some(error) = reply.get("error").filter(|value| !value.is_null()) {
        return Err(error["message"].as_str().map_or_else(
            || DaemonError::said(stoa_protocol::agent_text!("daemonAgents.codex.refused")),
            DaemonError::remote,
        ));
    }
    if reply.get("result").is_none() {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.codex.noResult"
        )));
    }
    Ok(reply["result"].take())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn app_server_initializes_and_reads_paged_native_threads() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            case "$request" in *'"method":"initialize"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":1,"result":{}}'
            IFS= read -r request
            case "$request" in *'"method":"initialized"'*) ;; *) exit 1;; esac
            IFS= read -r request
            case "$request" in *'"method":"thread/list"'*'"sortKey":"updated_at"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"method":"account/updated","params":{}}'
            printf '%s\n' '{"id":2,"result":{"data":[{"id":"thread-new","cwd":"/project","name":"New title","preview":"first prompt","updatedAt":42},{"id":"no-cwd"}],"nextCursor":"first"}}'
            IFS= read -r request
            case "$request" in *'"cursor":"first"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":3,"result":{"data":[{"id":"thread-new","cwd":"/project"},{"id":"thread-old","cwd":"/project","preview":"previous prompt","createdAt":24}]}}'
        "#]);
        let mut app = AppServer::start(command).await.unwrap();
        let threads = list_threads(&mut app, Some(Path::new("/project")), 500)
            .await
            .unwrap();
        app.close().await;
        assert_eq!(threads, json!([
            {"threadId":"thread-new","cwd":"/project","title":"New title","preview":"first prompt","updatedAt":42000},
            {"threadId":"thread-old","cwd":"/project","title":"previous prompt","preview":"previous prompt","updatedAt":24000}
        ]).as_array().unwrap().to_vec());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_settings_retry_a_version_conflict_and_report_project_overrides() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{}}'
            IFS= read -r request
            IFS= read -r request
            case "$request" in *'"method":"config/read"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":2,"result":{"layers":[{"name":{"type":"user"},"version":"before"}]}}'
            IFS= read -r request
            case "$request" in *'"method":"config/batchWrite"'*'"expectedVersion":"before"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":3,"error":{"code":-32000,"message":"stale","data":{"config_write_error_code":"configVersionConflict"}}}'
            IFS= read -r request
            printf '%s\n' '{"id":4,"result":{"layers":[{"name":{"type":"user"},"version":"after"}]}}'
            IFS= read -r request
            case "$request" in *'"method":"config/batchWrite"'*'"keyPath":"model"'*'"value":"my-model"'*'"expectedVersion":"after"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":5,"result":{}}'
            IFS= read -r request
            printf '%s\n' '{"id":6,"result":{"origins":{"model":{"name":{"type":"project","dotCodexFolder":"/project/.codex"}}}}}'
        "#]);
        let mut app = AppServer::start(command).await.unwrap();
        let (edits, session_only) = settings_edits(&json!({
            "model": "my-model",
            "options": {"unknown":true},
        }));
        let result = save_settings(&mut app, Path::new("/project"), &edits, session_only)
            .await
            .unwrap();
        app.close().await;
        assert_eq!(
            result,
            json!({
                "saved": ["model"],
                "overridden": [{"setting":"model","by":"project","path":"/project/.codex/config.toml"}],
                "sessionOnly": [{"setting":"option:unknown","reason":"no-mechanism"}],
            })
        );
    }

    #[test]
    fn stoa_launches_export_no_telemetry() {
        let launch = Launcher {
            program: PathBuf::from("/usr/local/bin/codex"),
            environment: ShellEnvironment::new(),
            arguments: STOA_LAUNCH.map(str::to_owned).to_vec(),
        };
        let command = launch.command();
        let arguments: Vec<_> = command
            .as_std()
            .get_args()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        assert_eq!(arguments.last().map(String::as_str), Some("app-server"));
        for setting in [
            "otel.exporter=\"none\"",
            "otel.trace_exporter=\"none\"",
            "otel.metrics_exporter=\"none\"",
            "otel.log_user_prompt=false",
        ] {
            assert!(
                arguments.iter().any(|argument| argument == setting),
                "{setting}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn metadata_retries_invalid_structure_and_observes_events_before_a_turn_reply() {
        let mut command = crate::process::async_command("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r request
            printf '%s\n' '{"id":1,"result":{}}'
            IFS= read -r request
            IFS= read -r request
            case "$request" in *'"method":"config/read"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":2,"result":{"config":{"mcp_servers":{"mail":{"command":"x"}}}}}'
            IFS= read -r request
            case "$request" in *'"method":"thread/start"'*'"mcp_servers":{"mail":{"enabled":false}}'*'"notify":[]'*'"ephemeral":true'*'"sandbox":"read-only"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":3,"result":{"thread":{"id":"title-thread"}}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*'"effort":"low"'*'sample facts'*'"outputSchema"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":4,"result":{"turn":{"id":"first"}}}'
            printf '%s\n' '{"method":"item/completed","params":{"threadId":"title-thread","turnId":"first","item":{"type":"agentMessage","text":"{\"identities\":[{\"id\":\"unsupported\"}]}"}}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"title-thread","turn":{"id":"first","status":"completed"}}}'
            IFS= read -r request
            case "$request" in *'"method":"turn/start"'*'did not match'*) ;; *) exit 1;; esac
            printf '%s\n' '{"method":"item/completed","params":{"threadId":"title-thread","turnId":"second","item":{"type":"agentMessage","text":"{\"identities\":[\"0\"]}"}}}'
            printf '%s\n' '{"id":5,"result":{"turn":{"id":"second"}}}'
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"title-thread","turn":{"id":"second","status":"completed"}}}'
        "#]);
        let mut app = AppServer::start(command).await.unwrap();
        let response = generate_metadata(
            &mut app, Path::new("/project"), "Instructions", &json!("sample facts"),
            &json!({
                "type":"object","properties":{"identities":{"type":"array","items":{"type":"string","enum":["0"]}}},
                "required":["identities"],"additionalProperties":false,
            }), None, Some("low"),
        ).await.unwrap();
        app.close().await;
        assert_eq!(response, json!({"identities":["0"]}));
    }
}
