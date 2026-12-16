# Health contract v2 (WP-02H.3B)

- `GET /healthz`: permanent Fly proxy target (fly.toml unchanged).
  Startup readiness latch: 503 until startup database verification
  succeeds (bounded attempts, backoff, automatic recovery), then
  200 process liveness with zero database queries from proxy polls.
- `GET /livez`: same latch/liveness semantics.
- `GET /readyz`: authenticated database readiness. Header
  `X-Health-Contract: 2` on all three. Invalid credentials return
  generic 404 with zero database operations; missing server secret
  fails closed 503.
- Fresh verification: client sends `X-Readiness-Token` and a fresh
  cryptographically random `X-Readiness-Nonce` per attempt. Server
  performs a fresh bounded check bypassing the 5s cache and echoes
  nonce, contract, and `checked_at`. Nonces are single-use
  (bounded replay tracking with expiry). Smoke accepts
  `checked_at` within 120 seconds (clock-skew window) and retries
  with new nonces, compatible with the fresh-check rate limit.
- Legacy rollback: operator affirmatively declares
  `expected_contract=legacy`; verification probes capability
  without credentials, requires no contract marker plus strict
  `/healthz` JSON success, and never sends readiness credentials.
  Marker/metadata disagreement, HTML, 404, redirects, malformed
  responses, and failures never infer legacy status. Normal
  deployments always require v2 fresh verification.

## Secret provisioning (placeholders only)

Owner-operated, before the first v2 deployment. The token value is
never a command argument, never typed or pasted anywhere, and never
committed, logged or put in a PR. It is generated locally and passed
to `flyctl` and `gh` on standard input only, by the shell's builtin
`printf` (a builtin starts no process, so the value is in no process
list or shell history).

Use the independently reviewed owner procedure
(`provision-readiness-token.sh`, revision 3, kept outside this
repository; `status`, `new`, `replace`). In outline, it:

1. Refuses to run with xtrace, automatic export, `BASH_ENV`/`ENV` or
   inherited shell functions, and keeps the value in a function-local,
   unexported variable.
2. Reads both secret inventories as JSON (`fly secrets list --json`;
   `gh api --paginate --slurp .../actions/secrets?per_page=100`) and
   classifies `READINESS_TOKEN` as present, absent or unknown. Any
   failed, malformed, incomplete or inconsistent listing is unknown,
   and unknown stops before any write.
3. Generates the value (`openssl rand -hex 32`) and writes it on
   standard input, Fly first and staged so nothing restarts:

   ```sh
   printf '%s=%s\n' READINESS_TOKEN "$token" | fly secrets import --stage -a wanderwise-at
   printf '%s' "$token" | gh secret set READINESS_TOKEN -R adamtxl/wanderwise --app actions
   ```

   (`$token` exists only inside the procedure's shell; these lines
   show the form, they are not meant to be typed with a value.)
4. Lists both inventories again and requires `READINESS_TOKEN` to be
   present in both, by name only.

The GitHub Actions secret is referenced only in the deploy and
rollback jobs, never in PR verification jobs. Deploy next: the
smoke check must pass v2 fresh verification; a missing server
secret fails it visibly.

Rotation: run the procedure's `replace` (both copies, the same way),
then apply the staged Fly value with the next deploy. The server
also accepts `READINESS_TOKEN_PREVIOUS` as an overlap value during a
rotation. If used, set it like the token itself: on standard input
with `fly secrets import --stage`, never as an argument. Remove it,
once the new value is verified, by name only (no value is involved):

```sh
fly secrets unset READINESS_TOKEN_PREVIOUS --stage -a wanderwise-at
```

A staged removal, like a staged value, changes nothing on running
machines; it takes effect when the app is next deployed.

Rollback to a legacy image ignores the secret; no credential is
sent to legacy or mismatched targets. WW-02B.2 coordination:
`mountHealthRoute(app, { pool })` remains the single mount point
for the pending `server/app.js` extraction; keep it after the
shutdown gate and before session/passport. Rate limiting must
not wrap `/healthz`.
