# Telemetry

## Purpose and pipeline

Stoa records operational evidence continuously, so a problem can be investigated from data that
already exists when it is noticed. Every component exports OpenTelemetry (OTLP/HTTP) to the
collector its Server names, which decides how long records are kept. Nothing is stored in the
Server's SQLite.

An operator chooses the collector on the Server:

- `STOA_OTLP_ENDPOINT`: the collector's OTLP/HTTP base URL. The Server posts each signal to
  `<endpoint>/v1/{logs,traces,metrics}`. It must be HTTPS, or HTTP on a loopback address, with no
  query or fragment.
- `STOA_OTLP_AUTHORIZATION`: the `Authorization` header value the collector requires, if any. It
  needs an endpoint.

Without `STOA_OTLP_ENDPOINT` the Server exports nothing and discards what its clients send.
Retention, storage and access control are the collector's.

| Component | `service.name` | Path to the collector |
| --- | --- | --- |
| Web client (browser, Desktop, Android) | `stoa-web` | `POST /api/otlp/v1/{logs,metrics}` on its Server |
| Server | `stoa-server` | Directly, with `STOA_OTLP_ENDPOINT`/`STOA_OTLP_AUTHORIZATION` |
| Daemon (`daemon run`) | `stoa-daemon` | `POST /api/daemons/{daemon_id}/otlp/v1/...` with its credential |
| Agent Host (`agent-host run`) | `stoa-agent-host` | Same as the Daemon |

The Server relays client exports with its own collector credential; neither browsers nor Daemons
hold one. Web, Daemon and Agent Host exporters attach `X-Stoa-Telemetry: 1` to every OTLP
request. After authentication the relay rejects requests without this exact marker with HTTP 400
before reading their bodies. The relay passes marked bodies through without decoding: OTLP
protobuf or JSON, uncompressed or gzip
(otherwise 415), at most 2 MiB, received within 10 seconds (otherwise 408) and 8 forwarded at
once. It answers 503 when busy or when the collector is unreachable, which the exporters retry; those
deliberate 503s are not logged as Server errors. A Server without
`STOA_OTLP_ENDPOINT` accepts and discards marked exports and exports nothing itself.

Every resource carries `service.namespace=stoa`, `service.version`,
`deployment.environment.name` (`release`/`debug`) and `vcs.ref.head.revision` when the build knows
its commit. The Web adds `session.id` (one page load) and `stoa.client.platform`
(`web`, `macos`, `windows`, `android`); the Daemon and Agent Host add `stoa.daemon.id`, and the
Agent Host adds `stoa.agent_host.generation` and `stoa.agent_host.slot`. Segment
every comparison by version and platform; a distribution that mixes releases or devices supports
no conclusion.

Export is best effort. SDKs batch in bounded memory queues and drop on overflow or when the
Server or collector stays unreachable; collection never blocks or fails application work. The
Web loads the SDK lazily after the page loads, keeps at most 256 earlier events, and flushes when
the page is hidden. Rust processes flush on normal exit; a process killed by a signal loses what it
had not sent. Delivery is at least once, so a retried batch can repeat records: deduplicate by
`(ServiceName, ResourceAttributes['session.id'], Timestamp, EventName)` when counting exactly.

## Export policy

The Web exporter and the Rust exporter used by the Server, Daemon and Agent Host consume the same
[OTLP allowlist](../../crates/telemetry/export-attributes.json). It specifies attribute names and
their value types or permitted values. It applies to resources, instrumentation scopes, logs,
events, spans, linked attributes, metric dimensions and exemplars before transmission. Exported
logs contain structured fields and severity without a free-text body. Span status messages and
free-text span event names are removed. The allowlist retains operational names, counts, timings,
statuses, versions and opaque Stoa IDs. Provider names, filesystem paths, origins, URLs,
hostnames and raw error messages stay out of OTLP. Local stderr and journal logs keep their details.

## Signals

- **Events** are log records whose `EventName` names the event (`agent.attach`,
  `daemon.agent_control`, ...). Tags are string attributes and measured values numeric
  attributes; a duration is `duration_ms`. Failures have severity `ERROR` (`daemon.error`, Web
  events ending in `error`, `failed` or `failure`), others `INFO`. Web events also carry the
  browser's `connection` class when known. Events never contain prompts, Agent responses, Terminal
  bytes, file names, paths, drafts, attachment metadata or error messages; errors are identified by
  kind, code and fingerprint.
