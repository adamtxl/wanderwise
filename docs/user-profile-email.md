# User profile and email: migration 004 runbook

This covers `migrations/004_user_email_profile.sql` and the My Profile feature
(`GET/PUT /api/user/profile`, `PUT /api/user/profile/email`).

Both profile PUT requests require the `X-Expected-User-Id` header from the
profile being edited. A missing header returns 428 `ACCOUNT_REQUIRED`. If
the cookie now authenticates another account, the server returns 412
`ACCOUNT_CHANGED` before any profile SQL, password comparison or limiter
acquisition. The tab reloads its session and profile before allowing edits.
All SQL uses the authenticated account ID.

What 004 does, in one transaction:

- stops with an error listing user ids if two or more non-blank emails are
  equal after `lower(btrim(email))`
- copies every email that normalization will change into
  `user_email_backup_004` (access revoked from PUBLIC)
- widens `email` to `varchar(254)`, sets blank emails to NULL and all others
  to `lower(btrim(email))`
- adds `email_verified_at timestamptz NULL` (no default, so every account is
  unverified)
- adds the CHECK rules `user_email_normalized` and
  `user_email_verified_requires_email`
- adds the unique index `user_email_lower_unique ON "user" (lower(email))
WHERE email IS NOT NULL`
- adds the trigger `user_email_change_clears_verification`, which sets
  `email_verified_at` to NULL on any UPDATE that changes `email`

It never deletes, merges or reassigns emails and never touches passwords,
usernames, trips, collaborators or packing data. It is safe to re-run.

Always run it with `ON_ERROR_STOP` so psql stops at the first error:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/004_user_email_profile.sql
```

## 1. Preflight (run on its own, read only)

Run these against the target database before applying 004 and keep the output.

```sql
-- a) Emails that clash after normalization. Expected: 0 rows.
--    Any row here makes 004 abort. Resolve those accounts by hand first.
SELECT array_agg(id ORDER BY id) AS user_ids, count(*) AS accounts
FROM "user"
WHERE email IS NOT NULL AND btrim(email) <> ''
GROUP BY lower(btrim(email))
HAVING count(*) > 1;

-- b) Emails longer than 254 characters. Expected: 0 rows.
SELECT id, length(email) AS length
FROM "user"
WHERE length(email) > 254;

-- c) Real name of the username unique constraint. Expected: users_username_key
--    (Neon dev and prod, verified 2026-12-10) or user_username_key (a database
--    built from database.sql). Both are mapped. If the name is anything else,
--    add it to UNIQUE_CONSTRAINT_RESPONSES in server/modules/db-errors.js
--    before deploying.
SELECT conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = '"user"'::regclass AND contype = 'u';

SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = current_schema() AND tablename = 'user';

-- d) Baseline numbers for the post-migration checks. Write them down.
SELECT
  (SELECT count(*) FROM "user")        AS users,
  (SELECT count(*) FROM trips)         AS trips,
  (SELECT count(*) FROM collaborators) AS collaborators,
  (SELECT count(*) FROM "user"
     WHERE email IS NOT NULL
       AND email IS DISTINCT FROM NULLIF(lower(btrim(email)), '')) AS to_normalize;
```

## 2. Deployment order

The new application code reads and writes `email_verified_at`, so the
migration must be applied and verified before the code ships.

There are two ways this code ships, and **both** are gated on the migration:

- `npm run deploy` from a local checkout.
- Any push to `master`, including merging the pull request.
  `.github/workflows/fly-deploy.yml` runs `flyctl deploy` on every push to
  `master`, with no manual approval step.

**Migration gate:** do not merge this change into `master`, push it to
`master`, or run `npm run deploy` until steps 1 to 3 below are complete and
every verification query on prod has returned its expected result. Keep the
pull request open (or the branch unmerged) until then.

1. Take a Neon branch or snapshot of production for recovery.
   `DEV_DATABASE_URL` is not defined in `.env`; set it in your shell for the
   Neon `dev` branch. Before running anything, confirm which branch each URL
   points at (match the host's endpoint id to the branch in the Neon console)
   without printing the URL. Do not assume `.env` points at dev.
2. On dev, verify the WW-01 collaborator index using the query below. If
   migration `003_collaborators_unique.sql` is still pending, apply it with
   `psql "$DEV_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/003_collaborators_unique.sql`
   and verify again. Resolve duplicate memberships before proceeding. The
   approved script creates a named index and should only be applied once.
   Run section 1 on dev, apply the profile migration with
   `psql "$DEV_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/004_user_email_profile.sql`,
   and verify section 3.
