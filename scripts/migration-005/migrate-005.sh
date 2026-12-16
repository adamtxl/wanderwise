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
#   reconcile             read only: after an apply or rollback that did not
#                         end validated, classify 005 as applied, absent or
#                         unknown; the only way to clear the outcome marker
#
# The connection URL is read from standard input (hidden when it is a
# terminal), never from arguments, the environment or a file, and is never
# printed. It must be the direct (non-pooled) endpoint of the target branch,
# for the application's own role. Apply and rollback then ask you to type the
# database host to confirm.
#
# Credentials: the password is removed from the URL before psql runs. psql
# gets the URL without it as its argument, and the password through a
# one-line password file (mode 0600, in a private directory created for this
# run and removed when the driver exits). No password reaches any process's
# arguments or environment, or the log.
#
# Unknown outcomes: before apply or rollback changes anything, the driver
# records an outcome marker for the target (under $HOME, no credentials). Only
# a validated finish removes it. Any other end (psql failure, lost connection,
# failed post-check, interrupted run) leaves it, and apply and rollback then
# refuse that target until `reconcile` has classified its state read only.
# The driver never retries a step.
#
# --synthetic restricts the target to a marked loopback ww_synth_ database
# (rehearsals). Without it, loopback targets are refused and sslmode must be
# require, verify-ca or verify-full.
#
# Exit codes: 0 success; 1 a check, psql or confirmation failed and nothing
# was attempted that could change the database; 2 refused before connecting
# (usage, URL, file hashes, outcome marker); 3 OUTCOME UNKNOWN: an apply or
# rollback was started and not validated, run reconcile before anything else.

# --- inherited-environment guards (F40, as in the READINESS_TOKEN script) ---------
# allexport would export the URL, the password and every intermediate parsing
# value to each child process; xtrace would print them.
case "$-" in *x* | *a*)
  echo "migrate-005: xtrace or allexport is on; refusing" >&2
  exit 2
  ;;
esac
# A startup file or inherited function could already have changed how this
# shell behaves. Refuse rather than guess.
if [ -n "${BASH_ENV:-}${ENV:-}" ]; then
  echo "migrate-005: BASH_ENV or ENV is set; run: env -u BASH_ENV -u ENV bash $0 ..." >&2
  exit 2
fi
if [ -n "$(declare -F)" ]; then
  echo "migrate-005: shell functions were inherited from the environment; refusing" >&2
  exit 2
fi
# Every variable that ever holds the URL, the password or a value derived
# from them (and every other name this script assigns) loses any value and
# export attribute it was started with, so no child process inherits it.
unset -v WW_URL REST AUTHORITY HOSTPORT USERINFO URL_USER URL_PASS HAS_PASS HOST PATHQ \
  DBNAME QUERY SSLMODE LOOPBACK OLD_IFS PARAM REPLY ESCAPED BS PRIVATE_DIR PASSFILE_ENV \
  STATE_DIR MARKER LOCK_DIR LOCK_HELD STAMP LOG BASELINE_FILE GUARD POSTCHECK_BASELINE \
  STEP APP_ROLE SYNTHETIC HERE REPO MIGRATION ROLLBACK answer SHA_005 SHA_005_ROLLBACK \
  s c ch hex out rc state now other expect name action
set +a
set -euo pipefail
umask 077

readonly SHA_005=234e2798ecd57c3227898b772bee310c0751258e8b97400f2e2feab88059d395
readonly SHA_005_ROLLBACK=db5cac2104b23fc9208c8066556cc315cc6fb0caa38e02b741741a3d828b2fb4

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
MIGRATION="$REPO/migrations/005_email_verification.sql"
ROLLBACK="$REPO/migrations/005_email_verification.rollback.sql"

die() { echo "migrate-005: $2" >&2; exit "$1"; }

PRIVATE_DIR=""
LOCK_DIR=""
LOCK_HELD=0
cleanup() {
  [ -z "$PRIVATE_DIR" ] || rm -rf "$PRIVATE_DIR"
  [ "$LOCK_HELD" != 1 ] || rm -rf "$LOCK_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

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
  preflight | apply | rollback | postcheck-applied | postcheck-rolledback | reconcile) ;;
  *) die 2 "usage: migrate-005.sh preflight|apply|rollback|postcheck-applied|postcheck-rolledback|reconcile --app-role <role> [--synthetic]" ;;
