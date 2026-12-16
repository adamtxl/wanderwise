-- 005: email verification tokens and request history (WW-02B.2).
--
-- Creates email_verification_tokens (one hash-only token per user),
-- email_verification_requests (per-account rate-limit history) and a trigger
-- that deletes a user's outstanding token whenever their email changes.
--
-- Apply with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/005_email_verification.sql
-- Only on a database where the separately authorized procedure in
-- docs/email-verification.md allows it. Rollback script:
-- migrations/005_email_verification.rollback.sql (never applied automatically).
--
-- One transaction, safe to re-run. Requires migration 004. Never touches
-- user, trip, collaborator or profile data, the 004 trigger, its CHECK rules
-- or its index, and does not change what email_verified_at means.

BEGIN;

-- (a) Preflight: stop with a clear error, before any change, if 004 is
-- missing.
DO $$
DECLARE
  user_table regclass := to_regclass('"user"');
BEGIN
  IF user_table IS NULL THEN
    RAISE EXCEPTION 'Migration 005 stopped: table "user" not found. No changes were made.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = user_table
      AND attname = 'email_verified_at'
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'Migration 005 stopped: migration 004 is missing (no "user".email_verified_at column). No changes were made.'
      USING HINT = 'Apply migrations/004_user_email_profile.sql first, then re-run 005.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = user_table
      AND tgname = 'user_email_change_clears_verification'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Migration 005 stopped: migration 004 is missing (no user_email_change_clears_verification trigger). No changes were made.'
      USING HINT = 'Apply migrations/004_user_email_profile.sql first, then re-run 005.';
  END IF;
END
$$;

-- (b) One outstanding token per user. Only the SHA-256 of the token is
-- stored; the raw token is never stored anywhere.
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  user_id    integer      PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  token_hash bytea        NOT NULL
    CONSTRAINT email_verification_tokens_hash_length CHECK (octet_length(token_hash) = 32),
  email      varchar(254) NOT NULL,
  created_at timestamptz  NOT NULL DEFAULT now(),
  expires_at timestamptz  NOT NULL,
  CONSTRAINT email_verification_tokens_expiry
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 minutes')
);

CREATE UNIQUE INDEX IF NOT EXISTS email_verification_tokens_token_hash_key
  ON email_verification_tokens (token_hash);

CREATE INDEX IF NOT EXISTS email_verification_tokens_expires_at_idx
  ON email_verification_tokens (expires_at);

-- (c) Request history for the per-account limits (one per 60 seconds, five
-- per hour). Rows older than an hour are no longer counted and are deleted by
-- the issuing request and the bounded sweep.
CREATE TABLE IF NOT EXISTS email_verification_requests (
  id           bigserial   PRIMARY KEY,
  user_id      integer     NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS email_verification_requests_user_id_requested_at_idx
  ON email_verification_requests (user_id, requested_at);

CREATE INDEX IF NOT EXISTS email_verification_requests_requested_at_idx
  ON email_verification_requests (requested_at);

-- (d) Any UPDATE that changes email deletes that user's outstanding token, so
-- a token can never verify an address it was not issued for. Runs after the
-- 004 trigger has already cleared email_verified_at.
CREATE OR REPLACE FUNCTION email_verification_tokens_clear_on_email_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM email_verification_tokens WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = to_regclass('"user"')
      AND tgname = 'user_email_change_clears_verification_tokens'
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER user_email_change_clears_verification_tokens
      AFTER UPDATE OF email ON "user"
      FOR EACH ROW
      WHEN (OLD.email IS DISTINCT FROM NEW.email)
      EXECUTE FUNCTION email_verification_tokens_clear_on_email_change();
  END IF;
END
$$;

-- (e) No access for PUBLIC. The application role owns or is granted access
-- separately.
REVOKE ALL ON TABLE email_verification_tokens FROM PUBLIC;
REVOKE ALL ON TABLE email_verification_requests FROM PUBLIC;
REVOKE ALL ON SEQUENCE email_verification_requests_id_seq FROM PUBLIC;

COMMIT;
