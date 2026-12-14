#!/usr/bin/env bash
# Build the unsigned release APK of the checked-out Android release tag in the Android toolchain
# image, check it (scripts/release-android.py collect) and write it as
# <output-dir>/stoa-android-<version>-unsigned.apk. The `Android release` workflow and
# release-android.sh build with this; the workflow signs it (scripts/release-android.py sign).
set -euo pipefail

usage="usage: build-android-release.sh <version> <google-services.json> <output-dir>"
[ $# -eq 3 ] || { echo "$usage" >&2; exit 2; }
version=$1 google_services=$2 output=$3
test -s "$google_services"
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$output"
output=$(cd "$output" && pwd)
test ! -e "$output/stoa-android-$version-unsigned.apk"
cd "$root"
test "$(git rev-parse "refs/tags/android-v${version}^{commit}")" = "$(git rev-parse HEAD)"
test -z "$(git status --porcelain --untracked-files=normal)"
# The Gradle build reads the Firebase client configuration from the app's directory, where Git
# ignores it; it is there only during this build.
firebase=apps/android/android/app/google-services.json
if [ -e "$firebase" ]; then
    echo "$firebase already exists; build releases from a checkout without one" >&2
    exit 1
fi
# The builder's home, with Gradle's caches, persists between builds. It defaults to a directory
# under the user's home, which every Docker setup mounts writably; Colima, for one, does not share
# the system temporary directory writably.
home=${STOA_ANDROID_BUILD_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/stoa/android-build-home}
trap 'rm -f "$root/$firebase"' EXIT
mkdir -p "$home"
(umask 077 && cp "$google_services" "$firebase")

docker build --tag stoa-android-build:api36 --file ops/android-build.Dockerfile .
# The bundled Web build names this commit, which a Git worktree's metadata outside the mounted
# checkout could not tell it.
docker run --rm \
    --user "$(id -u):$(id -g)" \
    --env HOME=/home/builder \
    --env GRADLE_USER_HOME=/home/builder/.gradle \
    --env STOA_DISTRIBUTION \
    --env STOA_BUILD_COMMIT="$(git rev-parse HEAD)" \
    --env STOA_ANDROID_VERSION="$version" \
    --volume "$root:/workspace" \
    --volume "$home:/home/builder" \
    --workdir /workspace \
    stoa-android-build:api36 \
    bash -euo pipefail -c '
      bun install --frozen-lockfile
      bun run --filter @stoa/web build
      bun run --filter @stoa/android check
      cd apps/android/android
      ./gradlew --no-daemon assembleRelease
      outputs=app/build/outputs/apk/release
      /opt/android-sdk/build-tools/35.0.0/aapt2 dump badging "$outputs/app-release-unsigned.apk" \
        > "$outputs/badging.txt"
    '
# The versionCode, version and notices the release must have.
python3 -B scripts/release-android.py collect "$version" \
    apps/android/android/app/build/outputs/apk/release "$output"
