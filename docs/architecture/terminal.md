# Terminal

A Terminal separates its control plane from its data plane. Creating and closing a PTY,
authentication, route tickets and WebRTC signaling always go through the Server's control
connections. Input, output and resizes travel over the closest route available, with the Server
relay, which every client can use, kept as the fallback. Every route carries the same binary frames
under the same sequence rules. The Host's processes are described in [Daemon and Hosts](daemon.md).

## Components and authority

| Component | Owns |
| --- | --- |
| Terminal Host | The PTY/ConPTY and shell, PTY generation, output sequence, 16 MiB of raw replay, the last 4,096 input operation IDs |
| Daemon | One `vt100` parser per Pane (5,000 rows of scrollback), the last 1 MiB of output, attachments and the size owner, the SQLite VT checkpoint, route endpoints |
| Server | Authentication, tickets, routing of WebRTC signaling, the Pane → Workspace → Daemon ownership check, the relay |
| Web | The `@xterm/xterm` renderer. It is never the source of a snapshot |

The Terminal Host runs apart from the Daemon, so the PTY and shell survive a Daemon restart. The
Server's SQLite, its change log and application logs never record Terminal bytes. The Daemon's
SQLite keeps only the latest VT checkpoint of each Pane. Several clients converge on the same
output sequence and scrollback; scroll position, selection, search and whether a client follows
the bottom stay per client.

## PTY lifetime

- A mutation that creates a Terminal Pane makes the Server send `EnsureStoredTerminal` (24×80) and
  wait up to 6 seconds for `TerminalReady` (at most 128 ensures waiting per Host) before it
  publishes the change batch, because a client whose relay is already open could otherwise send
  `Attach` ahead of the control queue. If the PTY is not ready in time, the Server logs a warning
  and publishes anyway; the first `Attach` then creates the PTY.
- Ensure is idempotent. Each Pane has at most one live PTY; an exited PTY is replaced by a new
  generation.
- On Unix the Terminal Host starts the user's default shell (`$SHELL`, else the passwd entry) as a
  login shell. On Windows it starts `pwsh.exe` from `PATH`, else `powershell.exe`, with `-NoLogo`.
  The environment carries `TERM=xterm-256color`, `COLORTERM=truecolor` and `STOA_PANE_ID`.
