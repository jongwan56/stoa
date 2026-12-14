//! What `claude`, `codex` and `agy` typed in a Stoa Terminal do: a command line that starts an
//! interactive session opens it in that Pane as an Agent Pane, with the options it was given, and
//! any other runs the agent's own CLI.
//!
//! Each agent's options are read as its CLI reads them. An option Stoa does not know, or cannot
//! give a session run in a Pane, fails the command, and the Terminal stays.
use crate::error::{DaemonError, DaemonResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    ffi::{OsStr, OsString},
    io::IsTerminal,
    path::{Path, PathBuf},
};

/// The agents whose command opens a Pane in a Stoa Terminal: the program name and Host provider.
pub const PROGRAMS: [(&str, &str); 3] = [
    ("claude", "claude"),
    ("codex", "codex"),
    ("agy", "antigravity"),
];

/// What a command line asks for.
#[derive(Clone, Debug, PartialEq)]
pub enum Invocation {
    /// Not an interactive session, such as a subcommand, `--print` or `--help`: the CLI runs it.
    Native,
    /// An interactive session, which opens in the Pane.
    Pane(PaneLaunch),
    /// A session Stoa cannot open as asked.
    Unsupported(String),
}

/// The session a command line opens, and what it starts with.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneLaunch {
    pub provider: String,
    pub session: SessionChoice,
    /// The first message, sent once the session opens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// The working directory the command names in place of the shell's (`codex --cd`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    /// Session settings: the `model`, `modeId`, `thinkingOptionId` and `title` the options chose,
    /// and the agent's other options as `launchArguments`, which its process starts with.
    pub settings: Map<String, Value>,
}

/// Which session the Pane opens.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionChoice {
    New,
    /// A stored session by ID or by name. For Claude Code a value that names none is a search for
    /// the session list, as `claude --resume <term>` is.
    Resume {
        session: String,
    },
    /// The most recent session in the working directory, or in any with `all`.
    Latest {
        all: bool,
    },
    /// A session the user chooses in the Pane from a list of stored ones.
    Pick {
        all: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
    },
}

/// Reads `arguments`, without the program name, as `program`'s CLI does.
pub fn parse(program: &str, arguments: &[String]) -> Invocation {
    match program {
        "claude" => {
            let mut parser = Parser::new("claude", "claude", CLAUDE, Grammar::Commander);
            parser.commands = &CLAUDE_COMMANDS;
            parser.run(arguments)
        }
        "codex" => codex(arguments),
        "agy" => Parser::new("agy", "antigravity", AGY, Grammar::GoFlag).run(arguments),
        _ => Invocation::Native,
    }
}

/// Runs `program` typed in a Stoa Terminal, whose shell finds this shim before the agent's CLI.
/// An interactive session opens in the Terminal's Pane; anything else runs the CLI with the
/// arguments as typed.
pub async fn run_typed(program: &str, arguments: Vec<OsString>) -> DaemonResult<i32> {
    let path = without_shims_os(&crate::env::path().unwrap_or_default());
    let Some(executable) = find(program, &path) else {
        eprintln!("{program}: command not found");
        return Ok(127);
    };
    let typed = arguments
        .iter()
        .map(|argument| argument.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    let invocation = if crate::env::pane_id().is_some()
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
    {
        match parse(program, &typed) {
            // A session takes its arguments as text; the CLI reads any other command line.
            Invocation::Pane(_) if arguments.iter().any(|argument| argument.to_str().is_none()) => {
                Invocation::Unsupported(format!(
                    "{program}: a Stoa Agent Pane takes only UTF-8 arguments"
                ))
            }
            invocation => invocation,
        }
    } else {
        Invocation::Native
    };
    match invocation {
        Invocation::Native => run_native(&executable, program, &arguments, &path),
        Invocation::Unsupported(message) => {
            eprintln!("{message}");
            Ok(2)
        }
        Invocation::Pane(launch) => open_pane(program, launch).await,
    }
}

async fn open_pane(program: &str, launch: PaneLaunch) -> DaemonResult<i32> {
    use crate::agent::LocalAgentLaunchResponse;
    let source_pane_id = crate::env::pane_id()
        .unwrap_or_default()
        .parse()
        .map_err(|error| DaemonError::configuration(format!("invalid STOA_PANE_ID: {error}")))?;
    let paths = crate::env::daemon_root().map_or_else(
        crate::config::Paths::discover,
        crate::config::Paths::from_root,
    )?;
    let config = crate::config::DaemonConfig::load(&paths.config_file)?;
    let response = crate::control::request_launch(
        &paths.state_dir,
        config.daemon_id,
        crate::agent::LocalAgentLaunchRequest {
            operation_id: uuid::Uuid::now_v7(),
            source_pane_id,
            cwd: crate::agent::calling_shell_directory()?,
            launch,
            env: crate::agent::calling_shell_environment(),
        },
    )
    .await?;
    match response {
        LocalAgentLaunchResponse::Starting { pane_id } => {
            println!("Starting {program} in Agent Pane {pane_id}.");
        }
        LocalAgentLaunchResponse::Reused { pane_id, .. } => {
            println!("This {program} session is already open in Agent Pane {pane_id}.");
        }
        LocalAgentLaunchResponse::Choosing { pane_id } => {
            println!("Choose a session in Agent Pane {pane_id}.");
        }
    }
    Ok(0)
}

/// `path` without any directory of Stoa Terminal agent commands: the search path the agent's CLI
/// and an agent started from a Terminal see, as outside Stoa. A directory is one by what its
/// commands are, not by `STOA_AGENT_SHIMS`, which a command can run without.
pub fn without_shims(path: &str) -> String {
    without_shims_os(OsStr::new(path))
        .into_string()
        .unwrap_or_else(|_| path.to_owned())
}

pub(crate) fn without_shims_os(path: &OsStr) -> OsString {
    let kept = std::env::split_paths(path)
        .filter(|directory| !holds_shims(directory))
        .collect::<Vec<_>>();
    std::env::join_paths(kept).unwrap_or_else(|_| path.to_owned())
}

#[cfg(unix)]
fn holds_shims(directory: &Path) -> bool {
    crate::terminal_host::shell::SHIM_PROGRAMS
        .iter()
        .any(|program| crate::terminal_host::shell::is_shim(&directory.join(program)))
}

#[cfg(not(unix))]
fn holds_shims(_directory: &Path) -> bool {
    false
}

/// The first executable named `program` on `path`, as the shell would find it without the shim.
fn find(program: &str, path: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|directory| !directory.as_os_str().is_empty())
        .map(|directory| directory.join(program))
        .find(|candidate| is_executable(candidate))
}

