# Domain model

The domain types live in `crates/domain` and are serialized onto the wire as they are, so changing
this model is a protocol change ([architecture overview](architecture/overview.md)).

## Hierarchy

```text
Daemon
└── Workspace
    └── Tab
        └── Pane
```

`Pane` is the standard term for a region of a split screen. The layout tree that holds split axes
and ratios is a Tab's internal structure, not another level of the hierarchy. A compact screen,
narrower than 1024px, leaves the tree as it is and shows the selected Pane alone across the work
area; the person picks among the Workspace's Panes from a per-Tab list.

## Identifiers and values

- Persistent entities and mutations use distinct UUIDv7 newtypes: `DaemonId`, `WorkspaceId`,
  `TabId`, `PaneId`, `ClientId` and `MutationId`. Operation, attachment, Terminal generation and
  closed-item IDs are plain protocol UUIDs. A mutation the Daemon starts uses the Daemon ID as its
  client ID and its operation ID as the mutation ID.
- `Name` is a UTF-8 string with surrounding whitespace trimmed, not empty and at most 512 bytes.
- `Revision` and `GlobalSequence` are `0..=9007199254740991`, which a JSON number represents
  exactly.

## Aggregates

| Aggregate | Contents |
| --- | --- |
| `WorkspaceIndex` | The ordered `workspaceIds` of the Server (protocol type) |
| `Daemon` | A registered Host's stable ID and name (protocol `DaemonProjection`); its connection state is a runtime mirror |
| `Workspace` | Name, the `daemonId` fixed at creation, the ordered `tabIds` and whether it came from a fork (`forked`) |
| `Tab` | Name, `workspaceId`, `forked`, the Pane map and the layout tree |

- Each aggregate has its own revision. One mutation can change several aggregates atomically, and
  each changed aggregate's revision increases inside the transaction.
- A Pane is an entity inside its Tab and has no revision of its own.
- The Server stores names and Pane contents sealed with the Host key: a Workspace's or Tab's name is
  an optional sealed value, and a Pane's content is its plaintext structure (kind, parent or source
  Pane) beside a sealed value and equality tags (`StoredPaneContent`). The Web and the Daemon open
  them into the domain types ([end-to-end encryption](architecture/e2e.md)).
- AI and manual titles and descriptions of Workspaces, Tabs and Panes are identities kept outside the
  aggregates ([AI identity](architecture/ai-identity.md)).
- Display settings (theme, Terminal theme, font and size, where web links open) belong to each device
  and are not part of the shared model.

## Workspace

A Workspace is the top-level container that groups a name and its work screens.

- Creating a Workspace sets the current Daemon's `daemonId` and the first Terminal Tab and Pane in
  one transaction. Its default stored name is `Workspace N`, shown in the device's language. The
  `daemonId` never changes afterwards.
- A Workspace owns no filesystem path. Its identity is not derived from a repository, a directory or
  Git state.
- One Daemon can have many Workspaces. Removing a Host removes its Workspaces.
- A Workspace has at least one Tab. Closing or moving out its last Tab deletes the Workspace
  record and its reference in `WorkspaceIndex` together. A closed Workspace can be reopened from
  [recently closed items](architecture/closed-items.md).
- Each window remembers its current Daemon and the last Workspace per Daemon. The window that creates
  a Workspace selects its first Tab and first Pane.

## Tab

A Tab is an ordered work canvas inside a Workspace.

- Each Tab has its own Pane layout tree. Its name, order and layout are shared state; which Tab is
  selected is local to the window.
- A Tab always has at least one Pane. Closing its last Pane deletes the Tab, and if it was the
  Workspace's last Tab, deletes the Workspace in the same action.
- A Tab can move to another Workspace of the same Host, or into a new one. It keeps its ID, name,
  identity and Panes, and their runs go on undisturbed. A Workspace's `daemonId` never changes, so a
  Tab never moves to another Host, whose runs live elsewhere.
- A new Tab's first Pane starts a Terminal at once, in the working context of the Pane focused in
  the requesting window. Its stored name follows that first Pane's kind (`Terminal` for a Terminal).
  The exception is choosing a new Workspace in the fork menu, which creates a `Fork` Tab holding the
  forked Root Agent Pane.
- The window that creates a Tab selects that Tab and its first Pane. Keyboard focus follows
  [core user flows](core-user-flows.md).

## Pane

A Pane is a stable leaf region of a Tab's layout.

