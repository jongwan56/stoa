#!/usr/bin/env bash
# Runs `tooling/verify` with the arguments given and the scope of a CI run
# (.github/workflows/ci.yml): a pull request's change against its base branch, or every check of a
# push against main before the push. The scope is passed as arguments, never word-split.
set -euo pipefail
verify=(bun tooling/verify/index.ts "$@")
if [ -z "${STOA_CI_BASE:-}" ]; then
  echo "verify.sh: STOA_CI_BASE is empty; CI runs only on pull requests and pushes to main" >&2
  exit 1
fi
if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
  exec "${verify[@]}" --base "$STOA_CI_BASE"
elif [[ "$STOA_CI_BASE" =~ ^0+$ ]]; then
  # The push that created main has nothing before it.
  exec "${verify[@]}" --all
elif git merge-base --is-ancestor "$STOA_CI_BASE" HEAD 2>/dev/null; then
  exec "${verify[@]}" --all --base "$STOA_CI_BASE"
else
  # Only a force push leaves main before the push outside its history; main's ruleset blocks one.
  echo "verify.sh: main before the push ($STOA_CI_BASE) is not in the history of $(git rev-parse HEAD)," \
    "so main was force-pushed; push a commit on top of it to run CI" >&2
  exit 1
fi
