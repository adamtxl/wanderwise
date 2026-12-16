-- Migration 005: read-only reconciliation guard. Run by migrate-005.sh
-- reconcile before it classifies the 005 state with postcheck.sql.
--
-- After a lost connection the server may still be finishing the earlier
-- apply or rollback (or waiting for a lock). Classifying the state while that
-- session exists could report "absent" and then see it commit. So this takes
-- the migration-005 advisory lock (5005005005) for the rest of the session,
-- and refuses if any other session holds it: every apply and rollback session
-- holds it from its session guard until it ends, whatever its
-- application_name. The classification (postcheck.sql) then runs in this same
-- session, under the lock, so no migration can commit meanwhile. It also
-- refuses while another ww-migration-005 session is visible, or another
-- transaction of the migration role is older than 30 seconds. Changes no data.
\set ON_ERROR_STOP 1
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
DO $$
BEGIN
  IF NOT pg_try_advisory_lock(5005005005) THEN
    RAISE EXCEPTION 'RECONCILE NOT POSSIBLE YET: a migration-005 session holds the migration lock and may still commit. Wait, then reconcile again.';
  END IF;
END
$$;
DO $$
DECLARE
  open_sessions int;
  old_xacts int;
BEGIN
  SELECT count(*) INTO open_sessions FROM pg_stat_activity
   WHERE pid <> pg_backend_pid() AND datname = current_database()
     AND application_name LIKE 'ww-migration-005-%';
  SELECT count(*) INTO old_xacts FROM pg_stat_activity
   WHERE pid <> pg_backend_pid() AND datname = current_database()
     AND usename = current_user AND xact_start < now() - interval '30 seconds';
  IF open_sessions > 0 OR old_xacts > 0 THEN
    RAISE EXCEPTION 'RECONCILE NOT POSSIBLE YET: % open migration-005 session(s), % other transaction(s) older than 30 s. Wait, then reconcile again.',
      open_sessions, old_xacts;
  END IF;
  RAISE NOTICE 'NO OPEN MIGRATION-005 SESSIONS';
END
$$;
ROLLBACK;
