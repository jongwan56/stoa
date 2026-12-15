# Agent status and notifications

**The Agent Host decides when to notify and what to say.** Its attention (finished, new response,
error, permission request) sets the moment and the preview, and the Agent Host clears it when the
person checks the Agent. **Stoa delivers.** The notification outbox, per-person Push and Desktop
delivery, recall and read state across devices belong to Stoa. How agents are read and drawn is in
[Agent Pane](agent-pane.md); the transport is in [Agent transport and recovery](agent-transport.md).

The Daemon opens the sealed Host, Workspace, Tab and Pane display names to build each
notification's title, body and location. The Server passes the resulting sealed notice to Web and
Desktop, and to Android Push as an envelope sealed to the installation's public key.

## Status source

An Agent's run state comes from the Daemon's global Agent relay events, not from any Web Pane
connection. The Server watches `statusSnapshot`, `turnState` and `snapshot`. It keeps the running
state in the Hub's memory and stores the outcomes that must survive until someone checks them
(done, failed, interrupted) in `agent_outcomes`.

- Within one epoch only a higher sequence changes the state. Receiving the same completion again
  sends no second notification.
- A new turn reporting `running` clears the previous outcome. `idle` and `recovering` keep the last
  outcome and its read state. A turn that ended while the relay was down records its outcome the
  same way when it arrives.
- An ACP prompt turn's ID is built from the Thin Agent Host child process and the ACP request ID, so
  live and replayed events agree.
