#!/usr/bin/env bash
# WP-01B + WP-02H.3B deployment/rollback verification.
# Usage: smoke-check.sh <base-url-or-healthz-url> [attempts] [delay]
# Env: EXPECTED_CONTRACT=v2|legacy (default v2; legacy only on
# affirmative operator declaration, never inferred from 404/HTML/
# malformed/failure). READINESS_TOKEN required for v2, sent only
# after credential-free probe confirms X-Health-Contract: 2,
# never to legacy or mismatched targets. Fresh random nonce per
# attempt; redirects never followed; marker/metadata disagreement
# fails closed. The credential is never a command argument and is not
# inherited by any child process: it is removed from the environment
# here and handed to curl on standard input (-H @-), for /readyz only.
set -euo pipefail

base="${1:?base URL argument is required}"
base="${base%/healthz}"
base="${base%/}"
attempts="${2:-12}"
delay_seconds="${3:-5}"
expected="${EXPECTED_CONTRACT:-v2}"
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

case "$expected" in
  v2|legacy) ;;
  *) echo "::error::EXPECTED_CONTRACT must be v2 or legacy"; exit 1 ;;
esac
if [ "$expected" = "v2" ] && [ -z "${READINESS_TOKEN:-}" ]; then
  echo "::error::READINESS_TOKEN is required for v2 verification"
  exit 1
fi
# One header line on stdin: a line break would inject further headers.
case "${READINESS_TOKEN:-}" in
  *$'\n'* | *$'\r'*)
    echo "::error::READINESS_TOKEN must be a single line"
    exit 1
    ;;
esac
# Keep the value in this shell only: curl, python3 and openssl must not
# inherit it.
export -n READINESS_TOKEN

probe() {
  local headers code contracts contract
  headers="$(curl --silent --show-error --max-time 10 --dump-header - \
    --output "$body_file" "$base/healthz" 2>/dev/null)" || return 1
  code="$(printf '%s' "$headers" | awk 'NR==1{print $2}')"
  contract="$(printf '%s' "$headers" | python3 -c '
import sys
values = []
for line in sys.stdin.read().splitlines()[1:]:
    if ":" not in line:
        continue
    name, value = line.split(":", 1)
    if name.strip().lower() == "x-health-contract":
        values.append(value.strip(" \t"))
if not values:
    print("ABSENT")
elif len(values) == 1 and values[0] == "2":
    print("V2")
else:
    print("INVALID")
')"
  printf '%s %s' "$code" "$contract"
}

probe_body_ok() {
  python3 -c '
import json, sys
try:
    p = json.load(open(sys.argv[1]))
except ValueError:
    sys.exit(1)
sys.exit(0 if isinstance(p, dict) and p.get("status") == "ok" else 1)
' "$body_file"
}

check_once() {
  local probe_result code contract
  probe_result="$(probe)" || return 1
  code="${probe_result%% *}"
  contract="${probe_result##* }"

  if [ "$expected" = "legacy" ]; then
    if [ "$contract" != "ABSENT" ]; then
      echo "Capability mismatch: declared legacy but target reports contract $contract"
      return 2
    fi
    [ "$code" = "200" ] || return 1
    python3 -c '
import json, sys
try:
    p = json.load(open(sys.argv[1]))
except ValueError:
    sys.exit(1)
sys.exit(0 if isinstance(p, dict) and p.get("status") == "ok" else 1)
' "$body_file"
    return $?
  fi

  if [ "$contract" != "V2" ] || [ "$code" != "200" ] || ! probe_body_ok; then
    echo "Capability probe failed: expected HTTP 200 JSON status ok with single contract 2 marker, got HTTP $code contract $contract"
    return 1
  fi
  local nonce response http_code body
  nonce="$(openssl rand -hex 24)"
  # printf is a shell builtin, so the credential reaches curl only on stdin.
  if ! response="$(printf 'X-Readiness-Token: %s\n' "$READINESS_TOKEN" |
    curl --silent --show-error --max-time 10 \
    -H @- \
    -H "X-Readiness-Nonce: $nonce" \
    --write-out $'\n%{http_code}' "$base/readyz" 2>/dev/null)"; then
    return 1
  fi
  http_code="${response##*$'\n'}"
  body="${response%$'\n'*}"
  [ "$http_code" = "200" ] || return 1
  printf '%s' "$body" | NONCE="$nonce" python3 -c '
import json, os, sys
from datetime import datetime, timezone
try:
    p = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
if not isinstance(p, dict):
    sys.exit(1)
if p.get("status") != "ok" or p.get("contract") != 2:
    sys.exit(1)
if p.get("nonce") != os.environ["NONCE"]:
    sys.exit(1)
try:
    checked = datetime.fromisoformat(p["checked_at"].replace("Z", "+00:00"))
except (KeyError, ValueError, AttributeError):
    sys.exit(1)
skew = abs((datetime.now(timezone.utc) - checked).total_seconds())
sys.exit(0 if skew <= 120 else 1)
'
}

for attempt in $(seq 1 "$attempts"); do
  set +e
  check_once
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    echo "Smoke check passed on attempt $attempt ($expected contract): $base"
    exit 0
  fi
  if [ "$rc" -eq 2 ]; then
    echo "::error::Declared legacy target reports a v2 contract marker; re-declare the expected contract. Failing closed."
    exit 1
  fi
  echo "Smoke check attempt $attempt/$attempts not verified yet: $base"
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$delay_seconds"
  fi
done

echo "::error title=Smoke verification failed::$base did not pass $expected verification after $attempts attempts."
exit 1
