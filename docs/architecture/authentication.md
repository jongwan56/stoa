# Authentication

The Server's operator decides with `STOA_HOST_REGISTRATION` who may register a new Daemon
(`approval` by default, `open` or `closed`). To use a Daemon, a person registers a device through an
invitation. A device sees only the Daemons it is allowed. People's device sessions and the Daemon's
machine credential are kept apart.

The authenticated principals are devices (session cookie), Daemons (the Host's credential) and
client installations (Android Push routing). An installation ID and a Push token are notification
routing data, not credentials. As an exception, a browser that opens an Agent Pane share link gets a
guest session good for that one Pane only ([Agent Pane sharing](pane-sharing.md)).

Web requests that act on the current device, such as device settings, registration and
notifications, carry the device ID the tab last confirmed in `X-Stoa-Device`. The Server handles them
only when it matches the cookie's device; otherwise it answers `409 device_changed`, and that tab
stops making device requests. The first registration through an invitation sends `none`, and the same
intent of a registration whose response was lost is recovered from the stored receipt.

Host profiles and work names are sealed with the Host key. The Server handles the names of people
and devices on the access management screens, and the comparison details of relink requests awaiting
approval, for access control. A new device registers only with proof of an invitation. Envelopes of
devices that are already registered keep working.

## Devices and invitations

`GET /api/auth/status` returns, under `device`, the registered device's name, whether it is
temporary, whether it gets every notification, and the notification default for new Agent Panes with
its revision (`agentNotificationDefault`).

- **Groups and grants.** One person's devices are in one group (`access_bundles`), and Daemons are
  allowed per group (`access_grants`). Every device of a group sees the same Daemons. There are no
  roles. For a notification's requester and for the [Assistant](conversation.md), a group is one
  person too.
- **The person's name.** A group has one display name (`access_bundles.name`, 1–40 characters). The
  device list and This device show a device as "Name's device name", without repeating the name when
  the device name already starts with it and a space ("Jamie MacBook Pro" → "Jamie's MacBook Pro").
  A remembered device changes it with **Your name** in Settings › You and this device, which sends
  `POST /api/access/devices/self { personName }`. The name proves nothing about who someone is;
  invitations, below, decide who is the same person.
- **Invitations.** `stoa daemon pair` on the Host (`POST /api/daemons/{id}/invites` with the Daemon
  credential) or a device's `POST /api/access/invites` makes a one-time code valid for 10 minutes and
  the link `{public URL}/pair/{code}#{P}`. A `daemon` invitation gives that Daemon to a new person; a
  `device` invitation gives the right to join the inviting device's group. **Invite someone** under
  People and devices in the Host settings makes a `daemon` invitation, and **Add a device** under
  You and this device a `device` invitation. A code is 10 characters from a 32-character alphabet without
  look-alike characters (50 bits), and only its hash is stored. A temporary device cannot make
  invitations.
- **Registration.** `POST /api/access/redeem` takes the code, the `redeemProof`, the device's public
  key, an intent ID, the device name and `remember`. The Server checks the exact Origin and sets the
  new device's session cookie ([session](#session)). A device that lost the response sends the same
  intent and request again; whatever the current cookie, the Server returns the original result and
  the `Set-Cookie` it issued to the new device. If the original response issued no cookie and that
  session is gone, the device ends the attempt and is told to open a new invitation. With `remember`
  true it is a remembered device, otherwise a temporary one. A registered device that uses a `daemon`
  invitation adds the Daemon to its group without becoming a new device. A `daemon` invitation that
  creates a new person needs a `personName`; without it the Server answers 409
  `person_name_required` without using the invitation, and the Web shows **Welcome to Stoa** with a
  **Your name** field and sends the same code again. That does not count as a failed attempt. When a
  remembered device uses another person's `device` invitation, no new device is created: the device
  moves to the inviting group (`joined`) and keeps its session cookie. If the old group has no devices
  left, its Host grants, Pane requesters, notification receipts, and the creators and turn targets of
  its share links move to the new group; the new group takes the old name if it has none, and the old
  group is deleted. Open sockets fetch a new snapshot to read the new scope, and the Web shows
  **Added to your devices**. A temporary device or an unregistered browser that uses a `device`
  invitation becomes a new device in that group. A wrong code answers 409 and is subject to
  [attempt limits](#attempt-limits). To an unregistered device the Web shows **Get started with
  Stoa**, which asks only for an invitation link; a pasted link changes the address to
  `/pair/{code}#…` and moves on to **Register this device**, as if the new device had opened
  `/pair/{code}`. The link's code and a device name made from the browser and OS are filled in. The
  app shells always remember the device, and a browser's **Remember this browser** is on by default.
- **What a link does.** Before a device uses an invitation, the page that offers it asks
  `POST /api/access/invites/preview {code, verifier}`, which answers the kind and the inviting
  person's name (for a `device` invitation the person the device joins; for a `daemon` invitation a
  device made, who shares the Host; none for `stoa daemon pair`). The `verifier`,
  `SHA-256(redeemProof)`, comes from the link's secret, so a code alone reveals nothing, and it can
  never redeem the invitation, so a captured preview cannot take it; only **Connect** sends the
  proof that redeems. Any origin may ask, as the apps' bundled pages do, and a plain-text body needs
  no preflight. **Connect** stays disabled until the preview answers, and a failed preview shows its
  error instead. The registration page then says what pressing **Connect** does: "Add this device to
  Name's devices", or a Host for this device, with **Cancel** beside it. For an unregistered device
  opening a Host invitation, which brings in a new person, it adds that someone already using Stoa
  should add this device from their other device instead, since otherwise it joins as a separate
  person without their other Hosts. **Cancel** is offered only until a redemption was sent: one the
  device still keeps to retry may have committed, with the new device's key held only in that
  record, so it is finished rather than cancelled.
  **Server list** shows only on the app's start without an invitation.
- **Expiry.** When a person clicks, types, scrolls or touches, the Web sends
  `POST /api/access/activity`, at most once every 3 minutes. Opening or reconnecting a page alone does
  not count, so a device left open but unused expires too. A temporary device with no activity for
  2 hours, and a remembered device with none for 14 days, stop being authenticated and are deleted by
  a sweep every 10 minutes. Groups without devices and their grants are deleted too. It is fine for no
  registered device to remain; `stoa daemon pair` on the Host invites again. But when a Host with no
  connected devices, no active invitation and no pending relink install session stays offline for
  14 days, the same 10-minute sweep deletes that Host and its Workspaces from the Server.
- **Managing devices.** `GET /api/access/devices?daemonId=` lists the devices that use that Daemon,
  `POST /api/access/devices/{id}/revoke` unregisters a device that uses the same Daemon, and
  `POST /api/access/devices/self` changes the device's own name and whether it gets every
  notification. A temporary device can unregister only itself. The Host settings in the Web show the
  device list, unregistering and Daemon invitations; **You and this device** in Settings shows the
  name, **Get notifications from all agents**, invitations for the same person's devices and
  **Unregister**. A temporary device has no invitations or relink approvals.
- **Scope.** A request naming a Daemon or Pane outside the device's scope answers 404. The bootstrap,
  change batches, runtime messages, list APIs and the Terminal and Agent relays carry only Daemons in
  scope. A batch whose changes are all out of scope still goes out, empty, to keep the sequence. A
  Workspace always belongs to a Host, and reordering happens among the Workspaces the device sees.
  When grants change, open sockets close within a minute or are told to fetch a snapshot again; when a
  remembered device joins another group, its open sockets reread the grants at once. The Web picks a
  Host first and creates a Workspace and its first Terminal in one `workspaceCreate` (it does not ask
  when there is only one Host). Display and Terminal settings are not stored on the Server; they stay
  in the device's `localStorage` (`stoa.deviceSettings`). With **Remove from my devices** a remembered
  device revokes only its own group's grant (`POST /api/daemons/{id}/leave`), removing the Host from
  that person's devices while the Server's Host and Workspaces and other people's devices stay. A
  temporary device cannot remove a Host.
- **Notifications.** They go to the devices of the people who sent requests to that work, and to each
  device that chose to get every notification of that Host. When the Web sends an Agent a message, its
  activity report carries the `paneId`. The first request after a completion starts a new participant
  list. With no requester, the devices that use that Host are the recipients. The Server settles the
  recipients when the event happens and applies, per person,
  [Desktop-first delivery, Android Push, read state and withdrawal](agent-status-notifications.md#android-push).

## Session

Browsers, the Desktop shell and the Android shell use the same cookie session of the hosted Web. The
native shells store no long-lived token of their own.

- Each registration creates a new opaque token of 32 random bytes, and the Server stores only its
  SHA-256 in the device record.
- The cookie is `HttpOnly`, `SameSite=Strict` and `Path=/`. It is `__Host-stoa_session` with `Secure`,
  except when the Server's public URL is plain-HTTP loopback (`127.0.0.1`, `::1` or `localhost`, as
  with `stoa try`), where browsers would drop a `Secure` cookie and it is `stoa_session` without
  `Secure`. A remembered device's cookie has a `Max-Age` of 14 days, matching the Server's activity
  expiry ([expiry](#devices-and-invitations)), and each `POST /api/access/activity` response renews
  the same token to 14 days. A temporary device's cookie has no `Max-Age`, so it ends when the browser
  closes, and activity responses do not renew it. The Web never keeps credentials in `localStorage`
  or `sessionStorage`.
- Logging out (**Unregister** in the Web settings) checks the Origin, deletes the device's
  registration and sends a `Max-Age=0` cookie. Before that, the Web spends at most 5 seconds sending
  the changes left in the outbox and unregisters the Android installation. Afterwards it clears the
  person's state from browser storage: the outbox in `localStorage`, the windows' selection, the
  notification cursor and the Agent Pane drafts and settings, all of `sessionStorage`, and unsent
  attachments in IndexedDB. Only `stoa.sidebar.width`, `stoa.clientId` and
  `stoa.nativeInstallationId`, which describe this device, stay. The page then reloads to drop any
  copies left in memory. Changes not sent within the 5 seconds are discarded too.
- State-changing requests and every WebSocket upgrade need an `Origin` exactly equal to the origin of
  `STOA_PUBLIC_URL`; without one, they get 403. Read-only `GET`s check only the device session. Safe
  methods never change persistent state.
- The one exception is the Web telemetry relay, `POST /api/otlp/v1/{signal}`. `navigator.sendBeacon`,
  used when a page closes, goes as no-cors and so sends `Origin: null` because of this Server's
  `Referrer-Policy: no-referrer`. When the Origin is `null` or missing, the Server therefore accepts
  `Sec-Fetch-Site: same-origin`, which only the browser sets, as the same evidence. Other Origins, and
  `same-site` or `cross-site`, still get 403, and the device session is required.

## Device keys and invitation checks

At registration a device creates a P-256 ECDH key pair and keeps the private key as a
non-extractable CryptoKey. Using an invitation requires a proof derived from the secret `P` in the
invitation's fragment. For an invitation of a new person, the device and the Daemon confirm each other
with `pairHello` and `pairAccept` before the Host key is handed over; while the Daemon is offline the
Server keeps the confirmation request for up to 7 days. Approving a new Host from its install link
is the same confirmation. **Add a device** hands the opening device a key ring sealed with `P`. That
device uploads an envelope wrapped with its own key for each Host and introduces itself, and the two
devices become siblings that pass each other the Hosts they gain later
([verified siblings](e2e.md#verified-siblings)). Each step is recorded in IndexedDB and removed once the Server confirms it. The
Daemon registers a device only when the public key in the invitation confirmation or the
introduction matches the one in the Server's `KeyRecipients`. Groups of one person's devices govern
access; handing over a Host key goes through the invitation and key checks
([end-to-end encryption](e2e.md)).

## Attempt limits

- Invitation code attempts are counted in memory per client address. The first 5 in a row never
  wait; after that, each attempt makes the next wait, starting at 1 second and doubling up to
  5 minutes. An attempt during the wait is not checked against any code: it gets HTTP 429 with
  `Retry-After` (in seconds) and an error body with the code `too_many_login_attempts`, whose message
  reads "Too many code attempts. Try again in N seconds." (minutes from one minute on). Success clears
  that address's record, and it is also forgotten an hour after the last attempt. Up to 4,096
  addresses are tracked, and a Server restart forgets them. The Web's registration screen shows its
  own too-many-attempts message with the wait on a 429.
- The client address is the TCP peer. When the peer is a loopback, private or link-local address (a
  connection through the HTTPS proxy), the last entry of `X-Forwarded-For`, which the proxy set to the
  connecting address, is used instead. IPv6 is counted per /64. A wait applies only to that address,
  so it never blocks registrations from other addresses.

## Client connections

- In production only HTTPS and WSS are used. `STOA_PUBLIC_URL` must be HTTPS unless it is a loopback
  or `localhost` development address, and the Web picks `wss:` from the page's protocol.
- `/ws/client`, the Terminal relay (`/ws/terminals`) and the Agent relay (`/ws/agents`) upgrade with
  the session cookie and the exact Origin. Expired or revoked sessions are refused.
- While connected, a socket or stream reads its session again as soon as a change that can end
  sessions or move grants commits (unregistering, forgetting the session, a device joining another
  person, a Host joining or leaving, the sweep of lapsed devices) and when its device would lapse
  without further use. It closes when the session is gone; `/ws/client` instead sends
  `snapshotRequired` when only its Hosts or person changed, and the Terminal and Agent relays close
  so the client reattaches under the new scope. The relays also check on each attach, and the Agent
  completion SSE (`/api/agent-completions`) before each event once such a change is pending. Each
  socket still sends a WebSocket Ping every 60 seconds so that proxies keep it open.
- `/ws/client` accepts only `hello` and `ping`. Every command goes over HTTP, so each request has its
  cookie and Origin checked again. For relay frames the Server checks only which Pane they belong to.
- Message size is limited to 256 KiB on `/ws/client` and 128 KiB on the Terminal relay. `/ws/agents`
  limits each socket to 256 attachments instead of a size. The first Hello must arrive within
  10 seconds. Apart from invitation code attempts and new Host registrations, there are no limits on
  connection counts or request rates.
- HTTP request bodies are limited to 256 KiB; `/api/mutations` takes up to two sealed values plus
  64 KiB (`MAX_SEALED_REPLACEMENT_BYTES`).

## Daemon registration

`stoa daemon install --server <url>` registers a new Daemon. Installation, the service and storing
the local credential follow [Daemon](daemon.md).

- With `open`, the requesting Daemon registers at once. With `closed`, the request is refused with
  `host_registration_closed` (403).
- With `approval`, a Daemon registers at once only when the Server is empty, with neither a Daemon
  that has ever connected nor remembered devices (devices unused for more than 14 days, which have
  expired, do not count), and it presents the Server's [setup code](#setup-code). Removing the last Host leaves remembered
  devices that can approve, so the next Host waits for approval. Otherwise the session stays
  `pending` until a remembered device of this Server approves it from the
  `install/approve/{user_code}#{P}` link the Daemon prints. The approval also pairs that device with
  the new Host ([approving a new Host](e2e.md#approving-a-new-host)), so the Host is ready to use on
  the approving device, and from there on its [siblings](e2e.md#verified-siblings). The proof from
  the link's secret is required: the app's banner for a pending new Host only says to open that link
  or QR code. A new-Host request without a hostname or a `verifier` cannot wait and gets
  `host_approval_unsupported` (409).
- One client address may start 10 new registrations an hour (`too_many_requests`, 429 with
  `Retry-After`). Every new-Host request counts, including one with a wrong setup code.

1. The CLI sends the hostname, platform, architecture, Daemon version and the approval link's
   `verifier` to `POST /api/install-sessions` without authentication. A Host registered at once is
   allowed to no group; one approved from the link is allowed to the approving device's group. The
   response holds the session ID, a polling secret (32 bytes; only its hash is stored) and the expiry
   (10 minutes later).
2. The CLI calls `POST /api/install-sessions/{id}/poll` with the polling secret. The first successful
   poll returns a 32-byte credential exactly once, stores only its hash and consumes the session. For
   a Host approved from the link it also returns the pairing's `inviteId` and the approving device's
   ID and name. Polling faster than once a second is refused, and a consumed session answers 409.
3. The Daemon keeps the credential in a file of its own (Unix `0600`, the current user's ACL on
   Windows). Every Daemon WebSocket and Daemon API authenticates with
   `Authorization: Bearer <credential>`, and the Server compares hashes. A Host that registered at
   once (the Server's first Host, or `open`) has no device yet: `stoa daemon pair` on the Host
   invites the first.

`--relink` sends the existing Daemon ID to request a new credential. The Server returns a user code
(`XXXX-XXXX`, from 32 characters without I, O, 0 and 1), the approval URL
`{public URL}/install/approve/{code}` and the polling interval (2 seconds). A remembered device that
uses that Host checks the Host details and the code in the Web's **Approve Host reconnection** dialog
and approves or rejects it. Approving and rejecting need the Origin and a device session. After
approval, the first poll returns the new credential and the old connections are dropped.

- Relink is the only way to change a credential. Changing the credential or the Daemon record keeps
  the `daemonId`, so the Workspaces attached to it stay.
- To remove and revoke, the Daemon itself calls `POST /api/daemons/{id}/credential/revoke` with its
  bearer credential (`stoa daemon uninstall --purge`, or a development Daemon shutting down). The
  Server deletes that Host's record with its Workspaces, Tabs and Panes, closed items, grants and
  invitations, active share links and pending relink install sessions, and at once drops its open
  control, Terminal and Agent relays, port tunnels, previews and download sockets (downloads in
  progress end as failed). The automatic removal of an offline Host with no connected devices after
  14 days cleans up the same way. A relink keeps the Host's records: it replaces the credential hash,
  deletes the unused invitations the old credential issued (`stoa daemon pair`) and drops the old
  credential's connections the same way.

### Setup code

Nobody can approve an empty Server's first Host, so under `approval` that Host proves instead that
its installer can read the Server's log. Whoever reaches a newly exposed Server first therefore
cannot take it over.

- While the Server is empty it keeps one code: 16 characters from the 32-character alphabet of
  invitation codes, in groups of four (`XXXX-XXXX-XXXX-XXXX`, 80 bits). The code lives in memory
  only, never in the database, and is printed to standard output rather than through `tracing`,
  whose events reach the telemetry collector. The printed lines name the
  `stoa daemon install --server <url> --setup-code <code>` command.
- It makes a code when it starts empty, when the 10-minute sweep or a Host's own removal finds it
  empty again, and when a new-Host request finds it empty without one. A restart forgets the code,
  so a Server restarted while still empty prints a new one.
- `POST /api/install-sessions` carries the code as `setupCode`. The Server compares SHA-256 digests
  of the typed code (case, spaces and dashes ignored) and its own in constant time. Without a code it
  answers `setup_code_required` (403), and with a wrong one `setup_code_invalid` (403); neither
  changes the code. The registration that uses it spends it, and the next empty Server gets a new one.
  A code over 64 bytes is a wrong code (`setup_code_invalid`), decided before the Server takes its
  database write lock and without reading the code.
- Until its Daemon first connects, the Host that spent the code does not make the Server non-empty.
  An install whose response or credential was lost, or whose service never started, can therefore
  be repeated: the spent code is refused, the Server prints a new one, and the install takes that
  (in a terminal it asks for it). Spending a code revokes every Host whose Daemon never connected:
  its install session is denied, its credential cleared, the device invitations it issued and any
  grant a temporary device took from one deleted, with the pending pairings and redemption receipts
  a lost grant always takes (a retried redemption gets `redemption_invalidated`, 410), and a Daemon
  that authenticated just before is refused when it says hello, so a Server has only one first
  Host. An invitation a Host issues is written only while the credential that issued it is still the
  Host's, checked in the same write, and redeemed only while that Host has a credential; a relink
  deletes the old credential's. The Host left behind has no grants and goes with the 14-day removal
  of offline Hosts.
- When a Host's Daemon connects, the Server is no longer empty and drops any code it still holds,
  such as one a refused retry printed. The next time it is empty it prints a new one.
- The Server checks emptiness and changes the code under the database write lock, so a Host's
  registration or removal cannot interleave with a sweep that would leave an outdated code.
- `open` and `closed` never use a code, and neither does a Server that is not empty. `stoa try`'s
  local Server is `open`, so its own Daemon registers without one.
- The CLI sends the code from `--setup-code`. When the Server refuses a missing or wrong code and
  the install runs in a terminal, it explains where the code is and asks for it; otherwise it ends
  with that explanation and the `--setup-code` option. A Daemon from before setup codes sends none and
  shows the Server's message, which says to update Stoa on that Host and install again with
  `--setup-code`.

## Data plane access

Device session cookies and Daemon credentials never go to local endpoints. A local endpoint checks
the exact Origin on its own, and sends no Host resource information, Terminal output or file bytes
before authentication.

| Path | Credential | Scope |
| --- | --- | --- |
| Server relay (Terminal, Agent) | The browser's session cookie; the Daemon's bearer relay socket | The Server checks which Pane each frame belongs to ([Terminal](terminal.md), [Agent transport](agent-transport.md)) |
| Terminal loopback `127.0.0.1:57324` | A 30-second one-time ticket from `POST /api/terminal-routes/{paneId}` | A hash bound to the Pane, the attachment and the expiry goes over control and is consumed on first use |
| Terminal WebRTC | The offer goes through the same route API (cookie and Origin) | No ticket; the peer lasts until its [ending rules](terminal.md#webrtc) |
| Agent direct `127.0.0.1:57325` | A one-time ticket from `POST /api/agent-routes/{daemonId}`, renewed as a 90-second lease | That Host's whole Agent runtime ([Agent transport](agent-transport.md)) |
| Desktop native IPC | The Tauri bridge | The same user's local Daemon, whose `config.json` Daemon ID must match ([native shells](native-shells.md)) |
| File downloads | `GET /api/daemons/{id}/downloads/{sessionId}` (cookie) | The Daemon sends the file over a socket per request ([file downloads](file-downloads.md)) |
| Shared Pane | The guest cookie `__Host-stoa_share_{shareId}` (`stoa_share_{shareId}` on plain-HTTP loopback; sockets also check the Origin) | Only the link's Pane, through `/ws/shares/{id}/agents`, and only the commands its mode allows; downloads only of sessions that guest requested ([Agent Pane sharing](pane-sharing.md)) |
| Attachment upload | Upload messages on the Agent socket | Bound to the Pane and attempt, with the declared size and SHA-256 verified ([Agent transport](agent-transport.md)) |

## Client installations and Push

- Only a request with a device session and the Origin registers an installation
  (`POST /api/client-installations`) or unregisters one
  (`POST /api/client-installations/{id}/revoke`). The only accepted values are `platform: android` and
  `pushProvider: fcm`. The optional `notificationKey` is the app's public key that seals notification
  content ([sealed notification content](agent-status-notifications.md#sealed-notification-content)).
  The installation ID is a random UUID the Web made (`stoa.nativeInstallationId`). An installation is
  bound to the device that registered it and receives only the notifications that device would.
- A Push token is stored as a SHA-256 hash and an XChaCha20-Poly1305 ciphertext (random 24-byte
  nonce) under the key `STOA_PUSH_TOKEN_KEY` (32 bytes, unpadded base64url). The key must be set
  together with `STOA_FCM_SERVICE_ACCOUNT` or the Push relay settings
  ([Agent status and notifications](agent-status-notifications.md#push-relay)); with only one of them
  the Server does not start. With neither, Push is off.
- The Android Web unregisters its installation before logging out and when the OS notification
  permission is denied. When FCM answers `UNREGISTERED`, the Server unregisters it and deletes the
  ciphertext.
- The payload holds identifiers (`notificationId`, the Pane, Tab and Workspace IDs, the
  `/open?paneId=` route) and the content the Daemon sealed for that installation: a title and a body
  with the bounded preview of a completed reply or question and the Workspace, Tab and Host names. It
  never holds Terminal output, tool output or credentials. The content rules follow
  [Agent status and notifications](agent-status-notifications.md).

## Host key rotation and reset

When a device loses access through unregistering, expiry, leaving a Host or moving to another group,
the same transaction records the removal and starts a rotation. The existing members' relays are
dropped, while share links stay connected through their own share keys. The Daemon removes the
recorded devices from its local registrations, confirms, and activates a new generation
([key rotation](e2e.md#rotation)).

`stoa daemon reset-keys` requests a key reset from the Host. For a Host whose key file is missing,
the Host settings in the Web can also request one. When a remembered device approves, after seeing
how many Workspaces and closed items will go, the Server deletes the Host's data and changes its
identity. The Host's Agent sessions and files stay, and each device reconnects through a new
invitation ([reset](e2e.md#reset)).