esac
[ -n "$APP_ROLE" ] || die 2 "--app-role <role> is required: the application's effective role (runbook section 3)"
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
URL_PASS=""
HAS_PASS=0
if [ "$USERINFO" != "$URL_USER" ]; then HAS_PASS=1; URL_PASS="${USERINFO#*:}"; fi
case "$HOSTPORT" in *,*) die 2 "URL must name exactly one host" ;; esac
if [[ "$HOSTPORT" == \[* ]]; then HOST="${HOSTPORT%%]*}]"; else HOST="${HOSTPORT%%:*}"; fi
PATHQ="${REST#"$AUTHORITY"}"
PATHQ="${PATHQ#/}"
DBNAME="${PATHQ%%\?*}"
QUERY=""
[ "$PATHQ" != "$DBNAME" ] && QUERY="${PATHQ#*\?}"
[ -n "$HOST" ] && [ -n "$DBNAME" ] || die 2 "URL must include a host and a database name"
[ -z "$URL_USER" ] || [ "$URL_USER" = "$APP_ROLE" ] || die 2 "the URL's user is not the application role $APP_ROLE"
# Only parameters that cannot change the target, the credentials or how the
# migration session identifies itself. host, hostaddr, port, dbname, user,
# password, passfile, service and options would override what was checked
# above, and application_name would hide a running migration from reconcile,
# so anything else is refused.
SSLMODE=""
if [ -n "$QUERY" ]; then
  OLD_IFS="$IFS"; IFS='&'
  for PARAM in $QUERY; do
    case "${PARAM%%=*}" in
      sslmode) SSLMODE="${PARAM#*=}" ;;
      sslrootcert | channel_binding | connect_timeout) ;;
      *) IFS="$OLD_IFS"; die 2 "URL query parameter '${PARAM%%=*}' is not allowed (allowed: sslmode, sslrootcert, channel_binding, connect_timeout)" ;;
    esac
  done
  IFS="$OLD_IFS"
fi
case "$HOST" in localhost | 127.0.0.1 | "[::1]") LOOPBACK=1 ;; *) LOOPBACK=0 ;; esac
if [ "$SYNTHETIC" = 1 ]; then
  [ "$LOOPBACK" = 1 ] || die 2 "--synthetic targets must be loopback"
  [[ "$DBNAME" =~ ^ww_synth_[a-z0-9_]+$ ]] || die 2 "--synthetic targets must be a ww_synth_ database"
else
  [ "$LOOPBACK" = 0 ] || die 2 "loopback target without --synthetic"
  case "$SSLMODE" in require | verify-ca | verify-full) ;; *) die 2 "sslmode must be require, verify-ca or verify-full" ;; esac
fi

# --- credentials -------------------------------------------------------------------
# Percent-decode $1 into REPLY. Refuses malformed escapes and NUL, CR or LF
# (a password file line cannot hold them). Builtins only: the value never
# reaches another process.
pct_decode() {
  local LC_ALL=C s="$1" out="" c hex ch
  while [ -n "$s" ]; do
    c="${s:0:1}"
    if [ "$c" = "%" ]; then
      hex="${s:1:2}"
      [[ "$hex" =~ ^[0-9A-Fa-f]{2}$ ]] || return 1
      case "$hex" in 00 | 0[aAdD]) return 1 ;; esac
      printf -v ch "\\x$hex"
      out="$out$ch"
      s="${s:3}"
    else
      out="$out$c"
      s="${s:1}"
    fi
  done
  REPLY="$out"
}

PRIVATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ww-migrate-005.XXXXXX")" || die 2 "cannot create a private directory"
chmod 700 "$PRIVATE_DIR"
PASSFILE_ENV=()
if [ "$HAS_PASS" = 1 ]; then
  pct_decode "$URL_PASS" || die 2 "the URL's password has a malformed or unsupported percent escape"
  # Password file syntax: backslash and colon are escaped (a character loop,
  # since ${var//...} replacement rules differ between bash versions). Any
  # host, port, database and user: the file exists only for this run.
  ESCAPED=""
  BS='\'
  while [ -n "$REPLY" ]; do
    case "${REPLY:0:1}" in
      "$BS") ESCAPED="$ESCAPED$BS$BS" ;;
      :) ESCAPED="$ESCAPED$BS:" ;;
      *) ESCAPED="$ESCAPED${REPLY:0:1}" ;;
    esac
    REPLY="${REPLY:1}"
  done
  printf '*:*:*:*:%s\n' "$ESCAPED" > "$PRIVATE_DIR/pgpass"
  chmod 600 "$PRIVATE_DIR/pgpass"
  PASSFILE_ENV=(PGPASSFILE="$PRIVATE_DIR/pgpass")
  REPLY=""; ESCAPED=""
  # The URL psql sees has no password.
  WW_URL="${WW_URL%%://*}://$URL_USER@$HOSTPORT${PATHQ:+/$PATHQ}"
