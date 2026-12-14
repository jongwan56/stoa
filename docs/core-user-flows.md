# Core user flows

This document records the behavior people observe and its acceptance criteria. Visual rules follow
[DESIGN.md](../DESIGN.md); the state model follows the [domain model](domain-model.md).

## First Host and device registration

1. On an unregistered device, expand **Don't have a Host yet?** under **Get started with Stoa**, or
   choose **Add Host** under Hosts in Settings, and pick the Host's platform. Run the first command of
   **Install a Host** on that computer: it installs Stoa and connects it to this Server.
2. Run the second command on the same Host and open the invitation link it prints on the device you
   will use. Pasting the whole link into **Get started with Stoa** and pressing **Next** does the
   same as opening it.
3. A device that arrives through the invitation names itself under **Register this device** and
   registers. A browser registers as a remembered device by default. Opening an invitation on a device
   that is already registered adds the Host to that device's group.

When an existing Host needs a new credential, run
`stoa daemon install --server <Server URL> --relink` and approve the reconnection in the Web of a
remembered device that uses that Host.

## Switching Hosts

- The bottom of the sidebar and of the compact Workspace drawer shows the current Daemon's name and
  connection state.
- The installed apps gather the Daemons of every Server they are registered and signed in to into
  one list. Choosing a Daemon of another Server connects to that Server and opens the chosen Daemon.
  Server addresses are managed from **Add Host** in Settings.
- A browser shows the Daemons of the Server it is connected to.
- Choosing another Daemon shows its Workspaces, Tabs and Panes and its **In progress** count. Coming
  back reopens the Workspace and Tab last open on that Daemon.
- The choice is kept per window. Opening a Pane link or a history entry moves to the Daemon that owns
  the target Pane or Tab.
- A Daemon without Workspaces also enters the visit history, so Back and Forward can return to it.
- A new Workspace opens on the current Daemon with its first Terminal Tab. A Daemon without
  Workspaces creates its first one the same way.

## Finding open and closed items

- **Unread**, above the Workspace list in the sidebar and the compact Workspace drawer, lists the
  current Daemon's Panes that wait for an answer or have an unread result, in the order to check
  them; it is there only while there is one. **In progress** counts the Panes that are running,
  waiting on background tasks, unread, or read and waiting to be handled. Pressing it shows only
  the counted Panes and their Tabs and Workspaces, and pressing it again returns to the whole
  list. The filter is saved on the device.
- When Panes other than the current one need checking (waiting for an answer or unread), the arrow
  beside the count or the **Next agent to check** shortcut opens the next one in that order.
- Typing in the search field of the sidebar or the compact Workspace drawer lists the Workspaces,
  Tabs and Panes open on the current Daemon where the words are found. Besides titles it searches AI
  descriptions, other names, agent names, directories and paths, and the latest request and final
  reply of open Agent Panes; when the match is not in the title, the row shows the matching text.
- Pressing a row opens the item and ends the search. Clearing the search brings the Workspace list
  back as it was.
- Items where every word was found come first; items where at least half were found follow under
  **Some words match**.
- The search field of **Recently closed** finds closed items the same way, including the requests and
  final replies of closed Agent sessions as far as the Host keeps a copy ([search](architecture/search.md)).

## New Panes and Terminals

The new Terminal Tab and split buttons open a Terminal at once. **New Terminal Tab** in a Workspace
without Tabs opens its first Tab, and a Host without Workspaces starts with **Create Workspace**. On
Desktop, the Assistant can be opened from the top of both empty screens.

1. A new Tab from the keyboard or the Tab strip sends the current Pane as its starting context. A new
   Tab started from an item menu uses the Pane last viewed in that Workspace or Tab. A split uses the
   Pane being split. The starting Pane belongs to the same Workspace and Host.
2. The Server creates the Terminal Pane and asks the Daemon to start the PTY before publishing it.
3. The starting directory follows the starting Pane: a Terminal's shell's current directory, a Root
   Agent's cwd, a Subagent projection's parent's, a work Pane's (file, explorer or draft) cwd, and a
   Git Pane's repository path. If there is none, or it is not an existing directory, the Daemon user's
   home directory is used. The string `~` is never stored on the wire.
4. The requesting window selects the new Workspace when one was created, the new Tab and its first
   Pane for a new Tab, and the new Pane for a split. On the desktop layout the new Pane also takes
   keyboard focus. On the compact layout (narrower than 1024px), and on a touch screen not being
   typed on with a physical keyboard, it is only selected and focus does not move, so the on-screen
   keyboard does not open by itself. Other windows keep their selection and focus.