#[cfg(unix)]
fn is_executable(candidate: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(candidate)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(candidate: &Path) -> bool {
    candidate.is_file()
}

/// Replaces this process with the agent's CLI, which sees the search path without the shim.
#[cfg(unix)]
fn run_native(
    executable: &Path,
    program: &str,
    arguments: &[OsString],
    path: &OsStr,
) -> DaemonResult<i32> {
    use std::os::unix::process::CommandExt;
    let error = crate::process::command(executable)
        .arg0(program)
        .args(arguments)
        .env("PATH", path)
        .env_remove("STOA_AGENT_SHIMS")
        .exec();
    Err(DaemonError::configuration(format!(
        "{program}: cannot run {}: {error}",
        executable.display()
    )))
}

#[cfg(not(unix))]
fn run_native(
    executable: &Path,
    _program: &str,
    arguments: &[OsString],
    path: &OsStr,
) -> DaemonResult<i32> {
    let status = crate::process::command(executable)
        .args(arguments)
        .env("PATH", path)
        .env_remove("STOA_AGENT_SHIMS")
        .status()?;
    Ok(status.code().unwrap_or(1))
}

/// How an option takes values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Arity {
    Flag,
    Value,
    /// Takes the next argument when it does not start with `-`.
    Optional,
    /// Takes every following argument up to one that starts with `-`.
    Variadic,
}

/// What Stoa does with an option.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    /// The agent process starts with it.
    Launch,
    /// Becomes this session setting.
    Setting(&'static str),
    /// Sets the permission mode to this value.
    Mode(&'static str),
    /// `codex --sandbox` and `--ask-for-approval`: a config override with this key.
    Config(&'static str),
    Resume,
    Continue,
    /// The first message.
    Prompt,
    /// The directory the session works in.
    Directory,
    /// `codex resume --all`: sessions of every directory.
    AllDirectories,
    /// Changes only how the terminal shows the session.
    Ignore,
    /// The CLI runs the command line, which starts no interactive session.
    Native,
    /// Only `--print` takes it.
    PrintOnly,
    /// A Pane cannot run a session with it.
    Unsupported,
}

struct OptionSpec {
    names: &'static [&'static str],
    arity: Arity,
    action: Action,
}

const fn option(names: &'static [&'static str], arity: Arity, action: Action) -> OptionSpec {
    OptionSpec {
        names,
        arity,
        action,
    }
}

use Action::*;
use Arity::*;

/// Claude Code 2.1's options.
const CLAUDE: &[OptionSpec] = &[
    option(&["-p", "--print"], Flag, Native),
    option(&["-h", "--help"], Flag, Native),
    option(&["-v", "--version"], Flag, Native),
    option(&["--bg", "--background"], Flag, Native),
    option(&["--desktop"], Flag, Native),
    option(&["-r", "--resume"], Optional, Resume),
    option(&["-c", "--continue"], Flag, Continue),
    option(&["--model"], Value, Setting("model")),
    option(&["--permission-mode"], Value, Setting("modeId")),
    option(&["--effort"], Value, Setting("thinkingOptionId")),
    option(&["-n", "--name"], Value, Setting("title")),
    option(
        &["--dangerously-skip-permissions"],
        Flag,
        Mode("bypassPermissions"),
    ),
    option(&["--add-dir"], Variadic, Launch),
    option(&["--agent"], Value, Launch),
    option(&["--agents"], Value, Launch),
    option(&["--allow-dangerously-skip-permissions"], Flag, Launch),
    option(&["--allowedTools", "--allowed-tools"], Variadic, Launch),
    option(&["--append-system-prompt"], Value, Launch),
    option(&["--append-system-prompt-file"], Value, Launch),
    option(&["--autocompact"], Value, Launch),
    option(&["--bare"], Flag, Launch),
    option(&["--betas"], Variadic, Launch),
    option(&["--brief"], Flag, Launch),
    option(&["--chrome"], Flag, Launch),
    option(&["--no-chrome"], Flag, Launch),
    option(&["-d", "--debug"], Optional, Launch),
    option(&["--debug-file"], Value, Launch),
    option(&["--disable-slash-commands"], Flag, Launch),
    option(
        &["--disallowedTools", "--disallowed-tools"],
        Variadic,
        Launch,
    ),
    option(&["--exclude-dynamic-system-prompt-sections"], Flag, Launch),
    option(&["--fallback-model"], Value, Launch),
    option(&["--file"], Variadic, Launch),
    option(&["--mcp-config"], Variadic, Launch),
    option(&["--plugin-dir"], Value, Launch),
    option(&["--plugin-url"], Value, Launch),
    option(&["--restricted"], Flag, Launch),
    option(&["--safe-mode"], Flag, Launch),
    option(&["--setting-sources"], Value, Launch),
    option(&["--settings"], Value, Launch),
    option(&["--strict-mcp-config"], Flag, Launch),
    option(&["--system-prompt"], Value, Launch),
    option(&["--system-prompt-file"], Value, Launch),
    option(&["--system-prompt-snapshot"], Value, Launch),
    option(&["--tools"], Variadic, Launch),
    option(&["--verbose"], Flag, Launch),
    option(&["--forward-subagent-text"], Flag, PrintOnly),
    option(&["--include-hook-events"], Flag, PrintOnly),
    option(&["--include-partial-messages"], Flag, PrintOnly),
    option(&["--input-format"], Value, PrintOnly),
    option(&["--json-schema"], Value, PrintOnly),
    option(&["--max-budget-usd"], Value, PrintOnly),
    option(&["--no-session-persistence"], Flag, PrintOnly),
    option(&["--output-format"], Value, PrintOnly),
    option(&["--permission-prompts"], Value, PrintOnly),
    option(&["--replay-user-messages"], Flag, PrintOnly),
    option(&["--ax-screen-reader"], Flag, Unsupported),
    option(&["--cloud"], Optional, Unsupported),
    option(&["--environment"], Value, Unsupported),
    option(&["--fork-session"], Flag, Unsupported),
    option(&["--from-pr"], Optional, Unsupported),
    option(&["--ide"], Flag, Unsupported),
    option(&["--prompt-suggestions"], Optional, Unsupported),
    option(&["--remote-control"], Optional, Unsupported),
    option(
        &["--remote-control-session-name-prefix"],
        Value,
        Unsupported,
    ),
    option(&["--session-id"], Value, Unsupported),
    option(&["--teleport"], Optional, Unsupported),
    option(&["--tmux"], Optional, Unsupported),
    option(&["-w", "--worktree"], Optional, Unsupported),
];

