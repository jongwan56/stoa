# Windows Desktop diagnostics

The Windows Desktop app records local diagnostics for the failure where hosted content keeps
updating but mouse or keyboard input, or closing the native window, stops working. They are part of
the Desktop executable; a hosted Web deployment does not change them. Desktop on both macOS and
Windows also reports [WebView process metrics](#webview-process-metrics) through the hosted Web.

## Automatic collection

Each launch creates `%LOCALAPPDATA%\Stoa\diagnostics\desktop\<timestamp>-<pid>\`.
There is no switch to enable before reproducing a problem. The installed Daemon is not involved.

| File | Evidence |
| --- | --- |
| `session.json` | Desktop version, source commit, process ID and start time |
| `app.jsonl` | Probe readiness/failures, WebView runtime version/browser PID, browser input counters, frame/loop timing, focus, blocking CSS/inert/modal state, WebView process failures, close/exit lifecycle |
| `monitor.jsonl` | Independent Windows message-pump probes, Tauri main-thread heartbeat age, native input counts, browser heartbeat age, focus/capture HWNDs, operation in progress, dropped log records, capture results and the OS process exit code |
| `capture-<attempt>-<pid>.dmp` | Automatically captured thread stacks, contexts, modules and unloaded-module information |
| `state.bin` | Fixed-size shared numeric state; the monitor can read it even when the app's UI thread or IPC stops |
| `completed` / `recovery.json` | Monitor completion, or an unfinished prior session discovered on next launch |

JSON Lines timestamps are Unix milliseconds (`timestampMs`); `tick` and age fields use the
Windows monotonic uptime clock. Read records from the same session together with the hosted
[client telemetry](telemetry.md), which the hosted Web exports as
OpenTelemetry logs and metrics through the Server to the collector. The native version and Web
version are different release identifiers.

The browser probe is injected before the hosted application starts and runs in the main frame of
every page but the bundled start page; only a registered Server's page may report (its
`server-bridge` capability, which the app's command handler checks against the Server list again,
since a removed Server keeps it until restart). Every two seconds it reports counts of pointer-down,
wheel, keyboard, click and scroll events, frame progress, loop lag and content-free DOM blocking
state. Capture listeners observe input without preventing its default action. There is only one
outstanding native report, even when the receiving UI thread hangs. The native hook observes only
the app's UI thread and counts input addressed to WebView child windows; it never hooks other apps.

A separate, hidden monitor process probes the native window every second. Its checks do not
depend on JavaScript or Tauri IPC. It records an incident, and captures dumps once per continuous
incident, when:

- the UI thread stays unresponsive for five seconds (`ui_hang`, or `close_hang` while closing);
- a foreground window's browser heartbeat is missing after the 30-second startup grace
  (`browser_probe_missing`) or is 15 seconds old (`browser_heartbeat_stale`);
- three or more native inputs reach no DOM handler for five seconds (`input_delivery_stalled`);
- a foreground window renders no frame for 15 seconds (`render_stalled`).

Browser checks apply only while the main frame shows a registered Server's page; on the bundled
start page only `ui_hang` and `close_hang` apply. `navigation` records `probed`, and `native_health` records
`probedPage`.

Background or hidden windows, navigation and long suspend/resume gaps reset the baselines. Read the
recorded counters and focus/capture state before interpreting an input-delivery incident:
system/native handling can legitimately consume some input.

An incident captures the Desktop process first, then its WebView browser and up to four remaining
WebView child processes, prioritizing renderers from the recorded WebView process inventory.
A native exception or Rust panic requests a capture before allowing
termination to continue, with an eight-second maximum wait. WebView's `ProcessFailed` callback
records kind, reason and exit code. The independent monitor records whether a process ended
after the event-loop exit callback and its actual exit code; a close request alone is not a
clean exit. A `recovery.json` on the next launch covers termination of both app and monitor before
they could finish the ledger.

## WebView process metrics

On macOS and Windows the Desktop shell offers the `processMetricsV1` capability and the
`webview_process_metrics` command. Independent of the local flight recorder above, the hosted
Web reads it at every 60-second OpenTelemetry metric export and reports, per process,
`stoa.webview.process.memory` (bytes) and `stoa.webview.process.cpu` (CPU time per wall
second since the previous read; one busy core is 1) with `process.pid` and
`stoa.webview.process.kind`. This is always on and needs no setup.

| Platform | Processes (`kind`) | Memory | CPU |
| --- | --- | --- | --- |
| macOS | the main window's `webContent` process and, where WebKit reports it, its `gpu` process | physical footprint | `proc_pid_rusage` user + system time |
| Windows | every process of the main window's WebView2 environment: `browser`, `renderer`, `gpu`, `utility`, `sandboxHelper` and the like | private bytes | `GetProcessTimes` user + kernel time |

A process's first read has no CPU value. The command returns only numbers and fixed labels.

## Limits and storage

Application and monitor logs each retain the current and previous 2 MiB file. The event queue
is bounded at 128 records and records its drop count. There are at most three automatic hang
capture attempts per session, with a native exception/panic given priority. Completed dumps must
fit the 96 MiB session dump budget. A worker is cancelled and its partial dump removed if it
exceeds 32 MiB or six seconds. The monitor keeps running while a separate worker writes a dump;
a Windows job closes that worker if the monitor exits. Capture failures and exhausted budgets
are recorded rather than silently presented as successful captures.

At launch, retention removes the oldest completed sessions until fewer than five remain and
their total is below 256 MiB. Active sessions and manually collected files elsewhere under
`Stoa\diagnostics` are preserved. An unfinished session is considered inactive only when its
process identity (PID and process creation time) no longer matches a running process.

Structured logs contain numeric/boolean health signals and fixed diagnostic labels, not key
values, URLs, selectors, prompts, responses or DOM text. Minidumps contain stack memory and can
therefore contain application data; they stay on this PC and are not uploaded by this collector.
Full heaps are not requested. Forced termination or Windows fail-fast can bypass the native
exception callback; the independently recorded exit and preceding health samples remain useful,
but a stack dump requires the target process to still exist. Disk/write failures and disabled
probes are visible as collector failures rather than evidence of a healthy app.

## Investigation and validation

Start with `session.json`, probe-ready/failure records and `monitor.jsonl` incidents. Compare
native responsiveness with browser heartbeat/frame progress and input counters. A steady Web
frame stream does not establish that the native input path is healthy. Operation IDs are
`1=native_environment`, `2=external_url_open`, `3=Windows titlebar resize`; a dump supplies the
actual blocking stack. Open the matching dump in WinDbg and inspect all thread stacks, not just
the current thread. Retain the exact Desktop executable and its matching PDB from an explicitly
requested Windows release build. Desktop's release profile preserves function/line symbols.

`cargo test -p stoa-desktop` includes portable detection, schema and log-retention tests. On
Windows it also creates disposable hidden native windows and helper processes to verify a real
blocked UI thread produces a valid minidump with thread contexts, the crash handshake completes,
and the monitor survives an abrupt parent exit. These tests do not start the installed app,
connect to production, or modify a Daemon. Browser QA must check real input propagation, blocking
CSS/inert observation, numeric-only reports and the one-request bound with a nonresponding bridge.
