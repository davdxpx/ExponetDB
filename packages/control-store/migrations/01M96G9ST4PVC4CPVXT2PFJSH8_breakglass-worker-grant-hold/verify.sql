-- check: only the worker holds grant rows through the function; serve locks them itself
SELECT has_function_privilege('exdb_worker', 'breakglass.hold_grants(text[])', 'EXECUTE')
       AND NOT has_function_privilege('exdb_serve', 'breakglass.hold_grants(text[])', 'EXECUTE')
       AND NOT has_function_privilege('exdb_gateway', 'breakglass.hold_grants(text[])', 'EXECUTE')
       AND NOT has_function_privilege('public', 'breakglass.hold_grants(text[])', 'EXECUTE') AS ok;

-- check: the function runs as its owner with an empty search path
SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=""']
       AND p.proowner = 'exdb_migrate'::regrole AS ok
  FROM pg_catalog.pg_proc p
 WHERE p.oid = 'breakglass.hold_grants(text[])'::regprocedure;
