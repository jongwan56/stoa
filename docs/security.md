# Security model

What protects your work in Stoa, what the Server can and cannot see, and where the protection
ends. The design and its formats are in [End-to-end encryption](architecture/e2e.md),
[Authentication](architecture/authentication.md) and
[Agent Pane sharing](architecture/pane-sharing.md). Report vulnerabilities as
[SECURITY.md](../SECURITY.md) describes.

## Who holds what

| Party | Trusted with |
| --- | --- |
| **Host** (the Daemon and its Agent and Terminal Hosts, running as your user) | Everything: it runs your agents and shells and holds the Host key in `host-keys.json` in its state directory |
| **Your devices** (browser, Desktop app, Android app) | The Host keys of the Hosts they were invited to, kept as non-extractable WebCrypto keys |
| **Server** | Routing and access control. It stores structure and sealed values, and never holds a key that opens them |
| **The agent's provider** | What the agent sends it, exactly as when you use its CLI. Stoa adds nothing to that path |

The Server never decides who receives a key. A device gets a Host's key only through a link a
person opened, or from another of your devices that confirmed it through such a link:

- the Host's own invitation (`stoa daemon pair` or **Invite someone**) or the approval link a new
  Host's `stoa daemon install` prints, where the device and the Daemon confirm each other with the
  secret in the link's fragment;
- **Add a device** from one of your devices that already holds the keys, which seals them to that
  secret;
- a delivery from one of your devices that an **Add a device** link connected to this one. The two
  confirmed each other's keys with that link's secret, and from then on each passes the other the
  Hosts it gains, sealed with a key only the two of them can derive.

The fragment after `#` is never sent to the Server. So someone who steals a session cookie, or the
Server itself, can register another device or add one to your devices, but cannot give it keys.

## What is end-to-end encrypted

Between devices and Hosts, sealed with the Host key (AES-256-GCM, keys derived with HKDF-SHA256,
wrapped to each device with HPKE over P-256):

- Terminal input and output and Agent Pane streams: conversations, attachments, approvals and
  questions, file views and the file explorer.
- Requests from a device to a Host and their answers, including searches, Git and the Stoa
  assistant, whose voice session setup is sealed too.
- What the Server stores for a Host: the names of Hosts, Workspaces, Tabs and Panes, generated
  titles and descriptions, Pane contents and settings, recently closed items, maintenance details
  and Daemon error messages.
- Notification content. Desktop and browser notifications are sealed with the Host key; Android
  Push is sealed by the Daemon to a key the app keeps in the Android Keystore, so neither the
  Server, a Push relay nor Firebase can read the title or preview. An app without such a key gets
  a generic notification.
- Files shown in the page (image and document previews of Host files), sealed with a key for that
  view session.

Each relay attachment uses its own stream keys and counters, so the Server cannot replay, drop or
reorder frames inside it without breaking it. Host keys rotate when a device or person loses
access (unregistering, expiry, leaving a Host), and the next generation is signed by the Daemon's
identity key, so devices accept only keys the Host made.

A shared Agent Pane link carries its own secret in the fragment (`/s/<token>#<secret>`). The guest's
browser derives the stream key from it; the Server keeps only a hash of the token.

## What the Server sees

The Server keeps in plaintext what it needs to route and to manage access:

- IDs and structure: which Pane is in which Tab and Workspace on which Host, order, layout and
  split ratios, Pane kinds, revisions and timestamps.
- Sizes and timing of what passes through it, including when and how much you type in a
  terminal. Nothing is padded.
- Access: which devices and people use which Host, people's display names, device names and share
  guests' names, invitation and share states, and whether each Host is online.
- Platform, version and status of Daemons, and error codes.
- While a new Host waits for approval, the machine's hostname, platform and architecture that
  `stoa daemon install` sends, so that the approving device can recognize it. The Server clears
  them when the request is approved or denied, and once it has expired after ten minutes, at the
  next sweep, within about ten more minutes. The Host's display name, which you see afterwards,
  is sealed like the other names.
- Which of your devices confirmed each other with an **Add a device** link, and when one passes
  another a Host, though not the keys it passes.
- Hashes of session tokens, Daemon credentials, invitation codes and share tokens, never the
  values. Android Push tokens are encrypted with the operator's `STOA_PUSH_TOKEN_KEY`.

## Not end-to-end encrypted

Three features pass content through the Server in plaintext by design. The interface marks each
with an open lock and says so:

| Feature | What the Server can read |
| --- | --- |
| [Host web preview](architecture/host-preview.md) | Requests to and responses from the Host's `localhost` servers, and the preview's cookies |
| [File downloads](architecture/file-downloads.md) saved to disk | The file's bytes and name |
| [Job webhooks](architecture/jobs.md) | The webhook request's body and headers |

The browser Pane of the Desktop and Android apps opens ordinary websites directly on the device, so
it is not an exception.

## Sessions and requests

