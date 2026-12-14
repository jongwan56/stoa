# Web, Server and Daemon version notices

Stoa shows which Web, Server and Daemon builds are running, compares each Host with the latest
published Daemon release, tells a client when a newer Web build is deployed and offers the newest
release files for download. How a Daemon is upgraded or restarted, including the Server's automatic
upgrades, is in [Daemon and Hosts](daemon.md#upgrade); publishing a release is in
[Daemon release](../operations/daemon-release.md).

## Build identity

- Web: the build writes `{ version, commit, fingerprint }` into the page as a `stoa-build` meta tag
  and into `build-info.json` next to the assets. The version is `STOA_RELEASE_VERSION`, the number
  of the `server-v*` tag, falling back to the Cargo workspace version. The commit is
  `STOA_BUILD_COMMIT`, falling back to `git rev-parse HEAD`. The fingerprint is a hash of every
  file written to the Web output, including public HTML and assets, except `index.html` and the
  generated identity record `build-info.json`, so two releases with the same fingerprint serve the
  same Web. The identity is kept out of the scripts: a release that changes nothing in the Web
  serves byte-identical scripts, which browsers keep from their cache. The dev server and tests
  have no built page and take version and commit from `import.meta.env.STOA_BUILD`.
- Server: reads `STOA_RELEASE_VERSION` and `STOA_BUILD_COMMIT` from the image environment at runtime,
  ignoring empty or `unknown` values, with the Cargo version as fallback. The Dockerfile takes both as
  build arguments for the Web build and the runtime stage; the `Server image` workflow passes the
  tag version and the full commit. A Docker build without them reports `unknown`.
- Unknown identity is shown as "Unknown", never guessed.
- Daemon: the version comes from its authenticated control Hello and is kept on the current connection
  registration only. A superseded connection cannot overwrite it, and it is never written to the
  database. After a disconnect the last value stays until the Host is deleted or the Server restarts;
  clients treat an offline Host as unknown.
- The Server version is not a Daemon version. The latest Daemon version comes only from the release
  metadata below.

## Release metadata

The [release collector](../operations/release-collector.md) (`stoa-releases sync`) runs every two
minutes beside the distribution's service Server, in a container of its own or from a timer. It
reads the published releases of the repository that publishes them (`releaseRepository` in the
[distribution config](../../distribution/README.md)), and of any other repository it is given,
through GitHub's REST API with a 45-second limit per request, refusing a name that GitHub redirects
to another repository. It keeps the [release downloads](#release-downloads), and then atomically
writes `daemon.json` and `android.json` (`{ version, checkedAt }`) into its output directory. Each
names the version of the product's kept downloads, for the Daemon only when every platform offers
the same one, so a release whose files are still being fetched or failed to verify is never
offered. Each Daemon updater verifies its platform's signed executable manifest. A failed lookup of
any repository writes `version: null`; a list without a release of a product, as from a release
repository that has published none yet, keeps the downloads already collected and so their
version. The directory is mounted read-only at `/var/lib/stoa-releases` (`STOA_RELEASE_METADATA_DIR`).
The Server treats a missing, malformed, oversized (over 16 KiB) or non-SemVer file, a future
`checkedAt` and data older than five minutes as unavailable. It watches the directory for the
collector's writes; a directory created after the Server started is not watched until it restarts.
No GitHub credential enters the Server container or the browser. `stoa daemon upgrade` verifies the
signed manifest independently.

## Release downloads

The same run keeps the newest file of each download in `downloads/` of its output, taken from the
release with the highest version, by SemVer precedence, that carries the file and its `.sha256`: a
published stable release of any repository the collector reads, never a draft or a release GitHub
marks as a prerelease. Of equal versions, the first repository given wins:

| Product, platform | Release | File |
| --- | --- | --- |
| Daemon, `macos-arm64`, `macos-x64`, `linux-arm64`, `linux-x64`, `windows-x64` | `daemon-v*` | `stoa-daemon-<version>-<platform>.tar.gz` (the `stoa` or `stoa.exe` binary), with the release's signed `<platform>.json` and `.json.sig` |
| Desktop, `macos-arm64` | `desktop-v*` | `stoa-desktop-<version>-macos-arm64.dmg` |
| Desktop, `windows-x64` | `desktop-v*` | `stoa-desktop-<version>-windows-x64.exe` |
| Android, `android` | `android-v*` | `stoa-android-<version>.apk` |

A file is downloaded (10-minute limit, and no longer than the release lists it) only when a newer
release carries it, and kept only when its SHA-256 matches the release's `.sha256`. A Daemon download is taken only with its signed manifest, which must name the archive and its
SHA-256; its entry keeps `manifest` (`text`, the manifest exactly as signed, and `signature`, the
base64 `.sig`), and a kept Daemon file whose entry lacks a valid one is fetched again. Files no longer listed are removed.
`downloads.json` (`{ checkedAt, downloads: [{ product, platform, repository, version, name, size,
sha256 }] }`) lists the kept files. A kept file stands for the chosen release only when it came
from that release's repository, as must its update package and signature. A failed lookup or fetch leaves the previous file and its entry in place.

A Desktop download also carries the package the installed app [updates itself](#app-update) with,
once the same release has it with its `.sha256` and the updater's `.sig`:
`stoa-desktop-<version>-macos-arm64.app.tar.gz` for macOS, and for Windows the installer itself.
Its entry gains `update` (`name`, `size`, `sha256` and `signature`, the `.sig` file's base64 text);
the macOS package is kept beside the disk image after the same checksum check, and the Windows
installer is not fetched again. A release whose signatures are uploaded after its files gains
`update` on a later run; a package that fails its checksum, or a malformed signature, leaves the
download without one.

`GET /api/releases` lists them without a session as `Releases` (`checkedAt` and per file `product`,
`platform`, `version`, `name`, `size`, `sha256`, `url`, for a Desktop download with a package,
`update` with its `url` and `signature`, and for a Daemon download its `manifest`), and `GET /downloads/<product>/<platform>` serves the newest
file as an attachment named after it; `GET /downloads/desktop/<platform>/update` serves the
package. Entries whose name is not a plain `stoa-*` file name, or whose version or SHA-256 is
malformed, are dropped, and so is a package with a malformed name or signature. A manifest is
offered only on a Daemon download, up to 2 KiB (a release's is about half that) with what can be an
Ed25519 signature (88 characters of padded base64), as the collector keeps it; checking the
signature is the installed Daemon's, with its own release key
([Daemon upgrade](daemon.md#upgrade)).

`GET /api/releases/desktop/<platform>/update?current=<version>` answers the Desktop app's updater
in the Tauri updater's dynamic-server form, without a session: `{ version, url, signature }` when
the platform's download has a package and is newer than `current`, `204 No Content` otherwise, and
`400` when `current` is not a SemVer version.

A Server with no `downloads.json`, such as a [self-hosted Server](../operations/self-hosted-server.md), lists the
release files of the Server `STOA_RELEASES_URL` names. It reads that Server's `/api/releases`
every two minutes, keeps only files and update packages of stable versions served from that
origin (with each Daemon download's manifest), offers the list
for 15 minutes after the last successful read, redirects its own `/downloads/...` there, and answers
the updater with that Server's package URL. The list also stands in for `daemon.json` and
`android.json`: the latest Daemon is the version that every Daemon platform offers with its
manifest, as the collector names it, and the latest Android the version of the Android download.
Both count as checked when that Server last checked its files (the list's `checkedAt`), not when
this Server read the list, so they are unavailable five minutes after that check: a list its
Server stopped checking stays stale here too.
The Server's update status and [automatic Daemon upgrades](daemon.md#server-initiated-maintenance)
therefore follow the releases of the Server `STOA_RELEASES_URL` names, and an upgrade's target is
always a version its list offers.

## API

`GET /api/versions` requires a device session and returns no-store JSON for the Daemons that device
uses:

- `server` and `web` identities (`web` is the deployed `build-info.json`),
- `latestDaemon` and `latestAndroid` when fresh (the Web uses only `latestDaemon`),
- per registered Host: observed `version` (null while the Daemon is not connected), `update` status,
  current `maintenance` operation and `activity` (running or recovering root Agent Panes, stored Terminal
  Panes). Activity is counted in SQLite within the device’s allowed Workspaces, using the Hub’s live
  active Pane IDs.

| Status | Meaning |
| --- | --- |
| `available` | Observed version is below the latest published release |
| `current` | Exactly the latest release |
| `ahead` | Above the latest published release |
| `unknown` | No live observation or no fresh release metadata; never shown as current |

## Web client

Nothing reads the versions on a clock. The Server sends `versionsChanged {daemonId}` to every client
when a Host's entry changes: its connection, Stoa version or processes,
a maintenance operation starting, progressing, ending or timing out, or its count of running Agents.
With `daemonId` null it announces that the latest release versions changed, which it learns from a
file watch on the release collector's directory, a newly read mirrored list, or a release starting
or ceasing to count (its check time reached, or five minutes past). A new `checkedAt` alone is not
announced, so clients do not read every time the collector checks.
The Web reads `/api/versions` once at start, on each Welcome, `versionsChanged` and
`snapshotRequired` (Terminal counts follow the layout), and on returning visible or online, one read
at a time and never in a hidden tab. A failed read clears the previous data instead of keeping stale
claims, until the next of those events reads again.

- Settings → About (`/settings/about`) shows the running Stoa version and update status under Version
  and updates. Diagnostics expands to the installed app's shell version and platform (App), the
  loaded and deployed Web builds, the Server build, the latest Host release and CLI versions from
  Hosts that reported a version check. Copy includes the Host number and built-in agent ID with
  each CLI version, leaving out Host names, custom labels and executable paths.
- The narrow Settings list (`/settings`) shows each Host with its connection state and version
  badge. A Host page (`/settings/hosts/<id>`) leads with the observed Stoa version under Overview
  and whether a newer version is available. While the Host is online or one of its maintenance
  operations runs, an `available` update gets the Update action, and otherwise the
  `stoa daemon upgrade` command to copy; the Server picks the target version.
- Under Overview → Advanced, a Host that is online or running a maintenance operation offers Restart
  for Stoa and Force restart for All processes. An online Host also offers Replace for the Agent
  process while an agent process update waits, and for the Terminal process while the
  Terminal process is below its target compatibility version, whose current and target
  compatibility versions are then shown. Controls are enabled only while the Host is online and no
  operation runs. Each opens a confirmation that says which running processes stop and which keep
  running.
- On the workspace screen, the sidebar's Host switcher names a running maintenance of the selected
  Host beside its name (Updating for an upgrade, Recovering sessions once the Host runs the target
  version and the upgrade waits for its Agent sessions to recover, Restarting for a restart). When
  that Host reports a Stoa version other than the one it reported before, as after the Server's
  automatic upgrade, and no maintenance of it runs any more, a notice says "Updated Stoa on the Host
  to <version>", with Details opening its settings. A change in the Host's connection state is
  announced at once, so a short upgrade still shows.
- When an Agent Pane's Host refuses a request it does not know (a receipt with
  `refusal: "unsupportedRequest"`), the refusal adds
  how that Host's Stoa stands: the upgrade under way with its versions, or that it is behind the
  latest release and will update itself shortly.
- Any Root Agent Pane carrying `AgentPaneStatus.hostUpdate`, and any Terminal Pane whose Host runs an
  outdated Terminal Host, shows a warning button in its Pane header (a compact ghost button on the
  desktop layout, visible even on unfocused split Panes; a 44px round icon button in the compact
  header). It opens a confirmation to replace only that Pane or Host: a movable Root Agent Pane calls
  `POST /api/daemons/{id}/agent-panes/{paneId}/move-host` to move just that Pane without affecting
  other Agent Panes or Terminals; a non-movable Agent Pane uses `restartAgentHosts`, and a Terminal
  Pane `restartTerminalHost`.
- A Host with a newer release that cannot be updated from the app shows Copy update command under
  Updates; when no update is advertised, the command is under Advanced.
- An agent process waiting for replacement is shown under Advanced with the reason, time and
  reported compatibility versions. `openPanes` and `hostLimit` describe the Panes that keep an older
  process alive. `incompatiblePanes` explains that the affected Panes stay disconnected and offers to
  copy the `stoa daemon restart --agent-hosts` command. Pane-specific reasons name the Workspace and
  Tab when known ([Agent Host handover](daemon.md#agent-host-handover)).
- Operation progress shows as In progress, Done or Failed with the Server's summary; verified
  diagnostic output appears under Advanced. One operation runs per Host at a time.

Settings → About also reads the public `GET /api/releases` when it opens, on focus and on
returning to visible, without polling. Inside an installed app that can update itself
(`appUpdateV1`) the workspace shell reads it the same way, to offer the app's release in the footer
([Stoa update action](#stoa-update-action)). A failed request or a malformed body (a bad URL, size,
SHA-256 or version, or two files for one product and platform) clears the list instead of keeping
stale claims; files of a product or platform this Web does not know are left out.

- Inside an installed app, the Stoa row compares the native handshake's `shellVersion` with the
  release for its platform (macOS → Desktop `macos-arm64`, Windows → Desktop `windows-x64`, Android
  → Android) by SemVer precedence. An older version shows "New version <version>", an equal one Up
  to date, a newer one Ahead of the latest release, and a missing release or an unparsable version
  Unknown. In a browser the Stoa row uses the Web build comparison from the update notice and offers
  Reload when the deployed Web changes.
- Apps for other devices links the Desktop and Android downloads; Add Host gives the Host install
  commands. A browser saves a file through its link. An installed app's WebView saves no link: the
  Desktop app opens the URL in the system browser (`external_url_open`), which hands installers to
  the OS. The Android app opens another Server's URL in the browser too (a Server without its own
  release files lists the URLs of the Server `STOA_RELEASES_URL` names), but keeps its own Server's
  addresses inside its WebView, so it hands its own Server's release file to Android's download
  manager (`releaseDownloadV1`) and says the download started.

### App update

An installed app whose handshake reports `appUpdateV1` installs a newer release itself: a Desktop
app from its platform's update package ([native shells](native-shells.md#app-update)), an Android
app from the APK ([Android app update](native-shells.md#android-app-update)). When a newer release
carries `update` (Desktop) or is the Android APK, the Stoa row offers "Update to <version>" and the
shell footer offers the same release ([Stoa update action](#stoa-update-action)). The release links
stay under Apps for other devices. The shell is not asked and nothing is installed until Update is
pressed.

1. The page asks the shell (`app_update_check`, Android `appUpdateCheck`) whether this page's Server
   has a newer release it can install.
2. On Android without the per-app permission to install apps, the status reads "Turn on ‘Allow from
   this source’ in Settings, then come back" while the system setting is open; the update continues
   when the person returns with it allowed.
3. The shell downloads the package or APK (`app_update_install`, Android `appUpdateInstall`),
   reporting progress; the row's status reads Checking for updates…, then Downloading with a
   percentage, while the button shows a spinner.
4. With the signature (Desktop) or the list's SHA-256 (Android) checked, the status reads
   Installing… on macOS, where the app then replaces its bundle and starts again as the new version
   (Restarting…). On Windows it reads Updating with the installer…, and the installer closes the
   app, installs and opens it again. On Android it reads Installing… The app will close soon, or Tap
   Update in the Android prompt while the system asks the person to confirm; Android then ends the
   app, and the new version's notification opens it again.

A failure shows an alert above the groups and leaves Update and the release links offered: no update
on this Server, a download that failed, a signature that does not match the app's key, no permission
to replace the app, or an install that failed. Android adds a file whose SHA-256 differs from the
list's, an install refused by a device policy or security feature (`blocked`, naming Samsung Auto
Blocker and Google Play Protect), developer verification, a confirmation the person cancelled and
too little storage; its missing-permission message says that tapping Update again opens the
setting. Each failure is recorded as the `desktop.app_update_failed` or `android.app_update_failed`
telemetry event with its code and the release version.

The loaded Web is compared with the deployed one by fingerprint. A release that changed only the
Server keeps the fingerprint and shows nothing, whatever its version and commit. When either side has
no fingerprint (as on the dev server), a different version, or two known and different commits,
count instead. A rollback changes the fingerprint like any other change.

A newer Web alone does not stop the loaded one: it keeps its connections and keeps working while the
update action offers the newer Web. When the Server is found to speak another control protocol
major, through its `X-Stoa-Protocol` response header ([protocol marker](e2e.md#protocol-marker)),
or answers `409 reload_required`, the page locks: it closes the Agent and Terminal relays and blocks
change requests and protected input. Agent Composer drafts, the input visible in Terminals and the
assistant's input stay on the device, and the update action becomes a Reload button. A shared page
shows the same button at the top right. The same button appears, without locking, when a part of
the loaded Web fails to load, as when a newer Web has replaced the code it would fetch; the Server
answers such an asset path with 404. That failure alone never reloads the page by itself, since the
network may have caused it.

When the Web has changed, the page applies it by itself while nobody is looking and nothing would
be lost: after it has been hidden for 30 seconds, or as it returns from having been hidden that
long and finds the change within 5 seconds, before it is touched. It does not reload with a dialog
open or with text in any field (the Terminal's own input field aside). Otherwise the
[Stoa update action](#stoa-update-action) offers it. Non-asset responses are `no-store` and
conditional request headers are stripped, so a WebView sees the current entrypoint
([Architecture overview](overview.md)).

### Stoa update action

The desktop rail's footer and the workspace drawer's footer offer one update at a time, beside the
Daemon switcher, and show nothing when there is none. Whatever the kind, the update is Stoa's new
version to the person, so the most pressing one is offered:

1. A page that must reload (locked, or missing part of its Web) shows a Reload button.
2. Inside an installed app, a newer release the app can install itself shows the update icon with
   the tooltip "App update ready · <version>". Installing it restarts the app, which loads the
   current Web as well.
3. A newer deployed Web shows the update icon with the tooltip "Update ready · <version>".

Each opens an AlertDialog before anything happens; Later keeps everything. The Web's dialog warns
that unsent input may be lost, and Update reloads the page. The app's dialog names both versions
and how the app comes back (a restart on Desktop, the update notification on Android), then runs the
[App update](#app-update) steps in place: its status line shows the same progress text as the Stoa
row, the dialog cannot be dismissed while the install runs, and a failure shows the same
explanation in the dialog with Update offered again.

The development-only `/?versionFixtures` route renders these production components with fixture
data, including Version and updates as each installed app and a browser see it
([Local browser QA](../operations/local-browser-qa.md)).
