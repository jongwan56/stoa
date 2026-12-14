# Workspace, Tab and Pane AI identity

The Daemon writes titles and short descriptions for Workspaces, Tabs and Panes from their activity.
The Server stores them alongside manual titles and Agent Panes' native titles. A Pane title is
Stoa's label for telling sessions apart from outside them. The Web shows, in order: the manual
title, a native title a person set, the AI title, a native title the agent made up itself, and the
default title. A name a person types for an Agent Pane goes into the agent's own place for a session
name, when it has one, and becomes a native title a person set rather than a Stoa manual title.
Titles Stoa generates are never written into agent sessions.

The Host writes titles and seals titles, descriptions, manual names and native titles with its Host
key. The Web and the Daemon open the values they need to show names and decide between them. Stoa
changes a CLI's session name only to pass a name a person typed in Stoa to the agent's own rename.
The Daemon compares native titles with the stored identity where the values are open and writes an
update only at the matching `identity_revision`.

## Title settings

- Each Host has a **Titles** setting: on or off, the agent to use (Codex or Claude Code installed on
  that Host), the model and the effort. It is Stoa's setting, kept in the Daemon state's
  `agent-providers/config.json` (`titles`), and never written to the agent's settings files. The Web's
  Host settings change it with `hostAgents`' `setTitles`; the Daemon reports it with the Host's agent
  list (`HostAgentInventory.titles`). An empty model or effort means the agent's default.
- Until someone sets it, titles are off (Codex, low effort). Turning them on generates with the
  agent, model and effort chosen then.
- While off, nothing is generated, and existing AI titles and descriptions are cleared with empty
  identities, as in [clearing](#input) (500 per request). Panes show the agent's title or the
  default title, Workspaces and Tabs their default names. Turning off also empties the fingerprint
  cache, so turning back on regenerates every item with activity.

## Generation

- Both agents are used only when the agent launches as itself (the default launch, or the agent's
  executable with no arguments), as for the [assistant](conversation.md#daemon); any other agent
  does not appear in the Titles list. Codex starts with OpenTelemetry export off, so facts never
  reach the person's collector. What each agent always adds and cannot turn off still reaches the
  model (Codex's global instructions in `$CODEX_HOME/AGENTS.md` and skill descriptions, the user
  settings Claude Code keeps under `--safe-mode`). Claude Code updates `~/.claude.json` itself, as
  on any run.
- Codex: the Daemon briefly starts `codex app-server` and asks in an unsaved (`ephemeral`) thread,
  using the Host Codex's `config.toml` as is (model provider, endpoint, authentication). The sandbox
  is read-only, approval is `on-request` and web search is off; a request for input ends in failure.
  The thread uses one short sentence (`You write concise JSON answers from supplied data.`) instead
  of Codex's default instructions, reads no project documents (`AGENTS.md`), turns off features
  titles do not need (tools, plugins, apps, memories and others; the same set as the assistant) and
  every MCP server in the Codex settings (names read with `config/read`; if that fails, generation
  fails), and calls no `notify` program. Most of a call's input would otherwise be that default
  load rather than facts, so this roughly halves the input per call. Codex ignores feature names it
  does not know. A structured answer that does not match the schema is retried up to twice.
- Claude Code: one run of `claude --print --output-format=json --json-schema=…` with the same
  executable and environment as Agent Panes. It uses Claude Code's login, settings and model
  selection, but `--no-session-persistence` keeps it out of the session list, `--safe-mode` turns off
  CLAUDE.md, skills, plugins, hooks and MCP servers, and `--strict-mcp-config`, an empty `--tools=`
  and `--permission-mode=dontAsk` leave it no tools. The short sentence and the title instructions
  replace the default system prompt via `--system-prompt`. The answer is `structured_output`.
- If the chosen agent is off or missing on the Host, generation fails and the Workspace follows the
  backoff below.
- A request holds only the short title instructions, the facts and the JSON schema. A Pane target
  includes its name (`name`) only when it has a manual title or a native title a person set, so the
  title agrees with it; Workspace and Tab manual titles are not included. The whole call is limited
  to 60 seconds. The session is closed afterwards and creates no Agent Pane or conversation record.
- The instructions ask for the requested targets' titles and descriptions only, and treat the JSON
  received as data, not instructions. Titles and descriptions are in the language of what they
  summarise: for a Pane, the language the person writes requests in; for a Tab or Workspace, the
  language of its children's titles and descriptions. Only a target with no conversation (a
  Terminal and the like) is written in the Host's language (`STOA_LANGUAGE`, else the system
  language). A title is a name that lets a person with many sessions side by side recall what each
  is about and what it is doing now without opening it.
  - A Pane title has the form `<main line>: <current step>`, about 20–45 characters in Korean,
    Chinese or Japanese and about 30–70 characters in languages written with spaces. The main line
    names the session's work concretely as it is now (when a question has grown into a change, the
    change) and changes only when the session as a whole moves to other work. The current step
    follows the recent requests and the latest answer: what is being changed or tried, or what was
    found or decided. The first request is only background.
  - Titles use plain phrases for one piece of work, not headlines; they name things by what they
    are rather than by references only the conversation defines ("option 1"); words like review,
    check, analysis or status never stand in for the content; waiting is mentioned only together
    with what is awaited.
  - A Pane description says in one or two sentences how far the work has come (what was found,
    decided, changed or is awaited).
  - A Workspace title names the project or area, and a Tab title with several Panes names what its
    Panes do together, in the same style. They draw on the children's main lines (before `:`), never
    their current steps, and do not list what each child does. People find their way by these names,
    so the existing title stays while the children still share that work.
