-- check: quiet hours are complete or absent, and never on a heartbeat
SELECT EXISTS (SELECT FROM pg_catalog.pg_constraint c
                WHERE c.conrelid = 'notify.channels'::regclass AND c.conname = 'channels_quiet_check'
                  AND c.convalidated) AS ok;

-- check: only the worker writes what waits and what was sent weekly, serve reads both
SELECT has_table_privilege('exdb_serve', 'notify.alert_queue', 'SELECT')
       AND NOT has_table_privilege('exdb_serve', 'notify.alert_queue', 'INSERT')
       AND has_table_privilege('exdb_worker', 'notify.alert_queue', 'INSERT')
       AND has_table_privilege('exdb_worker', 'notify.alert_queue', 'DELETE')
       AND NOT has_table_privilege('exdb_serve', 'notify.weekly_messages', 'INSERT')
       AND has_table_privilege('exdb_worker', 'notify.weekly_messages', 'INSERT')
       AND NOT has_table_privilege('exdb_worker', 'notify.weekly_messages', 'DELETE')
       AND NOT has_table_privilege('exdb_gateway', 'notify.alert_queue', 'SELECT') AS ok;

-- check: the worker counts the reminders of an alert, serve does not
SELECT has_column_privilege('exdb_worker', 'notify.alerts', 'reminders', 'UPDATE')
       AND NOT has_column_privilege('exdb_serve', 'notify.alerts', 'reminders', 'UPDATE') AS ok;
