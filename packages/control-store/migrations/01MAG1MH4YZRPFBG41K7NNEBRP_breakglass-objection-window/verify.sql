-- check: nobody but the database writes a window; serve records a release; nothing is changed later
SELECT NOT has_table_privilege('exdb_serve', 'breakglass.objection_windows', 'INSERT')
       AND NOT has_table_privilege('exdb_worker', 'breakglass.objection_windows', 'INSERT')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.objection_windows', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.objection_windows', 'DELETE')
       AND has_table_privilege('exdb_serve', 'breakglass.releases', 'INSERT')
       AND NOT has_table_privilege('exdb_worker', 'breakglass.releases', 'INSERT')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.releases', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.releases', 'DELETE')
       AND NOT has_table_privilege('exdb_gateway', 'breakglass.releases', 'SELECT') AS ok;

-- check: the window, the refusal of an early use and the guards are in place and enabled
SELECT count(*) = 6 AS ok
  FROM pg_catalog.pg_trigger t
 WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (t.tgrelid::regclass::text, t.tgname) IN (
   ('breakglass.activations', 'activations_objection_window'),
   ('breakglass.grants', 'grants_use_needs_open_window'),
   ('breakglass.objection_windows', 'objection_windows_no_change'),
   ('breakglass.objection_windows', 'objection_windows_no_truncate'),
   ('breakglass.releases', 'releases_no_truncate'),
   ('breakglass.releases', 'releases_guard'));

-- check: serve and the worker read when a grant opens; only serve counts the other owners
SELECT has_function_privilege('exdb_serve', 'breakglass.usable_from(text)', 'EXECUTE')
       AND has_function_privilege('exdb_worker', 'breakglass.usable_from(text)', 'EXECUTE')
       AND has_function_privilege('exdb_serve', 'breakglass.other_owners(text)', 'EXECUTE')
       AND has_function_privilege('exdb_serve', 'breakglass.may_release(text, text)', 'EXECUTE')
       AND NOT has_function_privilege('exdb_gateway', 'breakglass.may_release(text, text)', 'EXECUTE')
       AND NOT has_function_privilege('exdb_gateway', 'breakglass.other_owners(text)', 'EXECUTE')
       AND NOT has_function_privilege('public', 'breakglass.usable_from(text)', 'EXECUTE') AS ok;
