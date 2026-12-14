# Distribution config

A distribution is one build of Stoa's apps and Daemon with its own identity: the application
identifier, the Server its Android App Links verify, and the keys its releases are signed with.
`official.json` describes the official distribution. Every build reads it unless
`STOA_DISTRIBUTION` names another file in this directory, such as `distribution/mine.json`. A
distribution's files live directly here, so every build tool resolves them alike and the Server
image, which copies only this directory, has them; a build stops on any other path.

| Field | Used for |
| --- | --- |
| `appId` | Android `applicationId`, Desktop bundle identifier, and the prefix of the Daemon's macOS service labels and signing identifiers |
| `appLinkOrigin` | The Server whose `/open`, `/pair/`, `/install/approve/` and `/invite` links Android opens as verified App Links: `https://` and a lowercase host name, without a port, since the manifest declares the host alone and Android verifies it on port 443. Every Server of the distribution hands invitations to the Android app through its `/invite` ([handing links to the apps](../docs/security.md#handing-links-to-the-apps)) |
| `appUrlScheme` | The custom URL scheme the Desktop and Android apps register, and the Desktop receives invitations through: a lowercase letter, then lowercase letters, digits, `+`, `-` or `.`, at most 32 characters, and not one that browsers or the system handle themselves, such as `https` or `file`. The official app's is `stoa`; take one of your own, so that your Servers address your app rather than another distribution's. Any app on a computer can still register the same scheme ([handing links to the apps](../docs/security.md#handing-links-to-the-apps)) |
| `androidSigningCertificates` | SHA-256 fingerprints of the certificates that sign the Android app; the Server lists them in `/.well-known/assetlinks.json` |
| `daemonReleasePublicKey` | The file name of the PEM public key, next to the config, that verifies Daemon releases |
| `desktopSigningTeam` | The Apple Team ID whose Apple Development certificate signs the macOS Desktop releases (`scripts/release-desktop-macos.sh`) |
| `desktopUpdaterPublicKey` | The Tauri updater (minisign) public key that verifies Desktop updates |
| `releaseRepository` | The GitHub repository, `owner/name`, that publishes releases |
| `serviceOrigin` | The distribution's service Server: it relays Push for the Android app, with the FCM account of the app's Firebase project, and lists the release downloads. A [self-hosted Server](../docs/operations/self-hosted-server.md) names it in `STOA_PUSH_RELAY_URL` and `STOA_RELEASES_URL` |

## Who reads it

- `crates/distribution` turns it into Rust constants for the Server and the Daemon. The Server
  tells its pages the App Link origin and URL scheme at `GET /api/app-handoff`.
- The Android Gradle build and `apps/android/capacitor.config.ts` read it directly.
- `tooling/desktop-build.ts` passes another distribution's identifier, updater key and URL scheme
  to Tauri; `apps/desktop/src-tauri/tauri.conf.json` carries the official ones. The Desktop's
  `build.rs` stops a build whose Tauri config names other values than the chosen distribution's,
  such as a plain `cargo build` or `tauri dev` of another distribution.
- The release build scripts pass `STOA_DISTRIBUTION` into the Docker builds they run, and
  `scripts/release-daemon.py` takes the Daemon release key the config names at the tagged commit.
- The release workflows read `releaseRepository`: they take `STOA_DISTRIBUTION` from the
  repository variable of that name and build and publish a stable version only in that repository,
  from an annotated tag on its `main` (`scripts/release_inputs.py`).
- Nothing builds `serviceOrigin` in: a Server contacts the service Server only when its operator
  configures it.

`mise run distribution:check` keeps the official values, keys and certificate fingerprints out of
every other file, except documentation and `tauri.conf.json`, which it checks against
`official.json`.

## Building your own distribution

Copy `official.json` to a file of your own in this directory, put your Daemon release key next to
it, change every field, and build with `STOA_DISTRIBUTION=distribution/yours.json`; build the
Desktop with `bun run --filter @stoa/desktop build`, and the Server image with
`--build-arg STOA_DISTRIBUTION=distribution/yours.json`. Use your own keys: the official keys verify only
the official releases. For Android Push, also put your Firebase project's `google-services.json`,
for your `appId`, in `apps/android/android/app/`, and run the Server at your `serviceOrigin` with
that project's FCM account and `STOA_PUSH_RELAY_SERVICE=true`.

To release from a fork on GitHub, commit your config under `distribution/` and set the repository
variable `STOA_DISTRIBUTION` (Settings → Secrets and variables → Actions → Variables) to its path.
The release workflows and the `Server image` workflow build with it, and their repository check
reads `releaseRepository` from it; without the variable they use the official config and stop
outside the official release repository. Each release workflow signs with the secrets of an
Environment of the same name ([building your own apps](../docs/operations/building-apps.md)). Run
the local build scripts with the same `STOA_DISTRIBUTION`.
