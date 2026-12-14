//! OpenTelemetry export of the Daemon and its Agent Hosts, through the Daemon's Server.
//!
//! `daemon run`, `daemon dev` and `agent-host run` export OTLP/HTTP to
//! `{server_url}/api/daemons/{daemon_id}/otlp` with the Daemon's credential; the Server relays it
//! to the collector. A Host without an installed configuration exports nothing.
//!
//! Events carry durations, small counters and enumerated attributes only: error messages, paths,
//! prompts and terminal bytes never become attributes.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    ffi::OsString,
    path::Path,
    sync::Arc,
    time::Duration,
};

use opentelemetry::KeyValue;
use stoa_domain::{DaemonId, PaneId};
use stoa_telemetry::process::{ProcessView, SelectedProcess};
pub use stoa_telemetry::{Event, Telemetry, event};

mod exporter;
pub use exporter::{start_agent_host, start_daemon};

/// How long exit waits for queued telemetry to leave.
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(3);

/// Classified Daemon failures, exported as `daemon.error`. Warnings that only degrade a refresh
/// or fall back to cached state stay in the log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    /// An idle Agent Host could not be replaced (`source=agentHostUpgrade`).
    SessionRecovery,
    /// Terminal scrollback checkpoint could not be written.
    CheckpointWrite,
    /// Provider or Host event broadcast lagged and events were skipped.
    EventsLagged,
    /// An Agent message exceeded the relay limit and was not delivered.
    RelayLimit,
    /// A terminal frame failed while the Daemon stayed connected.
    TerminalFrame,
    /// WebRTC answer negotiation failed for a terminal route.
    WebRtcAnswer,
}

impl ErrorKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::SessionRecovery => "sessionRecovery",
            Self::CheckpointWrite => "checkpointWrite",
            Self::EventsLagged => "eventsLagged",
            Self::RelayLimit => "relayLimit",
            Self::TerminalFrame => "terminalFrame",
            Self::WebRtcAnswer => "webRtcAnswer",
        }
    }
}

/// A classified failure at ERROR severity. Pass the Pane when the failure is scoped to one, so it
/// joins the Web client's `agent.*` and `terminal.*` events.
pub fn error(kind: ErrorKind, pane_id: Option<PaneId>) -> Event {
    let event = event("daemon.error").error().attr("kind", kind.as_str());
    match pane_id {
        Some(pane_id) => event.attr("pane", pane_id.to_string()),
        None => event,
    }
}

/// A timed operation with its outcome as `result=ok|error`.
pub fn timing(name: &'static str, elapsed: Duration, success: bool) -> Event {
    event(name)
        .duration(elapsed)
        .attr("result", if success { "ok" } else { "error" })
}

/// Flushes what is still queued and stops exporting, waiting at most a few seconds for an
/// unreachable Server.
pub fn shutdown(telemetry: Option<Arc<Telemetry>>) {
    let Some(telemetry) = telemetry else { return };
    let (done, finished) = std::sync::mpsc::channel();
    if std::thread::Builder::new()
        .name("stoa-telemetry-shutdown".into())
        .spawn(move || {
            telemetry.shutdown();
            drop(telemetry);
            let _ = done.send(());
        })
        .is_ok()
    {
        let _ = finished.recv_timeout(SHUTDOWN_LIMIT);
    }
}

/// Reports memory and CPU of this Daemon, its Agent and Terminal Hosts and what the Daemon and
/// its Agent Hosts run (`stoa.process.role`). The Terminal Host's shells are not reported.
pub fn observe_processes(daemon_id: DaemonId) {
    let daemon_id = daemon_id.to_string();
    let daemon = std::process::id();
    stoa_telemetry::process::observe(Box::new(move |table| {
        select_processes(table.iter(), daemon, &daemon_id)
    }));
}

/// The Agent Host slot of `--endpoint-dir`: none for the first slot, the number in
/// `agent-host-N` or 1 for `agent-host-secondary`; see `config::agent_slot_dir_name`.
fn agent_host_slot(endpoint_dir: Option<&Path>) -> Option<String> {
    let Some(endpoint_dir) = endpoint_dir else {
        return Some("0".into());
    };
    let name = endpoint_dir.file_name()?.to_str()?;
    if name == crate::config::agent_slot_dir_name(1) {
        return Some("1".into());
    }
    name.strip_prefix("agent-host-")
        .filter(|slot| slot.parse::<usize>().is_ok())
        .map(str::to_owned)
}