fi
URL_PASS=""
USERINFO=""

# --- outcome marker ----------------------------------------------------------------
STATE_DIR="$HOME/.wanderwise-migration-005"
MARKER="$STATE_DIR/outcome-unknown-$(printf '%s-%s' "$HOST" "$DBNAME" | tr -c 'A-Za-z0-9._-' '_')"
LOCK_DIR="$STATE_DIR/lock-$(printf '%s-%s' "$HOST" "$DBNAME" | tr -c 'A-Za-z0-9._-' '_')"
# One driver run at a time per target for apply, rollback and reconcile: the
# marker check, the marker write and the marker removal all happen under this
# lock. mkdir is atomic. A lock whose recorded process is gone (driver killed)
# is taken over; anything else is refused. Across machines, the database
# advisory lock (session-guard.sql, reconcile.sql) is what counts.
lock_take() {
  local other=""
  mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR" || die 2 "cannot use $STATE_DIR"
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    other="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ "$other" =~ ^[0-9]+$ ]] && ! kill -0 "$other" 2>/dev/null; then
      rm -rf "$LOCK_DIR"
      mkdir "$LOCK_DIR" 2>/dev/null || die 2 "REFUSED: another migrate-005 run is using this target ($LOCK_DIR); nothing was changed."
    else
      die 2 "REFUSED: another migrate-005 run (pid ${other:-unknown}) is using this target ($LOCK_DIR); nothing was changed."
    fi
  fi
  LOCK_HELD=1
  echo "$$" > "$LOCK_DIR/pid"
}
# noclobber: never overwrite a marker that appeared meanwhile.
marker_set() {
  ( set -o noclobber
    printf 'step=%s\nhost=%s\ndatabase=%s\nstarted=%s\nlog=%s\n' "$1" "$HOST" "$DBNAME" "$STAMP" "$LOG" > "$MARKER"
  ) 2>/dev/null || die 2 "REFUSED: an outcome marker for this target appeared ($MARKER); nothing was changed. Run reconcile."
}
marker_clear() { rm -f "$MARKER"; }
unknown() {
  echo "migrate-005: OUTCOME UNKNOWN: $1" >&2
  echo "The $STEP may or may not have been committed. Do not retry and do not run any" >&2
  echo "other step that changes the database. Run, read only:" >&2
  echo "  bash scripts/migration-005/migrate-005.sh reconcile --app-role $APP_ROLE$( [ "$SYNTHETIC" = 1 ] && echo ' --synthetic')" >&2
  echo "Outcome marker: $MARKER   Log: $LOG" >&2
  exit 3
}

# A target with an unresolved apply or rollback is refused for any change.
case "$STEP" in
  apply | rollback)
    lock_take
    [ ! -e "$MARKER" ] || die 2 "REFUSED: an earlier apply or rollback on this target has an unknown outcome ($MARKER). Run reconcile first; nothing was changed." ;;
  reconcile)
    lock_take ;;
esac

# --- running psql ------------------------------------------------------------------
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$PWD/migration-005-$STEP-$STAMP.log"
BASELINE_FILE="$PWD/migration-005-baseline-$(printf '%s-%s' "$HOST" "$DBNAME" | tr -c 'A-Za-z0-9._-' '_').txt"
GUARD=()
[ "$SYNTHETIC" = 1 ] && GUARD=(-f "$HERE/synthetic-guard.sql")

# Only PATH, HOME and (with a password) PGPASSFILE are passed on: no other PG*
# variables, no inherited settings, no ~/.psqlrc. Output goes to the terminal and the log; with pipefail the
# pipeline fails whenever psql fails.
run_psql() {
  local name="$1"; shift
  echo "== psql: $name" | tee -a "$LOG"
  env -i PATH="$PATH" HOME="$HOME" ${PASSFILE_ENV[@]+"${PASSFILE_ENV[@]}"} \
    PGAPPNAME="ww-migration-005-$STEP" PGCONNECT_TIMEOUT=15 \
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

# Runs postcheck.sql; succeeds only with exit 0 and the success line. Leaves
# the reported baseline in POSTCHECK_BASELINE.
POSTCHECK_BASELINE=""
postcheck_passes() {
  local expect="$1" out="$PRIVATE_DIR/postcheck-$1.out"
  case "$expect" in applied | rolledback) ;; *) die 2 "internal: bad expect $expect" ;; esac
  POSTCHECK_BASELINE=""
  run_psql "postcheck $expect" -v expect="$expect" -f "$HERE/postcheck.sql" | tee "$out" || return 1
  grep -q "ALL POSTCHECK CHECKS PASSED (expect=$expect)" "$out" || return 1
  POSTCHECK_BASELINE="$(baseline_of "$out")"
}

