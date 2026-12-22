-- check: only the worker writes alerts, serve reads them, nobody deletes them
SELECT has_table_privilege('exdb_serve', 'notify.alerts', 'SELECT')
       AND NOT has_table_privilege('exdb_serve', 'notify.alerts', 'INSERT')
       AND NOT has_any_column_privilege('exdb_serve', 'notify.alerts', 'UPDATE')
       AND has_table_privilege('exdb_worker', 'notify.alerts', 'INSERT')
       AND has_column_privilege('exdb_worker', 'notify.alerts', 'state', 'UPDATE')
       AND NOT has_column_privilege('exdb_worker', 'notify.alerts', 'opened_at', 'UPDATE')
       AND NOT has_table_privilege('exdb_worker', 'notify.alerts', 'DELETE')
       AND NOT has_table_privilege('exdb_gateway', 'notify.alerts', 'SELECT') AS ok;

-- check: one open alert per condition, and the guards are in place
SELECT EXISTS (SELECT FROM pg_catalog.pg_index i
                WHERE i.indexrelid = 'notify.alerts_open'::regclass AND i.indisunique AND i.indisvalid)
       AND (SELECT count(*) = 2 FROM pg_catalog.pg_trigger t
             WHERE t.tgrelid = 'notify.alerts'::regclass AND NOT t.tgisinternal
               AND t.tgname IN ('alerts_guard', 'alerts_no_truncate')) AS ok;

-- check: a notification may announce an alert and its resolution
SELECT pg_get_constraintdef(c.oid) LIKE '%installation.alert_resolved%' AND c.convalidated AS ok
  FROM pg_catalog.pg_constraint c
 WHERE c.conrelid = 'notify.notifications'::regclass AND c.conname = 'notifications_kind_check';
