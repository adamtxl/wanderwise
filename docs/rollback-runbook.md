# Deployment rollback and recovery runbook (WP-01D)

Fly.io has no rollback command: rolling back means redeploying a
previous release image (official guide:
https://docs.fly.io/blueprints/rollback-guide). Images are labeled
`git-<commit sha>` at deploy time, and each deployment run records
the pre-deployment known-good release in its step summary.

## Application rollback is not database rollback

Rollback redeploys the older application image only. It does not
reverse database migrations, secret changes, or `fly.toml`
changes; current config and secrets apply to the rolled-back
image. **Never automatically reverse migrations.** If the bad
deployment included a migration, assess schema compatibility
separately: prefer forward fixes, and only run a hand-written,
reviewed reverse migration as its own authorized operation with a
backup. If the old image cannot run against the new schema,
rollback alone will not restore service; fix forward instead.

## When to roll back

- Post-deployment smoke check failed, or `/healthz` stays 503.
- Error spike or broken core flow immediately after a deploy.
- A bad config-independent application regression is confirmed.

Do not roll back for database, Neon, or Fly platform outages;
the previous image would fail the same way.

## Procedure (human-authorized)

1. Identify the target from verified evidence, not release
   status alone. A complete release is not necessarily healthy,
   duplicate images can repeat in history, and a prior rollback
   can leave a defective image directly behind the current one,
   so there is deliberately no automatic target selection. Open
   the GitHub Actions deployment run for the last version you
   trust: it must show a passed post-deployment smoke check, and
   its summary records the release history and image labels
   (`registry.fly.io/wanderwise-at:git-<sha>`). Cross-check with
   `flyctl releases --app wanderwise-at --image`.
2. In GitHub Actions, run the **Rollback** workflow manually
   from the `master` ref. Type `ROLLBACK` exactly
   (case-sensitive) in the confirm input, give a nonblank
   reason, and paste the exact operator-selected image.
3. The workflow shares the `fly-deploy-master` concurrency group
   with deployments, so rollback and deployment cannot run at the
   same time and neither is cancelled in progress.
4. The workflow redeploys the image and runs the bounded
   `/healthz` smoke verification. A failed deploy or failed
   health check fails the workflow visibly.
5. Confirm recovery: `flyctl status`, `flyctl logs`, and the
   site itself, not just the workflow result.

Local equivalent (same script the workflow runs):
`bash .github/scripts/rollback.sh <image>`.

## If rollback itself fails

- **No suitable image / image pruned:** Fly does not keep
  images forever. Supply an explicit older image if one exists;
  otherwise fix forward: revert the bad commit on master and let
  the normal gated deployment ship the revert.
- **Rollback deploy fails:** production is unchanged or partially
  updated. Check `flyctl status` and machine states; retry once.
  If machines are wedged, restart them (`flyctl machine restart`)
  before retrying. Escalate to Fly support with release versions
  if the platform will not converge.
- **Rollback deploys but health fails:** the problem is probably
  not the application image. Check database connectivity (Neon
  status, `DATABASE_URL` secret), recent secret/config changes
  (rollback does not undo those; restore them manually), and
  schema compatibility if a migration shipped. Do not repeatedly
  roll back further without a hypothesis.
- **Wrong image rolled back:** run the workflow again with the
  correct explicit image; each run is recorded with its reason.

## Reconciling production with GitHub master

After a rollback, production runs an older commit than master.
Before the next deployment:

1. Record what production runs: the rollback run summary and
   `flyctl releases --app wanderwise-at --image` (image label
   carries the commit SHA).
2. Decide the path: revert the bad commit(s) on master, or land
   a fix. Do not deploy master again until it no longer contains
   the defect, or the next push re-ships it. Note the freshness
   check only prevents stale runs; it cannot know master is bad.
3. If a migration shipped with the bad deploy and stays applied,
   confirm the rolled-back and next-deployed code both tolerate
   the schema; document the state in the PR that fixes forward.
4. After the fix deploys and smoke passes, production and master
   are reconciled; note the incident and resolution in the PR.

## Outstanding live validation

The mechanism was rehearsed in simulation (stub flyctl, local
health server) covering success, missing previous image, failed
rollback, failed health verification, and concurrent operation
rejection. Not yet validated live: `flyctl releases --json`
field shape against the real app, image-label acceptance on
deploy, and an end-to-end rollback of a real (non-production or
deliberately harmless) release. Validate on the first real
deployment by checking the known-good summary, and rehearse a
rollback to the same image before relying on it in an incident.