/// Codex CLI 0.172's options for a session, at the top level and after `resume`.
const CODEX: &[OptionSpec] = &[
    option(&["-h", "--help"], Flag, Native),
    option(&["-V", "--version"], Flag, Native),
    option(&["-c", "--config"], Value, Launch),
    option(&["--enable"], Value, Launch),
    option(&["--disable"], Value, Launch),
    option(&["-m", "--model"], Value, Setting("model")),
    option(&["-s", "--sandbox"], Value, Config("sandbox_mode")),
    option(
        &["-a", "--ask-for-approval"],
        Value,
        Config("approval_policy"),
    ),
    option(&["--approve-for-me"], Flag, Mode("auto-review")),
    option(
        &["--dangerously-bypass-approvals-and-sandbox", "--yolo"],
        Flag,
        Mode("full-access"),
    ),
    option(&["-C", "--cd"], Value, Directory),
    option(&["--no-alt-screen"], Flag, Ignore),
    option(&["--no-daemon"], Flag, Ignore),
    option(&["--add-dir"], Value, Unsupported),
    option(&["--dangerously-bypass-hook-trust"], Flag, Unsupported),
    option(&["-i", "--image"], Variadic, Unsupported),
    option(&["--local-provider"], Value, Unsupported),
    option(&["--oss"], Flag, Unsupported),
    option(&["-p", "--profile"], Value, Unsupported),
    option(&["--remote"], Value, Unsupported),
    option(&["--remote-auth-token-env"], Value, Unsupported),
    option(&["--search"], Flag, Unsupported),
    option(&["--strict-config"], Flag, Unsupported),
    option(&["--worktree"], Flag, Unsupported),
];

/// `codex resume`'s own options.
const CODEX_RESUME: &[OptionSpec] = &[
    option(&["--last"], Flag, Continue),
    option(&["--all"], Flag, AllDirectories),
    option(&["--include-non-interactive"], Flag, Unsupported),
];

/// Antigravity CLI 1.5's options. Go's flag package takes `-name` and `--name` alike.
const AGY: &[OptionSpec] = &[
    option(&["-p", "--print", "--prompt"], Value, Native),
    option(&["-h", "--help"], Flag, Native),
    option(&["--version"], Flag, Native),
    option(&["-c", "--continue"], Flag, Continue),
    option(&["-r", "--resume", "--conversation"], Value, Resume),
    option(&["-i", "--prompt-interactive"], Value, Prompt),
    option(&["--model"], Value, Setting("model")),
    option(&["--mode"], Value, Setting("modeId")),
    option(&["--effort"], Value, Setting("thinkingOptionId")),
    option(&["--add-dir"], Value, Launch),
    option(&["--agent"], Value, Launch),
    option(&["--dangerously-skip-permissions"], Flag, Launch),
    option(&["--log-file"], Value, Launch),
    option(&["--sandbox"], Flag, Launch),
    option(&["--disable-slash-commands"], Flag, PrintOnly),
    option(&["--input-format"], Value, PrintOnly),
    option(&["--json-schema"], Value, PrintOnly),
    option(&["--output-format"], Value, PrintOnly),
    option(&["--print-timeout"], Value, PrintOnly),
    option(&["--new-project"], Flag, Unsupported),
    option(&["--project"], Value, Unsupported),
    option(&["--remote-agent"], Flag, Unsupported),
    option(&["--remote-control"], Flag, Unsupported),
    option(&["--settings"], Value, Unsupported),
];

/// How a CLI spells options.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Grammar {
    /// Commander (Claude Code): `--name value`, `--name=value`, `-x value`; options and the prompt
    /// mix in any order.
    Commander,
    /// clap (Codex): as Commander, and `-xvalue`.
    Clap,
    /// Go's flag package (Antigravity): `-name` or `--name`, `=value` or a separate value; a flag
    /// that takes none takes only `=value`. Options end at the first other argument.
    GoFlag,
}