5. Until the PTY is ready the Pane shows **Connecting to the Terminal…**. An unrecoverable failure
   shows **This Terminal's screen can no longer be recovered.**, and when the shell exits the Pane
   shows **The Terminal process exited (code N).** with a **Start new Terminal** button.

The Terminal Host reads a Terminal's current directory from OS process information (Linux, macOS).
Windows keeps the starting directory.

### Acceptance criteria

- Creating a Tab starts its first Terminal without a chooser.
- Creating a Workspace starts it at once on the current Daemon, and the requesting window selects
  the new Workspace, its first Tab and its first Pane.
- A split starts the new Terminal in the starting Pane's last known directory, or in the Daemon
  user's home when that cannot be used.
- Other windows that receive the same change keep their active Tab, Pane and keyboard focus.
- A slow or failed Terminal start never rolls the layout back or leaves an empty screen that takes
  input.
- On Desktop, the keyboard alone can create a Tab, split and keep typing into the Terminal
  (Cmd/Ctrl+T, \\ and - in the apps; Cmd/Ctrl+K followed by the same key in a browser). Touch
  controls have a touch area of at least 44×44 CSS pixels.

## Opening Tabs and Panes on a compact screen

- The Workspace drawer shows the same Workspace → Tab → Pane list, states and filters as the
  desktop sidebar. Tapping a Pane selects its Tab and the Pane and closes the drawer; tapping a Tab
  opens the Pane last viewed in it. Long-press a Workspace or Tab to reorder it, drag a Tab to
  another Workspace to move it there, and tap a row's ⋮ button for its item menu.
- In a split Tab, tapping the Pane title at the top opens a sheet named after the Tab that lists its
  Panes in layout order to choose from. With one Pane, the top shows only its title.

## Moving a Tab to another Workspace

Drag a Tab row in the sidebar onto another Workspace, carry a Tab from the Tab strip down to a
Workspace in the sidebar, or choose **Move to Workspace** in the Tab menu. A line shows where the
Tab will land; the menu puts it last. Dropping on **New Workspace** below the tree, or choosing it
in the menu, moves the Tab into a new Workspace of its own.

- Only the Workspaces of the Tab's Host are offered. The Tab keeps its name, title, Panes and
  their runs: Terminals and Agents go on without restarting.
- Moving a Workspace's last Tab out closes that Workspace. A Workspace's only Tab cannot start a new
  Workspace.
- The window that moves the Tab it shows follows it into the other Workspace, unless another Tab
  is picked there before the move lands. Other windows stay where they are; one that showed the Tab
  shows another Tab of that Workspace instead, as when the Tab closes there.

## Closing Panes, Tabs and Workspaces

1. Closing a Pane in a Tab with several Panes removes its leaf and the adjacent split.
2. Closing the last Pane also closes the Tab.
3. Closing a Workspace's last Tab removes the Workspace from `WorkspaceIndex` and from persistent
   state.

- Closing a Terminal Pane ends its PTY process, and its output is gone. Closing a Root Agent Pane ends
  the running turn, the provider subagent tree and the live connection. A Subagent projection Pane
  removes only the view. Closing a Tab or Workspace applies the same rule to every Pane in it.
- Stoa never calls a provider command that deletes a native session. Sessions kept on the Host stay.
- The menu, the close button and the shortcut follow the same rule. Ending a running foreground
  command or a Root Agent's running turn shows the work that will end and offers **Cancel** or
  **Close**.
- Closing an item with no running work shows a **Closed <name>** notice whose **Undo** reopens it for
  eight seconds. Pointing at the notice or giving it keyboard focus pauses the time. Ended runs and
  discarded edits cannot be restored.
- Closing a file screen (or a Tab or Workspace containing one) with unsaved edits asks whether to
  **Save and close**, **Don't save** or **Cancel**. While saving, the close button shows progress
  and cannot be pressed again. A save failure or conflict names the files and offers **Discard
  changes and close**.
- Closing another item from the compact Workspace drawer leaves the drawer open; closing the item on
  screen closes the drawer too.
- Closed items can be reopened from **Recently closed**. On Desktop, `Cmd/Ctrl+Shift+T` (in a
  browser, `Cmd/Ctrl+K` then `Shift+T`) or **Reopen closed item** in the Tab menu restores the most
  recently closed item at once ([recently closed items](architecture/closed-items.md)).

### Acceptance criteria

- Closing the last Pane never leaves an empty Pane. Closing the last Tab removes the Workspace from
  the list.
- Closing a Terminal or Root Agent Pane ends only its run tree; other Pane runs in the same Workspace
  keep running.
