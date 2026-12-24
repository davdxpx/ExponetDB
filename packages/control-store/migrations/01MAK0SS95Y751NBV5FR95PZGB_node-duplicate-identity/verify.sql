-- check: node_identity is owned by exdb_migrate and closed to everyone else
SELECT n.nspowner = 'exdb_migrate'::regrole
       AND NOT has_schema_privilege('exdb_worker', 'node_identity', 'USAGE')
       AND NOT has_schema_privilege('exdb_audit_maint', 'node_identity', 'USAGE')
       AND NOT has_schema_privilege('public', 'node_identity', 'USAGE') AS ok
  FROM pg_catalog.pg_namespace n WHERE n.nspname = 'node_identity';

-- check: no login writes a table; only serve reads the duplicates
SELECT count(*) = 0 AS ok
  FROM unnest(ARRAY['exdb_gateway', 'exdb_serve', 'exdb_worker']) r
 WHERE has_table_privilege(r, 'node_identity.duplicates', 'INSERT, UPDATE, DELETE, TRUNCATE')
    OR has_table_privilege(r, 'node_identity.retired_certificates', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
    OR has_table_privilege(r, 'node_identity.duplicates', 'SELECT') <> (r = 'exdb_serve');

-- check: only the gateway notes a refused certificate, through a fixed search path
SELECT p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog']
       AND has_function_privilege('exdb_gateway', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('exdb_serve', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('exdb_worker', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('public', p.oid, 'EXECUTE') AS ok
  FROM pg_catalog.pg_proc p
 WHERE p.oid = 'node_identity.note_refused(text, bytea)'::regprocedure;

-- check: served_node keeps the hash, runs as its caller and is open to no login
SELECT NOT p.prosecdef
       AND p.proowner = 'exdb_migrate'::regrole
       AND p.proconfig = ARRAY['search_path=pg_catalog']
       AND position('node_identity.retired_certificates' IN p.prosrc) > 0
       AND NOT has_function_privilege('exdb_gateway', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('exdb_serve', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('exdb_worker', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('public', p.oid, 'EXECUTE') AS ok
  FROM pg_catalog.pg_proc p
 WHERE p.oid = 'nodes.served_node(text, bytea, boolean)'::regprocedure;
