#!/usr/bin/env bash
# Cross-build the Windows installer of the checked-out Desktop release tag in Docker
# (build-desktop-windows.sh) and write it as <output-dir>/stoa-desktop-<version>-windows-x64.exe.
# The `Desktop release` workflow and release-desktop.sh both build with this.
set -euo pipefail

version=${1:?usage: release-desktop-windows.sh <version> <output-dir>}
output=${2:?usage: release-desktop-windows.sh <version> <output-dir>}
[ $# -eq 2 ]
tag="desktop-v${version}"
prefix="stoa-desktop-${version}"
mkdir -p "${output}"
output=$(cd "${output}" && pwd)
cd "$(dirname "$0")/.."
commit=$(git rev-parse HEAD)
test "$(git cat-file -t "refs/tags/${tag}")" = tag
test "$(git rev-parse "refs/tags/${tag}^{commit}")" = "${commit}"
test -z "$(git status --porcelain --untracked-files=normal)"
# The Desktop's files name the version; build.rs checks the whole build version.
python3 -B scripts/release-desktop.py versions "${version%%-*}"
test ! -e "${output}/${prefix}-windows-x64.exe"
work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT

# The Windows cross-build copies the checkout. Give it an exact source tree with no node_modules
# mounted from the Mac and keep the staged installer outside the checkout. The files are dated at
# extraction, not at the commit, so the cached Windows target never counts as newer than them.
mkdir "${work}/source"
git archive HEAD | tar -xmf - -C "${work}/source"
STOA_BUILD_COMMIT="${commit}" STOA_RELEASE_VERSION="${version}" \
  "${work}/source/scripts/build-desktop-windows.sh" "${work}/windows"
built=("${work}"/windows/*-setup.exe)
test "${#built[@]}" = 1
mv "${built[0]}" "${output}/${prefix}-windows-x64.exe"

