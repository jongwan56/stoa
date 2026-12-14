# Native app delivery

Desktop's bundle identifier is the distribution's `appId` ([distribution config](../../distribution/README.md)).

Server/Web is the default delivery target. Desktop and Android load the Web UI from the Server they
connect to, so Web changes need only a Server/Web release.
Shell and bridge structure is in [native shells](../architecture/native-shells.md).

## Android

A change needs a stable APK release when hosted Web cannot deliver it: native code, bridge
capabilities, permissions, bundled assets or dependencies. Web-only, documentation, test and
local-tooling changes need no APK. Follow [Android release](android-release.md); a release is done
only once the signed APK and its checksum are published and verified. Publishing installs nothing
on a device and uploads nothing to Google Play.

## Desktop version

Every completed Desktop runtime change bumps the next stable Desktop patch version before
integration, even when no package is built. Desktop has its own version: update
`apps/desktop/package.json`, `apps/desktop/src-tauri/Cargo.toml` and
`apps/desktop/src-tauri/tauri.conf.json` together, and refresh the `apps/desktop` entry in
`bun.lock` and `stoa-desktop` in `Cargo.lock`. Do not bump the workspace, Android or Server/Daemon
versions or publish Server/Daemon tags for a Desktop change. While the bumped version is not yet
released, later changes keep it.

## Desktop packages

Any host and toolchain that can produce the target may build a Desktop package, including
cross-compilation.

Build from the source being delivered. `mise run setup` installs the Tauri CLI with the other
JavaScript dependencies. Desktop does not package `apps/web/dist`, so the root Web build is not a
packaging prerequisite.

When a Desktop shell change depends on new hosted Web UI, deploy and verify the compatible Web
first, then deliver the installer.

Packaging commands:

| Environment | Command | Installer |
| --- | --- | --- |
| macOS | `bun run --filter @stoa/desktop build --bundles dmg` | `.dmg` |
| Native Windows | `bun run --filter @stoa/desktop build --bundles nsis` | `.exe` |
| macOS or Linux with Docker | `scripts/build-desktop-windows.sh <output-dir>` | Windows x64 `.exe` |

