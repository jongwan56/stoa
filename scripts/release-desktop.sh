#!/usr/bin/env bash
# Build both packages of the tagged Desktop on Apple Silicon with the scripts the `Desktop release`
# workflow builds them with, without signing the updates or publishing anything.
set -euo pipefail

usage="usage: release-desktop.sh <version> <output-dir>"
[ $# -eq 2 ] || { echo "$usage" >&2; exit 2; }
version=$1
output=$2
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { echo "$usage" >&2; exit 2; }
mkdir -p "${output}"
output=$(cd "${output}" && pwd)
test -z "$(ls -A "${output}")"
cd "$(dirname "$0")/.."
scripts/release-desktop-macos.sh "${version}" "${output}"
scripts/release-desktop-windows.sh "${version}" "${output}"