- **Logs**: Server, Daemon and Agent Host `tracing` warnings and errors become structured log
  records. `INFO` spans and higher become traces. Local provider output and process diagnostics
  marked with a `stoa_local` target stay on the Host. The sampler reads process arguments locally
  to assign roles.
- **Metrics**, exported every 60 seconds:

| Metric | Source | Attributes |
| --- | --- | --- |
| `process.memory.usage` (By), `stoa.process.memory.footprint` (By, macOS), `process.cpu.utilization` (1 = one busy core) | Server (`server` role) and Daemon | `stoa.process.role`: `server`, `daemon`, `agent_host`, `terminal_host`, `agent_cli`, `other`; `process.pid`; `stoa.agent_host.slot` and `stoa.process.parent_role` where they apply. `process.executable.name` contains just the basename for Stoa's Server, Daemon, Agent Host and Terminal Host. External Agent CLIs and other descendants have no executable-name attribute |
| `stoa.agent_host.sessions`, `stoa.agent_host.replay.events`, `stoa.agent_host.replay.bytes` | Agent Host | — |
| `stoa.agent_runtime.timeline.rows`, `stoa.agent_runtime.timeline.bytes` (By, items' serialized size), `stoa.agent_runtime.heap.used` (By) | Agent Host, every 5 minutes from its Agent runtime | — |
| `http.server.request.duration` (s, histogram) | Server | `http.request.method`, `http.response.status_code` |
| `stoa.web.js_heap.used`, `stoa.web.js_heap.total` (By) | Web, Chromium only | — |
| `stoa.web.dom.nodes` | Web | — |
| `stoa.web.agent.width_reads` (count), `stoa.web.agent.width_read_time` (ms) | Web | `stoa.agent.element`: `historyColumn` (older-row measurement) or `composerToolbar` (control density) |
| `stoa.web.inventory` (count, or estimated UTF-16 size for `*.bytes`, sizes refreshed every 5 minutes) | Web | `stoa.inventory.kind`: `agent.sessions`, `agent.items`, `agent.items.bytes`, `query.entries`, `query.bytes` (once an Agent Pane has loaded), `terminal.instances`, `terminal.lines`, `terminal.cells` (once a Terminal has loaded), `dom.iframes`, `dom.images` |
| `stoa.webview.process.memory` (By), `stoa.webview.process.cpu` (1) | Web on Desktop with `processMetricsV1` | `process.pid`, `stoa.webview.process.kind` |

The Agent width counters accumulate per page load. Within one `session.id` and element, divide the
change in elapsed time by the change in count for the mean cost per read when the count increased.
Elapsed time includes any layout WebKit or another engine performs synchronously to return the
width. Row height reads, subsequent painting and other work outside that call are excluded.

The Daemon samples the process table every 30 seconds: itself, the Agent and Terminal Hosts of its
`--daemon-id`, and everything the Daemon and its Agent Hosts run (Agent runtimes, agent CLIs,
their helpers). Terminal shells are not reported. Footprint is what Activity Monitor shows; prefer it
over resident size on macOS. Desktop WebView metrics are the WebContent and GPU processes on macOS
and the WebView2 browser, renderer, GPU and utility processes on Windows.

## Collected events

- `app.*`: authenticated bootstrap completion and first Workspace paint.
- `api.request`: same-origin API duration, method and status.
- `sync.*`: central WebSocket connect, disconnect, recovery, hello and heartbeat timeouts, carrier
  fallback, sequence gaps, snapshot reload, batch apply, projection lag, mutation receipt and
  mutation-to-projection duration
  (`ordering=responseAfterProjection|projectionAfterResponse`) and Daemon status transitions.
- `agent.*`: socket open, disconnect and recovery, snapshot and history transfer, first ready
  state, paint, command receipt latency and runtime state changes. `agent.first_activity` is the
  wait from sending a message to the first runtime item or turn state that follows. `agent.stall`
  records a running turn that produced nothing for at least 10 seconds, with `reason` `resumed`,
  `ended` or `disconnected`; it is reported when activity resumes, the turn ends or the connection
  is lost, never by a periodic timer. Activity includes the Agent runtime's `timeline`, turn and
  permission events; metadata refreshes do not reset the quiet interval, and intentional Pane
  disposal is not a stall. Provider speed itself is out of scope.
- `server.terminal_route` times negotiation responses by requested route and availability.
  `terminal.ice_gather` and `daemon.terminal_ice_gather` time candidate gathering by completion reason.
  `terminal.webrtc_cancelled` records the losing or abandoned attempt and phase.
  `agent.transfer` distinguishes full and delta provider snapshots by `format`.
- `terminal.*`: first ready, route changes, attach timeout on a silent relay socket
  (`terminal.attach_timeout`), disconnect and recovery, sequence gaps, snapshot
  restore, sampled input-to-next-output latency, exit and error state. `terminal.output`
  summarizes each 10-second window with output: bytes, frames and the worst frame-to-parser
  latency. Input latency is sampled at most once per second.
- `client.*`: `client.navigation` once per page load (time to first byte, DOM content loaded,
  load, transfer size, cache or network); `client.web_vital` for LCP, INP, CLS, FCP and TTFB
  (`name`, `value`, `rating`, `navigationType`); `client.long_animation_frame` for frames of at
  least 100 ms where the browser supports Long Animation Frames (Chromium, so Android and Windows),
  with `blockingDuration` and `scroll=true` when a scroll happened within 250 ms; visibility; and
  `client.error` with the error class (`kind`), a fingerprint (`code`) derived from its class and top bundle frame. Uncaught errors are `type=error` or `type=unhandledrejection`; a
  render error a Pane or the app root caught is `type=render` with `scope=pane` or `scope=app`, and
  a Pane's content type as `surface`. A failed read of a list the Web keeps current from the
  Server's announcements is `type=read` with the list as `scope` (`identities`,
  `pendingInstalls`, `versions`). Browser ResizeObserver delivery limits with no error object
  have `kind=ResizeObserverLoop`.