```text
Terminal
Git { path }
RootAgent { provider, providerSessionId? }
SubagentProjection { parentPaneId, provider, providerSubagentId }
Work { sourcePaneId, provider, cwd, target }
Browser { url, hostPreview }  // the Host marks the Host previews it creates
```

- A new Tab and an ordinary split create a Terminal Pane. The new Pane menu also creates a Git Pane
  or an Agent draft (`Work` content) directly; both use the working directory of the Pane they start
  from. The preparing and failed states shown around a start are runtime states, not empty Pane
  kinds the person chooses.
- A Terminal Pane and a Root Agent Pane are the only Stoa owners of the run they show. No separate
  run session entity or session list is exposed. One run is never shown in two Panes at once; several
  clients looking at one Pane observe the same projection.
- `RootAgent.provider` is the Agent runtime's provider ID. A `providerSessionId` of
  `stoa-pending:<paneId>` means the provider has not chosen its native session ID yet (Claude Code
  chooses it after the first prompt). The native ID replaces it once.
- `SubagentProjection` shows, read-only, a child thread of the provider runtime tree its Root Agent
  owns. It neither creates nor owns a runtime. A Tab holds at most one projection per parent and
  subagent; opening it again reuses the existing Pane.
- `Work` is a work Pane opened from an Agent Pane (file, file explorer or draft) or an Agent draft
  from the new Pane menu. `target` is Agent Pane JSON the domain does not interpret. A work Pane owns
  no run and survives its source Pane closing. When a draft's first send creates a session, the same
  Pane ID becomes the Root Agent.
- `Browser` is a browser Pane of the installed apps, which the new Pane menu's **Browser** opens; a
  Host web preview is one the Host marked with `hostPreview`.
- Content changes only from Terminal to Git, and from Terminal or a draft to Root Agent. The Pane ID
  and its place in the layout stay the same.
- Closing a Terminal or Root Agent Pane ends the Terminal PTY, or the Agent's running turn and
  provider subagent tree, and deletes the run's binding metadata. The provider session on the Host is
  kept. Closing a projection Pane removes only the view; closing a Root Agent Pane also closes its
  projections in the same Tab.
- Which Panes exist and where they sit is shared state; focus and scroll are local to the window. Each
  window remembers the last selected Pane per Tab, and switching between compact and desktop
  display keeps the shared layout.

Each Pane ID appears exactly once among the layout tree's leaves. A split node has an axis, two
children and an integer ratio in `1..=9999` (ten-thousandths of the first child). Dragging in the Web
produces values between 1000 and 9000. Intermediate values while resizing are a window-local preview;
the shared layout changes once, when the interaction ends. Rearranging Panes within a Tab also
replaces the layout.

## Pane runs

Agent and Terminal runs are a Pane's runtime and run on the Daemon of the Pane's Workspace.

- Each Pane's run owns its current working directory (`cwd`). Changing directory does not change the
  Workspace's identity.
- The Terminal Host reads a Terminal's current directory from OS process information (Linux `/proc`,
  macOS). Windows keeps the starting directory. An Agent uses the directory of its provider's run.
- The central Pane record holds only the content (kind, provider, Root Agent session ID, a
  Subagent's parent and opaque child ID, a work Pane's cwd and target), the title, and the lineage
  and path needed to restore it. Provider sessions own Agent conversations and tool events; the PTY
  and the Daemon own Terminal output.
- PTYs live in the Terminal Host, whose lifetime is separate from the Daemon's. When the Daemon
  restarts it reattaches to the same PTY generation; when the shell exits or all Hosts restart, a new
  generation starts ([Terminal](architecture/terminal.md)).
- Attachments an Agent Pane uploaded stay on the Host as the person's files and are not deleted when
  the Pane closes. The Daemon does not store Agent transcripts or sent images.
- A Terminal's current rows and columns, and the attachment that decides them, are transient Daemon
  runtime state, separate from the shared split ratios.
- Runtime state at the Server is a mirror of what the Daemon published. When the Daemon is offline
  or starts a new stream epoch, earlier state is not taken as fact about the run.

## Opening Agents and Git from a Terminal

In a Terminal the Daemon created, the person types an agent's CLI command (`claude`, `codex`, `agy`)
or `stoa git`. The command sends the Terminal's `STOA_PANE_ID` and the real `cwd` of the command's
process to the Daemon's local control socket.

