# Languages

Stoa speaks English and Korean. English is the default and holds every sentence; each catalog has
the same sentences in every language, which the tests check.

## Which language a person reads

- **Web** (browser, Desktop and Android shells): the language chosen in Settings › Language on this
  device (`stoa.language` in `localStorage`), else the first supported language the browser
  prefers, else English. Changing it reloads the page.
- **Desktop and Android shells' own text** (menus, permission prompts, notification channels):
  the operating system's language.
- **Server**: each HTTP request answers in the language of `?language=` or `Accept-Language`,
  which the Web sets on every request and WebSocket; without one it answers in English.
- **Daemon**: an answer to a device's request is in that device's language. The Server names it
  in the sealed request (`SealedHostRpc.language`) and in the Agent relay `attach` frame. Direct
  routes, which name no language, answer in the Host's language.
- **Host's language**: `STOA_LANGUAGE` (`en` or `ko`) when set, else the operating system's.
  The Daemon uses it for work no device asked for, such as recovery after a restart.

Blocking work keeps the language of the request that started it: the Server and the Daemon start
it with `stoa_text::spawn_blocking`, and their `clippy.toml` disallows `tokio::task::spawn_blocking`.

## Words several people read

A request's answer goes to one device, so it is written in that device's language. Words that
reach several devices at once, or are stored and read later, cannot be:

- Messages from the Server or a Host to several devices carry the sentence's key and slot values
  with the sender's rendering (`LocalizedText` in `crates/protocol`); the Web shows them with
  `localizedText()` in its own language and falls back to the rendering for keys it does not know.
  Daemon maintenance progress works this way.
- Agent Pane messages follow the Agent Pane's own convention: a fallback string with a sibling
  `…Text` field (`{ kind, params }`) that `agentText()` renders. A Host sentence (`AgentText` in
  `crates/protocol`) names its key in `crates/text/resources` in full as its `kind`
  (`daemonAgents.recovery.reconnecting`); `agentText()` reads the `daemon` and `daemonAgents`
  catalogs by full key and every other kind under the Pane's `agentText.` group. The Daemon makes
  the pair with `stoa_protocol::agent_text!("area.key", name = value)`, which returns the sentence in
  the language of the work in progress and the `AgentText`, so the two cannot drift. The Host
  sends them for:
  - why a Pane cannot take input (`AgentRuntimeMetadata.blockedReason` / `blockedReasonText`),
  - a failed turn (`turn_failed`'s `error` / `errorText`, kept as the timeline error's
    `message` / `messageText`),
  - an Agent message with no attachment (`AgentDaemonMessage::Error`'s `messageText`),
  - a terminal command's agent that did not start (`launch.failed`'s `messageText`; `launchStatus`
    renders the kept sentence in the asking device's language),
  - the Host's agent inventory (`HostAgent.error` / `errorText`),
  - Stoa's conversation: an activity entry (`text` / `textText`, kept in
    `conversation_entries.text_text`) and a failed answer (`error`'s `messageText`). The companion
    works in the language of the device whose message or voice it answers; the model reads the
    entry's `text`.
- An error in the Host's words keeps its sentence as data: `DaemonError::said(agent_text!(…))`, and
  `HistoryUnavailable` holds a `Message` that is either a sentence or someone else's words. It
  renders when shown, in the language of the work in progress, and `DaemonError::text()` (or
  `message()`) gives the sentence to the blocked reason, turn failure, conversation error,
  launch failure, job run or invalid job file built from it, including the typed errors
  (`AgentHost` codes, `AgentHostUpdateRequired`, `AgentRecovering`). An agent's, a provider's or the operating
  system's words, and a failed local operation (`LocalIo`, Stoa's words joined to the system's),
  carry no `…Text`.
- A blocked reason or launch failure that answers one request is rendered from its `AgentText` in
  the asking device's language.
- A job run's error and the reason it was skipped keep their `Message`: the Host's sentence is
  stored as a `LocalizedText` (`job_runs.error_localized`, `summary_localized`) beside its
  rendering (`error`, `summary`) and reaches the Web as `HostJobRun.errorLocalized` /
  `summaryLocalized` and `HostJobSummary.lastRunErrorLocalized` / `lastRunSummaryLocalized`; the
  command's output and other words keep the text alone, as do runs recorded before it.
- Why a job file is invalid is kept as a `Message` and rendered in the language of the device
  that asks for the list.
- A Git transfer's outcome is kept per operation ID as success or a `Message` and rendered on each
  answer, so asking again with the same ID reads in the asking device's language.
- Still in the Host's language for every reader: the error a Codex slash-command notice quotes
  (`codex.command.*Failed`'s `error` value) and the error a job's gate failed with
  (`daemon.jobs.skip.gateError`'s `error` value), since a slot holds words rather than a sentence.
- `stoa job` prints a run's summary and error from the kept sentence, in its own language, rather
  than the rendering stored in the language of the device that started the run.
- Notices (agent finished, asked, failed) are sealed once for all of a person's devices, so the
  Host writes them in every supported language and each client picks its own. An Android
  installation's copy is sealed for that installation alone, in the language its app delivered
  with its notification key; the Server's generic Push text uses the language the app registered
  with.

## What the model reads

Prompts, tool descriptions and tool results for Stoa's own assistant and title generation are
English in code. They tell the model to answer in the language the person writes in and to title
a conversation in its own language.

## Catalogs

| Words | Catalog |
| --- | --- |
| Agent Pane | `packages/agent-core/src/i18n/resources/<language>.json` |
| Rest of the Web, one file per area (`demo.json` is read only by the static demo) | `apps/web/src/i18n/resources/<language>/<area>.json` |
| Server and Daemon (also loaded by the Web, and `daemon`/`daemonAgents` by the Agent Pane) | `crates/text/resources/<language>/{server,daemon,daemonAgents}.json` |
| Desktop shell | `apps/desktop/src-tauri/src/i18n.rs`, `*.lproj/InfoPlist.strings` |
| Android shell | `apps/android/android/app/src/main/res/values*/strings.xml` |

Sentences are nested under dotted keys. `{{name}}` marks a slot; a numeric `count` chooses between
`key_one` and `key_other`. Write whole sentences with slots rather than joining fragments, so each
language can order its words. Code names a sentence by its key: `text("area.key", { name })` in
TypeScript, `stoa_text::text!("area.key", name = value)` in Rust, and
`stoa_protocol::localized!` for a `LocalizedText` or `stoa_protocol::agent_text!` for an
`AgentText`.

`apps/web/src/i18n/text.test.ts`, `cargo test -p stoa-text` and `ui-vocabulary.test.ts` check
that every language has the same sentences, that every key the code names exists, that Web
sources hold no Korean outside the catalogs, and that each language follows its
[UI vocabulary](../../DESIGN.md#ui-vocabulary).

## Adding a language

Add the language to `Language` in `crates/text` and `LANGUAGES` in
`packages/agent-core/src/i18n/language.ts`, a file for every catalog above, its name in the
Settings language menu, and the Desktop and Android shells' strings.