3. Repeat step 2 against production using the production connection. Confirm
   the WW-01 index, apply 004 after its preflight, and run every section 3
   check. Keep the production snapshot available.
4. Only then ship the code, in one of these two ways (not both):
   - merge the pull request into `master` (or push to `master`); the Fly
     Deploy workflow deploys it. Watch that workflow run until it succeeds.
   - or run `npm run deploy`, and merge into `master` afterwards (the merge
     redeploys the same code).

Check the WW-01 prerequisite on each target. Expect one row, a valid unique
index on exactly `collaborators (trip_id, user_id)`. If the name exists with
a different definition, stop and reconcile it before proceeding.

```sql
SELECT i.indisvalid, i.indisunique, pg_get_indexdef(i.indexrelid)
FROM pg_index i
WHERE i.indrelid = 'collaborators'::regclass
  AND i.indexrelid = to_regclass('collaborators_trip_id_user_id_key');
```

If a development database already ran an earlier profile candidate under the
previous migration number, preserve its original-email backup and reconcile
its migration history first. Running the renumbered script over normalized
data cannot reconstruct those originals. Check every target for the legacy
table `user_email_backup_003` and, if it exists, follow section 6.1 **before**
applying 004.

If the migration fails or any verification query does not return its
expected result, **do not merge into `master` and do not deploy**. The new code
needs `email_verified_at` and will fail without it. Fix the cause (for
example, resolve the clashing accounts), then start again from step 2.

Gap between migration and deploy: once 004 is applied, the currently deployed
registration code inserts emails as typed. An email with capitals or
surrounding spaces violates the CHECK `user_email_normalized` and that
registration returns 500 until the new code is live. Ship the code (step 4)
straight after the prod verification passes.

## 3. Post-migration verification

Run after applying 004. Compare against the preflight baseline.

```sql
-- Row counts. Expected: identical to the preflight baseline.
SELECT
  (SELECT count(*) FROM "user")        AS users,
  (SELECT count(*) FROM trips)         AS trips,
  (SELECT count(*) FROM collaborators) AS collaborators;

-- No verified accounts. Expected: 0.
SELECT count(*) FROM "user" WHERE email_verified_at IS NOT NULL;

-- No non-normalized or blank emails. Expected: 0.
SELECT count(*) FROM "user"
WHERE email IS NOT NULL AND (email <> lower(btrim(email)) OR email = '');

-- Column types. Expected: email character varying 254 YES (no default),
-- email_verified_at timestamp with time zone YES with column_default NULL.
SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
FROM information_schema.columns
WHERE table_name = 'user' AND column_name IN ('email', 'email_verified_at')
ORDER BY column_name;

-- Unique index. Expected: 1 row,
-- CREATE UNIQUE INDEX user_email_lower_unique ON public."user" USING btree (lower((email)::text)) WHERE (email IS NOT NULL)
SELECT indexdef FROM pg_indexes WHERE indexname = 'user_email_lower_unique';

-- CHECK rules. Expected: 2 rows.
SELECT conname, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid = '"user"'::regclass
  AND conname IN ('user_email_normalized', 'user_email_verified_requires_email');

-- Trigger and function. Expected: 1 row, enabled = O.
SELECT tgname, tgenabled, tgfoid::regproc AS function
FROM pg_trigger
WHERE tgrelid = '"user"'::regclass AND NOT tgisinternal
  AND tgname = 'user_email_change_clears_verification';

-- Backup rows. Expected on the first run: equal to to_normalize from the
-- preflight baseline. A re-run adds nothing.
SELECT count(*) FROM user_email_backup_004;

-- PUBLIC has no access to the backup table. Expected: f, f, f, f.
SELECT
  has_table_privilege('public', 'user_email_backup_004', 'SELECT') AS pub_select,
  has_table_privilege('public', 'user_email_backup_004', 'INSERT') AS pub_insert,
  has_table_privilege('public', 'user_email_backup_004', 'UPDATE') AS pub_update,
  has_table_privilege('public', 'user_email_backup_004', 'DELETE') AS pub_delete;

-- For information only: stored emails that fail the new format rule
-- (the same rule as server/modules/email.js). They are not changed or removed.
-- They stay unverified and the account owner can fix them on My Profile.
SELECT id, email
FROM "user"
WHERE email IS NOT NULL
  AND NOT (
    length(email) <= 254
    AND email ~ '^[^@[:space:]]{1,64}@[^@[:space:]]+$'
    AND split_part(email, '@', 2) LIKE '%.%'
    AND split_part(email, '@', 2) NOT LIKE '.%'
    AND split_part(email, '@', 2) NOT LIKE '%.'
  );
```

