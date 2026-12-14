# Sharing an Agent Pane

A share link opens one Root Agent Pane to show its conversation or to let someone continue it.
Whoever has the link sees that Pane alone on a browser page of that Server, without registering a
device. A member who uses the Pane's Host and opens the link sees the same shared page, in the
link's mode; it never hands over to the app.

The Server checks a share's access and expiry by ID; the Daemon, which opens the content, decides
on commands, forks and downloads. A member's stored Pane names, providers and paths are not in share
lists or approval answers.

## Links

- A link is `{public URL}/s/{token}#{S}`. The token and the share secret `S` are 32 random bytes
  each. The Server stores only the token's SHA-256 hash and its last four characters (`hint`, to
  tell links apart in a list) in `pane_shares`, so a link can be copied only when it is made.
- The guest page removes the fragment and keeps `S` in the browser tab. The device that made the
  link sends the Daemon the derived key with `rpc.shareKey`.
- Each link has a mode and an expiry, and a Pane can have several links.

| Mode | What a guest can do |
| --- | --- |
| `read` (Read-only) | See the conversation and its earlier history, Subagent conversations, conversation search and images sent in the conversation |
| `write` (Can write) | Act as a member would inside that Pane: send messages and attachments, answer approvals and questions, interrupt, change model and mode, rewind, view and browse files, fork beside the original Pane |

- The expiry is chosen when the link is made: 1 hour, 1 day, 7 days or 30 days. There are no links
  without one.
- A link ends when it expires, when it is revoked (`POST /api/shares/{id}/revoke`) or when its Pane
  is gone. Closing the Pane or turning its conversation into a draft deletes the Pane row, and with
  it the links and guests (`ON DELETE CASCADE`); a Pane reopened from Recently closed has no links.
  A link opens only while its Pane is a Root Agent. The device sweep, every 10 minutes, deletes
  expired links.
- An ended, unknown or wrong link answers the same 404.

## Making and managing links

| API | Authentication | What it does |
| --- | --- | --- |
| `POST /api/panes/{paneId}/shares` | Device session and Origin; 403 for a temporary device | Makes a link to a Root Agent Pane from `{mode, lifetime}` and returns the URL once |
| `GET /api/panes/{paneId}/shares` | Device session | The Pane's open links and each link's guests (name, first and last access) |
| `GET /api/daemons/{daemonId}/shares` | Device session | Every open link of the Host |
| `POST /api/shares/{shareId}/revoke` | Device session and Origin | Deletes the link and closes its guests' sockets at once |

Only a device that uses the Pane's Host may call these; anyone else gets 404. The bundle of the
device that made the link receives the notifications for guests' requests ([Notifications](#notifications)).

## Guests