- When the selected Pane closes on Desktop, return to the most recently used surviving Pane in
  its Tab. If the Tab closes, return to the most recently used Tab in the Workspace. If the
  Workspace closes, return to the most recently used Workspace on that Host. Restore the Pane
  last viewed there and give its content keyboard focus.
- On a compact screen, return to the last surviving Pane viewed on the same Host, even in another
  Tab or Workspace. Do not open the on-screen keyboard.
- Both layouts use the same visits in this window, independently of Back and Forward. Without a
  matching visit, choose the next surviving sibling in layout or list order, then the previous
  one. Closing a background item or navigating away before a close finishes keeps the new
  selection. The same selection rules apply when another device closes the item.
- With the Host online, a closed Pane's run ends at once. With the Host offline, it ends when the Host
  reconnects and reconciles with the Server's Pane list.
- Closing never deletes the Host's provider session store.

## Opening an Agent or Git from the new Pane menu

From the right-click or long-press menu of the split button or the add-Tab (`+`) button, from the
Pane menu, or from **New Pane beside** in the compact Pane sheet, choose **Terminal**, Git, an agent,
or, in an installed app with browser Panes, **Browser**. The menu shows the agents that are enabled on the Host and can run. A mouse menu shows recent agents
first and puts the rest under **Other agents**; a touch menu shows every agent that can start in one
list. In the Desktop app and in browsers with a precise pointer, the tooltips of these three buttons
show **Right-click: other kinds** on a second line.

1. The split menu opens the chosen Pane beside the starting Pane; the add-Tab menu opens it as the
   first Pane of a new Tab in the current Workspace.
2. The working directory comes from the starting Pane. Git opens the repository that contains that
   directory.
3. An Agent Pane starts as the input screen of a new Agent draft. Sending the first message starts a
   session in that directory, and the same Pane becomes the Root Agent.

### Acceptance criteria

