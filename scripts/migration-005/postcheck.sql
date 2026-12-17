-- Migration 005: read-only post-migration validation. Run through
-- migrate-005.sh with -v app_role=<role> and -v expect=applied|rolledback.
--
-- Any other expect value (or none) is an error. Checks are evaluated in one DO
-- block that raises an exception if any check fails or cannot be evaluated,
-- so psql exits non-zero. The last line of a passing run is
-- "NOTICE:  ALL POSTCHECK CHECKS PASSED (expect=...)".
\set ON_ERROR_STOP 1
\if :{?app_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'postcheck: -v app_role=<role> is required'; END $$;
\endif
\if :{?expect}
\else
  DO $$ BEGIN RAISE EXCEPTION 'postcheck: -v expect=applied or -v expect=rolledback is required'; END $$;
\endif

BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SELECT set_config('ww005.app_role', :'app_role', true) IS NOT NULL AS app_role_set,
       set_config('ww005.expect', :'expect', true) IS NOT NULL AS expect_set \gset
DO $$
BEGIN
  IF current_setting('ww005.expect') NOT IN ('applied', 'rolledback') THEN
    RAISE EXCEPTION 'postcheck: expect must be exactly applied or rolledback, got %',
      quote_literal(current_setting('ww005.expect'));
  END IF;
END
$$;

\echo '== CHECKS'
DO $checks$
DECLARE
  app_role text := current_setting('ww005.app_role');
  want boolean := current_setting('ww005.expect') = 'applied';
  r record;
  failed int := 0;
  n int := 0;
BEGIN
  FOR r IN
    WITH s AS (
      SELECT to_regclass('email_verification_tokens') AS tokens,
             to_regclass('email_verification_requests') AS requests,
             to_regclass('email_verification_requests_id_seq') AS seq,
             (SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification' AND NOT tgisinternal) AS t004,
             (SELECT count(*) FROM pg_trigger WHERE tgname = 'user_email_change_clears_verification_tokens'
                AND NOT tgisinternal) AS t005_count,
             (SELECT tgenabled FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification_tokens' AND NOT tgisinternal) AS t005,
             (SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = to_regclass('"user"')
                AND tgname = 'user_email_change_clears_verification_tokens' AND NOT tgisinternal) AS t005_def,
             EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'email_verification_tokens_clear_on_email_change') AS f005
    )
    -- Checks for both states.
    SELECT 'connected as the application role' AS name,
           current_user = app_role AND session_user = current_user AS pass,
           format('migration=%s application=%s', current_user, app_role) AS detail, true AS applies FROM s
    UNION ALL SELECT '004 trigger exists and is enabled', t004 IN ('O', 'A'),
           'tgenabled=' || coalesce(t004::text, 'missing'), true FROM s
    UNION ALL SELECT '004 CHECK rules unchanged',
           (SELECT string_agg(conname, ',' ORDER BY conname) FROM pg_constraint
             WHERE conrelid = to_regclass('"user"') AND contype = 'c')
             = 'user_email_normalized,user_email_verified_requires_email', NULL, true FROM s
    UNION ALL SELECT 'user_email_lower_unique index present',
           EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'user_email_lower_unique'), NULL, true FROM s
    -- Rolled back.
    UNION ALL SELECT 'all four 005 objects absent',
           tokens IS NULL AND requests IS NULL AND t005_count = 0 AND NOT f005,
           format('tokens=%s requests=%s triggers=%s function=%s', coalesce(tokens::text, 'absent'),
                  coalesce(requests::text, 'absent'), t005_count, f005), NOT want FROM s
    -- Applied.
    UNION ALL SELECT 'both 005 tables and the sequence exist',
           tokens IS NOT NULL AND requests IS NOT NULL AND seq IS NOT NULL, NULL, want FROM s
    UNION ALL SELECT '005 function exists', f005, NULL, want FROM s
    UNION ALL SELECT '005 trigger exists exactly once and is enabled', t005_count = 1 AND t005 IN ('O', 'A'),
           format('count=%s tgenabled=%s', t005_count, coalesce(t005::text, 'missing')), want FROM s
    UNION ALL SELECT '005 trigger is AFTER UPDATE OF email, only when the email changes',
           t005_def LIKE '%AFTER UPDATE OF email ON public."user" FOR EACH ROW WHEN (%old.email%IS DISTINCT FROM%new.email%)) EXECUTE FUNCTION email_verification_tokens_clear_on_email_change()',
           t005_def, want FROM s
    UNION ALL SELECT '005 tables and sequence owned by the application role',
           (SELECT bool_and(pg_get_userbyid(c.relowner) = app_role) AND count(*) = 3 FROM pg_class c
             WHERE c.oid IN (tokens, requests, seq)),
           (SELECT string_agg(c.relname || '=' || pg_get_userbyid(c.relowner), ', ') FROM pg_class c
             WHERE c.oid IN (tokens, requests, seq)), want FROM s
    UNION ALL SELECT 'PUBLIC has no privileges on the 005 tables or sequence',
           (SELECT count(*) = 0 FROM pg_class c,
                   aclexplode(coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))) a
             WHERE c.oid IN (tokens, requests, seq) AND a.grantee = 0), NULL, want FROM s
    UNION ALL SELECT 'application role can SELECT/INSERT/UPDATE/DELETE both tables and use the sequence',
           CASE WHEN tokens IS NULL OR requests IS NULL OR seq IS NULL THEN false ELSE
             has_table_privilege(app_role, tokens, 'SELECT,INSERT,UPDATE,DELETE')
             AND has_table_privilege(app_role, requests, 'SELECT,INSERT,UPDATE,DELETE')
             AND has_sequence_privilege(app_role, seq, 'USAGE') END, NULL, want FROM s
    -- F44: the actual counterpart of preflight check 10. The 005 trigger runs
    -- as the role updating "user".email; every other non-superuser,
    -- non-predefined role that can do so must hold schema USAGE, DELETE and
    -- SELECT user_id on the tokens table. A NULL (unknown) answer fails.
    UNION ALL SELECT 'every other non-superuser role that can UPDATE "user".email can run the 005 trigger',
           CASE WHEN tokens IS NULL OR to_regclass('"user"') IS NULL THEN false ELSE
             NOT EXISTS (SELECT 1 FROM pg_roles x
                          WHERE x.rolname <> current_user AND NOT x.rolsuper AND x.rolname NOT LIKE 'pg\_%'
                            AND has_column_privilege(x.oid, to_regclass('"user"'), 'email', 'UPDATE')
                            AND (has_schema_privilege(x.oid, (SELECT c.relnamespace FROM pg_class c WHERE c.oid = tokens), 'USAGE')
                                 AND has_table_privilege(x.oid, tokens, 'DELETE')
                                 AND has_column_privilege(x.oid, tokens, 'user_id', 'SELECT')) IS NOT TRUE) END,
           CASE WHEN tokens IS NOT NULL AND to_regclass('"user"') IS NOT NULL THEN
             'cannot run the 005 trigger: ' || coalesce((SELECT string_agg(x.rolname, ',' ORDER BY x.rolname) FROM pg_roles x
                          WHERE x.rolname <> current_user AND NOT x.rolsuper AND x.rolname NOT LIKE 'pg\_%'
                            AND has_column_privilege(x.oid, to_regclass('"user"'), 'email', 'UPDATE')
                            AND (has_schema_privilege(x.oid, (SELECT c.relnamespace FROM pg_class c WHERE c.oid = tokens), 'USAGE')
                                 AND has_table_privilege(x.oid, tokens, 'DELETE')
                                 AND has_column_privilege(x.oid, tokens, 'user_id', 'SELECT')) IS NOT TRUE), '-') END,
           want FROM s
    UNION ALL SELECT 'expected constraints present',
           (SELECT string_agg(conname, ',' ORDER BY conname) FROM pg_constraint WHERE conrelid IN (tokens, requests))
             = 'email_verification_requests_pkey,email_verification_requests_user_id_fkey,email_verification_tokens_expiry,email_verification_tokens_hash_length,email_verification_tokens_pkey,email_verification_tokens_user_id_fkey',
           (SELECT string_agg(conname, ',' ORDER BY conname) FROM pg_constraint WHERE conrelid IN (tokens, requests)),
           want FROM s
    UNION ALL SELECT 'both foreign keys reference "user" and cascade on delete',
           (SELECT count(*) = 2 FROM pg_constraint WHERE conrelid IN (tokens, requests) AND contype = 'f'
              AND confdeltype = 'c' AND confrelid = to_regclass('"user"')), NULL, want FROM s
    UNION ALL SELECT 'expected indexes present',
           (SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes
             WHERE tablename IN ('email_verification_tokens', 'email_verification_requests'))
             = 'email_verification_requests_pkey,email_verification_requests_requested_at_idx,email_verification_requests_user_id_requested_at_idx,email_verification_tokens_expires_at_idx,email_verification_tokens_pkey,email_verification_tokens_token_hash_key',
           NULL, want FROM s
  LOOP
    CONTINUE WHEN NOT r.applies;
    n := n + 1;
    IF r.pass IS TRUE THEN
      RAISE NOTICE 'PASS %. %', n, r.name;
    ELSE
      failed := failed + 1;
      RAISE NOTICE 'FAIL %. % (%)', n, r.name, coalesce(r.detail, 'not satisfied');
    END IF;
  END LOOP;
  IF failed > 0 THEN
    RAISE EXCEPTION 'POSTCHECK FAILED: % check(s) failed (expect=%)', failed, current_setting('ww005.expect');
  END IF;
  RAISE NOTICE 'ALL POSTCHECK CHECKS PASSED (expect=%)', current_setting('ww005.expect');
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
