# Agent transport and recovery

The Daemon's Agent runtime interprets each Agent Pane's provider protocol and owns its timeline and
history; the thin Agent Process Host, a separate process, holds the agent CLI process and its stdio
stream and replay ([Agent Pane](agent-pane.md), [Daemon and Host](daemon.md)). This document
covers how Stoa carries that state and its requests between the Browser and the Daemon, how it
recovers, and how attachments are uploaded. Stoa builds no conversation model of its own from the
runtime's payloads.

The Agent Pane's control inventory carries the layout, sealed content and recovery path. The
Daemon opens the provider ID and native session ID on the Host to attach an existing CLI session.
The Server tells whether that session is already open by an equality tag the Host provides.

## Authority

- The durable record of a conversation is each native agent's session. A Pane always renders
  from it.
- The Server stores only Pane content (a Root Agent's provider session ID, a Subagent
  projection's parent and opaque child reference, a work Pane's `{sourcePaneId, provider, cwd,
  target}`) and status and notification records
  ([Agent status and notifications](agent-status-notifications.md#what-the-server-stores)). It never
  stores prompts, reasoning, tool output or `provider` envelopes. Frames that status and
  notifications do not need never take the SQLite writer.
- The Daemon's SQLite database (`<state>/stoa.db`) holds, for Agents: command receipts,
  attachments and their owners, and each Pane's runtime preference (cwd, native session ID,
  unacknowledged attention).
- The Browser's Agent core store is a display replica and never syncs back to the Daemon.

## Routes

| Leg | Connection |
| --- | --- |
| Browser ↔ Server | Each mounted Agent or work Pane opens its `/ws/agents` connection at once |
| Server ↔ Daemon | One `/ws/daemon/{id}/agent` relay per Daemon, with a lifetime separate from the control and Terminal sockets |
| Share-link guest ↔ Server | `/ws/shares/{shareId}/agents`: attaches only the link's Pane and sends only the commands its mode allows ([Agent Pane sharing](pane-sharing.md#guest-agent-socket)) |
| Browser ↔ Daemon on the same computer | An authorized loopback connection ([direct connection](#direct-connection-on-the-same-computer)) |
| File bytes | A separate download path ([file downloads](file-downloads.md)) |

The Browser sends `AgentClientMessage` as is. The Server does not re-encode the Daemon's JSON: it
wraps it as `{type: "event", paneId, attachmentId, text}`, and sends `closed` for an attachment
that ended. Every attach uses a new `attachmentId`, so a late answer never lands on a newer
connection.

- The Server checks the Origin and the device session on upgrade and on each attach, and closes the
  connection once the session ends or its allowed Hosts change (see
  [authentication](authentication.md)); a share link's guest connection ends when the link expires
  or is revoked. The Server sends a WebSocket Ping every 60 seconds for proxies. A connection holds
  up to 256 attachments and accepts only text frames.
- An envelope it cannot read closes the shared socket. Attaching an attachment that is already
  attached ends that attachment (`closed`). A command for an attachment that is not open is
  dropped; a command whose sealed payload is invalid, or that arrives after the Host's key epoch
  changed, ends that attachment.
- Each attachment has a 256-frame queue. When it is full, only that attachment is released and
  gets `closed`.
- A Daemon's frames must belong to a Pane that Daemon owns. A Pane of another Daemon drops the
  relay; an unknown Pane is skipped. Events are routed by header, so an event this Server build
  does not know still reaches the Browser.
- When a status or notification frame cannot be written to SQLite, the Server retries the same
  frame after 100, 250 and 500 ms, then reconnects the relay so the Daemon replays. Nothing after
  the failed frame is published.
- The Agent relay seals content and replay cursors after exchanging attach salts. Global events for
  members are sealed with the Host key; a guest gets a copy sealed with the share key per
  attachment. Each attach, even a repeated one, gets a new salt from the Daemon, and the Web asks
  for replay under the new key ([Relay streams](e2e.md#relay-streams)).
- The Daemon's Agent relay holds up to 64 waiting commands and runs commands for up to 4 different
  Panes at once; commands for one Pane run in arrival order. A full queue, or a single write
  taking over 5 seconds, reconnects the whole Agent relay. A command it cannot parse is logged as a
  warning and ignored.

## Messages

| Browser → Daemon | Purpose |
| --- | --- |
| `attach`, `detach` | Connect and disconnect a Pane |
| `uploadStart`, `uploadChunk`, `uploadComplete` | Attachment upload ([Attachments](#attachments)) |
| `openSubagent` | Open a subagent conversation Pane ([Subagent conversations](agent-pane.md#subagent-conversations)) |
| `forkAgent` | Open a Pane on a copy of a Root Agent's native session ([Fork](agent-pane.md#fork)) |
| `providerAction` (`provider`) | Agent Pane: `send`, `protocol`, `history`, `prepare`, `createDraft`, `attachmentDownload`, `downloadFile`, `saveNativeSettings`. Work Pane: `createDraft`, `fileDownload`, `protocol`, `saveNativeSettings` |

Any other method gets a receipt with `refusal: "unsupportedRequest"`, whose `code` says "This Host
doesn't support <method> requests" in the asking device's language; other commands a work Pane
does not take fail with `unsupported_workspace_request`. A `protocol` request of a kind the Agent
Host does not know (say, from an old page still open) gets the same `unsupportedRequest` refusal; a
known kind with the wrong shape fails schema validation.

The Daemon sends the runtime's stream as `provider` and its whole state as
`snapshot.providerState`, and answers requests that return data with `providerActionResult`. The
rest are Stoa events: summary items (`itemUpsert`); Pane status (`turnState`, `statusSnapshot`,
which carries `hostUpdate` while the Pane runs in an older Agent Host, and
`runtimeMetadataUpdated`); attention (`attention`, `attentionCleared`, `attentionResolved`);
uploads (`attachmentReady`); subagent and fork Panes (`projectionCreated`, `forkCreated`);
`commandReceipt`; and `error`. Runtime metadata is only the provider, `cwd` and why input is
blocked. Attention follows [Agent status and notifications](agent-status-notifications.md).

A direct carrier ignores events for other attachments before encoding. Provider events that fit
a single 1 MiB chunk are serialized once. Only their type is needed for routing. The Daemon
uses the same plaintext bytes for each recipient, sealing them separately with that recipient’s
key and sequence. Large transfers retain their existing chunking and size checks.

## Attach and snapshot

- On a new connection the client sends `attach` before it tells the conversation UI it is
  connected, so the Server handles `attach` before any automatic request such as the model list.
- The Daemon keeps a `streamEpoch` and a monotonically increasing `runtimeSequence` per Pane
  runtime. A newly created runtime, or a session that replaced it, starts a new epoch.
- `attach` is always answered with a full snapshot holding the runtime's state, epoch, sequence,
  and the Pane's status and metadata. If there is no runtime yet, the Daemon waits for any start
  or inventory in progress, which holds its lock until the runtime is in place, then tries to
  recover it; failing that, it answers with an error at once. The codes are
  `agent_recovering` while the session is coming back, `agent_host_update_required` while an
  incompatible older Agent Host holds the Pane, and `agent_resume_failed` for anything else. The
  client picks the view covering the Pane (reconnecting, Agent Host replacement needed,
  unavailable) by this code. A work Pane gets a `provider` `workspaceReady` instead of a snapshot.
  A work channel that gets a snapshot instead, because its Pane became an agent before the window's
  projection showed it, ends at its first chunk and reads the projection again; one that gets an
  error shows it and attaches again after the reconnect backoff, without waiting out the attach
  deadline.
- The Server subscribes before it forwards the attach. The client ignores runtime events before
  the first snapshot, which already contains them. After an attach that ended in an error the
  client watches only the Pane status; once it reports recovery over (any state but `recovering`;
  `unavailable` only if recovery ran in the meantime) it attaches again for the current snapshot
  or error. From then on it applies only consecutive sequences of the same epoch. A gap or a new
  epoch marks the Pane `recovering` and closes the channel to get a new snapshot. There is no
  periodic snapshot audit.
- On reconnect the Web sends the `transferId` of the last snapshot it applied as `snapshotBase`.
  If the Daemon still has that base and the stream and timeline epochs match, the new snapshot
  replaces fields and rows equal to the base with references to the base's keys and row numbers;
  new page order and current events are sent as they are, and the Web restores the full state
  before applying it. A first connection, a lost or mismatched base, a stream gap or a failed
  restore gets a full snapshot.
- The first answer to an attach must arrive within the connection's 10-second deadline (see
  [Reconnection and restart](#reconnection-and-restart)). Once snapshot chunks start arriving,
  only 10 seconds of inactivity between chunks counts.
- Older history is read with `history` requests by the runtime's tail/before/after cursors.
- A snapshot's `items` are Stoa summaries for notifications and navigation, not the conversation.
  The Daemon keeps the latest 2,000 items and 24 MiB per Pane and puts the latest 200 items and
  2 MiB in a snapshot. Unanswered approvals and questions are kept and sent even beyond those
  limits.

## Size and chunking

- A runtime payload (`providerState`, a `provider` envelope, a `providerActionResult` value) over
  1 MiB is split on UTF-8 boundaries into 1 MiB chunks (`stoaTransfer`). The client applies it once,
  after every chunk has arrived. One transfer is capped at 128 MiB; the client accepts up to 256
  chunks per transfer and 4 concurrent transfers.
- Relay frames aim for 4 MiB. A large snapshot is halved by items into indexed chunks of the same
  `transferId`, keeping content, order, epoch and sequence. A single item that cannot be split, or
  a frame that is not a snapshot, goes as one frame. A batch is serialized and checked in full and
  then written back to back, so no live event lands between its frames.
- A payload over 128 MiB, or one that cannot be serialized, sends `agent_message_too_large` to that
  Pane only.

## Command receipts

- Every request except `attach` and `detach` carries an `operationId` and a per-attachment
  `sequence`. The Daemon checks, in order: `unknown_agent_pane`, `agent_recovering`,
  `agent_history_unavailable`, a saved result, `out_of_order_command`.
- Before any side effect the Daemon records the receipt in SQLite as `pending`, then settles it as
  `accepted` or `rejected`. A repeated operation gets the saved result. If the receipt cannot be
  written the answer is `operation_receipt_unavailable`. An operation left `pending` is never run
  again; it is answered with `operation_outcome_unknown`. Receipts are kept for the latest 4,096
  per Pane, for at most 30 days.
- The Browser resends only `send`, with the same operation ID, after a new snapshot: a receipt is
  lost only with its channel, which closes, or across a Host relay reconnect, after which the Server
  attaches again and a snapshot follows. The Daemon ends its relay when it cannot queue a command,
  so no command is dropped silently. The saved receipt comes back, so no second model turn starts.
  A `send` refused with `agent_recovering` is sent again once the Pane's state reports a runtime
  that is no longer recovering, usable or not; the Host then takes it or answers its final
  refusal. Every other refusal, `operation_outcome_unknown` and `operation_receipt_unavailable`
  included, is shown to the person at once. Other commands fail
  after 15 seconds and are not resent; uploads wait until canceled or the connection closes.
- Work Pane requests have no durable receipt and no sequence check. With no answer in 180 seconds
  the channel is closed, and a request with an unknown outcome is not resent.

## Reconnection and restart

- A Pane takes input when its Host is online, or when the Host is not asleep and the Pane's
  transport is ready. An Agent Pane becomes ready on a snapshot and stops being ready when the
  channel closes.
- Opening an Agent or work Pane opens a new Server socket at once, without waiting on another
  Pane's state or first answer; other Panes keep their sockets. A new connection and its first
  answer share one 10-second deadline from the start of the attempt. A failed connection is
  retried every 500 ms for the first 10 seconds, then with delays doubling up to 10 seconds.
- If the Web reconnects before the Daemon's Agent relay or the relay queue is full, the Server
  removes the subscription and sends `closed` for that attachment. The Pane retries with a fresh
  attachment ID. Only a subscribed Pane can wait for runtime events after a Daemon refusal.
- When the control connection recovers, a Server socket that was open before the drop and has
  received no frame since is replaced at once. A socket opened since, a socket that has received
  a frame, and a loopback connection are kept.
- On Android, when the document is hidden or the native lifecycle goes inactive, the control and
  Agent connections and their retry timers stop. When both are active again, accumulated pool and
  Pane delays reset and connections reopen at once; duplicate resume events do not replace them
  again. So that a missed native `active` or a late `inactive` cannot leave connections stopped,
  the page reads the shell's current state whenever it becomes visible or gets focus or input, and
  input on a visible page counts as foreground by itself. A hidden window in a browser or the
  Desktop app keeps its connections.
- Being offline does not stop connections. A WebView can report offline after the network is
  back, so retries continue on their backoff while offline, and the `online` event only skips the
  remaining wait to reconnect at once.
- Right after Android resumes, a new connection's handshake can go unanswered for seconds while
  existing HTTP connections work. For 30 seconds after resuming, a physical connection not open
  within 2.5 seconds is dropped and retried without waiting. The window ends once a connection
  opens, returning to the 10-second deadline and backoff. If the browser estimates the network
  slower than `4g`, opening may take longer, so the window does not apply.
- A reconnected Agent Pane is ready after its snapshot, a work Pane after `workspaceReady`. Only
  Agent `send` is resent with the same operation ID; a work request with an unknown outcome is not
  resent. An interrupted attachment resumes from the prefix the Daemon reports
  ([Attachments](#attachments)).
- When the Daemon's Agent relay reconnects with the same runtime, the Server resends the attaches
  it kept and the Browser simply gets new snapshots. With a new runtime the Server closes those
  attachments and the Browser attaches again.
- When the relay connects, the Daemon first replays the current turn's final answer,
  `statusSnapshot`, unanswered questions, unacknowledged attention and acknowledgements made while
  disconnected (`attentionCleared`).
- When the Daemon connects, the Server sends the Pane list with `ReconcileStoredState`. The Daemon
  closes runtimes not in the list (except drafts not yet sent), registers projections again,
  reports native IDs it has not bound yet, and closes leftover Agent Host sessions.
- The Agent Host is a process separate from the Daemon. The thin Agent Process Host keeps the CLI
  process and a raw stdio frame replay buffer: up to 32,768 frames and 16 MiB, always at least the
  latest 2,048 frames, and every frame since the last completed turn unless the buffer passes
  64 MiB. Restarting only the Daemon therefore keeps provider processes and running turns, and the
  new Daemon's `agent_runtime` picks up interpreting them. If older frames are needed, it resumes
  from the oldest frame left. The Host's lifetime follows [Daemon](daemon.md).
- When the Host itself restarts, providers resume every agent's session from its saved native
  session ID with the model, mode, thinking and feature settings the person chose in that Pane (the
  values the session last reported). Settings not chosen follow the agent's own settings at that
  time ([Session identity and resume](agent-pane.md#session-identity-and-resume)). A Pane that cannot
  recover stays `unavailable` with the reason. The Daemon records a missing working directory,
  Claude transcript or Codex rollout once confirmed; when the working directory comes back the Pane
  connects again on its own, and the conversation record is checked again on the next start. An
  agent's refusal to resume is shown by the current Daemon and retried on the next start.
  Transient failures are retried, and one Pane's failure does not block others. An earlier turn or
  a request with an unknown outcome is never rerun automatically. For diagnosis see
  [Connection recovery](../operations/connection-recovery.md).

## Direct connection on the same computer

A client can reach Agents on a Daemon on the same computer over a loopback connection the Server
authorizes. Snapshots, history, runtime events, commands and uploads then bypass the Server relay.
The Daemon still sends these Panes' events up the global relay, and the Server drops frames no
client receives, so status and notifications stay in sync. Download bytes always take the Server
path. Nothing changes DNS, VPN, firewall, external listener or certificate trust settings.

**Selection.** Android, and a Desktop whose local Daemon ID differs from the selected Host, use the
shared relay. A Desktop that knows its Host is local prepares a direct connection; where it is
unknown whether the Host is local, the client probes once. The direct connection is used only
after the Server and the local Daemon finish authorizing within 5 seconds; until then the shared
relay is used. If a probe of a Host not known to be local fails, that Host is probed again after 60
seconds; a Host known to be local uses the normal connection backoff. Live attachments are never
moved. When a direct attachment fails, direct selection for that Host pauses for 60 seconds and
the Pane attaches again over the shared relay at once.

**Daemon endpoint.** The Daemon serves `/agents` on `127.0.0.1:57325` and advertises
`agentLoopbackV1:<port>` only when the bind succeeds. `stoa daemon dev` uses a random port so it
never takes the installed Daemon's endpoint. The Server uses the capability of the currently ready
registration.

**Authorization.** `POST /api/agent-routes/{daemonId}` requires a device session that uses that
Daemon and the exactly configured Origin. The Server makes a 32-byte one-use ticket, sends only its
SHA-256, its expiry and the allowed origin to that Daemon, and waits up to 3 seconds for that
Daemon's acknowledgement. The response is `no-store`, and is `null` when the Host lacks the
capability, is not ready, refuses or times out. The ticket itself goes only to that client and
never into a URL or telemetry.

- The endpoint refuses, with 403 before upgrade, an Origin with no pending ticket. The first frame
  (`authorize`) must consume a ticket of the same Origin within 3 seconds. At most 256 tickets
  wait unused.
- A ticket grants the whole Agent runtime of that Host, because a device using that Host already
  controls all its Panes. If Panes within a Host are ever split between devices, this grant must
  be narrowed first. Commands can only go to Pane-attachment pairs the connection attached.
- The grant is a 90-second lease. About 45 seconds before it expires, the client renews it on the
  same socket with a new ticket; only a matching `authorized` answer moves the expiry. A renewal
  request times out after 5 seconds; while the lease lasts, a network error, `null`, 408, 429 or
  5xx is retried after 2 seconds. Any other 4xx, a malformed answer, Host or port, an expiry
  already passed or more than 95 seconds away, a mismatched answer, or the local socket closing
  closes the connection.
- While the central connection is briefly down, the Daemon drops unused tickets and accepts no new
  grants, but keeps granted leases until they expire; it accepts new grants only after another
  authenticated Welcome. A control HTTP 401 or 403, a policy close, a first control message that
  is not Welcome, system sleep and Daemon shutdown revoke leases at once.
- A connection holds up to 256 attachments and 64 queued commands. Exceeding either, or attaching
  the same attachment again, closes the connection. Commands keep per-Pane order and run for up to
  4 different Panes at once. When the socket closes, the queue drains before cleanup. A stream
  that falls behind is closed and gets a new snapshot.

**Desktop native carrier.** An HTTPS WebView cannot be assumed to open `ws://127.0.0.1`, so the
Desktop app provides a Tauri IPC carrier, rather than relaxing the WebView's mixed-content policy or
trusting a caller-supplied URL. `agent_open`, `agent_send` and `agent_close` are allowed only in the
registered Server's main WebView. Rust opens only the Daemon ID from local settings and `/agents`
on the fixed port 57325, and requires the calling page's origin to equal the Server origin in
local settings. It sends that origin to the Daemon as `Origin` (a development Daemon cannot use the
carrier). `agent_send` checks the plaintext routing header (`type`, `paneId`, `attachmentId`) or an
`authorize` header, then passes the original message; the Daemon verifies the ticket and the
message content. Opening is limited to 3 seconds, 16 streams and 32 queued messages per stream.
The Web uses this carrier when `agentLoopbackV1` is advertised and `localDaemonId` is that Host.
More than 8 MiB of buffered bytes or a failed native open closes it and falls back to the shared
relay. The Android shell has no `agentLoopbackV1`. Whether a browser can open a loopback socket
depends on that browser's local network policy.

## Attachments

The Composer owns choosing, pasting and dropping attachments, their types, keeping
them in drafts, and showing errors. Stoa moves the bytes to the Host and keeps them as the user's
files: the agent reads the path as it would a file named in a terminal, and the file stays there
when the same conversation continues in the CLI. Ordinary files have no per-file size limit.
The Composer stores Blobs in IndexedDB, shows progress for each file and lets the user cancel
without clearing the draft. Available browser storage and Host disk space still matter.

**Upload.** When the Composer asks to upload, the Browser sends to the Pane's Daemon:

1. It makes an attachment ID (UUIDv7) and computes SHA-256 in 1 MiB slices.
2. It waits until the Pane's channel is ready: an Agent Pane after a snapshot, a draft Pane after
   `workspaceReady`. The Composer uploads ordinary files when sending or queuing. On Android the
   channel closed while the picker was in front may still be reopening. The wait
   counts only while connecting is possible (the Android app is active and the network online);
   if the channel is not ready within 20 seconds, the upload fails.
3. The Browser sends `uploadStart` with an upload attempt ID (UUIDv7), announcing the ID, name,
   declared MIME type, size and SHA-256. Agent and draft Panes both normalize the name to NFC and
   send an empty MIME type as `application/octet-stream`.
4. `uploadChunk` sends 64 KiB chunks in offset order. The Browser reads a 512 KiB window at a time,
   sends up to eight chunks and waits for all their receipts before reading another window.
5. After `uploadComplete`, the Composer gets an `uploaded_file` DTO whose path holds the attachment
   ID instead of a Host path.

If the channel drops mid-upload, the Browser repeats `uploadStart` with both IDs unchanged
once the channel is ready. For the same Pane, attempt and file metadata the Daemon returns
`uploadOffset` in the receipt for a nonempty staged prefix. Without this field (older Daemon,
lost staging or completed upload), the Browser starts at zero. The Daemon returns the
existing descriptor for an attachment already stored with the same
size and SHA-256, so even an `uploadComplete` whose answer was lost stores the file once. The
upload fails after a third dropped attempt. A step the Host refused and a cancellation by the user
are not retried.

A draft Pane sends the same commands over its work connection, which has no durable receipt. The
Server passes Host upload chunks through without storing them. The encrypted
[personal draft](personal-drafts.md) copy has a separate lifetime. When the user cancels, the Browser stops and the
draft is left as it is. A cancelled upload can leave a partial file until the Pane closes or
the Daemon restarts.

**Host storage.** The uploads root is `~/.stoa/uploads`; a development Daemon uses
`<root>/uploads`. On Unix, directories under it are 0700 and files 0600.

- `uploadStart` checks the SHA-256 format and that the Pane is an Agent runtime or an open work
  Pane. For a new attempt it creates `.staging/<attachment ID>-<attempt ID>.part`
  and deletes the previous attempt’s file for the same attachment ID.
- `uploadChunk` checks the attempt, offset and declared size, and appends in order; anything out of
  line is refused.
- `uploadComplete` checks the size and SHA-256 and deletes the partial file if either fails. On
  success it moves the file to `<local YYYY-MM-DD>/<attachment ID>/<stored name>` and records the
  Pane as its owner in SQLite. If the same ID, size and hash already exist, it returns the existing
  descriptor; otherwise a conflicting ID is refused.
- The MIME type is checked against the content. A PNG, JPEG, GIF or WebP signature sets that type.
  A file declared as one of those four, or with an empty MIME type, but without a matching
  signature becomes `application/octet-stream`. Anything else keeps its declared type.
- The stored name is the original file name made usable on every Host filesystem: path separators,
  control characters and `<>:"|?*` become `_`, trailing dots and spaces are removed, names Windows
  reserves for devices (`CON`, `NUL`, `COM1` and so on, even with an extension) get a leading `_`,
  and names over 150 bytes are cut, keeping the extension. If nothing is left, the name is
  `upload`. The original name is kept separately as metadata.

**Prompt delivery.** For each `uploaded_file` in a `send`, the Daemon checks that the current Pane
owns the attachment and that the stored file is a regular file (not a symlink) at an absolute path
with the size and SHA-256 recorded at upload. Only then does it replace the DTO's path with the
verified Host path and pass it to the Agent runtime. The agent gets the absolute paths on lines
after the message text, as if they were pasted into the terminal CLI, and images as image blocks
([Sent images and uploaded files](agent-pane.md#sent-images-and-uploaded-files)). A missing or changed
file refuses the send and asks the user to attach it again.

**Sent images.** The Composer puts pasted or chosen images in the `send` as base64. An image the
agent receives stays in that agent's native record, and the Pane draws images from that record
([Sent images and uploaded files](agent-pane.md#sent-images-and-uploaded-files)).

- When an image's format is not one the provider accepts (such as a phone's HEIC photo), the
  Composer converts it on the device to JPEG (WebP if it has transparency) as it is attached. The
  runtime announces accepted formats in the provider information (`imageMimeTypes`). HEIC and HEIF
  that the browser cannot decode are decoded with libheif WASM, loaded only then. Sending waits
  for conversion, and an image that cannot be converted must be removed before sending.
- A user message (`user_message`) carries the format and order of the images sent (`images`), not
  their bytes. An image the agent did not read is `omitted` and shows as "Image the agent did not
  read".
- A thumbnail opens a download session by passing `attachmentDownload` the message ID and the
  image's position among those the agent read (`{messageId, index}`). The Daemon reads the bytes
  from the native record with the Agent Host's `messageImage` (Claude: the transcript's image
  block; Codex: the user `response_item` in the thread's rollout files, where a rewound thread
  continues in a new file; Antigravity: the `media` files of the session `transcript.jsonl`'s
  `USER_INPUT`). The session keeps no copy: it rereads on every request and sends the bytes
  through the [file download](file-downloads.md) path only when they equal the bytes first read.
  A session is opened once per Agent connection.
- The Daemon does not store sent images. The prompt the agent receives is unchanged.

**Lifetime.** An attachment is owned by the Pane that uploaded it. A draft keeps that ownership
when its first send turns it into a Root Agent with the same Pane ID. Uploaded files, their records
and ownership are never deleted; they survive closing the Pane, so a Pane restored from recently
closed items can send them again. Closing a Pane deletes staging files of unfinished uploads and
the Pane's Agent Host session, receipts, runtime preference and draft receipt. Session content a
provider keeps itself is not deleted. When the Daemon starts it empties `.staging/`; unfinished
uploads are not recovered. A Subagent projection Pane has no Composer and makes no attachments.
