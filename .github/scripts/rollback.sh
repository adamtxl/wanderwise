#!/usr/bin/env bash
# WP-01D: human-authorized application rollback.
#
# Redeploys a previous Fly release image (Fly has no rollback
# command; rollback is deploying the older image). This rolls back
# the application only: database migrations, secrets, and fly.toml
# are NOT reversed. Never automatically reverse migrations.
#
# Usage: rollback.sh <image-ref>
#   The image is always operator-selected from a deployment whose
#   smoke check passed. Release history alone cannot prove health:
#   duplicate images and prior rollbacks make automatic selection
#   unreliable, so there is deliberately no default target.
# Environment:
#   FLYCTL       flyctl binary (default: flyctl)
#   FLY_APP      Fly app name (default: wanderwise-at)
#   HEALTH_URL   health endpoint to verify after rollback
#   LOCK_FILE    mutual-exclusion lock (default: /tmp/wanderwise-rollback.lock)
set -euo pipefail

FLYCTL="${FLYCTL:-flyctl}"
FLY_APP="${FLY_APP:-wanderwise-at}"
HEALTH_URL="${HEALTH_URL:-https://wanderwise-at.fly.dev}"
EXPECTED_CONTRACT="${EXPECTED_CONTRACT:-}"
case "$EXPECTED_CONTRACT" in
  legacy) ;;
  v2)
    if [ -z "${READINESS_TOKEN:-}" ]; then
      echo "::error::READINESS_TOKEN is required for v2 rollback verification"
      exit 1
    fi
    ;;
  *)
    echo "::error::EXPECTED_CONTRACT must be affirmatively declared as legacy or v2"
    exit 1
    ;;
esac
# flyctl and every other child must not inherit the readiness credential;
# only the v2 smoke check below receives it.
export -n READINESS_TOKEN
LOCK_FILE="${LOCK_FILE:-/tmp/wanderwise-rollback.lock}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Prevent concurrent rollback operations on this host. In GitHub
# Actions the shared concurrency group also excludes deployments.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "::error::Another rollback operation is already in progress"
  exit 1
fi

IMAGE="${1:-}"
if [ -z "$IMAGE" ]; then
  echo "::error::Explicit rollback image required. Choose one from a deployment run whose smoke check passed (see docs/rollback-runbook.md)"
  exit 1
fi

# Only accept images from this app's Fly registry namespace.
case "$IMAGE" in
  "registry.fly.io/$FLY_APP:"* | "registry.fly.io/$FLY_APP@"*) ;;
  *)
    echo "::error::Refusing to roll back to unexpected image: $IMAGE"
    exit 1
    ;;
esac

echo "Rolling back $FLY_APP to $IMAGE"
if ! "$FLYCTL" deploy --app "$FLY_APP" --image "$IMAGE"; then
  echo "::error::Rollback deploy failed for $IMAGE. Production state is unchanged or partially updated; see docs/rollback-runbook.md"
  exit 1
fi

echo "Verifying health at $HEALTH_URL"
run_smoke() {
  if [ "$EXPECTED_CONTRACT" = "v2" ]; then
    # A prefix assignment: the value goes to this one child's environment,
    # never into an argument list.
    READINESS_TOKEN="$READINESS_TOKEN" EXPECTED_CONTRACT="$EXPECTED_CONTRACT" \
      bash "$SCRIPT_DIR/smoke-check.sh" "$HEALTH_URL" "${SMOKE_ATTEMPTS:-12}" "${SMOKE_DELAY:-5}"
  else
    EXPECTED_CONTRACT="$EXPECTED_CONTRACT" \
      bash "$SCRIPT_DIR/smoke-check.sh" "$HEALTH_URL" "${SMOKE_ATTEMPTS:-12}" "${SMOKE_DELAY:-5}"
  fi
}
if ! run_smoke; then
  echo "::error::Rollback deployed but health verification failed. See docs/rollback-runbook.md"
  exit 1
fi

echo "Rollback complete and healthy: $IMAGE"
echo "Reconcile GitHub master with production before the next deployment (docs/rollback-runbook.md)."
