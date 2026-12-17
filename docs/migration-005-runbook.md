# Migration 005 runbook (WW-02B.2)

Owner-run procedure for applying `migrations/005_email_verification.sql` to
production. Nothing here runs from CI or a deploy, and nothing here
authorizes anything: every step marked **AUTH-n** needs its own explicit
authorization, given at the time, naming the action and its target
(section 4). Planning assumes the Neon Free plan: about **6 hours** of
restore history and no snapshots. That window is not a backup.

Tools: `scripts/migration-005/`.

| File                             | What                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `migrate-005.sh`                 | The driver. Every database step goes through it.                                        |
| `app-db-role.js`                 | Read-only: reports the role the running application connects as                         |
| `preflight.sql`, `postcheck.sql` | Read-only checks (READ ONLY transaction, rolled back)                                   |
| `session-guard.sql`              | Timeouts and role check, run in the same session right before the migration or rollback |
| `synthetic-guard.sql`            | Used only with `--synthetic` (rehearsals on local `ww_synth_` databases)                |
| `reconcile.sql`                  | Read-only: refuses to classify while an earlier migration session is still open          |

## 1. What 005 changes, and what the feature flag does not control

005 runs in one transaction and only adds things:

- the tables `email_verification_tokens` and `email_verification_requests`;
- the function `email_verification_tokens_clear_on_email_change()`;
- the trigger `user_email_change_clears_verification_tokens`;
- `REVOKE ALL ... FROM PUBLIC` on the two tables and the sequence.

It never changes existing rows, columns, constraints, indexes or the 004
trigger, and it stops with "No changes were made" if 004 is missing. The
rollback drops exactly those objects. It loses only outstanding verification
links and the request history; `email_verified_at` values are kept.

**The flag does not switch the trigger off.** With
`EMAIL_VERIFICATION_ENABLED` off, no application code reads or writes the
005 tables. But once 005 is applied, the database trigger fires on every
`UPDATE` that changes `"user".email`, whatever the flag says. That includes:

- profile email changes through `PUT /api/user/profile/email`;
- an older application image after a WP-01D rollback;
- any manual SQL.

The trigger runs `DELETE FROM email_verification_tokens WHERE user_id = ...`
with the privileges of the role making the update. That has three
consequences:

- **The app role must own, or be granted, the new tables.** Otherwise
  profile email changes fail with `permission denied for table
email_verification_tokens`, even with the flag off.
- **Any other role that updates emails needs `USAGE` on the schema,
  `DELETE` on `email_verification_tokens` and `SELECT` on its `user_id`.**
  Preflight check 10 (revised for F44) decides by privileges, not by name or
  login. Superusers and predefined `pg_*` roles are skipped, and the
  migration role becomes the tables' owner. Before 005, every other role
  that can `UPDATE "user".email` passes only if it is certain to hold those
  privileges on the new tables: it inherits the migration role, or it
  inherits **both** `pg_read_all_data` and `pg_write_all_data` (each
  `pg_has_role ... USAGE`), and it has `USAGE` on the schema the tables are
  created in. On Neon, `neon_superuser` (no login, not a superuser) passes
  this way. Once 005 exists, the role's actual privileges on the table
  decide. Anything else, including an unknown answer, stops the run; a role
  that cannot log in is not exempt. The post-check (`expect=applied`)
  re-checks every such role's actual privileges.
- **Flag off is not an emergency stop for the trigger.** If the trigger is
  the problem, the remedy is the rollback (section 7), not the flag.

With the flag off, the tokens table is empty, so the trigger deletes nothing;
it only has to be allowed to run.

## 2. Safeguards built into the driver

- `set -euo pipefail`. Every psql run is `psql -X -v ON_ERROR_STOP=1` with
  only `PATH`, `HOME` and (when the URL has a password) `PGPASSFILE` passed
  on (no other `PG*` variables, no `~/.psqlrc`).
  Output goes to the terminal and to a log file through `tee`; with
  `pipefail`, a failed psql fails the step even when output is being
  captured.
