-- check: the guard lets serve cancel a queued operation whose lease ran out, and still guards the row
SELECT pg_get_functiondef('operations.operation_guard()'::regprocedure) LIKE '%OLD.lease_expires_at < clock_timestamp()%'
   AND pg_get_functiondef('operations.operation_guard()'::regprocedure) LIKE '%serve may only approve or cancel an operation that has not started%'
   AND pg_get_functiondef('operations.operation_guard()'::regprocedure) LIKE '%a finished operation holds no lease%'
   AND pg_get_functiondef('operations.operation_guard()'::regprocedure) LIKE '%release_transition_allowed%' AS ok;

-- check: serve still has no grant on the lease columns
SELECT NOT has_column_privilege('exdb_serve', 'operations.operations', 'lease_owner', 'UPDATE')
   AND NOT has_column_privilege('exdb_serve', 'operations.operations', 'lease_expires_at', 'UPDATE') AS ok;
