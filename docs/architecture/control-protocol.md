# Control protocol and shared state sync

Several clients watch and change one shared work state in real time. This document defines who is
authoritative for shared state, how persistent changes are ordered and delivered, and the Daemon
control channel. Terminal bytes follow [Terminal](terminal.md), Agent events and commands follow
[Agent transport and recovery](agent-transport.md), and authentication follows
[authentication](authentication.md).

## Sealed Host messages

The Daemon's `Hello` carries no hostname.

A device sends its Host requests to `POST /api/daemons/{id}/rpc`. The Server checks the kind, the
request ID, any Pane ID the request needs and the device's access, and attaches the group and device
IDs when it forwards the request to the Daemon. Both ends compare the request ID inside and outside
the seal. Terminal commands and directories, the Host agent list, Agent background tasks and
Assistant events travel as `SealedRuntime`. The Pane content the Server stores (paths included) and
the recovery cwd are sealed too (`pane.content`, `pane.recoveryCwd`).

`KeyRecipients` carries removal revisions and their history, and `KeyResetCompleted` announces an
approved reset. Maintenance progress details are sealed as `maintenance.detail` before the Server
stores them. The Daemon resends a progress report until the Server confirms its report ID, and the
Server checks the active key generation and stores the report in one transaction
([end-to-end encryption](e2e.md)).

## Authority and state scopes

- The Server is authoritative for Workspaces, Tabs, Panes (layout, content kind, run binding
  metadata), Host records and the order of shared changes.
- The Host (Daemon, Agent Host, Terminal Host) is authoritative for provider session contents, agent
  processes and streams, PTYs and their output, real working directories and run state. The runtime
  state the Server passes on is a mirror of what the Daemon reported, not the source.

| Scope | Contents | Where |
| --- | --- | --- |
| Shared, persistent | Creation, names and order of Workspaces, Tabs and Panes; layout and split ratios; Pane content (kind, provider, Root Agent session ID, a Subagent's parent and opaque child ID, a work Pane's cwd and target); Host names | Central SQLite, change batches |
| Shared identity | AI and manual titles and descriptions of Workspaces, Tabs and Panes | Central SQLite, `/api/identities` ([AI identity](ai-identity.md)) |
| Shared runtime | Host connection and sleep state; Agent turn state, waiting questions, completion read state and the outgoing Host's replacement information (`hostUpdate`); Terminal foreground commands; the Host agent list | Server memory (completion and read state in SQLite), runtime messages |
| Host authority | Provider session conversations, Agent Host state, PTYs and output, real working directories, attachment bytes | Host |
| Client, persistent | Selected Workspace, last Tab per Workspace, Pane selection per Tab, sidebar width, display and Terminal settings (theme, Terminal theme, Terminal font family and size, where web links open), client ID, mutation outbox, Agent Pane drafts in the draft store and unsent attachments in IndexedDB | Browser storage |
| Window-local | Keyboard focus, scroll, selection, open menus and dialogs, computed Pane pixel sizes | Memory |
| Device-local | Authentication cookie, Push token and OS permission, which fonts are actually available | Device |

- The central SQLite and the relays store no prompts, agent replies, tool output, Terminal bytes or
  scrollback. Exceptions are encrypted [personal drafts](personal-drafts.md) and bounded previews kept for notifications
  ([Agent status and notifications](agent-status-notifications.md)).
- [Personal draft sync](personal-drafts.md) copies encrypted drafts and attachments to the person's
  other paired devices. The local queue and upload progress stay in the browser. Every client can send requests to the same Agent
  Pane.
- Display and Terminal settings are kept per device (`stoa.deviceSettings`) and never sent to the
  Server.
- The selection is saved as a `stoa.navigation.v1` snapshot and restored only for IDs that still
  exist in the bootstrap projection. A missing Workspace falls back to the index's first Workspace,
  and a Tab to the remembered Tab or the first one. Deep links and notification targets win over the
  saved selection. Keyboard focus is never moved automatically.

## Transport

- The Web sends persistent changes with `POST /api/mutations`. HTTP keeps cookies, the exact Origin
  check, typed responses and idempotent retries simple.
- Changes the Server committed and runtime state arrive on the client WebSocket `/ws/client`. The
  only client messages `/ws/client` accepts are `hello` and `ping`.
