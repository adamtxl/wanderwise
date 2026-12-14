#!/usr/bin/env bash
# WP-01B post-deployment smoke verification.
#
# Usage: smoke-check.sh <url> [attempts] [delay-seconds]
#
# Polls the health endpoint a bounded number of times to allow for
# machine start and database wake after deployment. An attempt
# passes only on exactly HTTP 200 with a valid JSON body whose
# top-level status property equals "ok". Redirects are not
# followed, and the body is validated with a proper JSON parser,
# so lookalike bodies cannot produce a false positive. Exits 0 on
# the first passing attempt; exits 1 after the final attempt so
# the workflow visibly fails.
set -euo pipefail

url="${1:?health URL argument is required}"
attempts="${2:-12}"
delay_seconds="${3:-5}"

check_once() {
  local response http_code body
  if ! response="$(curl --silent --show-error --max-time 10 \
    --write-out $'\n%{http_code}' "$url" 2>/dev/null)"; then
    return 1
  fi
  http_code="${response##*$'\n'}"
  body="${response%$'\n'*}"
  if [ "$http_code" != "200" ]; then
    return 1
  fi
  printf '%s' "$body" | python3 -c '
import json
import sys

try:
    payload = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
sys.exit(0 if isinstance(payload, dict) and payload.get("status") == "ok" else 1)
'
}

for attempt in $(seq 1 "$attempts"); do
  if check_once; then
    echo "Smoke check passed on attempt $attempt: $url"
    exit 0
  fi
  echo "Smoke check attempt $attempt/$attempts not healthy yet: $url"
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$delay_seconds"
  fi
done

echo "::error title=Post-deployment smoke check failed::$url did not report healthy after $attempts attempts. The deployment completed but the application is not passing health checks."
exit 1