## 4. Manual PostgreSQL validation (disposable database only)

**Never run this section against prod.** It seeds and edits test rows.

The disposable database must have the **pre-004 schema** (email still
`varchar(50)`, no `email_verified_at`, no CHECK rules, index or trigger from
004). Otherwise the seeded rows in 4.1 are rejected by `user_email_normalized`
before 004 can show its clash guard.

Do not use the Neon `dev` branch, production, or any branch created from
either: `dev` was branched from production and holds production-derived user
data. Reserve the production snapshot in section 2 for recovery. Use instead:

- a local Postgres with synthetic data only, loaded from the pre-004 schema, not the current
  `database.sql`, which already contains 004's constraints:
  `git show 76ca6c2:database.sql > /tmp/database-pre-004.sql`. As noted in
  `CLAUDE.md`, `database.sql` is a reference snapshot and may need hand fixes
  to load from scratch; create the `"user"`, `trips` and `collaborators`
  tables at least.

Open psql against the disposable database with
`psql "$DISPOSABLE_DATABASE_URL" -v ON_ERROR_STOP=1`, and run
`\set VERBOSITY verbose` so errors show the SQLSTATE and constraint name.

Confirm the schema is pre-004 before starting:

```sql
-- Expected: character varying, 50.
SELECT data_type, character_maximum_length FROM information_schema.columns
WHERE table_name = 'user' AND column_name = 'email';
-- Expected: 0 rows each.
SELECT 1 FROM information_schema.columns
  WHERE table_name = 'user' AND column_name = 'email_verified_at';
SELECT 1 FROM pg_constraint WHERE conrelid = '"user"'::regclass
  AND conname IN ('user_email_normalized', 'user_email_verified_requires_email');
SELECT 1 FROM pg_indexes WHERE indexname = 'user_email_lower_unique';
SELECT 1 FROM pg_trigger WHERE tgname = 'user_email_change_clears_verification';
-- Expected: NULL.
SELECT to_regclass('user_email_backup_004');
```

If any of these differ, stop and get a pre-004 database instead.

### 4.1 Seeded clash aborts and leaves no changes

```sql
INSERT INTO "user" (username, password, email) VALUES
  ('mig_clash_a', 'not-a-hash', 'A@x.com'),
  ('mig_clash_b', 'not-a-hash', ' a@x.com'),
  ('mig_norm',    'not-a-hash', '  Mixed@Example.COM '),
  ('mig_blank',   'not-a-hash', '   ');
SELECT id, username FROM "user" WHERE username LIKE 'mig_%' ORDER BY id;
```

```sh
psql "$DISPOSABLE_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/004_user_email_profile.sql
```

Expected: `ERROR:  Migration 004 stopped: these user ids share an email after
lower(btrim(email)): [<id of mig_clash_a>, <id of mig_clash_b>]` and psql
exits non-zero. Then confirm nothing changed:

```sql
-- Expected: NULL (backup table was not created).
SELECT to_regclass('user_email_backup_004');
-- Expected: 0 rows (column was not added).
SELECT 1 FROM information_schema.columns
WHERE table_name = 'user' AND column_name = 'email_verified_at';
-- Expected: character varying, 50.
SELECT data_type, character_maximum_length FROM information_schema.columns
WHERE table_name = 'user' AND column_name = 'email';
-- Expected: the four seeded emails exactly as inserted.
SELECT username, '[' || email || ']' FROM "user" WHERE username LIKE 'mig_%' ORDER BY id;
```

### 4.2 Clean run commits

