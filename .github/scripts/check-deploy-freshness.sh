#!/usr/bin/env bash
# WP-01A deployment freshness check.
#
# Usage: check-deploy-freshness.sh <expected-sha> [remote] [branch]
#
# Compares the expected commit (github.sha for the workflow run)
# against the current remote branch HEAD, immediately before
# deployment. This prevents a historical workflow rerun from
# deploying an older commit after a newer commit has reached
# production.
#
# Outcomes:
# - Match: writes deploy=true to $GITHUB_OUTPUT (or stdout locally),
#   exit 0.
# - Stale: writes deploy=false, emits a visible warning diagnostic,
#   exit 0 so the run succeeds with deployment explicitly skipped.
# - Remote HEAD cannot be determined: exit 1 (fail closed). The
#   deploy step never runs because this step failed.
set -euo pipefail

expected_sha="${1:?expected SHA argument is required}"
remote="${2:-origin}"
branch="${3:-master}"

emit_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "deploy=$1" >>"$GITHUB_OUTPUT"
  else
    echo "deploy=$1"
  fi
}

if ! remote_line="$(git ls-remote "$remote" "refs/heads/$branch")"; then
  echo "::error title=Deployment freshness check failed::Could not query remote $remote for refs/heads/$branch. Failing closed: deployment will not run."
  exit 1
fi

remote_sha="$(printf '%s\n' "$remote_line" | awk 'NR == 1 { print $1 }')"

if [ -z "$remote_sha" ]; then
  echo "::error title=Deployment freshness check failed::Remote $remote returned no HEAD for refs/heads/$branch. Failing closed: deployment will not run."
  exit 1
fi

if [ "$remote_sha" != "$expected_sha" ]; then
  echo "::warning title=Stale deployment skipped::Workflow commit $expected_sha is not current $branch HEAD $remote_sha. Skipping deployment so stale code is not deployed over a newer release."
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Deployment skipped: stale commit"
      echo ""
      echo "Workflow commit \`$expected_sha\` is not current \`$branch\` HEAD \`$remote_sha\`."
      echo "Deployment was skipped so stale code is not deployed over a newer release."
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  emit_output false
  exit 0
fi

echo "Deployment freshness confirmed: $expected_sha is current $branch HEAD."
emit_output true