- A `claude`, `codex` or `agy` command line that opens an interactive session turns the current
  Terminal Pane, in place, into a Root Agent Pane of that session with its options. A command line
  that resumes a saved session opens that session on the same Host, and reuses the existing Pane if
  the session is already open. A resume that names no session turns the Pane into a session list
  ([agent commands in a Terminal](architecture/agent-pane.md#agent-commands-in-the-terminal)).
- `stoa git` turns the current Terminal Pane into a Git Pane of the repository that contains its
  directory ([Git Pane](architecture/git-pane.md)).
- Because the Pane ID stays, the window where the command was typed keeps its focus. Other clients
  receive the content change and keep their own focus.
- If the provider fails to start or the central change fails, the Terminal Pane and its PTY stay and
  the command prints the error. When the change succeeds the old PTY closes; its lifetime is not tied
  to the Agent process.

## Controlling Agent Panes from the local CLI

A shell or an outside agent on the same Host can inspect and drive the local Daemon's Agent Panes
with `stoa agent` and `stoa pane`. They work inside and outside Stoa. Nothing is injected into an
Agent session (no environment variables, instructions or tools); they go only through the Daemon's
local control socket or named pipe.

- `stoa agent list` (or `stoa agent --list`) lists the agents available on the Host, and
  `stoa agent info <provider>` shows that agent's models, modes, reasoning effort, options and the
  image formats it accepts as attachments.
- `stoa pane list` shows this Host's Workspaces, Tabs and Panes with their Agent states and each
  Pane's `/open?paneId=<id>` `url` on this Host's Server. The Daemon
  identifies the calling Pane (`currentPaneId`, `currentWorkspaceId`, `currentTabId`) by matching the
  connection's OS peer PID and its ancestors against the per-session child PIDs the Agent Host
  reports, and inside a Stoa Terminal also checks `STOA_PANE_ID`. It filters by `--workspace`,
  `--tab`, `--here` (the caller's Workspace), `--current-tab` (the caller's Tab), `--agent` and
  `--status`.
- `stoa pane open --agent <provider>` opens a Root Agent Pane without a draft and returns its
  canonical `/open?paneId=<id>` `url` on this Host's Server alongside `paneId`, `workspaceId` and
  `tabId`. By default it opens
  a new Tab in the caller's Workspace inside Stoa, or a new Workspace outside it; `--beside <pane-id|self>`
  (side by side), `--below <pane-id|self>` (stacked), `--tab`, `--workspace`, `--workspace-name`,
  `--new-tab` and `--new-workspace` change that. `--resume <session-id>` resumes an existing native
  session, `--notifications all|questions` sets the Pane's notification mode, and `--prompt` (or
  `--prompt-file`) with `--image` sends the first turn as soon as it opens.
- `--model`, `--mode`, `--effort` and `--option key=value` on `stoa pane set <pane-id>` and
  `pane open` apply to that session only and never change the person's global agent settings.
  `stoa pane set` can also change only the notification mode with `--notifications all|questions`.
- `stoa pane send <pane-id>` sends text and local image files (`--image`) to an Agent Pane on this
  Host. A Pane that is running or waiting for an approval is refused unless `--force`.
- `stoa pane wait <pane-id>...` waits, driven by events, for one or more Panes to finish a turn
  (with several, it returns as soon as one settles; `--since <cursor>` or
  `--since <pane-id>=<cursor>` keeps a turn that already ended from being missed). It exits `0`
  when the turn completed or only background tasks remain, `2` when it waits for an approval or
  answer (printing the Workspace, Tab and Pane titles and a summary of the pending request), `3`
  when it failed, was interrupted or is unavailable, and `124` on timeout. No CLI command answers an
  approval or question on the person's behalf; they always go to the person.
- `stoa pane read <pane-id>` reads the conversation (with `--max-chars`, the final reply is kept
  first), and `stoa pane stop <pane-id>` interrupts the running turn.
- With `--mark-read`, `pane wait` and `pane read` mark only the returned, successfully completed
  turn read. The caller must have opened the Pane (as for `pane close`). The opening Pane's
  requester receives the read mark. Without a requester, the Host must have a single access group.
  Ambiguous requests fail. Notification mode is independent. Questions, failures, interruptions
  and turns still waiting on background work stay visible.
- `stoa pane close <pane-id>` closes, when run inside Stoa, only the Panes the calling Pane opened
  through the CLI, and when run outside Stoa, only Panes an outside CLI opened. Panes the person
  opened in the UI cannot be closed from the CLI, and a Pane that is running, has background tasks
  or waits for an approval needs `--force`.

The flows and acceptance criteria are in [core user flows](core-user-flows.md).