struct Parser {
    program: &'static str,
    provider: &'static str,
    options: Vec<&'static OptionSpec>,
    grammar: Grammar,
    session: SessionChoice,
    prompt: Option<String>,
    cwd: Option<PathBuf>,
    settings: Map<String, Value>,
    launch: Vec<String>,
    positionals: Vec<String>,
    /// The options given that make the CLI run the command itself, wherever they stand, by their
    /// first name. A Go flag set false later is taken out.
    natives: Vec<&'static str>,
    /// Why a Pane cannot open the session, from each option given that says so, in order.
    refusals: Vec<(&'static str, String)>,
    /// The subcommands a first positional names, which the CLI runs.
    commands: &'static [&'static str],
    all: bool,
}

/// The outcome of reading one option.
enum Step {
    Continue,
    Stop(Invocation),
}

impl Parser {
    fn new(
        program: &'static str,
        provider: &'static str,
        options: &'static [OptionSpec],
        grammar: Grammar,
    ) -> Self {
        Self {
            program,
            provider,
            options: options.iter().collect(),
            grammar,
            session: SessionChoice::New,
            prompt: None,
            cwd: None,
            settings: Map::new(),
            launch: Vec::new(),
            positionals: Vec::new(),
            natives: Vec::new(),
            refusals: Vec::new(),
            commands: &[],
            all: false,
        }
    }

    /// Reads options and positionals. A positional ends Go-style options; with Commander and clap
    /// everything after `--` is positional.
    fn read(&mut self, arguments: &[String]) -> Option<Invocation> {
        let mut index = 0;
        let mut options_end = false;
        while index < arguments.len() {
            let argument = &arguments[index];
            index += 1;
            if options_end || !argument.starts_with('-') || argument == "-" {
                if !options_end
                    && self.positionals.is_empty()
                    && self.commands.contains(&argument.as_str())
                {
                    // A subcommand reads the arguments after it with options of its own.
                    return Some(Invocation::Native);
                }
                self.positionals.push(argument.clone());
                if self.grammar == Grammar::GoFlag {
                    options_end = true;
                }
                continue;
            }
            if argument == "--" {
                options_end = true;
                continue;
            }
            if let Step::Stop(invocation) = self.option(argument, arguments, &mut index) {
                if self.is_native() {
                    return Some(Invocation::Native);
                }
                return Some(self.native_anywhere(arguments).unwrap_or(invocation));
            }
        }
        self.outcome()
    }

    /// What options read so far decide: the CLI runs a command line any option hands it, and a
    /// refused option fails the rest.
    fn outcome(&mut self) -> Option<Invocation> {
        if self.is_native() {
            return Some(Invocation::Native);
        }
        let refusal = self.refusals.drain(..).next();
        refusal.map(|(_, message)| Invocation::Unsupported(message))
    }

    fn is_native(&self) -> bool {
        !self.natives.is_empty()
    }

    /// After an option that cannot be read: the CLI still runs the command line when any argument
    /// is one of the options that hand it the command.
    fn native_anywhere(&self, arguments: &[String]) -> Option<Invocation> {
        arguments
            .iter()
            .take_while(|argument| *argument != "--")
            .any(|argument| {
                let name = argument.split('=').next().unwrap_or(argument);
                match self.lookup(name) {
                    Some(spec) => spec.action == Native,
                    None => self.shorts(argument).any(|spec| spec.action == Native),
                }
            })
            .then_some(Invocation::Native)
    }

