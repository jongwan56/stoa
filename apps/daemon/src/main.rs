use std::{
    collections::BTreeMap,
    io::{IsTerminal, Read},
    path::{Path, PathBuf},
};

use clap::{Parser, Subcommand, ValueEnum};
use stoa_daemon::{
    agent::{
        LocalAgentControlRequest, LocalAgentControlResponse, LocalAgentInfoRequest,
        LocalPaneCloseRequest, LocalPaneListRequest, LocalPaneOpenPlacement, LocalPaneOpenRequest,
        LocalPaneReadRequest, LocalPaneSendRequest, LocalPaneSetRequest, LocalPaneSettings,
        LocalPaneStatus, LocalPaneStopRequest, LocalPaneWaitRequest, LocalPaneWaitStatus,
    },
    agent_host,
    config::{DaemonConfig, Paths, read_credential},
    control,
    error::{DaemonError, DaemonResult},
    install,
    jobs::rpc::{
        LocalJobCreateRequest, LocalJobDeleteRequest, LocalJobHookRequest, LocalJobRunRequest,
        LocalJobRunsRequest, LocalJobSetEnabledRequest, LocalJobShowRequest, LocalJobUpdateRequest,
    },
    runtime, telemetry,
    telemetry::Telemetry,
    terminal_host, update,
};
use stoa_domain::{PaneId, TabId, WorkspaceId};
use url::Url;

mod job_cli_fmt;
mod pane_cli_fmt;
mod terminal_copy;

#[derive(Debug, Parser)]
#[command(
    name = "stoa",
    version = stoa_daemon::DAEMON_VERSION,
    about = "Stoa host daemon and helper"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
#[expect(clippy::large_enum_variant)]
enum Command {
    /// Open the current repository as a Git graph in this Stoa Pane.
    Git,
    /// Copy UTF-8 text from stdin to the viewing terminal client clipboard.
    Copy,
    /// Inspect this Host's agents.
    Agent {
        #[command(subcommand)]
        command: Option<AgentCommand>,
        /// Show this Host's agents, as the Agent Host would launch them.
        #[arg(long)]
        list: bool,
        /// Print machine-readable JSON (with `--list`).
        #[arg(long)]
        json: bool,
    },
    /// Inspect and control Agent Panes on this Host.
    #[command(after_long_help = PANE_HELP)]
    Pane {
        #[command(subcommand)]
        command: PaneCommand,
    },
    /// Manage scheduled, event-driven, and webhook Host jobs.
    #[command(after_long_help = JOB_HELP)]
    Job {
        #[command(subcommand)]
        command: JobCommand,
    },
    /// `claude`, `codex` or `agy` typed in a Stoa Terminal, whose shell runs this in its place.
    #[command(hide = true, disable_help_flag = true)]
    AgentShim {
        program: String,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        arguments: Vec<std::ffi::OsString>,
    },
    Daemon {
        #[command(subcommand)]
        command: DaemonCommand,
    },
    /// Try Stoa on this computer alone: a local Server and Daemon in one process, removed when it
    /// stops. Nothing is installed or registered anywhere else.
    Try {
        /// Serve this Web build instead of the one released with this version.
        #[arg(long)]
        web_root: Option<PathBuf>,
        /// The port on 127.0.0.1; any free one by default.
        #[arg(long, default_value_t = 0)]
        port: u16,
        /// Print the registration link without opening a browser.
        #[arg(long)]
        no_open: bool,
    },
    /// Print the licenses of the third-party software in this executable.
    Licenses,
    #[command(hide = true)]
    AgentHost {
        #[command(subcommand)]
        command: AgentHostCommand,
    },
    #[command(hide = true)]
    TerminalHost {
        #[command(subcommand)]
        command: TerminalHostCommand,
    },
}

