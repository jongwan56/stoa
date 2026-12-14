#!/usr/bin/env bash
# Build the Web that `stoa try` serves from the checked-out release tag, from the same commit as
# the Daemon that embeds its Server, and pack it reproducibly as <output-dir>/stoa-web.tar.gz.
set -euo pipefail

version=${1:?usage: release-daemon-web.sh <version> <output-dir>}
output=${2:?usage: release-daemon-web.sh <version> <output-dir>}
mkdir -p "${output}"
output=$(cd "${output}" && pwd)
test ! -e "${output}/stoa-web.tar.gz"
cd "$(dirname "$0")/.."
test "$(git rev-parse "refs/tags/daemon-v${version}^{commit}")" = "$(git rev-parse HEAD)"
if command -v bun >/dev/null 2>&1; then run_bun=(bun); else run_bun=(mise exec -- bun); fi
# A release checkout is fresh and has no node_modules.
"${run_bun[@]}" install --frozen-lockfile
STOA_BUILD_COMMIT="$(git rev-parse HEAD)" STOA_RELEASE_VERSION="${version}" \
    "${run_bun[@]}" run --filter @stoa/web build
python3 -B scripts/pack-web.py apps/web/dist "${output}/stoa-web.tar.gz"
