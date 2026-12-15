# Daemon and Hosts

Each Host computer has one `stoa` binary, run as the user who installed it. The same binary runs as
the Daemon, the Agent Host and the Terminal Host. The Daemon owns the Server connection and local
durable state. Work that must keep holding processes and session transports belongs to the two
Hosts, whose lifetimes are independent of the Daemon's, so restarting or upgrading only the Daemon
keeps running agent turns and shells alive. How agents are interpreted and shown is in
[Agent Pane](agent-pane.md); Terminals are in [Terminal](terminal.md).

## Roles and connections

The Daemon opens only outbound connections to the Server. Every connection uses the Daemon
credential as a bearer token and carries the `runtimeId` created at process start in its query.

| Connection | Path | Purpose |
| --- | --- | --- |
| Control | `/ws/daemon/{daemonId}` | Hello and Ready, heartbeats, inventory reconciliation, runtime commands, maintenance |
| Terminal relay | `/ws/daemon/{daemonId}/terminal` | Terminal binary frames |
| Agent relay | `/ws/daemon/{daemonId}/agent` | Agent messages ([Agent transport](agent-transport.md)) |
| Port tunnel | `/ws/daemon/{daemonId}/browser` | Loopback TCP bytes for [Host web preview](host-preview.md) |
| Download | `/ws/daemon/{daemonId}/downloads/{requestId}` | One file transfer per request ([file downloads](file-downloads.md)) |

Control and the data relays are separate sockets, so a burst of Terminal output never delays
heartbeats or lifecycle commands, and each relay reconnects on its own. Messages and capabilities
follow the [Control protocol](control-protocol.md).

Local endpoints:

- The CLI control socket: Unix `state/control.sock` (mode `0600`), Windows
  `\\.\pipe\stoa-control-{daemonId}`.
- Terminal IPC and loopback (`127.0.0.1:57324`), and Agent direct (`127.0.0.1:57325`).