#[derive(Debug, Subcommand)]
enum AgentCommand {
    /// List agents configured on this Host.
    List {
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show models, modes, effort options, provider options and image support for an agent.
    Info {
        /// Agent id from `stoa agent list`.
        provider: String,
        /// Working directory whose agent settings determine the defaults.
        #[arg(long)]
        cwd: Option<PathBuf>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum PaneStatusArg {
    Idle,
    Running,
    #[value(name = "waiting_approval")]
    WaitingApproval,
    #[value(name = "background_tasks")]
    BackgroundTasks,
    Recovering,
    Error,
    Unavailable,
}

impl From<PaneStatusArg> for LocalPaneStatus {
    fn from(value: PaneStatusArg) -> Self {
        match value {
            PaneStatusArg::Idle => Self::Idle,
            PaneStatusArg::Running => Self::Running,
            PaneStatusArg::WaitingApproval => Self::WaitingApproval,
            PaneStatusArg::BackgroundTasks => Self::BackgroundTasks,
            PaneStatusArg::Recovering => Self::Recovering,
            PaneStatusArg::Error => Self::Error,
            PaneStatusArg::Unavailable => Self::Unavailable,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum PaneNotificationsArg {
    All,
    Questions,
}

impl From<PaneNotificationsArg> for stoa_protocol::AgentNotificationMode {
    fn from(value: PaneNotificationsArg) -> Self {
        match value {
            PaneNotificationsArg::All => Self::All,
            PaneNotificationsArg::Questions => Self::Questions,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum PaneTargetArg {
    SelfPane,
    Id(PaneId),
}

impl std::str::FromStr for PaneTargetArg {
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("self") || trimmed.eq_ignore_ascii_case("this") {
            return Ok(Self::SelfPane);
        }
        trimmed
            .parse::<PaneId>()
            .map(Self::Id)
            .map_err(|error| format!("expected a Pane UUID or `self` ({error})"))
    }
}

const PANE_HELP: &str = "\
Typical use:
  stoa pane list --here --json                       the caller's Workspace and its Panes
  stoa pane open --agent <AGENT> --prompt <TEXT> --json
                                                       prints paneId and cursor at once
  stoa pane wait <PANE_ID> --since <CURSOR> --json   until that turn settles
  stoa pane read <PANE_ID> --json                    the full reply, when wait's lastMessage
                                                       is not enough

The caller: the Daemon finds the Pane a command runs in from its process ancestry (and
STOA_PANE_ID in Stoa Terminal Panes); nothing is injected into agent sessions. With --json,
currentPaneId, currentTabId and currentWorkspaceId say where the caller is, and its Pane has
\"current\": true. Outside Stoa they are absent: `self`, --here and --current-tab do not work,
and open defaults to a new Workspace.

Settings: --model, --mode, --effort and --option on open and set apply to that session only and
never change the agent's saved settings. `stoa agent info <AGENT> [--cwd <DIR>] --json` lists
the valid values; without them the agent's defaults apply.

Pass --json to parse IDs, cursors and statuses. Each subcommand's --help has the details.";

const JOB_HELP: &str = "\
How jobs work:
  Definitions are Markdown files with YAML front matter in the Host's jobs directory
  (`stoa job path --json`). The Daemon rescans them every 5 seconds and gives a file without an
  id a UUIDv7. Run state, spilled payloads and worktrees live under the state directory.
  A job acts outside agent sessions: it opens a normal Root Agent Pane, sends a prompt to an
  existing Pane, or runs a shell command. It injects no system prompt, skills, MCP servers or
  environment into agent sessions, and never answers or bypasses an approval or question.
  `this` in --pane and --on-pane is the calling Pane, found from process ancestry.
  Webhooks: the Server relays POST /api/hooks/{daemonId}/{hookId} to the Daemon without storing
  anything. The secret lives only in the Daemon's database, never in the .md file.

Changing a job: prefer `update` (or editing its .md file) to delete and create. It keeps the id,
file, run history, Pane anchor and webhook URL and secret.

JSON: show, create, update, enable and disable return \"job\" (id, name, enabled, path and the
local RFC3339 times nextRunAt and lastRunAt); run returns \"run\" and runs returns \"runs\".

Limits: 10 active runs per Host (Panes waiting for the person do not count); job chains reach at
most 10 deep. `stoa job create --help` describes triggers, gates and targets.

Example definition:
  ---
  name: Daily PR Review
  enabled: true
  schedule:
    cron: \"0 9 * * 1-5\"      # or every: 30m
    timezone: Asia/Seoul
    catchUp: auto
  gate:
    command: \"gh pr list --json number --jq length\"
    when: changed            # exit0 | output | changed | new
    timeout: 60s
  target: open               # open | pane | command
  agent: claude
  cwd: /path/to/repo
  workspace: Reviews
  overlap: skip              # skip | queue | parallel
  dailyLimit: 20
  ---
  Summarize the open PRs with new comments.";

const JOB_CREATE_HELP: &str = "\
Triggers (combine as needed):
  --cron / --every        recurring; --catch-up auto runs a missed tick after sleep within half
                          the interval (2 minutes to 12 hours), skip drops it
  --at                    once (RFC3339 or +30m), caught up within 24 hours, then disabled
  --watch                 file events, debounced; the job's own writes during a run and for 10
                          seconds after it are ignored
  --on-pane               a Pane finishing, failing or asking for approval
  --after-job             another job completing or failing
  --webhook               POST to the URL `stoa job hook` prints. Accepted by default:
                          Authorization: Bearer <secret>, X-Stoa-Secret, GitHub
                          X-Hub-Signature-256 or Linear Linear-Signature, compared in constant time

Gate (--gate): a cheap shell command checked before the target runs, so frequent polling does not
wake an agent. --gate-when exit0 proceeds on exit 0; output on exit 0 with stdout; changed when
stdout differs from the last run; new only for stdout lines not seen before.

Prompt placeholders: {{gate.output}}, {{files}}, {{webhook.body}}, {{webhook.headers}} and
{{trigger}} (such as cron, once, file: 2 file(s) changed, pane: <id> (finished), manual). Without
placeholders, trigger data is appended as is; over 32 KiB it is written to a file under the
job's state and its path is passed.

Targets (inferred from the flags when --target is omitted):
  open     opens a Root Agent Pane (--agent, --cwd, --workspace reuses or creates a Workspace by
           name, session-only settings); --isolation worktree runs in a detached Git worktree
  pane     sends to an existing Pane (--pane <ID|this>), such as a reminder in this conversation.
           A busy Pane makes the run wait (waiting_pane) and deliver once it is idle; a closed
           Pane's session is resumed in its Workspace
  command  runs a shell command without an agent; only it receives STOA_JOB_ID,
           STOA_JOB_NAME, STOA_JOB_RUN, STOA_JOB_TRIGGER, STOA_JOB_DIR,
           STOA_JOB_GATE_OUTPUT, STOA_JOB_FILES, STOA_JOB_WEBHOOK_BODY_FILE and
           STOA_JOB_WEBHOOK_HEADERS

Run controls: --overlap decides what a new run of the same job does while one is active (a pane
run waiting for its Pane counts as active). --daily-limit, --max-runs (disables the job when
reached) and --expires-at bound a job.";

#[derive(Debug, Subcommand)]
#[expect(clippy::large_enum_variant)]
enum PaneCommand {
    /// List this Host's Workspaces, Tabs and Panes with live Agent states.
    List {
        /// Limit to one Workspace ID.
        #[arg(long, conflicts_with_all = ["here", "current_tab"])]
        workspace: Option<WorkspaceId>,
        /// Limit to one Tab ID.
        #[arg(long, conflicts_with_all = ["here", "current_tab"])]
        tab: Option<TabId>,
        /// Limit to the caller Pane's Workspace (requires running inside a Stoa Pane).
        #[arg(long, conflicts_with_all = ["workspace", "tab", "current_tab"])]
        here: bool,
        /// Limit to the caller Pane's Tab (requires running inside a Stoa Pane).
        #[arg(long, conflicts_with_all = ["workspace", "tab", "here"])]
        current_tab: bool,
        /// Limit to Panes of one agent provider.
        #[arg(long)]
        agent: Option<String>,
        /// Limit to Agent Panes in one live status.
        #[arg(long, value_enum)]
        status: Option<PaneStatusArg>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Open a new Root Agent Pane on this Host (session-only settings).
    ///
    /// By default the Pane opens as a new Tab in the caller's Workspace inside Stoa, or in a new
    /// Workspace outside it. --beside self and --below self split the caller's Pane directly.
    /// --resume shows the Pane already open for that native session, if there is one.
    ///
    /// Without a prompt the Pane opens idle. With one, the output carries a cursor for `pane wait
    /// --since`. For work that may take more than a minute, open without --wait and run `pane
    /// wait` separately, so the paneId is printed before a shell timeout can cut the command off.
    /// --json also returns the settings applied.
    Open {
        /// Agent id from `stoa agent list`.
        #[arg(long)]
        agent: String,
        /// Working directory for the new session (defaults to the caller's cwd).
        #[arg(long)]
        cwd: Option<PathBuf>,
        /// Resume an existing native session ID instead of starting a new session.
        #[arg(long, value_name = "SESSION_ID")]
        resume: Option<String>,
        /// Split horizontally beside an existing Pane (or `self`).
        #[arg(long, value_name = "PANE_ID|self", conflicts_with_all = ["below", "tab", "workspace", "workspace_name", "new_tab", "new_workspace"])]
        beside: Option<PaneTargetArg>,
        /// Split vertically below an existing Pane (or `self`).
        #[arg(long, value_name = "PANE_ID|self", conflicts_with_all = ["beside", "tab", "workspace", "workspace_name", "new_tab", "new_workspace"])]
        below: Option<PaneTargetArg>,
        /// Open inside an existing Tab.
        #[arg(long, conflicts_with_all = ["beside", "below", "workspace", "workspace_name", "new_tab", "new_workspace"])]
        tab: Option<TabId>,
        /// Open as a new Tab in this Workspace ID.
        #[arg(long, conflicts_with_all = ["beside", "below", "tab", "workspace_name", "new_workspace"])]
        workspace: Option<WorkspaceId>,
        /// Open in the Workspace matching this name (creating it if absent), or name a `--new-workspace`.
        #[arg(long, value_name = "NAME", conflicts_with_all = ["beside", "below", "tab", "workspace"])]
        workspace_name: Option<String>,
        /// Open as a new Tab in the caller's Workspace (or `--workspace` / `--workspace-name`).
        #[arg(long, conflicts_with_all = ["beside", "below", "tab", "new_workspace"])]
        new_tab: bool,
        /// Open in a new Workspace on this Host (optionally named with `--workspace-name`).
        #[arg(long, conflicts_with_all = ["beside", "below", "tab", "workspace", "new_tab"])]
        new_workspace: bool,
        /// Model ID for this session only.
        #[arg(long)]
        model: Option<String>,
        /// Mode ID for this session only.
        #[arg(long)]
        mode: Option<String>,
        /// Thinking / reasoning effort ID for this session only.
        #[arg(long)]
        effort: Option<String>,
        /// Provider option `key=value` for this session only (repeatable).
        #[arg(long = "option", value_name = "KEY=VALUE")]
        options: Vec<String>,
        /// Notification delivery mode (`all` or `questions`; `questions` keeps only approval/question alerts).
        #[arg(long, value_enum)]
        notifications: Option<PaneNotificationsArg>,
        /// Optional initial prompt text (`-` reads stdin).
        #[arg(long, conflicts_with = "prompt_file")]
        prompt: Option<String>,
        /// Read the initial prompt from a UTF-8 file.
        #[arg(long, conflicts_with = "prompt")]
        prompt_file: Option<PathBuf>,
        /// Attach a local image file to the initial prompt (repeatable).
        #[arg(long = "image", value_name = "PATH")]
        images: Vec<PathBuf>,
        /// Wait until the initial turn finishes or needs user input.
        #[arg(long)]
        wait: bool,
        /// Timeout in seconds for `--wait` (`0` waits indefinitely; default 300).
        #[arg(long)]
        timeout: Option<u64>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Change model, mode, effort, provider options (session-only) or notification mode on an existing Agent Pane.
    Set {
        /// Target Agent Pane ID.
        pane_id: PaneId,
        /// Model ID for this session only.
        #[arg(long)]
        model: Option<String>,
        /// Mode ID for this session only.
        #[arg(long)]
        mode: Option<String>,
        /// Thinking / reasoning effort ID for this session only.
        #[arg(long)]
        effort: Option<String>,
        /// Provider option `key=value` for this session only (repeatable).
        #[arg(long = "option", value_name = "KEY=VALUE")]
        options: Vec<String>,
        /// Notification delivery mode (`all` or `questions`; `questions` keeps only approval/question alerts).
        #[arg(long, value_enum)]
        notifications: Option<PaneNotificationsArg>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Send a prompt (and optional local images) to an Agent Pane.
    ///
    /// A Pane that is running, or waiting for the person's approval or answer, is refused unless
    /// --force. The output carries a cursor for `pane wait --since`.
    Send {
        /// Target Agent Pane ID.
        pane_id: PaneId,
        /// Prompt text (`-` reads stdin). Omit to pass `--prompt`, `--prompt-file`, or piped stdin.
        message: Option<String>,
        /// Prompt text (`-` reads stdin).
        #[arg(long, conflicts_with_all = ["message", "prompt_file"])]
        prompt: Option<String>,
        /// Read prompt text from a UTF-8 file.
        #[arg(long, conflicts_with_all = ["message", "prompt"])]
        prompt_file: Option<PathBuf>,
        /// Attach a local image file (repeatable).
        #[arg(long = "image", value_name = "PATH")]
        images: Vec<PathBuf>,
        /// Send even if the Pane is currently running.
        #[arg(long)]
        force: bool,
        /// Wait until the turn finishes or needs user input.
        #[arg(long)]
        wait: bool,
        /// Timeout in seconds for `--wait` (`0` waits indefinitely; default 300).
        #[arg(long)]
        timeout: Option<u64>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Wait until one or more Agent Panes finish, ask for approval/input, fail, or time out.
    ///
    /// Event-driven: use it rather than polling list or read. Pass --since with the cursor from
    /// open or send so that a turn which already ended is not missed. With several Panes it
    /// returns when the first settles. Keep --timeout below your shell tool's own timeout and
    /// wait again after 124 while work goes on.
    ///
    /// Exit status:
    ///   0    completed, or only background tasks remain; --json includes lastMessage
    ///   2    waiting_approval: the agent waits for the person, who answers in Stoa
    ///   3    failed, aborted or unavailable
    ///   124  timed out
    #[command(verbatim_doc_comment)]
    Wait {
        /// Mark the returned completed turn read for the requester. Only for Panes you opened via CLI.
        #[arg(long)]
        mark_read: bool,
        /// Target Agent Pane ID(s). When multiple IDs are given, returns as soon as any one settles.
        #[arg(required = true)]
        pane_ids: Vec<PaneId>,
        /// Cursor from `stoa pane send` or `open`. For multiple Panes, pass `<PANE_ID>=<CURSOR>` (repeatable).
        #[arg(long = "since", value_name = "CURSOR|PANE_ID=CURSOR")]
        since: Vec<String>,
        /// Timeout in seconds (`0` waits indefinitely; default 300).
        #[arg(long)]
        timeout: Option<u64>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Read recent turns and pending user requests from an Agent Pane.
    ///
    /// Shows the last turn by default. Tool calls are only counted unless --tools. --max-chars
    /// keeps the final reply and trims earlier details first.
    Read {
        /// Mark the returned completed turn read for the requester. Only for Panes you opened via CLI.
        #[arg(long)]
        mark_read: bool,
        /// Target Agent Pane ID.
        pane_id: PaneId,
        /// Number of recent turns to show (default 1).
        #[arg(long, conflicts_with = "all")]
        turns: Option<usize>,
        /// Show every turn in the conversation.
        #[arg(long, conflicts_with = "turns")]
        all: bool,
        /// Include tool calls and their inputs and outputs (omitted by default).
        #[arg(long)]
        tools: bool,
        /// Cap output text length to at most this many characters.
        #[arg(long)]
        max_chars: Option<usize>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Interrupt the running turn of an Agent Pane.
    Stop {
        /// Target Agent Pane ID.
        pane_id: PaneId,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Close a Pane opened by this session (or opened externally via CLI).
    ///
    /// Inside Stoa, only the Panes the calling Pane opened with `pane open`; outside Stoa, only
    /// Panes opened from outside. Panes opened in the UI cannot be closed here. A Pane that is
    /// running, waiting for an approval or answer, or has background tasks is refused unless
    /// --force, which stops it first. A closed Pane stays in Stoa's recently closed items.
    Close {
        /// Target Agent Pane ID.
        pane_id: PaneId,
        /// Interrupt and close even if the Pane is currently running.
        #[arg(long)]
        force: bool,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum JobCommand {
    /// List jobs configured on this Host.
    List {
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show a job's definition, trigger state, webhook info, and recent runs.
    Show {
        /// Job name or UUID.
        job: String,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Create a job markdown file under the Host jobs directory.
    #[command(after_long_help = JOB_CREATE_HELP)]
    Create {
        /// Create directly from a full job markdown file (`-` reads stdin).
        #[arg(long, value_name = "PATH|-")]
        from_file: Option<PathBuf>,
        /// Human-readable unique job name.
        #[arg(long)]
        name: Option<String>,
        /// Optional filename slug (without `.md`).
        #[arg(long)]
        slug: Option<String>,
        /// Create the job initially disabled.
        #[arg(long)]
        disabled: bool,
        /// 5-field cron schedule (e.g. `"0 9 * * 1-5"`).
        #[arg(long, conflicts_with = "every")]
        cron: Option<String>,
        /// Fixed interval schedule (`1m`..`31d`, e.g. `30m`, `2h`, `1d`).
        #[arg(long, conflicts_with = "cron")]
        every: Option<String>,
        /// IANA timezone for `--cron` and `--daily-limit` (defaults to system timezone).
        #[arg(long)]
        timezone: Option<String>,
        /// Sleep catch-up policy for scheduled jobs (`auto` or `skip`).
        #[arg(long, value_name = "auto|skip")]
        catch_up: Option<String>,
        /// One-shot trigger timestamp (RFC3339 or relative offset like `+10m`, `+2h`, `+1d`).
        #[arg(long, value_name = "RFC3339|+DUR")]
        at: Option<String>,
        /// Directory or file path to watch for filesystem events.
        #[arg(long, value_name = "PATH")]
        watch: Option<PathBuf>,
        /// Glob filter relative to `--watch` (e.g. `"**/*.rs"`).
        #[arg(long)]
        glob: Option<String>,
        /// Filesystem events to watch (`create`, `modify`, `delete`; repeatable).
        #[arg(long = "watch-event", value_name = "EVENT")]
        watch_events: Vec<String>,
        /// Debounce window for `--watch` (default `5s`, range `500ms`..`5m`).
        #[arg(long)]
        debounce: Option<String>,
        /// Trigger on events from an Agent Pane (`<PANE_ID>` or `this`).
        #[arg(long, value_name = "PANE_ID|this")]
        on_pane: Option<String>,
        /// Event for `--on-pane` (`finished`, `failed`, or `approval`; default `finished`).
        #[arg(long, value_name = "finished|failed|approval")]
        on_pane_event: Option<String>,
        /// Trigger when another job finishes (name or UUID).
        #[arg(long, value_name = "JOB")]
        after_job: Option<String>,
        /// Outcome for `--after-job` (`completed`, `failed`, or `any`; default `completed`).
        #[arg(long, value_name = "completed|failed|any")]
        after_job_event: Option<String>,
        /// Enable HTTP webhook trigger (`POST /api/hooks/{daemonId}/{hookId}`).
        #[arg(long)]
        webhook: bool,
        /// Allow webhook calls authenticated by the secret URL alone (no header signature check).
        #[arg(long)]
        webhook_url_only: bool,
        /// Custom shell verifier command for webhook requests (5s timeout, body on stdin).
        #[arg(long, value_name = "CMD")]
        webhook_verify: Option<String>,
        /// Shell pre-check gate command run before executing the job target.
        #[arg(long, value_name = "CMD")]
        gate: Option<String>,
        /// Gate condition (`exit0`, `changed`, `output`, or `new`; default `exit0`).
        #[arg(long, value_name = "exit0|changed|output|new")]
        gate_when: Option<String>,
        /// Working directory for `--gate` (defaults to `--cwd`).
        #[arg(long, value_name = "DIR")]
        gate_cwd: Option<PathBuf>,
        /// Timeout for `--gate` (default `60s`, max `3600s`).
        #[arg(long)]
        gate_timeout: Option<String>,
        /// Execution target (`open`, `pane`, or `command`; inferred from flags if omitted).
        #[arg(long, value_name = "open|pane|command")]
        target: Option<String>,
        /// Agent id for `open` target (e.g. `claude`, `codex`, `antigravity`).
        #[arg(long)]
        agent: Option<String>,
        /// Working directory for `open` or `command` target (defaults to caller's cwd).
        #[arg(long)]
        cwd: Option<PathBuf>,
        /// Workspace ID or name for `open` target (reuses matching Workspace or creates it).
        #[arg(long)]
        workspace: Option<String>,
        /// Model ID for `open` target (session-only).
        #[arg(long)]
        model: Option<String>,
        /// Mode ID for `open` target (session-only).
        #[arg(long)]
        mode: Option<String>,
        /// Effort / thinking option ID for `open` target (session-only).
        #[arg(long)]
        effort: Option<String>,
        /// Provider option `KEY=VALUE` for `open` target (session-only, repeatable).
        #[arg(long = "option", value_name = "KEY=VALUE")]
        options: Vec<String>,
        /// Notification delivery mode for Panes opened by this job (`all` or `questions`).
        #[arg(long, value_enum)]
        notifications: Option<PaneNotificationsArg>,
        /// Isolation mode (`none` or `worktree`; default `none`).
        #[arg(long, value_name = "none|worktree")]
        isolation: Option<String>,
        /// Base Git ref for `--isolation worktree` (defaults to `HEAD`).
        #[arg(long)]
        base: Option<String>,
        /// Target Agent Pane ID (or `this`) for `pane` reminder target.
        #[arg(long, value_name = "PANE_ID|this")]
        pane: Option<String>,
        /// Shell command for `command` target.
        #[arg(long, value_name = "CMD")]
        command: Option<String>,
        /// Overlap policy when a previous run is active (`skip`, `queue`, or `parallel`; default `skip`).
        #[arg(long, value_name = "skip|queue|parallel")]
        overlap: Option<String>,
        /// Maximum non-skipped runs allowed per day.
        #[arg(long)]
        daily_limit: Option<u32>,
        /// Maximum total non-skipped runs (1..=500); auto-disables once reached.
        #[arg(long)]
        max_runs: Option<u32>,
        /// Stop triggering after this timestamp (RFC3339 or `+DURATION`).
        #[arg(long, value_name = "RFC3339|+DUR")]
        expires_at: Option<String>,
        /// Prompt body text (`-` reads stdin).
        #[arg(long, conflicts_with = "prompt_file")]
        prompt: Option<String>,
        /// Read prompt body from a UTF-8 file.
        #[arg(long, conflicts_with = "prompt")]
        prompt_file: Option<PathBuf>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Update an existing job in place (preserving ID, file path, run history, and webhook secret).
    Update {
        /// Existing job name or UUID.
        job: String,
        /// Replace definition from a full job markdown file (`-` reads stdin), keeping existing ID.
        #[arg(long, value_name = "PATH|-")]
        from_file: Option<PathBuf>,
        /// Rename the job.
        #[arg(long)]
        name: Option<String>,
        /// Enable the job.
        #[arg(long, conflicts_with = "disable")]
        enable: bool,
        /// Disable the job.
        #[arg(long, conflicts_with = "enable")]
        disable: bool,
        /// Replace schedule with a 5-field cron expression.
        #[arg(long, conflicts_with_all = ["every", "clear_schedule"])]
        cron: Option<String>,
        /// Replace schedule with a fixed interval (`1m`..`31d`).
        #[arg(long, conflicts_with_all = ["cron", "clear_schedule"])]
        every: Option<String>,
        /// IANA timezone for `--cron` and `--daily-limit`.
        #[arg(long)]
        timezone: Option<String>,
        /// Sleep catch-up policy (`auto` or `skip`).
        #[arg(long, value_name = "auto|skip")]
        catch_up: Option<String>,
        /// Remove the recurring schedule trigger.
        #[arg(long)]
        clear_schedule: bool,
        /// Set or replace one-shot trigger timestamp (RFC3339 or `+DUR`).
        #[arg(long, value_name = "RFC3339|+DUR", conflicts_with = "clear_once")]
        at: Option<String>,
        /// Remove the one-shot trigger.
        #[arg(long)]
        clear_once: bool,
        /// Set or replace watched directory/file path.
        #[arg(long, value_name = "PATH", conflicts_with = "clear_watch")]
        watch: Option<PathBuf>,
        /// Set or update glob filter for `--watch`.
        #[arg(long)]
        glob: Option<String>,
        /// Replace filesystem events to watch (`create`, `modify`, `delete`; repeatable).
        #[arg(long = "watch-event", value_name = "EVENT")]
        watch_events: Vec<String>,
        /// Set or update debounce window for `--watch`.
        #[arg(long)]
        debounce: Option<String>,
        /// Remove the filesystem watch trigger.
        #[arg(long)]
        clear_watch: bool,
        /// Set or replace Pane event trigger (`<PANE_ID>` or `this`).
        #[arg(long, value_name = "PANE_ID|this", conflicts_with = "clear_on_pane")]
        on_pane: Option<String>,
        /// Set or update event for `--on-pane` (`finished`, `failed`, or `approval`).
        #[arg(long, value_name = "finished|failed|approval")]
        on_pane_event: Option<String>,
        /// Remove the Pane event trigger.
        #[arg(long)]
        clear_on_pane: bool,
        /// Set or replace upstream job chain trigger (name or UUID).
        #[arg(long, value_name = "JOB", conflicts_with = "clear_after_job")]
        after_job: Option<String>,
        /// Set or update outcome for `--after-job` (`completed`, `failed`, or `any`).
        #[arg(long, value_name = "completed|failed|any")]
        after_job_event: Option<String>,
        /// Remove the job chain trigger.
        #[arg(long)]
        clear_after_job: bool,
        /// Enable HTTP webhook trigger (preserves existing URL/secret if already enabled).
        #[arg(long, conflicts_with = "clear_webhook")]
        webhook: bool,
        /// Allow or disallow secret-URL-only webhook authentication (`true`/`false`).
        #[arg(long, value_name = "BOOL", conflicts_with = "clear_webhook")]
        webhook_url_only: Option<bool>,
        /// Set custom shell verifier command for webhook requests.
        #[arg(long, value_name = "CMD", conflicts_with = "clear_webhook")]
        webhook_verify: Option<String>,
        /// Remove the webhook trigger.
        #[arg(long)]
        clear_webhook: bool,
        /// Set or replace pre-check shell gate command.
        #[arg(long, value_name = "CMD", conflicts_with = "clear_gate")]
        gate: Option<String>,
        /// Set or update gate condition (`exit0`, `changed`, `output`, or `new`).
        #[arg(
            long,
            value_name = "exit0|changed|output|new",
            conflicts_with = "clear_gate"
        )]
        gate_when: Option<String>,
        /// Set or update working directory for `--gate`.
        #[arg(long, value_name = "DIR", conflicts_with = "clear_gate")]
        gate_cwd: Option<PathBuf>,
        /// Set or update timeout for `--gate`.
        #[arg(long, conflicts_with = "clear_gate")]
        gate_timeout: Option<String>,
        /// Remove the pre-check shell gate.
        #[arg(long)]
        clear_gate: bool,
        /// Change execution target (`open`, `pane`, or `command`).
        #[arg(long, value_name = "open|pane|command")]
        target: Option<String>,
        /// Change Agent id for `open` target.
        #[arg(long)]
        agent: Option<String>,
        /// Change working directory for `open` or `command` target.
        #[arg(long)]
        cwd: Option<PathBuf>,
        /// Set or replace Workspace ID/name for `open` target.
        #[arg(long, conflicts_with = "clear_workspace")]
        workspace: Option<String>,
        /// Clear `workspace` so `open` target creates a new Workspace.
        #[arg(long)]
        clear_workspace: bool,
        /// Set or replace model ID for `open` target.
        #[arg(long)]
        model: Option<String>,
        /// Set or replace mode ID for `open` target.
        #[arg(long)]
        mode: Option<String>,
        /// Set or replace effort ID for `open` target.
        #[arg(long)]
        effort: Option<String>,
        /// Merge provider option `KEY=VALUE` for `open` target (repeatable).
        #[arg(long = "option", value_name = "KEY=VALUE")]
        options: Vec<String>,
        /// Clear existing provider options before applying any `--option` flags.
        #[arg(long)]
        clear_options: bool,
        /// Set or replace notification delivery mode for `open` target (`all` or `questions`).
        #[arg(long, value_enum, conflicts_with = "clear_notifications")]
        notifications: Option<PaneNotificationsArg>,
        /// Remove explicit `notifications` (restores default `all`).
        #[arg(long)]
        clear_notifications: bool,
        /// Change isolation mode (`none` or `worktree`).
        #[arg(long, value_name = "none|worktree")]
        isolation: Option<String>,
        /// Change base Git ref for `--isolation worktree`.
        #[arg(long)]
        base: Option<String>,
        /// Change target Agent Pane ID (or `this`) for `pane` target.
        #[arg(long, value_name = "PANE_ID|this")]
        pane: Option<String>,
        /// Change shell command for `command` target.
        #[arg(long, value_name = "CMD")]
        command: Option<String>,
        /// Change overlap policy (`skip`, `queue`, or `parallel`).
        #[arg(long, value_name = "skip|queue|parallel")]
        overlap: Option<String>,
        /// Set or replace daily non-skipped run limit.
        #[arg(long, conflicts_with = "clear_daily_limit")]
        daily_limit: Option<u32>,
        /// Remove `dailyLimit`.
        #[arg(long)]
        clear_daily_limit: bool,
        /// Set or replace total non-skipped run cap (`1..=500`).
        #[arg(long, conflicts_with = "clear_max_runs")]
        max_runs: Option<u32>,
        /// Remove `maxRuns`.
        #[arg(long)]
        clear_max_runs: bool,
        /// Set or replace expiration timestamp (RFC3339 or `+DURATION`).
        #[arg(long, value_name = "RFC3339|+DUR", conflicts_with = "clear_expires_at")]
        expires_at: Option<String>,
        /// Remove `expiresAt`.
        #[arg(long)]
        clear_expires_at: bool,
        /// Replace prompt body text (`-` reads stdin).
        #[arg(long, conflicts_with = "prompt_file")]
        prompt: Option<String>,
        /// Replace prompt body from a UTF-8 file.
        #[arg(long, conflicts_with = "prompt")]
        prompt_file: Option<PathBuf>,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show the Host directories where job definitions and state live.
    Path {
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Enable a job.
    Enable {
        /// Job name or UUID.
        job: String,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Disable a job.
    Disable {
        /// Job name or UUID.
        job: String,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Trigger a job immediately.
    Run {
        /// Job name or UUID.
        job: String,
        /// Bypass any configured shell gate for this manual run.
        #[arg(long)]
        skip_gate: bool,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// List recent job runs across the Host or for one job.
    Runs {
        /// Optional job name or UUID filter.
        job: Option<String>,
        /// Maximum number of runs to display (default 20, max 200).
        #[arg(long, default_value_t = 20)]
        limit: usize,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show or rotate a webhook job's URL and secret.
    ///
    /// The secret authenticates calls: keep it out of job files, logs and repositories.
    Hook {
        /// Job name or UUID.
        job: String,
        /// Generate a new hook ID and secret, invalidating the previous URL.
        #[arg(long)]
        rotate: bool,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Delete a job definition file and its local state records.
    Delete {
        /// Job name or UUID.
        job: String,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum DaemonCommand {
    Run {
        #[arg(long)]
        config: Option<PathBuf>,
    },
    Install {
        #[arg(long)]
        server: Url,
        #[arg(long, hide = true)]
        config: Option<PathBuf>,
        #[arg(long)]
        relink: bool,
        /// The one-time code an empty Server wants for its first Host, from the Server's log.
        #[arg(long, conflicts_with = "relink")]
        setup_code: Option<String>,
    },
    /// Run a second, fully isolated Daemon in the foreground for local development.
    Dev {
        #[arg(long)]
        server: Url,
        /// Absolute disposable root for config, credential, state, logs and Host sockets.
        #[arg(long)]
        root: PathBuf,
        /// The one-time code an empty Server wants for its first Host, from the Server's log.
        #[arg(long)]
        setup_code: Option<String>,
    },
    Status {
        #[arg(long, hide = true)]
        config: Option<PathBuf>,
    },
    Restart {
        /// Replace and restart the Agent Hosts, interrupting their running agent processes.
        #[arg(long, conflicts_with_all = ["all_hosts", "terminal_host"])]
        agent_hosts: bool,
        /// Replace and restart only the Terminal Host, interrupting its active shells.
        #[arg(long, conflicts_with_all = ["all_hosts", "agent_hosts"])]
        terminal_host: bool,
        /// Also restart the Terminal Host, interrupting its active shells.
        #[arg(long)]
        all_hosts: bool,
    },
    /// Print a one-time invitation that registers a device to use this Daemon.
    Pair,
    /// Request a new Host identity and keys, subject to device approval.
    ResetKeys,
    /// Show the runtimes kept because the Server's Pane list looked wrong, or close them.
    Reconcile {
        /// Accept the Server's next Pane list and close the held runtimes it leaves out.
        #[arg(long)]
        accept: bool,
    },
    /// Upgrade the Daemon to the newest release its Server offers for this Host, once the
    /// release key has verified its manifest and the file matches it.
    Upgrade {
        /// Check the offered release without changing the installation.
        #[arg(long)]
        check: bool,
        /// Upgrade only if the Server offers exactly this version.
        #[arg(long)]
        version: Option<String>,
        /// Permit installing an offered version older than the current Daemon.
        #[arg(long)]
        allow_downgrade: bool,
        /// Print a machine-readable result.
        #[arg(long)]
        json: bool,
    },
    #[command(hide = true)]
    ApplyUpgrade {
        #[arg(long)]
        request: PathBuf,
        #[arg(long)]
        wait_pid: u32,
        #[arg(long)]
        token: uuid::Uuid,
    },
    Uninstall {
        #[arg(long)]
        purge: bool,
    },
}

#[derive(Debug, Subcommand)]
enum AgentHostCommand {
    Run {
        #[arg(long)]
        state_dir: PathBuf,
        /// Where a Host that runs beside another listens.
        #[arg(long)]
        endpoint_dir: Option<PathBuf>,
        #[arg(long)]
        daemon_id: stoa_domain::DaemonId,
    },
}

#[derive(Debug, Subcommand)]
enum TerminalHostCommand {
    Run {
        #[arg(long)]
        state_dir: PathBuf,
        #[arg(long)]
        daemon_id: stoa_domain::DaemonId,
    },
}

#[tokio::main]
async fn main() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let cli = Cli::parse();
    // `daemon dev` registers against a development Server, which usually has no collector, so it
    // does not export.
    let exporter = start_telemetry(&cli);
    let _log_guard = init_tracing(
        log_directory(&cli).as_deref(),
        exporter.as_deref(),
        default_log_filter(&cli),
    );
    let result = run(cli).await;
    telemetry::shutdown(exporter);
    match result {
        Ok(0) => {}
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}

fn log_directory(cli: &Cli) -> Option<PathBuf> {
    match &cli.command {
        Command::Daemon {
            command: DaemonCommand::Run { config },
        } => daemon_paths(config.as_deref()).map(|paths| paths.log_dir),
        _ => None,
    }
}

fn daemon_paths(config: Option<&Path>) -> Option<Paths> {
    config
        .and_then(|path| Paths::from_config_file(path.to_path_buf()).ok())
        .or_else(|| Paths::discover().ok())
}

/// The OpenTelemetry exporter of an installed Daemon and of its Agent Hosts. Nothing exports
/// before installation, or from other commands.
fn start_telemetry(cli: &Cli) -> Option<std::sync::Arc<Telemetry>> {
    match &cli.command {
        Command::Daemon {
            command: DaemonCommand::Run { config },
        } => {
            let paths = daemon_paths(config.as_deref())?;
            let config = DaemonConfig::load(&paths.config_file).ok()?;
            let credential = read_credential(&paths.credential_file).ok()?;
            let exporter = telemetry::start_daemon(&config, &credential)?;
            telemetry::observe_processes(config.daemon_id);
            Some(exporter)
        }
        Command::AgentHost {
            command:
                AgentHostCommand::Run {
                    state_dir,
                    endpoint_dir,
                    daemon_id,
                },
        } => telemetry::start_agent_host(
            state_dir,
            endpoint_dir.as_deref(),
            *daemon_id,
            agent_host::GENERATION,
        ),
        _ => None,
    }
}

fn default_log_filter(cli: &Cli) -> &'static str {
    match &cli.command {
        Command::Daemon {
            command:
                DaemonCommand::Run { .. }
                | DaemonCommand::Install { .. }
                | DaemonCommand::Dev { .. }
                | DaemonCommand::Restart { .. }
                | DaemonCommand::Upgrade { .. }
                | DaemonCommand::ApplyUpgrade { .. }
                | DaemonCommand::Uninstall { .. },
        }
        | Command::AgentHost { .. }
        | Command::TerminalHost { .. } => "stoa=info",
        _ => "stoa=error",
    }
}

fn init_tracing(
    log_dir: Option<&Path>,
    exporter: Option<&Telemetry>,
    default_filter: &str,
) -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| default_filter.into());
    let stderr = tracing_subscriber::fmt::layer().with_writer(std::io::stderr);
    if let Some(log_dir) = log_dir
        && std::fs::create_dir_all(log_dir).is_ok()
        && let Ok(appender) = tracing_appender::rolling::Builder::new()
            .rotation(tracing_appender::rolling::Rotation::DAILY)
            .filename_prefix("daemon")
            .filename_suffix("log")
            .max_log_files(7)
            .build(log_dir)
    {
        let (writer, guard) = tracing_appender::non_blocking(appender);
        tracing_subscriber::registry()
            .with(filter)
            .with(stderr)
            .with(
                tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .with_writer(writer),
            )
            .with(exporter.map(Telemetry::layer))
            .init();
        return Some(guard);
    }
    tracing_subscriber::registry()
        .with(filter)
        .with(stderr)
        .with(exporter.map(Telemetry::layer))
        .init();
    None
}

/// The third-party notices of the Daemon's own executable, which `tooling/licenses.ts` generates;
/// the release archive holds the executable alone, which its updater requires.
const THIRD_PARTY_NOTICES: &str =
    include_str!("../../../third_party/notices/daemon/THIRD_PARTY_NOTICES.md");

async fn run(cli: Cli) -> DaemonResult<i32> {
    match cli.command {
        Command::Licenses => {
            use std::io::Write;
            // Read through a pager or `head`, which may close the pipe before the end.
            match std::io::stdout()
                .lock()
                .write_all(THIRD_PARTY_NOTICES.as_bytes())
            {
                Err(error) if error.kind() != std::io::ErrorKind::BrokenPipe => Err(error.into()),
                _ => Ok(0),
            }
        }
        Command::Copy => {
            terminal_copy::copy_stdin()?;
            Ok(0)
        }
        Command::Try {
            web_root,
            port,
            no_open,
        } => {
            stoa_daemon::try_out::run(stoa_daemon::try_out::TryOptions {
                web_root,
                port,
                open_browser: !no_open,
            })
            .await?;
            Ok(0)
        }
        Command::Git => {
            let (source_pane_id, cwd) = stoa_terminal_context("stoa git")?;
            let paths = active_paths()?;
            let config = DaemonConfig::load(&paths.config_file)?;
            control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::Git(stoa_protocol::GitPaneCreateRequest {
                    operation_id: uuid::Uuid::now_v7(),
                    source_pane_id,
                    path: cwd.to_string_lossy().into_owned(),
                }),
            )
            .await?;
            Ok(0)
        }
        Command::AgentShim { program, arguments } => {
            stoa_daemon::agent_command::run_typed(&program, arguments).await
        }
        Command::Agent {
            command,
            list,
            json,
        } => {
            match command {
                Some(AgentCommand::List { json }) => list_agents(json).await?,
                Some(AgentCommand::Info {
                    provider,
                    cwd,
                    json,
                }) => agent_info(provider, cwd, json).await?,
                None if list => list_agents(json).await?,
                None => {
                    return Err(DaemonError::configuration(
                        "specify `stoa agent list` or `stoa agent info <provider>`",
                    ));
                }
            }
            Ok(0)
        }
        Command::Pane { command } => run_pane(command).await,
        Command::Job { command } => run_job(command).await,
        Command::Daemon { command } => {
            match command {
                DaemonCommand::Run { config } => {
                    let config = match config {
                        Some(path) => path,
                        None => Paths::discover()?.config_file,
                    };
                    runtime::run(&config).await?
                }
                DaemonCommand::Install {
                    server,
                    config,
                    relink,
                    setup_code,
                } => install::install(server, config, relink, setup_code).await?,
                DaemonCommand::Dev {
                    server,
                    root,
                    setup_code,
                } => install::development(server, root, setup_code).await?,
                DaemonCommand::Status { config } => install::status(config).await?,
                DaemonCommand::Restart {
                    agent_hosts,
                    terminal_host,
                    all_hosts,
                } => install::restart(agent_hosts, terminal_host, all_hosts).await?,
                DaemonCommand::Reconcile { accept } => install::reconcile(accept).await?,
                DaemonCommand::Pair => install::pair(&active_paths()?).await?,
                DaemonCommand::ResetKeys => {
                    stoa_daemon::e2e::request_reset_from_cli(&active_paths()?).await?
                }
                DaemonCommand::Upgrade {
                    check,
                    version,
                    allow_downgrade,
                    json,
                } => {
                    update::run(update::UpgradeOptions {
                        check,
                        version,
                        allow_downgrade,
                        json,
                    })
                    .await?
                }
                DaemonCommand::ApplyUpgrade {
                    request,
                    wait_pid,
                    token,
                } => update::apply_windows(request, wait_pid, token).await?,
                DaemonCommand::Uninstall { purge } => install::uninstall(purge).await?,
            }
            Ok(0)
        }
        Command::AgentHost { command } => {
            match command {
                AgentHostCommand::Run {
                    state_dir,
                    endpoint_dir,
                    daemon_id,
                } => agent_host::run(&state_dir, endpoint_dir.as_deref(), daemon_id).await?,
            }
            Ok(0)
        }
        Command::TerminalHost { command } => {
            match command {
                TerminalHostCommand::Run {
                    state_dir,
                    daemon_id,
                } => terminal_host::run(&state_dir, daemon_id).await?,
            }
            Ok(0)
        }
    }
}

/// Prints `id`, `available`/`unavailable`/`disabled` and the name of each agent, or JSON.
async fn list_agents(json: bool) -> DaemonResult<()> {
    let paths = active_paths()?;
    let inventory: stoa_protocol::HostAgentInventory = serde_json::from_value(
        stoa_daemon::agent_runtime::registry::host_agents(&paths.state_dir, None).await?,
    )?;
    pane_cli_fmt::print_agent_list(&inventory, json)
}

async fn agent_info(provider: String, cwd: Option<PathBuf>, json: bool) -> DaemonResult<()> {
    let paths = active_paths()?;
    let config = DaemonConfig::load(&paths.config_file)?;
    let cwd = resolve_cli_path(cwd)?;
    let response = control::request_control(
        &paths.state_dir,
        config.daemon_id,
        &LocalAgentControlRequest::AgentInfo(LocalAgentInfoRequest { provider, cwd }),
    )
    .await?;
    match response {
        LocalAgentControlResponse::AgentInfo(info) => pane_cli_fmt::print_agent_info(&info, json),
        _ => Err(DaemonError::configuration(
            "invalid local control response for agent info",
        )),
    }
}

async fn run_pane(command: PaneCommand) -> DaemonResult<i32> {
    let paths = active_paths()?;
    let config = DaemonConfig::load(&paths.config_file)?;
    match command {
        PaneCommand::List {
            workspace,
            tab,
            here,
            current_tab,
            agent,
            status,
            json,
        } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneList(LocalPaneListRequest {
                    terminal_pane_id: optional_terminal_pane_id(),
                    workspace_id: workspace,
                    tab_id: tab,
                    current_workspace: here,
                    current_tab,
                    provider: agent,
                    status: status.map(Into::into),
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneList(list) => {
                    pane_cli_fmt::print_pane_list(&list, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane list",
                )),
            }
        }
        PaneCommand::Open {
            agent,
            cwd,
            resume,
            beside,
            below,
            tab,
            workspace,
            workspace_name,
            new_tab,
            new_workspace,
            model,
            mode,
            effort,
            options,
            notifications,
            prompt,
            prompt_file,
            images,
            wait,
            timeout,
            json,
        } => {
            let caller_cwd = stoa_daemon::agent::calling_shell_directory()?;
            let cwd = resolve_path_from(cwd, &caller_cwd);
            let placement = if let Some(target) = beside {
                match target {
                    PaneTargetArg::SelfPane => LocalPaneOpenPlacement::BesideSelf,
                    PaneTargetArg::Id(pane_id) => LocalPaneOpenPlacement::Beside { pane_id },
                }
            } else if let Some(target) = below {
                match target {
                    PaneTargetArg::SelfPane => LocalPaneOpenPlacement::BelowSelf,
                    PaneTargetArg::Id(pane_id) => LocalPaneOpenPlacement::Below { pane_id },
                }
            } else if let Some(tab_id) = tab {
                LocalPaneOpenPlacement::InTab { tab_id }
            } else if new_workspace {
                LocalPaneOpenPlacement::NewWorkspace {
                    name: workspace_name,
                }
            } else if workspace.is_some() || workspace_name.is_some() || new_tab {
                LocalPaneOpenPlacement::NewTab {
                    workspace_id: workspace,
                    workspace_name,
                }
            } else {
                LocalPaneOpenPlacement::Auto
            };
            let settings = LocalPaneSettings {
                model,
                mode,
                effort,
                options: parse_option_pairs(&options)?,
            };
            let prompt = read_optional_prompt(prompt, prompt_file, false)?;
            let images = resolve_image_paths(&images, &caller_cwd);
            let started = std::time::Instant::now();
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneOpen(Box::new(LocalPaneOpenRequest {
                    operation_id: uuid::Uuid::now_v7(),
                    terminal_pane_id: optional_terminal_pane_id(),
                    provider: agent,
                    cwd,
                    resume_session_id: resume,
                    placement,
                    settings,
                    notifications: notifications.map(Into::into),
                    prompt,
                    images,
                    wait: false,
                    timeout_secs: timeout,
                    env: Some(stoa_daemon::agent::calling_shell_environment()),
                })),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneOpen(mut opened) => {
                    if wait && let Some(cursor) = opened.cursor.clone() {
                        let waited = control::request_pane_wait(
                            &paths.state_dir,
                            config.daemon_id,
                            LocalPaneWaitRequest {
                                pane_id: opened.pane_id,
                                pane_ids: Vec::new(),
                                since: Some(cursor),
                                since_by_pane: std::collections::BTreeMap::new(),
                                timeout_secs: remaining_wait_timeout(timeout, started.elapsed()),
                            },
                        )
                        .await?;
                        opened.wait = Some(waited);
                    }
                    let exit = opened
                        .wait
                        .as_ref()
                        .map_or(0, |wait| wait.status.exit_code());
                    pane_cli_fmt::print_pane_open(&opened, json)?;
                    Ok(exit)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane open",
                )),
            }
        }
        PaneCommand::Set {
            pane_id,
            model,
            mode,
            effort,
            options,
            notifications,
            json,
        } => {
            let settings = LocalPaneSettings {
                model,
                mode,
                effort,
                options: parse_option_pairs(&options)?,
            };
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneSet(LocalPaneSetRequest {
                    pane_id,
                    settings,
                    notifications: notifications.map(Into::into),
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneSet(updated) => {
                    pane_cli_fmt::print_pane_set(&updated, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane set",
                )),
            }
        }
        PaneCommand::Send {
            pane_id,
            message,
            prompt,
            prompt_file,
            images,
            force,
            wait,
            timeout,
            json,
        } => {
            let caller_cwd = stoa_daemon::agent::calling_shell_directory()?;
            let text = read_optional_prompt(message.or(prompt), prompt_file, images.is_empty())?
                .unwrap_or_default();
            let images = resolve_image_paths(&images, &caller_cwd);
            let started = std::time::Instant::now();
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneSend(LocalPaneSendRequest {
                    operation_id: uuid::Uuid::now_v7(),
                    pane_id,
                    text,
                    images,
                    force,
                    wait: false,
                    timeout_secs: timeout,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneSend(mut sent) => {
                    if wait {
                        let waited = control::request_pane_wait(
                            &paths.state_dir,
                            config.daemon_id,
                            LocalPaneWaitRequest {
                                pane_id: sent.pane_id,
                                pane_ids: Vec::new(),
                                since: Some(sent.cursor.clone()),
                                since_by_pane: std::collections::BTreeMap::new(),
                                timeout_secs: remaining_wait_timeout(timeout, started.elapsed()),
                            },
                        )
                        .await?;
                        sent.wait = Some(waited);
                    }
                    let exit = sent.wait.as_ref().map_or(0, |wait| wait.status.exit_code());
                    pane_cli_fmt::print_pane_send(&sent, json)?;
                    Ok(exit)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane send",
                )),
            }
        }
        PaneCommand::Wait {
            mark_read,
            pane_ids,
            since,
            timeout,
            json,
        } => {
            let (pane_id, extra_pane_ids) = match pane_ids.split_first() {
                Some((first, rest)) => (*first, rest.to_vec()),
                None => {
                    return Err(DaemonError::configuration(
                        "at least one Pane ID is required",
                    ));
                }
            };
            let (single_since, since_by_pane) = parse_wait_since(&pane_ids, &since)?;
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneWait(LocalPaneWaitRequest {
                    pane_id,
                    pane_ids: extra_pane_ids,
                    since: single_since,
                    since_by_pane,
                    timeout_secs: timeout,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneWait(waited) => {
                    if mark_read
                        && waited.status == LocalPaneWaitStatus::Completed
                        && let Some(turn_id) = waited.turn_id.as_ref()
                    {
                        mark_pane_read(&paths, &config, waited.pane_id, turn_id).await?;
                    }
                    let exit = waited.status.exit_code();
                    pane_cli_fmt::print_pane_wait(&waited, json)?;
                    Ok(exit)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane wait",
                )),
            }
        }
        PaneCommand::Read {
            mark_read,
            pane_id,
            turns,
            all,
            tools,
            max_chars,
            json,
        } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneRead(LocalPaneReadRequest {
                    pane_id,
                    turns,
                    all,
                    include_tools: tools,
                    max_chars,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneRead(read) => {
                    if mark_read
                        && read.status == LocalPaneStatus::Idle
                        && let Some(turn_id) =
                            read.turns.last().and_then(|turn| turn.turn_id.as_ref())
                    {
                        mark_pane_read(&paths, &config, read.pane_id, turn_id).await?;
                    }
                    pane_cli_fmt::print_pane_read(&read, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane read",
                )),
            }
        }
        PaneCommand::Stop { pane_id, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneStop(LocalPaneStopRequest { pane_id }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneStop(stopped) => {
                    pane_cli_fmt::print_pane_stop(&stopped, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane stop",
                )),
            }
        }
        PaneCommand::Close {
            pane_id,
            force,
            json,
        } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::PaneClose(LocalPaneCloseRequest {
                    operation_id: uuid::Uuid::now_v7(),
                    pane_id,
                    terminal_pane_id: optional_terminal_pane_id(),
                    force,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::PaneClose(closed) => {
                    pane_cli_fmt::print_pane_close(&closed, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for pane close",
                )),
            }
        }
    }
}

async fn mark_pane_read(
    paths: &Paths,
    config: &DaemonConfig,
    pane_id: PaneId,
    turn_id: &str,
) -> DaemonResult<()> {
    let response = control::request_control(
        &paths.state_dir,
        config.daemon_id,
        &LocalAgentControlRequest::PaneMarkRead {
            terminal_pane_id: optional_terminal_pane_id(),
            pane_id,
            turn_id: turn_id.to_owned(),
        },
    )
    .await?;
    match response {
        LocalAgentControlResponse::PaneMarkedRead => Ok(()),
        _ => Err(DaemonError::configuration(
            "invalid local control response for --mark-read",
        )),
    }
}

fn optional_terminal_pane_id() -> Option<PaneId> {
    stoa_daemon::env::pane_id().and_then(|value| value.parse().ok())
}

fn remaining_wait_timeout(timeout: Option<u64>, elapsed: std::time::Duration) -> Option<u64> {
    match timeout {
        Some(0) => Some(0),
        Some(secs) => Some(secs.saturating_sub(elapsed.as_secs()).max(1)),
        None => Some(300u64.saturating_sub(elapsed.as_secs()).max(1)),
    }
}

async fn run_job(command: JobCommand) -> DaemonResult<i32> {
    let paths = active_paths()?;
    let config = DaemonConfig::load(&paths.config_file)?;
    match command {
        JobCommand::List { json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobList,
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobList(list) => {
                    job_cli_fmt::print_job_list(&list, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job list",
                )),
            }
        }
        JobCommand::Show { job, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobShow(LocalJobShowRequest { name_or_id: job }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobShow(show) => {
                    job_cli_fmt::print_job_show(&show, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job show",
                )),
            }
        }
        JobCommand::Create {
            from_file,
            name,
            slug,
            disabled,
            cron,
            every,
            timezone,
            catch_up,
            at,
            watch,
            glob,
            watch_events,
            debounce,
            on_pane,
            on_pane_event,
            after_job,
            after_job_event,
            webhook,
            webhook_url_only,
            webhook_verify,
            gate,
            gate_when,
            gate_cwd,
            gate_timeout,
            target,
            agent,
            cwd,
            workspace,
            model,
            mode,
            effort,
            options,
            notifications,
            isolation,
            base,
            pane,
            command,
            overlap,
            daily_limit,
            max_runs,
            expires_at,
            prompt,
            prompt_file,
            json,
        } => {
            let caller_cwd = stoa_daemon::agent::calling_shell_directory()?;
            let raw_markdown = match from_file {
                Some(path) if path.as_os_str() == "-" => {
                    let mut buf = String::new();
                    std::io::stdin().read_to_string(&mut buf)?;
                    Some(buf)
                }
                Some(path) => {
                    let resolved = resolve_path_from(Some(path), &caller_cwd);
                    Some(std::fs::read_to_string(&resolved).map_err(|error| {
                        DaemonError::configuration(format!(
                            "cannot read job file {}: {error}",
                            resolved.display()
                        ))
                    })?)
                }
                None => None,
            };
            let inferred_is_pane =
                target.as_deref() == Some("pane") || (target.is_none() && pane.is_some());
            let resolved_cwd = if raw_markdown.is_some() {
                None
            } else if let Some(cwd) = cwd {
                Some(resolve_path_from(Some(cwd), &caller_cwd))
            } else if inferred_is_pane {
                None
            } else {
                Some(caller_cwd.clone())
            };
            let resolved_watch = watch.map(|p| resolve_path_from(Some(p), &caller_cwd));
            let resolved_gate_cwd = gate_cwd.map(|p| resolve_path_from(Some(p), &caller_cwd));
            let body = if raw_markdown.is_some() {
                None
            } else {
                read_optional_prompt(prompt, prompt_file, false)?
            };
            let req = LocalJobCreateRequest {
                terminal_pane_id: optional_terminal_pane_id(),
                raw_markdown,
                slug,
                name,
                enabled: Some(!disabled),
                cron,
                every,
                timezone,
                catch_up,
                at,
                watch_path: resolved_watch,
                watch_glob: glob,
                watch_events,
                watch_debounce: debounce,
                on_pane,
                on_pane_event,
                after_job,
                after_job_event,
                webhook,
                webhook_url_only,
                webhook_verify,
                gate_command: gate,
                gate_when,
                gate_cwd: resolved_gate_cwd,
                gate_timeout,
                target,
                agent,
                cwd: resolved_cwd,
                workspace,
                model,
                mode,
                effort,
                options: parse_option_pairs(&options)?,
                notifications: notifications.map(Into::into),
                isolation,
                base,
                pane,
                command,
                overlap,
                daily_limit,
                max_runs,
                expires_at,
                body,
            };
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobCreate(Box::new(req)),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobCreate(created) => {
                    job_cli_fmt::print_job_create(&created, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job create",
                )),
            }
        }
        JobCommand::Update {
            job,
            from_file,
            name,
            enable,
            disable,
            cron,
            every,
            timezone,
            catch_up,
            clear_schedule,
            at,
            clear_once,
            watch,
            glob,
            watch_events,
            debounce,
            clear_watch,
            on_pane,
            on_pane_event,
            clear_on_pane,
            after_job,
            after_job_event,
            clear_after_job,
            webhook,
            webhook_url_only,
            webhook_verify,
            clear_webhook,
            gate,
            gate_when,
            gate_cwd,
            gate_timeout,
            clear_gate,
            target,
            agent,
            cwd,
            workspace,
            clear_workspace,
            model,
            mode,
            effort,
            options,
            clear_options,
            notifications,
            clear_notifications,
            isolation,
            base,
            pane,
            command,
            overlap,
            daily_limit,
            clear_daily_limit,
            max_runs,
            clear_max_runs,
            expires_at,
            clear_expires_at,
            prompt,
            prompt_file,
            json,
        } => {
            let caller_cwd = stoa_daemon::agent::calling_shell_directory()?;
            let raw_markdown = match from_file {
                Some(path) if path.as_os_str() == "-" => {
                    let mut buf = String::new();
                    std::io::stdin().read_to_string(&mut buf)?;
                    Some(buf)
                }
                Some(path) => {
                    let resolved = resolve_path_from(Some(path), &caller_cwd);
                    Some(std::fs::read_to_string(&resolved).map_err(|error| {
                        DaemonError::configuration(format!(
                            "cannot read job file {}: {error}",
                            resolved.display()
                        ))
                    })?)
                }
                None => None,
            };
            let resolved_cwd = cwd.map(|p| resolve_path_from(Some(p), &caller_cwd));
            let resolved_watch = watch.map(|p| resolve_path_from(Some(p), &caller_cwd));
            let resolved_gate_cwd = gate_cwd.map(|p| resolve_path_from(Some(p), &caller_cwd));
            let body = if raw_markdown.is_some() {
                None
            } else {
                read_optional_prompt(prompt, prompt_file, false)?
            };
            let enabled = if enable {
                Some(true)
            } else if disable {
                Some(false)
            } else {
                None
            };
            let req = LocalJobUpdateRequest {
                name_or_id: job,
                terminal_pane_id: optional_terminal_pane_id(),
                raw_markdown,
                name,
                enabled,
                cron,
                every,
                timezone,
                catch_up,
                clear_schedule,
                at,
                clear_once,
                watch_path: resolved_watch,
                watch_glob: glob,
                watch_events,
                watch_debounce: debounce,
                clear_watch,
                on_pane,
                on_pane_event,
                clear_on_pane,
                after_job,
                after_job_event,
                clear_after_job,
                webhook,
                webhook_url_only,
                webhook_verify,
                clear_webhook,
                gate_command: gate,
                gate_when,
                gate_cwd: resolved_gate_cwd,
                gate_timeout,
                clear_gate,
                target,
                agent,
                cwd: resolved_cwd,
                workspace,
                clear_workspace,
                model,
                mode,
                effort,
                options: parse_option_pairs(&options)?,
                clear_options,
                notifications: notifications.map(Into::into),
                clear_notifications,
                isolation,
                base,
                pane,
                command,
                overlap,
                daily_limit,
                clear_daily_limit,
                max_runs,
                clear_max_runs,
                expires_at,
                clear_expires_at,
                body,
            };
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobUpdate(Box::new(req)),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobUpdate(updated) => {
                    job_cli_fmt::print_job_update(&updated, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job update",
                )),
            }
        }
        JobCommand::Path { json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobPath,
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobPath(job_paths) => {
                    job_cli_fmt::print_job_path(&job_paths, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job path",
                )),
            }
        }
        JobCommand::Enable { job, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobSetEnabled(LocalJobSetEnabledRequest {
                    name_or_id: job,
                    enabled: true,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobSetEnabled(summary) => {
                    job_cli_fmt::print_job_summary(&summary, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job enable",
                )),
            }
        }
        JobCommand::Disable { job, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobSetEnabled(LocalJobSetEnabledRequest {
                    name_or_id: job,
                    enabled: false,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobSetEnabled(summary) => {
                    job_cli_fmt::print_job_summary(&summary, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job disable",
                )),
            }
        }
        JobCommand::Run {
            job,
            skip_gate,
            json,
        } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobRun(LocalJobRunRequest {
                    name_or_id: job,
                    skip_gate,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobRun(ran) => {
                    job_cli_fmt::print_job_run(&ran, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job run",
                )),
            }
        }
        JobCommand::Runs { job, limit, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobRuns(LocalJobRunsRequest {
                    name_or_id: job,
                    limit,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobRuns(runs) => {
                    job_cli_fmt::print_job_runs(&runs, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job runs",
                )),
            }
        }
        JobCommand::Hook { job, rotate, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobHook(LocalJobHookRequest {
                    name_or_id: job,
                    rotate,
                }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobHook(hook) => {
                    job_cli_fmt::print_job_hook(&hook, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job hook",
                )),
            }
        }
        JobCommand::Delete { job, json } => {
            let response = control::request_control(
                &paths.state_dir,
                config.daemon_id,
                &LocalAgentControlRequest::JobDelete(LocalJobDeleteRequest { name_or_id: job }),
            )
            .await?;
            match response {
                LocalAgentControlResponse::JobDelete(deleted) => {
                    job_cli_fmt::print_job_delete(&deleted, json)?;
                    Ok(0)
                }
                _ => Err(DaemonError::configuration(
                    "invalid local control response for job delete",
                )),
            }
        }
    }
}

fn resolve_cli_path(path: Option<PathBuf>) -> DaemonResult<PathBuf> {
    let base = stoa_daemon::agent::calling_shell_directory()?;
    Ok(resolve_path_from(path, &base))
}

fn resolve_path_from(path: Option<PathBuf>, base: &Path) -> PathBuf {
    match path {
        Some(path) if path.is_absolute() => path,
        Some(path) => base.join(path),
        None => base.to_path_buf(),
    }
}

fn resolve_image_paths(paths: &[PathBuf], base: &Path) -> Vec<PathBuf> {
    paths
        .iter()
        .map(|path| {
            if path.is_absolute() {
                path.clone()
            } else {
                base.join(path)
            }
        })
        .collect()
}

fn parse_wait_since(
    pane_ids: &[PaneId],
    raw: &[String],
) -> DaemonResult<(Option<String>, BTreeMap<PaneId, String>)> {
    let mut single_since = None;
    let mut by_pane = BTreeMap::new();
    for entry in raw {
        if let Some((pane_raw, cursor)) = entry.split_once('=') {
            let pane_id: PaneId = pane_raw.trim().parse().map_err(|error| {
                DaemonError::configuration(format!("invalid pane id in --since `{entry}`: {error}"))
            })?;
            if !pane_ids.contains(&pane_id) {
                return Err(DaemonError::configuration(format!(
                    "--since pane `{pane_id}` is not in the target Pane list"
                )));
            }
            let cursor = cursor.trim();
            if cursor.is_empty() {
                return Err(DaemonError::configuration(format!(
                    "empty cursor in --since `{entry}`"
                )));
            }
            by_pane.insert(pane_id, cursor.to_owned());
        } else {
            if pane_ids.len() > 1 {
                return Err(DaemonError::configuration(
                    "when waiting on multiple Panes, pass --since <PANE_ID>=<CURSOR>",
                ));
            }
            if single_since.is_some() {
                return Err(DaemonError::configuration(
                    "pass at most one bare --since cursor",
                ));
            }
            single_since = Some(entry.clone());
        }
    }
    Ok((single_since, by_pane))
}

fn parse_option_pairs(pairs: &[String]) -> DaemonResult<BTreeMap<String, serde_json::Value>> {
    let mut map = BTreeMap::new();
    for pair in pairs {
        let Some((key, raw)) = pair.split_once('=') else {
            return Err(DaemonError::configuration(format!(
                "invalid --option `{pair}`; expected KEY=VALUE"
            )));
        };
        let key = key.trim();
        if key.is_empty() {
            return Err(DaemonError::configuration(format!(
                "invalid --option `{pair}`; key cannot be empty"
            )));
        }
        let value = match raw {
            "true" => serde_json::Value::Bool(true),
            "false" => serde_json::Value::Bool(false),
            other => serde_json::Value::String(other.to_owned()),
        };
        map.insert(key.to_owned(), value);
    }
    Ok(map)
}

fn read_optional_prompt(
    inline: Option<String>,
    file: Option<PathBuf>,
    allow_piped_stdin: bool,
) -> DaemonResult<Option<String>> {
    if let Some(path) = file {
        return Ok(Some(std::fs::read_to_string(&path).map_err(|error| {
            DaemonError::configuration(format!(
                "cannot read prompt file {}: {error}",
                path.display()
            ))
        })?));
    }
    if let Some(text) = inline {
        if text == "-" {
            let mut buf = String::new();
            std::io::stdin().read_to_string(&mut buf)?;
            return Ok(Some(buf));
        }
        return Ok(Some(text));
    }
    if allow_piped_stdin && !std::io::stdin().is_terminal() {
        let mut buf = String::new();
        std::io::stdin().read_to_string(&mut buf)?;
        if !buf.is_empty() {
            return Ok(Some(buf));
        }
    }
    Ok(None)
}

fn active_paths() -> DaemonResult<Paths> {
    stoa_daemon::env::daemon_root().map_or_else(Paths::discover, Paths::from_root)
}

fn stoa_terminal_context(command: &str) -> DaemonResult<(stoa_domain::PaneId, PathBuf)> {
    let source_pane_id = stoa_daemon::env::pane_id()
        .ok_or_else(|| {
            stoa_daemon::error::DaemonError::configuration(format!(
                "{command} must run inside a Stoa terminal"
            ))
        })?
        .parse()
        .map_err(|error| {
            stoa_daemon::error::DaemonError::configuration(format!("invalid STOA_PANE_ID: {error}"))
        })?;
    Ok((
        source_pane_id,
        stoa_daemon::agent::calling_shell_directory()?,
    ))
}

#[cfg(test)]
mod cli_tests {
    use super::*;

    #[test]
    fn agent_lists_and_describes_agents_and_starts_none() {
        assert!(Cli::try_parse_from(["stoa", "agent", "antigravity"]).is_err());
        assert!(Cli::try_parse_from(["stoa", "claude"]).is_err());
        assert!(Cli::try_parse_from(["stoa", "codex"]).is_err());
        let cli = Cli::try_parse_from(["stoa", "agent", "--list"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Agent {
                command: None,
                list: true,
                json: false,
            }
        ));
        let cli = Cli::try_parse_from(["stoa", "agent", "list", "--json"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Agent {
                command: Some(AgentCommand::List { json: true }),
                ..
            }
        ));
        let cli =
            Cli::try_parse_from(["stoa", "agent", "info", "codex", "--cwd", "/tmp", "--json"])
                .unwrap();
        assert!(matches!(
            cli.command,
            Command::Agent {
                command: Some(AgentCommand::Info {
                    provider,
                    cwd: Some(_),
                    json: true,
                }),
                ..
            } if provider == "codex"
        ));
        assert!(Cli::try_parse_from(["stoa", "grok"]).is_err());
    }

    #[test]
    fn pane_cli_parses_all_subcommands_and_options() {
        let pane_id = PaneId::new().to_string();
        let ws_id = WorkspaceId::new().to_string();

        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "list",
            "--workspace",
            &ws_id,
            "--agent",
            "codex",
            "--status",
            "waiting_approval",
            "--json",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::List {
                    status: Some(PaneStatusArg::WaitingApproval),
                    json: true,
                    ..
                }
            }
        ));

        let cli = Cli::try_parse_from(["stoa", "pane", "list", "--here", "--json"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::List {
                    here: true,
                    current_tab: false,
                    json: true,
                    ..
                }
            }
        ));
        let cli = Cli::try_parse_from(["stoa", "pane", "list", "--current-tab"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::List {
                    here: false,
                    current_tab: true,
                    ..
                }
            }
        ));
        assert!(
            Cli::try_parse_from(["stoa", "pane", "list", "--here", "--workspace", &ws_id]).is_err()
        );

        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "open",
            "--agent",
            "codex",
            "--below",
            &pane_id,
            "--model",
            "gpt-5.4",
            "--mode",
            "auto",
            "--effort",
            "high",
            "--option",
            "service_tier=fast",
            "--prompt",
            "build feature",
            "--image",
            "shot.png",
            "--wait",
            "--timeout",
            "60",
            "--json",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Open {
                    below: Some(_),
                    wait: true,
                    timeout: Some(60),
                    json: true,
                    ..
                }
            }
        ));

        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "set",
            &pane_id,
            "--model",
            "claude-opus",
            "--option",
            "fast_mode=true",
            "--notifications",
            "questions",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Set {
                    notifications: Some(PaneNotificationsArg::Questions),
                    ..
                }
            }
        ));
        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "open",
            "--agent",
            "codex",
            "--notifications",
            "questions",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Open {
                    notifications: Some(PaneNotificationsArg::Questions),
                    ..
                }
            }
        ));

        let cli = Cli::try_parse_from([
            "stoa", "pane", "send", &pane_id, "continue", "--image", "a.png", "--force", "--wait",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Send {
                    force: true,
                    wait: true,
                    ..
                }
            }
        ));

        let pane_id_2 = PaneId::new();
        let pane_id_2_str = pane_id_2.to_string();
        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "wait",
            &pane_id,
            "--since",
            "e:1:2",
            "--timeout",
            "120",
            "--mark-read",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Wait {
                    mark_read: true,
                    ref pane_ids,
                    ref since,
                    timeout: Some(120),
                    ..
                }
            } if pane_ids.len() == 1 && since == &vec!["e:1:2".to_string()]
        ));

        let since_a = format!("{pane_id}=e1:1:0");
        let since_b = format!("{pane_id_2_str}=e2:2:1");
        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "wait",
            &pane_id,
            &pane_id_2_str,
            "--since",
            &since_a,
            "--since",
            &since_b,
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Wait { ref pane_ids, ref since, .. }
            } if pane_ids.len() == 2 && since.len() == 2
        ));
        let parsed_pane_1: PaneId = pane_id.parse().unwrap();
        let (single, map) =
            parse_wait_since(&[parsed_pane_1, pane_id_2], &[since_a, since_b]).unwrap();
        assert!(single.is_none());
        assert_eq!(map[&parsed_pane_1], "e1:1:0");
        assert_eq!(map[&pane_id_2], "e2:2:1");
        assert!(parse_wait_since(&[parsed_pane_1, pane_id_2], &["bare:1:0".into()]).is_err());

        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "read",
            &pane_id,
            "--turns",
            "3",
            "--tools",
            "--max-chars",
            "4000",
            "--mark-read",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Read {
                    mark_read: true,
                    turns: Some(3),
                    tools: true,
                    max_chars: Some(4000),
                    ..
                }
            }
        ));

        let cli = Cli::try_parse_from(["stoa", "pane", "stop", &pane_id]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Stop { .. }
            }
        ));

        let cli = Cli::try_parse_from(["stoa", "pane", "close", &pane_id, "--force"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Close { force: true, .. }
            }
        ));

        // Conflicting placement flags are rejected.
        assert!(
            Cli::try_parse_from([
                "stoa",
                "pane",
                "open",
                "--agent",
                "codex",
                "--beside",
                &pane_id,
                "--new-workspace",
            ])
            .is_err()
        );
        // Option parsing coerces booleans and rejects malformed entries.
        let opts =
            parse_option_pairs(&["fast_mode=true".into(), "service_tier=fast".into()]).unwrap();
        assert_eq!(opts["fast_mode"], serde_json::json!(true));
        assert_eq!(opts["service_tier"], serde_json::json!("fast"));
        assert!(parse_option_pairs(&["missing_equals".into()]).is_err());
        assert!(parse_option_pairs(&["=empty_key".into()]).is_err());

        // --below self / --beside self / --workspace-name / --resume
        let cli = Cli::try_parse_from([
            "stoa", "pane", "open", "--agent", "claude", "--below", "self", "--resume", "sess-123",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Open {
                    below: Some(PaneTargetArg::SelfPane),
                    resume: Some(ref sid),
                    ..
                }
            } if sid == "sess-123"
        ));
        let cli = Cli::try_parse_from([
            "stoa",
            "pane",
            "open",
            "--agent",
            "codex",
            "--new-workspace",
            "--workspace-name",
            "Daily Reviews",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pane {
                command: PaneCommand::Open {
                    new_workspace: true,
                    workspace_name: Some(ref ws_name),
                    ..
                }
            } if ws_name == "Daily Reviews"
        ));
    }

    #[test]
    fn job_cli_parses_all_subcommands_and_options() {
        let cli = Cli::try_parse_from(["stoa", "job", "list", "--json"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Job {
                command: JobCommand::List { json: true }
            }
        ));
        let cli = Cli::try_parse_from([
            "stoa",
            "job",
            "create",
            "--name",
            "Daily PR Review",
            "--cron",
            "0 9 * * 1-5",
            "--timezone",
            "Asia/Seoul",
            "--gate",
            "gh pr list",
            "--gate-when",
            "changed",
            "--agent",
            "claude",
            "--workspace",
            "Reviews",
            "--overlap",
            "skip",
            "--daily-limit",
            "10",
            "--prompt",
            "Summarize open PRs",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Job {
                command: JobCommand::Create {
                    name: Some(ref name),
                    cron: Some(ref cron),
                    gate_when: Some(ref when),
                    daily_limit: Some(10),
                    ..
                }
            } if name == "Daily PR Review" && cron == "0 9 * * 1-5" && when == "changed"
        ));
        let cli = Cli::try_parse_from([
            "stoa",
            "job",
            "create",
            "--name",
            "Reminder",
            "--at",
            "+30m",
            "--pane",
            "this",
            "--prompt",
            "Check deployment",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Job {
                command: JobCommand::Create {
                    at: Some(ref at),
                    pane: Some(ref pane),
                    ..
                }
            } if at == "+30m" && pane == "this"
        ));
        for args in [
            vec!["stoa", "job", "show", "Daily PR Review"],
            vec![
                "stoa",
                "job",
                "update",
                "Daily PR Review",
                "--gate",
                "test -f ok",
                "--gate-when",
                "exit0",
                "--clear-max-runs",
                "--clear-notifications",
                "--prompt",
                "Updated prompt",
            ],
            vec!["stoa", "job", "path", "--json"],
            vec!["stoa", "job", "enable", "Daily PR Review"],
            vec!["stoa", "job", "disable", "Daily PR Review"],
            vec!["stoa", "job", "run", "Daily PR Review", "--skip-gate"],
            vec!["stoa", "job", "runs", "Daily PR Review", "--limit", "5"],
            vec!["stoa", "job", "hook", "Deploy", "--rotate"],
            vec!["stoa", "job", "delete", "Daily PR Review"],
        ] {
            assert!(Cli::try_parse_from(args.clone()).is_ok(), "{args:?}");
        }
        assert!(
            Cli::try_parse_from([
                "stoa",
                "job",
                "update",
                "Daily PR Review",
                "--notifications",
                "questions",
                "--clear-notifications",
            ])
            .is_err()
        );
    }

    #[test]
    fn the_agent_shim_takes_the_typed_arguments_verbatim() {
        let cli = Cli::try_parse_from(["stoa", "agent-shim", "claude", "--", "--help", "--", "-r"])
            .unwrap();
        let Command::AgentShim { program, arguments } = cli.command else {
            panic!("not the agent shim");
        };
        assert_eq!(program, "claude");
        assert_eq!(arguments, ["--help", "--", "-r"]);
    }

    #[test]
    fn daemon_restart_requires_an_explicit_host_flag() {
        let safe = Cli::try_parse_from(["stoa", "daemon", "restart"]).unwrap();
        assert!(matches!(
            safe.command,
            Command::Daemon {
                command: DaemonCommand::Restart {
                    agent_hosts: false,
                    terminal_host: false,
                    all_hosts: false
                }
            }
        ));
        let destructive =
            Cli::try_parse_from(["stoa", "daemon", "restart", "--all-hosts"]).unwrap();
        assert!(matches!(
            destructive.command,
            Command::Daemon {
                command: DaemonCommand::Restart {
                    agent_hosts: false,
                    terminal_host: false,
                    all_hosts: true
                }
            }
        ));
        let agent = Cli::try_parse_from(["stoa", "daemon", "restart", "--agent-hosts"]).unwrap();
        assert!(matches!(
            agent.command,
            Command::Daemon {
                command: DaemonCommand::Restart {
                    agent_hosts: true,
                    terminal_host: false,
                    all_hosts: false
                }
            }
        ));
        let terminal =
            Cli::try_parse_from(["stoa", "daemon", "restart", "--terminal-host"]).unwrap();
        assert!(matches!(
            terminal.command,
            Command::Daemon {
                command: DaemonCommand::Restart {
                    agent_hosts: false,
                    terminal_host: true,
                    all_hosts: false
                }
            }
        ));
        for conflicting in [
            ["stoa", "daemon", "restart", "--all-hosts", "--agent-hosts"],
            [
                "stoa",
                "daemon",
                "restart",
                "--all-hosts",
                "--terminal-host",
            ],
            [
                "stoa",
                "daemon",
                "restart",
                "--agent-hosts",
                "--terminal-host",
            ],
        ] {
            assert!(Cli::try_parse_from(conflicting).is_err());
        }
    }

    #[test]
    fn a_setup_code_registers_a_new_host_and_never_a_relink() {
        let install = |extra: &[&str]| {
            Cli::try_parse_from(
                [
                    "stoa",
                    "daemon",
                    "install",
                    "--server",
                    "https://stoa.example.com",
                ]
                .iter()
                .chain(extra),
            )
        };
        assert!(matches!(
            install(&["--setup-code", "ABCD-EFGH-JKLM-NPQR"]).unwrap().command,
            Command::Daemon {
                command: DaemonCommand::Install { setup_code: Some(code), .. }
            } if code == "ABCD-EFGH-JKLM-NPQR"
        ));
        assert!(install(&["--relink", "--setup-code", "ABCD-EFGH-JKLM-NPQR"]).is_err());
    }

    #[test]
    fn daemon_dev_requires_an_explicit_server_and_absolute_root() {
        let root = std::env::temp_dir().join("stoa-daemon-dev-cli-test");
        let cli = Cli::try_parse_from([
            "stoa".into(),
            "daemon".into(),
            "dev".into(),
            "--server".into(),
            "http://127.0.0.1:57321".into(),
            "--root".into(),
            root.as_os_str().to_owned(),
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Daemon {
                command: DaemonCommand::Dev { root: parsed, .. }
            } if parsed == root
        ));
    }
}
