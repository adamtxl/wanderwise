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

Before first v2 deployment, in order:

1. Owner generates a token offline: `<READINESS_TOKEN_VALUE>`.
   Never commit it, paste it in chat, or put it in a PR.
2. Fly first, staged to avoid an unplanned restart:
   `fly secrets set READINESS_TOKEN=<READINESS_TOKEN_VALUE> --stage --app wanderwise-at`
   Confirm presence by name only: `fly secrets list`.
3. GitHub Actions second: repository secret `READINESS_TOKEN`
   with the same value. It is referenced only in the deploy and
   rollback jobs, never in PR verification jobs.
4. Deploy. Smoke must pass v2 fresh verification; missing
   server secret fails smoke visibly.
5. Rotation: set `READINESS_TOKEN_PREVIOUS=<OLD_VALUE>` on Fly,
   update Fly `READINESS_TOKEN=<NEW_VALUE>`, update the Actions
   secret, verify, then unset the previous value.

Rollback to a legacy image ignores the secret; no credential is
sent to legacy or mismatched targets. WW-02B.2 coordination:
`mountHealthRoute(app, { pool })` remains the single mount point
for the pending `server/app.js` extraction; keep it after the
shutdown gate and before session/passport. Rate limiting must
not wrap `/healthz`.
