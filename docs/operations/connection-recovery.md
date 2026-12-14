# Connection recovery

Diagnostics and recovery for Server restarts, Daemon restarts, Host connection loss, Mac sleep, the
macOS Desktop control socket and Android foreground returns. The mechanisms are described in [Daemon](../architecture/daemon.md),
[control protocol](../architecture/control-protocol.md) and
[Agent transport](../architecture/agent-transport.md).

## Evidence

Collect these before changing anything:

- Server container log. Daemon lifecycle lines are `Daemon control registered` (with `version`,
  `runtime_id`), `Daemon control ready`, `Daemon control disconnected`, `Daemon Agent relay
  connected|disconnected`, `Daemon terminal relay connected|disconnected`, `Daemon Agent relay read
  failed`, `Rejected superseded Agent runtime` and `Agent message persistence failed; retry
  required` (with `pane_id` and `kind`).

  ```sh
  docker logs --since <RFC3339-start> <server container> 2>&1 \
    | grep -E 'Daemon |Agent message persistence|superseded'
  ```

- [Telemetry](telemetry.md): `sync.*`, `agent.socket_*`, `terminal.*`,
  `daemon.connection_open`, `daemon.connection_closed` (`route` and classified `reason`),
  `daemon.connection_close_frame` (`closeCode`), `daemon.power` and `daemon.recovery_health`; from
  the Server, `http.server.request.duration` by route and status and the error log of every 5xx
  response.
- On the Host, read-only: `stoa daemon status` shows the control connection, pending Agent
  recovery and the Agent Host generation. The state directory (`~/Library/Application
  Support/Stoa/state` on macOS, `~/.local/state/stoa` on Linux, `%LOCALAPPDATA%\Stoa\state` on
  Windows) holds `status.json` (`localReady`, `connected`, `recoveryPending`, `detail`) and
  `agent-recovery.json`. The Daemon log (`~/Library/Logs/Stoa` on macOS, `<state>/logs`
  elsewhere) records `control connection lost` with the resolved address, selected local address
  and connection duration.

Connection lifetime is not downtime. One physical reconnect produces several Pane events; never
count them as independent Host outages. Correlate source timestamps, control registration and
runtime IDs, OS power events and per-channel transitions.

## Host connection loss

Control and each data relay (Agent, Terminal, port tunnel) are separate sockets that reconnect on
their own. Heartbeats, silence timeouts and backoff are in
[connection states](../architecture/daemon.md#connection-state-and-pane-recovery).

- A control reset leaves already-authenticated Agent and Terminal streams running, and an Agent or
  Terminal relay reset leaves control and local leases intact. Authorization rejection, sleep and
  shutdown close every relay.
- After a relay returns, Agent subscriptions receive fresh snapshots. Replacing the Terminal relay
  closes only its Terminal clients, which reattach with their replay cursor.
- Agent command processing stays serial across reconnections. A lagging broadcast triggers
  resynchronization instead of silently continuing.

Diagnose by channel: `daemon.connection_closed` names the `route` and `reason`, and the close frame
code tells a Server-initiated close from a network reset. Connection resets of a single channel
need no action; repeated resets on a fixed interval point to a proxy or network timeout.

## Server restart and durable writes

A Server deployment or crash drops every Web and Daemon connection; Agent and Terminal Hosts keep
running. Expected recovery:

- After the restart, relays can arrive before control. The Server accepts Agent frames only from
  the current relay registration, under a per-Host lock that covers registration replacement and
  each frame's durable commit. A newer control runtime retires an older runtime's Agent relay
  (`Rejected superseded Agent runtime`); a same-runtime control reconnect keeps its data relays.
- A new Agent relay subscribes first, then replays final responses and navigation statuses, so
  hidden Panes recover without a browser attaching. Completion, read and Push deduplication hold
  across these replays.
- An Agent frame's final-response preview, outcome, completion record, question state and question
  expiry commit in one SQLite transaction. Only after the commit does the Server update its state,
  publish to clients and wake notification delivery. Ordinary token and tool output never takes the
  SQLite writer.
- A failed commit rolls back the whole frame. The Server retries the same frame after 100, 250 and
  500 ms without processing later frames, then closes that relay so the Daemon replays its
  authoritative snapshots, statuses and questions.
- `/api/mutations` takes the SQLite writer with `BEGIN IMMEDIATE` before reading its receipt and
  preconditions. Concurrent retries of one mutation ID produce one applied receipt and duplicates;
  no external side effect is repeated.

When writes keep failing, read the Server's `request answered with a server error` log (route,
method, status) and its `kind`: `sqliteBusySnapshot`, `sqliteBusy`, `sqliteLocked`, `sqliteFull`,
`sqliteReadOnly`, `sqliteIo`, `sqliteConstraint`, `poolTimeout` or `poolClosed`. HTTP error bodies
stay generic and the classification omits SQL, bound values and raw SQLite messages. The log is in
the container log and, with a collector configured, in the collector's logs, neither of which
depends on the database. Recovery cannot finish while the database is unwritable: repair
the disk, permissions or database availability first.

## Daemon restart and Agent recovery

