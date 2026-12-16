#!/usr/bin/env bash
# WW-02B.2 F42: read-only check of the EFFECTIVE EMAIL_VERIFICATION_ENABLED
# state of the Fly app, per machine. Owner-run. Changes nothing.
#
#   bash scripts/email-verification-flag-state.sh runtime
#       Before and after a deploy. Per machine: a started machine is asked
#       directly (fly ssh runs a fixed node one-liner that classifies that one
#       variable remotely and prints only WWFLAG:<nonce>:<class>); a stopped
#       machine is judged from its machine config and the app's secret names.
#       Only the states started and stopped are supported; any other state,
#       a missing or malformed config, a non-string value, or any output
#       other than exactly the expected line is UNKNOWN.
#   bash scripts/email-verification-flag-state.sh probe [--base URL]
#       After the WW-02B.2 deploy. Asks each machine's running server, through
#       the Fly proxy, with no credentials: GET on the verification path is
#       answered by the flag gate before any session, cookie or database work
#       (404 NOT_FOUND when off, 405 Allow: POST when on).
#
# Prints only machine ids, machine states and classifications (unset,
# set-not-true, true). It never prints the variable's value, any other
# environment variable, secret digests or credentials.
#
# Exit codes: 0 DISABLED on every machine; 1 ENABLED on at least one machine;
# 2 usage or a missing tool; 3 UNKNOWN (any lookup failed, was incomplete or
# could not be interpreted, or a machine could not be judged).
# 1 and 3 both block a release.
case "$-" in *x*) echo "flag-state: xtrace is on; refusing" >&2; exit 2 ;; esac
set -euo pipefail
umask 077

APP="${FLAG_STATE_APP:-wanderwise-at}"
FLAG="EMAIL_VERIFICATION_ENABLED"
MODE="${1:-}"
[ $# -gt 0 ] && shift
BASE="https://$APP.fly.dev"
while [ $# -gt 0 ]; do
  case "$1" in
    --base) [ $# -ge 2 ] || { echo "flag-state: --base needs a URL" >&2; exit 2; }; BASE="${2%/}"; shift 2 ;;
    *) echo "flag-state: unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$MODE" in runtime | probe) ;; *) echo "usage: email-verification-flag-state.sh runtime|probe [--base URL]" >&2; exit 2 ;; esac
case "$BASE" in https://* | http://127.0.0.1:* | http://localhost:*) ;; *) echo "flag-state: --base must be https:// (or a loopback http URL)" >&2; exit 2 ;; esac

FLY="$(command -v flyctl || command -v fly || true)"
[ -n "$FLY" ] || { echo "flag-state: flyctl not found" >&2; exit 2; }
command -v jq >/dev/null || { echo "flag-state: jq not found" >&2; exit 2; }
[ "$MODE" = runtime ] || command -v curl >/dev/null || { echo "flag-state: curl not found" >&2; exit 2; }

PRIVATE="$(mktemp -d "${TMPDIR:-/tmp}/ww-flag-state.XXXXXX")"
trap 'rm -rf "$PRIVATE"' EXIT

unknown() { echo "RESULT: UNKNOWN ($1). Release blocked." ; exit 3; }

# Machines: id, state and what the machine config says about the flag.
"$FLY" machines list -a "$APP" --json >"$PRIVATE/machines.json" 2>/dev/null ||
  unknown "fly machines list failed"
MACHINES="$(jq -rs --arg f "$FLAG" '
  if length != 1 then error("not one JSON document") else .[0] end
  | if type != "array" then error("not an array") else . end
  | .[]
  | if type != "object" or (.id | type) != "string" or (.state | type) != "string"
      or ((.id | test("^[A-Za-z0-9]{6,40}$")) | not) then error("bad machine entry") else . end
  | (if (.config | type) != "object" then "invalid"
     elif (.config.env | type) != "object" then "invalid"
     elif (.config.env | has($f) | not) then "unset"
     elif (.config.env[$f] | type) != "string" then "invalid"
     elif .config.env[$f] == "true" then "true"
     else "set-not-true" end) as $cfg
  | [.id, .state, $cfg]
  | @tsv' "$PRIVATE/machines.json" 2>/dev/null)" || unknown "machine list could not be interpreted"
[ -n "$MACHINES" ] || unknown "no machines listed"

