# Agent Pane

An Agent Pane shows and drives one coding-agent CLI session running on a Host.

- `apps/daemon/src/agent_host` is the thin Agent Process Host: the agent CLI processes, raw stdio
  replay, temporary settings files and ACP child terminals.
- `apps/daemon/src/agent_runtime` runs inside the Daemon: it interprets each provider's protocol,
  reads native history, holds the provider registry and connects runtimes to Panes.
- `packages/agent-protocol` holds the wire types and schemas the Host and the screen share.
- `packages/agent-core` (Agent core) holds the state and policy of the conversation, Composer and
  file screens, syntax highlighting, and the Pane connection.
- `apps/web/src/agent` draws them with Stoa's primitives and tokens, and holds the Pane root.

## Boundaries

**The session's behavior and record belong to the native agent CLI.** The Agent Host drives the
session; Agent core and the Agent Pane screen draw what is inside the Pane: messages, timeline,
tools, questions and approvals, rewind, search, the Composer with its model, mode, thinking and
feature controls, subagent conversations, and the file, Explorer and Fork screens. Where this code
departs from the [Agent principle](../product.md#agent-principle), fix it where the cause is instead
of making up for it elsewhere.

**Stoa owns everything outside the Pane:** creating, placing, focusing, splitting, moving, closing
and restoring Workspaces, Tabs and Panes; the working directory a new Pane inherits; sync across
devices and Host identity; delivering notifications (sending, per-device delivery, recall,
deduplication); and the Host connection, replay, reconnection and command receipts
([Agent transport](agent-transport.md)).

The two meet only in Agent core's Pane connection. File, subagent, Fork and new-Workspace requests
made inside a Pane arrive there and Stoa places them as Panes ([Pane connection
module](#pane-connection-module)). No separate component is built beside the message, input,
approval and question screens for this, and nothing makes up for what the agent itself lacks: no
fallback screens, automatic answers or private SDK hooks.

| Concern | Owner |
| --- | --- |
| Running the native CLI, raw stdio replay | Agent Process Host (`agent_host`) |
| Event interpretation, turn and subagent tracking, native history, idle timer | Daemon `agent_runtime` and its provider adapters |
| Provider list, order, names, availability, enabled defaults, user-added ACP agents | `agent_runtime` provider registry and its config file |
| Host agent settings, New Pane menu, provider `PATH` | Stoa |
| Main and subagent history, stream and loaded range | `agent_runtime`, and Agent core's Pane history and event handling |
| Tool, question, rewind and search UI | Agent core and the Agent Pane screen |
| Input, IME, send policy, local queue, model/mode/thinking/feature UI | Composer and the public provider API |
| Draft text and attachments kept before sending | Agent core's draft store and the IndexedDB attachment store |
| Uploading attachment bytes and keeping them on the Host | Stoa ([attachments](agent-transport.md#attachments)) |
| Sent images on every device | The Pane connection puts the images of the native record into that user message's `images` |
| Download tokens, path checks, byte delivery, opening on this computer | Stoa ([file downloads](file-downloads.md)) |
| When to notify, what it says, attention | Agent Host |
| Sending, delivering, recalling and deduplicating notifications | Stoa ([Agent status and notifications](agent-status-notifications.md)) |
| Pane name | Stoa's label, shared with the Agent Host by `setTitle` ([AI identity](ai-identity.md)) |
| Permanent conversation record | Each native agent |

## Contract for every Pane kind

When adding or changing a Pane kind, check these Stoa behaviors too; a Pane that merely opens is not
done.

| Stoa behavior | Contract |
| --- | --- |
| New Tab, split | Inherits the source Pane's working directory (below). |
| Move, focus | Keeps the Pane's identity and session ownership. |
| Close, restore | Unsaved edits ask first. Closing a Root Agent also closes the subagent Panes in the same Tab whose parent it is; independent work Panes stay. |
| Reload, other devices | Opens the same screen from the stored Pane kind, target and working directory. The Composer supports [personal drafts](personal-drafts.md). Unsaved file edits stay on the device. |
| Title, status, notifications | The name comes from [AI identity](ai-identity.md). Only a name the person typed is written into the agent's record, by the agent's own rename; a Claude Fork takes the title of the CLI's `/branch` ([Fork](#fork)). Notifications send the Agent Host's attention through Stoa's delivery. Stoa never inserts its own messages into the conversation. |

The Daemon chooses a new Pane's directory from the source Pane (`terminal_source_directory` in
`apps/daemon/src/agent.rs`, `resolve_pane_directory` in `apps/daemon/src/runtime.rs`):

- Terminal: the current directory the Daemon reads
- Root Agent: the session's cwd
- Subagent Pane: its parent's rule
- Work Pane (file, Explorer, draft; `work` content): its stored `cwd`, not the open file's folder
- Git Pane: its repository path
- Browser Pane and creation without a source: the home directory

The source Pane must be on the same Host. A Terminal gets the sealed
`EnsureStoredTerminal.recoveryCwd`; any other new Pane is resolved by the Host in a sealed
`preparePane` request. A path that is no longer a directory falls back to home, and a Git Pane needs
a repository containing the path.

Stoa keeps the active Tab and the most recent other Tab mounted, and keeps any Pane with a request
in flight until it ends. A Pane mounted again attaches to its Host and receives a fresh snapshot.

## Runtime

- **Two processes.** The Agent Process Host is separate from the Daemon and holds only the CLI
  processes and their stdio/raw-frame replay. The Daemon's `agent_runtime` interprets Codex, Claude
  Code and ACP protocols into approvals, questions, turn and subagent state and history on the
  existing Pane wire. Restarting only the Daemon therefore keeps provider processes and running work,
  and most provider or UI changes need no new Agent Host. The Daemon connects only to Agent Hosts at
  `agent_host::COMPATIBLE_GENERATION` or later and moves Panes off older ones
  ([Daemon](daemon.md#agent-host-handover)).
- **ACP turns** run until the provider answers `session/prompt`, however long that takes; tool runs
  and approval requests keep flowing, and a dropped connection reports a connection error. Stop sends
  a cancel and cancels pending tool approvals. Completion shows as done; token limits, model-call
  limits and refusals show as interrupted with the reason.
- **ACP tools.** A turn error from the provider shows its raw text at the end of the conversation.
  Tool summaries follow the reported kind and count each known file once. Tool details show one
  `content` diff as an edit (a new file when `oldText` is missing); `execute`, `read`, `search` and
  `fetch` with a known command, file, query or URL as command and output, read file, results or
  fetched content; anything else as raw input and output. Approval cards show the same detail.
  An answerable request's details are expanded and collapsible; an unsupported request's raw text is
  collapsed.
- **Claude Code startup.** Opening the Pane prepares the session, so before the first prompt it is
  already listed by other sessions' `ListAgents` and can receive `SendMessage`. The Host reads the
  stream from launch, so turns Claude Code starts by itself are drawn too: every turn starts with
  `init` (including ones woken by a finished background task or a schedule) and ends with `result`
  or `session_state_changed: idle`. A new session ID in `init` moves the Pane to that session, and
  `/clear` (`conversation_reset`) empties the conversation.
- **Claude Code hooks.** The Host registers observe-only hooks and always answers empty: `Stop`
  reports remaining schedules (cron, wakeup); `PreToolUse` and `SubagentStop` report the effort a
  subagent really runs with. Sessions start able to switch to Bypass
  (`--allow-dangerously-skip-permissions`) without starting in it; the flag is left out as root
  (unless `IS_SANDBOX=1`) and with `--restricted`, which Claude Code refuses it with.
- **Context window.** For Claude Code, the size and usage it reports through `get_context_usage`
  (`detail: summary`), following the main conversation's streamed token counts during a turn. For
  ACP, `usage_update`'s `used` and `size` (and USD `cost`), plus the `usage` of the
  `session/prompt` result when the turn ends.
- **Idle processes** are released by one rule for every agent that can drop its process and keep the
  session (Claude Code, Codex, and ACP agents with `session/load` or resume). After an hour with no
  running turn or subagent, no background work (including ACP terminals), no pending approval or
  question (including async questions), no rewound point and no Claude Code schedule that would die
  with the process, the process exits normally. Every Pane event restarts the clock. A process that
  has received a message from another agent session (not its own subagents or main agent) waits six
  hours instead (`apps/daemon/src/agent_runtime/idle.rs`).
  - A session left on an older compatible Agent Host is `draining`: its idle wait is three minutes,
    and a Claude session that receives peer messages is released after five quiet minutes and
    reopened on the current Host (warm handover). A person's send, prepare or settings change on an
    idle Pane moves it to the current Host first (JIT handover; `apps/daemon/src/agent/handover.rs`).
  - The session and conversation stay in the runtime. The next send, settings change, rewind or fork
    resumes the same session and reapplies its model, effort and mode. ACP agents reload the session
    and reapply mode, model, thinking and options; the history they resend is already in the Pane and
    is not drawn again. A value that cannot be reapplied shows as what the session really uses.
    Reading the slash-command list does not relaunch. Nothing shows; the next turn only starts a
    little later. Agents that cannot reopen a session keep their process while the Pane is open.
  - While its process is down, a Claude Code session neither receives other sessions' messages nor
    appears in their lists. A `claude` in a terminal keeps receiving while open; this difference is
    accepted so idle processes do not fill the Host's memory.
- **Process state.** The Host reports per Pane whether its process runs (`activity.processRunning`);
  a process being released counts as running, and agents that cannot release always run while the
  Pane is open. The Daemon uses it to move Panes to a new Agent Host. The Host's `List` answer also
  carries each Pane's live child PIDs (`pids`), so the Daemon can tell which Pane calls the
  `stoa pane` CLI without putting variables into the agent's environment.
- **Prepare.** When a person clicks into the Composer or types the first character, the Pane asks the
  Host once to prepare. The Host starts only agents whose process is down: a Codex thread whose
  app-server was released, or that has not connected since resume, gets an app-server and
  `thread/resume`; a released ACP session gets its process and is reopened. No model is called. A
  prompt sent meanwhile runs after preparation, in the Pane's order. Automatic focus while drawing,
  switching screens or watching from another device do not prepare. Preparing restarts the idle
  clock.
- **Daemon services.** The Daemon handles draft settings, file requests and Git checkout status
  (`checkout_status_request`, `apps/daemon/src/agent/checkout.rs`, read once per directory for the
  Host's lifetime). Codex models, sessions, settings and titles come from `codex app-server`, Claude
  sessions from native transcripts, ACP sessions from `session/list`.
- **File search** serves the Composer, conversation file links and work Panes. On macOS a search
  not started inside `~/Library` does not descend into it: a home-directory Pane would otherwise walk
  into TCC-protected folders, whose `readdir` blocks without a consent prompt.
- **Files.** The Daemon lists, previews and edits files; of concurrent saves at one revision only one
  wins. File watching belongs to a work Pane's attachment; attachments watching one directory share
  an OS watcher, and closing the connection ends the subscription. Creating, renaming, copying and
  deleting are the Daemon's; renames of Git-tracked entries update the index, and deleting a link
  deletes only the link. Downloads from a work Pane are checked inside its working directory, with a
  token usable once in that Pane.
- **IDs.** For every provider the Agent Host's agent ID and workspace ID are Stoa's stable Pane ID;
  ownership checks such as Fork's pass by it.
- The Agent Host puts turn and timeline epochs on the Pane wire, and the browser rebuilds the
  conversation from pages and events on the Pane's port.

## Code layout

[Agent core](../../packages/agent-core/src) owns the state and behavior of conversations, the
Composer and files; the [Web screen](../../apps/web/src/agent/index.ts) draws it with Stoa views.
The Web imports core as `@stoa/agent-core/<module>`, and core never depends on the Web app, not even
in tests ([import check](../../tooling/agent/core-boundary.ts)).

### Pane connection module

Stoa owns placement and focus and opening targets on the Host. When core needs to navigate it hands
over a [navigation target](../../packages/agent-core/src/navigation.ts): files, folders and changes
open in file, Explorer and Git Panes, and an agent already on screen gets focus. Opening in the file
manager works only for a Host on the same computer as the Desktop app. Capabilities that differ by
environment, such as opening external links, come from the [Pane root's
connection](../../apps/web/src/agent/shell/core-capabilities.ts).

Reading history, [Fork](#fork) and [rewind](#rewind) follow the range and method the Host offers.
Unsent Composer attachments can sync as [personal drafts](personal-drafts.md). Sent images are read from the Host's native
record ([transport and attachments](agent-transport.md)). The attachment viewer keeps its controls on a solid
bar below the image. Sent images are read-only. The draft viewer opens two separate modes.

- **Crop and rotate** shows the full image, the selection and its dimensions in source pixels.
  Drag out a selection, drag its edges to resize it, or move its center. Use free proportions,
  the original aspect ratio, 1:1, 16:9 or 9:16. The left and right buttons turn the whole image,
  marks and selection by 90 degrees. Reset restores the original orientation and full frame,
  keeping the marks.
- **Draw** shows the cropped area with the pen selected. The arrow and rectangle tools add shapes.
  With the pointer tool, drag a mark to move it or drag a corner to scale it without changing line
  thickness. With a mouse, drag just outside a square corner when the curved cursor appears.
  On touch screens, drag the round rotation handle connected below the selection. It moves to
  another edge if necessary to stay on screen. The selection turns with the mark around the same
  center. Left and right arrow keys turn the selected mark by one degree. The trash button,
  Delete or Backspace removes the mark.

Undo reverses one edit in the active mode. Cancel discards that mode's pending changes. Apply
replaces the draft attachment with a PNG without guides and returns to the viewer. The provider's
normal format conversion still applies. Both modes share the original and editable marks until
the viewer closes. Reopening the attachment starts from the saved pixels.

### View components

The shell connects conversations and shared conversations to
[AgentSurface](../../apps/web/src/components/agent-surface.tsx), and files, Explorer and new
conversations to the [work surface](../../apps/web/src/components/agent-work-surface.tsx). The
[Pane root](../../apps/web/src/agent/shell/pane-root.tsx) gives each Pane its focus, shortcuts and
overlays. A new conversation's Pane stays open when its first message creates the agent. File links
in conversations, plans and questions all open relative to the agent's working directory. A guest
on a read-only shared conversation cannot answer approvals or questions, fork or rewind ([Pane
sharing](pane-sharing.md)).

The Composer track floats at the bottom of the conversation, and below the conversation sit the **Awaiting a response** area and the Composer.
Pending approvals and questions stack in arrival order and scroll inside their area past half the
Pane's height. A new request's title is announced without moving focus; when the last one is
answered while focus is inside the area, focus returns to the Composer. An answer that cannot be
sent, or gets no Host reply within 15 seconds, shows an error on its card and can be chosen again.
Resolved requests leave the area; the conversation draws the agent's record.

Files follow the kind, size and revision the Host reports. Text files up to 1 MiB are editable;
edits are saved explicitly with `Cmd/Ctrl+S`, the toolbar's **Save** button, or Vim `:w`, `:wq`
and `:x` (`:q` warns on unsaved edits, `:q!` discards them and closes the Pane). CSV and TSV files
open on a virtualized **Table** view with inline cell editing, row/column insertion and deletion,
and a **Source** switch sharing the same editor state (malformed quotes fail loudly with an
**Open in Source** action, and files above 1 MiB open read-only). A link with a
line number opens the source. An HTML file linked without a line opens in a Browser Pane like a
localhost preview, with its own address bar and back/forward; **Open source** opens a separate file
Pane. Saving keeps the BOM and writes one revision at a time from the revision read; on a conflict
with disk the person chooses overwrite or reload. If the file grows beyond the editing limit the
editor retains pending edits until the person discards them. Closing a Pane with unsaved edits asks
whether to save, discard or cancel, and waits for any outstanding save before closing ([file state
and saving](../../packages/agent-core/src/file-handle.ts)).

The HTML browser reads the document from the Host on every navigation or reload. Requests are
scoped to the document's folder: static stylesheets and scripts, images and CSS image URLs, re-read
on reload. The Daemon refuses paths outside the folder and symlinks leading out of it. The bytes are
shown in a separate sandboxed frame that allows only scripts and has no Stoa session, native bridge
or external requests. Android needs `previewFrameV1`, which guarantees that bridge isolation; without
it the source still opens. Dynamic network requests and relative module imports need a dev server
and a [Host preview](host-preview.md).

Visual rules for everything the Pane draws (tokens, type, icons, Markdown, menus, sheets, the
Composer) are in [DESIGN.md](../../DESIGN.md#agent-pane); checking them by hand is in [local browser
QA](../operations/local-browser-qa.md#agent-fixture-states). Two code-level rules: SVG text (catalog
and Host provider marks, plugin icons) is rebuilt element by element in the SVG namespace by
`icons/svg-markup`, dropping scripts, styles, `foreignObject`, event handlers and references outside
the document; and Composer option and mode icons use the icon the Host reports when supported, else
one recognized by provider and option or mode ID, else a slider (unknown option) or the generic Agent
icon (unknown mode).

### Markdown

The first answer text appears immediately. While following the end, the view reveals the rest
at up to 20 frames per second and passes the displayed text to Markdown. Scrolling away keeps
the answer and scrollbar growing: within a screen of the end the view publishes the latest text
every 100 ms, farther up every 250 ms. Returning to the end, finding the answer or completing it
shows the latest text immediately. Only display updates are paced; the Pane still receives every
Agent event. When the live head is a single answer, its row and find read the latest text
directly. The list reuses the same layout until row identity or membership changes, and the
column observer follows changes in height.

`packages/agent-core/src/markdown-parser.ts` parses with `markdown-it` and `markdown-it-cjk-friendly`
into a tree that `apps/web/src/agent/markdown` draws with Stoa views, the same on Desktop and Android.
The parser uses `markdown-it` 15.0.3 under the npm alias `markdown-it-renderer`, separate from the
`markdown-it` 10.0.0 other Agent core utilities use, so theirs keep their behavior.

- CJK emphasis such as `**설정(필수)**을` works. Single-tilde strikethrough stays, but a tilde in a
  number range is not a delimiter, and a single tilde never opens inside a word (`월~금`,
  `서울~부산` stay plain text).
- Line breaks are breaks, GitHub alert quotes are admonitions, and there is no math. HTML an agent
  writes becomes the Markdown it stands for (`markdown-html.ts`). In a table cell it stays on the
  row's line: its line and block breaks become `<br>`, which breaks the cell's line, and selecting
  the cell copies that break as `<br>`.
- Bare URLs autolink permissively: only http, https, ftp and `www.`, with a numeric port after the
  host; trailing punctuation and unbalanced closing parentheses are left out, and a URL with user
  info (`:` right after the host) is left to text-link recognition. Autolinks and untitled links
  carry only the URL.
- The renderer links text that Agent core's link recognition (`readAnswerSource`) matches and inline
  code whose whole content matches (`recognizedLink`). An image sharing a paragraph or table cell
  with other content is drawn inline at line height. An explicit file link with spaces
  (`[File](</tmp/My Report.md>)`) opens a file Pane.
- Written links resolve from the Markdown file's folder or the conversation working directory.
  Parent paths may leave that directory. Images use the same base. Local addresses drop the query
  before decoding, so encoded question marks and hashes stay in the filename. A heading fragment
  scrolls within the rendered answer or opens another Markdown file at the heading's source line.
  An authored path opens exactly where written. Inferred file names prefer an exact match and
  accept a single suffix match. Plain text and inline code keep literal percent escapes.
- Web and mail links retain their browser and mail choices. Device app links offer open and copy,
  with a separate Host file choice for VS Code file addresses. Stoa asks before handing an app
  address to the device except for plain dialer numbers. A blocked address is copyable and has a
  dotted underline. Hovering never launches an app.

- A file link's context menu offers **Open in Stoa** (for HTML, the Browser Pane and **Open
  source**), **Open in default app** and revealing in Finder or Explorer when the Desktop app runs on
  that Host's computer, and **Copy path**. A link naming only a file is looked up on the Host after a
  menu choice. Clicking a link to a file Stoa knows it cannot show by extension (media, archives,
  Office documents; `unviewable-files.ts`) asks first, offering **Open in default app** on the Host's
  own computer or else **Download**; other extensions are judged by the file Pane from the content.
  **Open in Stoa** always opens a file Pane.

Code blocks are highlighted while streaming. The block uses the tokens of the source written so far;
when the answer ends, the finished source's tokens go into the highlight cache other code screens
reuse. While streaming each line is colored by token CSS classes; a finished block, in supporting
browsers, uses one text node per line with Custom Highlight ranges. While a block is on screen, the
line nodes selection and find point at stay.

Task items are read-only checkboxes (`Task: <text>`), GitHub alerts are titled in the display
language, and an image with no alt text, title or file name is named "Image". Answers sit in a flex
item, where WebKit paints only the selected characters of each line but boxes list markers and paints
a nested item's first line to the edge, so list items are not selectable but their content is, as a
block, and every line paints alike. Agent core's selection copy (`assistant-selection-copy`) reads the
semantic elements and marks (`pre`, `code`, column alignment, task checkboxes) to copy a selected
answer as Markdown.

`apps/web/src/markdown-contract.test.ts` checks that the renderer uses this parser and the reviewed
options (breaks, admonitions), and catches changes in the parser's defaults and tree and option
types. After such a change, review renderer compatibility before updating the expectations.

### Pane context

`apps/web/src/agent/shell/pane-root.tsx` gives every Pane its Pane context (`panels/pane-context`):
the Pane model, address and target, whether the Pane is visible (the surface's `surfaceActive()`)
and receives the keyboard, its toast, keyboard action dispatcher and opening other targets. The root
also holds Pane shortcuts, the toast at the Pane's top, the floating panel layer and the confirmation
host, and carries `data-agent-root`. Hidden Panes keep their DOM; the conversation keeps what it
draws (lines, prompts, turns) as last seen and catches up once when shown, returning to the reading
position without redrawing. Agent attention is read from the drawn frame's state, so a Host
notification arriving with the history counts as read by whoever is looking at the Pane.

- **Pane model.** A Pane's state lives as signals in one Agent core Pane model (`pane-model`): the
  client while the socket is open; connection state (socket, snapshot received, runtime state and
  metadata, error and code); Host features; the Stoa Host name and service; agents with their
  questions and approvals; each agent's lines (history tail and live head); the history range and
  whether more exists either side; the task list; prompts being sent; the Composer queue. The Pane's
  conversation controller writes what the Host reports, the Pane connection
  (`agent-pane-connection`) writes connection state, and the model is dropped with the Pane, so lines,
  agents and queues never outlive the Pane or mix with another's. Lookups by `serverId` (attachment
  store, downloads, navigation) use the mounted Pane models; memory inventory and draft-image cleanup
  count only those.
- A hidden Pane shows its last visible connection state and reads the current one when shown. Views
  read the context's `model` and redraw only what changed. One frame's live events and one Host
  history page each apply as a single change, so values that change together (a sent prompt's line
  and the running mark) never show apart.
- Merging a history page counts as canonical only the seqs the page and `tail` cover, so live `head`
  lines after it and earlier `head` lines the page does not cover stay. Prepending earlier pages
  never changes whether more history exists after the loaded end.
- The first prompt a draft sends when it creates an agent moves into the Pane model that shows that
  agent, so the Agent Pane replacing the draft shows the prompt with the draft's text and attachments
  before the Host history arrives; the Host's copy merges into that line when it does.
- **Resources.** Values read from the Host and browser storage (command and provider catalogs,
  provider settings, `@` file suggestions, file link locations, Markdown images, conversation
  settings) are cached by key in Agent core's `resource`, one cache
  (`pane-resources`) for all Panes and the settings screen. An entry holds value, failure and loading
  as signals, and one key loads once at a time. A reader starting on a value older than `freshFor`
  reloads it; after the last reader leaves, the entry goes after `keepFor` (5 minutes by default). A
  failed load is not retried unless configured. When the page becomes visible or the network returns,
  stale values being read reload; the command catalog reloads only when the network returns.
- The Composer's `/` and `@` popups portal into the floating panel host. Agent core looks hosts up by
  name module-wide, so each Pane uses its own name; a shared name would position against another
  mounted Pane and lose its registration when that one unmounts.
- A focused Agent Pane puts the cursor in the Composer with the `message-input.focus` shortcut; the
  Composer's **Interrupt agent** button stops a running turn. Workspace, Tab and Pane shortcuts are
  Stoa's.
- Agent core's Pane focus is the focused Pane of the Tab as Stoa decides it, for Agent and work Panes
  alike, so with several file Panes in a Tab, find opens where the cursor is. A screen showing a
  single view, such as a share page, counts as focused.
- Tabs are Stoa's. The Pane context's `retargetCurrentTab` accepts only `/clear` turning an Agent
  into a new draft ([`/clear` and `/exit`](#clear-and-exit)) and a draft becoming an agent after its
  first send; the latter does nothing, because Stoa remounts the Pane as an Agent once the Server
  publishes it as one.
- A subagent row in the Composer track (tasks, subagents) opens a [subagent](#subagent-conversations)
  Pane through Stoa's `navigation`, not a sheet.

The theme follows the `dark` class Stoa sets on the document root: syntax palettes become CSS
variables on code surfaces by it (`code/palette`), and Mermaid picks its brightness by it.
`styles.css` gives text inside `[data-agent-root]` the UI font (`data-pmono` code and diff surfaces the
code font), restores Markdown list markers, and stops Stoa's focus, selection, caret and scrollbar
rules at that root. Agent core's spacing scale (`ui-tokens` `SPACING`) and sizes in its styles use
Stoa's steps ([DESIGN.md](../../DESIGN.md#agent-pane)). Sheets, modals, full-screen views and
confirmations are Stoa's Drawer, Dialog and AlertDialog, portaled into Stoa's overlay layer, and read
the context where they were opened.

## Client connection

- Each Pane's `StoaDaemonClient` (`packages/agent-core/src/client.ts`) passes the screen's requests
  straight to the Pane connection. Stoa reopens the socket; when a work Pane reconnects, the client
  restores its file subscriptions.
- An Agent Pane's socket state reaches the Pane model's client immediately, even while hidden: Agent
  core decides whether to clear attention only when focus enters the Pane, so a Pane loaded hidden
  must already be connected when first shown.
- Settings, approvals, cancels, search, file reads and directory search go to the Host as Agent
  protocol wire messages in the Pane's `protocol` action; the client correlates and interprets the
  answers, and the Host refuses unsupported requests with `rpc_error`.
- `sendAgentMessage` validates against the request schema and waits for Stoa's durable send
  receipt: the client's 60-second RPC timeout would mistake a message accepted during a long
  reconnection for a failure. `uploadFile` moves bytes to the Host through Stoa's upload; an upload during
  reconnection waits for the connection ([attachments](agent-transport.md#attachments)).
- File and Fork features turn on only when the Host snapshot's `workspaceFeatures` enables them.
- `create_agent_request` goes as `createDraft`, everything else as `protocol`. Each request has a
  fixed answer type, matched with its `requestId`. The agent ID is the Pane ID.
- The images a user message carries (`nativeImages`) become thumbnail attachments in that message's
  `images`, inside the stream state Agent core's reducer uses, so they survive a timeline reload.
  Thumbnails and the full view read bytes through Stoa's `attachment-store` from the Pane's download
  session; the sending device uses its local copy first.
- Full and live state both go through `agentFromReport` and the reducer; Stoa stores no settings
  summary of its own. Subagent lists and their upsert, timeline and remove events go into Agent
  core's provider-subagent store and are restored from the list on reattach.
- The Pane's provider is set by Stoa's menu; the Host's provider snapshot carries only that entry.
- The snapshot's Stoa summary items feed automatic titles, notification previews and navigation,
  never the conversation renderer.

## Session identity and resume

- **Claude session IDs.** Claude Code allocates a native session ID with the first prompt; until
  then the Root Agent's `provider_session_id` is a `stoa-pending:` value. When the ID arrives, the
  Daemon binds it on the Server (`POST /api/daemons/{id}/agent-panes/{pane}/session`,
  `TabBindRootAgentSession`) and records it in the Pane's runtime preference (`nativeSessionId`).
  Binding only goes from pending to native and is retried on reconcile. No private control forces a
  native ID.
- On one Host a native session belongs to one Root Agent Pane. Opening an open session returns that
  Pane; binding it to another Pane is refused as a conflict.
- **Agent Host restart.** Every agent's session resumes from its stored native ID: Claude Code and
  Codex from the directory in their own session list, others from the Pane's directory. An ACP agent
  can be reopened only with `session/load` or resume; without them it cannot continue as the CLI
  would and becomes `unavailable` with that reason. Sessions report this as
  `capabilities.supportsSessionPersistence`, and the Daemon moves only such Panes to a new Agent Host
  ([Daemon](daemon.md#agent-host-handover)). A never-used Claude Pane starts a new session in its
  stored cwd; a Pane with recorded turns resumes by ID even if Claude's recent list lacks it. A Pane
  that cannot resume shows its stored reason on reconnect; failures follow [Agent
  transport](agent-transport.md#reconnection-and-restart).
- Sessions started outside Stoa resume by the same native ID. History is read from the native record
  with tail/before/after cursors; nothing the provider did not record is restored.
- **Settings on resume.** A session resumes with its last model, mode, thinking and feature settings:
  the Daemon records the current mode (including ones the provider switched to), the chosen model and
  thinking and feature values from the Host's agent state in the Pane's runtime preference and passes
  them on resume. Reattaching to a live Host needs nothing; the session still has them. Recorded
  values survive a failed resume. A value the provider does not check on resume (a removed model)
  fails on the first send and can be changed in the Composer.
- Continuing Claude Code with no chosen model (restore, Agent Host restart, rewind, fork) uses the
  model of the conversation's last answer, as CLI `--resume` does, and shows it before the first turn.
- **Codex without an app-server.** Resuming a Codex thread whose rollout is in `CODEX_HOME`
  (`sessions` or `archived_sessions`) for display starts no app-server. It connects and runs
  `thread/resume` on first need: the next send, prepare, rewind, fork, or `/compact` and `/goal`.
  Until then model, effort and mode show the session's values (for a moved Pane, the Daemon's
  settings); an unchosen model or effort stays blank (shown as "Default") because Codex's settings
  decide it on connect, and the mode is the default. The last turn's values are not shown, since they
  are not what will be used. Slash commands come from skills and prompts on disk. Codex reads a
  thread only through an app-server, so history (when the Pane opens, or for a released thread) is
  read through a short-lived app-server that closes right away. Without a rollout it connects at once.

## Files, Explorer and new Agent Panes

`FilePane` (`files/file-pane`), `FileExplorerPane` (`files/explorer`) and the draft target's
`AgentConversationPanel` mount in their own Stoa Pane (`work` content, a work Pane). Reading, editing,
watching, conflicts, creating, renaming, duplicating and deleting are handled by the Daemon
(`apps/daemon/src/agent/workspace_files.rs`, `workspace_watch.rs`); menus and confirmations are
`overlays/menu` and `overlays/confirm-dialog`.

- Pane content is `{sourcePaneId, provider, cwd, target}`. A draft target holds attachments and an
  optional setup and placement. The source must be an Agent or work Pane on the same Host.
- Each screen connects to the Daemon with its own Pane and attachment identity. File screens keep
  working when the original conversation closes and open the same target on other devices and after
  reload. A Pane for the same target in the same Tab is reused, and simultaneous requests coalesce.
- Work Pane requests have no durable receipt; a write with an unknown outcome is never resent. File
  subscriptions use the client's owned-subscription reconnection. Mounted drafts and editors keep
  their client identity across disconnections.
- A folder in the Explorer whose entries the runtime cannot resolve (`EPERM`, `EACCES`) still lists:
  such an entry shows its own `lstat` kind, size and modification time and fails only when opened. A
  link whose real path cannot be checked is left out, since it could point outside the workspace.
  macOS's `~/.Trash` is such an entry.
- Opening a row or opening it beside opens that file's work Pane. Revealing in the file manager and
  opening in an editor are in the menu only when the Desktop app provides them for a Pane on its own
  computer. Rows cannot be added to the chat or dragged in as attachments.
- Host refusals (an existing name, **File is too large to edit**, the workspace root, …) appear in
  the display language; file system errors appear as given.
- Closing a Pane, Tab or Workspace reads the panel's unsaved state (`modified`,
  `suspendPendingSave`) and shows Stoa's confirmation.
- Downloads and opening on this computer follow [file downloads](file-downloads.md): through Stoa's
  download route, not the session socket, with no size limit. Agent conversation Panes do not receive
  files, and work Panes do not open subagents.
- Files without a panel get a preview from `FilePane.renderUnsupportedFile`. Stoa opens only PDFs, in
  a read-only viewer; when the callback returns null the no-panel notice shows. Watching and panel
  choice stay in `FilePane`; bytes come over Stoa's HTTP download route ([PDF
  viewer](file-downloads.md#pdf-viewer)).

**New Agent.** The New Pane menu's Agent item creates, beside the source, a `work` Pane with a
`newAgent: true` draft target, without a Terminal in between; its directory follows the split rule
([control protocol](control-protocol.md)). A draft without a setup starts from the Pane's provider and
cwd. No provider process runs before the first send, so closing leaves no session. Until then the
Pane is named after the provider.

**Defaults.** In a draft, a model, thinking level or mode the person has not chosen shows as
`Default · <value>` in the label and accessible name, where the value is what the agent's own
settings give in that directory:

- Claude Code: what the CLI reports after reading the settings layers (user, project, local, managed
  and environment) in that directory as a session would. Mode is `initialize`'s current permission
  mode; model is the `/model` list entry for the model `get_settings` applied (the entry named by the
  settings, else Default); effort is the effort applied to that model and other models'
  `modelSettings` efforts. An unreported model shows as `Default`, mode as `default`. Unchosen values
  in a running Pane show the same way, and a continued conversation defaults to its last answer's
  model.
- Codex: model and effort from `config/read` in that directory (project layer included) and the
  mode matching approval, sandbox and reviewer (else `auto`).
- Antigravity: `model` (a label including effort) and `agentMode` explicitly saved in
  `~/.gemini/antigravity-cli/settings.json`, else what `agy acp` opens.
- Other ACP agents: the mode a new session opens with.

Nothing chosen in an earlier draft or Pane is remembered as a starting point.

**Saving choices.** Model, thinking, mode and option choices made in a new draft or a running Pane's
Composer are saved where the agent's own CLI saves them:

- Codex: app-server `config/batchWrite` into the active user layer, as the TUI does (`model`,
  `model_reasoning_effort`, the mode's `approval_policy`, `sandbox_mode` and `approvals_reviewer`,
  `service_tier`).
- Claude Code: the user `settings.json`, as `/model`, `/effort` and `/config` do. `model` is written
  as the alias the CLI's own `/model` list (`supportedModels`) shows, else as chosen; effort goes to
  `modelSettings.<model name without context suffix and date>.effortLevel` of the model it applies
  to; mode to `permissions.defaultMode`; Fast to `fastMode`. Higher layers are searched in Claude
  Code's order: user settings, the session folder's `.claude/settings.json` and
  `.claude/settings.local.json` (not parent folders), managed policy (macOS MDM or the Windows policy
  registry, managed settings files and `managed-settings.d`). A home-folder session whose project
  file is the user file counts it once. A file Claude Code ignores as malformed is judged by the keys
  Stoa reads (`model`, `fastMode`, `permissions.defaultMode`). `ANTHROPIC_MODEL` and
  `CLAUDE_CODE_EFFORT_LEVEL` are the environment layer.
- Antigravity: `model` (the label including effort) and `agentMode` (`""` for default,
  `accept-edits`, `auto`, `plan`) in `~/.gemini/antigravity-cli/settings.json`, as the CLI does.
- ACP **Auto Accept** (`auto_accept`) is behavior of Stoa's ACP client, so it is saved in the Host's
  `<state>/agent-providers/config.json` under the provider's `options.auto_accept` (Antigravity,
  Copilot and user ACP agents alike), read by new drafts and sessions.

Existing files keep their permissions and symlinks; new files are created as the CLI would
(Antigravity `0600`). A toast above the Composer reports saved; saved but overridden by a higher
layer (project, local, managed, launch options, system or environment, with the file); applied to
this session only; or not saved. Agents the Host reports as not saving their own settings
(`supportsNativeSettings: false`: Copilot and generic ACP agents) apply model, thinking and mode to
the session only and save only Auto Accept. Stoa remembers no other choice itself. A session-only
Claude model change uses the `set_model` control, which Claude Code does not write to settings,
though it may leave a `/model` line and output in the record. Options given to `stoa pane open` and
`stoa pane set` always apply to that session only.

`/model` and `/effort` sent to Claude Code from the Composer are applied by Claude Code. When the
command's output arrives, the Host reads the applied model and effort with `get_settings` and makes
them the Pane's choice, so the picker shows them and a relaunch keeps them. The model is the `/model`
list entry for the typed name, else the named entry running that model.

**Follow settings.** Codex's Standard and Fast speeds and Claude's fast mode on or off are explicit
choices. **Follow settings** in either menu clears the Pane's speed choice: Codex restores the tier
its current settings give when the next turn starts in the thread; Claude Code drops the session's
`fastMode` choice and shows the settings it rereads. It never edits the user settings file, so a
previously saved value can still apply. The lightning color marks an applied fast tier or fast mode.

**First send.** A draft's first send passes as session settings only what the person chose or the
draft received (settings a `/clear` carries over); the rest is the agent's own. A model is not
required, and the runtime never fills in the catalog's default. Claude Code without a chosen mode
starts, like `claude` in a terminal, in the mode its settings layers and policy give, showing the
settings' `permissions.defaultMode` until it reports its mode. Without a Fast choice no `fastMode`
goes into the flag settings, and withdrawing Fast removes it there so the agent's own `fastMode`
applies. Codex takes model and effort from the Pane directory's settings (`config/read` with `cwd`,
project layer included), sends no `serviceTier` without a Speed choice, and shows the mode matching
the settings' approval, sandbox and reviewer.

Before sending, the Daemon writes an `accepted: false` marker in
`<state>/draft-receipts/<pane>.json`; on success it replaces it with a receipt holding only the draft
and session identity and agent metadata, no conversation copy. An accepted first message is never
sent again, whether the Server publication is retried or the Daemon restarts. A state with only the
marker left is reported as an error instead of resent. An agent that refused the first prompt but
recorded it is kept. After the session exists, its provider and directory cannot change.

## Fork

Fork is the agent's own feature. The Fork menu appears only when the Pane's Host says it can fork the
agent's sessions (`nativeSessionFork`: Claude Code, Codex, and resumable ACP agents that advertise
`sessionCapabilities.fork`), and Stoa never imitates a fork. Agents whose protocol forks only from
the end of the conversation also set `nativeSessionForkTailOnly`, so Stoa shows Fork only on the
last finished turn and while a turn runs (sending an empty boundary) and refuses earlier-turn
boundaries. The original session and conversation are unchanged. The new Pane opens beside the
source, or in a new `Fork` Workspace and Tab on the same Host when the person chooses a new
workspace.

1. `fork-agent` sends `forkAgent`, with the chosen finished turn as the boundary; a running turn's
   menu (or a tail-only agent's last finished turn) sends no boundary.
2. The Agent Host finds the first prompt the provider received after the chosen turn and copies the
   conversation up to it (all of it without one) into a new native session. Claude Code: the Daemon
   (`claude_fork.rs`) copies the transcript into a new session beside the original, in the format
   Claude Code's own fork writes, so `claude --resume` continues the copy where it ends. The fixtures
   in `apps/daemon/src/test-fixtures/claude-fork` check that it writes what Claude Code's fork writes
   for the same transcripts. Codex: `thread/fork`, cut before the boundary turn with `beforeTurnId`.
   Codex lets one app-server use a
   thread, so the original's app-server releases the copy before handing it over. History from an old
   Codex that did not record turn starts cannot be cut, and the reason is shown. ACP: `session/fork`
   with `sessionId`, `cwd` and `mcpServers`; when the server advertises `sessionCapabilities.close`,
   the source process closes the copied session with `session/close` before the new Pane opens it.
   Antigravity 1.5.28+ also supports per-turn fork by passing the chosen answer's `messageId` in
   `_meta.jetbrains.air.fork`; other ACP agents (and Antigravity 1.5.23–1.5.27) set
   `nativeSessionForkTailOnly` and fork from the current end of the session.
3. A running agent forks as is: the original turn keeps running and the copy continues as a session
   interrupted at that moment (Codex records the turn as `interrupted`), as both agents' own forks do.
4. The Daemon resumes the copy under a new Pane ID with the original's model, mode, thinking and
   feature settings.
5. The Server creates the Root Agent Pane with `TabAddRootAgentFork`. If that fails the Daemon closes
   the resumed session; the native copy stays in the provider's session list.
6. `forkCreated` goes only to the requesting attachment, so only that window focuses the new Pane.

A Fork Pane is an independent Root Agent showing the whole original conversation (tool results and
reasoning included) from the start, and does not close with its source (except for `session/resume`-only
ACP agents that do not support `loadSession`, which open the copied session ready for prompts without
replaying history). A turn copied while running
shows as the copy recorded it, interrupted ([failed and interrupted
turns](#failed-and-interrupted-turns)).

A Claude Code fork takes the title `/branch` gives: the first visible prompt (whitespace collapsed,
cut at 100 characters; else the first command; else `Branched conversation`) plus ` (Branch)`, or
` (Branch N)` with the smallest free number when another session in the project has that title. The
new session a rewind creates inherits the original's `/rename` name, or has no title without one.

## Rewind

**Claude Code.** Rewinding the conversation (or conversation and files) continues in the same
session, like CLI `/rewind`: no new session or title, the conversation shows up to the message before
the rewound prompt, and the next message follows it. As in the CLI, that point lives only in the
agent process until the next prompt; closing the Pane or switching sessions before then returns to
the pre-rewind branch, and the Pane is not moved to another Agent Host meanwhile. Rewinding before the
first prompt starts a new empty session (the CLI offers no empty conversation in the same session),
and rewinding to a prompt before the last compaction copies the conversation up to there into a new
session, since Claude Code does not continue from before a compaction.

The CLI commits the new branch as a checkpoint as soon as the next prompt is sent, but Claude Code
opened at a resume point writes its end as a checkpoint only when it exits normally. If the process
dies in between, both the terminal and Stoa continue the pre-rewind branch. Closing the Pane or moving
it to another Agent Host exits the process normally and writes the new branch. Stoa never writes the
checkpoint itself. With the same session open in Stoa and a terminal (unsupported), the branch of
whichever closes last wins, because each Claude Code process writes its own end on exit.

Opening a Claude Code conversation shows only the branch Claude Code would continue. Turns undone
with `/rewind` in a terminal stay in the transcript but neither show nor can be rewound to; undone
before the first prompt, the conversation is empty. The branch is found from the newest `last-prompt`
checkpoint (or the last row, when it continues that branch) by following `parentUuid`. Rows that
branch off without starting a new prompt (tool results beside parallel calls, attachments, hook
messages) stay. Where the CLI reads only after the last compaction, Stoa follows
`compact_boundary`'s `logicalParentUuid` (or the row just before the boundary when absent) and keeps
showing the earlier conversation with a boundary mark: showing more of what the agent really said is
the screen's job.

**Codex.** Like the TUI's Esc-Esc rewind, `thread/revert` cuts the same thread before the rewound
prompt's turn. Only the conversation rewinds (not files), and only after a running turn ends. The Pane
stays on the session; the conversation and subagent list are reread as Codex left them, and the
background command list empties because Codex unloads and reloads the thread. The next prompt
continues the remaining conversation, and reopening shows only that. As in the TUI, messages added
during a turn are not rewound separately; a thread in the older non-paginated format cannot be
reverted, and the reason is shown. When another client of the same app-server reverts the thread
(`thread/reverted`), the history is reread.

## `/clear` and `/exit`

These are Composer built-ins. Agent core turns the Tab into a new draft on `/clear` (`/new`) and closes
it on `/exit` (`/quit`, `/q`), then asks to archive the agent. Stoa archives nothing; it replaces or
closes the Pane. Claude Code's own `/clear` (`/reset`, `/new`) is not a built-in: Claude Code empties
the conversation in the same process and continues in a new session (carrying scheduled loops and
cron along), and the Pane follows that session.

- The Pane connection turns the archive request into `tabClosePane` for that Root Agent Pane
  (`/exit`) instead of sending it to the Host.
- `/clear` uses `tabReplaceRootAgentWithDraft` to put a new draft in the same place, with the
  provider, cwd, model, mode, thinking and feature setup Agent core passes and `newAgent: true`. The
  archive request that follows waits for this.
- Both close the session with the projection, as `tabClosePane` does, and land in [recently closed
  items](closed-items.md).
- The Composer hides until the archive request ends. If the Pane cannot be replaced or closed, the
  Composer comes back and Stoa reports the mutation error.

## Subagent conversations

Agent core's provider-subagent store owns subagent lists, states and timelines; the subagent panel
draws them. Stoa places a subagent conversation the person opens as a read-only
`SubagentProjection` Pane, which creates no runtime or session.

1. Opening one from the subagent track makes Stoa's `navigation` send `openSubagent`.
2. The Daemon finds the subagent in the parent runtime (opening from inside a projection still finds
   it under the original Root Agent).
3. The Server reuses a Pane for the same parent and subagent in the same Tab, or creates one beside
   the parent with `TabAddSubagentProjection`.
4. `projectionCreated` goes only to the requesting attachment, so only that window moves focus.

A projection mounts `ProviderSubagentPanel` (`panels/provider-subagent-panel`), which reads the child
thread through the parent provider: the Daemon routes `agent.provider_subagents.list` and
`agent.provider_subagents.timeline.get` to the parent Pane and reads snapshot, history and search
there too. File reads (`file_explorer_request`) are answered for images in the conversation; other
requests are refused with "A subagent conversation is read-only." Run state follows the provider's
subagent state.

- The projection's open-parent action focuses the parent Root Agent Pane; in a shared link it opens
  the shared conversation in a new tab.
- Closing a projection only removes the screen; the subagent's run and history stay.
- Closing the Root Agent closes its projections in the same Tab in the same mutation. When the root's
  provider session ends, child runs end.
- After a Daemon restart the Server's Pane list (`ReconcileStoredState`) re-registers projections.
  A projection never owns or resumes a child process.
- A projection has no Composer, so it makes no attachments, and child output is never copied into the
  parent.
- A Claude subagent's facts line (its row and its Pane's subtitle) reads like
  `Explore · Sonnet 5 · Very high · 1.2k tokens` in the display language; one with neither name nor
  kind is **Claude subagent** or **Codex subagent**. A finished Claude subagent's token count is the
  total its Agent tool result reported (`toolUseResult.totalTokens`); later progress counts do not
  change it.
- **Antigravity subagents** (agy's `invoke_subagent`, also used for image generation) are read from
  agy's records, because agy reports only their start over ACP and marks them complete at once. The
  parent's `brain/<id>/.system_generated/subagents/<child ID>.json` gives role (`Role`), kind
  (`TypeName`) and whether it was killed; the parent message that opened the child (the child's
  `messages/*.json`, `sourceMetadata.tool.toolCall`) gives the starting tool call and task; the child's
  `transcript.jsonl` gives the steps. Nested subagents work the same way.
  - The parent's `invoke_subagent` row is a subagent row with role and task; the track shows
    `role · kind` under the task.
  - State is the record's last step: an answer without tools is done, a failed model step failed, a
    kill interrupted, anything else running. An unfinished record left by a process that has already
    ended is interrupted.
  - The runtime reads the records when the session opens, when an `invoke_subagent` row arrives and
    when a turn ends, and in between rereads only the children whose record directory changes
    (`notify`). New record directories are added to the watch in batches and rechecked after
    registering, so records written meanwhile are read.
  - The child conversation shows the messages it received (the task; later parent messages as from
    the main agent; other subagents' messages as from their role), thinking, answers, tool calls and
    results (without agy's timing header). Images from `generate_image` are drawn like Codex's
    generated images; files other tools record are listed by path under the result. A subagent
    missing from the records shows only as its parent row (role, task).
  - When a subagent's tool asks for approval, agy sends the tool call (`<child ID>:<call ID>`) and
    the approval request to the parent session, so both appear in the parent conversation.

## Host agents

In Host settings, **Check again** asks the Daemon to run each installed built-in CLI with
`--version` in its configured environment. It compares stable versions from the Homebrew cask for
a recognized cask install, the Antigravity platform manifest for agy, the configured native
Claude Code channel (`autoUpdatesChannel`, default `latest`), or the npm latest tag for
Codex, npm Claude Code and Copilot. This check contacts those services only on a check or update.
The Host reports the executable path, installed version, latest release and updater over the
sealed Host agents channel. A failed lookup leaves that version unknown.

An update requires confirmation. The Daemon resolves the installation again and rejects a stale
selection or concurrent update. It runs the matching Homebrew cask upgrade, global npm install
or native Claude or agy update. Homebrew refreshes the cask API for this command even when
automatic updates are disabled. The Daemon reports the resulting inventory even when an installer
exits successfully but misses the target. npm must reach the chosen version. Homebrew and native
updates may install a newer stable version. Other layouts and wrappers
require a manual update. Running sessions stay open. The Web marks update requests with
`X-Stoa-Cli-Update: 1` so the relay allows five extra minutes for installation.

The agents a Host can run are set by the runtime's provider registry
(`apps/daemon/src/agent_runtime/registry.rs`): the built-in providers (`claude`, `codex`, `copilot`,
`antigravity`) and ACP agents the user adds with `extends: "acp"`, in the registry's order and names.

- Built-ins can be disabled but not removed, and their entries cannot have `extends`; a built-in
  entry with `extends` stays listed as unrunnable with the reason, and starting and reopening fail.
- Copilot (`copilot --acp`) and Antigravity (`agy acp`) are built-ins run over ACP. Their `command`
  replaces the executable and leading arguments, and Stoa appends the ACP arguments.
- Every user ACP agent registers, runs and recovers the same way, with name, command and
  availability from its definition. An entry whose `extends` is neither a built-in nor `acp` extends
  an agent this Host lacks: it stays listed as unrunnable, the settings show the reason, and starting
  and reopening fail with it. Other agents and the runtime keep working.
- A Host drops the Grok entry an earlier Stoa added (enabled, named `Grok`, `grok agent stdio`) once,
  if unchanged and no Pane runs Grok; a changed entry stays (`apps/daemon/src/agent/host_agents.rs`).

**Antigravity** (`antigravity`) runs the Antigravity CLI's ACP server (`agy acp`).

- agy's tool-result formats (a command's timing and exit-code header; a read file's range header
  and line numbers) are read as command output and exit code, and file content and start line. Its
  step checklist (`update_steps`) is the agent's task list, not a tool row, and `invoke_subagent`
  children show as [subagent conversations](#subagent-conversations).
- Tool approvals arrive as ACP permission requests. Structured questions (`ask_question`) work
  because Stoa announces `clientCapabilities.elicitation.form` in `initialize` and draws
  `elicitation/create` as a question card (numbered options, **Recommended** badge, multi-select
  hint, free-text Other, tabs for several questions), answering with the raw values of the chosen
  options and free text in `action: "accept"`; closing answers `decline`, cancelling the turn
  `cancel`. When `agy acp` falls back to chat text instead of `elicitation/create`, or Stoa refuses an
  unsupported ACP request or elicitation, a fallback warning row stays in the conversation so the
  person knows it is not a normal answer.
- Mode (Default, Accept edits, Auto, Plan), model and conversation are agy's. `agy acp` does not read
  `settings.json`'s `model` or `agentMode` when opening or reopening (`session/new`,
  `session/load`), so for unchosen values in drafts and when opening or resuming, Stoa reads the
  `model` and `agentMode` explicitly saved in `~/.gemini/antigravity-cli/settings.json` (honoring
  `--gemini-dir`, `--app-data-dir`, `--cli_dir_name`), shows them and applies them; a value that
  cannot apply is ignored and `agy acp`'s default stays. Without an `agentMode` key nothing is
  guessed and the Default `agy acp` opens with stays. Each model's thinking choices are only the
  levels it supports in `availableModels` and `configOptions` (fixed-thinking models such as
  Orchestrator have none).
- On reopen agy replays the conversation with `session/load`. ACP replay carries no times, so
  restored rows take them from agy's session record
  (`brain/<id>/.system_generated/logs/transcript.jsonl`): a user row (matched with its images) the
  `USER_INPUT` step's `created_at`, the following answer and tool rows the `PLANNER_RESPONSE` and
  tool-result steps in order. A row without a matching step inherits the previous row's time; if
  the first row cannot be matched it stays `timestamp: null`, so the screen never invents durations
  or send times. The same record supplies `ask_question` answers missing from the replay (the tool
  result's `A1: …`) and compactions (`CHECKPOINT` steps, which ACP never reports) as compaction rows
  like Claude's (manual when answering `/compact`, else automatic, with the tokens the summary read);
  a checkpoint recorded after a running turn's prompt is added when the turn ends. Live turns keep
  their durations across a Daemon restart from the time the thin Agent Host recorded on each raw frame
  (`RawFrame.timestamp`).
- Availability is finding `agy` at version 1.5.4 or later; older versions show an update error. A
  saved Full access mode is not sent, since agy has none. Enabling and command overrides work as for
  other built-ins. No plugin host or plugin installation runs.

**Settings.** `<state>/agent-providers/config.json` holds `enabled` (defaulting per built-in) and, for
user agents, `label` and the `command` argv. Changes reach the registry and Agent Host without
touching open sessions. The Agent Host and the Daemon runtime share that home, and each follows the
other's changes by watching the file. The Host adds no MCP servers to agents.

**Availability.** A provider finds its executable the same way it would launch it, also for disabled
agents; the question is whether the Host can start that agent.

**Environment and `PATH`.**

- On Unix, the runtime and agents started from Stoa's screen run with the login shell's environment
  (`-i -l -c`, 5-second limit; `apps/daemon/src/login_path.rs`). `PATH` puts the login shell's first
  and the service's inherited `PATH` after it; no install locations are guessed.
- An agent opened by an agent command typed in a Stoa Terminal runs with that shell's environment,
  minus the agent command directory in `PATH`. That environment stays in the agent's memory, is reused
  on reopen and is never written to the agent's record.
- Neither gets variables from the screen, Stoa or the runtime
  ([Daemon](daemon.md#installation-and-per-user-services)). Inherited `CLAUDE_CODE_ENTRYPOINT` and
  `CLAUDE_AGENT_SDK_VERSION`, and markers of another Claude Code session that launched the Daemon
  (`CLAUDECODE` and so on), are removed.
- Claude Code runs with `CLAUDE_CODE_ENTRYPOINT=stoa`, naming Stoa as the launcher the way the VS Code
  extension uses `claude-vscode`; Claude Code records it in the session and sends it with requests.
  The CLI's `/resume` list hides names starting with `sdk-`, so Stoa sessions appear there like
  terminal ones.
- Without a readable login shell, the inherited environment and `PATH` are used and the settings
  screen shows why. Windows uses the inherited environment and `PATH`.
- Rechecking in settings rereads the environment and hands it to the Agent Host first, so a newly
  installed agent is found without restarting the Host. The Agent Host also rereads the environment
  when opening a session, so tools installed after it started work in new sessions. A result read in
  the last 10 seconds is reused, and a failed read keeps the previous environment.

**Working directory.** For an agent command typed in a Stoa Terminal, when the shell's `PWD` names
the process's directory (even through a symlink), that name becomes the Pane's directory, like
`pwd -L`; otherwise the physical path. The agent runs in that directory with the same `PWD`. An Agent
opened from Stoa's screen inherits the physical path the Terminal Host knows and runs without `PWD`.
Codex decides its directory with getcwd in a terminal, so the Codex provider passes the real path
(`realpath`) as the thread's and turn's `cwd` when opening or resuming, or the given name when it
cannot be resolved.

**Provider and icons.** An Agent Pane's provider is the registry's provider ID. Stoa's chrome (sidebar,
Pane header, menus, settings) and the Agent Pane use the same provider icons
(`apps/web/src/components/provider-icon.ts`): Codex, Claude Code, Antigravity (including `agy`) and
Grok use bundled product logos from LobeHub Icons ([other marks](../../TRADEMARKS.md#other-marks)),
drawn single-color in the row's text color in the sidebar and mobile Workspace drawer. Elsewhere the Agent Pane prefers the SVG the Host sends, except for providers Stoa
draws itself (`apps/web/src/agent/icons/provider-icon.tsx`); a provider without a registered image
gets the generic Agent icon.

## Agent commands in the Terminal

`claude`, `codex` and `agy` typed in a Stoa Terminal open the session that CLI would open as a Root
Agent Pane in the Terminal Pane's place. The Terminal's shell puts the agent command directory first
in `PATH` ([Terminal](terminal.md#pty-lifetime)); each command there runs the installed `stoa` (in
development, that binary) as `stoa agent-shim <program> -- <arguments>`
(`apps/daemon/src/agent_command.rs`). A Daemon upgrade replaces that `stoa`, so command-line parsing
and the Daemon always match. Outside Stoa the same commands open each CLI's own screen.

- Only command lines that open an interactive session open a Pane. Subcommands (`claude mcp`,
  `codex exec` …), `-p`/`--print`, `--help`/`--version`, `claude --bg`/`--desktop`, runs whose stdin
  or stdout is not a terminal, and runs without `STOA_PANE_ID` execute the CLI found in `PATH` without
  the agent command directory, with the same arguments, or return 127 with
  `<program>: command not found`. Agent commands are recognized by their first two lines
  (`# Stoa Terminal agent command`), so they never rerun themselves even without `STOA_AGENT_SHIMS`,
  and never enter the agent's `PATH`. Arguments of a Pane-opening command line must be UTF-8.
- Options are parsed as each CLI parses them (Claude Code 2.1's Commander, Codex 0.172's clap,
  Antigravity 1.5's Go flags).
  - Model, permission mode, reasoning effort and name become session settings shown in the Pane:
    `claude --model`, `--permission-mode`, `--dangerously-skip-permissions`, `--effort`, `-n`;
    `codex -m`, `--dangerously-bypass-approvals-and-sandbox` (`--yolo`), `--approve-for-me`;
    `agy --model`, `--mode`, `--effort`. `claude -n` names the new session and Claude Code records
    it, so it is not repeated on reopen; `-n` on a resuming command line is an error.
  - Other options become the session's `launchArguments` as typed, appended to the configured
    command when the agent process starts (`claude --safe-mode`, `--add-dir`, `--settings`,
    `--mcp-config`; `codex -c`, `--enable`, `--disable`; `agy --add-dir`, `--sandbox` …).
    `codex -s` and `-a` become `-c sandbox_mode=…` and `-c approval_policy=…`. Stoa adds
    `--allow-dangerously-skip-permissions` so Claude Code can switch to Bypass later, except with
    `--restricted`, which refuses it. Session settings live in the Daemon database and the Agent
    Host, so reopening runs with the same arguments.
  - Prompt arguments (`claude "…"`, `codex "…"`, `codex resume <ID> "…"`, `agy -i "…"`) are sent as
    the first message once the session opens. `codex -C <dir>` changes the working directory.
  - Options Stoa does not know, `--print`-only options and options a Pane cannot honor
    (`claude --tmux`, `--ide`, `--worktree`, `--fork-session`, `--session-id`, `--cloud`;
    `codex --image`, `--profile`, `--search`, `--add-dir`, `codex fork` and `agents`;
    `agy --settings`, `--project` …) end with an error naming the option, and the Terminal stays.
- The command line picks the session:
  - No session option: a new session.
  - `claude -r <ID|name>`, `codex resume <ID|name>`, `agy -r <ID>`: that session. A name must match
    exactly one session across all directories. When nothing matches, Claude Code opens the
    [session list](#session-list) with that value as the query.
  - `claude -c`, `codex resume --last [--all]`, `agy -c`: the latest session in the current directory
    (all directories with `--all`).
  - Resuming without naming a session (`claude -r`, `codex resume [--all]`) opens the [session
    list](#session-list).
  - A session resumes in the directory it ran in; if the agent does not say, in the current
    directory; with a directory on the command line (`codex -C`), there. Names are looked up in the
    current directory first.
  - Session lists and name and latest lookups ask the agent with the typing shell's environment
    (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` …).
- If the session is already open in a Pane on that Host, or another Pane is starting it (another
  Terminal's command or a session-list choice), no Pane is created: the command says so and the
  Terminal stays. A session list says so for such a session.
- Otherwise, as a CLI shows its screen before the session is ready, the Daemon turns the Terminal
  into that agent's starting draft work Pane before starting the session (`target.launching`,
  `POST /api/daemons/{id}/session-picker-panes`). The Pane shows the agent's icon, **Starting
  <agent>** and the directory (`apps/web/src/components/agent-launch.tsx`); the Daemon starts the
  session in that Pane, which becomes a Root Agent as a draft does on its first send. If switching
  fails, the Terminal stays.
- If the session cannot start (including when another Pane has it open), the Pane stays a draft of
  that agent and shows why. The work connection asks with `launchStatus` (answered in the asking
  device's language); later failures come as a `launch.failed` message. A starting command lives only
  in the Daemon's memory, so after a Daemon restart the Pane asks to rerun it in a terminal; an error
  asking the status becomes the reason. While starting, the draft's first send is refused so it cannot
  create another session; after a failure the draft's Composer can start a new one. Closing the Pane
  while starting closes the started session and does not send the command's prompt.
- Without an answer to the switch request, the Daemon rereads the Pane to see whether it switched. If
  that fails too, the command fails; if the Server had switched, the Terminal is gone and the Pane asks
  to rerun the command, with the same environment, in a new terminal.
- `stoa pane open --resume` is refused likewise while another Pane is starting the same session.
- Disabled and unrunnable agents fail to start with the registry's error (`Provider 'x' is disabled`
  …). Stoa runs no login precheck: the provider runs the agent CLI installed and signed in on the Host,
  and release artifacts contain no Node.js or npm packages.
- Settings the command line does not choose follow the agent's own settings, as running the CLI in
  the same terminal would. The Host remembers no choice from other Panes.
- `stoa agent list` (`--list`) and `stoa agent info <id>` show the Agent Host registry inside and
  outside Stoa. No `stoa` command starts an agent; other agents open from the screen's New Pane menu.
- Using one session in a Stoa Pane and in a CLI outside Stoa at the same time is unsupported.

### Session list

Resuming without naming a session turns the Terminal Pane into that agent's draft work Pane
(`target.resume` with `all` and `query`, `POST /api/daemons/{id}/session-picker-panes`), and the Pane
becomes a list of saved sessions (`apps/web/src/components/session-picker.tsx`). The query is one
line of at most 4096 bytes. A command arriving from a Pane that is already a list is refused.

- Up to 50 sessions, most recent activity first, switching between **This directory** and **All
  directories**, searchable by name, first request and ID. A row shows the session name (else first
  request, else **Untitled session**), the directory when listing all directories, the last activity,
  and **Open** when another Pane has it open.
- The work Pane's `listSessions` gets the list from the Daemon's per-provider listing (Claude Code
  records, Codex app-server, ACP `session/list`) with the typing shell's environment. Metadata the
  source does not give is not guessed.
- Claude Code's list matches what `claude --resume` shows
  (`apps/daemon/src/agent/native_claude.rs`, compared with claude 2.1.339):
  - **This directory** is only that directory's records; sessions of other git worktrees are not
    added, as in the CLI's default.
  - Only records named by a session UUID appear. Left out: sessions a program ran (`entrypoint`
    `sdk-cli`, `sdk-ts`, `sdk-py`, or daemon sessions), records starting with a subagent line,
    conversations with only local commands or attachments and no messages, and sessions continued in
    another session that has a conversation (`continued-in`).
  - The name is the `/rename` name, AI title, `summary`, last prompt, then first prompt (else the first
    command run). Only the first and last 64 KiB of a record are read.
  - Last activity is the last message time in the final 64 KiB, capped at the file's modification
    time; ties go to the later-modified record. Records are read newest-modified first, up to 500
    sessions.
  - `claude -c` is the first session of the same list. Sessions chosen by ID, name lookups and Pane
    recovery search all records regardless; the CLI opens any session by ID too.
- Choosing a row makes `resumeSession` open the session in the same Pane as the command would have
  (same options, environment and first message, in the session's directory), and the Pane becomes a
  Root Agent as a draft does on its first send. A session open in another Pane is reported, its first
  message is not sent and the list stays. A list opens one session at a time; a second choice from
  another device waits for the first.
- The listing command's options and environment live only in the Daemon's memory: after a Daemon
  restart no session can be chosen and the Pane asks to rerun the command in a terminal. Closing the
  Pane forgets them.
- A new Agent draft from Stoa's screen never shows a session list.

## Conversation settings

Settings › Display and input (`/settings/display`) places the `settings/settings-page` view in the
settings column to show `settings/conversation-settings`; the view loads with the Agent Pane code on
first open. The settings screen and Panes share one settings store and resource cache.

- Sections: Agent conversation (**Expand reasoning automatically**, **Chat display**), Sending
  (**Send shortcut**, **Default send**) and Editor (Vim key bindings for file sources). **Send
  shortcut** appears only with a physical keyboard. **Chat display** defaults to collapsing each
  finished turn into one summary line; a browser with a saved value keeps it.
- Language, theme, fonts and conversation size are Stoa's.
- Conversation and editor settings are saved through `pane-settings.ts` in the browser's
  `@stoa:app-settings`, keeping fields from other versions. Sharing the Panes' resource cache, changes
  apply to open Panes at once. Each key holds its JSON string as written, and other keys are untouched
  (`apps/web/src/agent-storage.test.ts`).
- Pane state shared across the browser is Agent core module signals. `persisted.ts` reads the kept
  ones from `localStorage` on start and saves them on change:

  | Key | Content | Saved |
  | --- | --- | --- |
  | `stoa-drafts` | Each Composer's unsent text and attachments (`{ version: 1, drafts }`, active drafts only). An unreadable draft is dropped alone | Batched over 200ms, and at once when the page hides or unloads |
  | `@stoa:explorer` | Explorer's open folders per workspace, sort and hidden-file display (`{ openFolders, sort, showHidden }`); a field that does not read falls back alone | On every change |

  Not saved: a new agent's first-prompt creation attempt (`create-agent.ts`), scoped context
  attachments (`context-attachments.ts`; the scope's owner clears them), provider subagents and their
  history (`subagents/index.ts`).

## What the conversation shows

The rule throughout: the Pane shows what the agent's own terminal shows, read from the agent's
record, the same live and reopened. What the terminal keeps in a status line or footer stays out of
the conversation, and rows that only ever arrive live are absent from a reopened conversation. The
provider adapters are in `apps/daemon/src/agent_runtime/` (`claude_*`, `codex_*`, `acp_*`,
`antigravity_*`).

### Messages from other sessions and subagents

- Messages and hand-back reports from Claude Code subagents and messages from other Claude sessions
  show as sent by that agent, not as the person's bubble: the provider's mark and **Sent by <name>**
  above, the body without its envelope (`<agent-message …>` and the cross-session one) inside. They
  can be copied, not rewound or recalled with the up arrow. Live and replayed they are the same row,
  matched by the Claude record ID (`source_uuid` in a running turn, `uuid` when it woke the session).
  The sender links to its Pane when Stoa shows one, else is plain text with the name Claude Code shows.
- A message from the main agent that wakes a finished Claude subagent shows in that subagent's Pane as
  sent by the main agent, without Claude Code's wrapper; queued ones (`queued_command`) too. Claude Code
  neither records nor streams messages to a running subagent, so they do not show.
- When Claude Code holds a peer message instead of delivering it (`system/peer_message_hold`, for
  differing permission modes or the `crossSessionInbound` setting), a warning row like the terminal's
  names the sender, the cause and, for differing modes, that `crossSessionInbound: accept` delivers it;
  later delivery or a drop gets its own row. Approving happens only in the terminal's dialog.

### Items and requests the Pane cannot draw

- What the conversation cannot draw becomes an **Unsupported item: <kind>** row that expands to a JSON
  copy (cut at 4,000 characters, saying so). Unknown timeline kinds and ACP session updates the provider
  does not read (`session/update/<kind>`) are such rows.
- A request the Pane cannot draw or answer becomes an **Unsupported request: <kind>** card with its
  content and one refuse button, and the Pane waits for the person. Refusing sends that protocol's
  refusal: Claude Code MCP elicitation `decline`, dialogs (`request_user_dialog/<kind>`) `cancelled`;
  Codex `item/tool/call` a failed tool result, `applyPatchApproval` and `execCommandApproval` `denied`,
  URL-mode or required-input `mcpServer/elicitation/request` `decline`, anything else a JSON-RPC error;
  ACP unsupported `elicitation/create` `decline`, other unknown client requests JSON-RPC `-32601` with a
  fallback warning row. The card goes away on Codex's `serverRequest/resolved`, when the turn ends, or
  when Claude Code's turn is stopped. Claude Code sends only dialog kinds the host announces, and Stoa
  announces none.
- Providers deliberately leave out what the terminal does not draw or shows only transiently, what
  another row already shows, metadata and telemetry, and results of requests the client started; Claude
  Code's list is `agent_runtime/claude_unsupported.rs`.

### Claude Code rows

- Record attachments the terminal draws as one line become notice rows in its words: files read along
  (`Read <path> (N lines)`), directory listings, loaded instruction files, what compaction restored,
  newly available skills and agent kinds, background task state and hook output
  (`<hook> says: <message>`). Other system records whose text the terminal shows (`informational` …)
  become rows of matching level. Unknown shapes are unsupported items.
- Local commands (`/model`, `/context` …) show as a user line and their output as a notice row with
  Markdown drawn as the terminal draws it; stderr is an error row, empty output and colors are left
  out. Records written as user messages (`<command-name>`, `<local-command-stdout>`) and as
  `system/local_command` draw alike. The live `<synthetic>` answer carrying the output, the `result`
  repeating it and output re-sent from `preserved_messages` after compaction are not drawn twice.
- Some lines exist only in the transcript, so Stoa reads them from it even while running and places
  them where a reopened conversation would: the Stop hook summary (`system/stop_hook_summary`;
  **Ran N stop hooks** with the stop reason and each `Stop hook error:` and `Stop hook feedback:`, an
  error row with errors, else a warning row), and a background task's midway report that wakes an idle
  session (the woken turn's first row; Claude Code streams only from that turn's `init`). The same
  report arriving during a turn is recorded into it and shows as the same task notification row.
- MCP servers a turn's `init` reports as `failed` (`mcp_servers`) show in the Composer track's warning
  pill as `MCP · <server>`; `needs-auth` servers are not warnings (the terminal shows them only in
  `/status`). The pill reflects the last `init`.
- Question cards put free text beside each question's options, like the terminal's `Type something`,
  joined after chosen options with `, `. The terminal's `Chat about this` has no SDK answer; sending a
  message while a question is open refuses the question and sends the message.

### Codex rows

- Codex draws only what its terminal draws: `sleep`, `hookPrompt`, `model/rerouted` and goal state
  changes are not rows, and the goal status in the terminal's footer is read with `/goal`. A turn
  stopped by the goal budget gets the terminal's error row. Review mode has start and end notice rows
  and the review is the agent's answer. `subAgentActivity` is a subagent row at its start and notice
  rows after. A finished hook that did not succeed silently shows its result and text. Actions the
  auto-approval review denied or timed out on are warning rows; approvals and interrupted reviews do not
  show.
- An image Codex opens (`imageView`) is a file-read row with its path. Generated images are drawn from
  the original Codex saved on the Host, open large, and can be copied or downloaded under their name.
- MCP tool calls are named `<server>.<tool>` and expand to input and result text; result images are
  drawn below the output, audio and resources use the terminal's words.
- **Warnings** go into the Composer track's warning pill (**N warnings**), as the terminal keeps them in
  a footer count and warnings view, each under the terminal's source label: `warning` and
  `configWarning` are **Startup** until the first turn starts (including warnings sent while accepting
  it) and **Warning** after; `deprecationNotice` is **Deprecation**; `guardianWarning`,
  `model/verification` and `autoApprovalReview/strictReviewRequired` are **Warning** (an auto-review
  approval shows nowhere); SKILL.md load errors from `skills/list` are per-file entries plus a count
  line for later ones; a failed or cancelled MCP server start (`mcpServer/startupStatus/updated`) shows
  under `MCP · <server>`. Counting is per server and per text. Warnings stay for the session, since the
  Pane has nowhere to show dismissed ones again. They are not in the rollout, but Codex repeats startup
  warnings when a thread starts, resumes or its server restarts, so a session continued in a new process
  shows what that start reported. The agent snapshot carries them (`warnings`; MCP ones also in
  `mcpStartupWarnings`), so reopened Panes and other devices see the same. A child thread's warnings do
  not count, and the Windows world-writable warning the terminal hides is left out.
- Closing a synchronous question card answers `answers: {}`. Asynchronous questions (`agentMessage`
  with `delivery: async`) show in the question card while work continues; answers go to that turn by
  `turn/steer`, and skipping or the turn ending closes the card.

### Other rows

- **Background commands.** When Codex or Claude Code runs commands in the background, the Composer
  track shows **N background commands**, from Codex's `thread/backgroundTerminals/list` or Claude Code's
  `background_tasks_changed`, sent in the snapshot and live events of a dedicated Pane connection.
  Agents that can stop one task (`taskStop`: Claude Code's `stop_task`) put a stop button on background
  command and running subagent rows. Stopping a turn does not stop background tasks.
- **Visualizations.** A Visualize content reference on its own line in an answer shows its HTML
  fragment in place (the reference stays in the record): up to 1 MiB read through the Pane's Host file
  access, in a sandboxed frame whose external resources are limited to Visualize's CDN list
  (`apps/web/src/agent/markdown/visualization.tsx`).
- **Errors and notices.** Failed turns and failed turnless commands (Codex's `/compact` …) are error
  boxes, not answers. The runtime's stock failures (`Claude run failed`, `Codex turn failed`, a failure
  without provider text) show in the display language with `code: <code>`; provider errors show as
  given. Claude switching sessions is a notice box. Codex `/compact` and `/goal` results are notice
  rows, and `/goal` without arguments shows Codex's goal or its usage.

### Approvals and plan approvals

An approval card shows every option the agent's CLI offers for that request, in that CLI's words in
the display language, and answers what the CLI answers. The runtime neither invents nor drops options.
An option taking text has an input whose Enter chooses it; the text may be empty.

- **Claude Code** (2.1.332): `Yes`; a "don't ask again" row worded as the terminal words the request's
  `permission_suggestions` (rules saved to `localSettings` or `session`, directories, accept-edits
  mode), absent with `suppress_always_allow_rule` or nothing to show, and sent as
  `updatedPermissions`; and `No` taking text. Text in `No` reaches Claude and the turn continues;
  without text the turn stops, like the terminal's Esc. A subagent's request only refuses. Answers carry
  the SDK's decision class. Plan approval (`ExitPlanMode`) offers implementing in the pre-plan mode
  (bypass or auto when it was, else `Yes, auto-accept edits`), `Yes, manually approve edits`, and
  `No, keep planning` with text. The terminal's `Yes, clear context …` and cloud Ultraplan cannot be
  requested this way and are absent.
- **Codex** (0.172): command approvals list the request's `availableDecisions` in order in the
  terminal's words (`Yes, proceed`, the prefix rule, `acceptForSession`, network host rules,
  `decline`, `cancel`), or the terminal's defaults without a list. File change approvals, extra
  permissions (`item/permissions/requestApproval`) and consent-only MCP approvals follow the terminal
  likewise. `cancel` stops the turn. A message sent while a turn waits for approval answers it
  `decline`, and the turn continues with that message.
- **ACP**: every `session/request_permission` option under the agent's own name, answered with its
  `optionId`. Antigravity (agy 1.5.21) offers `Allow` and `Deny`.

### Failed and interrupted turns

- A turn's footer shows the failure or interruption the provider recorded, with the Pane status's icon
  and name. An end reason only in ACP's `session/prompt` answer is not such a mark. `stoa pane read`
  shows the same marks.
- Claude Code: `isApiErrorMessage` is an error row and a failed mark unless Claude continues in the
  same turn; `isAbortedMidStream` and the person's stop record mark it interrupted. The stop record
  (`[Request interrupted by user]` …) shows in place as **Interrupted · What should Claude do
  instead?**, live too.
- A Claude tool call without a result in the record, and one Claude Code recorded as interrupted or
  cancelled, shows as stopped (the terminal's `Interrupted`); when history is read no process runs the
  call, and Claude Code records it as interrupted when continuing. A session copied while running looks
  the same open or reopened.
- Stopping a turn stops the subagents it ran in the foreground. Claude Code writes their refusals and
  stop records but does not send them, so the Pane ends those calls as the record says; background
  subagents keep running, and when the Claude Code process ends every subagent's open calls end as
  stopped.
- Codex's restored `failed` and `interrupted` turn states mark the footer as live completion does; a
  failure's text also stays in an error row. Commands copied before they ended do not show.

### Retries, limits and usage

- While Codex reconnects a response stream (`Reconnecting... 2/5`) or Claude Code waits to retry an
  API request (`API error (529)`, **Connection error**, **Rate limit reached**, a countdown and the
  attempt), the running turn's footer says so beside the elapsed time until the next notification,
  answer or turn end. Neither stays as a row. A child thread's reconnection does not show.
- Claude Code usage warnings (`rate_limit_event`) show as an 8-second toast under the terminal's
  conditions (warning state, at least 70%, a named limit), once per change. The event lacks plan and
  billing information, so plan-specific hints are not reproduced; read-only conversations do not show
  it.
- Codex usage windows filling up get the terminal's warning row once per limit at the highest newly
  crossed threshold (50, 75, 90, 95% used; 50% only for the Plus and Team five-hour window), with the
  terminal's window names and conditions. They also count in the warning pill, are not in the rollout,
  and drop the terminal's `Run /status for a breakdown.`, since `/status` is terminal-only.

### Sent images and uploaded files

- The runtime announces each provider's image formats (`imageMimeTypes`): Claude JPEG, PNG, GIF and
  WebP; Codex also TIFF; unverified providers none. An attached image in another format (a phone's
  HEIC photo …) is converted on the device to JPEG (WebP when transparent, PNG when neither is taken),
  sending waits for it, and the pill says **Sent as JPEG, converted from HEIC**; an image that cannot be
  converted must be removed. HEIC and HEIF the browser cannot decode load libheif WASM on demand. The
  native record holds the converted image.
- A user message carries its images' formats and order, not bytes; images the agent does not read are
  `omitted` and show as **Image the agent did not read**. Every device reads sent images from the
  native record; an image-only message stays a user message with empty text
  ([attachments](agent-transport.md#attachments)).
- The Daemon reads sent image bytes from Claude Code's and Codex's JSONL records itself; custom
  providers, Antigravity (`USER_INPUT` `media` in the session's `transcript.jsonl`) and other formats
  are read by the Agent Host. A generic ACP agent whose image records cannot be read gets the images in
  its prompt but no `images` on the user message.
- Uploaded files reach the agent as absolute paths, one per line after the message text. Upload path
  lines (`<upload root>/<YYYY-MM-DD>/<attachment ID>/<name>`) show as file chips on every device.

### Display language

The Agent Pane speaks the page's display language. Model text, CLI and provider text, tool names,
commands and paths are never translated. Words the runtime writes in English are shown in the display
language from wire IDs or the kind and values sent beside them (`AgentText`); unknown kinds stay
English.

- Host sentences that reach every viewer (`blockedReason`, a failed turn's error, an `error` message,
  why a command's agent could not start) carry their full catalog key beside the Host-language text
  (`blockedReasonText`, `messageText`); the Pane reads the Host's `daemon` and `daemonAgents` catalogs
  to render them ([languages](languages.md#words-several-people-read)).
- Mode and thinking names (Claude's and Codex's modes, Copilot's allow-all; off through max and auto)
  are translated; names a provider coins (Claude's Ultra Code, `XHigh (56 | 8m)`) and modes whose ID
  cannot be a key (Copilot's Agent and Plan) stay as sent. Codex approval titles, plan approval text and
  approval options are translated; Codex's reasons, commands, paths and server names are not.
- Provider option controls are translated by provider, feature (`key`) and choice (`value`)
  (`agentControls.features.options.<provider>.<feature>`, `agent-controls/feature-labels`): Claude's
  `fast_mode`, Codex's `plan_mode` and `service_tier` (**Follow settings**, Standard, Fast). Others
  keep the runtime's text.
- The Daemon and Agent Host write their own failures as display-language sentences without a
  classifying prefix; a failed local I/O says what it was doing and appends the operating system's text
  (`Couldn't connect to the Agent Host: Connection refused (os error 61)`). Command receipt codes
  (`agent_recovering`, `unknown_agent_pane`, `operation_outcome_unknown` …) arrive as codes the screen
  acts on and become sentences only when shown (`receiptText` in `agent-message-receipt.ts`).

## Input and sending

- The local queue is browser-local: not shared with other devices, and not guaranteed to survive a
  reload or the Pane's removal.
- Sending during a turn defaults to `steer`; desktop `Ctrl/Cmd+Enter` queues locally. Default send and
  the send shortcut are in [conversation settings](#conversation-settings). For ACP agents a steer is a
  new `session/prompt` sent into the running turn (agy ends the previous prompt and continues with the
  new one), and the turn ends with the latest prompt's answer. ACP has no `interrupt` that stops and
  sends, so it is refused.
- The draft defaults to `clear` while sending: the submission writer empties the editor and restores it
  on failure.
- Ordinary files have no fixed size limit. The Composer shows upload progress when sending or
  queuing. Cancel keeps the prompt and its attachments in the editor. See
  [attachment transfers](agent-transport.md#attachments) and [draft sync](personal-drafts.md).
- Slash commands pass the agent's native slash commands. Agent commands named like a built-in
  (`/clear`, `/new`, `/exit`, `/quit`, `/q`; for Claude Code `/exit`, `/quit`, `/q`) are not listed.
  There are no Stoa-only goal, review or side-session commands. A `/` mid-message suggests, as in the
  CLI, commands and skills for Claude Code and skills only for other agents except Codex. Codex, like its
  CLI, suggests skills on `$` anywhere and inserts `$<skill>`, and Codex loads a skill named `$<skill>`
  in a message; it gets no `/` suggestions mid-message. A message consisting only of `/<skill>` goes to
  Codex as that skill with `$<skill>`.
- Codex Panes do not send the model the commands the Codex 0.172 terminal handles itself (`/status`,
  `/mcp`, `/diff`, `/model`, `/permissions` …; the list in `codex_commands.rs`) or `/goal edit`; they
  refuse them with **<command> works only in the Codex terminal.**, and the Composer restores the draft.
  `/compact` and `/goal` run as Codex's own actions. `/review` runs `review/start` as the terminal does:
  without arguments it reviews uncommitted changes (as the command's description says, instead of the
  terminal's picker), with arguments it follows them; it is refused while running, as in the terminal.
  `!<command>` runs through `thread/shellCommand` outside the sandbox without a model turn, as in the
  terminal, and the model sees the output next turn. `/init` goes as is because the terminal also sends
  a prompt for it, though as the literal `/init` rather than the terminal's built-in prompt. Unlisted
  `/…` goes as a prompt.
- Antigravity Panes do not send commands the Antigravity CLI handles only in its terminal screen and
  `agy acp` would pass to the model as text (1.5.21's `/rewind`, `/undo`, `/fork`, `/branch`, `/btw`,
  `/usage`, `/quota`, `/context`, `/tasks`, `/diff`, `/artifact`, `/codesearch`, `/model`, `/help` and
  their aliases); they refuse them with **/<command> works only in the Antigravity terminal.** and the
  Composer restores the draft. Commands and skills `agy acp` lists are sent as is.
- A command sent to Claude Code during a turn is queued without interrupting, as in the terminal, and
  appears as its own turn when Claude Code starts it after the turn. A message Claude Code accepts into
  a running turn is recorded only as a queue record (`queued_command`) and shows as a user message in
  that turn, reopened too. Claude Code's `!` shell lines are not in the SDK, so a message starting with
  `!` is not sent and returns to the Composer with a terminal-only error. Commands Claude Code answers
  as unavailable here (`/status`, `/help` …) show with that answer; unknown commands go to the model as
  Claude Code sends them.
- A completion counts as read when the Agent Host's attention is acknowledged ([Agent status and
  notifications](agent-status-notifications.md)).
- Touch behavior (Enter on an on-screen keyboard adds a line, a hardware Enter sends; hover actions
  stay visible; no focus shortcut hint) and the Composer's toolbar fold while an on-screen keyboard is
  open follow [DESIGN.md](../../DESIGN.md#touch-screens-on-the-desktop-layout)
  ([on-screen keyboard](../../DESIGN.md#on-screen-keyboard)). Touch detection is `pointerCanHover()`;
  fold distances and insets come from the toolbar row, disc and glyph sizes in `toolbar-rails.ts`. The
  editor and toolbar stay mounted while folding, so focus and the keyboard persist.
- The send button's accessible name and tooltip say what it will do, list the other sends with their
  shortcuts, and explain when waiting for an approval turns queueing into an interrupt. A mode that
  skips approvals shows in warning color on the permission mode button. Context usage shows once the
  agent reports usage above zero.

## Paths the Host does not enable

Agent core and Agent protocol contain paths for features no Host announces. They stay closed.

- The Composer reads choices with `provider.controls.list.request` and changes values with
  `agent.config.apply.request`; current choices come in the Host snapshot's `controls` and `options`.
- The Git changes screen uses Stoa's Git connection, and the timeline is read per Pane.
- Idle processes are released by the rule in [Runtime](#runtime), and resuming after a Host restart is
  the Daemon's Pane recovery ([Daemon](daemon.md#connection-state-and-pane-recovery)).
- File screens read files and subscribe to changes over the Pane's Host connection.
- No voice backend is connected and no voice UI drawn: the Composer has no dictation button or voice
  overlay, an inactive send button holds the end disc when there is nothing to send, and the Composer
  takes no dictation or voice shortcuts.
- `#123` issue and PR references in conversations are plain text, and the Composer's attachment menu has
  no issue or PR items (only adding images and uploading files).

## Build

- `mise.toml` pins the Bun version. `mise run setup` installs dependencies in development, and release
  workflows use the same Bun and lockfile before building executables.
- Third-party dependencies are declared with exact versions in the `package.json` of the package whose
  code uses them (`packages/agent-protocol`, `packages/agent-core`). Bun links one installed copy into
  several packages only when their peer dependency resolution matches, so Agent core and the Web declare
  shared libraries (CodeMirror …) at the same version with the same peers; otherwise the library loads
  twice and its state splits.
- Some dependencies install with patches from `patches/` through the root `patchedDependencies`
  ([patches README](../../patches/README.md)).
- Agent core and Agent protocol follow Stoa's compiler settings and Biome. The Web type check reads
  Agent core's sources directly, and `agent-core:check` checks all of Agent core, tests included.
- Code blocks, tool results and the file editor share one highlighter. JavaScript and TypeScript
  grammars ship with the Pane; others load the first time such code shows, while code and line layout
  already display.
- Agent Pane text comes from `text(key, values)` (`packages/agent-core/src/i18n/text.ts`), looked up in
  the display language's catalog, then English; a key neither has shows as itself. `{{name}}` slots fill
  from `values`, and slots without a value stay as written; an integer `count` first looks for the
  language's plural form (`_one`, `_other`). The language does not change at runtime. The dev server and
  production build use the same translation modules.
- `packages/agent-core/package.json` has no `type`: with `"type": "module"` the bundler would apply
  Node's interop rules to Agent core's CommonJS dependency imports, and default imports could change.
- `bun run agent:check` checks that Agent core does not depend on app modules;
  `mise run agent-protocol:check` type-checks Agent protocol; `mise run agent-core:check` type-checks
  Agent core and its tests with `packages/agent-core/tsconfig.json`, reading Host types from Agent
  protocol.
- `mise run test:agent-core` runs Agent core's conversation, tool call, Composer, Explorer, file Pane
  and settings tests in jsdom (`tooling/agent/ui-tests.config.mts`, `packages/agent-core`). View
  component tests are Web tests (`apps/web/src/agent`); Rust provider tests run in `mise run test:rust`.
  View tests mount with `mountView` from `apps/web/src/agent/test-kit` as a Pane would be (active
  surface, Tab kept) with props as signals, and the kit cleans up afterwards. Conversation lines and Host
  events come from Agent core's `transcript-fixtures`, which the kit re-exports. Views that need a
  connected Pane take the kit's `paneModel` (agent, lines, Host features, a client answering only the
  given methods), dropped after the test. Agent core tests use the same builders from `pane-fixtures`.

## Verification

- A change to Pane kinds is checked by regression tests for the source and cwd of new Tabs and splits
  from every Pane kind.
- Agent Panes are checked at `/?agentFixtures=stoa` under `mise run web:dev`, through the view
  components, Agent core and the Pane connection. `mise run test:agent-ui-browser` finds and operates
  those states by role, name and text on desktop, tablet and phone ([local browser
  QA](../operations/local-browser-qa.md#agent-pane-browser-suite)).
- Mobile sheets are checked by waiting for the opening animation, looking at a screenshot and
  hit-testing (`elementFromPoint`) the visible control before pressing it. DOM presence and programmatic
  clicks do not prove a sheet usable.
- `apps/web/src/agent-session-protocol.test.ts` connects an isolated Host fixture to the real client and
  Pane controller to check effort kept across reconnection, refusals and snapshot fields. Controller
  tests cover send receipts slower than 60 seconds.
- The real Claude Code and Codex CLIs are tested with a temporary home, loopback model responses and the
  local Stoa binary: model lists used directly by the Agent Host, first requests and file tools,
  reconnection and history, and native session behavior such as forks and names.
