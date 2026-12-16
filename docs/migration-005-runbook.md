# Migration 005 runbook (WW-02B.2)

Owner-run procedure for applying `migrations/005_email_verification.sql` to
the Neon development and production branches. Nothing here runs from CI or a
deploy. Production execution is separately authorized.

Tools: `scripts/migration-005/`.

| File                             | What                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `migrate-005.sh`                 | The driver. Every database step goes through it.                                        |
| `app-db-role.js`                 | Read-only: reports the role the running application connects as                         |
| `preflight.sql`, `postcheck.sql` | Read-only checks (READ ONLY transaction, rolled back)                                   |
| `session-guard.sql`              | Timeouts and role check, run in the same session right before the migration or rollback |
| `synthetic-guard.sql`            | Used only with `--synthetic` (rehearsals on local `ww_synth_` databases)                |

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
- **Any other role that updates emails needs `SELECT` and `DELETE` on
  `email_verification_tokens`.** Preflight check 10 stops the run if such a
  role exists.
- **Flag off is not an emergency stop for the trigger.** If the trigger is
  the problem, the remedy is the rollback (section 6), not the flag.

With the flag off, the tokens table is empty, so the trigger deletes nothing;
it only has to be allowed to run.

## 2. Safeguards built into the driver

- `set -euo pipefail`. Every psql run is `psql -X -v ON_ERROR_STOP=1` with
  only `PATH` and `HOME` passed on (no `PG*` variables, no `~/.psqlrc`).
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
- **The connection URL** is read from standard input (hidden at a terminal).
  It is never taken from arguments, the environment or a file, and never
  printed. The driver refuses before connecting (exit 2) if:
  - the host contains `-pooler`;
  - the URL is not `postgresql://`;
  - the URL's user is not `--app-role`;
  - the target is loopback without `--synthetic`, or remote with it;
  - for a non-synthetic target, `sslmode` is not `require`, `verify-ca` or
    `verify-full`.
- **The reviewed files are pinned.** The driver refuses if either 005 file's
  SHA-256 differs from the reviewed version:

  ```
  234e2798ecd57c3227898b772bee310c0751258e8b97400f2e2feab88059d395  migrations/005_email_verification.sql
  db5cac2104b23fc9208c8066556cc315cc6fb0caa38e02b741741a3d828b2fb4  migrations/005_email_verification.rollback.sql
  ```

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

Exit codes: 0 success; 1 a check, psql step or confirmation failed; 2 refused
before connecting.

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
   code before running this procedure (section 7).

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

For the development branch, run `app-db-role.js` with that branch's URL in
`DATABASE_URL` on your own machine, from a directory without `.env`:

```sh
read -rs DEV_URL
env -i PATH="$PATH" HOME="$HOME" DATABASE_URL="$DEV_URL" node scripts/migration-005/app-db-role.js
unset DEV_URL
```

## 4. Development procedure

Recommended target: a **new Neon branch created from production** for this
purpose (for example `rehearsal-005-YYYYMMDD`), deleted afterwards. It has
production's schema, roles and ownership, and nothing depends on it. The
existing `dev` branch is treated as read-only; applying 005 there needs your
explicit decision.

From the repository root, at the reviewed commit, in a scratch working
directory for the logs (for example `mkdir -p ~/ww-005 && cd ~/ww-005`),
with `R=<path to repo>`:

1. Create the branch in the Neon console (parent: production, "Head").
2. Establish the role (section 3, development form). Expect the same role
   production uses.
3. `bash $R/scripts/migration-005/migrate-005.sh preflight --app-role <role>`
   and paste the direct URL. Expect every check `PASS`. Check 9 should
   report the 005 objects absent.
4. `... migrate-005.sh apply --app-role <role>`: paste the URL, then type
   the host. Expect `MIGRATION 005 APPLIED AND VALIDATED`.
5. `... apply` again. Expect the same result (re-run safety).
6. `... rollback`. Expect `MIGRATION 005 ROLLED BACK AND VALIDATED`.
7. `... apply` once more, and expect it to pass.
8. Optional: run the app locally against this branch with the flag unset,
   and change a test account's profile email. This exercises the 004 and 005
   triggers under the app role.
9. Keep the logs. Delete the rehearsal branch.

If any step fails, do not continue to production.

## 5. Production procedure

Prerequisites:

- the development procedure passed;
- WW-02B.2 is deployed and its smoke check passed;
- you have authorized the production run.

Do it in a quiet period, in a scratch working directory.