- The Daemon exchanges run commands and state on the `/ws/daemon/{daemonId}` control WebSocket. The
  Server never forwards a client mutation as it is: it validates persistent state and access, then
  turns it into an explicit Daemon command.
- Structural changes the Daemon starts go through an HTTP API authenticated with the Daemon
  credential and apply through the same mutation path. The client ID is then the Daemon ID and the
  mutation ID the Daemon's operation ID.

| Daemon API | Mutation |
| --- | --- |
| `GET /api/daemons/{id}/layout` | Read only (this Daemon's Workspaces, Tabs, Panes and titles) |
| `GET /api/daemons/{id}/panes/{paneId}/content` | Read only (a Pane's stored content, checked before a provider session is allocated) |
| `GET /api/daemons/{id}/panes/{paneId}/tag-origin` | Read only (the original Pane ID a restored Pane's equality tags use) |
| `POST /api/daemons/{id}/agent-panes` | `tabConvertTerminalToRootAgent` |
| `POST /api/daemons/{id}/agent-panes/open` | `daemonOpenRootAgentPane` |
| `POST /api/daemons/{id}/agent-panes/{paneId}/session` | `tabBindRootAgentSession` |
| `POST /api/daemons/{id}/agent-panes/{paneId}/notifications` | None (sets the Pane's notification mode) |
| `POST /api/daemons/{id}/panes/{paneId}/close` | `tabClosePane` |
| `GET /api/daemons/{id}/closed-items` | Read only (this Host's closed items and each one's Root Agent sessions) |
| `POST /api/daemons/{id}/closed-items/{itemId}/restore` | `closedItemRestore` |
| `POST /api/daemons/{id}/subagent-projections` | `tabAddSubagentProjection` |
| `POST /api/daemons/{id}/agent-forks` | `tabAddRootAgentFork` |
| `POST /api/daemons/{id}/git-panes` | `tabConvertTerminalToGit` |
| `POST /api/daemons/{id}/session-picker-panes` | Turns a Terminal into an agent draft whose source is itself (a session list or an agent that is starting) |

A Daemon API that opens a Pane does not open another when a Pane showing the same native session
already exists on that Host; it returns that Pane.

## Hello and versions

Every control WebSocket must send Hello as its first message within 10 seconds of connecting. A
second Hello is an error.

- Hello carries the range of protocol majors it supports, `versions { minimum, maximum }`. The Server
  supports exactly `PROTOCOL_MAJOR` (4) and closes the connection when that is outside the range, so
  raising the major locks out older Web builds and Daemons. Raise the major only for a breaking wire
  change, which includes a change to what the Web seals or how: only a new major stops the Webs
  already loaded ([Web protocol marker](#web-protocol-marker)).
- Additive fields do not raise the major. Both Rust and the generated validators accept unknown
  fields.
- An unknown message type is a parse error that closes the connection, and the Web reconnects when a
  message fails its validator. So a message type added later is sent only after the peer
  advertised a capability for it.
- Client Hello carries `clientId`, `versions`, `capabilities` and `resumeAfter`, the last sequence it
  applied. Server Welcome carries `protocolMajor`, the current `sequence` and the oldest replayable
  `oldestReplaySequence`.
- Daemon Hello carries the `daemonId` matching the path, `versions`, its loopback listeners as
  `capabilities`, its platform, the Daemon version and the Hosts it observes. The Server ignores
  capability names it does not know. The Server's Welcome carries `protocolMajor`,
  `heartbeatIntervalMs` (15000) and `capabilities`. Sealed RPCs go through `SealedHostRpc` and
  `SealedHostRpcResult`.

Web Hello and Server Welcome carry no capability. Every Web client receives these runtime messages:

- `agentStatus`, `agentStatuses` and `hostJobsSummary`, the latter two also right after Welcome.
- `identitiesChanged` ([identity change signal](#identity-change-signal)).
- `hostKeysChanged {daemonId}` for a Host it may use whose generations, envelopes, rotation, reset
  or pairing results changed.
- `pendingInstallsChanged`, only on remembered devices: with the `daemonId` of a Host it may use
  when a relink request for it appears, is handled or expires; without one for a new Host waiting
  for approval. The Web rereads the list on it, on each Welcome, and when the page shows or comes
  online.
- `versionsChanged {daemonId}` when what `/api/versions` reports changes ([version notices](version-notices.md)).

| Capability | Sent in | Effect |
| --- | --- | --- |
| `terminalLoopback:<port>`, `agentLoopbackV1:<port>` | Daemon Hello | Opens a local direct route ([Terminal](terminal.md), [Agent transport](agent-transport.md)) |

The Server adds the asking device's `language` to every `SealedHostRpc` and Agent relay `attach`
([languages](languages.md)). `POST /api/daemons/{id}/sealed` takes an array of replacements and
applies all or none ([reseal](e2e.md#rotation)).

When Host registration changes, upgrade the Server before the Daemon. A Daemon's install request
carries the hostname the approving device will see, and the Server keeps it in the install session
only until the request is handled. The wire `name` stays the string the native Host picker and the
install status response read. The Server ignores unknown fields in the install request. The install
CLI requires `userCode` and `verificationUrl` in every response, so they are included even for a new
Host that registers at once (`open`, or the Server's first Host); there is nothing to approve, and the
CLI gets its credential on the first poll. Under `approval`, the Server's first Host sends the
optional `setupCode` field; without it the Server answers the error code `setup_code_required`, whose
message tells a Daemon from before setup codes to update and install again
([setup code](authentication.md#setup-code)). Any other new Host waits, like a relink, until a
remembered device approves it from the link its install printed. Such a request must carry the
hostname and the link's `verifier`; without either the Server answers `host_approval_unsupported`
([authentication](authentication.md#daemon-registration)). The approval pairs the approving device
([approving a new Host](e2e.md#approving-a-new-host)): the approve request carries `redeemProof`
and `inviteId`, and the approved poll carries `pairing`. An install that waited for approval and
gets no `pairing` stops and says to update the Server. A relink's approve request has no body.

The Web remembers the Hosts whose profile or Workspaces it could not open during bootstrap, such
as a Host paired a moment ago that is listed before its key arrives. Once that Host's keys are in
sync, it reads its name, Workspaces and identities from a new bootstrap. It recovers the same way
when a rotation brings a new generation's key while the key state was already ready.

Host status messages (`daemonStatus`) do not advance the sequence a bootstrap is compared by, so a
status that arrives while a bootstrap is being read is applied again to that bootstrap's result.

Change batches, Host status and the attention events behind Agent notifications flow the same way
([Agent status and notifications](agent-status-notifications.md)). Each side announces only names
the other reads and ignores names it does not know.

The Server and the Daemon write capability names only through the constants in
`crates/protocol/src/capabilities.rs`. A peer compares the strings exactly, so a changed value
silently turns the feature off against older peers; a test pins each constant to its wire string.

## Web protocol marker

The Server puts `PROTOCOL_MAJOR` in every HTTP response's `X-Stoa-Protocol` header, and the Web marks
its protected requests with the major it was built with. A Web loaded before a deployment therefore
keeps working against the new Server as long as the major is the same; only raising the major stops
it. Releases within a major stay compatible with the Webs already loaded, as they do with older
Daemons ([Hello and versions](#hello-and-versions)).

| Transport | Protocol marker on the request |
| --- | --- |
| The Web's `POST`, `PUT` and `DELETE` API fetches, guest writes included | `X-Stoa-Protocol` header |
| WebSockets `/ws/agents`, `/ws/terminals`, `/ws/shares/{id}/agents` | `?protocol=<major>` |
| `/ws/client`, Daemon–Server APIs and sockets, EventSource, downloads, page navigation, `GET` APIs, job webhooks | Not checked |
| Loopback, WebRTC, native IPC and the Desktop Agent carrier | Not checked |

When a protected route has no marker or a different one, the Server refuses with HTTP 409
`reload_required` before the handler, the body extractor or the WebSocket upgrade. The Web does not
resend such a request automatically. The OTLP relay has its own [telemetry marker](../operations/telemetry.md)
([protocol marker](e2e.md#protocol-marker)).

## Mutations

```json
{
  "clientId": "019...",
  "mutationId": "019...",
  "preconditions": [
    { "aggregate": { "type": "tab", "id": "019..." }, "expectedRevision": 7 }
  ],
  "command": {
    "type": "tabSplitPane",
    "tabId": "019...",
    "paneId": "019...",
    "newPaneId": "019...",
    "axis": "horizontal",
    "ratio": 5000,
    "content": {
      "structure": { "type": "terminal" },
      "sealed": null,
      "sessionTag": null,
      "subagentTag": null
    }
  }
}
```

- The Web opens and seals names and contents; what it sends is a `StoredMutationRequest`, whose
  names are optional sealed values and whose Pane contents are `StoredPaneContent` (plaintext
  structure, sealed content and equality tags).
- The client-made `mutationId` is the idempotency key and the response correlation ID. The client
  also makes new entity IDs as UUIDv7, which supports optimistic UI and safe retries.
- A command that changes several existing aggregates puts each expected revision in
  `preconditions`. A new aggregate has no precondition, and its ID must be unused inside the
  transaction. Nothing is committed partially.
- The Server takes the writer lock with `BEGIN IMMEDIATE` before reading preconditions, because a
  deferred transaction's read-to-write upgrade can fail with `SQLITE_BUSY_SNAPSHOT` regardless of the
  busy timeout.
- The receipt is `applied { sequence, revisions }`, `duplicate` (the original result of the same
  mutation ID) or `conflict { conflicts: [{ aggregate, expected, actual }] }`. A conflict is stored
  too, so a retry with the same ID gets the same conflict. A validation failure or a missing target
  answers HTTP 4xx `{ code, message }`. The Server never makes the schema's `rejected` receipt.
- A request the Host could not handle (offline, waiting limit exceeded, disconnected, timed out, or a
  path the Host refused) answers 409 `conflict`, both for mutations and for Host APIs (Git queries,
  new Pane paths, Host agents, maintenance); a malformed request answers 400 `invalid_request`. The
  message is shown to the person as it is. File downloads use their own statuses for the download
  manager ([file downloads](file-downloads.md)).
- A request that waits for the Daemon's answer goes only to the current control connection once it
  is Ready. Only the requesting device can open the answer to a sealed Host request (Host agent
  settings included); the Host agent list itself arrives in the Daemon's sealed `runtime.hostAgents`
  report.
- The Server never merges conflicts automatically. The client reevaluates the person's intent on the
  latest projection.
- Receipts are kept for 30 days.

## Change batches

- Each successful transaction gets one monotonically increasing global sequence, and all of its
  aggregate changes go out as one `ChangeBatch { sequence, mutationId?, changes }`.
- A change either replaces a whole aggregate, `replace { aggregate, revision, value }`, or deletes
  it, `delete { aggregate, revision }`. Fine-grained domain events are not replayed from a permanent
  ledger. SQLite's current state is authoritative, and the change log is a bounded log for cursor
  recovery: it keeps the latest 10,000 batches, and only those from the last 7 days.
- The aggregate kinds are `workspaceIndex`, `daemon`, `workspace` and `tab`. A Pane is an entity
  inside its Tab and has no revision of its own.
- A batch holds one change per aggregate. Revisions only increase, but one transaction can raise one
  by 2 or more (closing a Root Agent that has projections, for example). A delete change carries the
  revision after the last one.
- The client ignores sequences it already applied, and moves its cursor only after applying every
  change of a batch. If a batch is not the next sequence it expects, it stops applying, fetches the
  bootstrap again and reconnects.
- Agent content and Terminal output never enter the change log.

## Bootstrap and replay

1. The client fetches a snapshot with `GET /api/bootstrap`. `BootstrapSnapshot` holds the base
   `sequence`, `workspaceIndex`, `daemons`, `workspaces`, `tabs` and runtime state (`agentStatuses`,
   `hostJobs`, and the sealed `sealedRuntime`). The Web opens `sealedRuntime` to fill
   `terminalCommands`, `terminalDirectories` and `hostAgents`.
2. Hello sends the snapshot's sequence as `resumeAfter`.
3. After Welcome, the Server sends Agent states and Host job summaries, then replays from the batch after `resumeAfter`. If `resumeAfter + 1` is older than the oldest
   kept sequence, it sends `snapshotRequired`. Replay sends at most 1,000 batches at a time; a gap
   beyond that recovers through a snapshot.
4. Live batches follow on the same connection. When a slow socket overflows the broadcast buffer
   (512 messages), the Server closes it, since a missed key notice cannot be replayed; the client
   reconnects and resumes from its sequence.

A snapshot reads its base sequence before its contents. Replay applies again whatever committed in
between, and since replace and delete are idempotent the result is the same.

### Host key state notices

After a change commits, `hostKeysChanged` sends only the Daemon ID to the devices allowed that Host.
Each connection rechecks its grants on the notice; one whose Hosts changed, which may be the
Host it can no longer see, gets `snapshotRequired` instead. The Web reads the key state on its first projection, on that Host's notice and when control
reconnects. The registration screen connects to the same control endpoint only until the invitation
is confirmed. Durable registration and notification-key deliveries run while work remains, and after
a transient request failure retry with exponential backoff of at most 30 seconds.

## Client confirmation and retries

- After receiving a receipt, the Web keeps the change pending until that sequence is reflected in its
  local projection. Meanwhile it sends `ping {afterSequence}` with its current sequence; the Server
  answers on the same ordered socket with every newer batch (or `snapshotRequired`) before the
  `pong`. If the sequence is still missing once the `pong` arrives, or there is no connection to
  ask, the Web fetches the bootstrap; the connection stays. Bootstraps needed at the same time merge into one, but if a fetch in flight may have started before
  the commit, it fetches again when that one ends.
- Welcome alone does not mark the client as synced. It is online only once it has caught up to the
  Welcome's `sequence`, which it confirms the same way, however long the replay takes.
- The Web sends an application `ping` every 15 seconds and reconnects when no `pong` with the same
  nonce comes within 10 seconds. The reconnect delay grows from 500 ms to 10 seconds. A window gaining
  focus, becoming visible again or regaining the network sends a ping, and on an online connection
  the ping carries the current sequence. The Server rechecks the device's access and answers `pong`
  when nothing changed, or the kept batches the client missed. An access change, a gap beyond replay
  or a lost message recovers through a full snapshot. A connection that was not synced yet fetches the
  bootstrap when the window comes back, and a dropped connection resets its accumulated delay and
  opens at once. Android stops the connection and its timers while the document is hidden or the
  native app is inactive, and reconnects once when both are back. For 30 seconds after coming back,
  an attempt that has not opened within 2.5 seconds is dropped and retried at once, unless the
  browser estimates the network as slower than `4g`. An attempt that opened and waits for Welcome
  keeps the 10-second limit. Reports of being offline do not stop the retries, and an `online` event
  skips the remaining delay and reconnects at once. The Server follows the session as
  [authentication](authentication.md) describes, sending `snapshotRequired` when the device's Hosts
  or person change, and sends a WebSocket Ping every 60 seconds for proxies.
- A mutation not yet sent, or whose result is unknown, stays under the same ID in the localStorage
  outbox (`stoa:pending-mutations:v1`, the latest 100). It is resent when the connection comes online,
  after any other mutation reaches the Server, and when a 429 or 503's `Retry-After` says; never
  on a clock of the Web's own. That time is kept with the outbox entry, so every window and a
  reloaded page wait for it too, and a person repeating the action waits as well.
  A target hidden by a missing Host key waits until the Host is ready.
  For a close, background replay only checks for a receipt. Without an applied close the person
  must close again so the Web checks running work and saves edits again. Workspace closes include
  each Tab's revision so a concurrent split also causes a conflict.
- The same user action (the same command apart from the IDs to be created) merges into one request,
  and changes to the same aggregate are sent in order.
- ID-based create, split, close and delete, and opening a work Pane, set their preconditions from the
  latest revision when first sent. On a conflict they resend once from the latest state with a new
  mutation ID. Closing a target that is already gone counts as done. Changes that would overwrite a
  newer value, such as names, order and layout, are never reapplied automatically.
- Network errors, timeouts, 408, 429 and 5xx keep the same ID. Any other HTTP failure removes the
  mutation from the outbox and processing continues with the independent requests behind it.
- The macOS Desktop's native control carrier follows [connection recovery](../operations/connection-recovery.md).

## Structural commands

| Target | `command.type` |
| --- | --- |
| Workspace | `workspaceCreate`, `workspaceRename`, `workspaceReorder`, `workspaceDelete` |
| Tab | `tabCreate`, `tabRename`, `tabReorder`, `tabDelete`, `tabResizeSplit`, `tabMovePane`, `tabMovePaneToNewTab`, `tabMoveToWorkspace`, `tabMoveToNewWorkspace` |
| Pane | `tabSplitPane`, `tabClosePane`, `tabOpenWorkPane`, `tabReplaceRootAgentWithDraft` |
| Conversion and control (Daemon API) | `tabConvertTerminalToRootAgent`, `tabBindRootAgentSession`, `tabAddSubagentProjection`, `tabAddRootAgentFork`, `daemonOpenRootAgentPane`, `tabConvertTerminalToGit` |
| Restore | `closedItemRestore` ([recently closed items](closed-items.md)) |

- `workspaceCreate` creates the Host's Workspace and its first Terminal Tab and Pane in one
  transaction. No command changes a Workspace's `daemonId`. `workspaceReorder` changes the single
  `WorkspaceIndex` aggregate.
- `tabResizeSplit` replaces the Tab's whole layout; rearranging Panes within a Tab uses it too.
  `tabMovePane` and `tabMovePaneToNewTab` move a Pane to another Tab of the same Workspace.
- `tabMoveToWorkspace` moves a Tab to a position among the Tabs of another Workspace on the same
  Host, and `tabMoveToNewWorkspace` moves one of several Tabs into a new Workspace placed last.
  The Web sends the source and destination Workspace (or `WorkspaceIndex`) and the Tab as
  preconditions. Runs are untouched. A Workspace left without Tabs is deleted with its index entry
  in the same transaction, without a closed item.
- `tabClosePane` on the last Pane deletes the Tab in the same transaction, and if it was the
  Workspace's last Tab, the Workspace and its index entry too. Closing a Root Agent also deletes the
  projections in the same Tab whose parent it is. An explicit close keeps the minimum needed to
  restore it ([recently closed items](closed-items.md)); the close commands carry its sealed summary
  and recovery contexts.
- After a transaction that deletes Panes, the Server sends `CloseTerminal` for Terminals and
  `CloseAgent` for Agents, projections and work Panes. If the Daemon is offline nothing is queued;
  the next connection's reconcile closes the runtimes left over. Sessions the provider kept on the
  Host are never deleted.
- In the Web, `tabCreate` and `tabSplitPane` choose what the new Pane opens from the same values
  (`PaneCreateContent`): `terminal` when omitted, `git`, `hostPreview { url }` or
  `agentDraft { provider }`. What goes on the wire is the stored content made from that choice. Only when opening a Terminal
  does the Server wait, up to 6 seconds, for the Daemon's answer to `EnsureStoredTerminal` before
  publishing the Pane, because when the Web's Terminal relay is open its `attach` can overtake the
  control command. The starting directory comes from `tabCreate`'s `sourcePaneId` or from the Pane
  being split.
- A `tabCreate` for anything but a Terminal needs a `sourcePaneId` naming an existing Pane on the same
  Host; a split uses its `paneId` as the starting Pane. Before the mutation, the Web prepares the
  first or split Pane's content with the Host's sealed `preparePane` RPC and sends the answer as the
  mutation's stored `content`. The working directory of Git and agent drafts follows the starting
  Pane's context, and Git opens the root of the repository containing it. If preparing fails, no
  Pane is created.
- `agentDraft.provider` is an Agent runtime provider ID (`^[a-z][a-z0-9-]*$`, at most 64 bytes).
  Whether the Host has that agent is the Host's call.
- `tabOpenWorkPane` puts a work Pane opened from an Agent Pane (file, file explorer or draft) beside
  `besidePaneId`, or a draft in a new Workspace or Tab. It stores only the source Pane ID, provider,
  cwd and target, and leaves the source's runtime unchanged. The target is at most 16 MiB before
  sealing. When a draft's first send creates a session, the same Pane ID becomes a Root Agent through
  `tabConvertTerminalToRootAgent` ([Agent Pane](agent-pane.md)).
- `tabReplaceRootAgentWithDraft` is sent by the agent's `/clear`. It puts a draft work Pane, with a
  new Pane ID, in the Root Agent Pane's place, keeping the split axis and ratio. The Root Agent and
  its projections close as `tabClosePane` closes them and stay in recently closed items. The draft's
  first send creates a new session.
- `tabConvertTerminalToRootAgent` converts only a Terminal or a draft work Pane. If the same provider
  session is already open on the same Host, it returns that Pane ID without a mutation. When it
  converts, the Server closes the Terminal's PTY.
- `tabBindRootAgentSession` only replaces a `stoa-pending:` ID with the native ID. It refuses when the
  same session is in another Pane.
- `tabAddSubagentProjection` creates a projection beside the Root Agent Pane. If the same Tab already
  has one for the same parent and subagent, it returns that Pane ID.
- `tabAddRootAgentFork` creates a Root Agent Pane of the session copied from the Root Agent's native
  session, beside the source or, with `newWorkspaceId` and `newTabId`, in a new `Fork` Workspace and
  Tab on the same Host. It takes only a native ID of the source's provider. If the same session is
  already open on the same Host, the Daemon API returns that Pane ID without a mutation.
- `daemonOpenRootAgentPane` creates a new Root Agent Pane where the Daemon asks: in a new Workspace
  (optionally with a `name`), in a new Tab of an existing Workspace, beside or below an existing Pane,
  or inside an existing Tab. The target Workspace, Tab or Pane must belong to the same Daemon.
- `POST /api/daemons/{id}/panes/{paneId}/close` applies `tabClosePane` to a Pane the same Daemon owns
  and runs the `CloseTerminal` or `CloseAgent` runtime effect.

## Daemon control

- A Daemon's connection state is `reconnecting` (before Ready), `online` or `offline`. It becomes
  `offline` after a 15-second grace period following a disconnect. The meaning and UI of each state
  follow [Daemon](daemon.md).
- The Daemon sends `Heartbeat` at the Welcome's interval (15 seconds), and the Server drops the
  connection after 45 seconds without one.
- Right after the connection opens, the Server sends
  `ReconcileStoredState { terminals, terminalContexts, agents, inventorySequence }`. Terminal recovery
  directories and Agent Pane contents are sealed. `inventorySequence` is the latest global sequence
  before the lists were read. The Daemon closes runtimes not in the lists and then sends `Ready`. It
  closes nothing when the database is older than one it saw, or when the lists name none of the runs
  it knows ([reconcile guard](daemon.md#reconcile-protection)). Close and reconcile commands are delivered
  even before Ready; every other command goes only to a Ready Daemon.

| Server → Daemon | Daemon → Server | Notes |
| --- | --- | --- |
| `EnsureStoredTerminal` | `TerminalReady` / `TerminalError` | Waits 6 seconds before publishing a new Terminal Pane |
| `CloseTerminal`, `CloseAgent` | | No answer |
| `SealedHostRpc` | `SealedHostRpcResult` | Host agents, Codex and jobs; conversation search and the Assistant; Git; preview addresses; Terminal WebRTC; preparing new Panes; closed items' working directories |
| `AuthorizeTerminalRoute` | | Local route ticket ([Terminal](terminal.md)) |
| `AuthorizeAgentRoute` | `AgentRouteAuthorized` | 3 seconds ([Agent transport](agent-transport.md)) |
| `OpenFileDownload` | A download socket per request | [File downloads](file-downloads.md) |
| `StartMaintenance` | `MaintenanceProgress` (confirmed by `MaintenanceProgressReceived`) | [Daemon](daemon.md) |
| `ForceMoveAgentPane` | `ForceMoveAgentPaneResult` | 30 seconds, `POST /api/daemons/{id}/agent-panes/{paneId}/move-host` |
| `JobHook` | `JobHookResult` | 15 seconds; relays the stateless `POST /api/hooks/{daemonId}/{hookId}` ([Host jobs](jobs.md)) |
| `PreviewState` | `PreviewStateResult` | The preview gateway's sign-in cookies and removing a Pane's address ([Host web preview](host-preview.md)) |
| `KeyRecipients`, `PairHello`, `HostDelivery`, `StartKeyReset`, `KeyResetCompleted`, `ShareKeyEnded` | `PairAccept` / `PairRejected`, `HostDeliveryHandled`, `ShareKeyEndedAck`, `KeysMissing` | Keys, pairing and sealed deliveries ([end-to-end encryption](e2e.md)) |
| `TerminalAttachmentEnded` | | Releases a Server relay attachment whose browser transport is gone |

Requests with an answer are matched by Daemon ID and request ID, and only the answer of the Daemon
that received the request counts. The Daemon answers only on the control connection that brought the
request, so when that connection drops, pending requests fail at once instead of waiting for their
time limit (an HTTP request then answers 409 `conflict`). Download sockets open separately from
control and do not follow this rule.

The Daemon also sends `Ready { protocolMajor, recoveryPending }`, `PowerState`, `HostVersions`,
`SealedRuntime`, `HostJobsSummary` and `ConversationPaneRequest` (the Assistant sent the person's
message to a Pane, which makes that person the Pane's requester for notifications). Telemetry never
goes over the control connection. The Daemon and the Agent Host send their OpenTelemetry export with
the Daemon credential to `POST /api/daemons/{daemon_id}/otlp/v1/{traces|logs|metrics}`, and the
Server relays it to the collector without reading or storing the body
([telemetry](../operations/telemetry.md)).

## Terminal foreground commands

The sidebar shows the name of the executable a Terminal Pane runs in the foreground instead of the
shell. Arguments, environment variables and output are never sent.

- The Terminal Host answers with the name only when the PTY's foreground process group (`tcgetpgrp`)
  differs from the shell's. It reads it from `/proc/<pid>/comm` on Linux and `proc_name` on macOS,
  removes control characters and truncates it to 64 characters. Windows ConPTY has no process groups,
  so it reports nothing.
- The Daemon polls every 2 seconds. A connection's first result is sent even when empty, replacing
  the previous connection's values; after that only a changed full set is sent.
- The Daemon sends the list as a sealed `runtime.terminalCommands` report. The Server keeps each
  Daemon's last report in memory, sends it to the clients that may access that Host and includes it
  in the bootstrap. The Web opens it, replaces the Daemon's whole list and shows it only on Terminal
  Panes.

## Terminal directories

A Terminal Pane's default title ([AI identity](ai-identity.md#web)) comes from the shell's current
directory.

- Every 2 seconds the Daemon asks the Terminal Host's recovery context for the current directories of
  the connected and checkpointed Terminals (Linux `/proc/<pid>/cwd`, macOS `proc_pidinfo`, the
  starting directory on Windows). The home directory is replaced by `~`, as a shell prompt does. The
  first result is sent even when empty, after that only a changed full set. A round that cannot read
  them keeps the previous report.
- The Daemon sends them, sealed like the foreground commands, as a `runtime.terminalDirectories`
  report, and the Server likewise passes on the last report and includes it in the bootstrap.

## Host agents

The Daemon's Agent runtime provider registry decides which agents a Host can run and how they are
set up ([Agent Pane](agent-pane.md#host-agents)). This flow carries its results and sends settings
actions back.

- The Daemon sends `runtime.hostAgents` once the Agent Host is ready. The list has the registry
  order, whether each agent is available, the settings of the person's ACP agents and lookup errors.
- The Web asks with the sealed `rpc.hostAgents` for `refresh`, `setEnabled`, `addCustom` and
  `remove`. The Daemon returns a sealed result to the requesting device and sends the changed list to
  the other devices as a sealed runtime report.
- The Server uses the latest ciphertext for connections and the bootstrap. The Web opens it with the
  Host key for menus and settings.
- The new Pane menu shows, in order, only the agents that are `enabled` and `available` on the
  Workspace's Host. Without a report, no agent can be chosen.

## Identity change signal

Titles and descriptions (identities) of Workspaces, Tabs and Panes are outside change batches. The
Server announces only that something changed, not the values.

- After saving an AI result, a manual title change, an Agent or Git conversion, or restoring a closed
  item commits, the Server sends `IdentitiesChanged` to every client.
- It has no payload, sequence or replay. The Web rereads `/api/identities` on each signal and each
  Welcome to catch changes made while it was disconnected. A read after a signal starts after the
  commit, so it never overwrites with an older value.
- The Web also reads once when the page loads. The details follow [AI identity](ai-identity.md).
