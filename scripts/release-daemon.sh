#!/usr/bin/env bash
# Build the tagged Daemon on Apple Silicon with the scripts the `Daemon release` workflow builds
# it with, without publishing anything.
set -euo pipefail

usage="usage: release-daemon.sh <version> <output-dir>"
[ $# -eq 2 ] || { echo "$usage" >&2; exit 2; }
version=$1
output=$2
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { echo "$usage" >&2; exit 2; }
tag="daemon-v${version}"
mkdir -p "${output}"
output=$(cd "${output}" && pwd)
test -z "$(ls -A "${output}")"
cd "$(dirname "$0")/.."
test "$(uname -s)/$(uname -m)" = Darwin/arm64
test "$(git cat-file -t "refs/tags/${tag}")" = tag
test "$(git rev-parse "refs/tags/${tag}^{commit}")" = "$(git rev-parse HEAD)"
test -z "$(git status --porcelain --untracked-files=normal)"

mise run daemon:windows-lint
scripts/release-daemon-web.sh "${version}" "${output}"
scripts/release-daemon-macos.sh "${version}" "${output}"
scripts/build-daemon-containers.sh "${output}" "${version}"