- An Agent Pane closed before its first message leaves no provider session or process behind.
- When the directory is not in a Git repository (**Couldn't find a Git repository in <path>.**) or
  the Host is offline, the error shows and no Pane is created.

## Starting an Agent from a Terminal

Type the agent's own CLI command in a Stoa Terminal: `claude`, `claude --safe-mode`,
`codex -m <model>`, `agy --mode plan` and so on. In a terminal outside Stoa the same command opens
that CLI's own screen ([agent commands in a Terminal](architecture/agent-pane.md#agent-commands-in-the-terminal)).
`stoa git` opens a Git Pane the same way ([Git Pane](architecture/git-pane.md)).

1. The shell finds Stoa's agent command first. The command reads its arguments as that CLI reads
   them and sends the Terminal's Pane ID (`STOA_PANE_ID`), the process's real cwd and the shell
   environment to the Daemon's local control socket. It never intercepts raw terminal input.
2. The Daemon starts the provider session in that cwd on the Agent Host, with the command line's
   options.
3. The Daemon asks the Server for the conversion, and the same Pane's content becomes a Root Agent.
   The Pane ID and its place in the layout stay. A prompt on the command line is sent as the first
   message.
4. The Server closes the old PTY.
5. The window where the command was typed keeps its focus. Other windows receive the content change
   and keep their own focus.

### Acceptance criteria

- The current Terminal Pane becomes an Agent Pane of the current cwd in the same place. No new Pane
  appears.
- The command line's options apply to the session as they would in the CLI; for example,
  `claude --safe-mode` starts without the person's settings.
- An option the Pane cannot honor, or that Stoa does not know, ends with an error naming the option,
  and the Terminal Pane and its PTY stay.
- Subcommands, `--print`, `--help`, and runs inside a pipe or a script open no Pane; the CLI runs as
  it is.
- When several clients show the same Terminal, the conversion happens once and every client sees it
  in the same order.
- If the provider fails to start or the central change fails, the command prints the error and the
  Terminal Pane and its PTY stay. The Daemon closes only the session it opened, and no incomplete
  Agent Pane remains.
- When `stoa pane open --workspace <id>` finds no such Workspace on the current Host, it prints
  **Workspace not found.**

## Resuming an existing session

`claude -r <ID|name>`, `claude -c`, `codex resume <ID|name>`, `codex resume --last`, `agy -r <ID>`
and `agy -c` open a session saved on the Host as the current Pane's Root Agent. The session resumes
in the directory it ran in; if the agent does not report that directory, in the current directory;
and if the command line names one, as `codex -C <dir>` does, in that directory.

`claude -r` and `codex resume [--all]` without a session turn the Pane into a session list
([session list](architecture/agent-pane.md#session-list)).

- The list holds up to 50 sessions, most recent activity first, and switches between **This
  directory** and **All directories**. `codex resume --all` starts on all directories, and
  `claude -r <search>` starts with that search when no session matches the name.
- Each row shows the session name (or its first request, or **Untitled session**), its directory
  when all directories are shown, its last activity time, and **Open** when another Pane shows it.
  ↓ moves from the search field to the rows, and Enter opens the first row.
- Pressing a row opens the session in the same Pane with that command's options. To choose none,
  close the Pane.
- The provider lists and resumes sessions. Stoa does not guess metadata the provider does not give.
- If the same session is already open in a Root Agent Pane on that Host, no new Pane is created and
  that Pane is named. The Server checks this uniqueness again. If the central change fails, the
  provider session is neither deleted nor archived; only the session that was opened is closed.

### Acceptance criteria

- Sessions can be chosen in a narrow Pane and on a touch screen.
- A chosen session, or one given by ID, opens with the same provider session ID and its history.
- Resuming an open session again creates no duplicate Root Agent Pane or runtime.
- A wrong ID, a failed list or a failed central change shows an error and leaves no empty Pane.

## Basic Agent Pane interaction

The Agent core and the Agent Pane screen draw the inside of an Agent Pane: timeline, composer,
Markdown, tool details, model, mode and thinking menus, approvals and questions, the local queue,
drafts, toasts, conversation search, rewind and fork ([Agent Pane](architecture/agent-pane.md)).
Stoa handles the Pane header and title, status, layout and notifications.

- The search button in the Pane header opens conversation search (Cmd/Ctrl+F).
- A web link in an Agent reply opens where the device's **Open web links in** setting says: a
  **Stoa browser Pane** where the app has browser Panes, or the **External browser**. An Agent Pane's
  toasts show inside that Pane.
- Every client looking at the same Agent Pane can send requests. The Agent runtime decides what a
  request means, and the Daemon uses the operation ID so the same request never applies twice. The
  queue stays in the browser. Personal drafts sync automatically between verified devices.
  Open the same Pane on the other device to continue editing.
  See [personal drafts](architecture/personal-drafts.md).
- **Subagent conversations.** Opening a subagent conversation from the subagent track above the
  composer opens a read-only projection Pane beside the parent Pane. If one is already in the Tab,
  focus moves to it. Closing a projection does not stop the subagent's run, and closing the Root
  Agent Pane closes its projections.
- **Attachments and drafts.** The composer decides how attachments are chosen and limited. On send,
  the browser uploads the file to the Pane's Daemon, and the Daemon hands the Host path it verified to
  the Agent runtime's prompt builder ([Agent transport and recovery](architecture/agent-transport.md)).
- **Fork.** The fork menu (**Branch this chat**) exists only when the agent has its own fork (Claude
  Code, Codex). It copies the conversation up to the chosen turn (from a running turn's menu,
  everything so far) into a native session and opens a Root Agent Pane of it beside the source or in
  a new `Fork` Workspace. The whole original conversation shows, and it continues with the source's
  model, mode and thinking. The source's run and conversation do not change
  ([fork](architecture/agent-pane.md#fork)).

## Sharing an Agent Pane

A member uses this to show an Agent Pane's conversation to teammates or let them carry it on
([Agent Pane sharing](architecture/pane-sharing.md)).

1. Choose **Share…** from the Root Agent Pane's header menu, the Pane menu on a compact screen, or the
   sidebar's Pane menu.
2. In the **Share conversation** dialog, choose the permission (**Read-only** or **Can write**) and
   the expiry (1 hour, 1 day, 7 days or 30 days; 7 days by default) and press **Create link**.
   Choosing **Can write** warns that guest input runs on this Host with your permissions.
3. The new link can be copied only until the dialog closes. The same dialog and **Share links** in
   the Host settings list the open links with their mode, expiry and who opened them, and revoke one
   after confirmation. A temporary device only sees the list.
4. Whoever opens the link, even a member, sees that Server's share page. A **Can write** link first
   asks for a name. The page changes the address to `/shares/{id}` and shows the conversation under a
   one-line header with the title, mode, expiry and whether the Host is offline.
   - **Read-only** reads the conversation and its subagent conversations, without the composer,
     approval and question cards, or fork.
   - **Can write** uses everything inside the Pane as a member does, except closing the Pane,
     `/clear`, `/exit` and a new conversation.
   - Subagent conversations, and the file viewer and file explorer (**Can write** only), which open as
     new Panes in the member app, open in new browser tabs.
   - A fork opens beside the original Pane, and the guest gets that conversation's share page in a new
     tab.
5. When the link expires or is revoked, or the Pane closes, the page shows **Link can't be opened**.

## Terminal input from several clients

Every authenticated attachment looking at the same Terminal Pane can type. There is no input
ownership, lock, lease or watch-only state.

1. Whatever xterm hands over at once (typing, a paste, an IME commit) is one `input` frame with a new
   operation ID. A paste too large for one frame goes as several frames, split at UTF-8 character
   boundaries and sent in order, each with a new operation ID ([Terminal](architecture/terminal.md)).
2. The Terminal Host writes each operation to the PTY once, in arrival order, and suppresses duplicate
   writes with the last 4,096 operation IDs per PTY.
3. The PTY echo and the output stream are the authoritative result on every screen. Clients do no
   optimistic local echo.

Concurrent input interleaves only at operation boundaries. No input is accepted while the route is
reconnecting.

### Acceptance criteria

- When two clients type at once, each operation's byte order is preserved, and no other input lands
  in the middle of a paste or IME commit that fits in one frame. A paste split into several frames
  keeps the order of its pieces.
- The same operation is never written to the PTY twice.
- No client has to take or give up input rights. Every client sees the same output sequence.
- Scrollback converges from the same output, but scroll position, selection and search are local to
  each client. One client reading past output does not change another's bottom-follow.

## Terminal size across viewports

When the same Terminal is viewed on screens of different sizes, the viewport of the attachment the
person last interacted with sets the PTY size. Merely opening or redrawing a Pane does not change it.

1. When the person presses or focuses the Terminal, its attachment claims its current rows and
   columns.
2. The Daemon takes the most recent claimant as the size owner and resizes the PTY to it.
3. When the owner's window, split or mobile keyboard area changes, it sends an update at once.
   Updates from a former owner or an attachment that only watches are ignored.
4. Size ownership is unrelated to input rights and has no UI of its own ([Terminal](architecture/terminal.md)).

### Acceptance criteria

- While a large desktop screen sets the size, merely opening the same Pane on a small phone does not
  shrink the PTY.
- Pressing the Terminal on a phone makes the phone's viewport claim the size at once and follow later
  keyboard inset changes.
- Once another attachment has claimed it, the former owner's resizes do not change the PTY size.
- Whoever owns the size, every attachment can type and sees the same output and redraws.

## Host offline and recovery

Workspaces and Panes are not deleted when the Host cannot be reached.

- When the Host is not online and the Pane's stream is not alive either (always, while the Host
  sleeps), the Pane is covered by **The Host is offline**, **Reconnecting to the Host** or **The Host
  is asleep**, and sends no input. The state shows at once. The Agent conversation's **Reconnecting**
  notice and the Terminal's **Reconnecting to the Terminal…** also show as soon as the disconnect is
  detected.
- An Agent Pane's draft stays in the browser, so it can be continued after recovery. While the Server
  is online, the Pane and Tab structure can still change; the runs of closed Panes are cleaned up when
  the Host reconnects.
- After reconnecting, a Terminal reattaches from its last sequence and an Agent receives an
  authoritative snapshot. Each window's selection, focus and scroll stay.
- When only the Daemon restarts, the work of the Agent Host and the Terminal Host goes on. When the
  Host computer restarts too, the Terminal starts a new shell and Codex and Claude Code resume their
  saved native sessions. A turn that was running, or a request whose outcome is unknown, is never run
  again automatically ([Daemon](architecture/daemon.md),
  [Agent transport and recovery](architecture/agent-transport.md)).

## Rendering errors

A rendering error in one Pane never takes down another Pane or the whole app.

- When drawing a Pane's content (Agent, Terminal, Git, a work screen) fails, only that Pane shows
  **Couldn't show this Pane** with the error's first line and **Try again**. The Pane header's split
  and close, and the other Panes and Tabs, stay usable. The Pane draws again on **Try again** or when
  its content changes.
- An error outside the Panes (in the shell) shows **Couldn't show Stoa** for the whole window.
  **Reload** reopens the page; **Open the default screen** clears the Workspace and Tab selection this
  browser remembered and reopens, which avoids an error that recurs while restoring the same Tab.
- Both record the error as `client.error` (`type=render`) without its message
  ([telemetry](operations/telemetry.md)).

## Terminal connection status

The screen does not tell relay, loopback, WebRTC and native IPC routes apart. People need to know
whether they are connected to the Terminal, not by which route.

- A route change that keeps the output sequence makes no toast, banner or layout change.
- On a disconnect the Pane shows **Reconnecting to the Terminal…** at once, and on a gap in the output
  sequence **Resyncing output order…**, then reattaches from the last sequence.
- Route changes and disconnect reasons go to client telemetry ([telemetry](operations/telemetry.md)).