    /// The options of short flags written together (`-cp`), up to one that takes a value.
    fn shorts<'a>(&'a self, argument: &'a str) -> impl Iterator<Item = &'static OptionSpec> + 'a {
        let together = self.grammar != Grammar::GoFlag
            && argument.starts_with('-')
            && !argument.starts_with("--");
        let mut taking = true;
        argument
            .chars()
            .skip(1)
            .filter(move |_| together)
            .map_while(move |character| {
                let spec = self.lookup(&format!("-{character}")).filter(|_| taking)?;
                taking = spec.arity == Flag;
                Some(spec)
            })
    }

    fn run(mut self, arguments: &[String]) -> Invocation {
        if let Some(invocation) = self.read(arguments) {
            return invocation;
        }
        let mut positionals = std::mem::take(&mut self.positionals).into_iter();
        if let Some(first) = positionals.next() {
            if self.grammar == Grammar::GoFlag {
                // Antigravity takes no prompt argument: what follows the options is a command.
                return Invocation::Native;
            }
            if positionals.next().is_some() {
                return Invocation::Unsupported(format!(
                    "{}: too many arguments; quote the prompt as one argument",
                    self.program
                ));
            }
            self.prompt = Some(first);
        }
        self.finish()
    }

    fn finish(mut self) -> Invocation {
        if self.settings.contains_key("title") && self.session != SessionChoice::New {
            return Invocation::Unsupported(format!(
                "{}: a Stoa Agent Pane names only a new session; rename a resumed one in its Pane",
                self.program
            ));
        }
        if !self.launch.is_empty() {
            self.settings
                .insert("launchArguments".into(), json!(self.launch));
        }
        Invocation::Pane(PaneLaunch {
            provider: self.provider.into(),
            session: self.session,
            prompt: self.prompt,
            cwd: self.cwd,
            settings: self.settings,
        })
    }

    fn lookup(&self, name: &str) -> Option<&'static OptionSpec> {
        let alternate = (self.grammar == Grammar::GoFlag && !name.starts_with("--"))
            .then(|| format!("-{name}"));
        self.options.iter().copied().find(|spec| {
            spec.names
                .iter()
                .any(|candidate| *candidate == name || Some(*candidate) == alternate.as_deref())
        })
    }

    fn option(&mut self, argument: &str, arguments: &[String], index: &mut usize) -> Step {
        let (name, attached) = match argument.split_once('=') {
            Some((name, value)) => (name.to_owned(), Some(value.to_owned())),
            None => (argument.to_owned(), None),
        };
        let (spec, attached) = match self.lookup(&name) {
            Some(spec) => (spec, attached),
            None => match self.short_with_value(argument) {
                Some(found) => found,
                None => {
                    if let Some(step) = self.combined_short(argument, arguments, index) {
                        return step;
                    }
                    return Step::Stop(Invocation::Unsupported(format!(
                        "{}: Stoa does not know the option {name}",
                        self.program
                    )));
                }
            },
        };
        let shown = spec.names.last().copied().unwrap_or(argument);
        let is_attached = attached.is_some();
        let mut values = Vec::new();
        match spec.arity {
            Flag => {
                if let Some(value) = &attached {
                    if self.grammar != Grammar::GoFlag {
                        return Step::Stop(Invocation::Unsupported(format!(
                            "{}: {shown} takes no value",
                            self.program
                        )));
                    }
                    // Go's strconv.ParseBool. The CLI reads a launch option's value itself.
                    let on = match value.as_str() {
                        "1" | "t" | "T" | "true" | "TRUE" | "True" => true,
                        "0" | "f" | "F" | "false" | "FALSE" | "False" => false,
                        _ => {
                            return Step::Stop(Invocation::Unsupported(format!(
                                "{}: invalid boolean value {value:?} for {shown}",
                                self.program
                            )));
                        }
                    };
                    if !on {
                        match spec.action {
                            // agy reads the value itself.
                            Launch => {}
                            // Go's flag package refuses `-h=false`, so agy prints its usage.
                            Native if spec.names.contains(&"--help") => {}
                            // A later `=false` undoes an earlier `-c`.
                            Continue => {
                                if matches!(self.session, SessionChoice::Latest { .. }) {
                                    self.session = SessionChoice::New;
                                }
                                return Step::Continue;
                            }
                            // The flag is as if not given, whatever an earlier one said.
                            _ => {
                                let key = spec.names[0];
                                self.natives.retain(|given| *given != key);
                                self.refusals.retain(|(given, _)| *given != key);
                                return Step::Continue;
                            }
                        }
                    }
                }
            }
            Value => match attached {
                Some(value) => values.push(value),
                None => match arguments.get(*index) {
                    Some(value) => {
                        values.push(value.clone());
                        *index += 1;
                    }
                    None => {
                        return Step::Stop(Invocation::Unsupported(format!(
                            "{}: {shown} needs a value",
                            self.program
                        )));
                    }
                },
            },
            Optional => match attached {
                Some(value) => values.push(value),
                None => {
                    if let Some(value) = arguments
                        .get(*index)
                        .filter(|value| !value.starts_with('-'))
                    {
                        values.push(value.clone());
                        *index += 1;
                    }
                }
            },
            Variadic => {
                // A value attached with `=` is the only one; otherwise the option takes the
                // arguments up to the next option.
                let more = attached.is_none();
                values.extend(attached);
                while let Some(value) = arguments
                    .get(*index)
                    .filter(|value| more && !value.starts_with('-'))
                {
                    values.push(value.clone());
                    *index += 1;
                }
                if values.is_empty() {
                    return Step::Stop(Invocation::Unsupported(format!(
                        "{}: {shown} needs a value",
                        self.program
                    )));
                }
            }
        }
        self.apply(spec, shown, argument, is_attached, values)
    }

    /// clap's `-xvalue`: a short option with its value attached.
    fn short_with_value(&self, argument: &str) -> Option<(&'static OptionSpec, Option<String>)> {
        if self.grammar != Grammar::Clap
            || argument.starts_with("--")
            || argument.len() <= 2
            || !argument.is_char_boundary(2)
        {
            return None;
        }
        let (name, value) = argument.split_at(2);
        let spec = self.lookup(name)?;
        (spec.arity != Flag).then(|| (spec, Some(value.trim_start_matches('=').to_owned())))
    }

    /// Commander's and clap's `-abc`: short options written together, each a flag until one that
    /// takes a value, which takes the rest, `=` included (`-nfoo=bar` names `foo=bar`).
    fn combined_short(
        &mut self,
        argument: &str,
        arguments: &[String],
        index: &mut usize,
    ) -> Option<Step> {
        if self.grammar == Grammar::GoFlag
            || argument.starts_with("--")
            || argument.len() <= 2
            || !argument.is_char_boundary(2)
        {
            return None;
        }
        let (name, rest) = argument.split_at(2);
        let spec = self.lookup(name)?;
        Some(if spec.arity == Flag {
            match self.option(name, arguments, index) {
                Step::Continue => self.option(&format!("-{rest}"), arguments, index),
                stop => stop,
            }
        } else {
            let shown = spec.names.last().copied().unwrap_or(name);
            // As typed: Commander reads `-dapi` as `-d api`, but `-d=api` as `-d =api`.
            self.apply(spec, shown, argument, true, vec![rest.to_owned()])
        })
    }

    fn apply(
        &mut self,
        spec: &OptionSpec,
        shown: &str,
        argument: &str,
        attached: bool,
        values: Vec<String>,
    ) -> Step {
        let program = self.program;
        let key = spec.names[0];
        let mut refuse = |message: String| {
            if !self.refusals.iter().any(|(given, _)| *given == key) {
                self.refusals.push((key, message));
            }
        };
        match spec.action {
            Native => {
                if !self.natives.contains(&key) {
                    self.natives.push(key);
                }
            }
            PrintOnly => refuse(format!("{program}: {shown} works only with --print")),
            Unsupported => refuse(format!(
                "{program}: a Stoa Agent Pane cannot open a session with {shown}"
            )),
            Ignore => {}
            Launch => {
                // As typed: the option with any value attached to it, then the values after it.
                self.launch.push(argument.to_owned());
                self.launch
                    .extend(values.into_iter().skip(usize::from(attached)));
            }
            Setting(key) => {
                self.settings
                    .insert(key.into(), json!(values.into_iter().next()));
            }
            Mode(mode) => {
                self.settings.insert("modeId".into(), json!(mode));
            }
            Config(key) => {
                let value = values.into_iter().next().unwrap_or_default();
                self.launch.push("-c".into());
                self.launch.push(format!("{key}={}", toml_string(&value)));
            }
            Resume => {
                self.session = match values.into_iter().next() {
                    Some(session) => SessionChoice::Resume { session },
                    None => SessionChoice::Pick {
                        all: false,
                        query: None,
                    },
                };
            }
            Continue => {
                self.session = SessionChoice::Latest { all: false };
            }
            Prompt => {
                self.prompt = values.into_iter().next();
            }
            Directory => {
                self.cwd = values.into_iter().next().map(PathBuf::from);
            }
            AllDirectories => self.all = true,
        }
        Step::Continue
    }
}