`claude`, `codex` and `agy` typed in a Stoa Terminal ([Agent Pane](agent-pane.md#agent-commands-in-the-terminal))
and `stoa git` send `STOA_PANE_ID` and the current directory over the control socket; `stoa git` fails
outside Stoa. `stoa agent list` and `info`, `stoa pane` and `stoa job` use the same socket or named
pipe from anywhere to inspect and drive the local Host's Agent Panes and jobs ([Host jobs](jobs.md)).
The Daemon identifies the calling Pane by matching the connection's OS peer PID (macOS
`LOCAL_PEERPID`, Linux `SO_PEERCRED`, Windows `GetNamedPipeClientProcessId`) and its ancestors
against the per-session descendant PIDs the Agent Host reports; `STOA_PANE_ID` is only a secondary
check inside a Stoa Terminal.

So that the local CLI survives a Daemon restart or upgrade:

- For 12 seconds after start (the initial `ReconcileStoredState` grace), the Daemon holds requests
  aimed at Panes, and briefly waits for Panes in `Recovering` to settle.
- On `SIGINT` or `SIGTERM` it answers waiting `pane wait` connections with `daemon_restarting` and
  gives in-flight requests up to 2 seconds before exiting.
- The CLI reconnects through transient connection errors and `daemon_restarting` with an internal
  backoff: `pane wait` for up to 30 seconds in a row while keeping its own `--timeout`; reads,
  idempotent requests and `pane send` (deduplicated by `agent_operation_receipts`) for up to 20
  seconds.
- `pane send --wait` and `pane open --wait` separate sending or opening from waiting, so a restart
  during the wait never sends a prompt twice.

## Host encryption keys

When it first prepares keys, the Daemon writes the Host identity secret key and the data key
generations to `host-keys.json`, with the same permissions as the credential; `stoa daemon uninstall
--purge` removes it. If the file disappears on a Host whose identity the Server has registered, the
Daemon reports `keysMissing`. `stoa daemon pair` prints a link whose invitation secret is in the
fragment and keeps the confirmation key on the Host ([E2E design](e2e.md)).

`stoa daemon reset-keys` first records new keys and a request ID in `key-reset.json`. Once a
remembered device approves, the Server clears the Host's state and the Daemon continues with the new
keys; the Host's agent sessions and files stay. A request left pending is checked again with the
same ID at the next start ([key rotation and reset](authentication.md#host-key-rotation-and-reset)).

## Processes and lifetimes

| Process | Command | Owns |
| --- | --- | --- |
| Daemon | `stoa daemon run --config <path>` | Server connection, Pane inventory reconciliation, agent provider protocol interpretation, records, registry and idle timers (`agent_runtime`), notification and navigation projections, Terminal VT state, SQLite, local endpoints |
| Agent Host | `stoa agent-host run --state-dir <state> [--endpoint-dir <dir>] --daemon-id <id>` | A thin process host: agent CLI subprocesses, stdio pipes, raw frame sequence and replay, temporary settings and hook files, ACP child terminals (`agent_host/{server,wire,acp_terminals}`) |
| Terminal Host | `stoa terminal-host run --state-dir <state> --daemon-id <id>` | PTY/ConPTY masters, shell children, raw output sequence and replay |

- The Hosts have no SQLite, no Web or API client and no Pane UI state. The Agent Host reads the
  Daemon's config and credential only for [telemetry](#telemetry) export.
- The Hosts run from copies of the Daemon binary, `state/agent-host/stoa-agent-host` and
  `state/terminal-host/stoa-terminal-host`, so replacing the Daemon binary leaves running Hosts
  untouched. On macOS each copy sits inside a `Stoa Daemon.app` in its own directory
  (`Contents/MacOS/`), and the Daemon service runs `state/daemon-service/Stoa Daemon.app`
  ([macOS permissions](#macos-permissions)).
- The Daemon keeps up to four Agent Host slots (`config::AGENT_HOST_SLOTS`). Slot 0 is the copy
  above and listens in `state/`. Slot 1 uses `state/agent-host-secondary/` and slots 2 and 3
  `state/agent-host-<n>/`, each with its own `stoa-agent-host` copy (on macOS that directory's
  `Stoa Daemon.app`), listening in that directory through `--endpoint-dir`. All slots share the
  provider settings in `state/agent-providers`. New sessions start in the slot that runs the
  Daemon's generation; an older Host in another slot ends once its last Pane leaves
  ([Agent Host handover](#agent-host-handover)).
- For replay, the Agent Host keeps each Pane's raw frames up to 32,768 frames and 16 MiB, always
  keeping the most recent 2,048 (the live stream's capacity) whatever their size. Frames after the
  last completed turn are kept beyond those limits up to 64 MiB.
- The Daemon (`agent_runtime`) interprets the provider protocols (Codex app-server, Claude Code
  stream-json, ACP JSON-RPC) and itself handles conversation history, the provider registry and
  catalog, title generation, file search and edits, Git checkout state, session lists, Claude
  conversation forks and settings.

Host IPC uses Unix sockets `state/agent-host.sock` (other Agent Host slots use `agent-host.sock` in
their own directory) and `state/terminal-host.sock`, mode `0600`, and on Windows the named pipes
`\\.\pipe\stoa-agent-host-{daemonId}` (other slots `\\.\pipe\stoa-agent-host-secondary-{daemonId}`
and `\\.\pipe\stoa-agent-host-<n>-{daemonId}`) and `\\.\pipe\stoa-terminal-host-{daemonId}`, which
refuse remote clients. A Windows Host creates the next pipe instance only after a client takes the
current one, so a Daemon connecting in between gets `ERROR_PIPE_BUSY` and waits up to 1 second for
the next instance.

Each message is a 4-byte big-endian length and JSON. A connection starts with `Hello { protocol: 1 }`
and the Host answers with a Welcome carrying its build version and generation.

When the Agent Host refuses a request (`Error`) or ends a child itself (`RawEvent::Exit`), it gives
the reason as a `HostErrorCode` (`code`, `reason`), and the Daemon words that code in the language of
whoever sees it. The accompanying `message` or `error` is the Host's own sentence, which stands for
a code the Daemon does not know and is all there is for a refusal without one.

A child that fails is reported in its own words: every `RawEvent::Exit` also carries the last
2 KiB of what the child wrote to stderr (`stderr`), so an agent CLI that refuses to start, such as
Claude Code asked to resume a session that runs in the background, shows the same reason it would
print in a terminal. Requests waiting on the child when it exits, writes that failed because it
was gone, and requests made after it ended fail with that reason. Without stderr, its
exit code or signal says how it ended. A child that exits with code 0 is named by the Daemon as
having ended, whatever it wrote to stderr on the way. The Host reads stderr as bytes until the child
exits and stops waiting 250 ms later, since a process the agent left behind can keep it open.

The thin Agent Host runs Codex's app-server, Claude Code's stream-json and ACP's JSON-RPC CLIs over
stdio, keeps their raw frames in the replay buffer and passes them to the Daemon, whose
`agent_runtime` turns them into the Pane wire.

- Codex and ACP send events and RPC responses on the same stdout. The Host keeps reading stdout
  while an event handler waits for an RPC response; events that arrive meanwhile wait in memory in
  arrival order. ACP's prompt completion response is processed in the same order, after that turn's
  events.
- To stop an agent process the Host closes stdin and waits for a grace period (4 seconds for Claude
  Code, 2 seconds otherwise). If the process remains, Unix sends `SIGTERM` to its process group and
  `SIGKILL` 2 seconds later; Windows ends the process tree. Claude Code does not exit when stdin
  closes while a background command runs, and runs that command in its own session where a group
  `SIGKILL` would not reach it; on `SIGTERM` it cleans the command up as when its CLI is quit.
- At start the Daemon starts the registered Host services through the service manager and waits up
  to 5 seconds for their endpoints. If that fails the Daemon start fails and the service manager
  restarts it. The Daemon never launches a registered Host as its own child; only a manual run with
  no registered services starts Hosts as detached children.
- The Daemon opens a raw frame stream per agent process with `StreamRaw { after }`. The Host sends
  the frames it kept after `after`, each with the time the Host recorded it, and continues live. If
  live delivery falls behind on the Host side, the Host closes the stream and the Daemon reopens it
  from its last sequence.
- After applying the Server inventory, the Daemon closes Host sessions of Panes missing from it
  (Agent `List` and `Close`, Terminal `Reconcile`), which ends their event streams. A suspicious
  inventory closes nothing ([reconcile protection](#reconcile-protection)).

### Reconcile protection

Only the Server inventory can prove a Pane is gone, so the Daemon closes runtimes it does not list.
It therefore holds on to runtimes, instead of closing them, when an inventory looks wrong. Terminal
and Agent inventories are judged separately:

- An inventory from a database older than one this Daemon has seen. The Server's change sequence
  (`inventorySequence`) only grows, so a smaller value than before means an older database answered,
  as after restoring a backup.
- An inventory that names none of the runtimes the Daemon knows, when it knows two or more: the
  shape of an empty or wrongly filtered list. Known Terminal runtimes are the running PTYs the
  Terminal Host reports; with a Terminal Host that cannot list them, attached Terminals and
  Terminals with a checkpoint whose working directory the Host reported count. Known Agent runtimes
  are running agents and Agent Host sessions, excluding drafts and Panes just published. Agents with
  only a stored runtime preference do not count: a Pane closed before it ran keeps its row, and
  leaving it out of an inventory ends nothing.

Runtimes such an inventory leaves out keep running and are recorded in `reconcile_held`. Later
inventories keep holding them; a held runtime is released when its Pane reappears in an inventory.
The Terminal Host reports its running PTYs, so Terminals that have meanwhile ended (after a
restart, say) are released at the next reconcile.

`stoa daemon status` shows how many runtimes are held and `stoa daemon reconcile` lists them with
their reasons. `stoa daemon reconcile --accept` marks the next Terminal and Agent inventory to be
accepted without the checks, counting sequences again from it, and restarts only the Daemon; held
runtimes that inventory leaves out are then closed. If the Server database must be rolled back, do
that before accepting. If the guard cannot read its own state, it keeps every runtime an inventory
leaves out.

When the Terminal Host closes a Terminal because of the inventory, its checkpoint is deleted, since a
leftover checkpoint would make a closed Terminal count as known.

## Compatibility and replacement

Hosts are not compared by the Daemon's SemVer. Each Host announces its behavior generation in its
Welcome, and the Daemon binary knows the generations it carries (`agent_host::GENERATION`,
`terminal_host::GENERATION`). A change to Host-side behavior raises that Host's generation in the
same change. The build version is for display and diagnostics only.

`apps/daemon/host-fingerprints.json` records, per Host, the generation and a hash of the input files
that define its behavior. The `host_fingerprint` test in `cargo test -p stoa-daemon` fails, naming
the changed files, when the inputs change but the generation does not. Raise the generation if
behavior changed; for a verified refactor that changes no behavior, record again without raising it:

```sh
STOA_RECORD_HOST_FINGERPRINTS=1 cargo test -p stoa-daemon --lib host_fingerprint
```

The inputs are only what the Host process runs or embeds, although the Host binary is a copy of the
Daemon's:

- Agent Host: the thin process host `agent_host/{server,wire,acp_terminals}`, `native_stdio`,
  `local_wire`, `process` and `error`. Provider protocol interpretation, records, registry and
  settings live in the Daemon (`agent_runtime`), so ordinary Agent features do not change the Agent
  Host generation.
- Terminal Host: `terminal_host`'s `server`, `wire` and `workloads`, `resources`, `local_wire`,
  `process`, `error` and `TERMINAL_COMMAND_MAX_CHARS`.

Left out are `main.rs` (it only hands Host commands to `run` and changes often with the Daemon CLI),
the Daemon-side `client`, and each Rust file's trailing `#[cfg(test)] mod tests`. `bun.lock` and
`Cargo.lock` are left out too, since they change with Web, native and Server dependencies. A
runtime's direct dependency versions enter through `package.json`, but a lockfile change that only
moves transitive dependencies or Rust crates the Hosts use (tokio, portable-pty and others) is not
flagged by the test; judge the generation yourself. Inputs are read from the source tree, not Git,
with line endings normalized to LF, so source archives and every OS give the same values.

- The Daemon keeps using an Agent Host of `agent_host::COMPATIBLE_GENERATION` or newer, even below
  its own generation, while that Host still has Panes. Those Panes stay connected and working; the
  new Host behavior applies once they move to a new Host.
- The Daemon does not connect to an Agent Host below `COMPATIBLE_GENERATION`. Panes that Host holds
  stay in `agent_host_update_required` ("The Agent Host needs an update…") without blocking Daemon
  readiness or an upgrade, and move to a new Host when the user replaces the Agent Hosts with
  `stoa daemon restart --agent-hosts` or closes them. Raise this value only when the Host wire
  changes or the Daemon needs a new Host feature it cannot do without.
- The Daemon uses a Terminal Host of `terminal_host::COMPATIBLE_GENERATION` or newer. An older one
  keeps its PTYs but serves nothing until `stoa daemon restart --terminal-host` replaces it, which
  ends them; it is still reported and does not hold back readiness or an upgrade. Foreground commands are queried only when the Welcome says the
  platform reports them. Raise this value only when the Daemon can no longer speak to older Hosts.
- The Daemon reports each Host's version, generation, target generation and replacement mode
  (`current`, `automatic`, `deferred`, `unknown`) in its Hello, and the Server exposes them at
  `/api/versions`. The reported Agent Host is the one in the slot where new sessions start. For each
  Host the Daemon also reports the lowest generation it still uses (`compatibleGeneration`),
  and for an `automatic` Agent Host why it keeps an older Host (`waiting`). It reports again with
  `HostVersions` whenever these values or the slot for new sessions change.
- An ordinary Daemon upgrade or Daemon-only restart never replaces the Hosts.

### Agent Host handover

A Daemon installed as a service moves the Agent Host to a new generation without interrupting work
and without restarting itself (`host_upgrade`, `agent::handover`).

1. The Daemon checks every slot's generation at start, every 30 seconds, and 200 ms (debounced)
   after a Pane closes, a process is released (`processReleased`), a turn completes or a single Pane
   is replaced. If a slot runs the Daemon's generation, new sessions start there.
2. Otherwise it starts a new Host in a slot without Panes (no running Host, or a Host with no
   sessions).
   - A Host whose endpoint is open but does not answer may hold Panes, so its slot is not treated as
     empty. Only a slot whose Host itself reports no sessions is restarted or removed.
   - Slots 0 and 1 are used first; slots 2 and 3 only while both hold an older Host's Panes. So
     several overlapping generations still move on without the user closing Panes.
   - The current stable binary is written to a new file and renamed into place, and only that slot's
     service is (re)started. Slots from 1 up register their service on first use. On Windows the
     slot's Task is stopped, the GUI copy it runs is replaced once the ended process lets go of it
     (up to 10 seconds), and the Task is started.
   - On macOS a signed bundle is built beside the old one and renamed into place, and the slot's
     launchd job is rewritten to run it; if launchd holds the job with another program, it is booted
     out and bootstrapped again. The previous bundle stays as `Stoa Daemon.previous`.
   - Only Hosts without Panes are restarted, so no agent ends. An agent runtime closes its session
     and exits when its Host ends and stdin closes.
   - The Daemon waits 30 seconds for the new generation. On failure it restores the previous binary
     (on macOS, points the job back at the previous bundle) and tries again 30 minutes later. On
     success the previous bundle is deleted.
   - If every slot holds an older Host's Panes, new sessions start on the newest Host the Daemon can
     use until a slot frees up.
3. Panes on a compatible older Host move to the new Host in three ways:
   - **After idle release (draining).** Sessions in a compatible older slot are marked `draining`,
     which shortens the idle wait before their process is released from 1 hour to **3 minutes**
     (Codex, resumable ACP agents, and Claude sessions that received no message from another
     session). When the Host reports the process down (`activity` with `processRunning == false`),
     the Pane moves at once. A Claude session that received messages from another session
     (`sawPeer`), whose idle wait is otherwise six times as long, gets a **warm handover** after 5
     quiet minutes: the process is briefly stopped, moved to the new Host and started again.
   - **Just-in-time handover.** When the user sends `send`, `prepare` or a settings `protocol`
     request to a Pane on a compatible older Host, and the Pane is idle and safe to move, the Pane
     first moves to the new Host (warm) and the request runs there.
   - **Forced single-Pane move (`ForceMoveAgentPane`).** When the user confirms replacing just that
     Pane from the older-Host indicator in its header, and a new Host is ready in a free slot, only
     that Pane's running turn is interrupted and the Pane moves, without affecting other Agent Panes
     or Terminals.

   These Panes do not move automatically:
   - Panes of agents that cannot reopen sessions; they stay on the older Host until closed.
   - Subagent Panes, which read their parent: they move with the parent and keep their IDs.
   - Panes with a running or recovering turn, a pending approval or question, a conversation rewound
     and waiting for the next prompt, subagents or background work, or that the Host says are busy.
     None of this should exist once the process is down, but it is checked anyway.
   - Panes that have not caught up with the Host replay.
   - Panes whose working directory is gone: the new Host cannot open them, so they stay until the
     directory returns or the Pane closes.
4. Moving a Pane takes a per-Pane gate, so that Pane's calls and close wait; no input is dropped.
   - The Host reports process state only after the gate is taken. Every call that could start a
     process (input, using the composer, settings changes, rewind, fork) waits on the gate, so no
     process starts during the move. Messages from other sessions reach only a running process, so
     they behave the same before and after.
   - The older Host's session closes first and the new Host resumes the same native session with the
     Pane's settings, so one native session runs on only one Host.
   - The new Host opens the session without starting a process (`OpenThinSession`); the next input
     or composer use starts it. An ACP agent that must start a process to read history starts it to
     open the session and stops it right after.
   - On failure the Pane recovers as on a Daemon restart.
   - The moved session starts a new stream epoch; clients viewing it redraw it once.
5. An older Host whose last Pane has left ends.
   - Slots 0 and 1 restart the same way on the current binary and become the next generation's free
     slot.
   - Slots 2 and 3 unregister their service and delete their binary copy and directory. Free slots 2
     and 3 that take no new sessions are removed too.

Panes of agents other than Claude Code and Codex move when the Host reports them resumable
(`capabilities.supportsSessionPersistence`, or ACP `session/load` or resume support).

From a Host below `COMPATIBLE_GENERATION` the Daemon only reads the Pane list (`inventory`) and
closes sessions (`close`). Its Panes do not move automatically and wait in
`agent_host_update_required`. `stoa daemon restart --agent-hosts` replaces the Host, which also
restarts the Daemon, and the Panes come back through that start's recovery as the new Host opens
their stored native history. Waiting Panes are not retried periodically; they recover again only
when the replacement check sees fewer Panes held by an incompatible Host. When the user closes such a
Pane or it leaves the Server inventory, the Daemon closes the older Host's session, freeing the slot
for the new generation. Sessions the older Host does not hold keep recovering on a compatible Host.
The Terminal Host is unaffected.

While an older Host still has Panes, the Daemon reports the Agent Host as `automatic` with a
`waiting` reason:

- `openPanes`: Panes remain on a compatible older Host, with their count (`paneCount`) and since
  when it has been waiting.
- `incompatiblePanes`: Panes remain on a Host below `COMPATIBLE_GENERATION`, with the count of those
  that will not move automatically.
- `hostLimit`: every slot holds an older Host's Panes, leaving no room for a new Host.
- `preparing`: the Server inventory has not been applied yet.

Host settings show these with how to replace the Host ([version notices](version-notices.md)).
`stoa daemon status` lists each slot's Pane count from `inventory` and marks slots below the
compatible generation `(update required)`.

A running binary is never overwritten in place: macOS kills a process whose signed binary changed,
and Windows cannot replace a running executable. These Daemons do not replace the Agent Host
automatically and report `deferred`; restart all Hosts once work is done:

- A development Daemon, which hands over between its own child Hosts but reports `deferred`.
- A Daemon without an Agent Host service.

### Restarting the Terminal Host or all Hosts

Replacing the Terminal Host ends live shells, so it never happens automatically. Explicit Host
restarts come in three scopes:

- `stoa daemon restart --agent-hosts` (the app's `restartAgentHosts`): replaces and restarts every
  registered Agent Host slot and the Daemon on the current stable binary. The Terminal Host and live
  shells stay.
- `stoa daemon restart --terminal-host` (`restartTerminalHost`): replaces and restarts the Terminal
  Host and the Daemon only. Agent Hosts and running agent sessions stay.
- `stoa daemon restart --all-hosts` (`restartAllHosts`): replaces and restarts every registered Agent
  Host slot, the Terminal Host and the Daemon together.

Each command replaces and signs the target Host binaries with the current stable binary, then
restarts those Host services and the Daemon. macOS restarts the target Hosts from their bundles;
Windows stops the target Task, swaps its running copy and starts it. Replacing an Agent Host
interrupts provider turns and resumes conversations from their native sessions. Replacing the
Terminal Host ends PTY processes, and the Terminal screens and processes do not come back. The app
asks only after a destructive confirmation showing how many active Agents and Terminals are
affected.

A Daemon upgrade or Daemon-only restart first checks that both Hosts run under the service manager
(Linux `systemctl --user is-active`, macOS the PID in `launchctl print`, Windows the `Running` state
from `Get-ScheduledTask`; `schtasks` output is localized, so it is not used). If that cannot be
confirmed it refuses before touching the Daemon, since racing an orphan Host could lose sessions.

## Local persistent state

| Platform | Config and credential | State | Logs |
| --- | --- | --- | --- |
| macOS | `~/Library/Application Support/Stoa/` | `state/` in the same directory | `~/Library/Logs/Stoa/` |
| Linux | `$XDG_CONFIG_HOME/stoa/` (`~/.config/stoa/`) | `$XDG_STATE_HOME/stoa/` (`~/.local/state/stoa/`) | `logs/` under state |
| Windows | `%LOCALAPPDATA%\Stoa\config\` | `%LOCALAPPDATA%\Stoa\state\` | `logs\` under state |

- `config.json` holds only the Server URL (HTTPS except for localhost development) and the Daemon ID.
  The Host's title-generation settings live in state at `agent-providers/config.json`
  ([AI identity](ai-identity.md#title-settings)).
- `credential` is a separate file with mode `0600` or a Windows ACL for the current user only. No
  service definition or command argument contains it.
- The Daemon writes a daily rolling log (`daemon.*.log`, at most seven) in the log directory. Agent
  and Terminal Hosts run as services keep no stderr; the Agent Host's warnings survive only as
  [telemetry](#telemetry).
- State holds SQLite `stoa.db`, `attachments/`, `status.json`, `agent-recovery.json`, `update.lock`,
  `updates/`, `agent-providers/`, the Host binaries and the sockets.
- Files a user attaches to Agent messages go to `~/.stoa/uploads`, outside state, and the Daemon
  never deletes them ([attachments](agent-transport.md#attachments)).

### SQLite

The Daemon's SQLite is a Host-local auxiliary store, never the independent source of Workspaces,
Panes or conversations. Authority runs: the Server (Workspaces, Tabs, Panes and runtime binding
metadata), the provider's native session (conversation content), Terminal Host memory (running PTYs
and raw output), then the Daemon's SQLite.

| Table | Contents |
| --- | --- |
| `agent_runtime_preferences` | Per Pane: cwd, native session ID, the model, mode, thinking and feature settings the user chose there (as the session last reported them), unacknowledged Agent Host attention, the last completed, failed or interrupted outcome and its turn ID, the count of completed turns (`completedTurns`), and why it cannot resume (`recoveryBlock`) |
| `agent_operation_receipts` | Operation IDs of Agent commands and `stoa pane send`, with their pending, accepted or rejected result and refusal kind (`refusal`) |
| `agent_attachments`, `agent_attachment_owners` | Attachment metadata, stored paths and Pane ownership; uploads live in `~/.stoa/uploads/` ([attachments](agent-transport.md#attachments)) |
| `terminal_runtime_checkpoints` | Per Pane: PTY generation, last applied output sequence and VT snapshot (up to 256 KiB) |
| `conversation_texts` | Copies of each Agent session's user requests and final answers, used only by [search](search.md#agent-conversations) to find closed sessions too; 64 MiB in total |
| `conversation_backfills` | Closed sessions already read once from the agent's history for search, so they are not read again |
| `reconcile_guard`, `reconcile_held` | Per Terminal and Agent: the highest inventory sequence received and whether to accept the next inventory; held runtimes and why ([reconcile protection](#reconcile-protection)) |
| `cli_opened_panes` | Panes opened with `stoa pane open` and who opened them (the calling Pane ID or `external`), for `stoa pane close` ownership checks; deleted when the Pane closes |
| `preview_addresses`, `preview_cookies` | Per user, recent [Host web preview](host-preview.md) addresses (the latest 512 for 30 days) and the previewed web apps' HttpOnly sign-in cookies |
| `conversation_entries`, `conversation_current`, `conversation_agents` | Per person, the latest 50 conversations with the [Stoa assistant](conversation.md) (the latest 500 entries each), the current one, and each conversation's agent, model and reasoning level |
| `job_trigger_state`, `job_gate_state`, `job_hooks`, `job_runs`, `job_pane_anchors` | For `<config>/jobs/*.md` jobs: next run times, shell gate hashes and history, webhook IDs and secrets, run history and conversation Pane anchors ([Host jobs](jobs.md)) |
| `e2e_devices`, `e2e_invite_keys`, `e2e_share_keys`, `e2e_share_key_ends`, `e2e_notification_keys` | [End-to-end encryption](e2e.md) state: remembered devices and their encryption keys, invitation confirmation keys, share link keys and their ends, and per-installation notification keys |
| `e2e_maintenance_reports` | Sealed maintenance progress reports awaiting the Server's acknowledgement ([Server-initiated maintenance](#server-initiated-maintenance)) |

- A receipt is written as pending before any side effect. After a restart a pending receipt is never
  rerun; it answers with an unknown outcome. A completed receipt returns the same result to a retry
  with the same operation ID. Each Pane keeps its latest 4,096 receipts for up to 30 days.
- The last outcome stays until a new turn starts, so completion marks and notifications can be sent
  again after a restart. Reasoning, tool output, full Terminal streams, cwd and process handles are
  not stored.
- Once a Pane's close is confirmed, its rows are deleted along with sent image bytes no one else
  owns. `conversation_texts` belong to sessions, not Panes, and stay. Closing a preview Pane deletes
  its stored address; addresses left when a Host disconnected follow the retention limit. Uploaded
  attachments and their rows and ownership stay. The database and its WAL and SHM files have mode
  `0600`.

Migrations are sqlx embedded migrations in `apps/daemon/migrations/`, each run in a transaction at
Daemon start. `0001_release_baseline.sql` creates the whole schema and later changes add numbered migrations
after it. A binary skips migrations it does not know (`ignore_missing`), so an older binary
restored by a failed upgrade's rollback or a downgrade still starts on a database the newer release
migrated. In return, a migration may contain only changes the older binary can live with: a table or
column an older binary reads or writes is dropped only after a release that no longer uses it has
reached every Host. Editing an applied migration file makes the Daemon fail to start on a checksum
mismatch.

## Telemetry

The installed Daemon (`daemon run`, service `stoa-daemon`) and Agent Host (`agent-host run`, service
`stoa-agent-host`) send OpenTelemetry over OTLP/HTTP to
`{server_url}/api/daemons/{daemon_id}/otlp/v1/{traces|logs|metrics}` with
`Authorization: Bearer <credential>`, and the Server relays it to its collector
([Telemetry](../operations/telemetry.md)). Export runs on the SDK's background thread with a bounded
queue and drops data when the Server or collector is unreachable; it never blocks or fails work. A
command that ends normally waits up to 3 seconds to flush; one ended by a signal drops what was not
sent. The development Daemon (`daemon dev`), the Terminal Host and other commands do not export.

- Resource: `service.namespace=stoa`, `service.version`, `deployment.environment.name`,
  `vcs.ref.head.revision`, `stoa.daemon.id` and `host.name`. The Agent Host adds
  `stoa.agent_host.generation` and `stoa.agent_host.slot` (`0` without `--endpoint-dir`).
- Logs: `tracing` WARN and above become log records, INFO and above spans become traces; stderr and
  the rolling log are unchanged. The Agent Host exports its own warnings this way. The agent
  runtime's stderr (target `stoa_local::provider`) is not exported, since provider output can include
  conversation content; Hosts run as services do not keep it.
- Events: log records named `daemon.*` (EventName). Durations are `duration_ms`; failures are ERROR
  severity `daemon.error` (`kind`, plus `pane` for a Pane). Agent attach events use the attachment
  UUID as TraceId, joining the Web's and Server's attach events. Prompts, Agent output, Terminal
  bytes, paths and error text never go into attributes.
- Metrics (every 60 seconds): the Daemon reports `process.memory.usage`,
  `stoa.process.memory.footprint` (macOS) and `process.cpu.utilization` for itself
  (`stoa.process.role=daemon`), the Agent Hosts (`agent_host`, with slot) and Terminal Host
  (`terminal_host`) of the same `--daemon-id`, and the Daemon's and Agent Hosts' child processes:
  agent CLIs (`agent_cli`, `stoa.agent_cli.name`) and others (`other`). Children are attributed to
  their Host by `stoa.process.parent_role` (`daemon`, `agent_host`) and Agent Host slot. Shells of the
  Terminal Host and their children are not reported. The Agent Host reports
  `stoa.agent_host.sessions` and the events and bytes its sessions keep for replay
  (`stoa.agent_host.replay.events`, `stoa.agent_host.replay.bytes`).

The Agent Host reads the credential itself rather than receiving it from the Daemon. It finds the
config under `STOA_DAEMON_ROOT` (which the development Daemon passes to its Hosts) or the installed
location, and exports with that `credential` only when the config's state directory equals
`--state-dir` and its Daemon ID equals `--daemon-id`. Before installation, or when the config or
credential cannot be read, the Daemon and Agent Host quietly export nothing. The Agent Host reads the
credential once at start, so after re-registration changes it, export is refused until that Host
restarts.

## Connection state and Pane recovery

| Host state | Meaning |
| --- | --- |
| `online` | The Daemon processed the initial inventory and sent `Ready` |
| `reconnecting` | Control is connecting, or within the 15-second grace after a disconnect |
| `offline` | The grace ran out, or the Host went to sleep (a separate sleeping flag) |

- The Server publishes `online` only after sending the stored Terminal and Agent inventories and
  receiving `Ready`. Only Pane closes and inventory reconciliation are delivered before `Ready`. A
  control reconnect with the same `runtimeId` keeps `online` and holds back only runtime commands
  until the new connection's `Ready`.
- The Welcome sets the heartbeat interval (15 seconds). The Daemon sends `Heartbeat` on control and
  WebSocket Pings on the relays at that interval, so proxies' idle timeouts never cut quiet
  connections. The Daemon drops a connection after 45 seconds without receiving anything; the Server
  drops one after 45 seconds without a `Heartbeat`.
- Control handles Server messages one at a time, in order. The key work after `KeyRecipients`
  (membership, rotation and resealing, [end-to-end encryption](e2e.md#rotation)) can outlast those
  45 seconds. The cutoff of a removal (relays and Agent routes) completes first; during the rest
  the connection keeps itself alive: it sends heartbeats, answers Pings and ends on a close or the
  same 45-second silence, and it holds one copy of each message that arrives. Once the key work
  ends, the held messages are handled in order, with heartbeats between them, and only then do
  Agent routes take grants again, so a grant held since before a removal is refused. A failed key work ends the connection.
- Control reconnects every second for 15 seconds after a disconnect, then backs off exponentially to
  30 seconds. Relays back off from 1 to 10 seconds, but reconnect at once when control becomes
  `Ready`. A connection that lasted 30 seconds or more resets the backoff, so the few seconds of a
  Server replacement are not stretched by retry intervals.
- A macOS Daemon closes the relays just before the OS sleeps, sends `PowerState { sleeping: true }`
  and stops connecting until it wakes.

The Daemon applies the Agent inventory, marks the Panes to recover, and sends `Ready` independently
of individual session recovery. A client reopening an Agent Pane can attach straight away to its
session that is still alive in the Agent Host, while the Daemon recovers the remaining sessions one
by one in the background. Attach, recovery and close apply in order per Pane.

Recovery of a Pane:

- The Daemon first attaches to the Host's session. If the provider process is running, it connects
  even if the working directory or executable is gone; if the executable cannot be found to start a
  new process, it retries.
- If the working directory of a session without a process is gone, the session stays on the Host and
  the Pane is marked `unavailable`; when the directory returns, the Pane reconnects to the same
  session.
- Once the Host confirms there is no session, the Daemon checks the cwd recorded for the Pane (the
  local record or the recovery inventory's `cwd`) and resumes the stored native session ID. For
  Claude Code and Codex the resume uses the cwd the provider's session list gives, falling back to
  the Pane's; other agents use the Pane's cwd. Agents other than Claude also resume IDs missing from
  their list (conversations never sent). After recovery the new Pane's local record keeps the
  working directory. The Host answers every request it cannot serve, including attaching a Pane that
  has no session, with an error.
- A Pane whose native ID is not settled yet starts fresh in its locally stored cwd.
- A missing Codex rollout, a session whose working directory was deleted or never recorded, an ACP
  agent that cannot reopen sessions, and a resume refused by the runtime of an agent other than
  Claude Code or Codex make the Pane `unavailable` with the reason.
- The Daemon stores a reason only when it has confirmed that the working directory, Claude
  transcript or Codex rollout is missing, and logs the same absence once at INFO and as non-error
  telemetry. A transient failure while checking again keeps the record; it is cleared when the Pane
  returns. Working directories are checked every 5 seconds and recover automatically when they
  return; missing conversation history is checked again at the next Daemon start. A reason an agent
  gave is shown by the current Daemon, which tries to connect again at the next start. When the login
  shell environment cannot be read, recovery keeps trying even if no history is visible.
- Attach and resume failures are classified alike. A reason recovery cannot succeed is shown on the
  Pane while the Host keeps the session. A transient failure keeps the visible history, stays
  recovering and retries every 5 seconds; after three failures in a row with the same words, apart
  from numbers such as a time or a process ID, on the same responsive Host slot, the Pane shows a recovery problem and one non-error telemetry event is
  recorded. When the Host itself does not answer, recovery continues once the service restarts it.
- Whichever way a Pane comes back, its state is sent to the Server again. A Pane that is recovering
  or whose history could not be read refuses input.

`Ready.recoveryPending` is the number of Panes still recovering and is sent again when it changes.
Individual Pane recovery is not a condition of the Host being `online`. `status.json` (`connected`,
`localReady`, `recoveryPending`, version, build commit) and `agent-recovery.json` (per-Pane state,
no content) keep this state locally. Diagnosis and verification follow
[connection recovery](../operations/connection-recovery.md).

The Web shows Host state (Online, Reconnecting, Asleep in the Daemon switcher or Sleeping in the
Host list, Offline) as text and a colored dot. When a Pane's Host is not `online` and the Pane's own stream is
not alive either (or the Host is asleep), the Pane is overlaid with the state and an explanation and
sends no input. Terminal input is not queued. When the connection returns, Terminals attach again
from their last sequence and Agents receive an authoritative snapshot. Stoa never reruns an earlier
turn or a request whose result is unknown.

## Installation and per-user services

The Daemon and Hosts use the provider's user credentials, home and session files, so they run as
services of the installing user, never a system account. The `stoa daemon` commands are
`install --server <url> [--relink | --setup-code <code>]`, `status`,
`restart [--agent-hosts | --terminal-host | --all-hosts]`, `pair`, `reset-keys`,
`reconcile [--accept]`, `upgrade [--check] [--version <v>] [--allow-downgrade] [--json]`,
`uninstall [--purge]` and `dev`.

The first install runs `stoa daemon install --server <Server URL>` with the downloaded `stoa` binary.
On macOS and Linux, `./stoa daemon pair` in the same folder then makes the first device's invitation
link, to be opened on that device ([authentication](authentication.md#devices-and-invitations)). Run in a
terminal, it also draws the link as a QR code for a phone camera (or says only that the Server
address is too long to fit one). Binaries come per platform from the Server's
[release downloads](version-notices.md#release-downloads) (`macos-arm64`, `macos-x64`, `linux-arm64`,
`linux-x64`, `windows-x64`), with no repository access needed. The Web's start screen and Add Host
dialog show the platform commands for their Server:

```sh
curl -fL https://stoa.example.com/downloads/daemon/macos-arm64 | tar -xz && ./stoa daemon install --server https://stoa.example.com
./stoa daemon pair
```

Windows downloads with the `curl.exe` and `tar` built into Windows, in PowerShell. Each step runs only
if the previous one succeeded, so a failed download never runs a `stoa.exe` left from earlier. After
installing, `.\stoa.exe daemon pair` makes the first invitation link.

```powershell
curl.exe -fL https://stoa.example.com/downloads/daemon/windows-x64 -o stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { tar -xzf stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { .\stoa.exe daemon install --server https://stoa.example.com } }
```

The first Host of an empty Server that registers by approval (the default) needs the one-time
[setup code](authentication.md#setup-code) the Server printed to its log. `--setup-code <code>`
gives it; without it, an install run in a terminal explains where the code is and asks for it, again
after a wrong code, and an install without a terminal ends with that explanation. An empty answer
ends the install the same way. A relink never takes a code.

Any later Host of such a Server waits until it is approved from a device that already uses Stoa.
The install prints the approval link, whose fragment carries a secret made on this Host, draws it as
a QR code in a terminal, and asks for it to be opened on a computer or phone where Stoa is used,
checking the code it shows; it does not open a browser here. The approval pairs that device with the
Host ([approving a new Host](e2e.md#approving-a-new-host)): before starting the service the install
stores the pairing's confirmation key, and once the Daemon is ready it waits up to a minute for the
Daemon to enroll the approving device and prints **Host added; available on <device name>**. A
relink prints its approval link and opens it in this computer's browser, as before.

`install` prepares the stable path and the config and state directories and first checks for
conflicting shell entry points. Every local step that can fail comes next, before the Server is
asked for anything, so a Host is never approved that this computer then cannot run: it checks that
the service manager can run this user's services (on macOS a `gui/<uid>` launchd session, which an
SSH login without a desktop session lacks; on Linux a systemd user manager), copies the running
binary to the stable path and signs it, creates the Host binary copies if missing and installs the
shell command. On macOS it rebuilds the Daemon bundle from the stable binary and builds the bundles
of Agent Host slot 0 and the Terminal Host only if they are missing; an existing Terminal Host bundle
is re-signed as is with the current identity. Only then does it receive the Daemon ID and credential
from the Server ([Daemon registration](authentication.md#daemon-registration)), write the config and
credential, stop a running Daemon (Windows ends its Task to replace the service copy, so a relink
that is denied or expires leaves it running), register and start the per-user services, and wait
until `status.json` shows the
same Daemon ID, an update within 45 seconds, a running PID of the binary the service runs (on macOS
the Daemon bundle's executable, elsewhere the stable binary) and zero pending recoveries.

- If a new install fails to register its services or become ready, it removes the services it made.
- With a config and credential for the same Server already present, install repairs without
  approval: it updates the Daemon binary and service definitions and restarts the Daemon on the new
  binary, keeping running Hosts and sessions. An installation connected to another Server is refused.
  Given `--setup-code`, it first asks the Server whether it still accepts the saved credential, and
  registers afresh with the code when it does not, as for a first Host a newer setup code
  superseded before its Daemon connected.
  `--relink` replaces the credential with the approval of a remembered device that uses the existing
  Daemon ID's Host (within 10 minutes).
- On macOS, `~/.local/bin/stoa` points to `Stoa Daemon.app/Contents/MacOS/stoa`, the same file launchd
  runs; `~/Library/Application Support/Stoa/bin/stoa` is the copy used for installs and updates. If a
  user file or a link to another executable occupies the command path, install leaves it and reports
  the conflict. If `~/.local/bin` is not on `PATH`, it explains how to add it. On Linux,
  `~/.local/bin/stoa` is itself the stable binary.
- On Windows the stable binary is `%LOCALAPPDATA%\Stoa\bin\stoa.exe`. Install keeps the type and order
  of `HKCU\Environment\Path`, adds `bin` only once (ignoring case, slashes and trailing separators)
  and broadcasts `WM_SETTINGCHANGE`. Running Hosts and PTYs do not see the new `PATH`.

| Platform | Daemon | Agent Host | Terminal Host |
| --- | --- | --- | --- |
| Linux systemd user | `stoa-daemon.service` | `stoa-agent-host.service`, `stoa-agent-host-secondary.service`, `stoa-agent-host-<n>.service` | `stoa-terminal-host.service` |
| macOS LaunchAgent (`gui/<uid>`) | `<appId>.daemon` | `<appId>.agent-host`, `<appId>.agent-host-secondary`, `<appId>.agent-host-<n>` | `<appId>.terminal-host` |
| Windows Task Scheduler | `Stoa Daemon` | `Stoa ACP Agent Host`, `Stoa ACP Agent Host Secondary`, `Stoa ACP Agent Host <n>` | `Stoa Terminal Host` |

`<appId>` is the distribution's application identifier ([distribution config](../../distribution/README.md)).

- Service definitions use absolute binary paths, so they start regardless of the shell `PATH`.
  macOS jobs run the executable inside each bundle.
- Linux units use `Restart=on-failure`, `RestartSec=3`, `TimeoutStopSec=15` and `LimitNOFILE=4096`,
  and the Daemon unit starts after both Host units. Install tries `loginctl enable-linger` and, if
  that fails, warns that the services may run only while the user is logged in. Without a systemd
  user manager, install fails and only a manual `stoa daemon run` is possible.
- macOS plists use `RunAtLoad`, `KeepAlive` that restarts only on failure, and 4,096 open files.
  Install and upgrade rewrite every plist but bootstrap only Host jobs that are not registered, and
  boot out and bootstrap the Daemon job again; the Daemon starts through the new registration's
  `RunAtLoad`. launchd does not reread a registered job's plist: `kickstart -k`, restarts after a
  failure and the Daemon's `kickstart` at start run the program read at registration, and a changed
  plist takes effect at the next bootstrap (login, reboot, restarting all Hosts). Running Host jobs
  are therefore untouched by install and upgrade, and the file a registered job runs is never
  deleted until that job is registered again (launchd would fail to start it with `EX_CONFIG`).
- Windows Tasks run at the current user's logon with an interactive token and least privilege,
  without a time limit, restarting every minute after failure and not stopped by battery conditions.
  They do not run while the user is logged out. Triggers and principals name `USERDOMAIN\USERNAME`
  explicitly, since a logon trigger without a user cannot be registered again without elevation and
  the updater would fail.
- Windows Tasks run a copy whose PE subsystem is changed to GUI (`state/daemon-service/stoa.exe`; for
  Hosts, `service/` next to their binary), so no console window appears. The copy is rewritten only
  when the original changes. Task definitions are `task.xml`, `agent-task.xml`, `terminal-task.xml`
  and per slot `<slot directory>-task.xml` in the config directory. Children of a GUI process have no
  console to share, so every child process in the Daemon crate is made by `crate::process`, which
  adds `CREATE_NO_WINDOW` when there is no visible console; `apps/daemon/clippy.toml` rejects other
  uses of `Command::new` and `creation_flags`.
- On install, repair and upgrade the macOS stable binary is signed locally with the identifier
  `<appId>.daemon` by the "Stoa Local Code Signing" identity. Host bundles are signed as in
  [macOS permissions](#macos-permissions). An install fails when that signing fails, and when macOS
  refused the login keychain (`errSecInternalComponent`, as with a locked keychain over SSH) it says
  to run the install in Terminal on the Mac or unlock the keychain first.

Services do not inherit the user's shell setup. On Unix the Agent Host and the Daemon's agent runtime
run the user's default shell as an interactive login shell (`-i -l -c`) and read its whole exported
environment (`env -0`). `PATH` puts that order first and appends the service `PATH` (dropping
relative and duplicate entries). The runtime runs with this environment, and so do agents started
from the Stoa UI. The shell's own `PWD`, `OLDPWD` and `SHLVL` and the terminal's and Stoa's variables
(`TERM`, `COLORTERM`, `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `TERM_SESSION_ID`, `_`, `STOA_*`) are not
passed on. Only the development Daemon's `STOA_DAEMON_ROOT` is kept, so `stoa` commands in its agents
reach the development Daemon rather than the installed one; an installed Daemon has no such
variable. If the shell takes more than 5 seconds, prints more than 64 KiB or fails, the inherited
environment and `PATH` are used with a warning. The result is cached and re-read when the Host's
agent list is refreshed. The Agent Host also re-reads it when opening a session and passes it to the
runtime, reusing a result read within 10 seconds and keeping the previous environment if this read
fails. Windows uses the inherited environment and `PATH` as they are.

An agent opened by `claude`, `codex` or `agy` typed in a Stoa Terminal runs with the environment of
the shell that typed it. The CLI sends the Daemon that environment minus the terminal's and Stoa's
variables (the list above, keeping `PWD`, `OLDPWD` and `SHLVL`) and minus the agent command directory
on `PATH` ([Terminal](terminal.md#pty-lifetime)), and the Agent Host's runtime switches that agent's
environment to it. It may hold secrets, so it stays in memory only, never on disk, the Server,
telemetry or logs. A session continued after the Host restarts uses a freshly read login shell
environment, as resuming from a new terminal shell would.

When a Pane moves from a compatible older Agent Host to a new one, the Daemon passes the session
metadata's environment along in memory. After an incompatible Host is explicitly replaced, sessions
continue with the login shell environment.

`stoa daemon status` does not trust `status.json`'s `connected` alone. It reports connected only when
the Daemon ID matches, the file was updated within 45 seconds and a PID of the binary the service runs
(on macOS the Daemon bundle's executable, elsewhere the stable binary) is running. `uninstall` stops
the Daemon and Host services and removes their definitions, keeping the binary, config, credential
and state. It fails unless the service manager no longer holds any of the jobs after stopping them
(on macOS `launchctl bootout`, then `launchctl print` no longer finds the job; on Linux
`systemctl --user is-active` no longer reports it) and the Daemon process `status.json` names has
ended within 10 seconds. `--purge` then also asks the Server to delete this Host and its Workspaces
(warning if that fails), deletes only the entries the Daemon creates in the config, state and log
directories (the Terminal Host's `terminal-shell` included) and the stable binary, and removes
directories left empty; entries other tools put there
stay, and their paths are printed. On macOS that takes `bin/` and the `~/.local/bin/stoa` command
pointing at Stoa; on Linux the binary is the `~/.local/bin/stoa` command itself. On Windows the
binary stays, since it is the program running the uninstall.

### Trying Stoa locally

`stoa try` runs Stoa on this computer alone. In one process it starts a Server on a free port of
`127.0.0.1` (open Host registration, so no setup code; no Push, preview or telemetry), registers a
development Daemon with it and, once connected, prints a browser invitation link and opens it. The link uses the address
the Server listens on, since `localhost` might resolve elsewhere. Because the Server's public URL is
plain-HTTP loopback, its session cookie is `stoa_session` without `Secure`, rather than the
`__Host-stoa_session` Secure cookie a Server on HTTPS uses.

- All state lives in a temporary directory only the user can enter (`stoa-try-<8 hex>`, Unix mode
  `0700`). On Unix it is under `/tmp`, because macOS's per-user temporary directory makes Host socket
  paths too long.
- Only `stoa try` receives signals and tells the Daemon to stop. On Ctrl-C (even before the Daemon
  connects or while the browser invitation is being made) the Daemon ends its Hosts and waits for
  them, revokes its credential and closes its database. An invitation request already sent to the
  Server is abandoned; if the Server already made the invitation, the Daemon finishes recording its
  key in its database and closes it before stopping. Stopping before the link is printed counts as
  stopped whatever happened to the invitation. Then the Server stops, its database closes and the
  directory is deleted. A failed start stops in the same order, and an error from a Daemon that ended
  first is reported. What the agents and shells did outside that directory, such as files they
  changed and the agents' own session history, stays.
- The Web build comes from `--web-root`, or is this Daemon release's `stoa-web-<version>.tar.gz`
  from its distribution's release repository, verified against `web.json` (signed with the release
  key and naming this Daemon's release and build commit) and unpacked into the user cache
  (`<cache>/stoa/web/<distribution>/<version>/web`, such as `~/Library/Caches` on macOS or
  `~/.cache` on Linux) for reuse; it stays there when `stoa try` stops. `<distribution>` is derived
  from the release repository and the release public key, so two distributions never share an
  entry, and `web.json` with its signature stays beside the build: a cached build is served only
  after they verify again with this Daemon's key and name its release and commit, and is replaced
  otherwise. A per-version lock is held while downloading, so another `stoa try` started at the
  same time waits for that download and uses the same build. A local non-release build (`0.0.0`),
  or one with a prerelease version, needs `--web-root`.
- `--port` picks the port and `--no-open` skips opening the browser.

### Development Daemon

`stoa daemon dev --server <url> --root <dir>` registers the current source binary as a temporary
Daemon and runs it in a disposable root. As the first Host of an empty Server by approval it takes
`--setup-code <code>`, or asks for it like `install`. `--root` must be an empty, real, absolute directory; the
config, credential, SQLite, logs, Host sockets and attachment uploads (`uploads/`) all live under it.

- The Agent and Terminal Hosts are children in its process group. On exit it cleans up sessions,
  ends the group and revokes its credential.
- Terminals receive `STOA_DAEMON_ROOT` and `STOA_DAEMON_CLI` (the current binary), so a development
  Terminal uses this binary as `"$STOA_DAEMON_CLI" git`; its `claude`, `codex` and `agy` also run
  `STOA_DAEMON_CLI`.
- To invite the development Daemon's first device, set `STOA_DAEMON_ROOT` to the development root and
  run `stoa daemon pair`.
- It cannot share fixed ports with an installed Daemon, so it opens no loopback Terminal endpoint and
  uses a random port for Agent direct.
- It also [hands over](#agent-host-handover) Agent Host slots between its own children.
  `STOA_DEV_AGENT_HOST_BINARY` starts the first slot's Agent Host from that binary (an earlier release
  build, say), and `STOA_DEV_AGENT_HOST_HANDOVER_DELAY_MS` delays the first handover so Panes can
  start on the older Host meanwhile. Panes move once the older Host releases their process. If the
  existing Host is below the compatible generation, its Panes reopen from each agent's session
  history after replacement.

The procedure is in [local browser QA](../operations/local-browser-qa.md).

### macOS permissions

macOS asks the user before a program reaches places such as Documents, Desktop, Downloads, removable
and network volumes, and ties the grant to the program's identity. A child process's access counts as
the service that launched it: the Daemon's agent runtime (Pane file search and the like), file Panes,
Git and file downloads use the Daemon's grant, provider processes the Agent Host's, and shells the
Terminal Host's.

- launchd identifies a bare executable by its path, but a program inside an app bundle by the
  bundle identifier and designated requirement. So all three run as app bundles.
- On macOS the names people see are the Desktop app **Stoa** and the background service
  **Stoa Daemon**. The Daemon's, Terminal Host's and each Agent Host slot's bundles are each named
  `Stoa Daemon.app` in their own directory. All of them use the identifier `<appId>.host` and the same
  signature, so they share grants such as Files and Folders. The Desktop app **Stoa** has its own
  identifier `<appId>` and its own grants.
- The Daemon service bundle is registered with Launch Services, and the launchd jobs'
  `AssociatedBundleIdentifiers` is `<appId>.host`, so Login Items in System Settings can show this
  bundle as the background service's app. The local signing certificate carries the organization
  name `Stoa Daemon`, which Login Items can also show.
- A bundle contains `Contents/MacOS/<executable>` (`stoa`, `stoa-terminal-host`, `stoa-agent-host`),
  `Contents/Info.plist` and the Desktop app's `Contents/Resources/icon.icns`. `Info.plist` holds the
  identifier, the name "Stoa Daemon", the icon file, `LSUIElement` (no Dock icon), the version of the
  Daemon that built it and a purpose string for each permission. The purpose string under the
  dialog's question says which Host asks: the Daemon "Stoa uses this to show, search and download the
  files and Git repositories you open in it.", the Terminal Host "Programs you run in a Stoa terminal
  use this to do what you ask them.", and the Agent Host "Agents you run in Stoa use this to do what
  you ask them." macOS silently refuses some permissions, such as controlling other apps, to a bundle
  without a purpose string, so every permission that may be requested has one.
- Bundles are signed every time they are built, every one with Stoa's own "Stoa Local Code
  Signing", which nobody marks trusted. Its designated requirement is
  `certificate leaf = H"<certificate hash>"`, which consults trust settings only when it says
  `trusted`, so it stays the same across builds without being trusted. Without that identity,
  bundles are signed ad hoc, whose requirement is the build's code hash: only Hosts running the same
  build share grants, and each new version asks again. Any other identity in the keychains belongs to
  something else and never signs Stoa.
- On a Mac without it, only `stoa daemon install` run by a person in a terminal (a new
  install or a repair) creates "Stoa Local Code Signing"; automatic upgrades, launchd jobs and the
  Daemon never do. It prints what it creates and why, and that macOS may ask for the login password,
  then creates on that Mac an RSA 3072 key and a 20-year self-signed certificate usable only for code
  signing (`/usr/bin/openssl`). The key passes only through a pipe, never a file, and goes
  non-exportable into the default (login) keychain, with only `/usr/bin/codesign` allowed to use it
  without asking. Trust settings are not changed (that needs a user authentication dialog). If
  creation fails, installation continues with ad hoc signing, explaining why and that permissions
  will be asked again at every update. Over SSH the login keychain cannot take a new identity, so an
  install there without it stops before asking the Server and says to run it once in Terminal on
  the Mac. A Mac that already has Stoa's identity is left alone.
- A bundle is completed beside its destination and swapped with the existing one in one step
  (`renamex_np` with `RENAME_SWAP`). The path a launchd job points to is never empty, and processes
  still running from the replaced bundle keep using their own files.

A running Host keeps using the files of the bundle it started from; a new bundle is used at the next
start.

- The Daemon starts from its new bundle when the next upgrade or `stoa daemon install` restarts it. A
  Daemon started from its bundle refreshes the display name and the stored LaunchAgent definitions,
  which an older updater may have written for its own version. When `--purge` removes the bundle, the
  managed links are pointed at the install copy.
- The Terminal Host bundle is rebuilt from the build it runs when, at install, upgrade or Daemon
  start, its display information differs from the current one; the running job stays. The Terminal
  Host's build is replaced when all Hosts or the Terminal Host are explicitly restarted.
- Agent Host slots move to a new bundle the next time a new Host starts in them
  ([Agent Host handover](#agent-host-handover)).

## Upgrade

The Daemon fetches the newest Daemon for its platform from the Server it is connected to
(`GET /api/releases`, without a session). A Server that keeps no release files itself lists those of
the Server `STOA_RELEASES_URL` names, normally the distribution's service Server, and the files come
from there ([version notices](version-notices.md#release-downloads)).
No repository or `gh` access is needed. Wherever the files and manifest come from, the Daemon's own
release key verifies the manifest and the file must match it. Releases target macOS ARM64 and x64,
Linux ARM64 and x64, and Windows x64. Publishing follows [Daemon release](../operations/daemon-release.md).

1. Take `state/update.lock` (waiting up to 2 minutes) and read this platform's Daemon and its signed
   manifest from the Server's release list. With `--version`, continue only if the Server offers
   exactly that version.
2. Verify the manifest with the built-in Ed25519 public key and check its tag, version, commit,
   target and asset name.
3. Download the archive, never more than the size the manifest states.
4. Check the archive's size and SHA-256 against the manifest, extract the single regular file `stoa`
   or `stoa.exe` for the platform and check its `--version`.
5. Check Host supervision, keep the current binary as `<binary>.previous` and replace it. On macOS,
   build the Daemon bundle from the new build and swap it in, and build the Terminal Host bundle if it
   is missing or its display information differs ([macOS permissions](#macos-permissions)). Reinstall
   the service to restart the Daemon and wait until a new PID of exactly that version and commit is
   ready.

- Staging is cleaned up before the result is printed. `updates/download-<pid>` directories left by
  interrupted runs are reclaimed by the next update, once it holds the lock, when older than 24 hours.
- `--check` checks the platform's signed manifest and the current state. A lower version needs
  `--allow-downgrade`.

Readiness separates local start from the central connection. Without a local-ready status within 20
seconds, the upgrade fails. If local-ready but the Server connection or Agent recovery has not
finished, it waits up to 5 minutes and, if still unfinished, ends as `pending` (nonzero exit),
keeping the new binary and `previous`, so an overlapping Server deployment never rolls back a healthy
process. Any other failure restores the previous binary (on macOS, rebuilding the Daemon bundle from
it and swapping it in), reinstalls the service and checks the previous version is ready.

Windows cannot replace a running binary, so after checking Host supervision the updater leaves a
staged helper (`stoa daemon apply-upgrade`) and ends as `deferred`. The helper waits for the updater
to exit, then takes the same lock and does the replacement, readiness check and rollback.

### Server-initiated maintenance

A ready Daemon has `POST /api/daemons/{daemonId}/maintenance`, behind a device session and a
same-origin check. Actions are `upgrade`, `restartDaemon`, `restartAllHosts`, `restartAgentHosts` and
`restartTerminalHost`; replacing a single Agent Pane's Host is
`POST /api/daemons/{daemonId}/agent-panes/{paneId}/move-host`. For `upgrade` the Server fixes the
latest Daemon release it offers ([release metadata](version-notices.md#release-metadata), or on a
Server that mirrors another's downloads, [that list](version-notices.md#release-downloads)) as the
exact target and sends it over control. The
Daemon runs, without a shell, its stable binary (on macOS the Daemon bundle's executable) as a child:
`stoa daemon upgrade --version <target> --json`, `stoa daemon restart`, or `stoa daemon restart` with
`--agent-hosts`, `--terminal-host` or `--all-hosts`. The child's `PATH` adds the stable binary's
directory, `~/.cargo/bin` and, on macOS, the Homebrew paths. On macOS the child leads its own process
group, so it survives `launchctl bootout` cleaning up the Daemon job's group until it has started and
checked the new Daemon.

- The Server allows one maintenance per Host at a time and stores the operation, starting runtime ID,
  target, phase and result in its central SQLite.
- The Daemon seals the details of the start and the result (the last 2 KiB of stderr) as
  `maintenance.detail`. The Server stores the state, phase, error code and ciphertext; the Web
  matches the operation ID to open the details. Until the Server acknowledges a report, the Daemon
  keeps that phase in its SQLite (`e2e_maintenance_reports`) and retries with the same report ID.
- When the child hands the replacement to a helper and ends as `deferred`, as a Windows upgrade does,
  the Daemon reports the operation as still in progress in an `applying` phase rather than finished.
- A `Ready` with zero pending recoveries from a runtime other than the starting one completes the
  operation; a version other than the target fails it. Without progress for 1 hour (upgrade) or 5
  minutes (restarts), the Server marks it failed. Screens and confirmation dialogs follow
  [version notices](version-notices.md).

The Server compares the latest release with connected Daemon versions whenever either changes: a
release appears or turns stale, a Daemon becomes `Ready` or reports its version, or a maintenance
operation ends. When a `Ready` Daemon that supports maintenance is behind, it starts the same
upgrade at once by default. With `STOA_DAEMON_AUTO_UPDATE=false` the Server only announces
releases and leaves upgrades to the user. It skips Hosts with maintenance in progress
and retries a failed target once an hour has passed since it failed. Before launching the `upgrade` helper, the Daemon pauses new local `command` (shell) jobs
and shell gates and waits up to 60 seconds for running ones to finish; if they do not, it postpones
the upgrade rather than cut shell work short. An upgrade keeps the Hosts, so running turns,
Terminals, Pane-targeted jobs and `stoa pane wait` continue, and the Web reconnects briefly until the
new Daemon is `Ready`. Publishing a release needs no separate Daemon restart request.
