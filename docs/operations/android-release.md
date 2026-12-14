# Android build and GitHub release

Use this for a change that requires an Android app update
([native app delivery](native-app-releases.md#android)). Hosted Web-only changes and documentation,
test or local tooling changes do not require an APK.

The `Android release` workflow (`.github/workflows/android-release.yml`) builds and signs the APK
on a GitHub-hosted runner and publishes it as a stable GitHub release when an annotated
`android-vMAJOR.MINOR.PATCH` tag is pushed to the release repository (`releaseRepository` in the
[distribution config](../../distribution/README.md)); in any other repository it stops before the
build. Branch pushes, pull requests, tags with a prerelease suffix and Server or Daemon tags do not
start it. There is no debug build, local or SSH build step for a release. Google Play publication and device installation are outside this flow and
need explicit requests.

Signing and Firebase client configuration come from the `android-release` Environment secrets;
releases need no local keys or runner access. Besides the signing secrets, the Environment holds
`ANDROID_GOOGLE_SERVICES_JSON_BASE64`, the standard-base64 encoding of the Android Firebase
`google-services.json`. The workflow deletes both credential files in an always-run step, and
`google-services.json` is gitignored.

## Versions

`apps/android/package.json` names the version, which `apps/android/android/app/build.gradle` takes
as `versionName`, and the `versionCode` follows from it:
`((MAJOR × 100 + MINOR) × 1000 + PATCH) × 100 + 99`. A build of a prerelease `-alpha.N` (1 to 98)
of the version takes N instead of 99, so it falls between the version before it and its own. Codes
therefore follow version order, and every code is above those published before this scheme (up to
41). MINOR stays below 100 and PATCH below 1000. `scripts/release_inputs.py`
(`android_version_code`) computes the same codes, and the release build checks the APK's against
it.

The build passes the version to Gradle in `STOA_ANDROID_VERSION`. The container's home, with
Gradle's caches, is `STOA_ANDROID_BUILD_HOME`, by default
`${XDG_CACHE_HOME:-~/.cache}/stoa/android-build-home`, kept between builds; it must be a directory
Docker can mount writably, which the user's home is in every common setup. On a machine with Docker,
`scripts/release-android.sh <version> <google-services.json> "$(mktemp -d)"` builds the same
unsigned APK from a checkout of the tag, without signing or publishing anything.

## Procedure

1. Reuse relevant implementation validation. Choose the next stable Android version and set it in
   `apps/android/package.json`; its `versionCode` follows ([versions](#versions)).
2. Refresh the Android workspace version in `bun.lock` with `bun install --lockfile-only`, inspect
   the lockfile's actual `apps/android` version and commit it with the version change so the frozen
   install in Actions succeeds. If Bun keeps the old workspace version, edit that entry and verify
   `bun install --frozen-lockfile`. Android versions are independent of the Rust workspace and the
   Desktop app; do not bump or release those for an Android build.
3. Put the intended source on `main` of the release repository. Do not include unrelated
   uncommitted work.
4. Wait for the release repository's CI on that push to `main` to pass, then create an annotated
   tag at that exact commit in the release repository and push only the tag:

   ```sh
   git tag -a android-v<version> <full-commit> -m "Stoa Android <version>"
   git push origin refs/tags/android-v<version>
   ```

5. The tag starts the `Android release` workflow (`.github/workflows/android-release.yml`) on
   GitHub-hosted runners. Its `gate` checks that it runs in the release repository, that the tag
   is annotated and on `main`, that the `CI result` job of its CI passed on the push of the commit
   to `main` (a tag pushed before CI finished needs the run re-run once CI passed), that the
   version is above every other `android-v*` tag, and that the third-party sources the commit pins
   are published (`scripts/third_party_sources.py require`,
   [third-party notices](third-party-notices.md#corresponding-sources)). Then `publish`, in the
   `android-release` Environment:
   - builds the Web bundle and the unsigned APK in the toolchain image
     (`scripts/build-android-release.sh`) and checks its `versionCode` and version and that it
     carries its third-party notices (`assets/THIRD_PARTY_NOTICES.md` and the Web build's
     `assets/public/third-party/`), with `scripts/release-android.py collect`;
   - aligns and signs it with the Environment's keystore in the toolchain image, verifies it with
     `apksigner` and checks again, now also that its signing certificate is one of
     `androidSigningCertificates` (`scripts/release-android.py sign`);
   - attests the APK's build provenance, and publishes the APK and its `.sha256` in a draft with
     `--latest=false` that it downloads and compares byte for byte before publishing it with
     `isDraft=false` and `isPrerelease=false` (`scripts/release-android.py publish`). The run
     summary links to the release.
6. Find the run for the exact tag and wait for its conclusion:

   ```sh
   gh run list --repo <release repository> --workflow android-release.yml \
     --branch android-v<version> --event push
   gh attestation verify stoa-android-<version>.apk --repo <release repository>
   gh run watch --repo <release repository> <run-id> --exit-status
   gh release view --repo <release repository> android-v<version> \
     --json tagName,isDraft,isPrerelease,assets,url
   ```

7. Report success only when the exact run succeeded and the published non-prerelease contains
   `stoa-android-<version>.apk` and `stoa-android-<version>.apk.sha256`. Return the release or
   download link, not an expiring Actions artifact or a runner path.
8. Within a few minutes the official Server's release collector keeps the APK, and its
   `/api/releases` lists the `android` entry at the new version with the `.sha256` file's checksum.
   From then on an installed app with `appUpdateV1` offers the update in Settings › About and
   installs this APK itself ([Android app update](../architecture/native-shells.md#android-app-update)).
   Android installs it over the installed app only because it carries the same signing key and a
   higher `versionCode`. The app ID and Firebase registration are the distribution's `appId`.

To check the published files independently, download them into an empty directory. The checksum
must verify and the signer certificate SHA-256 digest must be one of `androidSigningCertificates`
in the [distribution config](../../distribution/README.md). The Server's
`/.well-known/assetlinks.json` declares the same digests for App Link verification, so a new signing
key also needs its fingerprint there and a Server built with it:

```sh
dir=$(mktemp -d)
gh release download android-v<version> --repo <release repository> --dir "$dir"
(cd "$dir" && shasum -a 256 -c stoa-android-<version>.apk.sha256)
<android-sdk>/build-tools/35.0.0/apksigner verify --print-certs "$dir/stoa-android-<version>.apk"
rm -rf "$dir"
```

## Failures

Never move or reuse a published tag. A failed run is not a release. A failure during publication
leaves the release as a draft; keep it as evidence and use a new version when artifacts may have
been published. Never fall back to a local or SSH build of a release or bypass the signing and
publication checks.

Android releases never take the repository's Latest release (`--latest=false`), so they do not
displace other components.

## Toolchain and signing secrets

`ops/android-build.Dockerfile` defines the toolchain image `stoa-android-build:api36`, which
`scripts/build-android-release.sh` and `scripts/release-android.py sign` build on the runner, or
on the machine that builds locally: pinned Bun, JDK 21, the Android command-line tools with their
checksum, SDK Platform 36 and Build Tools 35 and 36, plus minimal amd64 glibc, libstdc++ and zlib so
the x86_64-only SDK tools also run on an ARM64 host under emulation.

- `android-release` Environment: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` and `ANDROID_GOOGLE_SERVICES_JSON_BASE64`. Gradle
  builds the release unsigned; only `scripts/release-android.py sign` in the workflow signs, with
  the keystore mounted read-only into the toolchain image.
- Keep a recovery copy of the signing key outside GitHub. Releases never read or recreate it.