- **Opening.** `POST /api/shares/open {token, guestName?}` (Origin required) checks the link and
  creates a guest session. A `write` link opens only with a name (1–64 characters) and otherwise
  answers `nameRequired`. Attempts are limited per client address by the same rule as invitation
  codes, on a counter of their own ([attempt limits](authentication.md#attempt-limits)).
- **Session.** A guest session is a 32-random-byte token in the cookie
  `__Host-stoa_share_{shareId}` (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Max-Age`);
  a plain-HTTP loopback Server such as `stoa try` names it `stoa_share_{shareId}` without `Secure`,
  as it does the session cookie ([authentication](authentication.md)).
  Each link has its own cookie, so one browser can be the guest of several links, and the session
  ends when the browser closes. The Server keeps only its hash, the name and access times in
  `pane_share_guests`.
- **Viewing.** `GET /api/shares/{shareId}` gives the guest page what it needs: the Pane ID, mode,
  `keyShareId`, expiry, whether the Host is connected and the guest's name. The title and provider
  come from the stream the guest opens.
- A guest session works for no other API, nor for the control socket, Terminals or direct routes.

## Guest Agent socket

`/ws/shares/{shareId}/agents` is the Agent relay, upgraded with Origin and that link's guest cookie.
It uses the frames and attachment rules of the device socket `/ws/agents`
([Agent transport](agent-transport.md)), with these differences:

- It attaches only to the link's Pane; attaching to any other Pane closes just that attachment.
- After opening the sealed command, the Daemon decides by mode with `stoa_protocol::share_command`.
  `read` passes only `attach` and `detach`, `history`, `attachmentDownload` and the read-only
  `protocol` requests (`agent.timeline.search`, `agent.provider_subagents.list` and `timeline.get`,
  `list_commands`, `get_providers_snapshot`). `write` blocks `openSubagent`, `createDraft` and any
  `forkAgent` that is not `beside`, because they make Panes the guest cannot see. Both modes block
  `saveNativeSettings`: the agent's own settings belong to the Host's owner, outside the Pane, so a
  guest's choices apply to the session only. A blocked command is answered with a
  `share_forbidden` receipt.
- The link is checked again on every attach and every 60 seconds, and the socket closes at the
  expiry and the moment the link is revoked.
- A download session in the result of a guest's `attachmentDownload` is remembered for that link
  (10 minutes, at most 4,096). The guest fetches only those with
  `GET /api/shares/{shareId}/downloads/{sessionId}`.

## Forks

A `write` guest's `forkAgent` opens only beside the original Pane. When the Host sends that
command's `forkCreated` and the Daemon reports the new Pane, the Server makes a link to the fork
with the same mode, expiry, maker and `keyShareId` (`forked_from`). The guest takes that link with
`POST /api/shares/{shareId}/forks/{paneId}/open`, which gives a guest session under the same name;
a fork someone else opened cannot be taken this way. The fork's link appears in the Pane's share
list and is revoked separately.

## Web

- **Making.** Share… in a Root Agent Pane's header, the compact Pane menu and the sidebar's Pane
  menu opens the Workspace's one share dialog (`PaneShareHost`). It chooses the mode and expiry and
  makes the link; the URL shows only while the dialog stays open. The same dialog and Share links in
  Host settings list the open links and revoke one after confirmation.
- **Shared page.** `App` sends `/s/{token}` and `/shares/{id}…` to the shared page (`ShareApp`)
  before any other screen. It uses no bootstrap, control socket, device settings or client
  telemetry, and follows the system theme. `/s/{token}` calls `POST /api/shares/open` (after the
  name for a `write` link) and then replaces the address with `/shares/{id}`. Every 30 seconds, and
  whenever the Agent connection drops, it reads `GET /api/shares/{id}` again to reflect the Host's
  connection and the link's end.
- **Conversation.** The page renders the same `AgentSurface` as a member's Agent Pane over the guest
  socket (`/ws/shares/{id}/agents`). Read-only, it draws as the `sheet` host, with a model and
  status line in place of the composer and without approval and question cards, fork or rewind. A
  guest's requests send no device activity.
- **New browser tabs.** Subagent conversations, the file viewer, the file explorer and forks open
  at `/shares/{id}/open/{handoffId}`. The Server checks that share's guest cookie; the address
  carries only a 16-random-byte base64url ID. The new tab asks for the ID over the same-origin
  `BroadcastChannel("stoa-share-handoff")`, and the original tab answers within 60 seconds with
  the target, the link's key secret and `keyShareId`. The new tab keeps them in its
  `sessionStorage`, so it can reload at the same address. When the original tab is gone or the
  request expired, the new tab shows Reopen it from the shared conversation: with that share's
  secret in this tab, Open shared conversation returns to `/shares/{id}`; without it, the page says
  to open the share link first received again.

| Action | What the new tab receives |
| --- | --- |
| Subagent conversation | The Subagent conversation ID, drawn read-only in the shared Pane; the parent agent opens at `/shares/{id}` |
| File viewer (`write`) | The working directory, file path and line |
| File explorer (`write`) | The working directory and the path to browse |
| Fork (`write`) | An empty tab opens first and moves to that share's handoff address once the fork's link is ready; the new tab receives the fork's share ID |

  The file screens draw over the shared Pane's Agent connection without a separate work Pane, so
  file contents and browsing work but a work Pane's file download does not. A read-only link's file
  address shows only a notice. The page refuses new drafts and closing the Pane.

## Notifications

A guest's `send` records the link maker's bundle as a participant in the work, so that turn's
completion and questions go to the participants' devices and to every device that receives all
notifications ([Authentication](authentication.md#devices-and-invitations)). When all of the maker's devices are
gone, the requester is cleared and the notice goes to every device that uses the Host. Guests
receive no notifications.