Resolve the clash on the disposable database only:

```sql
UPDATE "user" SET email = 'b@x.com' WHERE username = 'mig_clash_b';
```

Now capture the baseline for this run: run preflight query 1(d) and write the
numbers down. It must be taken after the clash is resolved and before 004 is
applied, so that `to_normalize` counts exactly the rows this run will back up
(here: mig_clash_a, mig_norm and mig_blank, plus any pre-existing rows that
need normalization). Then apply:

```sh
psql "$DISPOSABLE_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/004_user_email_profile.sql
```

Expected: ends with `COMMIT`. Every query in section 3 returns its expected
result. Also:

```sql
-- Expected: mig_clash_a a@x.com, mig_clash_b b@x.com,
-- mig_norm mixed@example.com, mig_blank NULL.
SELECT username, email FROM "user" WHERE username LIKE 'mig_%' ORDER BY id;
-- Expected: 3 rows (mig_clash_a 'A@x.com', mig_norm '  Mixed@Example.COM ',
-- mig_blank '   '), plus any pre-existing rows that needed normalization.
SELECT b.user_id, u.username, '[' || b.original_email || ']'
FROM user_email_backup_004 b JOIN "user" u ON u.id = b.user_id
ORDER BY b.user_id;
```

### 4.3 Second run succeeds and changes nothing

```sql
SELECT count(*), max(backed_up_at) FROM user_email_backup_004;  -- note values
```

```sh
psql "$DISPOSABLE_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/004_user_email_profile.sql
```

Expected: ends with `COMMIT`; the normalization step reports `UPDATE 0` and
the backup insert reports `INSERT 0 0`. The backup count and `max(backed_up_at)`
are the same as before, and section 3 still passes.

### 4.4 Duplicate enforcement

```sql
-- Expected: ERROR 23505 duplicate key value violates unique constraint
-- "user_email_lower_unique".
UPDATE "user" SET email = 'a@x.com' WHERE username = 'mig_norm';

-- Expected: ERROR 23514 new row for relation "user" violates check constraint
-- "user_email_normalized" (capitals are rejected, so lower() cannot hide a clash).
UPDATE "user" SET email = 'A@X.COM' WHERE username = 'mig_norm';
```

Two concurrent sessions (open two psql windows on the disposable database):

```sql
-- Session 1
BEGIN;
UPDATE "user" SET email = 'race@example.com' WHERE username = 'mig_norm';   -- UPDATE 1

-- Session 2
BEGIN;
UPDATE "user" SET email = 'race@example.com' WHERE username = 'mig_blank';  -- blocks

-- Session 1
COMMIT;

-- Session 2: the blocked UPDATE now fails with
-- ERROR 23505 duplicate key value violates unique constraint "user_email_lower_unique"
ROLLBACK;

-- Either session: put mig_norm back.
UPDATE "user" SET email = 'mixed@example.com' WHERE username = 'mig_norm';
```

### 4.5 Verification invalidation

```sql
UPDATE "user" SET email_verified_at = now() WHERE username = 'mig_norm';
SELECT email_verified_at IS NOT NULL AS verified FROM "user" WHERE username = 'mig_norm';  -- t

-- Changing email clears it. Expected: f
UPDATE "user" SET email = 'changed@example.com' WHERE username = 'mig_norm';
SELECT email_verified_at IS NOT NULL AS verified FROM "user" WHERE username = 'mig_norm';

-- Changing email and setting the timestamp in the same statement still clears it.
-- Expected: f
UPDATE "user" SET email_verified_at = now() WHERE username = 'mig_norm';
UPDATE "user" SET email = 'changed2@example.com', email_verified_at = now()
WHERE username = 'mig_norm';
SELECT email_verified_at IS NOT NULL AS verified FROM "user" WHERE username = 'mig_norm';

-- Setting the same email, or changing only names, keeps it. Expected: t, then t
UPDATE "user" SET email_verified_at = now() WHERE username = 'mig_norm';
UPDATE "user" SET email = 'changed2@example.com' WHERE username = 'mig_norm';
SELECT email_verified_at IS NOT NULL AS verified FROM "user" WHERE username = 'mig_norm';
UPDATE "user" SET first_name = 'Test', last_name = 'User' WHERE username = 'mig_norm';
SELECT email_verified_at IS NOT NULL AS verified FROM "user" WHERE username = 'mig_norm';

-- Verified with no email is rejected. Expected: ERROR 23514 new row for relation
-- "user" violates check constraint "user_email_verified_requires_email".
UPDATE "user" SET email_verified_at = now() WHERE username = 'mig_blank';

-- Reset for the rollback check.
UPDATE "user" SET email = 'mixed@example.com', email_verified_at = NULL
WHERE username = 'mig_norm';
```