- On macOS Desktop, WebKit lacks Long Animation Frames timing. While a running Agent ring is
  visible in the sidebar, one timer samples the rings every 317 ms with at most one outstanding
  animation frame. Hiding the page or losing the last visible ring resets the observation.
  `client.spinner_sample` marks a minute of observation without a report. The first gap of at
  least one second starts one incident across visible rings, and `client.spinner_resumed` gives
  its approximate duration on recovery. Compare timestamps within the same `session.id`.
  - `client.spinner_timer_gap` means the timer itself was late. `client.spinner_frame_gap` means
    a frame was outstanding while timers ran. `intervalMs` measures time since the last timer
    and `waitMs` measures the frame wait.
  - `client.spinner_paused` and `client.spinner_clock_still` mean the animation time was unchanged,
    with and without an explicit pause respectively. `client.spinner_transform_still` means the
    computed rotation stayed unchanged while the clock advanced. `idleMs` measures unchanged
    animation time and `elapsedMs` unchanged rotation. These observations cannot detect a stale
    displayed image when WebKit still reports changing transforms.
  - `count` is the number of visible rings, `active` is 1 for a focused document and 0 otherwise,
    `atMs` is the page clock, and `ageMs`, when present, is time since the last changed identity
    list began applying. This includes title and description changes from any source. No names,
    descriptions, messages or screen contents are included.