/// Executable names of the agent CLIs the Agent Host launches.
const AGENT_CLIS: &[&str] = &[
    "claude",
    "codex",
    "gemini",
    "cursor-agent",
    "amp",
    "droid",
    "copilot",
    "agy",
    "grok",
    "kimi",
    "kiro-cli",
    "traecli",
    "qwen",
];

/// Package directories of agent CLIs a JavaScript runtime runs as a script.
const AGENT_CLI_PACKAGES: &[&str] = &[
    "/@anthropic-ai/claude-code/",
    "/@openai/codex/",
    "/@google/gemini-cli/",
    "/@sourcegraph/amp/",
    "/@github/copilot/",
    "/@qwen-code/qwen-code/",
];

const SCRIPT_RUNTIMES: &[&str] = &["node", "bun", "deno"];

enum Role {
    AgentHost { slot: Option<String> },
    TerminalHost,
}

fn file_stem(path: &str) -> &str {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    name.strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name)
}

fn strings(args: &[OsString]) -> Vec<String> {
    args.iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect()
}

/// An Agent or Terminal Host of the Daemon `daemon_id`, by its `run` arguments.
fn host_role(process: &Candidate, daemon_id: &str) -> Option<Role> {
    let args = &process.args;
    let executable = args.first().map(String::as_str).unwrap_or(&process.name);
    if ![file_stem(&process.name), file_stem(executable)]
        .into_iter()
        .any(|name| matches!(name, "stoa" | "stoa-agent-host" | "stoa-terminal-host"))
    {
        return None;
    }
    let position = args
        .iter()
        .position(|arg| arg == "agent-host" || arg == "terminal-host")?;
    if args.get(position + 1).map(String::as_str) != Some("run") {
        return None;
    }
    let value = |flag: &str| {
        args.iter()
            .position(|arg| arg == flag)
            .and_then(|index| args.get(index + 1))
    };
    if value("--daemon-id").map(String::as_str) != Some(daemon_id) {
        return None;
    }
    if args[position] == "terminal-host" {
        return Some(Role::TerminalHost);
    }
    Some(Role::AgentHost {
        slot: agent_host_slot(value("--endpoint-dir").map(Path::new)),
    })
}

/// `agent_cli` for an agent CLI, `other` otherwise.
fn descendant_role(name: &str, args: &[String]) -> &'static str {
    let executable = args.first().map(String::as_str).unwrap_or(name);
    let normalized = executable.replace('\\', "/");
    if [file_stem(name), file_stem(executable)]
        .into_iter()
        .any(|candidate| AGENT_CLIS.contains(&candidate))
    {
        return "agent_cli";
    }
    // Claude Code's native installation runs `~/.local/share/claude/versions/<version>`.
    if normalized.contains("/claude/versions/") {
        return "agent_cli";
    }
    if (SCRIPT_RUNTIMES.contains(&file_stem(name))
        || SCRIPT_RUNTIMES.contains(&file_stem(executable)))
        && let Some(script) = args.iter().skip(1).find(|arg| !arg.starts_with('-'))
    {
        let script = script.replace('\\', "/");
        let stem = file_stem(&script);
        let stem = [".js", ".mjs", ".cjs"]
            .iter()
            .find_map(|extension| stem.strip_suffix(extension))
            .unwrap_or(stem);
        if AGENT_CLIS.contains(&stem)
            || AGENT_CLI_PACKAGES
                .iter()
                .any(|package| script.contains(package))
        {
            return "agent_cli";
        }
    }
    "other"
}

struct Candidate {
    pid: u32,
    parent: Option<u32>,
    name: String,
    args: Vec<String>,
}

impl From<ProcessView<'_>> for Candidate {
    fn from(view: ProcessView<'_>) -> Self {
        Self {
            pid: view.pid,
            parent: view.parent,
            name: view.name.to_string_lossy().into_owned(),
            args: strings(view.args),
        }
    }
}

fn select_processes<'a>(
    processes: impl Iterator<Item = ProcessView<'a>>,
    daemon: u32,
    daemon_id: &str,
) -> Vec<SelectedProcess> {
    let processes = processes.map(Candidate::from).collect::<Vec<_>>();
    select(&processes, daemon, daemon_id)
}

