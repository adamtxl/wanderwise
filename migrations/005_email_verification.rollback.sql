-- Rollback for 005_email_verification.sql. Never applied automatically.
--
-- Run only through the recovery procedure in docs/email-verification.md,
-- with EMAIL_VERIFICATION_ENABLED off:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/005_email_verification.rollback.sql
--
-- Drops only the 005 trigger, its function and the two 005 tables (losing
-- outstanding tokens and the request history, nothing else). Leaves "user",
-- email_verified_at, the 004 trigger, CHECK rules and index, and every other
-- table untouched. No CASCADE, so an unexpected dependency stops the script
-- instead of being dropped with it.

BEGIN;

DROP TRIGGER IF EXISTS user_email_change_clears_verification_tokens ON "user";
DROP FUNCTION IF EXISTS email_verification_tokens_clear_on_email_change();
DROP TABLE IF EXISTS email_verification_tokens;
DROP TABLE IF EXISTS email_verification_requests;

COMMIT;
