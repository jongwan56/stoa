# Host web preview

Host web preview opens a development server listening on the Workspace Host's `localhost` (HTTP
and WebSocket) in a web preview Pane of the installed apps or in a new tab of an ordinary browser.
Both paths reverse-proxy through a wildcard subdomain isolated per session,
`b-<sessionId>.<STOA_BROWSER_BASE>`. The Server carries preview traffic without end-to-end
encryption, and the preview UI says so ("The Stoa Server can read preview requests and responses.").

The tunnel reader queues frames without waiting for individual preview clients. Each stream has
16 reserved frames. Further queued payloads share a 64 MiB budget per tunnel, with at most 1,024
queued frames per stream in total. A stream closes if its next frame would exceed either limit or
if a pending write makes no progress for 15 seconds. Other streams and heartbeats continue.

## Prerequisites

- The Server's `STOA_BROWSER_BASE` names an HTTPS origin whose host can carry wildcard subdomains,
  such as `https://preview.example.com`. Local development and QA can use
  `http://stoa.localhost:<port>`; any other plain-HTTP base, an IP address or a base with a path is
  refused at startup. Without it the feature is off and `POST /api/daemons/{daemonId}/preview`
  answers 409.
- The ingress (Caddy or another proxy) must forward HTTPS and WSS for
  `*.<STOA_BROWSER_BASE host>` to `stoa-server` with the `Host` header intact.
- The Daemon needs nothing extra: it uses its loopback port tunnel
  (`/ws/daemon/{daemonId}/browser`). A frame is a 27-byte `STB1` header and at most 64 KiB of
  payload. The Daemon only ever connects to literal loopback addresses (`127.0.0.1`, then `[::1]`),
  within 5 seconds.

## Discovering local servers

The globe in a Root Agent Pane header (the app bar on mobile) lists that session's local TCP
listeners. On desktop the globe follows the other header actions, visible on focus or hover and
while the menu is open. Choose a port to open `http://localhost:<port>/` through the same link
policy as a conversation link. Discovery never connects to a listener. Non-HTTP services can
appear too.

A visible window with an active Root Agent Pane shares one `agentServers` sealed Host RPC every
ten seconds across its splits. The Daemon caches results for five seconds.
It matches loopback and wildcard listeners (macOS `lsof`, Linux `ss`, Windows `netstat`) to the
nearest live Agent Host session PID in the process tree. Listeners on the provider CLI itself
are excluded. Its descendants and ACP terminal processes remain eligible. Ports with shared
ownership are omitted. A detached process with no remaining session ancestor cannot be attributed.
The reply contains only Pane IDs and port numbers. Discovery does not change the agent's launch,
tools or environment.

## Opening a preview

- A plain-HTTP `localhost`, `127.0.0.1` or `[::1]` link clicked in an Agent Pane (a conversation, a
  Subagent conversation, a Markdown file preview) or a Terminal opens on the Host of the Pane it came
  from. The same preview path is used even when the device itself is that Host. Guests of a share
  link have no Host preview access.
- An installed app opens it in a split Pane of the same Tab; on narrow screens it selects the new
  Pane. The address bar shows the Host's name and the `localhost` address rather than the preview
  domain. Back, forward and reload open the current address with GET. **Open in external browser**
  issues a new authenticated session for the current address.
- In apps with `browserPaneV1`, the **Browser** menu item creates an empty Pane whose address bar
  opens ordinary HTTP(S) addresses and `localhost` as top-level documents in a separate WebView.
  A local HTML file opened from an Agent uses the same browser surface. `localhost` goes through the
  authenticated gateway. All browser Panes on a device share one browser profile, separate from
  Stoa itself, so site logins and storage survive closing a Pane. When a site asks for a permission
  such as camera or microphone, the app asks per site as a browser does, and the OS asks for Stoa's
  own permission the first time an allowed one is used.
- In apps that support browser Panes, ordinary web links in Agents and Terminals also open in a
  browser Pane of the same Tab by default. Changing the device setting (Display and input › Links ›
  **Open web links in**) to **External browser** sends links to the system browser. A web link's
  context menu (also a long press in an Agent Pane) offers either choice regardless of the setting,
  and copies the address. A `localhost` address opened externally goes through an authenticated
  session of the preview gateway when it is on another Host, and opens as it is, without the
  gateway, when it is on the Host of the computer the Desktop app runs on (`localDaemonId`). A
  browser Pane's **Open in external browser** follows the same rule. A link's first navigation
  starts on the device where it was clicked.
- The Web outside an installed app opens an external preview in a new browser tab. To avoid popup
  blocking, it opens an empty tab during the user's gesture and navigates it when the preview
  answer arrives. A synced preview Pane offers **Open in new tab**.
- The Workspace stores the Pane layout and the first address. The Daemon also stores the last
  address per person and Pane, which a Pane opened or reactivated on another device reads. Navigation
  history stays per device. On Android without `browserPaneV1`, the preview uses a frame
  (`previewFrameV1`) or the system browser.

## Authentication and isolation

1. Only a session of a registered device with access to that Daemon (`access_grants`) may call
   `POST /api/daemons/{daemonId}/preview`, and the exact `Origin` is checked.
2. The Server creates an in-memory session (at most 64, 60 minutes idle, 8 hours at most) and a
   one-use grant valid for 60 seconds, and returns `{previewOrigin}/_stoa/open#<grant>`. The grant
   travels only in the URL fragment, so it never appears in an HTTP access log.
