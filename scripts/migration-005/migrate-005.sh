#!/usr/bin/env bash
# Migration 005 driver: owner-run only. Procedure: docs/migration-005-runbook.md.
#
#   bash scripts/migration-005/migrate-005.sh <step> --app-role <role> [--synthetic]
#
# Steps:
#   preflight             read only; all checks must pass; records the baseline
#   apply                 preflight, confirmation, guarded apply, post-check applied
#   rollback              confirmation, guarded rollback, post-check rolledback
#   postcheck-applied     read only
#   postcheck-rolledback  read only
#
# The connection URL is read from standard input (hidden when it is a
# terminal), never from arguments, the environment or a file, and is never
# printed. It must be the direct (non-pooled) endpoint of the target branch,
# for the application's own role. Apply and rollback then ask you to type the
# database host to confirm.
#
# --synthetic restricts the target to a marked loopback ww_synth_ database
# (rehearsals). Without it, loopback targets are refused and sslmode must be
# require, verify-ca or verify-full.
#
# Exit codes: 0 success; 1 a check, psql or confirmation failed; 2 refused
# before connecting (usage, URL, file hashes).
set -euo pipefail
umask 077

readonly SHA_005=234e2798ecd57c3227898b772bee310c0751258e8b97400f2e2feab88059d395
readonly SHA_005_ROLLBACK=db5cac2104b23fc9208c8066556cc315cc6fb0caa38e02b741741a3d828b2fb4

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
MIGRATION="$REPO/migrations/005_email_verification.sql"
ROLLBACK="$REPO/migrations/005_email_verification.rollback.sql"

die() { echo "migrate-005: $2" >&2; exit "$1"; }

# --- arguments -----------------------------------------------------------------
STEP="${1:-}"
[ $# -gt 0 ] && shift
APP_ROLE=""
SYNTHETIC=0
while [ $# -gt 0 ]; do
  case "$1" in
    --app-role) [ $# -ge 2 ] || die 2 "--app-role needs a value"; APP_ROLE="$2"; shift 2 ;;
    --synthetic) SYNTHETIC=1; shift ;;
    *) die 2 "unknown argument: $1" ;;
  esac
done
case "$STEP" in
  preflight | apply | rollback | postcheck-applied | postcheck-rolledback) ;;
  *) die 2 "usage: migrate-005.sh preflight|apply|rollback|postcheck-applied|postcheck-rolledback --app-role <role> [--synthetic]" ;;
esac
[ -n "$APP_ROLE" ] || die 2 "--app-role <role> is required: the application's effective role (runbook step A2)"
[[ "$APP_ROLE" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die 2 "--app-role must be a plain lowercase role name"

# --- pinned files ----------------------------------------------------------------
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
[ "$(sha "$MIGRATION")" = "$SHA_005" ] || die 2 "migrations/005_email_verification.sql does not match the reviewed version"
[ "$(sha "$ROLLBACK")" = "$SHA_005_ROLLBACK" ] || die 2 "migrations/005_email_verification.rollback.sql does not match the reviewed version"
command -v psql >/dev/null || die 2 "psql not found on PATH"

# --- connection URL --------------------------------------------------------------
if [ -t 0 ]; then
  printf 'Paste the DIRECT endpoint URL for role %s (not echoed), then Enter: ' "$APP_ROLE" >&2
  IFS= read -rs WW_URL || die 2 "no URL given"
  echo >&2
else
  IFS= read -r WW_URL || die 2 "no URL given"
fi
[ -n "$WW_URL" ] || die 2 "no URL given"
case "$WW_URL" in
  postgresql://* | postgres://*) ;;
  *) die 2 "URL must start with postgresql://" ;;
esac
case "$WW_URL" in
  *-pooler*) die 2 "STOP: pooled endpoint (host contains -pooler). Use the direct endpoint." ;;
esac
REST="${WW_URL#*://}"
AUTHORITY="${REST%%/*}"
HOSTPORT="${AUTHORITY##*@}"
USERINFO=""
[ "$HOSTPORT" != "$AUTHORITY" ] && USERINFO="${AUTHORITY%@*}"
URL_USER="${USERINFO%%:*}"
if [[ "$HOSTPORT" == \[* ]]; then HOST="${HOSTPORT%%]*}]"; else HOST="${HOSTPORT%%:*}"; fi
PATHQ="${REST#"$AUTHORITY"}"
PATHQ="${PATHQ#/}"
DBNAME="${PATHQ%%\?*}"
QUERY=""
[ "$PATHQ" != "$DBNAME" ] && QUERY="${PATHQ#*\?}"
[ -n "$HOST" ] && [ -n "$DBNAME" ] || die 2 "URL must include a host and a database name"
[ -z "$URL_USER" ] || [ "$URL_USER" = "$APP_ROLE" ] || die 2 "the URL's user is not the application role $APP_ROLE"
SSLMODE="$(printf '%s' "$QUERY" | tr '&' '\n' | sed -n 's/^sslmode=//p' | tail -1)"
case "$HOST" in localhost | 127.0.0.1 | "[::1]") LOOPBACK=1 ;; *) LOOPBACK=0 ;; esac
if [ "$SYNTHETIC" = 1 ]; then
  [ "$LOOPBACK" = 1 ] || die 2 "--synthetic targets must be loopback"
  [[ "$DBNAME" =~ ^ww_synth_[a-z0-9_]+$ ]] || die 2 "--synthetic targets must be a ww_synth_ database"