enabled=0
undetermined=0
# Runs on the machine: classifies the one variable and prints exactly
# WWFLAG:<nonce>:unset|true|set-not-true. No double quotes, dollar signs,
# backslashes or backquotes, so it survives being passed as one argument.
REMOTE_JS="const v=process.env.$FLAG;process.stdout.write('WWFLAG:'+process.argv[1]+':'+(v===undefined?'unset':v==='true'?'true':'set-not-true')+String.fromCharCode(10))"
case "$REMOTE_JS" in *'"'* | *'$'* | *'\'* | *'`'*) echo "flag-state: internal: unsafe remote command" >&2; exit 2 ;; esac
report() { printf '  %-16s %-9s %s\n' "$1" "$2" "$3"; }

if [ "$MODE" = runtime ]; then
  "$FLY" secrets list -a "$APP" --json >"$PRIVATE/secrets.json" 2>/dev/null ||
    unknown "fly secrets list failed"
  SECRET="$(jq -rs --arg n "$FLAG" '
    if length != 1 then error("not one JSON document") else .[0] end
    | if type != "array" then error("not an array") else . end
    | map(if type == "object" then (.name // .Name) else error("bad entry") end)
    | if any(.[]; type != "string") then error("bad name") else . end
    | if index($n) == null then "absent" else "present" end' "$PRIVATE/secrets.json" 2>/dev/null)" ||
    unknown "secret list could not be interpreted"
  case "$SECRET" in absent | present) ;; *) unknown "secret list could not be interpreted" ;; esac
  echo "Effective $FLAG per machine (secret named $FLAG: $SECRET):"
  while IFS="$(printf '\t')" read -r id state config_flag; do
    if [ "$config_flag" = invalid ]; then
      class="unknown"; source_note="machine config missing or malformed"
    elif [ "$state" = started ]; then
      # The classification is made on the machine by a fixed node one-liner
      # and bound to a fresh nonce; the value itself never leaves it. Only
      # one exact line is accepted: any other output is unknown, never
      # disabled.
      nonce="$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
      [[ "$nonce" =~ ^[0-9a-f]{24}$ ]] || unknown "could not generate a nonce"
      class="unknown"
      if out="$("$FLY" ssh console -a "$APP" --machine "$id" --quiet \
        -C "node -e \"$REMOTE_JS\" $nonce" </dev/null 2>/dev/null)"; then
        out="${out%$'\n'}"
        out="${out%$'\r'}"
        case "$out" in
          "WWFLAG:$nonce:unset") class="unset" ;;
          "WWFLAG:$nonce:true") class="true" ;;
          "WWFLAG:$nonce:set-not-true") class="set-not-true" ;;
        esac
      fi
      out=""
      source_note="runtime"
    elif [ "$state" != stopped ]; then
      class="unknown"; source_note="unsupported machine state"
    elif [ "$config_flag" != unset ] && [ "$SECRET" = absent ]; then
      class="$config_flag"; source_note="machine config"
    elif [ "$config_flag" = unset ] && [ "$SECRET" = absent ]; then
      class="unset"; source_note="machine config, no secret"
    else
      class="unknown"; source_note="stopped; a secret or config value needs a runtime check"
    fi
    # Only these three classes count as evidence; anything else blocks.
    case "$class" in
      unset | set-not-true) ;;
      true) enabled=1 ;;
      *) class="unknown"; undetermined=1 ;;
    esac
    report "$id" "$state" "$class ($source_note)"
  done <<<"$MACHINES"
else
  echo "Flag gate answer per machine (GET, no credentials, through the Fly proxy):"
  while IFS="$(printf '\t')" read -r id state _; do
    code="$(curl --silent --max-time 20 --proto '=https,http' --max-redirs 0 \
      -H "fly-force-instance-id: $id" \
      --dump-header "$PRIVATE/h" --output "$PRIVATE/b" --write-out '%{http_code}' \
      "$BASE/api/user/email-verification/request" 2>/dev/null)" || code="000"
    body_code="$(jq -r 'if type == "object" and (.code | type) == "string" then .code else "?" end' "$PRIVATE/b" 2>/dev/null || echo "?")"
    allow="$(tr -d '\r' <"$PRIVATE/h" 2>/dev/null | awk -F': *' 'tolower($1) == "allow" {print $2}' | tail -1)"
    if [ "$code" = 404 ] && [ "$body_code" = NOT_FOUND ]; then
      class="disabled"
    elif [ "$code" = 405 ] && [ "$allow" = POST ]; then
      class="ENABLED"; enabled=1
    else
      class="unknown (HTTP $code)"; undetermined=1
    fi
    rm -f "$PRIVATE/h" "$PRIVATE/b"
    report "$id" "$state" "$class"
  done <<<"$MACHINES"
fi

if [ "$enabled" = 1 ]; then
  echo "RESULT: ENABLED on at least one machine. Release blocked."
  exit 1
fi
[ "$undetermined" = 0 ] || unknown "at least one machine could not be judged"
echo "RESULT: DISABLED on every machine."