/// A TOML basic string holding `value`, as `-c key=value` reads it.
fn toml_string(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for character in value.chars() {
        match character {
            '"' => quoted.push_str("\\\""),
            '\\' => quoted.push_str("\\\\"),
            _ => quoted.push(character),
        }
    }
    quoted.push('"');
    quoted
}

/// Claude Code's subcommands, which the CLI runs.
const CLAUDE_COMMANDS: [&str; 25] = [
    "accept-program",
    "agents",
    "attach",
    "auth",
    "auto-mode",
    "doctor",
    "gateway",
    "help",
    "import",
    "install",
    "kill",
    "logs",
    "mcp",
    "plugin",
    "plugins",
    "purge",
    "rc",
    "remote-control",
    "respawn",
    "rm",
    "setup-token",
    "stop",
    "ultrareview",
    "update",
    "upgrade",
];

/// Codex's subcommands that start no session in the terminal, which the CLI runs.
const CODEX_NATIVE_COMMANDS: [&str; 28] = [
    "exec",
    "e",
    "review",
    "login",
    "logout",
    "mcp",
    "plugin",
    "app-server",
    "remote-control",
    "app",
    "completion",
    "update",
    "doctor",
    "sandbox",
    "debug",
    "apply",
    "a",
    "queue",
    "archive",
    "delete",
    "migrate-rollouts",
    "migrate-nfs-db",
    "unarchive",
    "cloud",
    "exec-server",
    "execpolicy",
    "features",
    "responses-api-proxy",
];

/// Codex's subcommands that open a session view a Pane does not have.
const CODEX_UNSUPPORTED_COMMANDS: [&str; 2] = ["agents", "fork"];

fn codex(arguments: &[String]) -> Invocation {
    // Codex's options come before its subcommand, so the first positional decides what runs.
    let mut parser = Parser::new("codex", "codex", CODEX, Grammar::Clap);
    let mut index = 0;
    while index < arguments.len() {
        let argument = &arguments[index];
        if argument == "--" || !argument.starts_with('-') || argument == "-" {
            break;
        }
        index += 1;
        if let Step::Stop(invocation) = parser.option(argument, arguments, &mut index) {
            return parser.native_anywhere(arguments).unwrap_or(invocation);
        }
    }
    let rest = &arguments[index..];
    if parser.is_native() {
        return Invocation::Native;
    }
    match rest.first().map(String::as_str) {
        Some("help") => return Invocation::Native,
        Some(command) if CODEX_NATIVE_COMMANDS.contains(&command) => return Invocation::Native,
        Some(command) if CODEX_UNSUPPORTED_COMMANDS.contains(&command) => {
            let help = rest[1..]
                .iter()
                .take_while(|argument| *argument != "--")
                .any(|argument| matches!(argument.as_str(), "-h" | "--help" | "-V" | "--version"));
            if help {
                return Invocation::Native;
            }
            return Invocation::Unsupported(format!(
                "codex: a Stoa Agent Pane cannot open `codex {command}`"
            ));
        }
        Some("resume") => return codex_resume(parser, &rest[1..]),
        _ => {}
    }
    if let Some(invocation) = parser.read(rest) {
        return invocation;
    }
    let mut positionals = std::mem::take(&mut parser.positionals).into_iter();
    parser.prompt = positionals.next();
    if positionals.next().is_some() {
        return Invocation::Unsupported(
            "codex: too many arguments; quote the prompt as one argument".into(),
        );
    }
    parser.finish()
}

