# CI, deployment gating, health, and smoke checks (WP-01A/WP-01B)

One workflow, `.github/workflows/ci.yml`, owns both verification and
deployment. There is no separate deploy workflow, so no independent
workflow can bypass the gate.

## Behavior

- **Pull requests** run the `verify` job only: `npm ci`, lint, tests,
  production build. The `deploy` job is skipped, and no deployment
  credentials are referenced anywhere in the `verify` job.
- **Pushes to `master`** run `verify` first. The `deploy` job declares
  `needs: verify`, so failed dependency installation, lint, tests, or
  build prevent deployment.
- **Exact commit:** both jobs check out `github.sha`, and the deploy
  job asserts `git rev-parse HEAD` equals that SHA before deploying.
  The commit deployed is the commit that passed verification in the
  same workflow run.
- **Zero tests fail:** the test step runs `npm test -- run` with no
  `--passWithNoTests` flag, so a run that discovers zero tests fails
  verification and blocks deployment.
- **Serialization, with actual GitHub concurrency semantics:**
  workflow runs use a per-ref concurrency group, and the deploy job
  additionally uses the `fly-deploy-master` group with
  `cancel-in-progress: false`, so an in-progress deployment is never
  cancelled by a later push. Concurrency groups do not guarantee
  that every queued run eventually executes in order: a group holds
  one running and one pending run or job, and a newer arrival can
  replace and cancel the pending one. Intermediate master commits
  may therefore never deploy; the latest pending commit is the one
  that proceeds. That is acceptable here because each deployment
  ships the full current `master`, not an incremental change.
- **Deployment freshness:** serialization alone cannot stop a
  historical workflow rerun from deploying an older commit after a
  newer commit has reached production, because a rerun replays the
  original run's commit. Immediately before `flyctl deploy`, the
  deploy job runs `.github/scripts/check-deploy-freshness.sh`, which
  compares `github.sha` against the current remote `master` HEAD:
  - Match: deployment proceeds.
  - Stale: deployment is skipped with a visible warning annotation
    and step summary naming both SHAs. The run succeeds; stale code
    is not deployed over a newer release.
  - Remote HEAD cannot be determined (lookup error or empty
    result): the step fails, the deploy step never runs, and the
    workflow fails closed.
- **Pinned actions:** every third-party action is pinned to an
  immutable commit SHA, with the corresponding version noted in a
  comment. Update the SHA and comment together when upgrading.
- **Least privilege:** the workflow token is `contents: read`.
  Deployment secrets are referenced only inside the `deploy` job,
  which runs only on pushes to `master`.

After successful verification on `master`, deployment behavior is
unchanged from before WP-01A: `flyctl deploy --remote-only` with the
same build argument and `FLY_API_TOKEN` secret.

## Health endpoint and Fly checks (WP-01B)

- `GET /healthz` is public and mounted before session and passport
  middleware: no authentication, no session creation, no data
  mutation.
- It verifies the app process is serving and PostgreSQL answers
  `SELECT 1` within a 2 second bound. Healthy returns HTTP 200 with
  `{"status":"ok"}`; any failure or timeout returns HTTP 503 with
  `{"status":"unavailable"}`. Responses and logs never contain
  database details, credentials, stack traces, or configuration.
  The last result is cached for 5 seconds and concurrent checks
  share one query, so public traffic cannot amplify into unbounded
  database load. At most one database operation is ever
  outstanding: if acquisition or execution stalls, checks return
  503 at the 2 second deadline without issuing another query, and
  the gate releases only when the stalled operation settles, after
  which recovery is automatic. Each operation shares one bounded
  response promise; after the deadline, checks return 503
  immediately without attaching new timers or promise reactions,
  so prolonged stalls do not accumulate retained state.
- Fly proxy health checks (`[[http_service.checks]]` in `fly.toml`)
  poll `/healthz` every 15 seconds with a 5 second timeout and a
  15 second grace period for machine and database cold start.
- Integration note: the endpoint is isolated in
  `server/modules/health.js` behind a single `mountHealthRoute`
  call, made in `createApp` (`server/app.js`, WW-02B.2) right
  after the shutdown gate and before cors, session and passport
  middleware; the mount-order regression test accepts either file.
- A 503 means the machine is up but the database did not answer in
  time. Check Neon status and the app logs for the generic
  `Health check failed` line; details are intentionally not logged.

## Post-deployment smoke check (WP-01B)

- After an actual successful deployment, the workflow runs
  `.github/scripts/smoke-check.sh` against
  `https://wanderwise-at.fly.dev/healthz`: up to 12 attempts,
  5 seconds apart, 10 second per-attempt timeout. This bound covers
  machine start and database wake without hanging the workflow. An
  attempt passes only on exactly HTTP 200 with valid JSON whose
  top-level `status` is `"ok"`, validated with a JSON parser;
  redirects are not followed and lookalike bodies do not pass.
- The smoke step runs only when the deploy step succeeded and the
  freshness check permitted deployment. It never runs after a
  stale-deployment skip or a failed deployment.
