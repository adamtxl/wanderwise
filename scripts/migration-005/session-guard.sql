-- Migration 005: session guard, run by migrate-005.sh in the same psql session
-- immediately before the migration or rollback file.
--
-- Sets bounded timeouts for the session (they stay in force for the file that
-- follows), refuses unless the connection is the application's role, and with
-- -v check_004=1 refuses unless the 004 trigger exists and is enabled.
--
-- Identifies the migration session in a way nothing else can override: it
-- takes the migration-005 advisory lock (5005005005) for the whole session
-- and refuses if another session holds it. reconcile.sql refuses while the
-- lock is held, so reconcile can never decide while this session can still
-- commit. It also sets application_name to -v session_name (for operators
-- reading pg_stat_activity). Changes no data.
\set ON_ERROR_STOP 1
\if :{?app_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'session guard: -v app_role=<role> is required'; END $$;
\endif
\if :{?session_name}
\else
  DO $$ BEGIN RAISE EXCEPTION 'session guard: -v session_name=<ww-migration-005-step> is required'; END $$;
\endif

SET lock_timeout = '5s';
SET statement_timeout = '60s';
SELECT set_config('ww005.app_role', :'app_role', false) IS NOT NULL AS app_role_set \gset
SELECT set_config('application_name', :'session_name', false) IS NOT NULL AS session_name_set \gset

DO $$
BEGIN
  IF current_setting('application_name') !~ '^ww-migration-005-(apply|rollback)$' THEN
    RAISE EXCEPTION 'refusing: unexpected migration session name %', current_setting('application_name');
  END IF;
  IF NOT pg_try_advisory_lock(5005005005) THEN
    RAISE EXCEPTION 'refusing: another migration-005 session holds the migration lock';
  END IF;
END
$$;

DO $$
BEGIN
  IF current_setting('ww005.app_role') = ''
     OR current_user <> current_setting('ww005.app_role')
     OR session_user <> current_user THEN
    RAISE EXCEPTION 'refusing: connected as % (session %), application role is %',
      current_user, session_user, quote_literal(current_setting('ww005.app_role'));
  END IF;
END
$$;

\if :{?check_004}
DO $$
BEGIN
  IF coalesce((SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                 AND tgname = 'user_email_change_clears_verification' AND NOT tgisinternal), 'missing')
       NOT IN ('O', 'A') THEN
    RAISE EXCEPTION 'refusing: the 004 trigger user_email_change_clears_verification is missing or disabled';
  END IF;
END
$$;
\endif

SELECT current_user AS role, current_setting('lock_timeout') AS lock_timeout,
       current_setting('statement_timeout') AS statement_timeout;