- **Pass or fail is decided by the database, not by reading the output.**
  Each check prints `PASS n.` or `FAIL n. ... (detail)`, and any failed or
  unknown check raises an exception, so psql exits non-zero. The driver also
  requires the exact success line (`ALL PREFLIGHT CHECKS PASSED`, or
  `ALL POSTCHECK CHECKS PASSED (expect=...)`). A step that prints anything
  else, or exits non-zero after printing success text, is a failure.
- **Post-check expectations are fixed.** `postcheck.sql` accepts only
  `expect=applied` or `expect=rolledback`. A missing, empty, misspelled or
  differently cased value is an error, and so is a missing `app_role`.
- **The driver refuses a hostile shell environment** (exit 2, before it
  reads the URL): automatic export (`bash -a`, `set -a`,
  `SHELLOPTS=allexport`) or tracing (`bash -x`, `SHELLOPTS=xtrace`) in
  force, `BASH_ENV` or `ENV` set, or any shell function inherited from the
  environment. It then clears, value and export attribute, every variable
  name it uses: the URL, the password and every intermediate parsing value
  (`WW_URL`, `REST`, `AUTHORITY`, `HOSTPORT`, `USERINFO`, `URL_PASS`,
  `REPLY`, `ESCAPED`, the decoding loop's variables and the rest), so a
  variable exported before the driver started cannot carry any of them to a
  child process. Run it as
  `env -u BASH_ENV -u ENV bash scripts/migration-005/migrate-005.sh ...`.
- **The connection URL** is read from standard input (hidden at a terminal).
  It is never taken from arguments, the environment or a file, and never
  printed. The driver refuses before connecting (exit 2) if:
  - the host contains `-pooler`, or the URL names more than one host;
  - the URL is not `postgresql://`;
  - the URL's user is not `--app-role`;
  - the target is loopback without `--synthetic`, or remote with it;
  - for a non-synthetic target, `sslmode` is not `require`, `verify-ca` or
    `verify-full`;
  - the query string has any parameter other than `sslmode`, `sslrootcert`,
    `channel_binding` or `connect_timeout` (a `host`, `port`, `dbname`,
    `user`, `password`, `passfile`, `service` or `options` parameter would
    override what was checked, and `application_name` would hide a running
    migration session from `reconcile`);
  - the password has a malformed percent escape, or encodes NUL, CR or LF.
- **The password never reaches an argument, an environment or the log.**
  The driver removes it from the URL before psql runs: psql's argument is the
  URL without it. The decoded password goes into a one-line password file
  (mode 0600) in a private directory (mode 0700) under `$TMPDIR`, created
  for the run and removed when the driver exits, also after a failure or an
  interrupt. Only the file's path is in psql's environment (`PGPASSFILE`).
  A `kill -9` of the driver would leave that directory behind; remove
  `$TMPDIR/ww-migrate-005.*` if that ever happens.
- **The reviewed files are pinned.** The driver refuses if either 005 file's
  SHA-256 differs from the reviewed version:

  ```
  234e2798ecd57c3227898b772bee310c0751258e8b97400f2e2feab88059d395  migrations/005_email_verification.sql
  db5cac2104b23fc9208c8066556cc315cc6fb0caa38e02b741741a3d828b2fb4  migrations/005_email_verification.rollback.sql
  ```

- **The migration session identifies itself in a way nothing can
  override.** `session-guard.sql` runs first in the apply or rollback
  session. It sets `application_name` itself (`ww-migration-005-apply` or
  `-rollback`, from the driver, not the URL) and takes the migration-005
  advisory lock (key 5005005005) for the whole session; it refuses if
  another session holds that lock. The lock is held until the session ends,
  that is, until the server has committed or rolled the step back, even if
  the driver's connection was lost.
- **One driver run per target on this machine.** `apply`, `rollback` and
  `reconcile` take a lock directory
  (`~/.wanderwise-migration-005/lock-<host>-<database>`) before they check,
  write or remove the outcome marker, and refuse (exit 2, nothing done) if
  another run holds it. A lock left by a driver that no longer exists (for
  example after `kill -9`) is taken over. The marker is written with
  `noclobber`, so a marker that appeared meanwhile is never overwritten.
  Across machines, the database advisory lock is what counts.
- **Bounded locking.** The migration and rollback run in the same session
  as `session-guard.sql`, which sets `lock_timeout = '5s'` and
  `statement_timeout = '60s'` and prints the values in force. If something
  holds a lock on `"user"`, the step aborts after 5 seconds and changes
  nothing, instead of queueing every login and profile write behind it.
- **Role match, enforced twice.** Both the preflight and the session guard
  refuse unless `current_user` and `session_user` equal `--app-role`.
- **Data baseline.** The preflight records user, email, verified-user, trip
  and collaborator counts, plus a digest of every user's id, email and
  `email_verified_at`. Each post-check must reproduce it exactly
  (`BASELINE DIFFERS` is a failure). The file is
  `migration-005-baseline-<host>-<database>.txt` in the working directory.
- **Typed confirmation.** `apply` and `rollback` require typing the database
  host before changing anything.
- **An unvalidated change is an unknown outcome, never a presumed
  rollback.** Right before `apply` or `rollback` starts its transaction, the
  driver records an outcome marker for the target
  (`~/.wanderwise-migration-005/outcome-unknown-<host>-<database>`; host,
  database, step, time and log name only). Only a validated finish removes
  it. If psql fails for any reason, including a lost connection (which can
  happen during `COMMIT`), or the post-check does not pass, the driver exits
  **3, OUTCOME UNKNOWN**, keeps the marker, and refuses any further `apply`
  or `rollback` on that target (exit 2, before connecting) until
  `reconcile` has run.
- **`reconcile` is read only.** In one session it runs `reconcile.sql` and
  then the post-check. `reconcile.sql` takes the migration-005 advisory
  lock and refuses (marker kept) if any other session holds it, whatever
  that session's `application_name`; it also refuses while any other
  `ww-migration-005-*` session is open or any other transaction of the role
  is older than 30 seconds. The post-check then runs under that lock, so no
  migration session can commit while the state is being classified:
  **APPLIED** (every applied check passes), **ABSENT** (every rolled-back
  check passes), or **UNKNOWN** (neither, or a check could not run; marker
  kept). Only APPLIED or ABSENT clears the marker.
- **No retries.** The driver runs each step once and never retries.

Exit codes: 0 success; 1 a check, psql step or confirmation failed before
any change was attempted (and for `reconcile`: state not established); 2
refused before connecting; 3 OUTCOME UNKNOWN (run `reconcile`).

## 3. Establish the application's effective role (read only)

Ownership of `"user"` is not enough evidence. Establish the role the running
application actually connects as, and pass it to every driver step as
`--app-role`.

1. Wake a machine:
   `curl -s https://wanderwise-at.fly.dev/healthz` should print
   `{"status":"ok"}`.
2. Ask the application, through its own `DATABASE_URL` and connection path
   (`server/modules/pool.js`):

   ```sh
   fly ssh console -a wanderwise-at -C "node /app/scripts/migration-005/app-db-role.js"
   ```

   It runs one `SELECT` and prints one JSON line with names only, for
   example:

   ```
   {"ok":true,"app_role":"neondb_owner","session_role":"neondb_owner","database":"neondb","superuser":false}
   ```

   It never prints the connection string, host, password or error details
   (exit 1 prints `database query failed`, exit 2 means `DATABASE_URL` is not
   set in that environment). The script ships in the image from the
   WW-02B.2 deploy onward. Earlier releases do not have it, so deploy the
   code before running this procedure (section 8).

3. Require, and record in your notes:
   - `ok` is `true`;
   - `app_role` equals `session_role`;
   - `superuser` is `false`;
   - `database` is the database you are about to migrate.
4. In the Neon console, take the **direct** (non-pooled) connection string
   for **that role** on the target branch. The driver refuses a URL whose
   user is not `--app-role`, and the preflight refuses a connection whose
   `current_user` differs.
5. Supplementary: while a machine is awake, the preflight's "ROLES CONNECTED
   NOW" lists the roles with open sessions. The application's role should
   appear there.

For a rehearsal target (section 5), run `app-db-role.js` with that target's
URL in `DATABASE_URL` on your own machine, from a directory without `.env`:

```sh
read -rs DEV_URL
env -i PATH="$PATH" HOME="$HOME" DATABASE_URL="$DEV_URL" node scripts/migration-005/app-db-role.js
unset DEV_URL
```

## 4. Authorization gates

Each gate is a separate decision. Nothing in this runbook grants one.

| Gate   | Action                                                                                         | Touches                                  |
| ------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------- |
| AUTH-1 | Independent logical backup of production (`pg_dump`, read only)                                | Production read                          |
| AUTH-2 | Restore drill: restore that backup into a disposable local `ww_synth_` database and verify it  | Local only                               |
| AUTH-3 | Rehearse 005 on an isolated target (section 5)                                                 | Local restored copy, or a new Neon branch |
| AUTH-4 | Create the pre-005 restore point (Neon branch of production at Head)                           | Neon provisioning                        |
| AUTH-5 | Apply 005 to production, one run                                                               | Production write                         |
| AUTH-6 | Only if needed: `rollback` on production                                                       | Production write                         |
| AUTH-7 | Only if needed: restore production data from the restore point or the backup                   | Production write; loses later writes     |

Reading the application's role (section 3) uses `fly ssh` against
production and is part of the authorization for AUTH-5.

## 5. Rehearsal (AUTH-3)

Recommended target: the **restored local copy from AUTH-2**, as a marked
loopback `ww_synth_` database, with `--synthetic`. It needs no Neon
provisioning. Its roles and ownership are local, not Neon's; the driver's
role checks still run against the local role that owns the restored objects.
The Neon `dev` branch is archived and stays so. A temporary Neon branch of
production gives Neon-identical roles, but creating it is provisioning and
must be named in the AUTH-3 authorization (delete it afterwards only with
your approval).

From a scratch working directory (`mkdir -p ~/ww-005 && cd ~/ww-005`), with
`R=<path to the reviewed checkout>`:

1. `bash $R/scripts/migration-005/migrate-005.sh preflight --app-role <role> --synthetic`.
   Every check `PASS`; check 9 reports the 005 objects absent.
2. `... apply`: paste the URL, type the host. Expect
   `MIGRATION 005 APPLIED AND VALIDATED`.
3. `... apply` again. Same result (re-run safety).
4. `... rollback`. Expect `MIGRATION 005 ROLLED BACK AND VALIDATED`.
5. `... apply` once more; it must pass.
6. Unknown-outcome drill: in a second session hold
   `LOCK TABLE "user" IN EXCLUSIVE MODE` in an open transaction, start
   `... rollback`, and terminate its backend while it waits
   (`pg_terminate_backend`). Expect exit 3 and `OUTCOME UNKNOWN`; then
   `apply` and `rollback` must be refused; release the lock; `reconcile`
   must report APPLIED (the rollback never committed) and clear the marker.
7. Optional: run the app locally against this copy with the flag unset and
   change a test account's profile email (exercises both triggers).
8. Keep the logs.

Any failure: stop; do not go on to production.

## 6. Production procedure (AUTH-5)

### 6.1 Preconditions (all must hold; record the evidence)

| #   | Precondition |
| --- | ------------ |
| P1  | WW-02B.2 is deployed with email verification disabled and its deploy smoke check passed (health v2 fresh `/readyz`). This ships `app-db-role.js` and the flag checker. |
| P2  | The **effective** flag is disabled on every machine: `bash $R/scripts/email-verification-flag-state.sh runtime` and `... probe` both print `RESULT: DISABLED on every machine.` and exit 0. Exit 1 (enabled) or 3 (unknown) is a stop. A secret name listing alone is not enough (`docs/email-verification.md`, "Effective flag check"). |
| P3  | The application's effective role is established (section 3). Expected: `neondb_owner`. |
| P4  | **Independent backup and restore drill (AUTH-1, AUTH-2)**, the same day: a `pg_dump` of production, its SHA-256 recorded, stored off this Mac; restored into a disposable local database; the WP-02A preflight run against the restored copy matches the WP-02B structural sections, with plausible row counts. |
| P5  | The rehearsal (section 5) passed, including the unknown-outcome drill. |
| P6  | **Restore point (AUTH-4)** created and verified: `preflight` against the restore-point branch and against production both pass with identical `BASELINE\|...` lines (allowing for activity in between; if they differ, run both again). Keep it at least 14 days and until you decide 005 will never be rolled back. |
| P7  | **Time window:** you can apply, post-check and observe for at least 30 minutes **within the next 6 hours**. Do not rely on Neon history beyond that. P4 and P6 are the recovery basis; the window only helps for incidents noticed within it. |
| P8  | A quiet period: no deploy running or queued, nobody editing profiles. |
| P9  | Run from a checkout of the reviewed commit; the driver refuses changed 005 files. |
| P10 | The URL is production's **direct** host with `sslmode=verify-full&sslrootcert=system`. |
| P11 | No outcome marker exists for the target (`ls ~/.wanderwise-migration-005/`). |

### 6.2 Stop conditions

Stop, record, and change nothing further if:

1. any precondition is unmet or cannot be verified;
2. the driver exits 2 (refused before connecting);
3. any TLS or certificate error (never weaken `sslmode`);
4. preflight prints any `FAIL n.` line or no `ALL PREFLIGHT CHECKS PASSED`
   (in particular check 2, 8, 9, 10 or 11);
5. the host you are asked to type is not the one you expect;
6. `apply` exits anything but 0 with `MIGRATION 005 APPLIED AND VALIDATED`.
   Exit 3 means the outcome is unknown: run only `reconcile` (section 7);
7. a post-check `FAIL`, or `BASELINE DIFFERS` twice;
8. after apply: a profile email change fails, the smoke or flag check fails,
   or errors mention `email_verification_tokens`;
9. anything unexpected that this runbook does not explain.

Retry rule: one retry only after a connection failure in a **read-only**
step (`preflight`, a `postcheck-*`, `reconcile`). Never retry `apply` or
`rollback`; after exit 3, `reconcile` decides what is true first.

### 6.3 Steps

In a scratch working directory:

1. Re-check P1 to P11. Note the time.
2. `bash $R/scripts/migration-005/migrate-005.sh preflight --app-role <role>`
   against production. Expect `ALL PREFLIGHT CHECKS PASSED`; check 9 reports
   the 005 objects absent.
3. `... apply --app-role <role>`: paste production's direct URL and type its
   host. Success is `MIGRATION 005 APPLIED AND VALIDATED` with exit 0.
4. After:
   - the driver's post-check passed and the baseline matched;
   - `curl -s https://wanderwise-at.fly.dev/healthz` prints
     `{"status":"ok"}` (liveness; health v2 does not query the database per
     request; database access is shown by the post-check);
   - `bash $R/scripts/email-verification-flag-state.sh probe` prints
     `RESULT: DISABLED on every machine.`;
   - optional, recommended: change your own profile email and back.
5. Observe for 30 minutes (Fly logs: `permission denied`,
   `email_verification_tokens`).
6. Record the date, commit, role, logs, both baselines, the restore-point
   name and the backup checksum. The logs hold role names, counts and a
   digest; no credentials or email addresses.

## 7. Recovery

| Situation                                                                                      | Action                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refused before connecting (exit 2)                                                             | Nothing ran. Fix the input. If the reason is an outcome marker, run `reconcile`.                                                                                                                                                                                                                                                 |
| Preflight failed                                                                               | Nothing changed. The `FAIL` lines name the cause. Resolve it or stop.                                                                                                                                                                                                                                                            |
| `apply` or `rollback` exited 3 (OUTCOME UNKNOWN): lock timeout, lost connection, any psql error, or a failed post-check | Do not retry. Run `reconcile` (read only). It refuses while the earlier session may still be open: wait a minute and run it again. **APPLIED**: continue with the post-apply checks (section 6.3 step 4). **ABSENT**: nothing was changed; any new attempt is a new AUTH-5. **UNKNOWN** (partial, or checks cannot run): stop and investigate with the restore point; do not run `apply` or `rollback`. |
| Post-check failed after a successful apply (inside exit 3)                                     | After `reconcile`, read the `FAIL` lines. If ownership or privileges are wrong, profile email changes are failing now: AUTH-6 `rollback` with the role that applied it, then a new AUTH-5 with the right role. If only the baseline differs, run `postcheck-applied` again; if it still differs, compare with the restore point before doing anything else. |
| Profile email changes fail after 005 (`permission denied for table email_verification_tokens`) | The trigger runs regardless of the flag. AUTH-6: run `rollback`, confirm `MIGRATION 005 ROLLED BACK AND VALIDATED` (exit 3 instead: `reconcile`), then investigate the role.                                                                                                                                                  |
| Undo after the feature was enabled                                                             | Set `EMAIL_VERIFICATION_ENABLED` off and let Fly restart the machines, then run `rollback`. Outstanding links stop working; `email_verified_at` values stay.                                                                                                                                                                     |
| Application rollback (WP-01D) to a release before WW-02B.2                                     | No database action needed. The old code ignores the 005 tables, and the trigger keeps working for it as long as the app role owns them. Application rollback never reverses migrations (`docs/rollback-runbook.md`).                                                                                                             |
| Existing data damaged (not expected: 005 never touches existing rows)                          | Stop writes (`fly scale count 0 -a wanderwise-at`), compare with the `pre-005` branch, then AUTH-7. **A restore discards every write made after the branch point**, so use it only for real damage, never to undo 005. Neon history reaches back about 6 hours; beyond that only the restore point (AUTH-4) and the independent backup (AUTH-1) remain, and a `pg_dump` restore into Neon has not been rehearsed. |

## 8. Rehearsal record and sequencing

The driver, the checks and every refusal above were rehearsed on disposable
loopback `ww_synth_` databases with `--synthetic`, including negative cases:

- a pooled URL;
- a mismatched role;
- the 004 trigger disabled or set to replica only;
- a held lock;
- a wrong `expect` value;
- a failed post-check;
- baseline drift;
- psql failures through `tee`;
- (2026-12-16, F40 and F41) password authentication through the private
  password file on a disposable PostgreSQL 17 cluster with `scram-sha-256`,
  with process sampling showing the password in no argument or environment;
  a backend terminated mid-apply (exit 3, marker kept, `apply` and
  `rollback` refused, `reconcile` refused while a migration session was
  open, then ABSENT); a lock timeout (exit 3, then ABSENT); and a clean
  apply, reconcile (APPLIED), rollback and re-apply.

(2026-12-17, F44) Check 10 and its post-check counterpart are covered on
real PostgreSQL by CMD-PG-ROLES (`server/__tests__/migration-005-preflight-roles.pg.test.mjs`):
for each role shape, the prediction before 005, the check after 005, the
post-check and an actual email change as that role agree. The shapes are a
Neon-equivalent role (no login, inherits `pg_read_all_data` and
`pg_write_all_data`): passes. A member of the migration role: passes. A role
with read-only inheritance and an `UPDATE (email)` grant: fails. A role with
write-only inheritance: fails. An ordinary login role with `UPDATE (email)`:
fails. A no-login role with only privileges on `"user"`: fails. A
`NOINHERIT` member of both predefined roles: fails. The application role
alone: passes.

Driver refusals and output propagation are also covered by
`server/__tests__/migration-005-tools.test.mjs`, which runs in CI.

Order:

1. Merge and deploy WW-02B.2 with the flag off (verified with the flag
   checker). This ships `app-db-role.js`, and the code does not depend on
   005.
2. AUTH-1 and AUTH-2 (backup and restore drill), then AUTH-3 (rehearsal).
3. AUTH-4 (restore point), then AUTH-5 (production), each separately
   authorized.
4. The activation checklist (`docs/email-verification.md` section 11),
   including AC-20.