- On Unix, zsh, bash and fish put the agent command directory (`STOA_AGENT_SHIMS`,
  `<state>/terminal-shell/bin`) first on `PATH` after all the user's startup files have run. The
  `claude`, `codex` and `agy` commands there run the installed `stoa`, which Daemon upgrades
  replace, rather than the Terminal Host's own binary, which upgrades leave alone
  ([agent commands in a Terminal](agent-pane.md#agent-commands-in-the-terminal)). Startup files commonly put
  their own directories first on `PATH`, so setting it only in the PTY environment would let the
  real CLI win. When it starts, the Terminal Host writes these into `<state>/terminal-shell`:
  - zsh: starts as a login shell with `ZDOTDIR` pointing at Stoa's startup files. Each one sources
    the user's file of the same name from the user's `ZDOTDIR` when set, otherwise from home with
    `ZDOTDIR` unset. If a user file changes or unsets `ZDOTDIR`, the next file follows it; the last
    one fixes `PATH` and gives `ZDOTDIR` back to the user. On systems whose `/etc/zshenv` or
    `/etc/zsh/zshenv` sets `ZDOTDIR`, this would hide the user's files, so zsh starts as it does
    outside Stoa.
  - bash: a login bash reads no init file, so Stoa starts an interactive bash with `--init-file`.
    The init file reads `/etc/profile` and the first of `~/.bash_profile`, `~/.bash_login` and
    `~/.profile` as a login shell would, and reads `~/.bash_logout` on exit after any EXIT trap of
    the user's. `shopt login_shell` is false.
  - fish: `-l -C` reads the configuration, then fixes `PATH`.
  - Other shells and Windows start as they do outside Stoa, and the agent commands run each CLI
    directly.
- The working directory is the source Terminal's current directory (Linux `/proc/<pid>/cwd`, macOS
  `proc_pidinfo`, the start directory on Windows), else the source Agent's directory, else a given
  fallback. If that is not an existing directory, the shell starts in the Host user's home.
- When the shell exits, the Host records `Exit` and the Daemon sends an `exit` frame with the exit
  code (`u32::MAX` when unknown). When the Terminal has exited or its screen cannot be recovered,
  the status card offers **Start new Terminal**, which attaches again with a nil generation so a new
  generation replaces the exited PTY.
- Closing the Pane or switching it to another kind (`CloseTerminal`) ends the child, releases the
  PTY handle and deletes the checkpoint. A PTY that Stoa closed sends no further output or `exit`
  frame, and the client keeps the last screen instead of showing the exit card before the Pane
  changes. On connecting, the Daemon also closes PTYs that are not in the Server's inventory. Keeping
  the directory before a close so the Terminal can be restored is described in
  [Recently closed items](closed-items.md); reporting the foreground command in
  [Control protocol](control-protocol.md).

## Binary frame v1

One WebSocket, DataChannel or IPC message carries one frame. Integers are in network byte order and
the header is 92 bytes.

| Offset | Size | Value |
| --- | ---: | --- |
| 0 | 4 | magic `STRM` |
| 4 | 1 | frame version `1` |
| 5 | 1 | kind |
| 6 | 2 | flags: bit 0 marks a sealed payload, other bits are `0` |
| 8 | 16 | Pane UUID |
| 24 | 16 | attachment UUID |
| 40 | 16 | PTY generation UUID |
| 56 | 16 | input operation UUID |
| 72 | 8 | output or input sequence |
| 80 | 8 | auxiliary value, by kind |
| 88 | 2 | rows |
| 90 | 2 | columns |
| 92 | variable | payload, at most 64 KiB |

Kinds are `attach(1)`, `attached(2)`, `output(3)`, `input(4)`, `resizeClaim(5)`, `resizeUpdate(6)`,
`exit(7)`, `ack(8)`, `error(9)`, `detach(10)`, `snapshotStart(11)`, `snapshotChunk(12)`,
`snapshotEnd(13)` and `routeAuth(15)`. Unused UUIDs are nil and unused numbers 0. The `input`
operation UUID keeps a PTY write from being applied twice.

Every kind except `attach`, `attached` and `routeAuth` is sealed with the attachment's stream key
([Relay streams](e2e.md#relay-streams)). The unsealed `attach` carries the client's salt and the
Host key generation, and `attached` returns the Host's salt. Before the key is agreed, a refusal is
an unsealed `error` frame with no payload whose auxiliary value is a `RelayAdmissionError` code
(1 stale key generation, 2 key rotating, 3 keys missing, 4 invalid attach, 5 attachment
unavailable). After it, a frame that
fails makes the Daemon answer with a sealed `error` whose payload is `invalidStreamFrame`,
`streamInvalid` or `terminalUnavailable`, and drop that attachment without closing the Daemon's
relay connection. The Web reattaches after `invalidStreamFrame` and shows the screen as
unrecoverable otherwise. A direct route closes instead.

A snapshot is at most 256 KiB and is split into chunks of at most 64 KiB. The auxiliary value of
`snapshotStart` and `snapshotEnd` is the total length, and that of `snapshotChunk` its byte offset.
The generation and sequence of all three frames match the parser state the snapshot represents.
Snapshot blob v1 is a 20-byte header followed by two sections:

| Offset | Size | Value |
| --- | ---: | --- |
| 0 | 4 | magic `TSNP` |
| 4 | 1 | version `1` |
| 5 | 3 | reserved, `0` |
| 8 | 2 | rows |
| 10 | 2 | columns |
| 12 | 4 | raw tail length |
| 16 | 4 | formatted state length |
| 20 | variable | raw tail, then formatted state |

Every route between a client and the Daemon carries these binary frames, never JSON or Base64. The
local IPC between the Daemon and the Terminal Host uses length-prefixed JSON messages. On a stream,
the Host sends output as `outputBytes` (sequence and length) followed by the PTY bytes as they are.

## Routes

| Route | Path | Used when |
| --- | --- | --- |
| Relay | Browser `/ws/terminals` ↔ Server ↔ Daemon `/ws/daemon/{daemonId}/terminal` | Always |
| Loopback | `ws://127.0.0.1:57324/terminal` | The browser allows local network access and runs on the Host |
| WebRTC | DataChannel `stoa-terminal-v1` | NAT traversal succeeds |
| Native IPC | Unix `state/terminal.sock`, Windows `\\.\pipe\stoa-terminal-{daemonId}` | The Desktop app runs on the Pane's Host |

### Relay

After signing in, the Web opens one `/ws/terminals` connection ahead of time and multiplexes the
attachments of every Pane over it. A new Pane sends only an `attach` frame, without another TCP,
TLS or WebSocket handshake. When the connection drops, the Web reconnects with backoff from 500 ms
up to 10 seconds and reattaches each attachment at its latest output sequence. A handshake that
does not open within 10 seconds, or an open socket that returns no frame within 2 seconds of an
`attach`, counts as half-open and is replaced (the first replacement reconnects at once; backoff
applies from the second timeout in a row). When the control connection (`/ws/client`) is delayed
or recovers, an idle socket opened before it, or a silent one awaiting an answer, is replaced at
once. The Server checks only the frame header and the attachment's Pane ownership; it never
interprets or stores payloads. Closing a Pane or switching it to another kind cleans up that
Pane's attachments only, keeping the shared socket and other Panes. The socket closes once the
device session ends or its allowed Hosts change (see [authentication](authentication.md)), and the
Server sends a Ping every 60 seconds for proxies. Messages are at most 128 KiB.

When an attachment ends, the Server sends a control message carrying only its ID and attach salt,
so a late close cannot end an attachment that has attached again.

The Daemon's Terminal relay is one socket, separate from control. The Server checks that a frame's
Pane belongs to a Workspace of that Daemon, not what kind of content the Pane holds. Switching a
Terminal to an Agent changes the content first, so frames sent before it may arrive late. A frame
with no client to receive it is dropped and the relay stays open. A frame for another Daemon's Pane
closes the relay.

### Loopback

The Daemon binds only `127.0.0.1:57324` and advertises `terminalLoopback:57324` in its Hello only
when the bind succeeds. If another process holds the port, the Daemon runs without loopback. A
development Daemon does not open it.

1. The Web gets a one-use ticket (30 seconds) for its attachment from
   `POST /api/terminal-routes/{paneId}`. The Server gives the raw ticket to the client only and
   sends its SHA-256 hash, Pane, attachment and expiry to the Daemon over control.
2. The Web checks `/healthz` as a local network request (`targetAddressSpace: "local"`, 2-second
   limit), then opens the WebSocket and sends `routeAuth` (the ticket as payload) and `attach`.
3. The Daemon answers only when `Origin` equals the configured Server origin, and consumes the ticket
   hash once. Before authentication it sends nothing. Afterwards it accepts only `attach`, `input`
   and `resize*` for that Pane and attachment.

Neither the user's cookies nor the Daemon credential reach the local endpoint. Browsers may block
loopback access from an HTTPS page, so this route is optional; when it fails the relay stays.

### WebRTC

The Web builds a non-trickle offer with Cloudflare STUN (`stun:stun.cloudflare.com:3478`) and sends
it to the Daemon as a sealed Host RPC (`openTerminalWebRtc`, `POST /api/daemons/{daemonId}/rpc`).
The Server checks that the Pane is a Terminal on that Daemon and forwards the request without being
able to read it, waiting up to 20 seconds for the answer (at most 256 sealed RPCs waiting per Host).
On networks that block STUN, gathering may never complete, so both sides proceed after 2.5 seconds
with the candidates gathered so far. There is no TURN; when NAT traversal fails the relay remains
the active route. The DataChannel is binary and ordered, and the Daemon's send buffer is at most
512 KiB. The Daemon advertises the default `max-message-size` of 64 KiB in its SDP, so every message
the Web sends, header included, fits in it. A channel with another label is closed.

On an active channel the Web sends `ack` every 2.5 seconds and the Daemon echoes it. After 7 seconds
without an answer the Web closes the channel and returns to the relay, which narrows the window in
which a slow peer-close detection on an idle channel could lose input.

A Daemon session has no fixed lifetime. The Daemon closes the peer connection and cleans up the
channel's route and attachments when:

- the browser closed the channel;
- the connection (ICE or DTLS) failed, or ICE stayed disconnected (5 seconds after the last
  receipt) for 10 seconds, meaning the browser closed only the connection or disappeared;
- no channel opened within 30 seconds of the answer, meaning the answer never reached the browser or
  NAT traversal failed;
- an open channel carried no frame either way for 30 seconds; channels in use exchange `ack` every
  2.5 seconds, so this covers only a frozen tab or a vanished client;
- handling or sending a frame failed, or the route was dropped as too slow. Closing the peer
  connection alone tells the browser nothing, so the Daemon first closes the channel and waits up
  to 1 second for the browser to confirm. The Web then returns to the relay without waiting for a
  heartbeat.

When the channel closes the Web returns to the relay, and once the relay opens it negotiates direct
routes again.

### Native IPC

The Daemon offers a length-prefixed binary stream for the installed apps. The Unix socket has mode
`0600`; the Windows named pipe refuses remote clients. Each message is a 4-byte big-endian length
followed by one frame. The first message must be an `attach` naming an attachment, and the Pane and
attachment stay fixed for the life of the connection. After it only `input` and `resize*` are
accepted. The Desktop app opens this endpoint through the `terminalIpcV1` bridge, only when the
Daemon ID in the installed Daemon's `config.json` matches the Pane's Daemon. The Web never receives
the socket path or generic I/O ([Native shells](native-shells.md#terminal-ipc)).

### Route selection and switching

1. The Web starts the relay attach at once. It tries native IPC at the same time, independently of
   the relay.
2. Once the relay is open, the Web tries loopback and WebRTC in parallel, so the search for a direct
   route never delays the relay. When loopback or native IPC is promoted, the Web cancels any WebRTC
   gathering and request in progress and closes that peer. The Server does not tell the Daemon when
   the HTTP request is cancelled; the Daemon finishes gathering within 2.5 seconds and sends its
   sealed answer, which the Server drops because nobody waits for it. When the control connection
   drops, the Daemon ends any gathering in progress at once.
3. While the relay is the active route, the first direct route to return `attached` is promoted and
   the relay attachment is detached. Other direct routes are closed. Only one route sends input for
   an attachment, and late frames from inactive routes are ignored.
4. When a direct route closes, the Web reattaches to the relay at the last applied output sequence
   and tries direct routes again once the relay is open.

A route grants no exclusive input. All attachments of the same Pane can type at the same time.

## Stream invariants

- Output carries a sequence that starts at 1 for each PTY generation. A client discards sequences
  it has already applied and reattaches on the active route when it sees a gap.
- An `attach` frame carries the client's generation and last applied sequence. For the same
  generation within the Daemon's last 1 MiB of output, the Daemon replays what follows; otherwise
  it sends a snapshot.
- Input is deduplicated by operation UUID. Each operation's payload reaches the PTY in one write,
  never interleaved with another attachment's input. One paste or one IME commit is one operation.
  Input that does not fit in one frame (usually a large paste) is split by the Web at UTF-8
  character boundaries into payloads of at most 65,420 bytes, sent back to back on the same route.
  Each piece gets its own operation UUID and the next input sequence, so deduplication keeps them
  all, and another attachment's input may land between pieces. The bound keeps a sealed frame,
  header included, within one message of the narrowest route, a 64 KiB WebRTC message.
- Input is never queued while offline, and no client echoes locally without knowing what the PTY
  does: that would break password prompts, raw mode and full-screen applications.
- Small interactive frames are neither compressed nor deliberately batched.
- When the shared relay backs up, routes are kept and the backpressure reaches the output producer.
  The congestion stays in the relay writer and does not spread to control heartbeats or the Agent
  relay. A slow direct route, which serves one attachment, is dropped alone and the client recovers
  through the relay's replay or a snapshot.

## PTY size ownership

The attachment that last interacted directly sets the PTY's rows and columns. This is transient
ownership kept in Daemon memory, not input permission, and it is not broadcast to the UI.

- A client renderer always sizes its display to its own viewport.
- Pressing or focusing the Pane, or pressing an on-screen keyboard key, sends `resizeClaim` with the
  current size. It takes ownership even if the size is unchanged. Inactive or hidden surfaces never
  claim.
- Only the owning attachment sends `resizeUpdate` on later size changes; the Daemon ignores updates
  from others. Passive changes such as mounting, font loading or history restore do not claim, so a
  small screen that only watches never shrinks the PTY.
- When the owner detaches, ownership is empty but the size stays. Rows are limited to 2–512 and
  columns to 2–1024.

A Pane's shared split ratio and the PTY's actual rows and columns are separate state: the first is
shared layout, the second runtime state.

## VT state and snapshots

The Daemon keeps one `vt100` parser per PTY generation. Host output is applied to the parser and
then published to every route. A snapshot on attach and output publication happen under the same
stream gate, so no output slips between snapshot frames; the snapshot is the parser state up to its
sequence.

A snapshot's raw tail rebuilds scrollback from recent output, and its formatted state
(`vt100::Screen::state_formatted()`) corrects the visible grid, cursor and input modes. The raw tail
fills whatever is left of 256 KiB after the formatted state with the most recent output. The client
resets to the snapshot's size, applies the raw tail and the formatted state in one write sequence,
and commits the snapshot sequence only after both are applied. The scroll offset from the bottom is
restored afterwards. Only the Rust parser interprets Terminal state; no JavaScript runtime produces
snapshots.

If the Rust parser and the browser renderer interpret the same bytes differently, the screen changes
after a reconnect. The shared fixture `apps/web/src/fixtures/terminal-parity.json` is checked both
by the Daemon's `vt100` test and by a Web test using `@xterm/headless`. Extend the fixture when
parser behavior changes.

### Checkpoints and Daemon restarts

The Daemon writes the snapshot and last applied sequence of each PTY whose output changed to
`terminal_runtime_checkpoints`, batched every 40 ms. After a Daemon restart the Terminal Host still
holds the same generation, so on the next attach or ensure the new Daemon loads that generation's
checkpoint into its parser and continues from the Host's replay after the checkpoint's sequence. If
the checkpoint has fallen behind the Host's 16 MiB replay, the process is kept and the screen starts
blank from the oldest output still held. A checkpoint does not bring a process back: when the
Terminal Host ends, the PTY and its screen are gone.

## Web renderer

- The renderer uses `@xterm/xterm` with `@xterm/addon-fit`, `addon-unicode11`, `addon-search` and
  `addon-web-links`. Client scrollback is 5,000 rows. Web addresses found in the text and hyperlinks
  a program writes (OSC 8) open through the same link handling (`terminal-links.tsx`): web addresses
  follow the device's link setting, `mailto` opens the mail app, and `file://` opens in the default
  app (executables only reveal their location) when the Desktop app runs on that Host. Files of a
  Host on another computer cannot open here. Device app links use the same confirmation as in answers. A Terminal cannot be the source of a
  file Pane, so it never opens Host files inside Stoa. The WebGL, attach and serialize addons are not
  used: the attach addon would bypass Stoa's routes, operation IDs, sequences and snapshots, and the
  client buffer is never the source of a snapshot.
- Fonts and colors come from CSS variables and are applied again when the theme changes. After fonts
  load and on `ResizeObserver` changes, `FitAddon` fits the size. A plain re-render never resizes the
  PTY.
- The Web keeps only the active Tab and the most recent other Tab mounted, and after 30 seconds on
  the same Tab only the active one. Inactive surfaces send no input or resizes. A remounted renderer
  recovers from the Daemon's snapshot and the sequence that follows, not from a client cache. Several
  clients showing the same screen have independent renderers but one PTY, one sequence and one size
  owner.

One xterm `onData` call is one input operation. Ctrl/Cmd+F and the Terminal search in the Pane
header (the current Pane's menu on compact layouts) open the same search. With a selection,
Ctrl/Cmd+C copies instead of sending `^C`. Desktop shows a copy and paste context menu; Android shows
copy and paste buttons at the start of the bottom keyboard row.

### Mobile Terminal keyboard

On the compact layout, and on touch screens (coarse pointer) using the wide layout, the active
Terminal can open its own keyboard at the bottom: letter, number and symbol layouts; Esc, Tab, Ctrl
and Alt; a row with `/`, `-` and arrows; and an extra page with Home, End, PgUp, PgDn, Insert,
Delete and F1–F12. The keyboard takes layout space instead of covering the Terminal and uses the
existing fit and claim paths. Keys are shorter on low landscape screens. In a split Tab only the
focused Pane has the keyboard row; the others fold it away, giving the row back to the Terminal and
closing any open keyboard.

- Shift, Ctrl and Alt apply to the next key. Pressing Shift twice within 350 ms locks capitals for
  letters only.
- Arrows and Backspace repeat every 65 ms after 400 ms, and stop when the pointer lifts or leaves,
  on window blur, visibility change, deactivation and unmount. When the connection drops, keys are
  disabled and no input is kept.
- Keys become the VT input for the current application cursor mode and go through xterm's input
  path; no browser keydown is synthesized. While the keyboard is open, xterm's textarea is blurred
  with `readOnly` and `inputmode=none`. Closing it restores the attributes, and switching to the
  system keyboard focuses within the same tap. Korean and other IME input uses the system keyboard.
- Android Back closes an open search and the on-screen keyboard, most recently opened first.
- Haptics fire only on the first press, not on repeats. The Android app uses
  `performHapticFeedback(KEYBOARD_TAP)` (follows the system setting and needs no vibration
  permission); browsers, and the Android app if that fails, use `navigator.vibrate(8)`. Lack of
  support or an error never affects input.

### WKWebView Korean IME patch

`@xterm/xterm@6.0.0` carries the runtime changes of
[xterm.js PR #5704](https://github.com/xtermjs/xterm.js/pull/5704) (head
`16c7a837be902403383142016936059c90b6706e`), pinned with Bun `patchedDependencies`. It buffers
WKWebView's Hangul `insertText` and `insertReplacementText` and sends the completed syllable through
`onData` on the next character or non-IME keydown. Only the PR's behavior is carried; no WebKit
detection or modifier-key adjustment is added.

- The patch includes the TypeScript source together with the ESM and CommonJS bundles that are
  actually imported, and their source maps. A patch that changes only the source and leaves the
  bundles behaving the old way is not acceptable. `patches/README.md` describes how to regenerate it.
- The Docker Web build copies `patches/` before installing dependencies. The Desktop shell loads the
  hosted Web, so a Server/Web deployment delivers the patch.
- `apps/web/src/xterm-ime.test.ts` feeds synthetic input events into both installed bundles and
  checks `onData`. It does not replace testing with the real macOS input method.
- When moving to an official xterm release, confirm it includes this behavior, then remove the patch.

The TerminalSurface's `.xterm-helper-textarea` has `white-space: pre`. Under xterm's default
`nowrap`, WebKit can turn ordinary spaces in the textarea's value into NBSP, and the IME change
detection and composition-end paths send that value to the PTY. `pre` keeps spaces without
wrapping. NBSP in sent strings or pastes is not replaced wholesale. A DOM mock cannot verify this;
it needs real spaces typed in WebKit with `onData` compared.

## Reconnection and recovery

- When the browser relay drops, the Pane shows it is reconnecting and reattaches with the same
  attachment. If `attached` reports the client's sequence, the Pane is live at once; otherwise it is
  restoring until the replay or snapshot arrives. If the generation changed, the screen is cleared
  and follows the new PTY.
- When a Daemon's Terminal relay reconnects, the Server disconnects that Daemon's Terminal clients.
  Each client reattaches from its own cursor and receives a replay or snapshot. Agent and control
  connections are unaffected.
- A Daemon restart continues the same PTY and screen through the checkpoint above. A Terminal Host
  restart ends the PTYs: on the next attach a new generation starts in the Host user's home and the
  client clears its screen.
- How a Pane shows its Host's connection state and blocks input is in
  [Daemon and Hosts](daemon.md#connection-state-and-pane-recovery); the telemetry events are in
  [Telemetry](../operations/telemetry.md).

### Remote clipboard copy

`cat result.txt | stoa copy` writes UTF-8 text from stdin (at most 1 MiB) as OSC 52. Its stdout
must be a TTY. It does not change the remote OS's clipboard or `pbcopy` setup. The Web passes a
newly received OSC 52 clipboard (`c`) write on the active Pane of a visible document to the device's
clipboard. It does not answer read requests, and output replayed in a snapshot or up to the attach
point does not copy. If the browser refuses the automatic write, a copy button over the Pane retries
it; the request can be dismissed or is replaced by the next one. When several devices show the same
Pane, each handles the request by its own active and visibility conditions. An intermediate
terminal such as tmux may need OSC 52 passthrough configured.
