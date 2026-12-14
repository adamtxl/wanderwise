-- Refuse unless connected to a marked, loopback ww_synth_ database.
\set ON_ERROR_STOP 1
DO $$
BEGIN
  IF current_database() !~ '^ww_synth_[a-z0-9_]+$'
     OR NOT (inet_server_addr() IS NULL
             OR host(inet_server_addr()) IN ('127.0.0.1', '::1'))
     OR shobj_description((SELECT oid FROM pg_database WHERE datname = current_database()),
                          'pg_database') IS DISTINCT FROM 'wanderwise-synthetic-disposable' THEN
    RAISE EXCEPTION 'refusing: % is not a marked loopback ww_synth_ database', current_database();
  END IF;
END
$$;
