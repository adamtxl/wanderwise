-- 004: user profile email.
--
-- Normalizes stored emails (trimmed, lowercase, blank -> NULL), widens the
-- column to varchar(254), adds email_verified_at (every existing account is
-- unverified), CHECK rules, a case-insensitive unique index and a trigger that
-- clears email_verified_at whenever email changes.
--
-- Apply with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/004_user_email_profile.sql
-- See docs/user-profile-email.md for the preflight, deployment order,
-- verification queries and rollback script.
--
-- Safe to re-run. Never deletes, merges or reassigns emails and never touches
-- password, username, trips, collaborators or packing data. Original values
-- changed by normalization are copied to user_email_backup_004 first.

BEGIN;

-- Block concurrent writes to "user" so the preflight result stays true until
-- the unique index exists.
LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE;

-- (a) Preflight guard: stop if two or more non-blank emails are equal after
-- normalization. Only user ids are reported, never the email values.
DO $$
DECLARE
  clash_ids text;
BEGIN
  SELECT string_agg(ids, '; ')
    INTO clash_ids
  FROM (
    SELECT '[' || string_agg(id::text, ', ' ORDER BY id) || ']' AS ids
    FROM "user"
    WHERE email IS NOT NULL
      AND btrim(email) <> ''
    GROUP BY lower(btrim(email))
    HAVING count(*) > 1
  ) AS clashes;

  IF clash_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 004 stopped: these user ids share an email after lower(btrim(email)): %', clash_ids
      USING HINT = 'Resolve the clashing accounts by hand, then re-run 004. No changes were made.';
  END IF;
END
$$;

-- (b) Back up every email that normalization will change. Rows already backed
-- up (from an earlier run) are skipped so the first original is kept.
CREATE TABLE IF NOT EXISTS user_email_backup_004 (
  user_id        integer     PRIMARY KEY,
  original_email text        NOT NULL,
  backed_up_at   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO user_email_backup_004 (user_id, original_email)
SELECT id, email
FROM "user"
WHERE email IS NOT NULL
  AND email IS DISTINCT FROM NULLIF(lower(btrim(email)), '')
ON CONFLICT (user_id) DO NOTHING;

REVOKE ALL ON TABLE user_email_backup_004 FROM PUBLIC;

COMMENT ON TABLE user_email_backup_004 IS
  'Personal data: original email values changed by migration 004. Must not be used by the application. Drop with DROP TABLE user_email_backup_004 after verification, at most 30 days after the prod migration (docs/user-profile-email.md).';

-- (c) Widen the column.
ALTER TABLE "user" ALTER COLUMN email TYPE varchar(254);

-- (d) Normalize: blank -> NULL, everything else -> lower(btrim(email)).
-- Only rows that actually change are updated, so a re-run touches nothing.
UPDATE "user"
SET email = NULLIF(lower(btrim(email)), '')
WHERE email IS NOT NULL
  AND email IS DISTINCT FROM NULLIF(lower(btrim(email)), '');

-- (e) Verification timestamp. No default: every existing account is unverified.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS email_verified_at timestamptz NULL;

-- (f) CHECK rules, each added only if missing.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"user"'::regclass AND conname = 'user_email_normalized'
  ) THEN
    ALTER TABLE "user" ADD CONSTRAINT user_email_normalized
      CHECK (email IS NULL OR (email = lower(btrim(email)) AND email <> ''));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"user"'::regclass AND conname = 'user_email_verified_requires_email'
  ) THEN
    ALTER TABLE "user" ADD CONSTRAINT user_email_verified_requires_email
      CHECK (email_verified_at IS NULL OR email IS NOT NULL);
  END IF;
END
$$;

-- (g) Case-insensitive uniqueness. The database decides duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS user_email_lower_unique
  ON "user" (lower(email))
  WHERE email IS NOT NULL;

-- (h) Any UPDATE that changes email clears email_verified_at, even if the same
-- statement assigned a value to it. Otherwise email_verified_at is left as the
-- statement set it.
CREATE OR REPLACE FUNCTION user_email_change_clears_verification()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    NEW.email_verified_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_email_change_clears_verification ON "user";

CREATE TRIGGER user_email_change_clears_verification
  BEFORE UPDATE ON "user"
  FOR EACH ROW
  EXECUTE FUNCTION user_email_change_clears_verification();

COMMIT;