postcheck() {
  local expect="$1" now
  postcheck_passes "$expect" || die 1 "POSTCHECK FAILED (expect=$expect). See $LOG"
  now="$POSTCHECK_BASELINE"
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

# One psql session: reconcile.sql takes the migration advisory lock (held
# until the session ends) and refuses if any migration session still holds
# it; the classification then runs in the same session, under the lock, so
# no migration can commit while it is being decided.
# Returns 0 classified as expected, 1 not this state, 10 guard refused.
reconcile_check() {
  local expect="$1" out="$PRIVATE_DIR/reconcile-$1.out" check_rc=0
  POSTCHECK_BASELINE=""
  run_psql "reconcile $expect" -f "$HERE/reconcile.sql" -v expect="$expect" -f "$HERE/postcheck.sql" | tee "$out" || check_rc=$?
  grep -q 'NO OPEN MIGRATION-005 SESSIONS' "$out" || return 10
  grep -q "ALL POSTCHECK CHECKS PASSED (expect=$expect)" "$out" || return 1
  # A success notice precedes the baseline query and final ROLLBACK.
  # A failed pipeline after that notice cannot establish either state.
  [ "$check_rc" = 0 ] || return 10
  POSTCHECK_BASELINE="$(baseline_of "$out")" || return 10
}

reconcile() {
  local state rc=0
  reconcile_check applied || rc=$?
  if [ "$rc" = 0 ]; then
    state=applied
  else
    [ "$rc" != 10 ] || die 1 "RECONCILE NOT POSSIBLE YET (a migration session may still commit, or no connection). State still UNKNOWN; marker kept. See $LOG"
    rc=0
    reconcile_check rolledback || rc=$?
    [ "$rc" != 10 ] || die 1 "RECONCILE NOT POSSIBLE YET (a migration session may still commit, or no connection). State still UNKNOWN; marker kept. See $LOG"
    [ "$rc" = 0 ] && state=absent
  fi
  if [ -z "${state:-}" ]; then
    die 1 "STATE UNKNOWN: 005 is neither fully applied nor fully absent, or a check could not run. Marker kept; change nothing and investigate. See $LOG"
  fi
  if [ -s "$BASELINE_FILE" ] && [ "$POSTCHECK_BASELINE" != "$(cat "$BASELINE_FILE")" ]; then
    echo "note: baseline differs from the last preflight (application writes also change it)" | tee -a "$LOG"
  fi
  marker_clear
  if [ "$state" = applied ]; then
    echo "RECONCILED: migration 005 is APPLIED and validated. Marker cleared." | tee -a "$LOG"
  else
    echo "RECONCILED: migration 005 is ABSENT (validated rolled-back state). Marker cleared." | tee -a "$LOG"
  fi
}

case "$STEP" in
  preflight)
    preflight ;;
  reconcile)
    reconcile ;;
  postcheck-applied)
    postcheck applied ;;
  postcheck-rolledback)
    postcheck rolledback ;;
  apply)
    preflight
    confirm "APPLY migration 005"
    marker_set apply
    # One transaction, but a failure (above all a lost connection, which can
    # happen during COMMIT) does not prove it was rolled back.
    run_psql apply -v check_004=1 -v session_name=ww-migration-005-apply \
      -f "$HERE/session-guard.sql" -f "$MIGRATION" ||
      unknown "the apply step did not finish successfully."
    ( postcheck applied ) || unknown "the apply ran but its post-check did not pass."
    marker_clear
    echo "MIGRATION 005 APPLIED AND VALIDATED" | tee -a "$LOG" ;;
  rollback)
    confirm "ROLL BACK migration 005"
    marker_set rollback
    run_psql rollback -v session_name=ww-migration-005-rollback \
      -f "$HERE/session-guard.sql" -f "$ROLLBACK" ||
      unknown "the rollback step did not finish successfully."
    ( postcheck rolledback ) || unknown "the rollback ran but its post-check did not pass."
    marker_clear
    echo "MIGRATION 005 ROLLED BACK AND VALIDATED" | tee -a "$LOG" ;;
esac
