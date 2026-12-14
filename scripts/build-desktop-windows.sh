#!/usr/bin/env bash
# Cross-builds the Windows Desktop NSIS installer (x64) in Docker on macOS or Linux.
# Usage: build-desktop-windows.sh <output-dir>
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
output=${1:?usage: build-desktop-windows.sh <output-dir>}
image=stoa-desktop-windows
# Extra `docker run` options, such as CPU, memory and disk limits on a host shared with the
# production Server.
read -r -a run_args <<<"${STOA_DESKTOP_DOCKER_RUN_ARGS:-}"
# Cargo never deletes artifacts of older toolchains or profiles, so the cached target volume is
# rotated between builds above this many MiB.
max_target_mib=${STOA_DESKTOP_TARGET_MAX_MIB:-5120}
commit=${STOA_BUILD_COMMIT:-$(git -C "${root}" rev-parse HEAD)}

mkdir -p "${output}"
output=$(cd "${output}" && pwd)

previous_image=$(docker image inspect -f '{{.Id}}' "${image}" 2>/dev/null || true)
docker build --quiet --tag "${image}" --file "${root}/ops/desktop-windows.Dockerfile" \
  "${root}/ops" >/dev/null
current_image=$(docker image inspect -f '{{.Id}}' "${image}")
if [ -n "${previous_image}" ] && [ "${previous_image}" != "${current_image}" ] \
  && docker image inspect "${previous_image}" >/dev/null 2>&1; then
  if ! docker image rm "${previous_image}" >/dev/null; then
    echo "warning: could not remove replaced builder image ${previous_image}" >&2
  fi
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
# Only the files Git tracks or would track go into the container (scripts/source-files.sh).
. "${root}/scripts/source-files.sh"
files="${scratch}/source-files"
source_files "${root}" > "${files}"
COPYFILE_DISABLE=1 tar -C "${root}" --no-recursion --null -T "${files}" -cf - \
  | docker run --rm -i ${run_args[@]+"${run_args[@]}"} \
  --volume stoa-cargo-home:/cargo-home \
  --volume stoa-desktop-windows-target:/target \
  --volume stoa-desktop-windows-xwin:/xwin \
  --volume stoa-desktop-windows-cache:/root/.cache \
  --env CARGO_HOME=/cargo-home \
  --env CARGO_TARGET_DIR=/target \
  --env XWIN_CACHE_DIR=/xwin \
  --env STOA_BUILD_COMMIT="${commit}" \
  --env STOA_DISTRIBUTION \
  --env STOA_RELEASE_VERSION \
  --env STOA_DESKTOP_TARGET_MAX_MIB="${max_target_mib}" \
  "${image}" \
  bash -euo pipefail -c '
    # The installer archive is the only output sent to the host on stdout.
    exec 3>&1 1>&2
    exec 9>/target/.stoa-cache.lock
    flock -x 9
    trim_target() {
      if [ "$(du -sm /target | cut -f1)" -gt "${STOA_DESKTOP_TARGET_MAX_MIB}" ]; then
        echo "Rotating the Desktop target cache above ${STOA_DESKTOP_TARGET_MAX_MIB} MiB" >&2
        find /target -mindepth 1 -maxdepth 1 ! -name .stoa-cache.lock -exec rm -rf -- {} +
      fi
    }
    trim_target
    trap trim_target EXIT
    mkdir -p /tmp/stoa-source
    tar -C /tmp/stoa-source -xf -
    cd /tmp/stoa-source
    . scripts/release-paths.sh .
    release_paths_clang_cl
    bun install --frozen-lockfile --filter @stoa/desktop
    export PATH="/tmp/stoa-source/apps/desktop/node_modules/.bin:/tmp/stoa-source/node_modules/.bin:${PATH}"
    cd apps/desktop
    # The bundle directory keeps installers of earlier versions; start it empty.
    bundle=/target/x86_64-pc-windows-msvc/release/bundle/nsis
    rm -rf "${bundle}"
    bun ../../tooling/desktop-build.ts \
      --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis
    installers=("${bundle}"/*-setup.exe)
    test "${#installers[@]}" = 1
    release_paths_check /target/x86_64-pc-windows-msvc/release/stoa-desktop.exe
    tar -C "${bundle}" -cf - "$(basename "${installers[0]}")" >&3
  ' > "${scratch}/installer.tar"
tar -xf "${scratch}/installer.tar" -C "${scratch}"
find "${output}" -maxdepth 1 -type f -name "*-setup.exe" -delete
mv "${scratch}"/*-setup.exe "${output}/"
ls -l "${output}"/*-setup.exe