- On macOS, `tooling/desktop-build.ts` signs the app with the first valid code-signing identity in
  the Keychain (`security find-identity -v -p codesigning`) unless `APPLE_SIGNING_IDENTITY` is set.
  Without one the build stops, because Desktop notifications need a stable app identity. Pass
  `--no-sign` only for a package that will not be used for notifications. `--no-sign` skips Tauri's
  updater signing as well, which these builds do not use: release packages are signed separately
  with the [updater key](#updater-key).
- Releases are signed only with an Apple Development identity of the Team named by
  `desktopSigningTeam` in the [distribution config](../../distribution/README.md) (the official
  distribution's is a free Personal Team), never the first one listed. macOS ties
  permissions to the signing identity, so a release, or an update installed over it, signed by
  another identity would look like a different app. The Team ID also keeps Keychain access across
  updates: WebKit keeps the `Stoa WebCrypto Master Key` item, which wraps the non-extractable
  device key, and macOS limits it to the signer's Team ID, or to each build's cdhash when the
  signature has none, which asks for the login password after every update. The app's designated
  requirement names the certificate's subject (`Apple Development: <Apple Account> (<id>)`), not
  its hash, so a replacement certificate serves as well: on a Mac without one, sign in to that
  Apple Account in Xcode → Settings → Apple Accounts, select its Personal Team and create an
  `Apple Development` certificate under Manage Certificates. It expires after a year; create a new
  one the same way. The release workflow signs with such an identity exported from Keychain Access
  as a `.p12` (certificate and private key) into the `desktop-release` Environment's
  `APPLE_DEVELOPMENT_P12_BASE64` and `APPLE_DEVELOPMENT_P12_PASSWORD`; replace both when it
  expires.
- If the DMG step times out in Finder's AppleScript window layout, rebuild with `CI=true`; the
  bundler then skips only the cosmetic icon placement. `hdiutil verify <dmg>` checks the image.
- Both packages carry the Desktop app's third-party notices as the resource
  `THIRD_PARTY_NOTICES.md` (`bundle.resources` in `tauri.conf.json`,
  [third-party notices](third-party-notices.md)).
- Keep the configured minimum WebView2 version (`123.0.0.0`) in
  `apps/desktop/src-tauri/tauri.windows.conf.json`. The Windows executable embeds
  `apps/desktop/src-tauri/windows/app.manifest` so layered Win32 caption child windows work on
  Windows 8 and newer without an external runtime installer.
- `scripts/build-desktop-windows.sh` cross-builds the x64 NSIS installer in the
  `ops/desktop-windows.Dockerfile` image: cargo-xwin supplies the MSVC CRT and Windows SDK, LLVM
  links and compiles resources, Debian's NSIS packages, and Bun runs the Tauri CLI. It installs only
  `@stoa/desktop`'s dependencies, builds a copy of the files Git tracks or would track (never
  ignored ones, such as credentials and keys), and writes the installer to the output directory. Cargo home (`CARGO_HOME`, including the registry and `.package-cache` lock)
  stays in the shared `stoa-cargo-home` Docker volume; target, Windows SDK and Tauri caches stay
  in the `stoa-desktop-windows-*` Docker volumes (target rotates above 5 GiB by default). The
  installer is unsigned. Pass `docker run` limits in `STOA_DESKTOP_DOCKER_RUN_ARGS` and a target
  cache bound in `STOA_DESKTOP_TARGET_MAX_MIB`.

Check the command outcome and find the new file in Cargo's target directory, normally
`target/release/bundle/dmg/` or `target/release/bundle/nsis/`, or in the cross-build's output
directory. Report its absolute path. Never return an old artifact after a failed build. If
prerequisites are missing, set them up or report what is missing.

Building an installer does not install it, replace a running app or restart a Daemon. Publishing
follows [Desktop release](#desktop-release).

## Desktop release

A Desktop runtime change is published as the next stable `desktop-v<version>` release.
The release carries the Windows installer and the macOS disk
image with their `.sha256` files, and the central Server offers both as
[release downloads](../architecture/version-notices.md#release-downloads). The macOS app is signed
with the Apple Development identity of the `desktopSigningTeam` (the official distribution's
Personal Team) and is not notarized, so Gatekeeper warns on first launch. The Windows installer is
unsigned, so SmartScreen warns on first launch.

The release also carries what the installed app [updates itself](../architecture/native-shells.md#app-update)
with: the macOS update package `stoa-desktop-<version>-macos-arm64.app.tar.gz` with its `.sha256`,
and for each platform a `.sig`, the package's signature by the [updater key](#updater-key)
(`stoa-desktop-<version>-windows-x64.exe.sig` for the installer, which is itself the Windows
package). The Server offers an in-app update for a platform once its `.sig` is published.

Releases come only from the release repository (`releaseRepository` in the distribution config):
the `Desktop release` workflow (`.github/workflows/desktop-release.yml`) builds a stable tag only
there, for an annotated tag on its `main` whose CI passed there, so anyone can tie each package to
a public commit.

1. Put the change with its [Desktop version](#desktop-version) bump on `main` of the release
   repository, wait for its CI, then tag that commit there and push only the tag:

   ```sh
   git tag -a desktop-v<version> <full-commit> -m "Stoa Desktop <version>"
   git push origin refs/tags/desktop-v<version>
   ```

2. The tag starts the workflow, on GitHub-hosted runners:
   - `gate` checks the tag, that CI passed on the push of its commit to `main`, that the version
     is above every other `desktop-v*` tag, and that all three Desktop version files name it.
   - `build-macos`, on an Apple Silicon runner, imports the Apple Development identity of the
     `desktopSigningTeam` from the `desktop-release` Environment (`APPLE_DEVELOPMENT_P12_BASE64`,
     the base64 of the identity exported as `.p12`, and `APPLE_DEVELOPMENT_P12_PASSWORD`) into a
     keychain of that run, with Apple's intermediate certificate, and builds the app, the disk
     image and the update package (`scripts/release-desktop-macos.sh`). It verifies the disk image,
     the release Team ID on the app and the code signature after unpacking the update package.
   - `build-windows` cross-builds the installer in ARM64 Docker
     (`scripts/release-desktop-windows.sh`, [packages](#desktop-packages)).
   - `publish`, in the `desktop-release` Environment, attests the packages' build provenance, signs
     the Windows installer and the macOS update package with the [updater key](#updater-key),
     writes every `.sha256`, and publishes them in a draft that it downloads and compares before
     publishing the stable release.

   ```sh
   gh run list --repo <release repository> --workflow desktop-release.yml --branch desktop-v<version>
   gh run watch --repo <release repository> <run-id> --exit-status
   ```

3. Within a few minutes the official Server's `/api/releases` lists the new version for each
   platform, each Desktop entry with `update`, and its
   `/api/releases/desktop/<platform>/update?current=<previous version>` answers with the new version.

On an Apple Silicon Mac with Docker, `scripts/release-desktop.sh <version> "$(mktemp -d)"` builds the
same packages from a checkout of the tag with the same scripts, signed with the Keychain's identity,
without publishing anything. The Mac's Cargo target directory defaults to
`~/Library/Caches/stoa-desktop-release` (`STOA_DESKTOP_TARGET_DIR` overrides it).

The build passes the version to Tauri and the app (`STOA_RELEASE_VERSION`,
`tooling/desktop-build.ts`), and the app's `build.rs` refuses any version but its files'.

A failed workflow leaves the release as a draft. Fix the cause and publish the next patch when
the draft already has publication assets. Never overwrite a release or move a tag.

### Updater key

The in-app updater installs only a package whose signature verifies with the public key built into
the installed app, the distribution's `desktopUpdaterPublicKey` (for the official distribution
also `plugins.updater.pubkey` in `apps/desktop/src-tauri/tauri.conf.json`). This
signature is separate from OS code signing and cannot be turned off. The private key is a minisign
key without a password, kept like the Daemon's release key:

- Its only working copies are the `STOA_DESKTOP_UPDATER_KEY` secrets of the `desktop-release`
  GitHub Environments of the repositories that publish, given to the signing step alone. No
  machine that builds holds it.
- Keep a recovery copy outside GitHub. Releases never read or recreate the key.
- `scripts/release-desktop.py sign` signs with the `@stoa/desktop` Tauri CLI and verifies each
  signature with OpenSSL against the tag's `desktopUpdaterPublicKey`, so a missing key,
  a key that is not the app's, or a placeholder public key fails before anything is published.

Creating it, once, before the first release that contains the updater:

```sh
bun install --frozen-lockfile --filter @stoa/desktop
key_dir=$(mktemp -d)
(umask 077 && apps/desktop/node_modules/.bin/tauri signer generate --ci --password '' \
  --write-keys "$key_dir/stoa-desktop-updater.key")
cat "$key_dir/stoa-desktop-updater.key.pub"   # into desktopUpdaterPublicKey (and, officially, plugins.updater.pubkey), committed
gh api --method PUT repos/<release repository>/environments/desktop-release
gh secret set STOA_DESKTOP_UPDATER_KEY --env desktop-release --repo <release repository> \
  < "$key_dir/stoa-desktop-updater.key"
# Keep the contents of both files in the recovery copy, then:
rm -rf "$key_dir"
```

When the key is missing, `Desktop release` stops at `Sign the Windows and macOS updates`, before
anything is published. Restore the secret with the `gh secret set` line above, then rerun the
failed run with `gh run rerun <run-id>`.

If the private key itself is lost, installed apps can no longer update themselves: create a new key
as above, replace the public key in the next release, and every device installs that release from
its download by hand. The same holds for the first release that contains the updater, since older
apps have none.

## Validation scope

Root Bun `build`, `check` and `test` target Web, plus the shared brand, protocol and Agent core boundary and provider icon (`agent:check`) checks; `check` also type-checks the Agent runtime, Agent protocol and Agent core.
`mise run check` and `mise run test` cover the shared Rust crates, Server, Daemon, compiled Agent
runtime and release tooling, excluding Desktop compilation and Android sync/build. Neither packages
installers.

When native code changes, run the relevant checks on a platform or target that can run them. For
Desktop, `bun run --filter @stoa/desktop check` and `test` are separate from packaging. Report
checks that no available platform can run. Reuse still-valid implementation checks when releasing
instead of rerunning the whole pipeline.