- `download.*`: Android download diagnostics. `downloadSession` and `daemonId` connect Android's
  system state and 30-second delays with the Server's `download.request` and `download.transfer`;
  see [file downloads](../architecture/file-downloads.md#android-download-status).
- `daemon.*`: `daemon.agent_control` (start, resume and session-list latency and result),
  `daemon.terminal_ensure` (backend, fresh or from-source, pane, result), connection
  open/close/close-frame, power state, `daemon.recovery_health` and `daemon.error`. Only failures
  that lose user work or leave a Pane stuck become `daemon.error` (`kind`).
  A failed Agent Host replacement emits `sessionRecovery` (`source=agentHostUpgrade`).
  After three consecutive identical recovery failures on a responsive Host the Daemon shows the
  recovery notice and emits one non-error `daemon.recovery_retry_stalled` event with the Pane and
  provider. The Daemon keeps trying to reconnect.
  A Pane that settles as unavailable
  with a stored reason produces a local INFO log and one
  `daemon.recovery_block.{missing_directory,missing_claude_transcript,missing_codex_rollout}`
  event with the Pane and provider when the Daemon first records that reason.
  Other kinds are `checkpointWrite`, `eventsLagged`,
  `relayLimit`, `terminalFrame` (with `frameKind`) and `webRtcAnswer`.
- Server failures: every 5xx response is in `http.server.request.duration` and logs an `ERROR`
  record with the method, status and, for database failures, a content-free
  `kind` that separates WAL snapshot conflicts, writer contention, disk-full, read-only and I/O
  failures, constraints and pool availability.

Agent and Terminal events from the Web and the Daemon carry the same `pane` attribute. Join on it to
attribute a slow Pane to the browser, the relay or the Daemon: for example `terminal.ready` against
`daemon.terminal_ensure` for the same pane, or `agent.first_activity` against
`daemon.agent_control` and `daemon.error`.

## Querying

The queries below are for a collector that writes to ClickHouse through the OpenTelemetry
Collector's ClickHouse exporter, in a database named `telemetry`. Always bound the time and filter
`ServiceName LIKE 'stoa-%'`.

```sql
-- Events by service, version and platform
SELECT ServiceName, ResourceAttributes['service.version'] AS version,
       ResourceAttributes['stoa.client.platform'] AS platform, EventName, count() AS n
FROM telemetry.otel_logs
WHERE Timestamp > now() - INTERVAL 1 DAY AND ServiceName LIKE 'stoa-%'
GROUP BY ServiceName, version, platform, EventName ORDER BY n DESC LIMIT 100;

-- Failures and warnings, newest first
SELECT Timestamp, ServiceName, SeverityText, EventName, LogAttributes
FROM telemetry.otel_logs
WHERE Timestamp > now() - INTERVAL 6 HOUR AND ServiceName LIKE 'stoa-%'
  AND SeverityNumber >= 13
ORDER BY Timestamp DESC LIMIT 200;

-- One Pane across Web, Server and Daemon
SELECT Timestamp, ServiceName, EventName, LogAttributes['duration_ms'] AS ms, LogAttributes
FROM telemetry.otel_logs
WHERE Timestamp > now() - INTERVAL 1 DAY AND LogAttributes['pane'] = '<pane-id>'
ORDER BY Timestamp;

-- Memory by process role per Host (latest sample per series, macOS footprint)
SELECT host, role, count() AS processes, round(sum(bytes) / 1048576) AS mib
FROM (
  SELECT ResourceAttributes['stoa.daemon.id'] AS host, Attributes['stoa.process.role'] AS role,
         Attributes['process.pid'] AS pid, argMax(Value, TimeUnix) AS bytes
  FROM telemetry.otel_metrics_gauge
  WHERE MetricName = 'stoa.process.memory.footprint' AND TimeUnix > now() - INTERVAL 2 MINUTE
  GROUP BY host, role, pid)
GROUP BY host, role ORDER BY mib DESC;

-- Requests and mean latency by method and status (delta points, so sums are totals)
SELECT Attributes['http.request.method'] AS method, Attributes['http.response.status_code'] AS status,
       sum(Count) AS requests, round(sum(Sum) / sum(Count) * 1000, 1) AS mean_ms
FROM telemetry.otel_metrics_histogram
WHERE MetricName = 'http.server.request.duration' AND TimeUnix > now() - INTERVAL 1 DAY
  AND AggregationTemporality = 1
GROUP BY method, status ORDER BY requests DESC LIMIT 50;
```

Rust services export metrics with delta temporality (`AggregationTemporality = 1`): each point
covers only its own 60-second interval, so `sum(Count)` and `sum(Sum)` over a window are totals.
Points with `AggregationTemporality = 2` would be cumulative since process start; never sum
them. Gauges are instantaneous values, so take the
latest point per series (`argMax(Value, TimeUnix)`) or an average, not a sum over time.

Attribute values are strings in ClickHouse maps; cast numbers with `toFloat64OrNull`. Use
duration distributions rather than a single average, and pair each disconnect with its recovery
event. A missing recovery before the session ends is a failure, not a slow recovery sample.
Connection lifetime is not downtime, and one physical reconnect can produce several Pane recovery
events; never count them as independent outages.

For Windows input freezes or native close failures, also read the local
[Desktop diagnostics](desktop-diagnostics.md): browser frames can keep running while the native
window stops accepting input. Server-side Daemon relay lifecycle lines are in the container log,
and Daemon `Agent local control timing` and `Terminal runtime timing` lines (target
`stoa_daemon::timing`) stay in the local Daemon log:

```sh
docker logs --since <RFC3339-start> <server container> 2>&1 \
  | rg "Daemon .* (connected|disconnected|ready|registered)"
rg "Agent local control timing|Terminal runtime timing" "$HOME/Library/Logs/Stoa"/*
```

Do not claim startup or interaction improvements from bundle size, unit-test runtime or synthetic
function timing. User-path conclusions require these recorded events or metrics and the exact
observation interval.

### Regression signatures

- While the control connection is up, an empty install approval list stays idle until a change, reconnect or foreground refresh. While it is down, the list uses the five-second poll. The list keeps one request in flight, pauses while the client is hidden or
  offline, and backs off from 5 to at most 60 seconds after failures. Concurrent pending requests
  and equivalent responses publishing a new value to the shell are regressions. Inspect the request
  path in local diagnostics.
- The versions are read only at start, on the control connection's welcome, `versionsChanged` or
  `snapshotRequired`, and on returning visible or online, one read at a time. Reads on a cadence,
  or an equivalent response (including Host map keys in a different order) publishing a new value
  to the shell, are regressions.
- An active Agent Pane sends one `attach` per connection. Repeated snapshot transfers without a
  reconnect, stream gap or epoch change are regressions. `agent.attach_timeout` separates an initial
  response timeout from a stalled indexed snapshot transfer.

## Agent attachment traces

On the Server route, a mounted Agent or work Pane starts a new `/ws/agents` connection immediately.
`agent.socket_open` and `agent.ready` carry `route=shared` on this route. Ready ends only after the
authoritative Daemon snapshot or `workspaceReady`. Evaluate first mounts and retained revisits
separately. A fresh connection and its initial response share the same deadline from attempt start.

`agent.attach` on the Web records channel open to the first assembled snapshot, once per
connection, with the attachment UUID as the record's `TraceId`. `server.agent_attach` has the same
`TraceId` and measures decoded attach receipt to the final snapshot handoff:

- `lookupMs`: session validation, Pane ownership lookup and relay registration.
- `relayMs`: enqueue to arrival of the first snapshot frame. It includes the Server-to-Daemon queue,
  both network legs, Daemon handling and that frame's transfer.
- `ingressMs`: the longest frame arrival-to-routing time (decoding, ownership checks, status
  persistence).
- `queueMs`: the longest wait of a routed frame before the client socket handles it.
- `writeMs`: total response encoding and socket-send time of the initial transfer.
- `streamMs`: first to last snapshot frame arrival; zero for one frame does not mean free transfer.
- `bytes` and `chunks`: snapshot size and frame count, without content.

Results are `snapshot` (conversation), `workspaceReady` (work Panes), `error`, `closed` and
`unavailable`; keep failures and unfinished attachments apart from successful timings. Match Web and
Server events by `TraceId`, never by wall-clock proximity. The Web-minus-Server difference estimates
the outer path plus browser parsing and scheduling, not pure network latency. Per-frame maxima can
overlap, so do not add the fields as independent durations. A missing pair is not a zero-latency
sample: export is best effort.

For each shared-route attachment, these events share the `TraceId` and follow in order
(`SELECT ... FROM telemetry.otel_logs WHERE TraceId = '<uuid without dashes>' ORDER BY Timestamp`):

1. `server.agent_attach` starts at Server receipt.
2. `daemon.agent_attach_received`: whether the Daemon relay accepted the request into its bounded
   command queue. `daemon.agent_attach_dequeued` measures the queue wait.
3. `daemon.agent_attach_handled`: runtime recovery wait, runtime lock wait and snapshot
   construction (`runtimeWaitMs`, `lockWaitMs`, `snapshotMs`); the result separates a snapshot
   from an unavailable runtime.
4. `daemon.agent_snapshot_write`: encoding and WebSocket writing, with bytes and chunk count.
5. `server.agent_attach` with `result=snapshot` and the Web `agent.attach` close the last hops.

A missing later event marks where the attachment stopped. An event can also be absent when its
export was dropped or the Daemon could not reach the Server, so check `daemon.connection_closed`
and the Daemon's own logs before assigning the fault. Durations from different hosts use monotonic
clocks and need no synchronized wall clocks. The Daemon also logs a content-free warning, keyed by
the attachment (`trace`), for attach queue, runtime or relay writes taking at least three seconds.
The collector retains its structured fields and severity. The full warning stays in the local log.

Draft, file and explorer work Panes use the same `agent.socket_open`, `agent.attach`,
`agent.ready`, `agent.attach_timeout`, `agent.socket_disconnect`, `agent.socket_recovered` and
`agent.command_receipt` events, tagged `source=work` and `kind=draft|file|files`. Readiness means
the Daemon's `workspaceReady` reply, not rendered file contents. Command results distinguish
`accepted`, `rejected`, `cancelled`, `disconnected`, `closed`, `timeout` and `sendError` and omit
RPC arguments and rejection text. A timeout leaves the mutation outcome unknown and does not
authorize replay. `agent.error` reports a classified remote error; `agent.event_error` fingerprints
a malformed response or dispatch failure. The Daemon work path emits no
`daemon.agent_attach_handled` or `daemon.agent_snapshot_write` for a `workspaceReady` reply; their
absence is not a failed work attachment.

When the same-computer [direct transport](../architecture/agent-transport.md) is selected (a
browser socket or the restricted Desktop native carrier), `agent.socket_open`, `agent.attach` and
`agent.ready` carry `route=loopback` and have no matching `server.agent_attach`, because the
snapshot bypasses the Server. Compare routes and cold versus warm connections separately; a remote
Host keeps `route=shared`.

Android suspends control and Agent connections while hidden or natively inactive; an offline
report never suspends them, and `online` skips the remaining backoff. Resume clears accumulated
connection and Pane backoff and opens the transport once when both visibility and native activity
are restored. `agent.transport_resume` records the suspended duration, the route, the number of
Pane channels closed at suspension and the `network` class (`wifi` or the effective connection
type); it is not a foreground recovery duration. Measure the wait after that event to socket open
and the matching attachment, excluding subsequent hidden periods.
`agent.transport_replaced` records a silent shared Agent socket retired after a first-response
timeout (`reason=attachTimeout`, with `pane`) or after control reconnected
(`reason=controlRecovery`). `channels` counts the logical channels that will reattach.
`agent.socket_connect_timeout` records a physical transport that did not open in time, with
`route`, `readyState` and `deadline`: `resume` for the 2.5-second deadline in the 30 seconds after
an Android foreground return, `normal` for ten seconds. It precedes attach and has no attachment
trace. Logical channels wait for the pool's retry instead of applying a second transport backoff.
`sync.hello_timeout` carries the same `deadline` tag for the control socket.
`client.connection_gate` records why a foreground return could have stayed suspended:
`reason=nativeStale` when the shell's active state had to be read directly because its event did
not arrive within two seconds (`source`: `visibility`, `focus`, `input`, or `event` for a late
inactive event), with the time since the page became visible, and `reason=offline` when the
browser reported offline as the page became visible.
`client.transport_open` times each physical WebSocket from creation until it opens or is
given up: `type` (`control`, `agents`, `terminals`), `route` (`websocket` or `native` for control,
`shared` or `loopback` for Agents, `relay` for Terminals) and `result` (`open`, `error`, `timeout`,
`abandoned` when the client closed it first, for example on suspension or once no Pane needed
it). `client.connect_network` records the first same-origin API response of each page start
(`kind=start`) and Android resume (`kind=resume`): `protocol` (`nextHopProtocol`), `reused` (no new
connection), and `dnsMs`, `connectMs`, `tlsMs` and `waitMs`. Both carry `atMs`, the start on the
page's monotonic clock, as does `agent.transport_resume` for the moment of the return, so a
session's attempts line up exactly regardless of the device's wall clock or late batch delivery.
Read the transports of one start or resume against each other and against the API response: an API
response on a reused connection while WebSocket opens are slow means new connections, not the
network as a whole, were slow. Chromium, including the Android WebView, opens WebSockets to one
host one at a time, so there one attempt's `atMs + durationMs` bounds when the next could begin.
`client.deep_link_received` records that a native click or launch URL reached
JavaScript, except a launch URL a reload of the same window repeats; `client.deep_link_result` records `opened`, `targetMissing`, `invalid`,
`refreshFailed` or `superseded` and whether it refreshed the projection (`refreshed`). A missing received event
means the click never reached JavaScript or its batch was lost; investigate the Android intent and
Capacitor callback path separately.