- A Tab with one Pane is that Pane. It gets no title of its own: the Pane's title and description
  (or the Pane's name a person set) are copied into the same result, so the sidebar, Tab strip,
  notifications, closed items and search show the Pane's title for the Tab, and the Workspace sees
  the Pane rather than the Tab as its child. When the copy goes stale (for example the Pane was
  renamed), it is updated without the model. A Tab with a name a person set is not copied over.
- Error logs never contain credentials or model answer bodies; a Claude Code failure logs only the
  result's `subtype`. The generation start log records only the number of targets and the input
  size in bytes.

## Observation and schedule

- The Daemon reads its Workspace and Tab snapshot and existing identities from
  `GET /api/daemons/{id}/identities` every 6 seconds and observes local activity every 2 seconds. It
  observes Terminal, Root Agent and Subagent Panes, not Git or work Panes.
- Titles are made when a person would look at them again. An Agent with a first request is named
  2 seconds after it settles, even while running. A Pane whose answer changed because a turn ended
  is regenerated 2 seconds later. A change that did not end a turn (a new request, a Terminal
  workload) regenerates only once it has lasted 2 minutes. So short turns are named once when they
  end, and long work shows what it is doing now in the sidebar. Structure changes and clearing
  apply after 2 seconds. Nothing is generated without a change. A Pane that is preparing or
  recovering is deferred on its own.
- Across the Host, one call runs at a time and calls start at least 10 seconds apart. Items ready in
  several Workspaces meanwhile are joined into one call (up to 6 Panes and 12 items, and twice one
  Workspace plan's input limit). A call takes about 2 seconds per item and must finish within a
  minute, so the item count also bounds calls when many plans only rename Workspaces after a
  structure change. Joined plans number their targets consecutively and the results are split back
  per Workspace; only a Workspace left with missing answers counts as failed. A failed Workspace
  waits 10 seconds, doubling up to 5 minutes, while other Workspaces keep generating.
- Moving or removing structure updates the affected parents, but reordering Tabs or resizing splits
  never calls the model. If a request or Terminal workload changes during generation, only that
  Pane's result and its parents' are discarded. A plain completion does not discard the first title;
  it becomes the next update's target.

## Input

- One Workspace plan updates up to 6 changed Panes together with the related Tabs and Workspace.
- An Agent Pane contributes its first request (300 characters), its 4 latest requests after that
  (300 characters each, newest last) and, when not running, the last final answer after the latest
  request. Answers of turns started by a finished background task or a message from another session
  count too, since they move the work on. An answer over 700 characters keeps its first 400 and last
  300 characters, because the current state is usually at the end. Requests are the person's
  messages only; messages from subagents or other sessions are not requests. Streaming answers, tool
  events and plain state changes stay out of the fingerprint.
- A parent gets at most 4 children (the request's targets first, the others as their existing short
  summaries), the number of children left out and its own existing summary, so incomplete context is
  not mistaken for the whole.
- The model sees short request-local numbers instead of UUIDs, and the facts stay within 24 KiB.
  Beyond that, strings are cut to 120, then 60, then 30 characters and `contextTruncated` is set;
  if it is still too large, the plan is dropped.
- Initial names such as `Workspace`, `Workspace <number>`, `Terminal`, `Agent`, `Codex` and
  `Subagent` are not passed as titles to keep. If an item with meaningful activity has a default
  name cached, it is regenerated even with the same input; if the model returns a default name, that
  counts as a failure and is retried after the backoff. A Terminal running nothing with its default
  name, and manual titles, are not repaired this way.
- A Terminal Host that advertises `identityWorkloads` in its Welcome offers a read-only workload
  query: the executable names of up to 12 processes under the shell that have run for 20 seconds or
  more. Command arguments, environment variables and scrollback are never sent, so descriptions do
  not guess purposes the executable name alone does not reveal. Shells (`zsh`, `bash`, `sh`,
  `fish`), `sleep`, `ps` and on Windows `cmd.exe`, `powershell.exe`, `pwsh.exe` and `conhost.exe`
  are left out. The query runs every 10 seconds. On a Terminal Host without it, only Terminal
  observation pauses and Agent generation continues; the Terminal Host is never replaced
  automatically.
- A Terminal running nothing is no evidence for a parent's summary. A parent container whose
  children are only idle Terminals and idle items has its AI title and description cleared without
  the model, so the Web shows its default title. Clearing sends an identity with both title and
  description empty, and also clears an item whose AI title was a default name.

Successful fingerprints and identities are saved atomically to `identity-cache-v2.json` in the
Daemon state; raw activity is not. After a restart the same input is not regenerated and newly
changed items go first.

## Storing and applying

- The Server keeps `sealed_ai_title`, `sealed_ai_description`, `sealed_manual_title` and
  `identity_revision` on `workspaces`, `tabs` and `panes` rows, and `sealed_native_title` and
  `native_title_named` on `panes`. Identity changes are independent of the layout revision, and
  deleting a row deletes its identity.
- An AI result holds at most 80 characters of title and 240 of description, no control characters,
  and at most 500 identities per request; the Daemon checks this before sealing. The Server checks
  Daemon ownership, the source Workspace and Tab revisions and Pane membership in one transaction
  before applying (`POST /api/daemons/{id}/identities`). AI results do not raise
  `identity_revision`.
- Manual titles change through `POST /api/identities`. The Web trims the title, accepts at most 80
  characters without control characters, and seals it; an empty value clears it so the native or AI
  title shows again. A different `identity_revision` gets 409. Descriptions keep updating
  independently of manual titles.
- A Root Agent Pane's manual title becomes the agent session's name. On every identity read the
  Daemon finds Root Agent Panes with a manual title whose session has a first request, and writes
  the name into the session through the Agent Host's `renameSession`, the agent's own rename. When
  the agent takes it, the Daemon writes the name as a native title a person set and clears the
  manual title in one sealed write at the Pane's revision
  (`POST /api/daemons/{id}/identities/{pane}/native`, which raises `identity_revision`). From then on
  the Pane shows the same name as the CLI. A rename in a terminal is followed when the agent's record
  says a person set it (Claude Code); otherwise (Codex) it sits below Stoa's AI title. The name lives
  only in the agent's record, so clearing it in Stoa does not remove it; the CLI cannot remove it
  either.
  - Claude Code: the runtime starts the session's process if needed and sends the
    `rename_session` control request (`source: "host"`). Claude Code writes `custom-title` and
    `custom-title.json` as for the person's `/rename`, reports the name, and stops making up titles
    for that session.
  - Codex: `thread/name/set`; a thread waiting for first use or closed for idleness restarts its
    app-server.
  - ACP agents: a client cannot name a session, so the manual title stays Stoa's.
  - A Pane with no session record yet (no first request) is named after its first request. When the
    session does not take the name (Host offline, the process just starting), the manual title shows
    as Stoa's and the Daemon offers it again after 5 minutes. Subagent Pane names are Stoa's. A Fork
    Pane is a Root Agent Pane with its own session and is named the same way.
- Titles Stoa generates never go into agent sessions; an agent's session record and its CLI's
  session list hold only names the agent or a person set.
- A native title is the title the agent itself keeps for the session. For Claude Code it is the
  transcript's last `custom-title` (`/rename`), else its last `ai-title` (which Claude Code makes up
  from the first prompt); when a running Claude Code reports a session name
  (`system/session_title_changed`, sent at start for named sessions and copies), that name becomes
  the title at once, like `custom-title`, and is not a conversation line. For Codex it is the thread
  name (`Thread.name` from `thread/read`, `thread/name/updated`); for ACP agents (Antigravity
  included) the `title` of `session_info_update`. Renaming the same session in a terminal shows in
  the open Pane within seconds. The Agent Host reports it as `nativeTitle` in the agent payload; the
  Daemon replaces control characters, cuts it to 200 characters, seals it and writes it with
  `POST /api/daemons/{id}/identities/{pane}/native` whenever it differs from the stored identity,
  and the Server announces `identitiesChanged`. Only Root Agent Panes take native titles, and a Pane
  that becomes another kind loses its native title and AI identity. While a session has not read its
  record yet (a Codex thread waiting for first use) the Agent Host leaves `nativeTitle` out, so the
  Pane keeps the name it showed; `null` means the agent keeps no name.
- Whether a native title was set by a person (`native_title_named`) is known only when the agent's
  record tells; it travels as `nativeTitleNamed` in the agent payload. For Claude Code,
  `custom-title` and `session_title_changed` are a person's and `ai-title` is not. The exception is
  the name a forked or branched session is born with (a `custom-title` recorded right after the
  copied conversation, before the session's first message, such as `/branch`'s "… (Branch)"), which
  Claude Code set; only a later name is a person's. When the record can be read, this judgement
  overrides an earlier one the Agent Host kept. An ACP agent's `title` is the agent's. Codex thread
  names are not reported either way, because a rename cannot be told apart from a name the Codex
  terminal made up.
  - The Daemon writes a new title as reported, and as not set by a person when the report does not
    say. For an unchanged title, the flag can drop to not set by a person but never rise, and stays
    as it is when the report does not say.
  - The Daemon writes again whenever the Server's identity and its own title or flag differ,
    including after a disconnection.
- The Daemon shares a Root Agent Pane's name with the Agent Host through `setTitle`: the manual
  title, a native title a person set, a meaningful AI title (one with a description), then the native
  title. Until then the Agent Pane shows the provisional title the Host derived from the first
  message. If the titles differ because the Host restarted or did not take the title, the Daemon
  sends it again after 5 minutes. When no name is left to show (for example AI titles cleared by
  turning Titles off), it withdraws the shared name with `setTitle(null)`.
- Opening Git from a Pane gives the Git Pane the AI title `Git · <repository>`, and renames a
  one-Pane Tab still named `Terminal` to `Git · <repository>`.

## Web

- The Web never polls `/api/identities`. The Server sends `identitiesChanged`
  ([Control protocol](control-protocol.md)) after storing AI results, changing manual or native
  titles, Agent and Git conversions and restoring closed items, and the Web reads the list once on
  that signal and on every control Welcome. Changes made while disconnected are not replayed, so the
  read on reconnection covers them.
- The Web also reads when the page loads. Signals during a read merge into one more read. A failed
  read is not retried on a clock; the next signal, Welcome or showing of the window reads again. A
  hidden window does not read and reads when shown again; an identical response does not
  re-render. A manual edit is followed by an immediate read.
- Default titles come from content, like a terminal app's tabs. A Terminal Pane shows the last
  component of its current directory (`~` for home, see
  [Terminal directory](control-protocol.md#terminal-directories)), or `Terminal` without a report. An
  Agent Pane shows the provisional title the Host derived from the first message; other Panes show
  their kind. A Tab whose stored name is `Terminal` or `Fork` (names Stoa gave it) shows the title of
  its first Pane in layout order; any other stored name is shown as is.
- The description is the title's tooltip. In the mobile work-switching Drawer, Pane rows also show
  it, up to two lines.
- Titles are edited with **Rename** in the context menu, a double click on the title, or the `…`
  menu on mobile.

When a Pane moves into a new Tab, the Server copies the original Tab's sealed name, manual title and
AI title and description to the new Tab. If other Panes remain in the original Tab, it keeps its
title too. Splitting an existing Tab or moving a Pane into one keeps that Tab's title. A new Fork Tab
inherits no name and uses Fork's default name.