3. `/_stoa/open` removes the fragment, exchanges the grant through `POST /_stoa/auth` for a cookie
   of that session (`__Host-stoa_preview`, or `stoa_preview` for local HTTP development;
   `HttpOnly; SameSite=Lax`), registers and activates the `/_stoa/sw.js` Service Worker for the root
   scope (`/`), and goes to the requested path.
4. Preview requests are handled by the `host_preview::dispatch` middleware, outside Stoa's `/api/*`,
   `/ws/*`, static Web assets and CSP. The original device session and its Daemon access are checked
   again on every request, as soon as a change to sessions or grants commits, and when the device
   reaches its idle lapse, so signing out, revoking the device, changing access or the device
   lapsing ends open preview sessions and streams in progress at once.
5. Upstream requests lose Stoa's cookies (the device session cookie and the preview cookies
   `__Host-stoa_preview`, `stoa_preview`, `__Host-stoa_preview_site` and `stoa_preview_site`) and
   any `X-Forwarded-*` headers. Upstream `Set-Cookie` headers with those reserved names are
   refused, and their `Domain` attribute is removed. The device session cookie is
   `__Host-stoa_session`; a Server whose public URL is plain-HTTP loopback, as under `stoa try`,
   uses `stoa_session` without `Secure`, and both names are reserved.

Embedding the preview in a frame is enabled when the preview origin and the Stoa origin both use
HTTPS and share a registrable domain. A separate site or a local HTTP setup opens in a native Pane
or an external browser instead. A preview needs cookies and Service Workers to be available. Stoa's
CSP allows frames under the configured preview domain. A Pane session allows the Stoa Server's exact
origin as a frame ancestor while keeping the development server's own CSP and `X-Frame-Options`
restrictions. The frame is sandboxed to allow scripts, forms and its own origin only. Address
notifications are accepted only from that frame and origin and are used only for the address bar
and navigation history. Closing the Pane surface ends the current device's preview session and
streams. Reloading keeps the cookie of a live session and issues a new one for the current address
when the session has expired.

## Continuing on another device

- The Host receives what a Pane navigated to: Host previews, local HTML files and ordinary HTTP(S)
  addresses. For an ordinary web address it stores the scheme, host, port and path, dropping the
  query and fragment. The Server checks the registered device's access to the Host and that the Pane
  is on that Host, and forwards the person ID taken from the requesting device to the Daemon. When a
  device joins another person through an invitation, its existing preview sessions are revoked.
- The Daemon stores the `HttpOnly` cookies a previewed web app sets, per person, port, name and path,
  in its local database. The gateway uses a copy for each active preview, and a web app setting or
  deleting a cookie reaches the Daemon first. That person's other previews open on the same Server
  apply the change from their next request.
- A synced cookie is sent only to its original Host port and cookie path, honoring `Secure`,
  `SameSite` and its expiry. A login cookie without an expiry lasts 8 hours. For requests without
  Fetch Metadata, the gateway confirms where a request came from with the preview origin's
  `SameSite=Strict` site cookie, or the exact `Origin` or `Referer`. Stoa's device cookie, cookies
  set from JavaScript and page storage are not shared.

## Intercepting hard-coded localhost ports

When a previewed page's JavaScript or HTML calls another `localhost`, `127.0.0.1` or `[::1]` port
directly, such as `http://localhost:3000/api` or `ws://localhost:8080/ws`, the call still reaches
the Host within the same preview session.

- **Primary and secondary ports.** The port opened first is served directly at the preview origin's
  `/`; other ports route through `/_stoa/p/<port>/...` on the same origin, so the session cookie
  still applies.
- **Service Worker (`/_stoa/sw.js`).** Served with `Service-Worker-Allowed: /` to control the root
  scope, it intercepts `localhost`, `127.0.0.1` and `[::1]` requests that pages and Web Workers make
  through `fetch`, XHR, `<img>`, `<script>`, `<link>`, CSS `url()` and navigation, and sends them to
  the primary port (`/...`) or to `/_stoa/p/<port>/...`. Root-relative requests (`/assets/...`) from
  a secondary port's page (`/_stoa/p/<port>/...`) keep that port, taken from the `referrer`.
- **Document-start runtime shim.** The Server injects a script with a per-request CSP nonce right
  after `<head>` in HTML responses, and prepends the same shim to JavaScript responses with
  `Sec-Fetch-Dest: worker` or `sharedworker`. Upstream requests carry
  `Accept-Encoding: identity` so that compression never makes the Server skip the injection; the
  ingress compresses the outside leg. The shim intercepts `WebSocket`, `EventSource`, `fetch`,
  `XMLHttpRequest.prototype.open`, `navigator.sendBeacon`, `Worker`, `window.open`, `<a>` clicks,
  `<form>` submissions and `<iframe>` `src` at runtime.
- **Header and CSP rewriting.** `Host` becomes `localhost:<targetPort>`, and `Origin` and `Referer`
  become the Host's loopback address on the way in. On the way out, `Location` redirects (including
  to other ports), `Access-Control-Allow-Origin` and `localhost` sources in the CSP are mapped back to
  the preview origin or `'self'`.

## Limits

- Only plain HTTP and WS development servers are supported, not self-signed `https://localhost`
  servers.
- In an ordinary browser tab, JavaScript that navigates directly with
  `window.location.href = "http://localhost:<other port>"`, code that checks
  `window.location.hostname === "localhost"`, and apps that register their own root Service Worker
  are constrained by the preview domain.