### 4.6 Rollback and re-apply

Record the row counts (section 3 first query).

Use two interactive psql sessions on the same disposable database from 4.1.
Run this after the reset at the end of 4.5. Session A runs the reverse script.
Session B represents a writer. Set the session names once.

```sql
-- A
SET application_name = 'ww004_rollback';
-- B
SET application_name = 'ww004_writer';
BEGIN;
UPDATE "user" SET email = 'edited-after-004@example.com' WHERE username = 'mig_norm';
-- Leave B's transaction open.
```

Save the exact SQL block from 5.3 to a local file. In A run
`\i /path/to/reverse-004.sql` with `ON_ERROR_STOP` enabled. Its first LOCK waits. In B run the following query until it
returns true, then commit B. This confirms which session holds the lock
without relying on a sleep.

```sql
-- B
SELECT pg_backend_pid() = ANY(pg_blocking_pids(pid)) AS blocking_rollback
FROM pg_stat_activity WHERE application_name = 'ww004_rollback';
COMMIT;
```

A must now report the conflict for mig_norm and stop before any DDL. In A
issue `ROLLBACK;` to release locks after the error. Section 5.1 must return
mig_norm's id, and this check must return one row.

```sql
SELECT 1 FROM information_schema.columns
  WHERE table_name = 'user' AND column_name = 'email_verified_at';
```

Reconcile it with option (b) of section 5.2, restoring the original:

```sql
UPDATE "user" u
SET email = NULLIF(lower(btrim(b.original_email)), '')
FROM user_email_backup_004 b
WHERE b.user_id = u.id AND u.username = 'mig_norm';
```

Run 5.1 again (expected zero rows). In A execute 5.3 **through the end
of the guard DO block** and pause before the first DROP, leaving the
transaction open. Start a real update in B.

```sql
-- B
BEGIN;
UPDATE "user" SET email = 'after-rollback@example.com' WHERE username = 'mig_norm';
```

The UPDATE must wait. In A run the query below until it returns true.
Continue with the rest of 5.3 in A, through COMMIT. B then reports UPDATE 1.
Issue ROLLBACK in B to discard that test update before checking restoration.

```sql
-- A
SELECT pg_backend_pid() = ANY(pg_blocking_pids(pid)) AS blocking_writer
FROM pg_stat_activity WHERE application_name = 'ww004_writer';
```

Verify the restored data and schema:

```sql
-- Expected: 0 rows (originals restored for every user still in the backup).
SELECT b.user_id
FROM user_email_backup_004 b JOIN "user" u ON u.id = b.user_id
WHERE u.email IS DISTINCT FROM b.original_email;

-- Expected: mig_clash_a 'A@x.com', mig_norm '  Mixed@Example.COM ', mig_blank '   '.
SELECT username, '[' || email || ']' FROM "user" WHERE username LIKE 'mig_%' ORDER BY id;

-- Expected: 0 rows each.
SELECT 1 FROM information_schema.columns
  WHERE table_name = 'user' AND column_name = 'email_verified_at';
SELECT 1 FROM pg_indexes WHERE indexname = 'user_email_lower_unique';
SELECT 1 FROM pg_constraint WHERE conrelid = '"user"'::regclass
  AND conname IN ('user_email_normalized', 'user_email_verified_requires_email');
SELECT 1 FROM pg_trigger WHERE tgname = 'user_email_change_clears_verification';
SELECT 1 FROM pg_proc WHERE proname = 'user_email_change_clears_verification';

-- Expected: character varying, 50 (no email longer than 50 characters).
SELECT data_type, character_maximum_length FROM information_schema.columns
WHERE table_name = 'user' AND column_name = 'email';

-- Expected: user, trips and collaborators counts unchanged.
SELECT
  (SELECT count(*) FROM "user")        AS users,
  (SELECT count(*) FROM trips)         AS trips,
  (SELECT count(*) FROM collaborators) AS collaborators;
```

