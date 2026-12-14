# CI and deployment gating (WP-01A)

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

- WP-01B: health checks and post-deployment smoke testing.
- WP-01C: graceful shutdown and database pool resilience.
- WP-01D: rollback documentation and non-production rehearsal.
