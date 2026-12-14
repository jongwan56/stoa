# Host jobs and automations

`stoa job` lets the local Host's Daemon act on schedules, events and webhooks: open an Agent Pane,
send a message to an existing conversation Pane, or run an ordinary shell command. Everything
happens outside Agent sessions and follows the [Agent principle](../product.md#agent-principle).

## Principles and boundaries

- **Sessions stay untouched.** A Pane a job opens is an ordinary Root Agent Pane. Jobs inject no
  `systemPrompt`, skills, MCP servers or `STOA_*` environment variables into an Agent session and
  parse no special tags from its answers.
- **Decisions stay with the person.** Approval and question requests are never declined or bypassed
  automatically; they reach the person through ordinary Stoa notifications.
- **A read-mostly dashboard.** Automations in the sidebar footer (`HostJobsDialog`) shows the
  connected Host's jobs, a summary of each definition, recent runs and files that failed to parse,
  and offers the immediate controls: enable or disable, run now, delete after confirmation and go to
  the linked Pane. When a job is linked to a Pane by `target: pane` or `paneTrigger`, that Pane's
  header (the app bar on compact screens) shows an automation chip (`PaneJobsButton`) whose popover
  enables or disables it, runs it and opens its details in `HostJobsDialog`. Creating and editing
  jobs, and reading a webhook's URL and secret, happen only in the local `.md` files and the
  `stoa job` CLI. Panes and Workspaces opened by a `target: open` job get no special marking and no
  automatic overwrite rules.
- **A stateless Server relay.** The Server stores no job definitions, run history or webhook
  secrets. It relays webhooks and dashboard reads and controls to the connected Daemon and keeps
  only a light count for the sidebar indicator (`HostJobsSummary`) in memory.

## Where things live

- Definitions: `<config>/jobs/<slug>.md` (UTF-8 Markdown with YAML front matter; at most 128 KiB per
  file and 32 KiB of body).
- Runtime state, payloads and worktrees: `<state>/jobs/<job-id>/`.
- Supporting SQLite state in `stoa.db`: `job_trigger_state`, `job_gate_state`, `job_hooks`,
  `job_runs`, `job_run_totals`, `job_run_starts`, `job_pane_anchors`.

Webhook secrets (`job_hooks`) live only in `stoa.db` (mode `0600`), never in the `.md` definition.

## Definition format

```markdown
---
id: 019a...
name: Daily PR Review
enabled: true
schedule:
  cron: "0 9 * * 1-5"
  timezone: America/New_York
  catchUp: auto
gate:
  command: "gh pr list --json number --jq 'length'"
  when: changed
target: open
agent: claude
cwd: /path/to/repo
workspace: Reviews
overlap: skip
dailyLimit: 20
---
Summarize only the open PRs that have new comments.
```

A file written by hand with an empty `id` gets a UUIDv7 written into it by the Daemon's scan, which
runs every 5 seconds. Scans retry failed file watches. Before replacing or deleting a definition
the Daemon checks its original contents again, including when automatically disabling a job.

## Triggers and gates

Re-enabling a job skips deadlines that passed while it was disabled. Its next future deadline stays scheduled.
For enabled jobs, a due schedule advances in the same SQLite transaction that records the run (including a
skip) and its gate state. Before that commit a restart reevaluates the trigger under its
catch-up policy. The shell gate may run again, so it should only observe state.
The scheduler can check gates for up to 10 different time or file jobs concurrently.
A job waiting on its gate keeps its deadline reserved until admission finishes.
Other jobs without gates and the dispatch of already queued runs do not wait for those checks.

| Trigger | Settings | Behavior |
| --- | --- | --- |
| `schedule` | `cron` with `timezone`, or `every` (`1m`..`31d`); `catchUp` (`auto` or `skip`) | Evaluated with `croner` and `jiff`. After sleep, `auto` makes up a missed run within half the period (2 minutes to 12 hours) |
| `once` | `at` (RFC 3339; the CLI also takes relative times such as `+10m` or `+2h`) | Makes up a missed run within 24 hours, runs once and then sets `enabled: false` |
| `file` | `path`, `glob`, `events` (`create`, `modify`, `delete`), `debounce` (default `5s`, `500ms`..`5m`) | Watched with `notify`. To prevent loops, this trigger ignores all changes during its run and for 10 seconds afterward, including external edits |
| `paneTrigger` | `pane` (`PaneId`), `on` (`finished`, `failed`, `approval`) | Queues turn transitions and approval requests separately from the live conversation stream |
| `jobTrigger` | `job` (name or ID), `on` (`completed`, `failed`, `any`) | Runs after another job ends, at most 10 links deep |
| `webhook` | `urlOnly`, or an optional `verify` command | The Server forwards `POST /api/hooks/{daemonId}/{hookId}` over the control connection; the Daemon verifies and runs it |

- **Webhook verification.** By default the Daemon compares, in constant time,
  `Authorization: Bearer <secret>`, `X-Stoa-Secret`, GitHub's `X-Hub-Signature-256` and Linear's
  `Linear-Signature`. `urlOnly: true` treats the secret URL itself as the credential. `verify` runs
  a shell command with a 5-second limit that receives the raw body on stdin and
  `STOA_HOOK_HEADERS`, `STOA_HOOK_SECRET`, `STOA_HOOK_URL` and `STOA_HOOK_METHOD`.
- **Server limits.** A webhook request may carry at most 256 KiB of body (`413` beyond) and 64
  headers totaling 16 KiB (`400`), and each hook takes 30 requests a minute (`429`). A Daemon takes
  at most 32 deliveries at once (`429`, 256 across all Daemons) and has 15 seconds to answer
  (`504`). A Daemon that is offline or not yet Ready answers `503`. Server logs mask the URL path as
  `/api/hooks/…`.
- **Shell gate (`gate`).** Before the target runs, a shell command runs with the user's login
  `PATH` (stdout up to 1 MiB, stderr 2 KiB; timeout 60 seconds by default and at most 3,600, including
  draining output pipes inherited by background processes, after which the process group is ended). `when` is `exit0`, `output`, `changed` or `new` (lines compared
  by an 8-byte SHA-256 hash each).

## Targets and control

| `target` | Behavior |
| --- | --- |
| `open` (default) | Opens an ordinary Root Agent Pane by the same path as `stoa pane open` and sends the body. With a `workspace` ID or name it opens a new Tab in the matching Workspace, or creates a Workspace of that name. `model`, `mode`, `effort` and `options` apply to the session only, and `notifications` (`all` or `questions`) sets the opened Pane's notification mode |
| `pane` | Sends the body to the given conversation Pane. A Pane that is running or waiting on an approval is not interrupted: the run waits until it is idle (`waiting_pane`). Changing the configured Pane detaches the previous session and Workspace. If a live Pane refuses delivery, the run fails. When the Pane was closed, the native session of its saved anchor (`job_pane_anchors`) is resumed in the Workspace the Pane was last seen in by a run (its Tab can move to another Workspace), or, only if the Host cannot start that session, a fresh session opens in that Workspace. A session already open or starting elsewhere never causes a retry in a fresh session |
| `command` | Runs an ordinary shell command in `cwd` (or the worktree), with stdout kept up to 256 KiB, stderr 16 KiB and a default timeout of an hour. Only this target receives `STOA_JOB_ID`, `STOA_JOB_NAME`, `STOA_JOB_RUN`, `STOA_JOB_TRIGGER`, `STOA_JOB_DIR`, `STOA_JOB_GATE_OUTPUT`, `STOA_JOB_FILES`, `STOA_JOB_WEBHOOK_BODY_FILE` and `STOA_JOB_WEBHOOK_HEADERS` |

- **Command inputs.** If the Host cannot prepare a command's state directory, gate output or
  webhook payload, the run fails before starting the command.
- **Payloads.** `{{gate.output}}`, `{{files}}`, `{{webhook.body}}`, `{{webhook.headers}}` and
  `{{trigger}}` in the body are replaced once. Inserted values stay literal. A trailing newline of `{{gate.output}}` and
  `{{webhook.body}}` is dropped inline. Without placeholders, trigger data is appended as is, with
  no Stoa wording around it. Data over 32 KiB is written to `<state>/jobs/<id>/payloads/` and only
  the path is passed.
- **Run errors and skip reasons.** `job_runs.error` and `summary` are rendered in the Host's
  language when recorded. Stoa's own sentences (a failed turn, a closed Pane, a command's exit code
  or timeout, a Daemon restart, a skip because of the gate, expiry, `maxRuns`, `dailyLimit`,
  `overlap` or chain depth) also keep their key and values (`LocalizedText`) in
  `error_localized` and `summary_localized`, and the Web shows them in its own language through
  `HostJobRun.errorLocalized`/`summaryLocalized` and
  `HostJobSummary.lastRunErrorLocalized`/`lastRunSummaryLocalized`. Other words, such as a
  command's output and stderr or Git and operating system errors, are shown as they are, also when
  they fill a slot in a sentence ([Languages](languages.md#words-several-people-read)).
- **Invalid job files.** Why a file could not be read or validated (front matter, a field's value,
  a duplicate ID or name) is kept as Stoa's sentence and rendered in the language of the device that
  asks for the list (`HostInvalidJobFile.error`). The `stoa job` CLI shows it in the Host's
  language.
- **Isolation and limits.** `isolation: worktree` creates a detached Git worktree at
  `<state>/jobs/<id>/worktrees/run-<N>`. Jobs support `overlap` (`skip`, `queue`, `parallel`),
  `dailyLimit`, `maxRuns` (at most 500; reaching it disables the job) and `expiresAt` (disables the
  job when reached). A Host runs at most 10 jobs at once, not counting runs waiting on an approval.
  Queued runs keep the definition that passed admission. A `pane` run rechecks the configured
  target at dispatch and after waiting for a busy Pane. Detaching the target before delivery
  fails the run without sending to either Pane. Once delivery starts, a target edit waits for
  that handoff. The Agent can finish its turn independently.
  Once a session resumes in a new Pane, that Pane supplies subsequent native session and working
  directory changes. Events from the original Pane cannot replace the resumed session.
  With `overlap: skip`, another trigger is skipped while a run is queued or running.
  One SQLite transaction assigns the run number and checks limits before queuing a run. The Host
  keeps unfinished runs and the latest 500 finished records per job. Lifetime totals and recent
  start counts are independent of that history and are initialized from surviving records on upgrade.

## Daemon restarts and upgrades

- **Reattaching Pane runs.** When an `open` or `pane` run delivers its prompt, `job_runs` records the
  delivery (`dispatched = 1`) and the number of turns completed just before it
  (`before_completed_turns`). After a Daemon restart such a run is not failed: once the initial
  `ReconcileStoredState` and Agent Host recovery are done, it reattaches to the surviving Agent Pane,
  follows it to completion or failure and continues any `jobTrigger` chain. Only runs stopped before
  their prompt was delivered, and `command` runs whose child process is gone, are closed as failed.
- **No gaps for `paneTrigger`.** Recovery after a restart first fills in each Pane's state
  (`Running` or `Idle`) from `StatusSnapshot`, so a turn that was running across the restart is seen
  to end. A turn that ended while the Daemon was briefly down is detected by comparing the Agent
  Host replay (`replayedCompletedTurns`) with the stored `completedTurns`, so `finished` and
  `failed` triggers are not missed.
- **Draining shell work before an upgrade.** A Daemon `upgrade` started by the Server pauses new
  shell jobs and waits up to 60 seconds for running `command` jobs and shell gates to finish before
  swapping. If they do not finish in time, the upgrade is postponed rather than cutting shell work
  off. Pane jobs reattach after a restart, so they do not hold up an upgrade.

## CLI

```sh
stoa job list [--json]
stoa job show <name-or-id> [--json]
stoa job create --name <name> [--cron ... | --every ... | --at ... | --watch ... | --on-pane ... | --after-job ... | --webhook] [--gate ... --gate-when ...] [--agent ... | --pane ... | --command ...] [--prompt ...]
stoa job create --from-file <file.md | ->
stoa job update <name-or-id> [--cron ... | --every ... | --gate ... | --clear-gate | --prompt ... | --from-file ...]
stoa job path [--json]
stoa job enable <name-or-id>
stoa job disable <name-or-id>
stoa job run <name-or-id> [--skip-gate]
stoa job runs [<name-or-id>] [--limit 20]
stoa job hook <name-or-id> [--rotate]
stoa job delete <name-or-id>
```
