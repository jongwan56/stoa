#!/usr/bin/env bash
# Build the tagged Android app's unsigned APK with the script the `Android release` workflow builds
# it with, without signing or publishing anything.
set -euo pipefail

usage="usage: release-android.sh <version> <google-services.json> <output-dir>"
[ $# -eq 3 ] || { echo "$usage" >&2; exit 2; }
version=$1
google_services=$2
output=$3
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { echo "$usage" >&2; exit 2; }
tag="android-v${version}"
google_services=$(cd "$(dirname "$google_services")" && pwd)/$(basename "$google_services")
mkdir -p "${output}"
output=$(cd "${output}" && pwd)
test -z "$(ls -A "${output}")"
cd "$(dirname "$0")/.."
test "$(git cat-file -t "refs/tags/${tag}")" = tag
scripts/build-android-release.sh "${version}" "${google_services}" "${output}"