Re-apply 004 with psql. Expected: `COMMIT`, section 3 passes, and the backup
table count is unchanged (existing backup rows are kept, none are added).

## 5. Rollback

004 is forward-only by default. Prefer fixing forward. If a rollback is
needed:

1. Revert the application to the previous release first (for example
   `fly releases` to find it, then redeploy that image). The new code needs
   `email_verified_at`; dropping the column under it breaks the profile
   routes. Also make sure `master` will not redeploy the new code (revert the
   merge on `master`), because any push to `master` deploys.
2. Find conflicts (5.1) and reconcile every one of them explicitly (5.2).
3. Run the reverse script (5.3) with
   `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f <file>`.

Guarantee: after a successful run, every user who still has a row in
`user_email_backup_004` has exactly their original email back. The script
refuses to run while any conflict is unreconciled, so nothing is skipped
silently. The backup table is kept so 004 can be re-applied; drop it
separately under the policy in section 6.

### 5.1 Find conflicts

A conflict is a backed-up user whose email has changed since the migration
(added, edited or removed on My Profile), so it is no longer the normalized
form of the original. Restoring the original would throw that change away.
This lists user ids only, never email values:

```sql
SELECT b.user_id
FROM user_email_backup_004 b
JOIN "user" u ON u.id = b.user_id
WHERE u.email IS DISTINCT FROM NULLIF(lower(btrim(b.original_email)), '')
ORDER BY b.user_id;
```

Backup rows for users that no longer exist are ignored by the script.

### 5.2 Reconcile each conflict explicitly

For every id from 5.1, decide with the account owner (or the person who owns
the rollback) and record the decision, then apply one of:

- (a) Keep the user's current email. Remove that user from the restore by
  deleting their backup row:

  ```sql
  DELETE FROM user_email_backup_004 WHERE user_id = <id>;
  ```

- (b) Restore the original email. Put the normalized original back first, so
  the reverse script restores the exact original:

  ```sql
  UPDATE "user" u
  SET email = NULLIF(lower(btrim(b.original_email)), '')
  FROM user_email_backup_004 b
  WHERE b.user_id = u.id AND u.id = <id>;
  ```

  If this fails with 23505 on `user_email_lower_unique`, another account now
  holds that address; choose (a) for this user, or resolve the other account
  first.

Run 5.1 again. Continue only when it returns 0 rows.

### 5.3 Reverse script

Acquire the user table lock up front. The guard sees changes committed while
it waited, and writers wait until restoration commits or rolls back. Lock the
backup table against writes before reading the restore set as well.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE;

-- Stop if any conflict from 5.1 is unreconciled. Lists user ids only.
DO $$
DECLARE
  conflict_ids text;
BEGIN
  IF to_regclass('user_email_backup_004') IS NULL THEN
    RAISE EXCEPTION 'Rollback of 004 stopped: user_email_backup_004 does not exist, so original emails cannot be restored.';
  END IF;

  LOCK TABLE user_email_backup_004 IN SHARE MODE;

  SELECT '[' || string_agg(b.user_id::text, ', ' ORDER BY b.user_id) || ']'
    INTO conflict_ids
  FROM user_email_backup_004 b
  JOIN "user" u ON u.id = b.user_id
  WHERE u.email IS DISTINCT FROM NULLIF(lower(btrim(b.original_email)), '');

  IF conflict_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Rollback of 004 stopped: these user ids changed their email after the migration: %', conflict_ids
      USING HINT = 'Reconcile each one (docs/user-profile-email.md section 5.2), then re-run. No changes were made.';
  END IF;
END
$$;

DROP TRIGGER IF EXISTS user_email_change_clears_verification ON "user";
DROP FUNCTION IF EXISTS user_email_change_clears_verification();
DROP INDEX IF EXISTS user_email_lower_unique;
ALTER TABLE "user" DROP CONSTRAINT IF EXISTS user_email_verified_requires_email;
ALTER TABLE "user" DROP CONSTRAINT IF EXISTS user_email_normalized;
ALTER TABLE "user" DROP COLUMN IF EXISTS email_verified_at;

