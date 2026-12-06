-- check: the schema belongs to exdb_migrate and only serve and the worker use it
SELECT n.nspowner = 'exdb_migrate'::regrole
       AND has_schema_privilege('exdb_serve', 'notify', 'USAGE')
       AND has_schema_privilege('exdb_worker', 'notify', 'USAGE')
       AND NOT has_schema_privilege('exdb_gateway', 'notify', 'USAGE')
       AND NOT has_schema_privilege('public', 'notify', 'USAGE') AS ok
  FROM pg_catalog.pg_namespace n WHERE n.nspname = 'notify';

-- check: serve writes notifications and queues deliveries; only the worker changes channels and attempts deliveries
SELECT has_table_privilege('exdb_serve', 'notify.notifications', 'INSERT')
       AND has_table_privilege('exdb_serve', 'notify.deliveries', 'INSERT')
       AND NOT has_table_privilege('exdb_serve', 'notify.channels', 'INSERT')
       AND NOT has_column_privilege('exdb_serve', 'notify.deliveries', 'status', 'UPDATE')
       AND has_column_privilege('exdb_worker', 'notify.deliveries', 'status', 'UPDATE')
       AND has_table_privilege('exdb_worker', 'notify.channels', 'INSERT')
       AND NOT has_column_privilege('exdb_worker', 'notify.deliveries', 'payload', 'UPDATE')
       AND NOT has_table_privilege('exdb_worker', 'notify.notifications', 'DELETE') AS ok;

-- check: the guards are in place
SELECT count(*) = 5 AS ok
  FROM pg_catalog.pg_trigger t
 WHERE NOT t.tgisinternal AND (t.tgrelid::regclass::text, t.tgname) IN (
   ('notify.channels', 'channels_guard'),
   ('notify.notifications', 'notifications_guard'),
   ('notify.acknowledgements', 'acknowledgements_guard'),
   ('notify.deliveries', 'deliveries_guard'),
   ('notify.deliveries', 'deliveries_no_truncate'));
