#!/usr/bin/env bash
# Build both macOS executables from the checked-out release tag.
set -euo pipefail

if [ "$#" -ne 2 ]; then
    echo "Usage: release-daemon-macos.sh <version> <output-dir>. To publish, use release-daemon.sh." >&2
    exit 2
fi
version=${1:?usage: release-daemon-macos.sh <version> <output-dir>}
output=${2:?usage: release-daemon-macos.sh <version> <output-dir>}
tag="daemon-v${version}"
root=$(cd "$(dirname "$0")/.." && pwd)
target=${STOA_DAEMON_TARGET_DIR:-${HOME}/Library/Caches/stoa-daemon-release}
commit=$(git -C "${root}" rev-parse HEAD)
test "$(uname -s)/$(uname -m)" = Darwin/arm64
test "$(git -C "${root}" rev-parse "refs/tags/${tag}^{commit}")" = "${commit}"
test -z "$(git -C "${root}" status --porcelain --untracked-files=normal)"

mkdir -p "${output}" "$(dirname "${target}")"
output=$(cd "${output}" && pwd)
target=$(cd "$(dirname "${target}")" && pwd)/$(basename "${target}")
case "${output}/" in
    "${target}/"*) echo "Use an output directory outside the Cargo cache." >&2; exit 1 ;;
esac
for platform in macos-arm64 macos-x64; do
    test ! -e "${output}/stoa-${platform}"
done

export MACOSX_DEPLOYMENT_TARGET=13.0
export CARGO_TARGET_DIR="${target}"
export CARGO_BUILD_BUILD_DIR="${target}"
export STOA_BUILD_COMMIT="${commit}"
export STOA_RELEASE_VERSION="${version}"
cd "${root}"
mise exec -- rustup target add aarch64-apple-darwin x86_64-apple-darwin
mise exec -- python3 scripts/build-artifacts.py with-release-cache "${target}" bash -ec '
    . scripts/release-paths.sh .
    cargo build --release --locked -p stoa-daemon --bin stoa --target aarch64-apple-darwin
    arm="$CARGO_TARGET_DIR/aarch64-apple-darwin/release/stoa"
    test "$("$arm" --version)" = "stoa $1"
    release_paths_check "$arm"
    cp "$arm" "$2/stoa-macos-arm64"
    cargo build --release --locked -p stoa-daemon --bin stoa --target x86_64-apple-darwin
    intel="$CARGO_TARGET_DIR/x86_64-apple-darwin/release/stoa"
    lipo -verify_arch x86_64 "$intel"
    if arch -x86_64 /usr/bin/true 2>/dev/null; then
        test "$(arch -x86_64 "$intel" --version)" = "stoa $1"
    fi
    release_paths_check "$intel"
    cp "$intel" "$2/stoa-macos-x64"
' build "${version}" "${output}"
