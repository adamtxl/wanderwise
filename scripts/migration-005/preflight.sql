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

\echo '== CHECKS'
DO $checks$
DECLARE
  app_role text := current_setting('ww005.app_role');
  r record;
  failed int := 0;
BEGIN
  FOR r IN
    WITH s AS (
      SELECT to_regclass('"user"') AS user_table,
             to_regclass('email_verification_tokens') AS tokens,
             to_regclass('email_verification_requests') AS requests,
             (SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification' AND NOT tgisinternal) AS t004,
             (SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification_tokens' AND NOT tgisinternal) AS t005,
             EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'email_verification_tokens_clear_on_email_change') AS f005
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
      SELECT 10, 'no other non-superuser role can UPDATE "user".email (the 005 trigger would need its own grant)',
             NOT EXISTS (SELECT 1 FROM pg_roles x WHERE x.rolname <> current_user AND NOT x.rolsuper
                         AND x.rolname NOT LIKE 'pg\_%'
                         AND has_column_privilege(x.oid, user_table, 'email', 'UPDATE')),
             (SELECT string_agg(x.rolname, ',') FROM pg_roles x WHERE x.rolname <> current_user AND NOT x.rolsuper
                AND x.rolname NOT LIKE 'pg\_%'
                AND has_column_privilege(x.oid, user_table, 'email', 'UPDATE')) FROM s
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
