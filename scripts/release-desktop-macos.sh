#!/usr/bin/env bash
# Build the macOS app, disk image and update package of the checked-out Desktop release tag on
# Apple Silicon, signed with the one Apple Development identity of the distribution's
# desktopSigningTeam in the Keychain. The `Desktop release` workflow and release-desktop.sh both
# build with this.
set -euo pipefail

version=${1:?usage: release-desktop-macos.sh <version> <output-dir>}
output=${2:?usage: release-desktop-macos.sh <version> <output-dir>}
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
test "$(uname -s)/$(uname -m)" = Darwin/arm64
target=${STOA_DESKTOP_TARGET_DIR:-${HOME}/Library/Caches/stoa-desktop-release}
# The Apple Team whose development certificate signs releases (distribution/README.md).
team=$(python3 -B scripts/release_inputs.py distribution desktopSigningTeam)

# The certificate's subject OU is its Team ID.
identities=$(security find-identity -v -p codesigning |
  sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) "Apple Development: .*"$/\1/p' | sort -u |
  while read -r hash; do
    if security find-certificate -a -Z -p |
      awk -v hash="${hash}" '/^SHA-1 hash: / { keep = $3 == hash; next } keep' |
      openssl x509 -noout -subject -nameopt RFC2253 | grep -Eq "(^|,)OU=${team}(,|$)"; then
      echo "${hash}"
    fi
  done)
if [ "$(printf '%s' "${identities}" | grep -c .)" != 1 ]; then
  echo "Exactly one valid Apple Development identity of team ${team} must be in the Keychain" >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT
for name in dmg app.tar.gz; do test ! -e "${output}/${prefix}-macos-arm64.${name}"; done
mise exec -- bun install --frozen-lockfile --filter @stoa/desktop
# The bundle directories are shared between releases. Keep the lock through the copies.
mise exec -- python3 scripts/build-artifacts.py with-release-cache --no-rotate "${target}" bash -euo pipefail -c '
    target=$1 output=$2 prefix=$3 work=$4 identity=$5 team=$6 commit=$7 version=$8
    rm -rf "${target}/release/bundle/dmg" "${target}/release/bundle/macos"
    export CARGO_TARGET_DIR="${target}"
    . scripts/release-paths.sh .
    # CI only skips the Finder window layout, whose AppleScript can time out.
    CI=true STOA_BUILD_COMMIT="${commit}" STOA_RELEASE_VERSION="${version}" \
      APPLE_SIGNING_IDENTITY="${identity}" bun run --filter @stoa/desktop build --bundles app,dmg
    built=("${target}"/release/bundle/dmg/*.dmg)
    test "${#built[@]}" = 1
    hdiutil verify "${built[0]}"
    app="${target}/release/bundle/macos/Stoa.app"
    release_paths_check "${app}"
    codesign --verify --deep --strict "${app}"
    signed_by=$(codesign --display --verbose=2 "${app}" 2>&1)
    grep -Fxq "TeamIdentifier=${team}" <<<"${signed_by}"

    cp "${built[0]}" "${output}/${prefix}-macos-arm64.dmg"
    update="${output}/${prefix}-macos-arm64.app.tar.gz"
    # The updater archive contains one app. Leave out quarantine and provenance attributes.
    COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -czf "${update}" \
      -C "$(dirname "${app}")" "$(basename "${app}")"
    mkdir "${work}/unpacked"
    tar -xzf "${update}" -C "${work}/unpacked"
    codesign --verify --deep --strict "${work}/unpacked/Stoa.app"
' build "${target}" "${output}" "${prefix}" "${work}" "${identities}" "${team}" "${commit}" \
  "${version}"