-- Restore the original email of every user still in the backup. The guard
-- above proved each current value is the normalized original, so nothing a
-- user changed after the migration is overwritten.
UPDATE "user" u
SET email = b.original_email
FROM user_email_backup_004 b
WHERE b.user_id = u.id;

-- Narrow back to varchar(50) only if every email fits.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "user" WHERE length(email) > 50) THEN
    ALTER TABLE "user" ALTER COLUMN email TYPE varchar(50);
  ELSE
    RAISE NOTICE 'email kept as varchar(254): some emails are longer than 50 characters';
  END IF;
END
$$;

COMMIT;
```

## 6. Backup table policy (`user_email_backup_004`)

- It holds personal data (original email values) and exists only to support
  the rollback above.
- It is not referenced by any application code or API. A test
  (`server/__tests__/user-profile.test.mjs`) fails if any file under `server/`
  or `src/` mentions it.
- Access is revoked from PUBLIC by the migration. Only the owning role can
  read it.
- Keep it for at most 30 days after the prod migration. After confirming no
  rollback is needed, remove it explicitly:

  ```sql
  DROP TABLE user_email_backup_004;
  ```

  Nothing drops it automatically.

- Never copy its contents into logs, exports, tickets or chat.

### 6.1 Legacy `user_email_backup_003`

An earlier profile candidate was numbered 003 and may have left a table named
`user_email_backup_003` on a development database. It holds original emails
from before that candidate normalized them. 004 cannot rebuild those
originals, because by the time 004 runs the emails are already normalized and
004 backs up nothing for them. Its definition was never committed, so inspect
it before relying on it.

As of 2026-12-10 the catalogs of the Neon `wanderwise` (production) and `dev`
branches have no `user_email_backup_003`. If it ever appears on production,
stop and get a decision from the database owner before doing anything else.

Run this on each target **before** 004 is applied there. Never print the
table's email values; every query below returns ids, counts or metadata only.

1. Detect it. Expected: NULL. If NULL, this section does not apply.

   ```sql
   SELECT to_regclass('user_email_backup_003');
   ```

2. Lock it down and inspect its shape without reading any email values. It
   must have `user_id` (integer) and `original_email` (text or varchar). If
   either is missing or has another type, stop and reconcile by hand.

   ```sql
   REVOKE ALL ON TABLE user_email_backup_003 FROM PUBLIC;

   SELECT column_name, data_type
   FROM information_schema.columns
   WHERE table_name = 'user_email_backup_003'
   ORDER BY ordinal_position;

   -- Write these numbers down.
   SELECT
     count(*)                                    AS legacy_rows,
     count(*) FILTER (WHERE u.id IS NOT NULL)    AS for_existing_users,
     count(*) FILTER (WHERE u.id IS NULL)        AS for_deleted_users
   FROM user_email_backup_003 l
   LEFT JOIN "user" u ON u.id = l.user_id;
   ```

3. Carry the originals into `user_email_backup_004` in one transaction. Do
   this before 004, so that 004's own backup step (`ON CONFLICT DO NOTHING`)
   keeps the older legacy original for these users. The table definition is
   the same as in 004, so 004's `CREATE TABLE IF NOT EXISTS` then does nothing.
   Rows for users who no longer exist are not carried over.

   ```sql
   BEGIN;
   CREATE TABLE IF NOT EXISTS user_email_backup_004 (
     user_id        integer     PRIMARY KEY,
     original_email text        NOT NULL,
     backed_up_at   timestamptz NOT NULL DEFAULT now()
   );
   REVOKE ALL ON TABLE user_email_backup_004 FROM PUBLIC;

   INSERT INTO user_email_backup_004 (user_id, original_email)
   SELECT l.user_id, l.original_email
   FROM user_email_backup_003 l
   JOIN "user" u ON u.id = l.user_id
   WHERE l.original_email IS NOT NULL
   ON CONFLICT (user_id) DO NOTHING;
   COMMIT;
   ```

4. Verify the carry-over. Expected: 0. Any other number means a row was not
   carried over (for example a NULL original, or an earlier 004 row for the
   same user); resolve each one by hand before continuing.

   ```sql
   SELECT count(*) AS not_carried_over
   FROM user_email_backup_003 l
   JOIN "user" u ON u.id = l.user_id
   LEFT JOIN user_email_backup_004 b
     ON b.user_id = l.user_id AND b.original_email = l.original_email
   WHERE b.user_id IS NULL;
   ```

5. Apply 004 and run section 3. The earlier candidate may already have created
   `email_verified_at`, the CHECK rules, the index or the trigger under the
   same names; 004 skips anything that exists. Compare each definition in
   section 3 with its expected text exactly. If one differs, stop: drop that
   object and re-run 004, or reconcile by hand. The backup count in section 3
   is the carried-over count plus whatever 004 adds, not `to_normalize`.

6. Users who changed their email since the earlier candidate show up in the
   5.1 conflict query like any other conflict and are reconciled with 5.2.

7. Retention. Once step 4 returns 0, the legacy table is a second copy of the
   same personal data. Drop it in the same change window and record the date.
   The carried-over rows then follow the `user_email_backup_004` policy above
   (at most 30 days).

   ```sql
   DROP TABLE user_email_backup_003;
   ```

   If step 4 cannot reach 0, keep the legacy table (with PUBLIC access revoked)
   until it is resolved, and drop it no later than `user_email_backup_004`.

## 7. Security policy

- Unverified emails are never used for login, account lookup or recovery.
  Login stays username and password only.
- After 004 every existing email is unverified (`email_verified_at` is NULL).
  Nothing in this milestone sets `email_verified_at`.
- Any future verification flow must set `email_verified_at` in its own
  statement, conditioned on the email still matching the address the token
  was issued for, for example
  `UPDATE "user" SET email_verified_at = now() WHERE id = $1 AND email = $2`.
  The trigger clears any timestamp written in the same statement that changes
  the email, and the profile email route clears it whenever the email changes.
- Enumeration tradeoff: registration returns an explicit `409 EMAIL_TAKEN`
  when an email is already registered, which lets someone check whether an
  address has an account. This is accepted for this milestone. Any future
  unauthenticated password-recovery or email-lookup endpoint must give the
  same response whether or not the account exists.
- Changing the email requires the current password. Attempts are limited to 5
  per user per 15 minutes in memory (per server process); a wrong password
  returns 403 without logging the user out.
- Logs contain only pg error codes and constraint names, never email values,
  passwords, hashes or pg detail text.

## 8. Mounted profile checks

Use two synthetic accounts on a local development instance with 004 already
applied. Use separate tabs in the same browser profile so they share the
session cookie. The network panel should preserve requests across navigation.

1. Sign in as A, open My Profile, and enter distinct unsaved first name, last
   name, email and password values. Leave that tab on the profile.
2. In the second tab sign out and sign in as B. In A's still-mounted tab block
   the exact URL `/api/user/profile` using the browser's request blocking tool.
   In the Vite development console run
   `(await import('/src/redux/store.js')).default.dispatch({type: 'FETCH_USER'})`.
   Verify the username changes to B, a fresh profile GET occurs, and all four
   inputs are empty and disabled while B's load fails. The saved address shows
   “Unavailable”. Unblock the URL and dispatch `FETCH_PROFILE` the same way.
   Only B's names and email should appear. The password stays empty.
3. Enter another draft and log out. Return to the profile using browser Back.
   The route requires authentication. On signing in again, the form loads
   the current account with an empty password.
4. With a development HTTP breakpoint holding an email PUT response, navigate
   away **within the app** and reopen My Profile. Allow the profile GET to
   complete. The email save and removal controls stay disabled, and the name
   form is available. Release the response. The email form becomes available,
   and the network panel shows only one email PUT. Repeat for a name PUT.

5. Repeat the two-tab account change, this time leaving requests unblocked
   and submitting A's unsaved name from the stale tab. Expect one PUT with A's
   expected ID and a 412 response, followed by a session GET and B's profile
   GET. Confirm neither account's name changed. Repeat with the email form
   using synthetic credentials. Verify that B's email is intact and A's
   drafts and password are discarded.
6. Hold A's email removal response, navigate away and return to the profile.
   Release it while the form is mounted. The polite announcement should read
   “Your email was removed.” Repeat with a delayed name save while switching
   from A to B and back to A. When the old write settles, verify a new profile
   GET completes before editing is enabled and the displayed values match a
   fresh server read.