1. **Flag off.** `fly secrets list -a wanderwise-at` should not list
   `EMAIL_VERIFICATION_ENABLED`. If it is listed, confirm it is not `true`:
   `fly ssh console -a wanderwise-at -C 'printenv EMAIL_VERIFICATION_ENABLED'`.
2. **Application role.** Run section 3. Note `app_role`.
3. **Restore point.** In the Neon console, create a branch from production
   at "Head" named `pre-005-YYYYMMDD-HHMM`. Keep it until you have decided
   005 will never be rolled back, and for at least 14 days.
4. **Verify the restore point.** Run the preflight against the
   **restore-point branch's** direct URL (same role), then against
   **production's**. In each case:

   ```sh
   bash $R/scripts/migration-005/migrate-005.sh preflight --app-role <role>
   ```

   Both must pass. Their `BASELINE|...` lines (in the two baseline files)
   must be identical, allowing for activity in between; if they differ, run
   both again. This proves the restore point holds the same users, emails
   and verification state. Also confirm the project's history retention
   covers the next 24 hours.

5. **Apply.**

   ```sh
   bash $R/scripts/migration-005/migrate-005.sh apply --app-role <role>
   ```

   Paste production's direct URL and type its host. The driver:
   - repeats the preflight;
   - runs the session guard and the migration in one session;
   - runs the post-check and compares the baseline.

   Success is `MIGRATION 005 APPLIED AND VALIDATED` with exit 0. Anything
   else is a failure; see section 6.

6. **After.**
   - `curl -s https://wanderwise-at.fly.dev/healthz` should print
     `{"status":"ok"}`. Under health contract v2 this shows the app is up
     and passed its startup database check; it does not query the database
     per request. Database access after the migration is shown by the
     driver's post-check above.
   - This should print `404`:
     `curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{}' https://wanderwise-at.fly.dev/api/user/email-verification/request`
   - Optional: change your own profile email and change it back.
7. **Record** the date, role, logs and baselines. The logs hold role names,
   counts and a digest; no credentials or email addresses.

## 6. Recovery

| Situation                                                                                      | Action                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refused before connecting (exit 2)                                                             | Nothing ran. Fix the input.                                                                                                                                                                                                                                                                                                      |
| Preflight failed                                                                               | Nothing changed. The `FAIL` lines name the cause. Resolve it or stop.                                                                                                                                                                                                                                                            |
| Apply failed: lock timeout, `Migration 005 stopped`, or any error                              | One transaction, so nothing changed. Run `postcheck-rolledback` to confirm, then retry later or stop.                                                                                                                                                                                                                            |
| Post-check failed after a successful apply                                                     | Read the `FAIL` lines. If ownership or privileges are wrong, profile email changes are failing now: run `rollback` with the role that applied it, then `apply` with the right role. If only the baseline differs, run `postcheck-applied` again; if it still differs, compare with the restore point before doing anything else. |
| Profile email changes fail after 005 (`permission denied for table email_verification_tokens`) | The trigger runs regardless of the flag. Run `rollback`, confirm `MIGRATION 005 ROLLED BACK AND VALIDATED`, then investigate the role.                                                                                                                                                                                           |
| Undo after the feature was enabled                                                             | Set `EMAIL_VERIFICATION_ENABLED` off and let Fly restart the machines, then run `rollback`. Outstanding links stop working; `email_verified_at` values stay.                                                                                                                                                                     |
| Application rollback (WP-01D) to a release before WW-02B.2                                     | No database action needed. The old code ignores the 005 tables, and the trigger keeps working for it as long as the app role owns them. Application rollback never reverses migrations (`docs/rollback-runbook.md`).                                                                                                             |
| Existing data damaged (not expected: 005 never touches existing rows)                          | Stop writes (`fly scale count 0 -a wanderwise-at`), compare with the `pre-005` branch, and restore from it in the Neon console. **A restore discards every write made after the branch point**, so use it only for real damage, never to undo 005.                                                                               |

## 7. Rehearsal and sequencing

The driver, the checks and every refusal above were rehearsed on disposable
loopback `ww_synth_` databases with `--synthetic`, including negative cases:

- a pooled URL;
- a mismatched role;
- the 004 trigger disabled or set to replica only;
- a held lock;
- a wrong `expect` value;
- a failed post-check;
- baseline drift;
- psql failures through `tee`.

Driver refusals and output propagation are also covered by
`server/__tests__/migration-005-tools.test.mjs`, which runs in CI.

Order:

1. Merge and deploy WW-02B.2 with the flag off. This ships
   `app-db-role.js`, and the code does not depend on 005.
2. Development procedure.
3. Production procedure, separately authorized.
4. The activation checklist (`docs/email-verification.md` section 11),
   including AC-20.