else
  [ "$LOOPBACK" = 0 ] || die 2 "loopback target without --synthetic"
  case "$SSLMODE" in require | verify-ca | verify-full) ;; *) die 2 "sslmode must be require, verify-ca or verify-full" ;; esac
fi

# --- running psql ------------------------------------------------------------------
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$PWD/migration-005-$STEP-$STAMP.log"
BASELINE_FILE="$PWD/migration-005-baseline-$(printf '%s-%s' "$HOST" "$DBNAME" | tr -c 'A-Za-z0-9._-' '_').txt"
GUARD=()
[ "$SYNTHETIC" = 1 ] && GUARD=(-f "$HERE/synthetic-guard.sql")

# Only PATH and HOME are passed on: no PG* variables, no inherited settings,
# no ~/.psqlrc. Output goes to the terminal and the log; with pipefail the
# pipeline fails whenever psql fails.
run_psql() {
  local name="$1"; shift
  echo "== psql: $name" | tee -a "$LOG"
  env -i PATH="$PATH" HOME="$HOME" PGAPPNAME="ww-migration-005-$STEP" PGCONNECT_TIMEOUT=15 \
    psql "$WW_URL" -X -v ON_ERROR_STOP=1 -v app_role="$APP_ROLE" ${GUARD[@]+"${GUARD[@]}"} "$@" 2>&1 | tee -a "$LOG"
}

baseline_of() { grep -E '^BASELINE\|' "$1" | tail -1; }

preflight() {
  local out; out="$(mktemp)"
  if ! run_psql preflight -f "$HERE/preflight.sql" | tee "$out"; then
    rm -f "$out"; die 1 "PREFLIGHT FAILED. Nothing was changed. See $LOG"
  fi
  grep -q 'ALL PREFLIGHT CHECKS PASSED' "$out" || { rm -f "$out"; die 1 "preflight did not report success. See $LOG"; }
  baseline_of "$out" > "$BASELINE_FILE"
  rm -f "$out"
  [ -s "$BASELINE_FILE" ] || die 1 "preflight produced no baseline"
  echo "preflight passed; baseline saved to $BASELINE_FILE" | tee -a "$LOG"
}

postcheck() {
  local expect="$1" out; out="$(mktemp)"
  case "$expect" in applied | rolledback) ;; *) die 2 "internal: bad expect $expect" ;; esac
  if ! run_psql "postcheck $expect" -v expect="$expect" -f "$HERE/postcheck.sql" | tee "$out"; then
    rm -f "$out"; die 1 "POSTCHECK FAILED (expect=$expect). See $LOG"
  fi
  grep -q "ALL POSTCHECK CHECKS PASSED (expect=$expect)" "$out" || { rm -f "$out"; die 1 "postcheck did not report success. See $LOG"; }
  local now; now="$(baseline_of "$out")"; rm -f "$out"
  if [ -s "$BASELINE_FILE" ]; then
    if [ "$now" != "$(cat "$BASELINE_FILE")" ]; then
      echo "baseline now:      $now" | tee -a "$LOG"
      echo "baseline recorded: $(cat "$BASELINE_FILE")" | tee -a "$LOG"
      die 1 "BASELINE DIFFERS from the preflight. Re-run postcheck after a minute; if it still differs, investigate before going on."
    fi
    echo "baseline matches the preflight" | tee -a "$LOG"
  else
    die 1 "no preflight baseline in $PWD (run preflight first, from this directory)"
  fi
  echo "postcheck passed (expect=$expect)" | tee -a "$LOG"
}

confirm() {
  local action="$1" answer
  echo "About to $action on database '$DBNAME' at host '$HOST' as role '$APP_ROLE'." >&2
  [ -t 0 ] && printf 'Type the host exactly to continue: ' >&2
  IFS= read -r answer || answer=""
  [ "$answer" = "$HOST" ] || die 1 "not confirmed; nothing was changed"
}

echo "migrate-005 $STEP: host=$HOST database=$DBNAME role=$APP_ROLE synthetic=$SYNTHETIC log=$LOG" | tee -a "$LOG"

case "$STEP" in
  preflight)
    preflight ;;
  postcheck-applied)
    postcheck applied ;;
  postcheck-rolledback)
    postcheck rolledback ;;
  apply)
    preflight
    confirm "APPLY migration 005"
    run_psql apply -v check_004=1 -f "$HERE/session-guard.sql" -f "$MIGRATION" \
      || die 1 "APPLY FAILED. The migration runs in one transaction, so nothing was applied. Run postcheck-rolledback to confirm. See $LOG"
    postcheck applied
    echo "MIGRATION 005 APPLIED AND VALIDATED" | tee -a "$LOG" ;;
  rollback)
    confirm "ROLL BACK migration 005"
    run_psql rollback -f "$HERE/session-guard.sql" -f "$ROLLBACK" \
      || die 1 "ROLLBACK FAILED. It runs in one transaction, so nothing was dropped. Run postcheck-applied to confirm. See $LOG"
    postcheck rolledback
    echo "MIGRATION 005 ROLLED BACK AND VALIDATED" | tee -a "$LOG" ;;
esac