- A registered device holds an opaque random session token in an `HttpOnly`, `SameSite=Strict`
  cookie; the Server stores only its SHA-256. On an HTTPS Server it is
  `__Host-stoa_session` with `Secure`. On a Server whose public URL is plain-HTTP loopback
  (`127.0.0.1`, `::1` or `localhost`, as with `stoa try`), browsers would drop a `Secure` cookie,
  so it is `stoa_session` without `Secure`. The Web keeps no session credential in `localStorage`
  or `sessionStorage`, and the Desktop and Android shells use the same cookie, never a token of
  their own. A share guest's tab keeps that share link's secret in `sessionStorage`, so a reload
  reopens the share; it goes when the tab closes.
- Remembered devices expire after 14 days without use and temporary access after two hours.
  Unregistering clears the device's data from the browser.
- Every state-changing request and every WebSocket upgrade must carry an `Origin` equal to the
  Server's public origin; open sockets and streams end when their session is revoked or lapses,
  as soon as that happens. The Web's telemetry
  export, which a page may send as a beacon, also accepts a request whose `Origin` is `null` or
  missing when the browser marks it `Sec-Fetch-Site: same-origin`, which no page script can set.
- Hosts authenticate with a credential issued when they register, stored as a file only the user
  can read; replacing it (`stoa daemon install --relink`) needs a remembered device's approval.
  Who may register a new Host is the operator's choice (`STOA_HOST_REGISTRATION`: `approval` by
  default, `open` or `closed`).
- Invitation code and share link attempts are throttled per client address, and new Host
  registrations are limited per address.
- On the Host, the loopback endpoints for direct terminal and agent connections accept only
  single-use tickets that the Server issues to an authorized device, and send nothing before
  authentication.

## Handing links to the apps

An invitation or Host approval link opened in a browser can be handed to the Stoa app on the same
device, secret included. The page addresses it to an app of the
[distribution](../distribution/README.md) its Server was built for, which it learns from that
Server (`GET /api/app-handoff`), rather than to a scheme shared by every distribution. What the
handoff trusts differs by platform:

- **Android**: the verified App Link `<appLinkOrigin>/invite#<invitation link>`. Android opens it
  only in an app whose signing certificate the App Link origin lists in
  `/.well-known/assetlinks.json`, the distribution's `androidSigningCertificates`, so the handoff
  trusts that origin and those certificates. The invitation stays in the fragment, which no Server
  receives. When Android does not open the app (it is not installed, or the browser keeps the link),
  the link opens that origin's page in the browser, which says to install the app, never reads the
  fragment and takes it out of the address. The app takes no invitation
  through its custom URL scheme.
- **Desktop** (macOS, Windows): `<appUrlScheme>://invite?link=<invitation link>`. Any app installed
  on the computer can register the same scheme, and the operating system picks one of them, so this
  handoff trusts the apps installed there, as much as the browser and the files the invitation
  could be copied into. A distribution chooses a scheme of its own (`appUrlScheme`), so its page
  does not address another distribution's app; an app that registers the same scheme can still
  receive the link.

Pane links (`/open?paneId=`) carry no secret and go to both apps through `appUrlScheme`. Either
app, given an invitation for a Server it does not keep, asks before it adds the Server.

## What this does not protect against

- **A Server that serves altered code.** Devices run the Web that the Server serves. Whoever can
  change the running Server's code, or its Web files, can change the Web to leak keys. The
  protection is against leaks of the Server's storage, backups, logs and infrastructure, and
  against an operator reading what passes through, not against an operator who changes the code
  you run. Use a Server you trust to serve the published build.
- **Swapping sealed values.** A sealed value is bound to its Host and its kind of field, not to
  its exact place, so the Server could swap two sealed values of the same kind within one Host
  (recently closed items rely on copying them).
- **Metadata.** Structure, sizes, timing and names listed above.
- **A short window after access is removed.** Until the remaining devices learn of a key rotation,
  they may still send a few requests sealed with the previous key. The Server does not store or
  forward them, but a capture of them together with the removed device's key would open them.
- **A stolen session cookie** cannot read content, but it can act as that device on the Server:
  delete Workspaces, approve a Host's credential replacement, or approve resetting a Host's keys,
  which deletes that Host's data on the Server without revealing it.
- **Forks of a shared conversation.** Links forked from a share link derive their key from the
  parent link's secret, so another guest of the same link who also obtained the Server's relay
  traffic could read a fork's content. The Server's access control alone keeps guests out of each
  other's forks.
- **Your Host.** Anything that runs as your user on a Host can read what Stoa shows. Agents run with
  your permissions, and a guest of a writable share link acts on the Host with the permissions of
  the person who created the link.

## Operating a Server

- Put the Server behind HTTPS and let only the reverse proxy reach its listen address, since it
  takes the client address from `X-Forwarded-For` on loopback and private peers
  ([Self-hosted Server](operations/self-hosted-server.md)).
- The database holds no Host keys, so a backup of it cannot open what it seals, and restoring one
  cannot recover a Host's keys. A Host that loses `host-keys.json` starts over with
  `stoa daemon reset-keys`, a remembered device's approval and new invitations.
- A Push relay sees only the identifiers needed to deliver a notification and the sealed content,
  and stores nothing of it. To use one, the Server registers by serving a hash at
  `/.well-known/stoa-push-relay` on its public origin.
- Web, Daemon and Server telemetry carries no protected content. It is exported only to a
  collector the operator configures (`STOA_OTLP_ENDPOINT`); otherwise the Server discards it
  ([Telemetry](operations/telemetry.md)).
