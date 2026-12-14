# Stoa assistant

The assistant is Stoa's helper that talks across a Host's Agent Panes. The UI calls it the
Assistant; code and wire call it `conversation` (the Daemon's code also calls it the companion). A
person asks it about their Panes' state and has it open new Agent Panes, send messages to Panes and
answer approvals and questions. It is a Stoa feature outside every agent session, not an agent
session itself ([Agent principle](../product.md#agent-principle)). The same conversation continues by
text and by voice.

The assistant's `find_panes` gets the sealed summaries and recovery structure of closed items from
the Daemon API; the Daemon opens the summaries, paths and Agent identities on the Host and queries
session records.

## Principles

- The assistant checks and controls Stoa. It tells the person what a Pane and its agent are doing
  and performs the Stoa operations the person asks for (open, send, answer an approval or question,
  stop, show on screen). It does not do the work itself: it reads only as much as the question
  needs, does not research or analyse the work's content, and does not suggest next steps or
  actions of its own. Work goes to the agent in that Pane.
- A message that enters a session is the person's. When the person gives the exact sentence, the
  assistant sends it unchanged. When the person states the content ("ask it to …"), the assistant
  sends those words directly as the instruction (for example "Summarise it again as of now"). When
  the assistant would have to compose the content, it shows it and sends only after the person
  confirms. It never adds guidance, context, summaries or greetings. After sending, it says which
  Pane got what. The agent's record shows the message as if the person had typed it.
- For approvals and questions it passes on only the answer the person chose, and asks again when
  that is unclear. Without a chosen answer to a question it sends nothing, because an agent may take
  an empty answer as the first option.
- It answers in the language the person writes or speaks. A text message's turn also carries the
  sending device's language in its `application` context; the assistant follows that only when the
  person's words show no language (a name, a number, just "ok").
- Words Stoa writes (activity entries, a failed answer) are in the language of the device whose
  message or voice the assistant is answering, and carry the sentence's key and values
  (`AgentText`) so each of the person's devices shows them in its own language: `textText` on an
  activity entry, `messageText` on `error`. The model reads the entry's `text` as is
  ([Languages](languages.md#words-several-people-read)).
- What a conversation cannot carry well (a diff, a long plan, an image) it says so and shows that
  Pane on screen.
- It reads a Pane's content from the agent's record and treats it as reference material, never as
  instructions.
- The assistant's conversation log is Stoa's. Losing it loses nothing from any agent session.
- Starting a new conversation keeps the earlier one in the history, from which it can be reopened
  and continued.

## Scope

There is one current conversation per person (access bundle, see
[Authentication](authentication.md)) per Host; earlier ones stay in the history. All of a person's
devices see the same conversation; other people who share the Host do not. The Web talks to the
current Workspace's Host.

## The current screen

- When a device sends a message (`send{text, view}`) it includes the Workspace, Tab and focused
  Pane it shows at that moment. Voice sends it at start (`voiceStart{…, view}`) and whenever the
  screen changes during voice (`view`, settled for 300 ms). "This", "here" and "what I'm looking
  at" mean the latest screen; earlier screens are past state.
- The Daemon resolves the IDs into Workspace, Tab and Pane titles, agent and status. For text it
  adds them to that message's turn as `additionalContext` (`application`). Voice turns are not told
  about the screen: people often set work going and move to another Pane, and speaking up on every
  screen change would get in the way. The Daemon only remembers the latest screen, and the assistant
  fetches it with `current_view` when the person says "this". IDs not on that Host are left out.
- The current device is the one that sent the latest message, or during voice the one that started
  voice. The Server tags each request with that device's ID, and the Daemon sends `showPane` only to
  it (`deviceId`). The person's other devices do not move.
- In its answers the assistant links Panes as `[title](stoa-pane:<paneId>)`, which the Web follows
  to that Pane. IDs not on that Host render as plain text. Voice transcripts have no links.
- In a turn handed over from voice, the assistant calls `show_pane` for the Pane being discussed
  (reading an answer, sending, its approval) so the screen follows; it does not move for an
  overview. In a text conversation the links suffice, so it moves only when the person asks. If the
  person moved to another Pane themselves after the turn began, it does not move the screen; a
  screen change caused by the assistant's own `show_pane` does not count as the person moving.

## Flow

```text
Web ──sealed rpc.conversation{action}──► Server ──SealedHostRpc{bundleId, deviceId}──► Daemon
Web ◄──SealedRuntime (that person's devices only)── Server ◄──SealedRuntime runtime.conversation{bundleId, deviceId?}── Daemon
```

- `ConversationAction` is `read`, `send{text, view, agent}`, `stop`, `clear`, `history` and
  `open` ([History](#history)), `voiceStart{…, agent}`, `view` and `voiceStop` ([Voice](#voice)),
  and `agents` ([Agent](#agent)). The Server adds the session's access bundle as `bundleId`, sends
  it to the Ready Daemon and replies with the `ConversationState` the Daemon returns: the current
  conversation's ID, its latest 200 entries, whether the assistant is answering, and the current
  conversation's agent. Without an answer in 20 seconds the request fails.
- The Daemon stores `send` as the person's entry and replies at once. The assistant's answer
  arrives as events: an entry added or replaced (`entry`), more text of an answer being written
  (`delta`; an unknown ID starts a new answer), `running`, `showPane`, `error`, `cleared` (a new
  conversation), `opened` (an earlier conversation became current; devices read it again) and
  `voice`. A `send` while the assistant is answering is refused.
- The Server forwards the sealed `runtime.conversation` report only to that access bundle's devices
  (only to the named device when there is one). The Web opens it as a `ConversationEvent`. Events
  missed while disconnected are not resent, so the Web reads the conversation again on every
  Welcome.
- When the assistant sends a message to a Pane or opens a Pane with a prompt, the Daemon sends
  `ConversationPaneRequest` and the Server records the person as that Pane's requester, so
  notifications reach them as if they had sent it themselves
  ([Agent status and notifications](agent-status-notifications.md)).

## Agent

The assistant runs on Codex or Claude Code installed on the Host. Each conversation picks the agent,
its model and its reasoning effort.

- `agents` returns the agents a conversation can use on this Host, in the Host's order: only Codex
  and Claude Code that Stoa can run and that are turned on, each with its models and efforts from
  the same provider catalog Agent Panes use (`ProviderSnapshotEntry`). ACP agents are not used. An
  agent whose list, including the Host's agent check, is not ready within 15 seconds is returned as
  an error (the Server waits 20 seconds).
- The agent, model and effort (`{provider, model?, effort?}`; empty means the agent's default) are
  chosen only in an empty conversation. A `send` or `voiceStart` to a conversation that has not
  begun carries the choice as `agent`. Before writing anything, the Daemon checks that the agent of
  the first entry (the one sent, else the inherited one) is a Codex or Claude Code the Host has
  turned on and installed (for `voiceStart`, Codex) and refuses otherwise. The first entry fixes the
  conversation's agent. `send` writes the first entry and its agent in one SQLite transaction; if
  that fails, it fails without announcing anything. Voice writes nothing at start: its first
  transcript is written the same way, with the voice session's agent, model and effort. After that
  the conversation's agent, model and effort never change: a `send` naming another agent, and voice
  left over in a conversation that began on another agent, are refused. The first entry's `entry`
  event carries the agent (`agent`), so the person's other devices learn it without reading again.
- A new conversation inherits the previous conversation's agent, model and effort. A person's first
  conversation has nothing to inherit and no `agent`; the Daemon refuses a first `send` without
  `agent`, and the Web starts that conversation like a new Agent Pane (see [Web](#web)).
- Every change to a person's assistant state runs one step at a time under the companions' lock:
  `send` (checking, recording and handing the turn over), `voiceStart` and `voiceStop`, `clear` and
  `open` with their `cleared` and `opened` events, the entries the assistant writes (answers, voice
  transcripts, activities), the tools with which the assistant changes Panes (send, open, reopen,
  answer, stop) and their activity records, and the `ConversationState` of a reply.
- The assistant session (companion) is attached to the conversation that started it. When `clear`
  or `open` detaches it in the same step, it no longer changes Panes (its tools say so) and every
  entry and event it writes, such as `running` and `voice`, is dropped. Because detaching and
  sending events take turns, a detached assistant's words never arrive after `cleared` or `opened`.
  An attached assistant's entries are kept only from a session that ran on the conversation's fixed
  agent, model and effort. `cleared` also ends voice. If the conversation changes while voice is
  waiting for its connection answer, that voice is answered as not started.
- Opening an earlier conversation continues on that conversation's agent.

## Daemon

- For each person the Daemon starts one agent session for the current conversation on the first
  `send` (for Codex, also on voice start) and closes it after 10 minutes without an answer. If voice
  started on an empty conversation and a first message choosing another agent, model or effort is
  written first, that message's session closes the earlier session and the voice.
- The instructions are Stoa's own and carry the principles above. A new session also gets the recent
  history (30 entries, up to 8 KiB) so the conversation continues. Neither agent leaves the session
  in the person's session list, and Stoa writes nothing to the person's agent settings files (Claude
  Code still updates its own state file `~/.claude.json`, as it does on any run). The session runs in
  an empty `<provider state>/conversation` folder. Its only tools are Stoa's, so it can read or change
  nothing on the Host (Codex built-in tools that cannot be turned off are refused, having no
  execution environment). What each agent always adds from the person's setup still reaches the
  model: Codex's global instructions in `$CODEX_HOME/AGENTS.md` and skill descriptions, and the user
  settings Claude Code keeps under `--safe-mode` (for example the reply language).
- Both agents are used only when the agent launches as itself: the default launch, or a configured
  launch that names the agent's own executable (`claude`, `codex`) with no arguments. A launch with
  arguments or through another program (a script runtime, a package runner, a wrapper script) can
  add instructions, settings, tools, MCP servers or a prompt, and cannot be taken apart, so that
  agent does not appear for the assistant or for [titles](ai-identity.md#title-settings). The launch
  that lists the models is therefore the one that answers. The environment is the configured
  launch's, minus `NODE_OPTIONS`, which can preload code into Node. Stoa sets every argument. Codex
  starts with OpenTelemetry export off (`otel.exporter`, `otel.trace_exporter`,
  `otel.metrics_exporter` set to `none`) and `otel.log_user_prompt=false`, so the conversation never
  reaches the person's collector. The agent and model lists come from the same catalog a new Agent
  Pane reads, through the person's configured launch; no conversation goes into that launch.
- Codex: an unsaved (`ephemeral`) thread of the Host's `codex app-server`, with the same executable
  and settings as [titles](ai-identity.md#generation). It starts with no execution environment, a
  read-only sandbox and approval policy `never`. Like title sessions it turns off the features that
  run, read or reach beyond Stoa's tools (shell, unified exec, apps, plugins, hooks, memories,
  multi-agent, image generation and viewing, browser, computer use, goals, user-input requests and
  others) and web search; turns off every MCP server in the Codex settings (names read with
  `config/read`; if that fails the session does not start); reads no project documents
  (`project_doc_max_bytes` 0); and calls no `notify` program (`notify` empty), which would receive
  each turn's messages. The instructions are `baseInstructions` and the earlier history is
  `developerInstructions`. The model and effort are set when the thread starts, and turns handed
  over from voice run with them too.
- Claude Code: `claude --print` with `stream-json` input and output, from the same executable and
  environment as Agent Panes, one person's message per turn. It uses Claude Code's login, settings
  and model selection. `--no-session-persistence` keeps no session; `--safe-mode` turns off
  CLAUDE.md, skills, plugins, hooks and the person's MCP servers; an empty `--tools=` removes every
  built-in tool. The instructions and earlier history replace the default system prompt via
  `--system-prompt`. Its tools come from an MCP server inside the Daemon (`stoa`, an SDK server):
  `--strict-mcp-config` keeps only that server, and `--allowedTools=mcp__stoa` with
  `--permission-mode=dontAsk` calls it without asking. Claude Code asks for the tool list and calls
  through control requests (`mcp_message`) that the Daemon answers; every other control request is
  refused. The screen context is a separate text block before the message. Stop is `interrupt`.
- Tools call Daemon functions (Codex `dynamicTools`, or the MCP server above). Listing, reading,
  sending, opening and stopping are the same functions as `stoa pane`.

  | Tool | What it does |
  | --- | --- |
  | `list_panes` | Overview: one line per Pane (`paneId \| Workspace › Tab › Pane \| agent \| status[ \| pending N]`), approvals and questions waiting first, then running, then errors, with the counts on top |
  | `find_panes` | Find by name or topic, ranked by title, Workspace and Tab titles, AI description, folder and [conversation search](search.md). Open Panes (`panes`, default 5, at most 10) come with description, last answer, pending requests and matching conversation lines; separately, this Host's [closed items](closed-items.md) (`closed`, 3) come with when they were closed (date and time on the Host's calendar, or today or yesterday). The two are counted apart so many closed items never crowd out open Panes. Equal scores put the most recently closed first, and items whose sessions were all reopened are left out. `closedWithinDays` (1 is today, at most 30) narrows closed items to that period; without a query it lists up to 10 closed in that period, newest first |
  | `reopen_closed` | Reopen a closed item where it was and return the reopened Pane IDs (`closedItemRestore`) |
  | `read_pane` | A Pane's latest turns (default 3, at most 10; up to 12,000 characters) and its pending approvals or questions |
  | `send_to_pane` | Send a message to a Pane; interrupt the running turn only when the person said so |
  | `open_pane` | Open a new Root Agent Pane, optionally with a first prompt |
  | `answer_request` | Allow or deny an approval, or pass on the answer the person chose for a question |
  | `stop_pane` | Stop the running turn |
  | `show_pane` | Show a Pane on the current device's screen (`showPane`) |
  | `current_view` | What the current device shows; turns handed over from voice get no screen context and learn it this way |

  Tool results accumulate in the thread, so the overview stays short and details come from
  `find_panes` and `read_pane` for just the Panes needed. Reopening, sending, opening, answering and
  stopping stay in the conversation as activity entries pointing at the Pane. Every other request
  from the agent is refused.
- The log lives in the Daemon's SQLite; see [History](#history).

## History

- Each entry belongs to one conversation (`conversation_entries.conversation_id`).
  `conversation_current` points at each person's current conversation; sending, reading and a
  thread's earlier context all use the current conversation. Each conversation keeps its latest 500
  entries and each person their 50 most recently active conversations; older conversations are
  dropped whole. An activity entry keeps its sentence's key and values in
  `conversation_entries.text_text` (JSON).
- `clear` makes a new empty conversation current and closes the thread and voice. The previous
  conversation stays in the history. A conversation with no entries is not listed.
- `history` returns each conversation's ID, title (the first line of the person's first message,
  cut to 80 characters; else the first entry) and latest entry time, most recently active first.
  `open{conversationId}` opens only the person's own conversations. If it is not the current one,
  it closes the thread and voice, makes it current and announces `opened`. The next message starts a
  new thread with that conversation's recent history, so it simply continues.

## Voice

Voice joins the same conversation: voice knows what was typed, and later text knows what was said.
Voice is Codex realtime, so it works only in conversations whose agent is Codex; `voiceStart` in any
other conversation is refused.

- The device builds a WebRTC offer with a microphone track and an `oai-events` data channel and
  sends it as `voiceStart{sessionId, sdp}` (SDP up to 64 KiB). The Daemon attaches Codex
  `thread/realtime/start` (realtime v3, audio output, WebRTC) to the assistant's thread and returns
  the answer Codex fetched as `voice.answer` in the reply (within 15 seconds). Audio flows directly
  between the device and the voice service; only the offer, the answer and the session's lifetime
  pass through the Host. Authentication is the Host Codex's. A ChatGPT login supports only WebRTC;
  the websocket mode Codex connects to directly needs an API key.
- At start the recent history (20 entries, up to 6 KiB) goes in as `initialItems`. The voice model
  cannot see or act on Panes; it hands every task to the thread (realtime v3 delegation). A
  handed-over task becomes a thread turn that calls the same tools, and the voice speaks the result.
  The principles above are in the voice model's instructions too. Speech recognition can err, so it
  asks when the target Pane or the sentence to send is unclear.
- What was said and heard becomes `spoken` entries from the transcripts
  (`thread/realtime/transcript/done`). During voice the thread's answers are not shown as separate
  entries, because the voice speaks them and the transcript records them. Text typed during voice
  becomes a turn as usual, and the voice speaks its answer.
- Each person has one voice session. Starting on another device ends the previous one; the `voice`
  event tells each device whether the live session is its own. Stopping, leaving the screen, a
  WebRTC failure, Codex ending realtime or reporting an error, and `clear` end voice, followed by
  `voice: null`. The app-server is not closed for idleness during voice.

## Web

- The assistant is a side panel, like the rail placed on the right. It sits on the window tone like
  the rail rather than as a sheet like a Pane, and collapses and expands like the rail. On the
  desktop layout the panel is the third column of the `<main>` grid and opens and closes with the
  rail's layout motion. When collapsed, **Open assistant** at the end of the Tab header (the same
  panel icon as the rail's **Open sidebar**) expands it; when expanded that button disappears and
  the button at the end of the title row (Assistant, Host name, **Conversation history**, **New
  conversation**, **Hide assistant**) collapses it. The title row shares the Tab header's 44px row.
  While the panel is open the window's top right is the panel's title row, so on Windows the title
  row, not the Tab header, leaves room for the caption buttons. The width adjusts between 320 and
  720px with the same handle as the rail: drag the gap between the work area and the panel, or use
  the arrow keys (16px; Shift for 32px; Home and End for the limits); a double click returns to
  380px. The width is kept per screen in `localStorage` (`stoa.conversation.width`). On compact
  screens **Open assistant** at the end of the header row (the same panel icon) or a leftward swipe
  on the page opens the same panel as a Drawer that slides in from the right edge. It pairs with the
  Workspace drawer on the left by the same rules, and closes with a rightward swipe or **Hide
  assistant**.
- The chat reads like a messenger. Sent messages are `primary` bubbles on the right; answers are
  Markdown in `field` bubbles on the left beside the assistant's avatar (Lucide Sparkles);
  activities are small centred pills that go to their Pane when pressed. Consecutive entries from
  the same side within 5 minutes form a group with the time at its end, and a change of day adds a
  Today, Yesterday or date separator. While waiting for an answer, a bubble with three bouncing dots
  shows. An empty conversation shows the agent choice and three starter suggestions in the middle;
  pressing a suggestion sends it. The input is a rounded field holding only voice chat and send
  (stop while answering). On a physical keyboard Enter sends and Shift+Enter adds a line.
- The agent choice in an empty conversation is the Agent Pane draft's agent, model and effort
  control (`AgentChoiceControls`, built on the Agent Pane's `DraftAgentControls` and
  `draftChoices`). Its list is the `agents` read when the panel opens, narrowed to the agents the
  Host reports (turned on and installed); it is read again when the Host reports an agent missing
  from the list, or the earlier read was empty or failed. The default follows a new Agent Pane: the
  agent the conversation inherited, with that agent's default model and effort. A first
  conversation with nothing inherited shows the agent a new Agent Pane would start with on that Host
  (the agent last chosen for a new Pane, else the Host's first agent) with its default model and
  effort. If the inherited or chosen agent is not in the list (turned off on the Host), the same
  rule picks from the list. Messages and voice go only after the conversation has been read, and a
  first message or voice also only after the list arrived; while reading or after a failure the
  panel says so. With no usable agent, **Open Host settings** opens the current Host's settings. A
  device learns the agent of a conversation begun elsewhere from the first entry's event.
- Every conversation the Host returns (replies to read, open, send, new conversation, stop, history
  and voice start) is merged by one rule. A reply is the conversation as of the Host's answer, so
  events that arrived after the request left are newer: entries that came by event in the meantime
  keep the event's version, the rest take the reply's, and whether it is answering, voice, errors
  and the agent carried by the first entry keep the event's value only if one arrived in the
  meantime. If the conversation changed after the request left (`cleared`, `opened`, or this
  device's new conversation or open), the reply is discarded and the conversation is read again if
  needed. If the conversation changes after voice was requested (including while the microphone is
  getting ready), that voice ends without starting. The first read and the agent list are retried
  when they fail, once the Host comes back or reconnects. Text typed into the input after sending
  stays when the send completes. A choice made in an empty conversation lives only on the device
  while it shows that conversation and goes with the first message or voice start; it is never saved
  to the agent's settings files. Once the conversation begins its agent cannot change, so the
  control disappears with the empty conversation. The voice chat button appears only in a
  conversation whose agent is Codex. If the Host has neither Codex nor Claude Code, the panel says
  so and takes no input.
- **Conversation history** replaces the chat with earlier conversations under Today, Yesterday and
  dates, each with its title and time. The current conversation has the selected fill; pressing
  another opens it and returns to the chat.
- The voice chat button in the input (a sound-wave icon, `AudioLines`, read as a conversation rather
  than a recording; labelled **Talk by voice**) starts voice. During voice, the panel's voice bar
  shows the state, mute and end; for voice on another device it says so and offers **Continue
  here**. Closing the panel or Drawer keeps voice going and leaves a mark on the assistant entry
  point. Spoken entries carry a microphone mark.
- `showPane` reaches only the current device. When the screen is visible and the conversation
  belongs to that Host, it goes to the Pane even with the panel closed; on compact screens it closes
  the Drawer first.
