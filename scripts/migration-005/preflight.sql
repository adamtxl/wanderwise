-- Migration 005: read-only preflight. Run through migrate-005.sh, which
-- passes -v app_role=<the application's effective role>.
--
-- Everything runs in a READ ONLY transaction that is rolled back. The checks
-- are evaluated in one DO block that raises an exception if any check fails
-- (or cannot be evaluated), so psql exits non-zero: a failed preflight can
-- never look like a passed one. The last line of a passing run is
-- "NOTICE:  ALL PREFLIGHT CHECKS PASSED".
\set ON_ERROR_STOP 1
\if :{?app_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'preflight: -v app_role=<role> is required'; END $$;
\endif

BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SELECT set_config('ww005.app_role', :'app_role', true) IS NOT NULL AS app_role_set \gset

\echo '== IDENTITY'
SELECT current_database() AS database, current_user AS migration_role, session_user,
       :'app_role' AS application_role, current_setting('server_version') AS server_version,
       now() AS checked_at;

\echo '== ROLES CONNECTED NOW (supplementary: the application role appears while a machine is awake)'
SELECT usename AS role, coalesce(nullif(application_name, ''), '-') AS application, state, count(*)
FROM pg_stat_activity
WHERE datname = current_database() AND pid <> pg_backend_pid()
GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

\echo '== LOCKS CURRENTLY HELD ON "user"'
SELECT l.pid, l.mode, l.granted FROM pg_locks l WHERE l.relation = to_regclass('"user"');

-- Supplementary (check 10 decides): every other non-superuser, non-predefined
-- role that can UPDATE "user".email, and what it inherits. Role names only.
\echo '== OTHER ROLES THAT CAN UPDATE "user".email (check 10 decides whether each can run the 005 trigger)'
SELECT x.rolname AS role, x.rolcanlogin AS can_login,
       pg_has_role(x.oid, current_user, 'USAGE') AS inherits_migration_role,
       coalesce(pg_has_role(x.oid, to_regrole('pg_read_all_data'), 'USAGE'), false) AS inherits_read_all_data,
       coalesce(pg_has_role(x.oid, to_regrole('pg_write_all_data'), 'USAGE'), false) AS inherits_write_all_data
FROM pg_roles x
WHERE x.rolname <> current_user AND NOT x.rolsuper AND x.rolname NOT LIKE 'pg\_%'
  AND to_regclass('"user"') IS NOT NULL
  AND has_column_privilege(x.oid, to_regclass('"user"'), 'email', 'UPDATE')
ORDER BY 1;

\echo '== CHECKS'
DO $checks$
DECLARE
  app_role text := current_setting('ww005.app_role');
  r record;
  failed int := 0;
BEGIN
  FOR r IN
    -- Check 10 (F44). The 005 trigger runs
    --   DELETE FROM email_verification_tokens WHERE user_id = NEW.id
    -- as the role that updates "user".email, so every such role needs USAGE
    -- on the table's schema, DELETE on the table and SELECT on user_id.
    -- Superusers and predefined pg_* roles are excluded, as before; the
    -- migration role becomes the tables' owner. For every other role:
    -- - 005 present (re-run): its actual privileges on the table decide.
    -- - 005 absent: it must be certain to hold them on a table the migration
    --   role is about to create in current_schema(). Only two sources are
    --   accepted, each as inherited privileges (pg_has_role ... 'USAGE'):
    --   membership in the migration role (owner privileges), or BOTH
    --   pg_read_all_data (SELECT) and pg_write_all_data (DELETE).
    -- Not logging in exempts nothing. Anything else, including a NULL
    -- (unknown) answer, fails: ok IS NOT TRUE.
    WITH s AS (
      SELECT to_regclass('"user"') AS user_table,
             to_regclass('email_verification_tokens') AS tokens,
             to_regclass('email_verification_requests') AS requests,
             (SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification' AND NOT tgisinternal) AS t004,
             (SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification_tokens' AND NOT tgisinternal) AS t005,
             EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'email_verification_tokens_clear_on_email_change') AS f005
    ),
    updaters AS (
      SELECT x.rolname,
             CASE WHEN s.tokens IS NOT NULL THEN
                    has_schema_privilege(x.oid, (SELECT c.relnamespace FROM pg_class c WHERE c.oid = s.tokens), 'USAGE')
                    AND has_table_privilege(x.oid, s.tokens, 'DELETE')
                    AND has_column_privilege(x.oid, s.tokens, 'user_id', 'SELECT')
                  ELSE
                    has_schema_privilege(x.oid, current_schema(), 'USAGE')
                    AND (pg_has_role(x.oid, current_user, 'USAGE')
                         OR (pg_has_role(x.oid, to_regrole('pg_read_all_data'), 'USAGE')
                             AND pg_has_role(x.oid, to_regrole('pg_write_all_data'), 'USAGE')))
             END AS ok
      FROM s, pg_roles x
      WHERE s.user_table IS NOT NULL AND x.rolname <> current_user AND NOT x.rolsuper
        AND x.rolname NOT LIKE 'pg\_%'
        AND has_column_privilege(x.oid, s.user_table, 'email', 'UPDATE')
    )
    SELECT * FROM (
      SELECT 1 AS n, 'application role was given' AS name, app_role <> '' AS pass, NULL::text AS detail FROM s
      UNION ALL
      SELECT 2, 'migration role equals the application''s effective role',
             current_user = app_role AND session_user = current_user,
             format('migration=%s session=%s application=%s', current_user, session_user, app_role) FROM s
      UNION ALL
      SELECT 3, 'server is PostgreSQL 11 or later', current_setting('server_version_num')::int >= 110000,
             current_setting('server_version') FROM s
      UNION ALL
      SELECT 4, 'table "user" exists', user_table IS NOT NULL, NULL FROM s
      UNION ALL
      SELECT 5, 'migration role owns "user"',
             (SELECT pg_get_userbyid(relowner) = current_user FROM pg_class WHERE oid = user_table),
             (SELECT 'owner=' || pg_get_userbyid(relowner) FROM pg_class WHERE oid = user_table) FROM s
      UNION ALL
      SELECT 6, 'migration role can CREATE in schema public', has_schema_privilege('public', 'CREATE'), NULL FROM s
      UNION ALL
      SELECT 7, '004 applied: "user".email_verified_at exists',
             EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = user_table
                     AND attname = 'email_verified_at' AND NOT attisdropped), NULL FROM s
      UNION ALL
      SELECT 8, '004 trigger user_email_change_clears_verification exists and is enabled',
             t004 IN ('O', 'A'), 'tgenabled=' || coalesce(t004::text, 'missing') FROM s
      UNION ALL
      SELECT 9, '005 objects are all absent (first run) or all present and enabled (re-run)',
             (tokens IS NULL AND requests IS NULL AND t005 IS NULL AND NOT f005)
               OR (tokens IS NOT NULL AND requests IS NOT NULL AND t005 IN ('O', 'A') AND f005),
             format('tokens=%s requests=%s trigger=%s function=%s',
                    coalesce(tokens::text, 'absent'), coalesce(requests::text, 'absent'),
                    coalesce(t005::text, 'absent'), CASE WHEN f005 THEN 'present' ELSE 'absent' END) FROM s
      UNION ALL
      SELECT 10, 'every other non-superuser role that can UPDATE "user".email can run the 005 trigger (schema USAGE, DELETE and SELECT user_id on email_verification_tokens)',
             user_table IS NOT NULL AND NOT EXISTS (SELECT 1 FROM updaters u WHERE u.ok IS NOT TRUE),
             'cannot run the 005 trigger: '
               || coalesce((SELECT string_agg(u.rolname, ',' ORDER BY u.rolname) FROM updaters u WHERE u.ok IS NOT TRUE),
                           CASE WHEN user_table IS NULL THEN 'unknown ("user" missing)' ELSE '-' END) FROM s
      UNION ALL
      SELECT 11, 'no other transaction older than 30 seconds',
             NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                         AND pid <> pg_backend_pid() AND xact_start < now() - interval '30 seconds'),
             (SELECT string_agg(pid || ':' || usename || ':' || coalesce(state, '?'), ',') FROM pg_stat_activity
               WHERE datname = current_database() AND pid <> pg_backend_pid()
                 AND xact_start < now() - interval '30 seconds') FROM s
    ) checks ORDER BY n
  LOOP
    IF r.pass IS TRUE THEN
      RAISE NOTICE 'PASS %. %', r.n, r.name;
    ELSE
      failed := failed + 1;
      RAISE NOTICE 'FAIL %. % (%)', r.n, r.name, coalesce(r.detail, 'not satisfied');
    END IF;
  END LOOP;
  IF failed > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT FAILED: % check(s) failed. Nothing was changed.', failed;
  END IF;
  RAISE NOTICE 'ALL PREFLIGHT CHECKS PASSED';
END
$checks$;

\echo '== BASELINE'
\pset format unaligned
\pset tuples_only on
SELECT 'BASELINE|users=' || (SELECT count(*) FROM "user")
    || '|with_email=' || (SELECT count(*) FROM "user" WHERE email IS NOT NULL)
    || '|verified=' || (SELECT count(*) FROM "user" WHERE email_verified_at IS NOT NULL)
    || '|trips=' || (SELECT count(*) FROM trips)
    || '|collaborators=' || (SELECT count(*) FROM collaborators)
    || '|user_email_digest=' || (SELECT md5(coalesce(string_agg(id || ':' || coalesce(email, '') || ':'
                                   || coalesce(email_verified_at::text, ''), '|' ORDER BY id), '')) FROM "user");
\pset tuples_only off
\pset format aligned

ROLLBACK;