- A failed smoke check fails the workflow visibly with an error
  annotation. The deployment itself already completed, so treat a
  smoke failure as a production health incident: check `/healthz`,
  Fly machine state, and Neon status first. Rollback automation is
  WP-01D; until then, reverting on `master` and letting the gated
  workflow deploy the revert is the supported path.

## Failure recovery

- **Verification fails on a pull request:** fix the failing step
  (install, lint, test, or build) and push again. Nothing deploys
  from a pull request.
- **Verification fails on `master`:** no deployment occurs; production
  keeps running the previous release. Fix forward with a new commit,
  or revert the offending commit. The next green `master` run
  deploys automatically.
- **Verification passes but deployment fails:** the workflow run shows
  the Fly error in the `Deploy app` job. Re-running the failed job
  re-attempts deployment of the same verified commit, subject to
  the freshness check below. If Fly itself is unavailable, wait and
  re-run; do not deploy by hand from an unverified checkout.
- **A rerun reports "Stale deployment skipped":** the rerun's commit
  is no longer `master` HEAD, so deployment was intentionally
  skipped. This is the freshness check working as intended, not a
  failure. To deploy current code, use the workflow run for the
  current `master` commit instead of rerunning a historical run.
- **Freshness check fails:** remote `master` HEAD could not be
  determined, so deployment failed closed. Check GitHub status and
  re-run; do not bypass the check to force a deployment.
- **A deployment is queued behind another:** this is the concurrency
  group working as intended. Note that a newer push can replace a
  pending queued run, so an intermediate commit may never deploy;
  the latest pending commit proceeds once the current deployment
  finishes.
- **Suspected bad release in production:** rollback procedure and
  rehearsal are WP-01D. Until then, reverting the commit on `master`
  and letting the gated workflow deploy the revert is the supported
  path.

## Reserved follow-up work

- WP-01C: graceful shutdown and database pool resilience.
- WP-01D: rollback documentation and non-production rehearsal.

## Graceful shutdown and pool resilience (WP-01C)

- The production image runs `node server/server.js` directly as
  PID 1 (not via npm), so Fly's SIGTERM reaches the app process.
  `fly.toml` sets `kill_signal = "SIGTERM"` and
  `kill_timeout = 20` seconds.
- On SIGTERM or SIGINT the process stops accepting new requests
  and a shutdown gate (first middleware, before health/session/
  routes) returns generic 503 with `Connection: close` for
  requests arriving on existing keep-alive connections, so no
  session, auth, or database work starts after shutdown begins.
  In-flight requests drain for up to 10 seconds, remaining
  connections are force-closed, the server-close wait is bounded
  at 2 seconds, and pool close at 3 seconds: a 15 second overall
  budget, inside Fly's 20 second kill timeout. Neither the
  server-close callback nor `pool.end()` can prevent exit.
  Repeated signals during any phase are ignored. Exit code 0
  means graceful completion; 1 means a deadline forced
  completion. Process lifecycle lives in
  `server/modules/shutdown.js`, separate from app construction;
  `createApp` (`server/app.js`, WW-02B.2) mounts the gate as its
  first middleware, and `server/server.js` registers the handlers.
- Pool bounds (`server/modules/pool-config.js`), tunable by
  environment: `PGPOOL_MAX` (default 10, max 100, sized for one
  Fly machine against Neon), `PGPOOL_IDLE_TIMEOUT_MS` (default
  30000), `PGPOOL_CONNECTION_TIMEOUT_MS` (default 5000). Values
  must be complete positive integers within safe bounds (timeouts
  at most Node's 2^31-1 ms timer range); malformed, fractional,
  negative, zero, or out-of-bounds values fall back to defaults.
  The
  connection timeout bounds both connecting and waiting to
  acquire a client, so stalled acquisition settles with an error
  and health checks recover instead of remaining unavailable.
- Idle-client pool errors are logged generically and never crash
  the process or expose connection details.

### Database TLS decision (separate production decision)

Connections to Neon use TLS with certificate verification
disabled (`rejectUnauthorized: false`), the pre-existing
behavior. Traffic is encrypted but the server identity is not
verified. Setting `DATABASE_SSL_REJECT_UNAUTHORIZED=true`
enables verification in code, but flipping it in production is
a separate configuration decision: validate against the Neon
development branch first, confirm the connection string's
`sslmode` does not conflict, then set it as a Fly secret and
watch `/healthz` and logs after deploy. This patch does not
change production TLS behavior.

## Rollback (WP-01D)

Deployments label images `git-<commit sha>` and record
pre-deployment release history in the run summary; a failed or
malformed release lookup fails the deployment visibly, while
genuinely empty history is recorded. Rollback is a manual,
human-authorized GitHub Actions workflow (master ref only, exact
case-sensitive confirmation, operator-selected image chosen from
a deployment whose smoke check passed) that redeploys that image
and verifies `/healthz`; it shares the
deployment concurrency group so the two never run simultaneously.
Application rollback never reverses database migrations. Full
procedure, failure recovery, and master reconciliation:
`docs/rollback-runbook.md`.
