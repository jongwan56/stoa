# Native shells

The Desktop shell (Tauri 2, macOS and Windows) and the Android shell (Capacitor 8) show the hosted Web
that the Server serves, and add through a narrow bridge only what a browser cannot do reliably. A
shell owns no product screens, sync model or Agent and Terminal state of its own. A plain browser,
with no bridge, is a normal environment with no capabilities. Window chrome follows
[DESIGN.md](../../DESIGN.md); building and shipping follow
[Native app delivery](../operations/native-app-releases.md) and
[Android release](../operations/android-release.md).

## Server origins

- Desktop keeps a list of Server origins the person added ([Server list](#server-list)). For each
  registered origin it adds at runtime a Tauri capability that grants `server-bridge.json` (webview
  `main`, `local: false`, macOS and Windows) to that origin only. Capabilities cannot be removed, so a
  Server removed while the app runs keeps its capability until restart; the app's command handler
  therefore checks before every command that the calling page is the bundled page or a page of a
  still-registered Server (`origin::may_invoke`). No Server origin is bundled. Only a debug build can
  open a local Server, through the [debug origin](#debug-origin).
- Android keeps a Server list too ([Android Server list](#android-server-list)). The activity is
  created with the chosen Server as Capacitor's `server.url`, so the bridge opens to that one Server
  only (`cleartext: false`, `androidScheme: https`, and in the manifest
  `usesCleartextTraffic="false"` and `allowBackup="false"`).
- A device registers with the same HttpOnly cookie session as a browser; the WebView keeps cookies per
  origin. A shell never hands cookies, a Daemon credential or a Push token to JavaScript. The Desktop
  control carrier and Android downloads use the current Server's cookie. The native Daemon picker
  reads each registered Server's list with that origin's session.
- Where WebMessageListener is available, Android removes Capacitor's legacy `androidBridge`
  JavaScript interface, so only the allowed origin's main frame reaches the bridge. It then also
  handles HTTPS subframe navigation inside the WebView instead of as an external intent, and
  advertises `previewFrameV1`, which the hosted Web uses for framed previews where browser Panes are
  unavailable ([Host web preview](host-preview.md)).
- `browserPaneV1` shows a bridgeless child WebView in place of a Pane's content. Desktop creates the
  Wry child WebView directly, leaving the Tauri `main` WebView's layout as it is. A child WebView over
  the page is not clipped by the Pane's CSS, so the Web passes its `layout` together with the inner
  radii of the corners that touch the clipping ancestor (`radii`, clockwise from top left), and the
  shell clips to the same corners: a layer mask on macOS, a container window region on Windows and a
  view outline on Android. Android clips to a single rounded rectangle, which works before API 33, so
  it supports one rounded corner, two on one side, or all four, with equal radii. Android offers
  browser Panes only where the WebView supports `MULTI_PROFILE`.
  - The browser profile is a separate `WKWebsiteDataStore` identifier on macOS (macOS 14 or later, the
    app's minimum), a `BrowserProfile` folder in the app's local data on Windows, and the
    `stoa-browser` profile on Android.
  - Site permission requests are confirmed by a Stoa prompt on macOS (camera, microphone) and Android
    (camera, microphone, location, MIDI, protected content), and the answer is remembered until the
    app process ends. On Windows the WebView2 prompt asks and the profile stores the answer. The macOS
    app has the microphone and camera entitlements.
  - Android's system limits on plain HTTP apply; Host previews use the HTTPS gateway.
  - A page that needs pop-up windows or downloads can be opened with **Open in external browser**.
    Stoa dialogs appear above the child WebView.
- Web and mail links use the browser and mail app. A pressed device link shows the actual
  address for confirmation before handing it to the operating system. A plain phone number
  opens the dialer directly. Web opens a separate browsing context, Desktop uses `external_url_open`
  with `appLink`, and Android uses `openAppLink` with a dial, compose or browsable view intent.
  The native handlers reject file and network share addresses, script, internal and intent payloads. File links stay on the Host.
  The Web reports a missing handler only when the platform identifies that failure.

## Bridge handshake

The Web reaches Tauri and Capacitor APIs through `apps/web/src/native-bridge.ts` and a few feature
modules (`control-socket.ts`, `native-notifications.ts`, `native-push.ts`), and uses them only after
checking the handshake's capabilities or platform. The first call is a side-effect-free handshake:
`invoke("native_environment")` on Desktop, the plugin's `StoaNative.environment()` on Android.

```ts
interface NativeEnvironment {
  protocolMajor: number;      // 2
  protocolMinor: number;      // Desktop 18, Android 11; informational
  shellVersion: string;
  platform: "macos" | "windows" | "android";
  appOrigin: string;
  capabilities: NativeCapability[];
  windowChrome?: { kind: "systemOverlay" | "systemTitlebar"; leftInset: number; rightInset: number; height: number } | null;
  localDaemonId?: string | null; // Desktop: this computer's installed Daemon, told only to that Daemon's Server's pages
}
```

- If `protocolMajor` is not 2, the Web does not use the bridge and says "Update the installed Stoa
  app."
- The handshake is rejected when `appOrigin` differs from `window.location.origin` or a field is
  malformed. The Web drops capabilities it does not know and uses the rest, because each Server serves
  its own Web and a newer shell may open an older Web. On Desktop, `appOrigin` is the registered
  Server origin of the calling page.
- The Web tells bridge errors apart by `NativeBridgeError` code: `unavailable`, `unsupported`,
  `denied`, `invalid`, `disconnected` and `internal`. If the handshake fails, the Web uses no native
  features and reports the error.
- The result is reflected on `html` as `data-client` (`web`, `desktop` or `android`),
  `data-native-platform` and `data-native-shell`, and in the variables
  `--native-caption-inset-left`, `--native-caption-inset-right` and `--native-caption-height`.

| Capability | Shell | Feature |
| --- | --- | --- |
| `windowV1` | macOS, Windows | The Web draws the macOS top drag area on screens without the app shell |
| `systemWindowControlsV1` | Windows | A Win32 native caption overlay and the WebView2 non-client area handle dragging and the caption buttons |
| `controlSocketV1` | macOS | Native carrier for `/ws/client` ([Connection recovery](../operations/connection-recovery.md)) |
| `terminalIpcV1` | macOS, Windows | Terminal IPC to this computer's Daemon ([Terminal](terminal.md)) |
| `agentLoopbackV1` | macOS, Windows | Agent direct carrier to the local Daemon ([Agent transport](agent-transport.md)) |
| `opaqueAgentCarrierV1` | macOS, Windows | The Agent carrier checks only the routing header and passes the rest to the Daemon unchanged |
| `appLinkV1` | macOS, Windows, Android | Open a pressed device link after checking its scheme |
| `fileOpenV1` | macOS, Windows | Open a file of this computer's Host in its default app, or show it in the file manager ([File downloads](file-downloads.md)) |
| `localMediaV1` | macOS, Windows | Stream playable video and audio files of this computer's Host directly from disk via `host_media_open`/`host_media_close` and the `stoa-media` protocol ([File downloads](file-downloads.md#video-audio-image-and-pdf-local-preview)) |
| `localPreviewV1` | macOS, Windows | Extends `localMediaV1` to all local binary file previews: images over `stoa-media` (`img-src`), file size in `host_media_open`, and bounded PDF range reads over base64 IPC (`host_media_read`) ([File downloads](file-downloads.md#video-audio-image-and-pdf-local-preview)) |
| `downloadV1` | macOS, Android | Save downloads: macOS with a completion event, Android through `DownloadManager` |
| `downloadStatusV1` | Android | Status of system downloads for the download panel ([File downloads](file-downloads.md)) |
| `imageDownloadV1` | macOS, Android | Save the original an image viewer loaded. macOS takes a blob URL from a registered Server's page and saves it to Downloads; Android saves the bytes it gets through `saveImage` to the public Downloads (Android 10 and later) or the app's own Downloads |
| `browserPaneV1` | macOS, Windows, Android with `MULTI_PROFILE` | Browser Panes in a bridgeless child WebView ([Host web preview](host-preview.md)) |
| `previewFrameV1` | Android with WebMessageListener | HTTPS subframes stay in the WebView, for framed previews ([Host web preview](host-preview.md)) |
| `notificationV1`, `questionNotificationV1`, `errorNotificationV1` | macOS, Windows | Native notifications for completion, questions and errors ([Agent status and notifications](agent-status-notifications.md)) |
| `notificationDismissV1` | macOS, Windows | Withdraw native notifications of events already read ([Agent status and notifications](agent-status-notifications.md#desktop-notifications)) |
| `lifecycleV1` | Android | Active and pause events, and the system Back |
| `keyboardHapticsV1` | Android | Terminal key haptics |
| `hapticsV1` | Android | Haptics when a long press lifts a row and when a switch is flipped |
| `pushV1` | Android | FCM registration and unregistration |
| `sealedPushV1` | Android | Open notification content sealed to a Keystore notification key; the Web sends `notificationKey` at registration |
| `deepLinkV1` | macOS, Windows, Android | App Links (Android), links in the distribution's URL scheme (`open`, `servers`, and `invite` on the Desktop) and launch URL |
| `releaseDownloadV1` | Android | Download this Server's release files (`/downloads/<product>/<platform>`) with Android's download manager; the `download` method that saves Host files takes this path too ([Version notices](version-notices.md#release-downloads)) |
| `serversV1` | macOS, Windows, Android | Manage Server connections from Add Host in Settings and device registration: Desktop `servers_list`, `server_open`, `launcher_open`; Android `servers`, `serverOpen`, `launcherOpen` |
| `sealedDaemonPickerV1` | macOS, Windows, Android with WebMessageListener | The Daemon picker across registered Servers: Desktop `daemon_picker_open`, Android `daemonPickerOpen` |
| `inviteFragmentV1` | macOS, Windows, Android | Keeps the fragment of `/pair/{code}` and `/install/approve/{code}` links all the way to the hosted Web |
| `invitationConfirmV1` | macOS, Windows, Android | The invitation page asks once whether the person already confirmed it on the app's own screen (Desktop `invitation_confirmed`, Android `invitationConfirmed`); a link that arrived any other way never is |
| `appUpdateV1` | macOS (Apple Silicon), Windows (x64), Android 8 and later | The installed app updates itself from the release its Server offers ([App update](#app-update), [Android app update](#android-app-update)). A Desktop app run from a build directory does not advertise it |
| `processMetricsV1` | macOS, Windows | Memory and CPU of the main window's WebView process (`webview_process_metrics`), read by the Web for each OpenTelemetry metric export ([Desktop diagnostics](../operations/desktop-diagnostics.md#webview-process-metrics)) |
| `systemActivityV1` | macOS, Windows | Milliseconds since the last input anywhere in the OS, and whether the screen is locked (`system_idle_ms`): CoreGraphics session and HID idle time on macOS, `OpenInputDesktop` and `GetLastInputInfo` on Windows. The Web uses it for Desktop presence, which holds back Android Push ([Agent status and notifications](agent-status-notifications.md#android-push)) |

The bridge offers no generic filesystem, process execution, shell commands, arbitrary HTTP or
sockets, clipboard reads, or opening of arbitrary URLs.

- Desktop registers each command in the `server-bridge` capability: `native_environment`,
  `external_url_open`, `host_file_open`, `host_media_open`, `host_media_read`, `host_media_close`, `browser_pane`, `control_*`, `terminal_*`, `agent_*`,
  `notification_*`, `deep_link_take`, `servers_list`, `server_open`, `launcher_open`, `daemon_picker_open`,
  `diagnostics_heartbeat`, `webview_process_metrics`, `system_idle_ms`, `app_update_check`,
  `app_update_install`, event listening, and the core permissions to close, minimize, maximize, drag
  and theme the window.
- The bundled start page gets `servers_list`, `server_add`, `server_remove` and `server_open` from the
  `start-servers` capability, and on macOS window dragging and double-click zoom from the `start-page`
  capability. The Host menu runs in a child WebView with no Tauri commands.
- Commands that reach this computer (`terminal_open`, `agent_open`, `host_file_open`, `host_media_open`, `host_media_read`, `host_media_close`) work only when
  the calling page has the same origin as `server_url` in this computer's Daemon `config.json`.
  Another Server's pages cannot reach this computer's Daemon or files directly.
- Android plugin methods are `environment`, `browserPane`, `keyboardHaptic`, `haptic`, `download`,
  `downloads`, `cancelDownload`, `dismissDownload`, `saveImage`, `notificationKey`, `servers`,
  `serverAdd`, `serverRemove`, `serverOpen`, `launcherOpen`, `daemonPickerOpen`, `appUpdateCheck` and
  `appUpdateInstall` (with its `appUpdate` event), alongside Capacitor's App and PushNotifications
  plugins.

## Daemon picker

- With one registered Server the Web shows a dropdown when there are multiple Hosts.
  With multiple registered Servers,
  Desktop and Android display the same bundled [Host menu](../../apps/desktop/start/daemon-picker.html)
  in a transparent child WebView over the workspace. Opening it keeps the main window and page in
  place. Clicking outside, Escape, Android Back, resizing or navigating away dismisses the menu.
  On macOS, `⌘W` and `⇧⌘W` dismiss it too.
- The Web passes the trigger's position as fractions of the viewport, the language and theme in
  `anchor`. For Servers using the original `sealedDaemonPickerV1` request without `anchor`, the
  menu opens at the lower left in the system language and theme. Older apps ignore the extra field.
- Only the bundled menu can send load, close and selection messages. Selection is an index into
  the app's in-memory list. On Windows the main and hidden Server WebViews share WebView2 environment
  options and storage. The menu has a separate profile.
- The current page passes the Hosts the Web has open (name, ID and connection state) through the
  bridge. Each other registered Server's list is opened in a hidden WebView restricted to that origin,
  with that origin's key. Each WebView passes only its own list to the picker, and no origin's list is
  returned to a hosted page. The picker keeps the lists in memory on the device. A Server whose session
  has ended drops out of the list. If an older shell does not advertise `sealedDaemonPickerV1`, the Web
  asks for an app update.
- Choosing a Daemon of the same Server passes only its ID to the current page. Choosing another
  Server's Daemon makes the app open that origin's `/#daemon=<id>`; the Web clears the fragment and
  selects the Daemon only if the bootstrap contains it. Both Servers need a hosted Web that supports
  this.

## Desktop

### Window

- The window has one Tauri WebView, `main`. It opens the bundled [start page](#start-page) first; if a
  Server was opened last, that page `location.replace()`s to the Server's origin to load the hosted
  Web, leaving no history entry to go back to. Otherwise the start page shows the Server list.
- The WebView sits inside the window content view that wry creates, so keys WebKit does not handle go
  only to the menu. Tauri's `unstable` feature (multiwebview) would attach the WebView as a child of a
  tao view, where such keys (→ at the end of a field, for example) reach tao's text input and type
  control characters (U+001C–U+001F) into the field. That feature therefore stays off.
- The first launch opens a centered 1280×820 window. The minimum size is 720×480 on macOS and 500×480
  on Windows.
- Size, position, zoom (macOS zoom, Windows maximize) and macOS full screen are saved to
  `window-state.json` in the app config directory and restored on the next launch. They are written
  when the window closes and when the app exits; visibility is not saved. Frames are stored in macOS
  points or Windows virtual-screen pixels, shared by all displays, and intermediate frames during zoom
  and full-screen animations are discarded. A restored frame is moved and shrunk into the work area of
  the display it overlaps most, or centered on the current display if that display is gone. The window
  applies its frame and zoom while hidden, then appears, and enters full screen after appearing.
- Window and WebView backgrounds use the Web's window background for the window appearance
  (`#f2f2f3` light, `#0e0e10` dark) and follow appearance changes. The page sets the window appearance
  from the account theme (`core:window:allow-set-theme`) and hands it back to the system for the
  system theme, so the traffic lights, AppKit menus and scrollers match the app. The macOS WKWebView
  draws no white background of its own, so the window color shows through and there is no white flash
  before or between pages.
- The native window title follows the page's `document.title`, or `Stoa` when empty. It appears in the
  macOS Window menu, Mission Control and the Windows taskbar, and is not drawn inside the window.
- macOS uses an overlay title bar with the title hidden and pins the traffic lights to the Web header
  row. Windows puts a Win32 native caption overlay over a `decorations: false`, `shadow: true` window
  for the minimize, maximize/restore and close buttons and the Windows 11 Snap Layouts
  (`HTMAXBUTTON`), and reports its insets and height to the Web as `windowChrome`. If installing the
  overlay fails, the default decorations come back and the kind is `systemTitlebar`.
- In macOS full screen, AppKit hides the traffic lights. When the window enters or leaves full screen
  (before AppKit's animation) and after an app-origin page loads, the shell toggles the
  `data-native-fullscreen` attribute on `document.documentElement`; while it is set, the Web leaves no
  space for the traffic lights. This signal is not a capability.
- Files dropped from outside skip the native handler and go to the Web's attachment flow. On Desktop
  the Web blocks the WebView's default dragging and context menu and opens only the app's and the Agent
  Pane's menus (`desktop-interactions.ts`). macOS turns off Force Touch link previews and Writing Tools
  (macOS 15 and later), including the Writing Tools button AppKit would show beside a selection in a
  read-only conversation.
- Windows WebView2 uses Fluent overlay scrollbars (WebView2 125 and later) and turns off general
  autofill. Release builds also turn off the browser shortcuts (find, print, reload, zoom, DevTools,
  back and forward); debug builds keep DevTools reachable.
- Notifications use the device session's SSE and the native notification API. Clicking one shows and
  focuses the window and opens that Pane through the `/open?paneId=` deep link. Windows diagnostics
  follow [Desktop diagnostics](../operations/desktop-diagnostics.md).
- Links in the [distribution](../../distribution/README.md)'s URL scheme (`appUrlScheme`, `stoa` for
  the official app, written `stoa://` here). The Tauri config's `plugins.deep-link.desktop.schemes`
  names it and the bundler registers it (`CFBundleURLTypes` on macOS, the installer's
  `Software\Classes\<scheme>` on Windows); the app's `build.rs` stops a build whose scheme is not the
  distribution's, and the app reads only that scheme. A session single-instance named pipe forwards
  links on Windows. They support `stoa://open?link=<https://.../open?paneId=uuid>`,
  `stoa://invite?link=<invitation link>`, and `stoa://servers`; any app on the computer can register
  the same scheme ([handing links to the apps](../security.md#handing-links-to-the-apps)).
  `stoa://open` opens only Servers already in `servers.json` (never auto-adding an unknown Server):
  when that Server is already ready in the window (`deep_link_take` called), the shell emits
  `stoa-deep-link` directly without a reload;
  otherwise it navigates through the start page with `?origin=...&paneId=...`. `stoa://invite` for a
  Server already in `servers.json` opens the invitation page there, which asks the person once. For
  another Server the start page asks first (`?invitation=`), since a link never adds a Server by
  itself: it names the Server and what the invitation does ([invitation preview](authentication.md#devices-and-invitations))
  with only **Connect** and **Cancel**, Connect enabled once the preview of the invitation on screen
  answers. A link pasted into the start page's **Add Host** goes through the same screen; a pasted
  Host approval link opens its approval page on a Server the app keeps, and on another says the app
  cannot approve there. Connect adds the Server and opens the
  invitation page through `server_open`, which records the exact link, secret included, in memory
  for two minutes; the page then asks `invitation_confirmed`, which answers once and only for that
  link, and completes the registration without another press. Cancel shows the Server list.
- The mouse back and forward buttons on macOS and Windows navigate within the window, like Android Back
  ([Back navigation](#back-navigation)).

### Start page

`apps/desktop/start/index.html` with `launcher.js` is a page without a framework. Its strings come from
an English and Korean catalog in the page, chosen by `stoa.language` in `localStorage`, otherwise by
`navigator.languages`, and English otherwise. It receives the Server origin to open as `?origin=`, and
when it was reached from an invitation link, that Server's registration page as
`&path=/pair/<code>` or `&path=/install/approve/<code>`. The link's fragment stays in the start
page's own URL fragment and is appended when navigating to the registration page; the health check and
the registration page's HTTP requests never carry it. Without `origin` the page shows the
[Server list](#server-list).

- The page shows the connection state with **Try again** and **Server list** right away.
- It sends `fetch(origin + "/api/healthz", { credentials: "omit" })` with an 8-second timeout. Only
  the Server's health check sends `Access-Control-Allow-Origin: *`, so the page can read the status,
  and only a 2xx response leads to `location.replace(origin + path)` (`path` defaults to `/`). An error
  a proxy returns in the Server's place during a deployment or outage (a Caddy 502, say) carries no
  CORS header and counts as unreachable. The request is simple (no preflight) and the Server answers
  it `no-store`. WebKit leaves this page in place after a failed navigation, so if nothing changes
  within 15 seconds the page returns to the offline state.
- When the Server cannot be reached, the page centers "Can't connect to the Stoa Server", a one-line
  hint, **Try again** and **Server list**. **Try again** during an attempt cancels the health check or
  navigation in progress and starts a new one; opening **Server list** cancels it too. After a failure
  the page retries by itself, doubling from 2 to 30 seconds, and tries at once when the network comes
  back or the window becomes visible while idle.
- Window dragging: on macOS the whole page is a Tauri drag region (`deep`), and the `start-page`
  capability grants only `core:window:allow-start-dragging` and
  `core:window:allow-internal-toggle-maximize`. On Windows a 32px strip along the top, stopping before
  the native caption buttons, is `app-region: drag`. The Server list cards are excluded from dragging.
  `server-bridge` is `local: false`, so the start page has no other bridge permissions.
- Menu actions and downloads work only on registered Servers' pages. The Windows browser probe runs in
  every main-frame page except the start page, and only registered Servers' pages may report. Windows
  diagnostics check the browser only while a registered Server's page is visible, and record the start
  page as a page without a probe, checking only for native hangs meanwhile.

### Server list

- The list is `servers.json` in the app config directory (`servers`: an array of origins; `last`: the
  origin opened last). Origins are `https` scheme, host and port only (a debug build also accepts
  loopback `http`), up to 32.
- On a first launch without the file, the list starts with this computer's Daemon's `server_url`, or
  empty if there is no Daemon.
- The start page's list mode shows the registered Servers and an **Add Host** form. An invitation link
  (`https://<server>/pair/<code>`) adds that Server and goes to its registration page; a Server address
  adds the Server and goes there. An invitation code alone does not identify a Server. The `×` beside a
  Server removes it after confirmation; since the device's registration on that Server remains and
  lapses only after 14 days, the confirmation suggests unregistering in the Web first.
- **Server list** in the Web's **Add Host** dialog in Settings calls `launcher_open`, which
  opens the start page's list. Opening a Server from that list calls `server_open`, which updates
  `last` and moves the window to that Server's start page.
- Because capabilities cannot be removed, a Server removed while the app runs keeps its capability
  until restart. `native_environment` and the Server and control commands check the registered list
  again.
- Desktop notifications come from the page of the Server currently open. Another Server's
  notifications arrive only while that Server is open.
- Window navigation is not blocked: the Agent Pane's file previews and Mermaid diagrams use iframes,
  and WKWebView's navigation handler is also called for iframes. Unregistered pages have no capability
  and cannot use the bridge.

### Closing on macOS

- The red close button and **Close window** (⇧⌘W) hide the window instead of quitting the app, leaving
  full screen first if needed. The page keeps running, so Agent notifications still arrive. Background
  throttling is off so WebKit does not suspend the hidden page.
- The Dock icon (`RunEvent::Reopen`) and notifications show and focus the window again. ⌘Q, logout and
  shutdown quit the app as usual. On Windows, closing the window quits the app.

### macOS menus and language

- The bundle's development region is English and it is localized into English and Korean
  (`CFBundleDevelopmentRegion` `en`, `CFBundleLocalizations`, `Resources/en.lproj`,
  `Resources/ko.lproj`). It follows whichever of the two comes first in the person's preferred
  languages, so UI that AppKit and WebKit draw (the About panel, Services menu, open panel, text
  context menu), the camera and microphone usage descriptions and the WebView's
  `navigator.languages` share one language. English strings are in `Info.plist`, Korean ones in
  `ko.lproj/InfoPlist.strings`.
- The menus, window titles and error messages the app draws itself come from `i18n.rs`, which picks
  English or Korean once per launch from the OS preferred languages (`sys-locale`), whichever comes
  first, and English if neither appears. The browser Pane's camera and microphone prompts follow the
  bundle's localization.
- The menu bar in English (`·` marks a separator):

| Menu | Items |
| --- | --- |
| Stoa | About Stoa · Settings… (⌘,) · Services · Hide Stoa (⌘H), Hide Others (⌥⌘H), Show All · Quit Stoa (⌘Q) |
| File | New Workspace (⌘N), New Terminal Tab (⌘T), Reopen closed item (⇧⌘T) · Split left and right (⌘\\), Split top and bottom (⌘-) · Close Pane (⌘W), Close window (⇧⌘W) |
| Edit | Undo, Redo · Cut, Copy, Paste, Select All |
| View | Show previous Tab (⇧⌘[), Show next Tab (⇧⌘]) · Enter Full Screen (⌃⌘F) |
| Window | Minimize (⌘M), Zoom · Bring All to Front; AppKit adds the window list and window commands |
| Help | Empty; AppKit adds the menu search field |

- App items that are not AppKit standard items send a fixed action ID (`settings`, `newWorkspace`,
  `newTab`, `reopenClosed`, `splitHorizontal`, `splitVertical`, `closePane`, `previousTab`, `nextTab`)
  to the Web as a `stoa-app-shortcut` event, only while the window's URL is an app origin. Only
  **Close window** is handled by the shell itself; ⌘W closes the Pane, not the window. On Windows the
  Web's keydown handler takes the Ctrl chords. There are no global shortcuts.
- The WebView gives ⌘ shortcuts to the page first, and the menu runs only keys the page did not
  consume. The Web's keydown handler (`app-shortcuts.ts`) runs and consumes the app items' shortcuts
  first, so an action never runs twice.

### App update

Desktop updates itself with the Tauri updater plugin (`tauri-plugin-updater` ~2.12). No page gets the
plugin's JavaScript permissions; `server-bridge` adds just two Rust commands. The shell never checks or
prompts on its own: the Web learns of a newer release from `/api/releases` and offers the
[update action](version-notices.md#stoa-update-action), and calls these commands only when the person
presses [Update](version-notices.md#app-update).

- `app_update_check` asks the calling page's origin, if it is a registered Server,
  `/api/releases/desktop/<platform>/update?current=<shell version>` (`macos-arm64` or
  `windows-x64`). The Server answers `204` when there is no newer package, otherwise
  `{ version, url, signature }`. The shell keeps the update with its origin and returns only the
  version to the page.
- `app_update_install(version, onEvent)` proceeds only for that version checked on that origin. It
  downloads the package, sending `progress` (bytes received, total bytes) about a hundred times; the
  plugin checks the signature against `plugins.updater.pubkey` in `tauri.conf.json`; then the shell
  sends `installing`, saves the window state and installs. One install runs at a time.
  - macOS unpacks the `.app.tar.gz` into a temporary directory, swaps it with the running `.app`,
    sends `restarting` and relaunches. Without permission to replace the bundle, the plugin falls back
    to an AppleScript that asks for an administrator password.
  - Windows runs the downloaded NSIS installer in passive mode (`/P /UPDATE /R`, reopening the app
    when done) and exits at once. The install is per user and needs no administrator rights.
- Errors are `{ code, message }` with code `unsupported`, `denied`, `busy`, `unavailable`, `network`,
  `signature`, `permission` or `install`. A signature mismatch changes nothing.
- The package signature is a minisign signature with the updater key, separate from OS code signing.
  The public key is in `tauri.conf.json` and only the release workflow uses the private key
  ([Desktop release](../operations/native-app-releases.md#desktop-release)). The Tauri CLI does not
  sign the version, so `requireSignedVersion` is not enabled: the version the Server announces is
  unsigned, and whoever can impersonate the Server can roll the app back to an older signed release.
- `appUpdateV1` is advertised on macOS only when the executable is inside an `.app`'s
  `Contents/MacOS`, and on Windows only for an executable the NSIS installer installed. An app from
  `tauri dev` or a build directory does not replace itself.

### Debug origin

A debug build (`debug_assertions`) given `STOA_DESKTOP_ORIGIN` (for example `http://127.0.0.1:5180`)
keeps a list in memory holding only that Server and opens it. It neither reads nor writes
`servers.json`. Release builds ignore the variable.

- Only `http` and `https` loopback origins (`127.0.0.0/8`, `[::1]`, `localhost`) are accepted. A path,
  query, fragment, credentials or another host stop the app from starting.
- The origin gets the `server-bridge` capability like a registered Server. The native control carrier
  connects with `ws://` for an `http` origin. More loopback Servers can be added from the start page
  while the app runs; they too stay in memory only.

### Terminal IPC

1. The Web calls `terminal_open` at the same time as the relay attach. The request carries the Daemon,
   Pane and attachment IDs and the encoded first `attach` frame.
2. Rust checks that the frame is an `attach` for that Pane and attachment, that the Daemon is the local
   Daemon, and that the calling page has that Daemon's Server origin. The local Daemon is the Daemon ID
   and `server_url` in `config.json` (macOS `~/Library/Application Support/Stoa/`, Windows
   `%LOCALAPPDATA%\Stoa\config\`).
3. It connects to the Unix socket `~/Library/Application Support/Stoa/state/terminal.sock` or the named
   pipe `\\.\pipe\stoa-terminal-{daemonId}` and sends the first frame. The Pane and attachment are
   fixed from then on.
4. Each message is a 4-byte big-endian length and one frame. Frames are a 92-byte header and at most
   64 KiB of payload, validated in both directions. The outbound queue holds 32 frames. Tauri does not
   order concurrent async commands, so the Web sends the next frame only after the previous
   `terminal_send` completes, and stops using a stream after one frame fails.
5. When the native `attached` arrives, the Web promotes the native route; when the stream drops, it
   reattaches over the relay from the last applied output sequence ([Terminal](terminal.md)).

The Web receives only a stream ID and frame events: no socket path, pipe name, Daemon credential or
generic read and write. Window blur or going to the background alone does not close a Terminal.

## Android

- **Installed app identity.** The distribution's `appId` is the `applicationId`; the code's package
  is `app.stoa`. The launcher and recents entry is `app.stoa.MainActivity`, and notifications record
  their event in the extra `app.stoa.notificationId`. Both names are part of an installed app, so they
  do not change between versions.
- **Launch.** The core splash screen shows the launcher icon's blue circle and white mark on the Web's
  window background (`background`) for the system appearance. The activity window, the WebView and the
  bundled start and offline pages use the same background. The hosted page draws its sheet in the
  compact layout's first frame. Native selection handles and the cursor use the Stoa brand blue. The
  launch icon stays until the hosted page or the offline screen draws its first frame (at most 2.5
  seconds), then fades into the page over 180ms.
- **Offline.** When the hosted page cannot load (a network or HTTP error on the main frame),
  Capacitor's `server.errorPath` opens the bundled Web build's `native-offline.html?origin=<Server>`
  instead of the WebView's error page. It is the same card as the app's connection-error screen and
  returns to the app once that Server's `/api/healthz` (open to every origin) answers. It retries,
  doubling from 2 to 30 seconds, and tries at once when the device comes back online or the app returns
  to the foreground. The page has no bridge, so **Server list** goes back to the list through the
  `<appUrlScheme>://servers` intent, the scheme the app names in the page's `?scheme=`.
- **System bars.** On Android 15 and later the window is drawn edge to edge and Capacitor's
  `SystemBars` (default `insetsHandling: "css"`) handles insets. With a `viewport-fit=cover` page and
  WebView 140 or later, the WebView covers the whole window and the areas under the status bar,
  navigation bar, caption bar and cutouts reach the page only as `env(safe-area-inset-*)`. Older
  WebViews keep those areas clear with native padding and report 0. The Web keeps clear of them in both
  the compact and desktop shells ([DESIGN.md](../../DESIGN.md#layout)). On Android 15 and later the Web
  sets the system bar icon style from the account theme. The image viewer uses light icons over
  its black backdrop and restores the current theme when closed. Older Android is not edge to edge and the
  system bars have their own color, which is set to the window background with icons contrasted
  against the system appearance. No translucent scrim is drawn under 3-button navigation either.
- **Lifecycle.** `appStateChange` becomes the `stoa-native-lifecycle` event. The Agent relay rests
  while the app is inactive and reconnects when it becomes active. Push rechecks permission on resume,
  focus and network recovery.
- **Screen changes.** When folding, unfolding or rotating narrows the window, any element directly
  under `body` that briefly keeps the old width (such as the Agent Pane Composer's measuring textarea)
  makes Android WebView scale the whole page down to fit it. The hosted page's viewport has
  `minimum-scale=1`, so it does not shrink this way. The shell neither measures nor corrects screen
  changes itself.
- **Push.** Once connected as a registered device, the Web checks the OS notification permission,
  requests it if undecided, and registers the FCM token at `/api/client-installations`. Denial or
  logout unregisters it. Data-only FCM messages are received by `StoaMessagingService` even without an
  Activity, shown one per Pane on the `agent-completions` channel (silent `agent-progress` for
  in-progress updates), and withdrawal messages are handled. Content and lifetime follow
  [Agent status and notifications](agent-status-notifications.md). The tap link is built from the FCM
  data's `origin` (the sending Server's public origin); a notification without an `https` origin is
  not shown. For another Server in the list, the app moves to that Server and its page opens the Pane
  from the launch URL. Each Server's Web registers the same FCM token with its Server, so notifications
  arrive from Servers not currently on screen too.
- **Deep links.** The `singleTask` Activity takes `/open`, `/pair/`, `/install/approve/` and
  `/invite` on the [distribution](../../distribution/README.md)'s `appLinkOrigin` through an App Link
  intent filter (`autoVerify`). The Server serves `/.well-known/assetlinks.json` (`application/json`) with the
  distribution's `appId` and signing certificate SHA-256 so OS verification passes. App Links, the
  launch URL and tapping a Push notification publish the same pending deep link as clicking a Desktop
  notification.
- **Handling deep links.** The Web accepts only same-origin `/open?paneId=<id>` (from direct page
  loads, native launch URLs, Desktop `stoa-deep-link` events or Android `appUrlOpen`). An
  authenticated browser or native shell keeps the link in memory until a projection exists, opens the
  Tab and Workspace holding the Pane, and cleans `/open` to `/`. If the Pane is still missing after
  Host keys settle and one bootstrap refresh, it cleans `/open` to `/` and shows a transient notice
  without navigating elsewhere. A later link replaces an earlier one. The Android shell answers every
  load of the same Activity with the launch URL that started it, so once routing finishes with a
  launch URL, or with the push action that repeats it (a tap that starts the app arrives as both), or
  a link to another Pane replaces it, the Web keeps it in `sessionStorage` and ignores it on a reload
  of that window; the Pane chosen since stays on screen. When an unauthenticated desktop or Android
  browser visits `/open?paneId=<id>`, the Web asks its Server for the distribution's URL scheme
  (`GET /api/app-handoff`), attempts `<scheme>://open?link=<url>` once on entry and
  shows an **Open in the Stoa app** handoff screen with a **Register this browser** fallback that
  returns to `/open?paneId=<id>` after registration; unregistered native shells and platforms without
  a Stoa app go directly to registration.
- **Haptics.** `keyboardHaptic` is `performHapticFeedback(KEYBOARD_TAP)`, which follows the system
  setting and needs no VIBRATE permission; if it fails the Web falls back to `navigator.vibrate(8)`.
  `haptic({ kind })` also follows the system setting: `longPress` is `LONG_PRESS`, when a long press
  lifts a row to reorder it, and `toggle` is `TOGGLE_ON` (`CLOCK_TICK` before Android 14), when a
  switch is flipped.
- **Downloads.** `download` accepts only `https://<server>/api/daemons/<id>/downloads/<id>` (no query)
  on the Server on screen and hands it to `DownloadManager` with that Server's WebView cookie. It
  replaces characters not allowed in file names and saves to the public Downloads on Android 10 and
  later, or the app's download folder before that.

### Android Server list

- The list is the SharedPreferences `stoa.servers` (the origins, the Server on screen, and an
  invitation page to open once). Origins are `https` scheme, host and port only, up to 32.
- A newly installed app starts with an empty list.
- Before `super.onCreate`, `MainActivity` reads the bundled `capacitor.config.json`. With a Server on
  screen it sets `server.url` and an `errorPath` carrying that origin (and `appStartPath` for a pending
  invitation page); otherwise it drops `server.url` and sets `appStartPath` to the bundled Web build's
  `/launcher.html`. It builds the bridge from that config. Switching Servers calls `recreate()`.
- A pasted invitation link, and an invitation intent for the same Server delivered to the Activity,
  keep the registration path's fragment: the WebView puts it after `#` in `appStartPath` and hands it
  to the hosted Web. The target is kept on the device until the invitation page shows, and is passed
  device-locally to the connection-error screen so it can reopen the same invitation. An invitation
  for the verified default Server opens that Server even on a new device. When the list is full, the
  app asks to remove an unused Server first.
- `launcher.html` matches the Desktop start page's list mode: the registered Servers, **Add Host** from
  an invitation link or address, and removal with `×` after confirmation. `serverAdd` and
  `serverRemove` work only from this page (the configuration without a Server), and `serverOpen` opens
  only registered Servers. **Server list** in the Web's **Add Host** dialog in Settings calls
  `launcherOpen` to open this page.
- A link of a registered Server (`/open?paneId=`) or a notification intent moves the app to that
  Server and recreates the activity with the same intent. The `<appUrlScheme>://servers` intent
  opens the list. Only the distribution's `appLinkOrigin` is App Link verified (`autoVerify`). For
  other registered Servers, browsers hand off `/open?paneId=` links, which carry no secret, through
  `<appUrlScheme>://open?link=<https://.../open?paneId=uuid>` (`BROWSABLE`); the app verifies the target origin is already registered (never auto-adding a Server),
  validates the `/open` path and UUID `paneId`, and rewrites the intent to the canonical HTTPS URI so
  same-Server and cross-Server routing share the App Link path.
- Invitations for other Servers arrive as the verified App Link
  `<appLinkOrigin>/invite#<invitation link>`, never through the custom scheme, which any app could
  register ([handing links to the apps](../security.md#handing-links-to-the-apps)). The registration
  and Host approval screens of an Android browser open this link with **Open in the Stoa app**, and
  macOS and Windows browsers open `<appUrlScheme>://invite?link=<invitation link>` for the Desktop.
  An Android browser on the `appLinkOrigin` Server itself offers nothing: its invitation link already
  is an App Link, and a browser keeps a page's link to its own origin. Without the app, `/invite`
  opens in the browser, whose page says to install the app and takes the fragment out of the address
  without reading it. The app takes only an https invitation link that the Web's `URL` parser reads, and
  serializes and compares Server origins the way that parser does (`WebHost`). For a Server it keeps
  it opens the invitation page there, which asks the person once. For another Server
  `launcher.html?invitation=` asks first, as the Desktop start page does: the Server and what the
  invitation does, with only **Connect** and **Cancel**; a link pasted into **Add Host** goes through
  the same screen. Such a link can come from anywhere, so the app never adds the Server by itself.
  Connect adds it and `serverOpen` records the exact link, secret included, in memory only for two
  minutes, which the invitation page reads once with `invitationConfirmed` and completes without
  another press.
- The app calls `CookieManager.flush()` on pause so registration cookies survive the process ending.
- `appOrigin` in `StoaNative.environment` is the Server on screen, and the screen diagnostics probe
  measures only that origin's pages.

### Android app update

The Android app updates itself from the APK the Server on screen lists in `/api/releases`. The shell
never checks or prompts on its own; it calls these methods only when the person presses the
[Update](version-notices.md#app-update) the Web offers. `appUpdateV1` is advertised only on Android 8
and later, where installing apps is a per-app "Install unknown apps" permission. The manifest declares
`REQUEST_INSTALL_PACKAGES` and `UPDATE_PACKAGES_WITHOUT_USER_ACTION`.

- `appUpdateCheck` reads `/api/releases` without a session from the Server on screen (refused on the
  bundled Server list page) and returns `{ version }` only when the `android`/`android` entry's version
  is newer than the app's `versionName` by SemVer and its SHA-256 (64 lowercase hex characters), size
  and `https` URL are valid. The plugin keeps the release with its origin.
- `appUpdateInstall({ version })` proceeds only for that version checked on that origin. One install
  runs at a time; others get `busy`.
  1. Without the install permission (`canRequestPackageInstalls()`), it sends a `permission` event and
     opens the app's `ACTION_MANAGE_UNKNOWN_APP_SOURCES` setting. On return it checks again and goes on
     if allowed, or ends with `permission`. Under a user restriction
     (`DISALLOW_INSTALL_UNKNOWN_SOURCES` or `_GLOBALLY`) it does not open the setting and ends with
     `blocked`.
  2. It creates a `PackageInstaller` session for this app's package (`MODE_FULL_INSTALL`, user-initiated
     install reason, `USER_ACTION_NOT_REQUIRED` on Android 12 and later), downloads the APK from the
     list's URL without cookies straight into the session, sends `progress` (bytes received, total
     bytes) about a hundred times and computes the SHA-256. If the length or SHA-256 differs from the
     list, it abandons the session with `checksum`; if the download fails, `network`.
     `DownloadManager` is not used.
  3. It sends `installing` and commits the session. The result comes to the app's non-exported
     `AppUpdateReceiver` (a mutable `PendingIntent`). When the system needs confirmation
     (`STATUS_PENDING_USER_ACTION`) it sends `confirming` and opens the confirmation from that
     `EXTRA_INTENT`, or when the app returns to the foreground if it is not in front.
  4. On success Android ends and replaces the app. Failure codes are `aborted` (cancelled in the
     confirmation), `verification` (blocked by developer verification; the result carries
     `EXTRA_DEVELOPER_VERIFICATION_FAILURE_REASON`), `blocked` (`STATUS_FAILURE_BLOCKED`: a device
     policy or package verifier), `signature` (`STATUS_FAILURE_CONFLICT`: signed differently from the
     installed app), `storage`, and `install` otherwise.
- Android does not reopen a replaced app and blocks it from starting an activity from the background
  afterwards. Before committing, the app writes the version to the SharedPreferences
  `stoa.app-update`; when the new version receives `MY_PACKAGE_REPLACED` for that version, it posts
  "Updated Stoa to <version>" on the `app-updates` channel (App updates), and tapping it opens the app.
  Without notification permission it ends without a notification and the person opens the app from
  the launcher. Updates installed outside the app are not announced.
- The APK's authenticity rests on the SHA-256 received over the Server's HTTPS and on Android's update
  rule, which accepts only the signing key of the installed app. There is no separate update key.

### Back navigation

Android Back is navigation, closing what is open and returning to the previous screen; it never closes
or stops work. The mouse back and forward buttons on macOS and Windows Desktop use the same
navigation: back closes an open popup or search first, in Settings it settles the value being edited
and returns to the previous screen, and on the workspace screen it follows the same visit history as
the sidebar. Forward does not change screens inside an open popup. Right after backing out of Settings,
forward reopens them; moving to another Workspace, Tab or Daemon, or closing Settings explicitly, ends
that path. The Settings button for the parent screen returns up to a parent already visited, and the
close button closes all of the Settings opened this time.

- Capacitor's `disableBackButtonHandler: true` keeps the OS default until the Web is ready. The Web
  registers its `backButton` listener first, then turns the handler on with
  `toggleBackButtonHandler({ enabled: true })` only while there is something to take Back (the handlers
  below), and off again when there is not. While it is off, Android handles Back itself, so the
  predictive back preview to home shows and the app goes to the background. On Android 13–15
  `enableOnBackInvokedCallback` enables that preview. Duplicate installs merge into one; on cleanup or
  a failed install the default is restored and the listener removed.
- Android handles the OS keyboard, file pickers and permission UI first.
- Each Back sends one cancelable `stoa-native-back` event. The capture listener in `native-back.ts`
  runs only the visible handler with the highest priority; at equal priority, the child layer opened
  later wins.

| Priority | Closes |
| --- | --- |
| 20 | Stoa popups: menus and submenus, Select, Dialog, AlertDialog, Drawer |
| 10 | Visible Pane surfaces: Terminal search, the Terminal keyboard, the branch list on a narrow Git screen |
| 1 | Settings: after confirming unsaved changes, this run's Settings history, otherwise Host detail → Hosts → General → Workspace |
| 0 | Cancelling a Pane drag; the window-local visit history of Workspaces, Tabs and empty Daemons (the latest 100) |

- If a handler is registered but cannot take Back (an invisible layer, say), `minimizeApp()` sends the
  app to the background. WebView history is never used, since it may hold stale Settings, login
  redirects or the launch URL.
- One event handles one step. A popup that refuses to close while saving still consumes the event.
- Back never deletes a shared Workspace, Tab or Pane, or stops an Agent or Terminal. In a confirmation
  dialog it closes only the dialog. Pane focus, message expansion and Git file selection are not
  recorded in the visit history.
- Closing a popup with Back suppresses automatic focus restoration so the IME does not reappear.
  Closing with the pointer or keyboard keeps the usual focus behavior.
- Settings save as soon as they change; a font or Host name being typed is saved when Back leaves.
  Manual title edits are confirmed before leaving: in that dialog Back means **Keep editing**, and
  leaving requires choosing **Discard changes**. No global `beforeunload` is used.
