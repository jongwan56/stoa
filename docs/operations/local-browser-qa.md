# Local browser QA

Check user-visible Web changes in an isolated headless browser. Never use or change an installed
Daemon, a production Server, an existing browser profile or a persistent account, and never
relink, reinstall, restart or reuse an installed Daemon.

## Scope

- When one screen changes, check that state in the input methods and screen sizes it affects. An
  existing headless test that exercises the changed behavior directly is enough. To judge a visual
  difference, open the screen itself.
- When only the screen and its interaction change, use a development [fixture route](#fixture-routes)
  at the address `mise run web:dev` prints. No device registration is needed.
- When the change depends on device registration, bootstrap, mutations or WebSockets, use a local
  Server on a task-owned temporary SQLite database and a disposable device registered with it.
- When real Terminal or Agent behavior or a wire contract changes, connect the current source's
  `stoa daemon dev` to that Server.
- Send real model turns only when the request allows it or the change needs one to be checked.

Check the changed interaction, not just the layout, and close the browser and dev server when done.

## Fixture routes

These routes exist only under `import.meta.env.DEV`.

| Route | Screen |
| --- | --- |
| `/?agentFixtures` | The Agent Pane (`AgentSurface`) with its work Panes and settings over a fixture transport. `=stoa&state=<name>` picks a [state](#agent-fixture-states); `=pdf` shows the PDF viewer |
| `/?versionFixtures` | The footer's update action (reload required, app, Web), browser and installed-app versions with update and diagnostic details, Host updates and maintenance, Host agent and title settings |
| `/?gitFixtures` | Git Pane |
| `/?jobsFixtures` | The Host automations dialog (`HostJobsDialog`). Values `default` (running, failed, disabled and an invalid-file warning), `empty`, `offline`. Toggling, running, deleting, details and going to a Pane work without a Server |
| `/?conversationFixtures` | The Assistant panel (`ConversationPanel`). Values `default` (a Codex conversation), `running`, `empty` (agent and model choice for a new conversation), `offline`, `error`, `claude` (a started Claude Code conversation: agent fixed, no voice), `noAgent` (no Codex or Claude Code on the Host), `choose` (a first conversation with no inherited agent, which starts with the same agent as a new Agent Pane). `&layout=sheet` shows the compact Drawer; the default is the desktop dock. Covers user, activity and answer bubbles, `stoa-pane:` links, starter suggestions, send, stop, new conversation and opening an earlier one from the history |
| `/?shareFixtures` | Pane sharing. Values `read` (read-only guest), `write` (guest who can write), `entry` (guest name entry), `offline` (Host offline), `unavailable` (expired or revoked link), `manage` (`HostSharesSettings` and `PaneShareDialog`) |
| `/?accessFixtures` | Host devices and invitations (`HostDevicesSettings`, `InviteCard`). Values `member` (invite another person, unregister), `temporary` (the notice limiting a temporary device) |
| `/?navigationFixtures` | Navigation and Host states. Values `daemons` (two Hosts with Workspaces and one empty Host), `empty` (no connected Host), `questions`, `background`, `muted`, `jobs` (a Pane's linked automation chip and popover working with `HostJobsDialog`), `offline`, `sleeping`, `reconnecting`, `outdatedHosts` (earlier Agent and Terminal Hosts and per-target replacement confirmation), `webUpdate` (a new Web deployed, with the update action in the footer), `agentRecovery` (Panes waiting on connection recovery and the sidebar's in-progress count). Opened at a settings path such as `/settings` or `/settings/hosts/00000000-0000-7000-8000-000000000001`, it renders Settings over that snapshot |
| `/?navigationFixtures=many` | 40 Workspaces with long Korean titles. The first Workspace's Tab and Pane names start with their parents' names. Mixes single-Pane Tabs with several Tabs and split Panes, and shows running, finished (read and unread), question, failed and idle Agents and running Terminal commands |
| `/?keyboardFixtures` | Keyboard behavior |

### Agent fixture states

`/?agentFixtures=stoa&state=<name>` mounts the real `AgentSurface` while a fixture Host sends that
state's conversation in the Host's wire shapes (runtime timeline rows, pending permission requests,
provider Subagents, images sent in the attach snapshot). Without `state` it is `conversation`. The
state selector at the top moves to the same URL.

State names and their data are in `FIXTURE_STATES` of the
[fixture definitions](../../apps/web/src/components/agent-fixture-states.ts). The chosen state
stays in the URL, so the same screen can be reopened.

| To check | Start from |
| --- | --- |
| Codex and Claude inherited speed, normal and off, clearing a session's speed | `codex-speed-settings`, `claude-speed-settings` |
| Command approval, several questions, a failed answer | `approval`, `questions`, `question-failing` |
| Claude and Codex approval choices (don't ask again, decline with a message, choice descriptions), plan approval choices | `provider-approvals`, `plan-outcomes` |
| Searching permission modes, with and without results | `many-modes` |
| ACP tool summaries and turn end reasons | `acp-feedback` |
| Footers of failed and interrupted turns in the session record | `turn-outcomes` |
| ACP tool details (edit diff, command, read, write), step lists, compaction, edit approval details | `acp-tools` |
| Codex generated images, zoom, a missing file, live completion | `generated-image` |
| Antigravity Subagent lines and track, a Subagent conversation Pane (generated images, messages from the main agent) | `antigravity-subagent`, `antigravity-subagent-pane` |
| Background command list and its count as commands end, stopping each task | `background-commands`, `background-commands&stop`, `tracks&stop` |
| Reconnecting a dropped conversation, an unsupported request, a read-only share | `reconnect`, `unsupported`, `readonly` |
| An agent command typed in a Terminal while it starts and when it fails to start | `launching`, `launch-failed` |
| Record lines of Claude Code and Codex (loaded instruction files, Stop hook summaries, Subagent activity) | `record-lines` |
| Opening a given line, focus between files side by side | `file&file=src/config.ts&line=2`, `file&split` |
| A large folder, a folder with only hidden entries, an empty folder, a held listing | `files&explorer=large`, `files&explorer=hidden`, `files&explorer=empty`, `files&listing=held` |

- The buttons along the top work in every state. They inject two questions, an approval request, a
  tool result, a live answer and a task start and finish; advance the `tracks` task list one step;
  report the first running Subagent as finished; remount or hide the Pane; switch between explorer
  and conversation; and raise a Pane error. Two buttons change or delete the file a file Pane
  watches, as another program would, and report it; another refuses file writes while on. One
  holds directory listing answers while on and sends them when turned off, and another answers the
  next listing with a permission error. When a run ends, an unacknowledged finished attention
  appears as on a Host, and the Pane's `clear_agent_attention` clears it.
- Panes opened from file links, the explorer or Fork, and opened Subagent conversations, replace
  the screen with that work Pane or projection. `&navigation=failing` makes opening that Pane fail,
  and `&fork=none` has the Host report that it cannot fork the agent's session, so there is no Fork
  menu (`&fork=tail` reports a tail-only Fork Host, showing Fork only on the last turn and while a
  turn runs). `&unfocused` opens the Agent Pane as the unfocused Pane of a split Tab; when focus moves
  into it, as in the Workspace shell, the Pane takes focus.
- The fixture Host has a small working directory under `/fixture` (`docs/`, `src/` and Markdown
  files) and answers listings from it. It remembers what is written and answers a write on a
  revision the Pane has not seen as a conflict. The explorer's `fs.entry.*` requests (create,
  rename, duplicate, delete) change it as a Host would, and cases a Host refuses, such as an
  existing name, are answered with the Host's error. `sample.md` is the most recently changed file.
  `preview/`, hidden from the explorer, holds one file per viewer: `links.md` with front matter and
  links, `diagram.md` with Mermaid, `plan.html`, the image `mark.png`, the binary `data.bin`,
  `large.log` over 1 MiB and `huge.log` past the display limit. Conversation search
  (`agent.timeline.search.request`) is answered with the messages containing the query. A repeated
  send with the same operation ID gets only its receipt again, as on a Host.
- The output at the top shows the kind of the last request, with all of it in the Hint. Agent
  protocol requests and Stoa commands the fixture Host receives, and Pane openings the Pane asks
  Stoa for, collect in `window.stoaAgentFixture`'s `requests` and `navigations`.
- The fixture serves sent images' bytes through the share-guest download path itself, so
  thumbnails and the zoomed view work without a Server.
- The disconnect button closes the Agent connection and opens the next one 3 seconds later, to
  check uploads and sends while reconnecting; pressed with the file picker open, it matches Android
  closing the connection behind the picker. `&sendReceiptRecovery` drops the first send's receipt
  and closes the connection, to check resending. No real provider turn is sent.

## Agent Pane browser suite

In a checkout with its dependencies installed (`mise run setup` the first time), this checks one
find behavior on desktop. The test starts the Web fixture and the browser itself:

```sh
STOA_AGENT_UI_PROFILES=desktop bun tooling/agent-ui-browser/run.ts \
  tooling/agent-ui-browser/find.test.ts -t "find counts the conversation"
```

`mise run test:agent-ui-browser` runs the whole suite.

The `bun test` files in `tooling/agent-ui-browser/` drive Agent fixture states in headless Chromium
as a person would. So that the same tests pass when the implementation changes, they find elements
only by role, accessible name and text, never by test ID, class or internal structure. Requests are
checked through the fixture Host's record.

- Tests run in three profiles: mouse desktop (1440×900), landscape touch tablet (1180×820,
  `isMobile` and `hasTouch`, screen equal to viewport) and touch phone (390×844). Touch profiles tap
  instead of clicking.
- `tooling/agent-ui-browser/run.ts` starts one Web dev server on a free port, warms it up, hands the
  files to four `bun test --parallel` workers (`STOA_AGENT_UI_WORKERS` changes the count) and stops
  the server at the end. Files are split by user flow, so more workers shorten the run.
- Files are split by what a person does (menus, sheets, tooltips and so on), not by source area,
  and all render the whole Pane, so do not pick tests by the changed file names. For one menu or
  interaction, pick that scenario and profile; changes that cross flows, such as shared focus
  handling, Pane layout or input, need the whole suite. Pass a file instead of the directory
  (`bun tooling/agent-ui-browser/run.ts tooling/agent-ui-browser/menus.test.ts`) or select by name
  (`mise run test:agent-ui-browser -- -t <name>`).
- `STOA_AGENT_UI_BASE=http://127.0.0.1:5173` uses a server already running, and
  `STOA_AGENT_UI_PROFILES=tablet,phone` selects profiles.
- `focus-halo.test.ts` moves by keyboard and compares the focus halo with the bounds of ancestors
  that could clip it. Install WebKit with `bunx playwright-core install webkit` and run the same
  check there with
  `STOA_FOCUS_HALO_WEBKIT=1 bun tooling/agent-ui-browser/run.ts tooling/agent-ui-browser/focus-halo.test.ts`.
- A failure or timeout ends that test only. Each test starts a fresh browser and closes it, and a
  browser left by a timed-out test is closed before the next. Because `bun test` ends every process
  it started when it times out, the dev server runs outside `bun test`, as the child of a shell that
  exits at once; if that server disappears mid-run, the remaining tests fail. On SIGINT, SIGTERM or
  SIGHUP the runner stops the dev server and browsers and exits at once.
- To simulate load, `STOA_AGENT_UI_CPU_THROTTLE=4` slows every page's CPU by that factor, and
  `-- --rerun-each 10` repeats the same tests.
- The on-screen keyboard is simulated with CDP `Emulation.setDeviceMetricsOverride`, shrinking only
  the height and leaving `screenWidth` and `screenHeight` as they are; `page.setViewportSize` also
  changes the screen, so it is not seen as a keyboard. Screens with the keyboard open are captured
  with CDP `Page.captureScreenshot`, because a Playwright screenshot restores the viewport.
- The on-screen keyboard's Enter is a CDP `Input.dispatchKeyEvent` without a physical key
  (`key: "Enter"`, `code: ""`, `text: "\r"`); a physical Enter is `page.keyboard.press`. IME
  composition uses `Input.imeSetComposition`, an Enter with key code 229 and `Input.insertText` to
  commit.
- Controls in sheets and menus are pressed after their movement stops, once a hit test at their
  center (`elementFromPoint`) reaches them. Actions shown only on hover are checked with the same
  hit test.
- An overlay scrollbar without a name is judged visible from the screenshot pixels of the strip at
  the conversation's right edge.

Find the test to run under [the browser tests](../../tooling/agent-ui-browser) by user action: for
example, finding in a conversation by keyboard is in
[find](../../tooling/agent-ui-browser/find.test.ts), and menu focus and closing in
[menus](../../tooling/agent-ui-browser/menus.test.ts). Pass a test's name to `-t` to run just that
case.

## Playground

A disposable environment that automates the manual start below, for work such as design that
needs many features tried again and again:

```sh
mise run playground
```

- It creates a temporary root (`/tmp/stoa-playground.*`) with the SQLite database and a sandbox Git
  repository with two branches and commits.
- Web and Server get free local ports on every run. When ready it prints both addresses and the
  root, and writes `webUrl` and `serverUrl` to `<root>/urls.json`. By default it also connects the
  current source's `stoa daemon dev`, which registers as the first Host with the setup code the
  Server printed, and prints the invitation link that Daemon makes. A link works once, for 10 minutes;
  `bun tooling/playground/invite.ts <root>` makes a new one.
- Register a browser with the link and create a Workspace to get a real Terminal. In the sandbox,
  `codex` opens an Agent Pane and `"$STOA_DAEMON_CLI" git` a Git Pane. Agent turns use the local
  Codex login, and nothing is sent to a model before a prompt.
- Ctrl+C interrupts the Daemon first so it finishes cleaning up sessions and revoking its
  credential, then stops Web and Server and removes the root.
- Pass options as in `mise run playground -- --keep`. `--no-daemon` builds only the Server and runs
  Server and Web. `--skip-build` reuses the existing `target/debug` binaries. `--seed workspace|multi`
  fills in a Workspace, a split Tab and an invitation link through the real Server HTTP API
  (`/api/access/redeem`, `/api/mutations`, `/api/access/invites`) and records them in
  `<root>/seed.json` (`bun tooling/playground/seed.ts <root> [workspace|multi]` applies it to a
  running Playground). The seed creates the Workspace once the Server reports the Host `online`,
  and turns the split Terminal into a Git Pane of the sandbox repository with the development
  Daemon's `stoa git`. `--keep` keeps the root after exit, and `--web-port` and `--server-port`
  choose the ports.

### Screen captures

With a Web dev server running, fixture screens are captured in light and dark × desktop
(1440×900), tablet (1180×820, touch) and phone (390×844, touch). Agent scenes exist for every
[Agent fixture state](#agent-fixture-states). A scene's `prepare` uses the same interactions as the
browser suite to open tool calls, the phone tool sheet, the Subagent list, the rewind, Fork and
attachment menus, the task list, the explorer's context menu, new-folder name field, long folder,
listing error, empty workspace and loading state, context window details, attachment pills, the
file drop hint, multi-line input, `/` and `@` completion, the queue, the explorer, selected
settings, and tooltips for shortcuts, keyboard focus, file paths and explorer actions. Scenes take
UI names from the translation keys and label functions the screen uses. Composer scenes also
capture touch profiles with the on-screen keyboard open (`<scene>.<profile>-keyboard.<scheme>.png`).

```sh
bun tooling/playground/capture.ts --label before --repeat --root /tmp/stoa-playground.XXXXXX
bun tooling/playground/capture.ts --label after --compare before --root /tmp/stoa-playground.XXXXXX
```

- Output is PNGs in the git-ignored `.qa/captures/<label>/` and an `index.html` for comparing them
  (`--output` changes the path).
- Capturing the same code twice gives identical pixels. In fixture scenes `Date` starts at
  2026-01-15 10:30 (UTC+9) each time and runs at real speed; Agent fixture record times are set from
  that start, so dates, times and elapsed times do not depend on when the capture runs. Timers,
  animation frames and `performance.now()` are real time. Live scenes use the real date.
- After a scene is prepared, `Date` stops (and with it working dots and status rings that follow
  it), endless CSS and Web Animations (shimmer, spinners) are set to their start (`currentTime` 0)
  and the text caret is hidden. Where elapsed time is shown, the capture waits for the one-second
  clock update. It waits until the screenshot stays the same for 400 ms, so sheets, menus and
  springs have settled; finite animations still running then are sent to their end and it waits
  again. A capture that does not settle within 8 seconds is saved as it is and reported at the end.
  Keyboard scenes let the page move again, open the keyboard and capture by CDP the same way.
- `prefers-reduced-motion` stays off: Stoa then hides spinners and reduces animation, drawing
  something other than what people see, so changes there could not be compared.
- `--repeat` captures every scene a second time into `repeat/` and keeps, per scene, a noise mask
  (`noise/`) of the pixels that differed between the two, widened by one pixel.
  `--noise <label>[,<label>]` adds the differences from other labels of the same code to the mask.
  `--skip-capture` captures nothing and rebuilds the masks, diffs and `index.html` from that label's
  captures.
- `--compare <label>` shows, per scene, the earlier label's capture, the new capture and a pixel
  diff side by side, and records the pixels changed outside the combined noise mask of both labels,
  those changed inside it, and the mask's area (pixels and share of the screen). The diff image
  (`diff/`) dims the new capture and paints changes outside the mask magenta, changes inside it sky
  blue and the rest of the mask pale orange. The top of `index.html` and the console list scenes
  changed outside the mask, most first, then scenes with a mask, largest first.
- `--root` takes the temporary directory a Playground run printed; the capture reads that run's Web
  address. With a Daemon it registers a browser by invitation and also captures the real Workspace,
  Settings and Hosts screens; a `--no-daemon` run captures fixture screens only.
- `--only agent-tools-expanded,version` captures just those scenes. `--base` names the Web origin
  directly; after `mise run web:dev` alone, pass the address it printed. One of `--root` and
  `--base` is required, and without either the capture fails at once. When the environment looks
  wrong, first run the read-only `mise run doctor` to check tools, Chromium and Docker. Failed
  scenes are listed at the end and the exit code is 1.
- Without Chromium, run `bunx playwright-core install chromium` first.

To account for every visual difference of a change:

1. Capture the code before the change with `--label before --repeat`. The console reports scenes
   that differed between the two captures with their mask area, and captures that did not settle.
   Find and remove their causes first, and leave in the mask only differences that cannot be
   removed.
2. Change the code and capture with `--label after --compare before`, using the same Web dev
   server.
3. Explain every scene and pixel changed outside the mask by the change. A scene with a large mask
   can hide real changes inside it, so look at its diff image separately. For a change you cannot
   explain, capture the code before the change again with `--label before-2 --compare before` to
   see whether the same code produces it.

## Manual start

Create a task root with an absolute path and an empty Daemon root inside it. The development
Daemon accepts only an empty, absolute, non-symlink directory.

```sh
qa_root=$(mktemp -d /tmp/stoa-browser-qa.XXXXXX)
mkdir "$qa_root/daemon"
```

Run Server and Web as separate foreground processes. `STOA_PUBLIC_URL` is the Web origin and sets
relink approval and invitation URLs and the allowed origin. The Web dev server proxies `/api` and
WebSockets to `127.0.0.1:57321` (`STOA_DEV_SERVER_URL` changes it).

```sh
STOA_LISTEN=127.0.0.1:57321 \
STOA_DATABASE_URL="sqlite://$qa_root/server.db" \
STOA_PUBLIC_URL=http://127.0.0.1:5173 \
  cargo run -p stoa-server -- serve
```

```sh
mise run web:dev
```

Run the current source's Daemon with the setup code the Server printed at start
(`Setup code for the first Host: …`); it registers as the first Host. The development Daemon runs
the Agent and Terminal Hosts as its own children.

```sh
cargo run -p stoa-daemon -- daemon dev \
  --server http://127.0.0.1:57321 \
  --root "$qa_root/daemon" \
  --setup-code <setup code>
```

Once the Daemon runs, make an invitation link to register a browser. It works once, for 10 minutes.

```sh
STOA_DAEMON_ROOT="$qa_root/daemon" cargo run -p stoa-daemon -- daemon pair
```

## Browser flow

1. Open the printed `http://127.0.0.1:5173/pair/...` invitation link in an isolated headless
   browser.
2. Check the device name and register.
3. With the Host online, create a Workspace.
4. Send the Terminal a harmless marker command and check its real output:

   ```sh
   printf 'stoa-browser-qa-terminal-ok\n'
   ```

5. When the Agent flow is in scope, turn the Terminal into an Agent Pane with an agent command. In a
   development Terminal, `codex` reaches the development Daemon through the current development
   binary:

   ```sh
   codex
   ```

6. Send a bounded prompt that changes no files and check streaming and completion. To check only
   the send flow without model cost, register the fixture agent under Add ACP agent in the Host
   settings' Agents. Its command is
   `"<absolute path of bun>" "<repository>/tooling/agent-ui-browser/fixtures/acp-cli.mjs"`, and it
   echoes the prompt it receives. Choose that agent from the new-Pane menu.
7. Keep the desktop and mobile viewport screenshots and accessibility snapshots you need.

## Agent direct route

The development Daemon advertises a random loopback port instead of the installed Daemon's fixed
port `57325`. Direct route requests carry the local Web origin, which can differ from the Server
API's origin. Selecting the temporary Workspace prepares direct authentication.

1. Check that `agent.attach` and `agent.ready` report `route=loopback`.
2. Force the QA direct socket closed and check that it recovers with `route=shared`.
3. A browser with direct connections blocked must keep working through the relay.

The Desktop native carrier allows only the installed local Daemon and the fixed port. Check that
boundary with `cargo test -p stoa-desktop` rather than pointing the installed setup at the QA root.

## Cleanup

1. Send Ctrl+C to the Daemon's terminal and wait for it to clean up Agent and Terminal sessions,
   revoke its credential and end the development Host children. Revoking needs the Server, so stop
   the Server last.
2. Stop the browser, Web and Server.
3. Check that no development process is left; this must print nothing:

   ```sh
   pgrep -fl "$qa_root"
   ```

4. Check read-only that the installed Daemon is still connected:

   ```sh
   stoa daemon status
   ```

5. Delete exactly the `qa_root` printed at the start.

If session cleanup or credential revocation fails, still leave the installed Daemon alone. Stop the
temporary Server and look for remaining development processes and the task root explicitly. The
development Daemon's credential is registered only in the temporary database, so it goes with
`qa_root`.