fn codex_resume(mut parser: Parser, arguments: &[String]) -> Invocation {
    parser.options.extend(CODEX_RESUME.iter());
    if let Some(invocation) = parser.read(arguments) {
        return invocation;
    }
    let all = parser.all;
    let last = parser.session == (SessionChoice::Latest { all: false });
    let mut positionals = std::mem::take(&mut parser.positionals).into_iter();
    parser.session = if last {
        // With `--last`, the one positional is the prompt.
        parser.prompt = positionals.next();
        SessionChoice::Latest { all }
    } else {
        match positionals.next() {
            Some(session) => {
                parser.prompt = positionals.next();
                SessionChoice::Resume { session }
            }
            None => SessionChoice::Pick { all, query: None },
        }
    };
    if positionals.next().is_some() {
        return Invocation::Unsupported(
            "codex: too many arguments; quote the prompt as one argument".into(),
        );
    }
    parser.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(program: &str, arguments: &[&str]) -> Invocation {
        let arguments = arguments
            .iter()
            .map(|argument| (*argument).to_owned())
            .collect::<Vec<_>>();
        parse(program, &arguments)
    }

    fn pane(program: &str, arguments: &[&str]) -> PaneLaunch {
        match run(program, arguments) {
            Invocation::Pane(launch) => launch,
            other => panic!("{program} {arguments:?} opened no Pane: {other:?}"),
        }
    }

    fn unsupported(program: &str, arguments: &[&str]) -> String {
        match run(program, arguments) {
            Invocation::Unsupported(message) => message,
            other => panic!("{program} {arguments:?} was accepted: {other:?}"),
        }
    }

    #[test]
    fn a_bare_command_opens_a_new_session_with_the_agents_own_settings() {
        for (program, provider) in PROGRAMS {
            let launch = pane(program, &[]);
            assert_eq!(launch.provider, provider);
            assert_eq!(launch.session, SessionChoice::New);
            assert!(launch.settings.is_empty());
            assert_eq!(launch.prompt, None);
        }
    }

    #[test]
    fn claude_options_reach_the_process_and_its_settings() {
        let launch = pane(
            "claude",
            &[
                "--safe-mode",
                "--model",
                "opus",
                "--add-dir",
                "../a",
                "../b",
                "--permission-mode=plan",
                "--debug",
                "-n",
                "work",
                "--settings={\"x\":1}",
                "fix the bug",
            ],
        );
        assert_eq!(
            Value::Object(launch.settings),
            json!({
                "model":"opus",
                "modeId":"plan",
                "title":"work",
                "launchArguments":[
                    "--safe-mode","--add-dir","../a","../b","--debug","--settings={\"x\":1}"
                ],
            })
        );
        assert_eq!(launch.prompt.as_deref(), Some("fix the bug"));
    }

    #[test]
    fn claude_variadic_options_take_arguments_up_to_the_next_option_as_commander_does() {
        let launch = pane("claude", &["--add-dir", "a", "prompt", "--verbose"]);
        assert_eq!(
            launch.settings["launchArguments"],
            json!(["--add-dir", "a", "prompt", "--verbose"])
        );
        assert_eq!(launch.prompt, None);
    }

    #[test]
    fn claude_resume_without_a_session_picks_one_in_the_pane() {
        assert_eq!(
            pane("claude", &["--resume"]).session,
            SessionChoice::Pick {
                all: false,
                query: None
            }
        );
        assert_eq!(
            pane("claude", &["-r", "auth refactor"]).session,
            SessionChoice::Resume {
                session: "auth refactor".into()
            }
        );
        assert_eq!(
            pane("claude", &["-c"]).session,
            SessionChoice::Latest { all: false }
        );
        assert_eq!(
            pane("claude", &["--dangerously-skip-permissions"]).settings["modeId"],
            json!("bypassPermissions")
        );
    }

    #[test]
    fn commands_that_start_no_interactive_session_run_the_cli() {
        for (program, arguments) in [
            ("claude", &["-p", "hi"][..]),
            ("claude", &["--model", "opus", "--print"]),
            ("claude", &["mcp", "list"]),
            ("claude", &["--version"]),
            ("claude", &["--bg"]),
            ("codex", &["exec", "hi"]),
            ("codex", &["-c", "x=1", "mcp", "list"]),
            ("codex", &["--help"]),
            ("agy", &["-p", "hi"]),
            ("agy", &["models"]),
            ("agy", &["--help"]),
        ] {
            assert_eq!(
                run(program, arguments),
                Invocation::Native,
                "{program} {arguments:?}"
            );
        }
    }

    #[test]
    fn options_a_pane_cannot_honour_fail_and_name_the_option() {
        assert!(unsupported("claude", &["--output-format", "json"]).contains("--print"));
        assert!(unsupported("claude", &["--tmux"]).contains("--tmux"));
        assert!(unsupported("claude", &["--no-such-option"]).contains("--no-such-option"));
        assert!(unsupported("claude", &["one", "two"]).contains("too many"));
        assert!(unsupported("codex", &["--image", "a.png"]).contains("--image"));
        assert!(unsupported("codex", &["fork"]).contains("fork"));
        assert!(unsupported("agy", &["--settings", "{}"]).contains("--settings"));
    }

    #[test]
    fn codex_overrides_reach_its_app_server_and_resume_reads_its_own_arguments() {
        let launch = pane(
            "codex",
            &[
                "-c",
                "projects={\"/w\"={trust_level=\"trusted\"}}",
                "-m",
                "gpt-5",
                "-s",
                "workspace-write",
                "--enable",
                "web",
                "-C",
                "/tmp",
                "write tests",
            ],
        );
        assert_eq!(
            Value::Object(launch.settings),
            json!({
                "model":"gpt-5",
                "launchArguments":[
                    "-c","projects={\"/w\"={trust_level=\"trusted\"}}",
                    "-c","sandbox_mode=\"workspace-write\"",
                    "--enable","web",
                ],
            })
        );
        assert_eq!(launch.cwd, Some(PathBuf::from("/tmp")));
        assert_eq!(launch.prompt.as_deref(), Some("write tests"));

        let resumed = pane(
            "codex",
            &["-cmodel_verbosity=\"low\"", "resume", "thread-1", "go on"],
        );
        assert_eq!(
            resumed.session,
            SessionChoice::Resume {
                session: "thread-1".into()
            }
        );
        assert_eq!(resumed.prompt.as_deref(), Some("go on"));
        assert_eq!(
            resumed.settings["launchArguments"],
            json!(["-cmodel_verbosity=\"low\""])
        );
        assert_eq!(
            pane("codex", &["resume", "--all"]).session,
            SessionChoice::Pick {
                all: true,
                query: None
            }
        );
        assert_eq!(
            pane("codex", &["resume", "--last", "--all"]).session,
            SessionChoice::Latest { all: true }
        );
        assert_eq!(
            pane("codex", &["--dangerously-bypass-approvals-and-sandbox"]).settings["modeId"],
            json!("full-access")
        );
    }

    #[test]
    fn agy_reads_go_flags() {
        let launch = pane(
            "agy",
            &[
                "-model=gemini-3",
                "--mode",
                "plan",
                "--add-dir",
                "/x",
                "-sandbox",
                "--dangerously-skip-permissions=false",
                "-i",
                "start",
            ],
        );
        assert_eq!(
            Value::Object(launch.settings),
            json!({
                "model":"gemini-3",
                "modeId":"plan",
                // agy reads its own flags' values, as it would typed.
                "launchArguments":["--add-dir","/x","-sandbox","--dangerously-skip-permissions=false"],
            })
        );
        assert_eq!(launch.prompt.as_deref(), Some("start"));
        assert_eq!(
            pane("agy", &["-r", "conv-1"]).session,
            SessionChoice::Resume {
                session: "conv-1".into()
            }
        );
        assert_eq!(
            pane("agy", &["--continue"]).session,
            SessionChoice::Latest { all: false }
        );
    }

    #[test]
    fn a_claude_subcommand_reads_its_own_options_and_a_prompt_after_dashes_is_a_prompt() {
        for arguments in [
            &["mcp", "add", "--transport", "http", "sentry", "https://x"][..],
            &["plugin", "install", "--scope", "project", "foo"],
            &["--debug=api", "respawn", "--all"],
            &["agents", "--json"],
        ] {
            assert_eq!(
                run("claude", arguments),
                Invocation::Native,
                "{arguments:?}"
            );
        }
        assert_eq!(
            pane("claude", &["--", "mcp"]).prompt.as_deref(),
            Some("mcp")
        );
    }

    #[test]
    fn options_are_read_as_each_cli_spells_them() {
        // Commander: a value attached with `=` is the variadic option's only one.
        let launch = pane("claude", &["--add-dir=../a", "fix the bug"]);
        assert_eq!(
            launch.settings["launchArguments"],
            json!(["--add-dir=../a"])
        );
        assert_eq!(launch.prompt.as_deref(), Some("fix the bug"));
        // Commander: short flags written together.
        assert_eq!(run("claude", &["-cp", "hi"]), Invocation::Native);
        assert_eq!(run("claude", &["-ch"]), Invocation::Native);
        assert_eq!(
            pane("claude", &["-dapi"]).settings["launchArguments"],
            json!(["-dapi"])
        );
        assert_eq!(
            pane("claude", &["--system-prompt-file", "p.md"]).settings["launchArguments"],
            json!(["--system-prompt-file", "p.md"])
        );
        assert!(unsupported("claude", &["-r", "work", "-n", "name"]).contains("new session"));
        // clap: a short option with a multibyte character after it is no option of Codex's.
        assert!(unsupported("codex", &["-한글"]).contains("-한글"));
        assert!(unsupported("codex", &["-ia.png"]).contains("--image"));
        assert_eq!(
            pane("codex", &["--yolo"]).settings["modeId"],
            json!("full-access")
        );
        for arguments in [
            &["fork", "--help"][..],
            &["--help", "fork"],
            &["agents", "-h"],
        ] {
            assert_eq!(run("codex", arguments), Invocation::Native, "{arguments:?}");
        }
        assert_eq!(
            pane("codex", &["resume", "-C", "/x", "--all"]).session,
            SessionChoice::Pick {
                all: true,
                query: None
            }
        );
        // Go flags: --print takes the prompt; help runs agy whatever its value.
        for arguments in [
            &["--version"][..],
            &["-p", "hi"],
            &["--print=false"],
            &["-h=false"],
        ] {
            assert_eq!(run("agy", arguments), Invocation::Native, "{arguments:?}");
        }
        assert!(unsupported("agy", &["--sandbox=bogus"]).contains("invalid boolean"));
        assert_eq!(
            pane("agy", &["--sandbox=true", "--sandbox=0"]).settings["launchArguments"],
            json!(["--sandbox=true", "--sandbox=0"])
        );
        assert_eq!(pane("agy", &["-c=false"]).session, SessionChoice::New);
    }

    #[test]
    fn every_agent_command_has_a_terminal_command() {
        #[cfg(unix)]
        assert_eq!(
            PROGRAMS.map(|(program, _)| program),
            crate::terminal_host::shell::SHIM_PROGRAMS
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_cli_and_agents_see_no_terminal_commands_whatever_the_environment_says() {
        let root =
            std::env::temp_dir().join(format!("stoa-agent-command-{}", uuid::Uuid::now_v7()));
        crate::terminal_host::shell::ShellIntegration::install(&root, Path::new("/opt/stoa"))
            .unwrap();
        let shims = root.join("terminal-shell/bin");
        let own = root.join("bin");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(own.join("claude"), "#!/bin/sh\n").unwrap();
        let path = std::env::join_paths([&shims, &own]).unwrap();
        assert_eq!(without_shims_os(&path), own.as_os_str());
    }

    #[test]
    fn second_review_cases_read_as_the_clis_do() {
        // agy: a Go bool flag set false is not given; help still runs agy, which refuses it.
        assert_eq!(
            pane("agy", &["--version=false"]).session,
            SessionChoice::New
        );
        assert_eq!(
            pane("agy", &["-c=true", "-c=false"]).session,
            SessionChoice::New
        );
        assert_eq!(run("agy", &["--help=false"]), Invocation::Native);
        // The last value of a Go bool flag is the one agy takes.
        assert_eq!(
            pane("agy", &["--version=true", "-version=0"]).session,
            SessionChoice::New
        );
        assert_eq!(
            pane("agy", &["--new-project=true", "--new-project=false"]).session,
            SessionChoice::New
        );
        for arguments in [
            &["remote-control", "--spawn", "worktree"][..],
            &["rc"],
            &["-cp", "--max-turns", "3", "hi"],
            &["--max-turns", "3", "-cp", "hi"],
        ] {
            assert_eq!(
                run("claude", arguments),
                Invocation::Native,
                "{arguments:?}"
            );
        }
        assert_eq!(
            pane("claude", &["-nfoo=bar"]).settings["title"],
            json!("foo=bar")
        );
        for arguments in [
            &["-hV"][..],
            &["execpolicy", "check"],
            &["responses-api-proxy"],
        ] {
            assert_eq!(run("codex", arguments), Invocation::Native, "{arguments:?}");
        }
    }
}
