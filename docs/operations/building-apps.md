# Building your own apps

The official Desktop and Android apps, Daemon and Server image are one distribution: they share an
application ID, signing keys, a Firebase project and a service Server. To distribute builds of
your own, give them your own distribution identity; the [name and logo policy](../../TRADEMARKS.md)
asks for it, and the official keys and Firebase project work only with the official builds. For
your own use, the official apps work with any Server, including a self-hosted one.

## Personal Desktop build

For your own computer, check out the Desktop tag you want, install [mise](https://mise.jdx.dev)
and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS. From the
repository root run `mise install` and `mise run setup`. Keep the default distribution config.
You need no release keys for a local installer.

- macOS with a local signing identity: `bun run --filter @stoa/desktop build --bundles dmg`.
  Without one, append `--no-sign` and do without native notifications.
- Native Windows: `bun run --filter @stoa/desktop build --bundles nsis`.

Find the installer under `target/release/bundle/dmg/` or `target/release/bundle/nsis/`.
A local build may still trigger OS warnings. Paste the Host invitation into **Add Host**.
The Server supplies the Web app. See [Desktop packages](native-app-releases.md#desktop-packages)
for signing details. The remaining steps are for publishing your own distribution.

## Your distribution config

Every build reads `distribution/official.json` unless `STOA_DISTRIBUTION` names another file
directly in `distribution/`. Copy it, change every field, and put your Daemon release public key
next to it. The [distribution config](../../distribution/README.md) describes each field and who
reads it.

```sh
cp distribution/official.json distribution/mine.json
export STOA_DISTRIBUTION=distribution/mine.json
```

| Field | Yours |
| --- | --- |
| `appId` | A reverse-DNS ID you control, such as `com.example.stoa` (not `app.stoa`, the package of the Android code); the Android application ID, Firebase app registration and Desktop bundle identifier |
| `appLinkOrigin` | Your Server, `https://` and a lowercase host name without a port, whose links Android opens in the app |
| `appUrlScheme` | A URL scheme of your own, such as `examplestoa` (not `stoa`, the official app's), which your Desktop and Android apps register and through which your Servers' pages hand links to them |
| `androidSigningCertificates` | SHA-256 fingerprints of your Android signing certificate |
| `daemonReleasePublicKey` | Your Ed25519 Daemon release public key (PEM file name) |
| `desktopSigningTeam` | Your Apple Team ID |
| `desktopUpdaterPublicKey` | Your Tauri updater (minisign) public key |
| `releaseRepository` | Your GitHub repository, `owner/name` |
| `serviceOrigin` | The Server that relays your app's Push and lists your release downloads |

Generate the keys once, outside the checkout, and keep recovery copies outside GitHub. Git and
Docker ignore key files by name (such as `*.key`, `*private*.pem` and `*-key.pem`, but not
`*public-key.pem`). The release workflows read the private keys only
from GitHub Environment secrets: `STOA_RELEASE_SIGNING_KEY` in `daemon-release`
([Daemon release](daemon-release.md)), `STOA_DESKTOP_UPDATER_KEY` in `desktop-release`
([updater key](native-app-releases.md#updater-key)), and the Android signing and Firebase secrets in
`android-release` ([Android release](android-release.md)), and the Desktop's Apple Development
identity in `desktop-release`.

The Daemon release key is an Ed25519 key in PEM. Generate it, put its public half next to your
config under the name you give `daemonReleasePublicKey`, and store the private half, the whole PEM
text, as `STOA_RELEASE_SIGNING_KEY` in your `daemon-release` Environment:

```sh
mkdir -p -m 700 ~/stoa-signing
openssl genpkey -algorithm ED25519 -out ~/stoa-signing/daemon-release.key
openssl pkey -in ~/stoa-signing/daemon-release.key -pubout -out distribution/mine-daemon-release-public-key.pem
gh secret set STOA_RELEASE_SIGNING_KEY --env daemon-release --repo <owner/name> \
  < ~/stoa-signing/daemon-release.key
```

The workflow writes the secret back to a file as it is and signs with `openssl pkeyutl -sign`, so
store the PEM unencoded. Installed Daemons verify every upgrade with the public key their build
carried, so a lost private key means reinstalling every Daemon of your distribution.

`mise run distribution:check` keeps the official values out of every other file, so set yours only
in your config.

## Desktop

```sh
mise run setup
bun run --filter @stoa/desktop build --bundles dmg    # on macOS
bun run --filter @stoa/desktop build --bundles nsis   # on Windows
scripts/build-desktop-windows.sh <output-dir>         # Windows x64 from macOS or Linux, with Docker
```

With `STOA_DISTRIBUTION` set, `tooling/desktop-build.ts` passes your `appId` and updater key to
Tauri; the Desktop build stops if the Tauri config and the chosen distribution disagree, so build
through these commands rather than a plain `cargo build`. On macOS the build signs the app with
`APPLE_SIGNING_IDENTITY` or the first valid code-signing identity in the Keychain. Sign every
release with the same identity of your `desktopSigningTeam`: macOS ties notification permission and
the Keychain item that protects the device key to it. Packaging details, the Windows cross-build
and the release workflow are in [Native app delivery](native-app-releases.md).

The Desktop app gets notifications from the Server it shows, without Firebase.

## Android

### Firebase

Android Push goes through Firebase Cloud Messaging, and an app receives only messages sent with
its own Firebase project's credentials.

1. In the [Firebase console](https://console.firebase.google.com), create a project and add an
   Android app whose package name is your `appId`.
2. Download its `google-services.json` to `apps/android/android/app/google-services.json`. It is
   ignored by Git and Docker, like key and keystore files anywhere in the checkout; the release workflow writes it from the `ANDROID_GOOGLE_SERVICES_JSON_BASE64`
   secret (standard base64) and deletes it afterwards. Without the file the app builds, but has no
   Push.
3. Under **Project settings › Service accounts**, generate a private key and keep the JSON file
   outside the checkout. The Server that sends to Firebase takes the whole file as
   `STOA_FCM_SERVICE_ACCOUNT`, unpadded base64url ([Push](#push)).

### Signing and building

Create a release keystore outside the checkout, so it can never be committed, and read its
certificate fingerprint into `androidSigningCertificates`:

```sh
mkdir -p -m 700 ~/stoa-signing
keytool -genkeypair -keystore ~/stoa-signing/stoa-release.p12 -storetype PKCS12 -alias stoa \
  -keyalg RSA -keysize 4096 -validity 10000
keytool -list -v -keystore ~/stoa-signing/stoa-release.p12 -alias stoa | grep 'SHA256:'
```

Android installs an update only over an app signed with the same key, so lose neither the keystore
nor its passwords. Gradle builds the release APK unsigned; sign it with `apksigner` from Build
Tools:

```sh
bun install --frozen-lockfile
bun run --filter @stoa/web build
bun run --filter @stoa/android check            # cap sync android
(cd apps/android/android && ./gradlew --no-daemon assembleRelease)
apksigner sign --ks ~/stoa-signing/stoa-release.p12 --ks-key-alias stoa \
  --out app-release.apk apps/android/android/app/build/outputs/apk/release/app-release-unsigned.apk
```

This needs JDK 21 and the Android SDK (Platform 36, Build Tools 35 and 36). The
`ops/android-build.Dockerfile` image has them; the `Android release` workflow builds in it with
`scripts/build-android-release.sh` and signs in it with `scripts/release-android.py sign`, which
also checks the signing certificate against `androidSigningCertificates`
([Android release](android-release.md)).

### App Links

Android opens your Server's `/open`, `/pair/`, `/install/approve/` and `/invite` links in the app
only after verifying `https://<appLinkOrigin>/.well-known/assetlinks.json`, which the Server builds
from `androidSigningCertificates`. So the Server at `appLinkOrigin` must run an image built with your
distribution:

```sh
docker build --target runtime --build-arg STOA_DISTRIBUTION=distribution/mine.json -t stoa-server .
```

Invitations from other Servers open in the browser, whose registration page offers
**Open in the Stoa app**. A Server built with your distribution hands the invitation to your Android
app as `<appLinkOrigin>/invite#<invitation link>` and to your Desktop through its URL scheme
(`appUrlScheme`), not through the official app's scheme, so take a scheme of your own
([handing links to the apps](../security.md#handing-links-to-the-apps)).

## Push

A Server sends Android Push in one of two ways, each with `STOA_PUSH_TOKEN_KEY` (32 random bytes,
unpadded base64url, which encrypts the stored device tokens):

- **Directly**, with `STOA_FCM_SERVICE_ACCOUNT`, the service account of the Firebase project of the
  app its devices run.
- **Through a Push relay**, with `STOA_PUSH_RELAY_URL` set to a Server that holds that account and
  runs with `STOA_PUSH_RELAY_SERVICE=true`. The Server registers with the relay by itself; its
  public origin must be reachable over HTTPS from the internet. Notification content is sealed to
  the app, so the relay passes on only identifiers and ciphertext
  ([Self-hosted Server](self-hosted-server.md#push)).

A Server sets one of the two, never both, so all of its devices' Android apps must come from the
same Firebase project:

| Devices use | The Server sets |
| --- | --- |
| The official Android app | `STOA_PUSH_RELAY_URL` to the official distribution's `serviceOrigin` |
| Your app, on your service Server | `STOA_FCM_SERVICE_ACCOUNT` of your project, and `STOA_PUSH_RELAY_SERVICE=true` to relay for other Servers |
| Your app, on another Server | `STOA_PUSH_RELAY_URL` to your `serviceOrigin` |

```sh
openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n'                      # STOA_PUSH_TOKEN_KEY
base64 < ~/stoa-signing/service-account.json | tr '+/' '-_' | tr -d '=\n'  # STOA_FCM_SERVICE_ACCOUNT
```

A relay accepts at most five registrations an hour per client address and lets each registered
Server send 120 messages a minute and 10,000 a day; its operator lists and blocks Servers with
`stoa-server push-relay`.

## Releasing from a fork

Commit your config under `distribution/` and set the repository variable `STOA_DISTRIBUTION`
(**Settings › Secrets and variables › Actions › Variables**) to its path. The Daemon, Desktop,
Android and `Server image` workflows then build with it and release stable versions only in your
`releaseRepository`; without the variable they use the official config and stop outside the
official repository. Each release workflow signs in an Environment of the same name
(`daemon-release`, `desktop-release`, `android-release`) with your keys as its secrets. Run the
local build scripts with the same `STOA_DISTRIBUTION`.

Your service Server, at your `serviceOrigin`, offers your releases' downloads and names their
versions from what the [release collector](release-collector.md) keeps beside it: run
`stoa-releases sync --repository <your releaseRepository> --output-dir <the Server's STOA_RELEASE_METADATA_DIR>`
from your Server image, for example as
the `releases` service of `compose.yaml`. Point your other Servers' `STOA_RELEASES_URL` at your
`serviceOrigin` so they offer your downloads and your Daemons upgrade from your releases.