- After a Server restart, outcomes come back from SQLite. A reconnecting Daemon sends every
  runtime's `statusSnapshot`, so run state returns without any open Pane connection
  ([reconnect](agent-transport.md#reconnection-and-restart)).
- The Daemon and the Server store the time the Agent Host ended the turn (`completedAt`, Unix
  milliseconds) with the outcome. A reconnect replays the original time on the sealed relay's
  [global status snapshot](e2e.md). This fills a missing time for the same outcome and preserves
  a time already recorded. For
  pending questions and permission requests the Daemon takes the earliest request time. It reports
  them in `statusSnapshot` when the pending state or time changes and when the relay reconnects,
  and the Server sets the Pane's `pendingQuestion` and `pendingQuestionSince`.
- Clients get Pane status from bootstrap and the global WebSocket's `agentStatuses` snapshot, then
  `agentStatus` deltas. This transient state is separate from the workspace mutation sequence.
- Background work that the provider keeps running after a turn and that wakes the Agent when it ends
  (Claude Code's background shells, subagents, monitors and workflows) is reported as the full list
  (ID, kind, description) once when the session starts and again on every change. Claude Code
  reports it with `background_tasks_changed`; the list empties when the process ends or is replaced
  or the session closes. The list is not part of the timeline. The Agent Host puts it in every
  report and snapshot, and the Daemon sends it as `statusSnapshot.backgroundTasks` when it changes
  and when status is resent (reconnect, recovery). The Server keeps it in memory only, as the Pane
  status's `backgroundTasks`. Turn state and attach snapshots do not change it; a new runtime epoch
  clears it. The work ends with the provider process, so the list empties when the process ends or
  the runtime disconnects. A Pane carries at most 20 tasks with descriptions of at most 200
  characters.
- For ACP, the Host tracks terminals it ran and live `execute` tool calls still `in_progress` when a
  prompt ends normally. Later updates of such a call go to the turn that started it, and the call
  leaves the list when it reports that it ended. A command ending never creates a new active turn or
  a completion notification by itself.

## Status in navigation

| Place | Shows |
| --- | --- |
| Pane header | The status icon only. The status text is in the tooltip (`title`) and the accessible name, announced through a `role="status"` live region |
| Desktop Tab strip | After the Tab name, a cluster of the Tab's Agent Panes grouped by icon, each group with a count; past 6 groups, `+N`. The accessible name has counts per status plus unread and needs-action counts |
| Sidebar tree | Each Pane row shows its Agent's status icon. A Workspace row's accessible name summarizes its Tab, Pane, Agent and pending-question counts |
| Compact navigation | The current Pane trigger and each Pane row show the Pane's icon |

Visible states are Running, Reconnecting, Question pending (an unanswered question or tool
permission request in a running turn), Done, Failed, Interrupted and Working in background. `idle`
and `unavailable` show nothing; the Host connection state and the Pane overlay explain connection
problems. There is no single aggregate status per Workspace or Tab. Status is never shown by color
alone: every icon has an accessible name. A Pane that had an outcome before recovery keeps showing
it; one without an outcome shows recovery as a non-spinning refresh icon.

Outcomes (Done, Failed, Interrupted) have three stages, and every Agent status icon, including
Running, Question pending and Working in background, shares one outer size and stroke weight (the
`r=9` ring grid, `stroke-width: 2`):

- **Unread**: Done is a primary ring with a center dot (`◉`), Failed a destructive `!` ring,
  Interrupted a warning `||` ring.
- **Read but not [handled](#handling)** (Needs action): the same shapes muted (an empty `○` ring, a
  muted `!` ring, a muted `||` ring), meaning work is in progress but nothing needs doing right now.
- **Handled**: drawn like `idle`, so only in-progress markers remain. The state stays in the row's
  accessible name and menu.

A Tab cluster shows unread and needs-action outcomes as separate groups and adds both counts to its
accessible name. Read and handled state survive Server restarts and Agent reconnects.

An `idle` Agent without an outcome, or one whose outcome is Done, that still has
[background work](#status-source) shows a dashed ring of the same size instead of the solid Done
ring: nothing for the person to do, and the Agent will start its next turn itself when the work
ends. Running subagents and workflows (`local_agent`, `local_workflow`) spin a primary dashed 270°
arc at the same 1s cadence as active turns, with a stationary center dot while unread and a hollow
arc once read or `idle`. Other background work (such as background shells) slowly spins a full
dashed ring (6s cadence): primary with a stationary center dot while unread, and muted hollow once
read or `idle`. An outcome someone else handled stays unread for you until you check it. Failed,
Interrupted and Running show as usual. The tooltip and accessible name give the read state, the
first task's description and how many more there are; the Tab cluster groups waiting Panes by
subagent vs other background work and whether they are unread. This marker does not change when
notifications go out: a turn woken by background work notifies as
[finished](#when-and-what-to-notify) when it ends, but titled **In progress** instead of **Done**
and shown silently on Android, macOS and Windows ([Android Push](#android-push)).

### One notification per Pane

A device shows at most one OS notification per Pane. A new notification for the same Pane (In
progress → Done, Question → Done and so on) replaces the one the Pane showed, whatever its kind,
and alerts like a new one; a change to In progress replaces it silently. A recall removes the
notification only while the Pane still shows that event, so a late recall of an earlier event never
removes the newer notification that took its place. An event received again, or one older than
what the Pane shows, is not displayed.

## When and what to notify

The Agent Host puts `attention` on the Agent event when it updates the session state.

- **Finished** (`finished`): a running Agent became idle, including autonomous runs and turns the
  person stopped. The preview is the last response the Agent Host picked.
- **New response** (`response`): outside an active turn, an ACP session sent new assistant text. It
  notifies once with the first text; the same message ID notifies once. Without an ID, chunks up to
  the next prompt or the end of a tracked command count as one. Replayed history while a session is
  restored, thoughts and tool output never notify. It creates no active turn or outcome; later items
  get a timeline turn ID distinct from the earlier prompt turn so they do not merge with the
  previous answer.
- **Error** (`error`): the Agent lifecycle became error. No preview.
- **Permission request** (`permission`): the first request appeared when none was pending. It covers
  tool permissions and questions (including AskUserQuestion); the preview is the request.

The Agent Host does not raise a new finished or error while an unchecked finished or error remains.
The Daemon sends attention as an `attention` message, and the Server creates notification events
only from these messages. A new response is stored under a unique `response:<ID>`, shown in Push
and Desktop as **New response · name**, and recalled when the Pane is checked. A turn's Done, Failed
or Interrupted outcome changes only the Pane status.

Unchecked finished and error attentions and pending permission requests are delivered again when
the relay reconnects; the Server deduplicates by event key. Finished and error also live in the
Pane's runtime preference in the Daemon's SQLite and survive a Daemon restart; permission attention
stays in Daemon memory. When an Agent Host restart loses an unchecked finished, the Daemon restores
it with the Agent Host's `restoreAttention`.

### Notification mode per Pane

Each Root Agent Pane has an external delivery mode (`panes.notification_mode`, shared across
devices): `all` or `questions`.

- **`all`**: finished, new response, error and permission requests all go to Desktop and Android
  Push.
- **`questions`**: only permission and question requests (`permission`) that need the person go to
  Desktop and Android Push. Finished, new response and error are not sent out (no Android delivery
  job, and the Desktop target's `desktop` flag stays off). Pane status, read state and
  `notificationCursor`, [handling](#handling), the in-progress view and the shortcuts work as
  usual.
- Settings › You and this device › Notifications › **Notifications for new agent Panes** is an account default
  shared by the person's devices and editable from any of them. When an agent draft opens in a new
  Tab, a split or a separate work Pane, the Server records the opener's default; the draft keeps
  that mode when it becomes a Root Agent Pane. Clearing the conversation (`/clear`) carries the
  Pane's mode to the new draft. Where the Server cannot tell who opened the Pane (CLI, automation,
  the Daemon's Fork), it starts as `all`. An explicit mode overrides the default, and restoring a
  closed Pane restores its mode.
- The Web changes it with `POST /api/panes/{id}/notifications` (the Pane header's **Turn off
  completion alerts** / **Turn on completion alerts** button and menu, sidebar and mobile menus);
  the Daemon CLI with `stoa pane open/set --notifications all|questions`
  (`POST /api/daemons/{daemonId}/agent-panes/{paneId}/notifications`).
- The mode reaches every device as `AgentPaneStatus.notifications` and survives an idle Server
  restart and restoring from [recently closed](closed-items.md). Sending a message to the Pane later
  does not reset it.

## Reading

The Agent Host's `requiresAttention` and its clearing are one per session. The Server separately
records, per recipient group, whether each notification and outcome was checked. The Host's
`attentionCleared` alone never recalls another person's notification.

- With `stoa pane wait --mark-read` or `stoa pane read --mark-read`, the Daemon verifies the
  CLI opener and the exact completed turn, then posts to
  `/api/daemons/{daemonId}/panes/{paneId}/read`. The Server records a personal receipt for
  the opening Pane's requester, or the sole access group on the Host if there is no requester.
  An ambiguous request fails. A receipt can arrive before the turn and its finished notification.
  It never marks another turn read or changes handling, questions or notification mode.
- The Pane status the Web shows carries the person's latest unchecked record number
  (`notificationCursor`). The Web calls `POST /api/panes/{id}/notifications/read` up to that number,
  and clears the Agent Host's attention, when the person:
  - goes directly to a Pane whose conversation is ready with its bottom visible and stays there
    (600 ms);
  - interacts inside the Pane: a click, an ordinary key press, scrolling down, or sending; or
  - opens the Pane by tapping an OS notification.

  Returning focus to the window (`blur` → `focus`) does not read a Pane that was already open.
  Modifier keys and shortcuts (`⌘`/`Ctrl`/`Alt`), scrolling or clicking while reading older
  conversation, and passing quickly through Tabs do not count. Leaving or hiding the window drops
  the last input so returning does not read automatically.
- An item menu (right click, `⋯`, `⋮`) changes read state directly:
  1. **Mark as read** calls `POST /api/panes/{id}/agent-outcome/read` and, for an open Pane, also
     clears the Agent Host's attention.
  2. **Mark as unread** calls the same route to rewrite the person's outcome receipt with a new
     unchecked number (`notificationCursor`) and clear `handled_at`. An open Pane does not read it
     again by itself, and no new OS notification (Push or Desktop) is sent.
- Checking in one place reads it on all of the person's devices: undelivered notifications are
  cancelled and shown ones recalled. Collaborators check independently on their own devices. A
  permission request or question recalls only the notifications of the person who opened it, and
  everyone's once the request is resolved or the turn ends.
- Events recorded without per-person receipts are read and recalled for everyone at once.

## Handling

Read only means the person saw the outcome. Whether a seen outcome (Done, Failed, Interrupted) still
waits on the person is recorded separately. Handling does not change the Agent Host's attention,
when it is cleared, or recalls.

- An outcome needs action until the person handles it or a new turn replaces it. Sending the next
  instruction starts a new turn, so it needs no separate handling.
- `POST /api/panes/{id}/agent-outcome` (cookie and Origin) handles or un-handles the `completionKey`
  of the outcome the Pane shows. If a new turn changed the outcome meanwhile, it answers `409`. The
  Server answers with the changed Pane status and sends it to every client as `agentStatus`.
- `handled_at` is shared by the team. Handling also records the outcome as checked for the person
  who handled it. For others it leaves the needs-action set, but the Done marker and notification
  remain until they read it.
- Un-handling clears only `handled_at`; read state stays.
- The Web shows the change at once, reconciles with the Server's answer, and reverts on failure.
- Ways to handle: the handle button in the Pane header (`CircleCheck`; in the top header on compact
  screens), the handle button at the end of a sidebar Pane row (`CircleCheck`, on hover or keyboard
  focus), and the row menu's **Mark as read**, **Mark as unread**, **Mark as handled** and **Mark as
  not handled**. A Pane waiting on background work has no handle button.
- **Handle and go to next agent** (⌘J or Ctrl+J; in a browser ⌘K or Ctrl+K, then J) handles the
  current Pane's outcome and goes to the next Pane to check. **Next agent to check** (⌘;) goes to the
  next Pane to check on the current Host. The order: the Pane whose question or permission request
  has waited longest, then the Pane whose **unread** Done, Failed or Interrupted outcome ended
  earliest, then unread answers waiting on background work. Read outcomes that need action stay in
  the in-progress list but are not in this order. Within a stage a missing time counts as oldest, and
  ties follow navigation order (Workspace, Tab, layout). It moves to the item after the current Pane,
  and from outside the list or its last item, to the first.
- The sidebar and compact drawer switch between **Workspaces** (the whole tree) and
  **In progress** (one row per running, background-waiting, unread or read-but-unhandled Pane
  on this Host). The device remembers the choice in `localStorage` (`stoa.sidebar.filter`,
  `all` or `progress`) across logout. A dot by the count in Workspaces signals immediate attention.
- In progress lists pending questions and approvals oldest first, then unread outcomes including
  background waits newest first, then other work newest first. Activity uses the Host's
  `completedAt` for results and `runningSince` for running turns. The Daemon forwards the Host's
  active turn start in both live events and status snapshots, including after reconnection. For
  live turns without a reported time the Server keeps the first observed start in that epoch.
  Rows show how long the oldest pending request has waited, how long the current turn has run,
  or how long ago a result arrived. Undated activity sorts last in each newest-first
  group. Ties follow layout order. Reading changes priority, and rows leaving the list fold away.
- When another Pane needs attention, the arrow beside the view switch runs
  **Next agent to check**.

## What the Server stores

| Table | Content |
| --- | --- |
| `agent_outcomes` | Each Pane's last Done, Failed or Interrupted outcome: event key, turn, completion time, epoch and sequence |
| `agent_completion_events` | Notification events per `(pane_id, event_key)`: turn, creation time, `read_at`, and `handled_at` for [handling](#handling) |
| `notification_receipts` | Per recipient group: whether each notification and outcome was checked, and the Desktop to prefer |
| `notification_targets` | The devices that were targets when the notification arose, and whether Desktop shows it |
| `agent_notification_contents` | Sealed content per `(pane_id, event_key, recipient)`, with epoch and sequence |
| `agent_completion_deliveries` | Per installation: send attempts, next attempt, completion and error, and recall (`dismissed_at`, `dismiss_attempts`, `next_dismiss_attempt_at`, `dismiss_error`) |
| `client_installations` | Android FCM installations. Tokens are encrypted with XChaCha20-Poly1305; `token_hash` prevents duplicates |

- Event keys: finished uses the turn ID (`attention:<time>` without a turn), a permission request
  `question:[turn,requestId]`, an error `error:[turn or attention time]`. Finished shares its key with
  the outcome, so the Pane marker and read state point at the same event.
- The Daemon builds the title and body from the attention text and the Pane's name. The preview folds
  whitespace, drops control characters, and is cut at 300 Unicode characters with `…`. Content is
  replaced with ciphertext of a newer epoch and sequence.
- Prompts, user input, reasoning, tool output and `provider` envelopes are not stored.
- Nothing expires by age; rows go with their Pane through foreign-key cascades.

## Android Push

When the Server records an event, it fixes the recipients: the people who requested the work, plus
every device set to receive all of the Host's notifications. One person's devices form one group.
Without a requester, the devices using the Host are the targets. Each group is delivered to in this
order:

- If a computer with notification permission and an open Desktop notification connection had
  system-wide input in the last 60 seconds (not locked or asleep; `systemActivityV1`, checked every
  5 seconds, with a 25-second lease renewed every 10 seconds) and the connection is alive, only the
  Desktop with the most recent input shows the OS notification, even when the Stoa window is behind
  others or hidden. That person's Android Push gets no delivery job for the event at all.
- With no Desktop in use (idle for 60 seconds or more, screen locked, asleep, Desktop closed, or
  notification permission denied), every target phone gets Push at once, and connected target
  Desktops show it from their feed too. Reading on one device recalls it on the others. Registering
  another device or someone sending the next request after the notification arose does not change an
  earlier event's targets.
- A new event or read is sent at once. The worker also runs when a relay key arrives and when the
  earliest failed job falls due, taking up to 64 jobs at a time (the next batch right after) and
  sending up to 16 concurrently. Just before sending it checks the recipient's read state again.
- Messages go over FCM HTTP v1 (priority high, TTL 1 day). Transient failures retry after 10 seconds,
  doubling up to 10 minutes; once any message gets through, every failed job is due at once. A
  Server without a relay key counts nothing as failed: its jobs wait for the key. On
  `UNREGISTERED` the Server deletes the token, revokes the installation, and drops its unsent jobs;
  it does the same for a stored token it cannot decrypt. An app that registers again is active
  once more.
- Payload data: type (`agentCompleted` for finished and error, `agentQuestion` for questions),
  `notificationId`, the event's recording time `createdAt` (UTC millisecond ISO 8601), `paneId`,
  `tabId`, `workspaceId`, an `/open?paneId=...` URL, title and body. `notificationId` is the
  base64url SHA-256 of `[paneId, eventKey]`.
- The title is **Done · name**, **In progress · name**, **Question · name** or **Error · name**.
  In progress is a finished Agent still waiting on [background work](#status-source): the Daemon
  decides when it builds the notice, from whether the Pane's runtime still lists background tasks,
  and marks the sealed content `quiet`. A notice built after the work ended is Done. The name is the Pane's manual or AI title, else the Tab name, in the same order
  (manual → AI → default). The body's first line is the preview, or without one a prompt to check the
  result, question or error; for In progress it says the Agent continues when its background work
  finishes, never a task description or another turn's answer. The second line is Workspace · Tab
  (only when the Pane's name is the title) · Host. Names are looked up at send time. Unnamed
  Workspaces are numbered by their order on the Host: **Workspace N** in both Daemon notifications and
  the Web. Workspaces and Tabs created by a Fork are named **Fork**. An unnamed ordinary Tab takes its
  default name from the first Pane in its layout.
- The app accepts only data messages. `StoaMessagingService` shows and recalls expandable
  notifications itself, in the background, without an Activity or WebView. Tapping opens the Server
  in `data.origin`. Other message kinds and notifications whose `origin` is not an `https` origin are
  not shown.
- A notification uses the Pane ID as its tag ([one per Pane](#one-notification-per-pane)) and keeps
  `notificationId` in its extras. FCM can deliver late, out of order or twice, so the app remembers
  each Pane's last shown event (`createdAt` and `notificationId`) for 2 days and does not show that
  event or an earlier one, even after the notification was swiped away.
- Sealed content with `quiet` (In progress) goes to the `agent-progress` channel
  (`IMPORTANCE_LOW`: no sound, vibration or heads-up); everything else to `agent-completions`
  (`IMPORTANCE_DEFAULT`). Android 8 and later leave sound to the user-adjustable channel; Android 7,
  without channels, mutes sound and vibration for that notification.
- Once an event is read, every installation that had a job gets a silent recall message
  (`agentNotificationDismissed`). Recall state and retries are stored apart from delivery. When a read
  races a delivery or the recall arrives first, the recall marker Android keeps for 2 days stops the
  notification from showing. A recall removes only the notification whose extras carry the same
  `notificationId`, so recalling an earlier completion never removes a newer one for the same Pane.
  Network conditions and Android background limits can delay recalls.
- Tapping a notification lets the Android bridge accept only a same-origin `/open` route and go to
  the Pane. If the current snapshot lacks the Pane, it reads the projection once more.
- A registered app checks the OS notification permission, asks for it when needed, and registers the
  installation automatically. There is no in-app notification switch. Denying permission skips
  registration and removes an existing one. The permission is checked again when the app resumes and
  when the network returns. The token refresh listener stays while registered, and re-registering
  keeps pending jobs. Logout waits for an in-flight registration before revoking, so a late
  registration cannot undo it.

## Desktop notifications

A registered Desktop connects to the `/api/agent-completions` SSE feed, which needs a device session,
and shows OS notifications through `notificationV1`. Android uses only FCM, so it is never sent the
same notification twice.

- The first connection skips existing records; later connections resume from a cursor in the
  device's `localStorage`. The Server assigns a permanent sequence number in `notification_feed`
  when an event requests attention. The cursor stores this number so simultaneous events
  do not increase its size. It also holds the read time and identity of
  the last recalled event, so notifications read while disconnected are recalled on reconnect. Many
  events read at the same time by one check do not grow the cursor; the cost is that a recall is
  missed when another event in the same millisecond is read late, after the query, and sorts before
  it. The cursor is saved only after the native display or recall finished; if showing fails, the
  feed reconnects from the last received position. Logout or a denied OS permission clears the
  cursor.
- Events are `completion`, `question`, `failure` (not `error`, which EventSource uses for
  connection errors), the recall `dismiss`, and `ready`, which only moves the cursor. Read events are
  sent as `ready` so they are not shown again. The SSE ends when the session expires or is revoked.
  Events are handled in order, so a notification is always shown before its recall.
- A display event carries the Pane, Host and notification ID and the sealed `notice`. The Web opens
  the title and body with the Host key and hands them to the Desktop shell. Clicking a notification
  brings the window forward and opens the Pane.
- A device receives the events the Server chose to show on it. Displays and recalls missed while the
  app was closed resume from the saved cursor.
- The shell shows and removes notifications by the first 16 characters of the Pane ID's SHA-256 (the
  Windows toast tag limit), giving [one per Pane](#one-notification-per-pane). Sealed content with
  `quiet` (In progress) is shown silently (a silent banner on macOS, a silent toast on Windows).
- A shown notification is recalled when its event is read. Display events and `dismiss` carry the
  same `notificationId` as Android. The Web keeps the `notificationId` each Pane shows in the
  device's `localStorage` (the 512 most recent Panes) and tells the shell to remove a Pane's
  notification only when the recalled event is the one that Pane shows. macOS removes pending and
  delivered notifications from Notification Center; Windows removes the toast and its history entry.
  Recalling a notification the device never showed does nothing. Unlike Android, recall works only
  while the app runs, so notifications read while it was closed are removed on the next connection.
  Recall is best effort: native errors are logged and do not stop the feed. Logout or a denied
  permission clears this record with the cursor.
- macOS uses `UNUserNotificationCenter`. It asks the OS for permission only while undecided and never
  asks again after a denial. Notifications show in the foreground too.
- Windows uses `ToastNotificationManager` and follows the app, user and system state in
  `ToastNotifier.Setting`. A freshly installed Win32 app has no setting yet and can get
  `ERROR_NOT_FOUND`; only then does the shell send a silent, popup-less initialization toast that
  expires in 15 seconds, remove that tag and group at once, and read the state again. Denials and
  other errors are left alone. On a real installation,
  `cargo test -p stoa-desktop installed_app_notification_registration -- --ignored --nocapture`
  checks this path. It resets the installed Stoa's OS notification registration, so the default test
  run skips it.

## Operator settings

- Set `STOA_PUSH_TOKEN_KEY` on the Server (32 bytes for token encryption, unpadded base64url) along
  with exactly one way to send. A Server holding the app's Firebase project account sends to FCM
  directly with `STOA_FCM_SERVICE_ACCOUNT` (the whole Firebase service-account JSON, unpadded
  base64url). A Server without it (a team or self-hosted Server) sets `STOA_PUSH_RELAY_URL` (the
  origin of a Server that has the account) and sends through that Server's [Push relay](#push-relay).
  With both set, the Server refuses to start. With neither, it runs without a Push worker and answers
  installation registration with a configuration error; the Agent relay and Desktop SSE keep working.
- The FCM client uses the system trust store, so the Server runtime image needs `ca-certificates`.
  The Docker build checks that the CA bundle is not empty.
- An Android release writes the `ANDROID_GOOGLE_SERVICES_JSON_BASE64` secret to
  `google-services.json` only for the build and always deletes it. The source holds no Firebase
  client or server credentials.

### Push relay

The app trusts one Firebase project, so only a Server holding that project's FCM account can reach
phones. Like Bitwarden for self-hosted servers, a Server with the account set to
`STOA_PUSH_RELAY_SERVICE=true` sends Agent notifications on behalf of other Servers.

- **Registration.** At startup the sending Server makes a one-time secret, publishes its hash
  (SHA-256, unpadded base64url) at `/.well-known/stoa-push-relay`, and posts `{origin, secret}` to
  `POST /api/push-relay/clients`. The relay resolves the origin (HTTPS, a domain name not ending in a
  dot) and, only if every address is public (for IPv6, `2000::/3` minus special-purpose ranges), reads
  the hash pinned to those addresses (no proxy or redirects, 10 seconds, at most 1 KiB). If it matches
  the secret's hash, the relay returns a 32-byte key once with 201 and keeps only the key's hash.
  Anyone can read the hash during registration, but the secret goes only to the relay, so nobody else
  can register that origin. When the hash cannot be read, the relay says only whether it was
  unreachable or too slow. Registering the same origin again replaces the key. One client address
  can register 5 times an hour. The sending Server keeps the key in its database; when the relay
  rejects it with 401 it deletes it and registers again. A failed registration is tried again after
  1 minute, doubling up to 12 minutes, the most that relay limit allows on average.
- **Sending.** `POST /api/push-relay/messages` takes `Authorization: Bearer <key>` and an FCM
  `message`. An unregistered key gets 401, a blocked origin 403, and a Server that is not a relay
  404. One origin may send 120 messages a minute and 10,000 a day (429 with `Retry-After`). The relay
  rebuilds the message from the token, string `data` (at most 16 fields) and Android priority and TTL,
  and overwrites `data.origin` with the key's origin, so a key cannot send other kinds of message or
  pose as another Server. Messages over 8 KiB are refused.
- **Answers.** 204 when sent; 410 when FCM does not know the token (the sending Server deletes that
  installation); 502 when FCM is unreachable or refuses (the sending Server retries).
- Operators list and block registered Servers with `stoa-server push-relay list|block|unblock`.
- Titles and previews are [sealed](#sealed-notification-content), so neither the relay nor FCM can
  read them. An app that cannot register a notification key is sent the generic **Stoa · You have a
  new notification**. The relay neither stores nor logs content.

### Sealed notification content

The Android app creates a decrypt-only RSA 2048 key (`stoa.notification`) in the Android Keystore
(`sealedPushV1`). The Web seals the public key in `rpc.notificationKey` to the Host; the FCM token is
registered with the Server separately. The Daemon checks the device ID the Server attached against
the one inside the seal, then keeps a public key per installation.

- Agent notifications to that installation drop `title` and `body` from `data` and carry `sealedKey`
  and `sealed`. `sealedKey` is a fresh AES-256 key per notification wrapped with RSA-OAEP (SHA-1,
  MGF1-SHA-1, the padding the Keystore decrypts on every supported Android version). `sealed` is a
  12-byte nonce plus the AES-256-GCM ciphertext and tag of `{"title","body","quiet"}`, with
  `notificationId` as associated data so it cannot be moved onto another notification. The Pane, Tab
  and Workspace IDs, `url` and `origin` stay in the clear to decide where a tap goes.
- The app opens it with the Keystore key. If it cannot (for example right after a reinstall changed
  the key), it shows **Stoa · You have a new notification** without content, and the next
  registration replaces the key. Without sealed content for the installation, the Server sends the
  same generic text.