fn select(processes: &[Candidate], daemon: u32, daemon_id: &str) -> Vec<SelectedProcess> {
    let role = |role: &'static str| KeyValue::new("stoa.process.role", role);
    let mut selected = Vec::new();
    // Roots whose descendants are reported, with the attributes those descendants inherit.
    let mut roots: Vec<(u32, Vec<KeyValue>)> = Vec::new();
    let mut hosts = HashSet::new();
    if processes.iter().any(|process| process.pid == daemon) {
        selected.push(SelectedProcess::stoa(daemon, vec![role("daemon")]));
        roots.push((
            daemon,
            vec![KeyValue::new("stoa.process.parent_role", "daemon")],
        ));
    }
    for process in processes.iter().filter(|process| process.pid != daemon) {
        match host_role(process, daemon_id) {
            Some(Role::AgentHost { slot }) => {
                hosts.insert(process.pid);
                let slot = slot.map(|slot| KeyValue::new("stoa.agent_host.slot", slot));
                let mut attributes = vec![role("agent_host")];
                attributes.extend(slot.clone());
                selected.push(SelectedProcess::stoa(process.pid, attributes));
                let mut inherited = vec![KeyValue::new("stoa.process.parent_role", "agent_host")];
                inherited.extend(slot);
                roots.push((process.pid, inherited));
            }
            Some(Role::TerminalHost) => {
                hosts.insert(process.pid);
                selected.push(SelectedProcess::stoa(
                    process.pid,
                    vec![role("terminal_host")],
                ));
            }
            None => {}
        }
    }
    let mut children: HashMap<u32, Vec<&Candidate>> = HashMap::new();
    for process in processes {
        if let Some(parent) = process.parent {
            children.entry(parent).or_default().push(process);
        }
    }
    let mut seen: HashSet<u32> = roots.iter().map(|(pid, _)| *pid).collect();
    for (root, inherited) in &roots {
        let mut queue = VecDeque::from([*root]);
        while let Some(pid) = queue.pop_front() {
            for child in children.get(&pid).map(Vec::as_slice).unwrap_or_default() {
                // A development Daemon's Hosts are its children: each is reported as itself, and
                // a Terminal Host's shells not at all.
                if hosts.contains(&child.pid) || !seen.insert(child.pid) {
                    continue;
                }
                let mut attributes = vec![role(descendant_role(&child.name, &child.args))];
                attributes.extend(inherited.iter().cloned());
                selected.push(SelectedProcess::external(child.pid, attributes));
                queue.push_back(child.pid);
            }
        }
    }
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(pid: u32, parent: u32, name: &str, args: &[&str]) -> Candidate {
        Candidate {
            pid,
            parent: Some(parent),
            name: name.into(),
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        }
    }

    fn attribute(attributes: &[KeyValue], key: &str) -> Option<String> {
        attributes
            .iter()
            .find(|value| value.key.as_str() == key)
            .map(|value| value.value.to_string())
    }

    fn metric_attributes(processes: &[Candidate], daemon_id: &str) -> HashMap<u32, Vec<KeyValue>> {
        select(processes, 10, daemon_id)
            .into_iter()
            .map(|selection| {
                let pid = selection.pid;
                let name = &processes
                    .iter()
                    .find(|process| process.pid == pid)
                    .unwrap()
                    .name;
                (pid, selection.metric_attributes(std::ffi::OsStr::new(name)))
            })
            .collect()
    }

    #[test]
    fn processes_are_selected_by_role_and_host() {
        let id = "01a195a9-aa73-7e90-9045-22f817ed5289";
        let state = "/Users/u/Library/Application Support/Stoa/state";
        let processes = vec![
            process(10, 1, "stoa", &["stoa", "daemon", "run"]),
            process(
                12,
                10,
                "2.1.325",
                &["/Users/u/.local/bin/claude", "--verbose"],
            ),
            process(13, 10, "git", &["git", "status"]),
            process(
                24,
                22,
                "sensitive-command",
                &[
                    "/Users/u/sensitive-command",
                    "agent-host",
                    "run",
                    "--daemon-id",
                    id,
                    "--private-arg",
                ],
            ),
            process(
                20,
                1,
                "stoa-agent-host",
                &[
                    "stoa-agent-host",
                    "agent-host",
                    "run",
                    "--state-dir",
                    state,
                    "--daemon-id",
                    id,
                ],
            ),
            process(22, 20, "codex", &["/opt/homebrew/bin/codex", "app-server"]),
            process(
                23,
                20,
                "node",
                &[
                    "node",
                    "/usr/lib/node_modules/@google/gemini-cli/dist/index.js",
                ],
            ),
            process(
                30,
                1,
                "stoa-agent-host",
                &[
                    "stoa-agent-host",
                    "agent-host",
                    "run",
                    "--state-dir",
                    state,
                    "--endpoint-dir",
                    &format!("{state}/agent-host-secondary"),
                    "--daemon-id",
                    id,
                ],
            ),
            process(
                40,
                1,
                "stoa-terminal-host",
                &[
                    "stoa-terminal-host",
                    "terminal-host",
                    "run",
                    "--state-dir",
                    state,
                    "--daemon-id",
                    id,
                ],
            ),
            process(41, 40, "zsh", &["-zsh"]),
            // Another Daemon's Agent Host.
            process(
                50,
                1,
                "stoa-agent-host",
                &[
                    "stoa",
                    "agent-host",
                    "run",
                    "--state-dir",
                    "/tmp/other",
                    "--daemon-id",
                    "other",
                ],
            ),
        ];
        let selected = metric_attributes(&processes, id);
        let role = |pid| attribute(&selected[&pid], "stoa.process.role").unwrap();
        assert_eq!(role(10), "daemon");
        assert_eq!(role(12), "agent_cli");
        assert_eq!(
            attribute(&selected[&12], "stoa.process.parent_role").unwrap(),
            "daemon"
        );
        assert_eq!(role(13), "other");
        assert_eq!(role(20), "agent_host");
        assert_eq!(
            attribute(&selected[&20], "stoa.agent_host.slot").unwrap(),
            "0"
        );
        assert_eq!(role(22), "agent_cli");
        assert_eq!(
            attribute(&selected[&22], "stoa.process.parent_role").unwrap(),
            "agent_host"
        );
        assert_eq!(
            attribute(&selected[&22], "stoa.agent_host.slot").unwrap(),
            "0"
        );
        assert_eq!(
            attribute(&selected[&30], "stoa.agent_host.slot").unwrap(),
            "1"
        );
        assert_eq!(role(40), "terminal_host");
        for pid in [10, 20, 30, 40] {
            assert!(attribute(&selected[&pid], "process.executable.name").is_some());
        }
        for pid in [12, 13, 22, 23, 24] {
            assert!(attribute(&selected[&pid], "process.executable.name").is_none());
            assert!(attribute(&selected[&pid], "stoa.agent_cli.name").is_none());
        }
        let metrics = format!("{selected:?}");
        for private in [
            "codex",
            "gemini",
            "/Users/u/",
            "sensitive-command",
            "--private-arg",
        ] {
            assert!(
                !metrics.contains(private),
                "{private} leaked to process metrics"
            );
        }
        assert!(!selected.contains_key(&41));
        assert!(!selected.contains_key(&50));
        assert_eq!(selected.len(), 9);
    }

    #[test]
    fn a_development_daemons_hosts_are_reported_as_hosts_without_terminal_shells() {
        let id = "019c0000-0000-7000-8000-000000000000";
        let processes = vec![
            process(10, 1, "stoa", &["stoa", "daemon", "dev"]),
            process(
                20,
                10,
                "stoa",
                &[
                    "stoa",
                    "agent-host",
                    "run",
                    "--state-dir",
                    "/r/state",
                    "--endpoint-dir",
                    "/r/state/agent-host-2",
                    "--daemon-id",
                    id,
                ],
            ),
            process(
                30,
                10,
                "stoa",
                &[
                    "stoa",
                    "terminal-host",
                    "run",
                    "--state-dir",
                    "/r/state",
                    "--daemon-id",
                    id,
                ],
            ),
            process(31, 30, "bash", &["bash"]),
            process(32, 31, "claude", &["claude"]),
        ];
        let selected = metric_attributes(&processes, id);
        assert_eq!(
            attribute(&selected[&20], "stoa.process.role").unwrap(),
            "agent_host"
        );
        assert_eq!(
            attribute(&selected[&20], "stoa.agent_host.slot").unwrap(),
            "2"
        );
        assert_eq!(
            attribute(&selected[&30], "stoa.process.role").unwrap(),
            "terminal_host"
        );
        assert_eq!(selected.len(), 3);
    }

    #[test]
    fn events_are_built_without_an_exporter() {
        let pane_id = PaneId::new();
        error(ErrorKind::CheckpointWrite, Some(pane_id)).emit();
        timing("daemon.terminal_ensure", Duration::from_millis(12), true)
            .attr("backend", "hosted")
            .emit();
    }
}
