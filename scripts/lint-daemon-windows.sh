#!/usr/bin/env bash
# Lints the Daemon for Windows on Linux, so Windows-only code cannot break a release unseen.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=stoa-daemon-windows-lint
# Extra `docker run` options, such as a CPU limit on a host shared with the production Server.
read -r -a run_args <<<"${STOA_LINT_DOCKER_RUN_ARGS:-}"
# Cargo never deletes artifacts of older toolchains or profiles, so the cached target volume is
# rotated between builds above this many MiB.
max_target_mib=${STOA_LINT_TARGET_MAX_MIB:-4096}

previous_image=$(docker image inspect -f '{{.Id}}' "${image}" 2>/dev/null || true)
docker build --quiet --tag "${image}" --file "${root}/ops/daemon-windows-lint.Dockerfile" \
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
  --volume stoa-daemon-windows-lint-target:/target \
  --env CARGO_HOME=/cargo-home \
  --env CARGO_TARGET_DIR=/target \
  --env STOA_BUILD_COMMIT=windows-lint \
  --env STOA_DISTRIBUTION \
  --env STOA_LINT_TARGET_MAX_MIB="${max_target_mib}" \
  "${image}" \
  bash -euo pipefail -c '
    exec 9>/target/.stoa-cache.lock
    flock -x 9
    trim_target() {
      if [ "$(du -sm /target | cut -f1)" -gt "${STOA_LINT_TARGET_MAX_MIB}" ]; then
        echo "Rotating the Daemon lint target cache above ${STOA_LINT_TARGET_MAX_MIB} MiB" >&2
        find /target -mindepth 1 -maxdepth 1 ! -name .stoa-cache.lock -exec rm -rf -- {} +
      fi
    }
    trim_target
    trap trim_target EXIT
    mkdir -p /tmp/stoa-source
    tar -C /tmp/stoa-source -xf -
    cd /tmp/stoa-source
    cargo clippy --locked -p stoa-daemon --target x86_64-pc-windows-gnu --all-targets -- -D warnings
  '
