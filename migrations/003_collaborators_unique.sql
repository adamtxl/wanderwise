-- Prevent duplicate trip memberships: one collaborators row per (trip_id, user_id).
--
-- Apply manually, at a quiet time, to a local or dev database first. This
-- migration must not be applied by any automated step (CI, deploy, startup).
--
-- What it does:
--   1. Opens a single transaction (BEGIN ... COMMIT).
--   2. Immediately takes LOCK TABLE collaborators IN SHARE ROW EXCLUSIVE MODE.
--   3. With the lock held, checks for duplicate (trip_id, user_id) groups. If
--      any exist it raises an exception listing each pair, its row count and
--      its row ids, and the whole transaction rolls back. It never deletes or
--      updates rows; duplicates must be resolved by hand before re-running.
--   4. If there are no duplicates, creates a unique index on
--      collaborators(trip_id, user_id) in the same transaction.
--
-- Locking implications:
--   - The SHARE ROW EXCLUSIVE lock is taken before the duplicate check and is
--     held until COMMIT or rollback (including the rollback caused by the
--     duplicate exception), so membership cannot change between the check and
--     the index build.
--   - Taking the lock waits for any in-progress transaction that is writing to
--     collaborators to finish.
--   - While the lock is held, new INSERT, UPDATE and DELETE statements on
--     collaborators queue behind it. Reads (SELECT) keep working. The lock
--     mode conflicts with itself, so two runs cannot overlap.
--   - Building the unique index happens inside the same lock window.
--   - The lock window is expected to be short, but that is an assumption based
--     on the table's likely size (one row per trip membership), not a
--     guarantee.
--   - A non-blocking CREATE INDEX CONCURRENTLY build is not possible here
--     because CONCURRENTLY cannot run inside a transaction block.

BEGIN;

LOCK TABLE collaborators IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  dup RECORD;
  details TEXT := '';
BEGIN
  FOR dup IN
    SELECT trip_id, user_id, COUNT(*) AS row_count, array_agg(id ORDER BY id) AS row_ids
    FROM collaborators
    GROUP BY trip_id, user_id
    HAVING COUNT(*) > 1
    ORDER BY trip_id, user_id
  LOOP
    details := details || format(
      E'\n  trip_id=%s user_id=%s count=%s row ids=%s',
      dup.trip_id, dup.user_id, dup.row_count, dup.row_ids
    );
  END LOOP;

  IF details <> '' THEN
    RAISE EXCEPTION 'Duplicate collaborators rows found; resolve them manually before re-running migration 003:%', details;
  END IF;
END
$$;

CREATE UNIQUE INDEX collaborators_trip_id_user_id_key ON collaborators (trip_id, user_id);

COMMIT;