Agent Panes recover after every Daemon start as described in
[Pane recovery](../architecture/daemon.md#connection-state-and-pane-recovery). A client can attach to a session
that its Agent Host still runs as soon as the Daemon accepts the inventory. The Daemon resumes
other sessions in the background. A Pane that still needs its session stays `recovering` with the
history it already showed and retries every five seconds, or becomes `unavailable` with a reason.
Messages in the original browser-local queue stay in that browser.

- `unavailable` because of a missing Codex rollout or a deleted working directory: restore the data
  and restart the Daemon, or close the Pane.
- Commands during recovery are rejected before an operation receipt exists, so retrying later is
  safe.

A connected Host can still be recovering Panes. `stoa daemon status` prints
`Agent recovery: N sessions pending`. `agent-recovery.json` is an
overwritten, user-private snapshot (`updatedAt`, `phase`, and per Pane `paneId`, `provider`,
`state`, `pending`, `items`) without message text, tool output, credentials or attachment
metadata. Each heartbeat refreshes it and records `daemon.recovery_health` with `pending`. Correlate
it with `daemon.error` and the same Pane's `agent.state` and `agent.transfer`. A connected socket
alone does not prove recovery.

Never restart a Daemon repeatedly while it is recovering sessions. Upgrade readiness during
recovery is described in [Daemon release](daemon-release.md#explicit-upgrade-and-restart).

## Mac sleep

The Daemon observes sleep through IOKit system power notifications. It never changes power
settings or vetoes sleep.

- On sleep it allows up to 200 ms to send a `PowerState` notice, closes the relays, revokes local direct leases and pauses reconnects.
  Wake reconnects immediately. Dark maintenance wakes can connect and sleep again.
- The Server keeps the explicit sleep flag across connection loss and bootstrap until a new
  registration. The wire status stays `offline` with an additional `sleeping` flag, and Web labels
  the Host as sleeping and disables its Panes.
- A missed notice falls back to the 45-second heartbeat watchdog; heartbeat loss is never taken as
  sleep.
- Physical sleep suspends Host execution. Remote work does not continue while the Mac sleeps.

Compare `daemon.power` (`state=sleeping|awake`) with `daemon.connection_closed`, and read the OS
power events with `pmset -g log`. A Host that shows `offline` without `sleeping` lost its
connection for another reason.

## macOS control socket recovery

On a macOS Desktop shell that advertises `controlSocketV1`, hosted Web switches `/ws/client` from
WebKit to a native Rust TCP/TLS WebSocket after three consecutive failed control handshakes. This
bypasses a stalled WebKit connection pool without reloading the page, dropping drafts or restarting
Daemon and Host processes; the native carrier uses the same hello, replay cursor and heartbeat.
Three failures on the native carrier switch back to WebKit, so a network that needs the browser's
proxy configuration cannot strand the client. A successful welcome resets the count. Windows,
Android and ordinary browsers keep the normal reconnect loop.

The bridge reads only the session cookie for the registered Server the page came from
(`__Host-stoa_session`, or `stoa_session` on a plain-HTTP loopback debug origin), from
the native cookie store, and connects to that Server's `/ws/client`; the credential never reaches
JavaScript. It accepts no destination or headers from the page,
forwards only client `hello` and `ping` messages of at most 16 KiB, replaces the previous native
stream on open, and closes a stream after 45 seconds without a client message. Connect and write
timeouts are bounded, and Web disposes pending opens on timeout, unmount or logout.

`sync.transport_fallback` records each switch with the new `route`. `sync.socket_connect`,
`sync.socket_error`, `sync.socket_disconnect` and `sync.hello_timeout` carry `route` (`native` or
`websocket`); hello timeouts also record `readyState`, which separates a stalled transport open
from a missing application welcome, and `deadline`. If both carriers keep failing while HTTP requests succeed,
quit and relaunch the app.

## Android foreground return

Android drops the app's connections a few seconds after it leaves the foreground, so the Web client
suspends control and Agent connections while hidden and reconnects on return. The return needs
both a visible page and the shell's `active` state. A missed or late native event cannot keep the
connections suspended: the page reads the shell's state directly when it shows, gains focus or
receives input, and records each such repair as `client.connection_gate`. An offline report never
suspends connections. Right after a return,
new WebSocket handshakes can stay unanswered for seconds while HTTP requests on existing connections
succeed. For 30 seconds after the return, the client abandons an attempt that has not opened within
2.5 seconds and starts a fresh one at once; the first open connection ends that period. A network
the browser estimates below `4g` keeps the ten-second deadline, since opening can take longer there.

Measure each return from `agent.transport_resume` to `sync.socket_connect` and the Pane's
`agent.socket_recovered`. `sync.hello_timeout` and `agent.socket_connect_timeout` with
`deadline=resume` count abandoned attempts. `client.transport_open` times each WebSocket of the
return, and `client.connect_network` with `kind=resume` shows the HTTP protocol and connection
reuse of an API request in the same seconds; the same pair with `kind=start` covers app launches.
Group by the `network` tag of `agent.transport_resume` and by the hidden duration it records.

## Validating recovery

`cargo test -p stoa-server -p stoa-daemon -p stoa-integration-tests` covers relay replacement,
superseded runtimes, injected persistence failures with exactly-once replay, concurrent mutation
retries, Agent recovery from Host sessions and native history, unavailable history, readiness, sleep
notices and Terminal Host survival across Daemon restarts. `stoa-integration-tests` replaces the
real Server's and the Daemon's runtimes while Agent Panes recover. `cargo test -p stoa-desktop` and
the Web tests cover the native control carrier. These tests use fixtures, never installed services
or paid model turns.

For a user-facing check, use a disposable Server and `stoa daemon dev` from
[local browser QA](local-browser-qa.md), with real model turns only when the user allows them:

- Server restart: kill the disposable Server during a short real turn and start it again on the
  same temporary database. The Pane returns to running, shows the reply and completion, and keeps
  the conversation after reload.
- Durable writes: add a trigger to the temporary database that aborts inserts into
  `agent_completion_events`, run a short turn, then drop the trigger. The Server logs the failed
  writes, closes the Agent relay and accepts the replay; exactly one completion record results.

Inject faults only into the throwaway database and remove them before shutdown. Never inject faults
into production, force real OS sleep during active work, or restart installed Hosts for validation.
