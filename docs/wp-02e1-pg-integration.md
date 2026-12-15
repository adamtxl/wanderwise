# WP-02E.1 PostgreSQL integration procedure (for independent execution)

Disposable database only. Create minimal tables: trips(trip_id
serial PK, user_id int), collaborators(trip_id int REFERENCES
trips(trip_id), user_id int) with NO ACTION FK. Seed owner trip
with two memberships plus an unrelated shared trip.

1. Run the route handler against the disposable DB (or replay its
   exact SQL in one transaction): BEGIN; SELECT ... FOR UPDATE;
   DELETE collaborators; DELETE trips RETURNING; COMMIT.
   Assert trip and its memberships gone, unrelated rows intact.
2. Concurrent deletion: two sessions, both BEGIN and SELECT FOR
   UPDATE same trip; second blocks; first deletes and commits;
   second re-reads zero rows and must return 404 semantics.
3. Concurrent collaborator insert: session A locks trip FOR
   UPDATE; session B INSERT collaborator blocks on FK KEY SHARE;
   A deletes memberships and trip and commits; B insert fails FK.
   Reverse order: B inserts and commits first; A then deletes
   including the new membership.
4. Rollback: force failure after membership deletion; assert all
   rows restored.
