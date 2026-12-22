-- check: a channel may be a heartbeat, and every channel has its host and its sealed secret
SELECT (SELECT pg_get_constraintdef(c.oid) LIKE '%heartbeat%' AND c.convalidated
          FROM pg_catalog.pg_constraint c
         WHERE c.conrelid = 'notify.channels'::regclass AND c.conname = 'channels_kind_check')
       AND EXISTS (SELECT FROM pg_catalog.pg_constraint c
                    WHERE c.conrelid = 'notify.channels'::regclass AND c.conname = 'channels_sealed_check'
                      AND c.convalidated) AS ok;

-- check: only the worker writes the calls of a heartbeat, serve reads them, nobody deletes them
SELECT has_table_privilege('exdb_serve', 'notify.heartbeats', 'SELECT')
       AND NOT has_table_privilege('exdb_serve', 'notify.heartbeats', 'INSERT')
       AND has_table_privilege('exdb_worker', 'notify.heartbeats', 'INSERT')
       AND has_column_privilege('exdb_worker', 'notify.heartbeats', 'last_success_at', 'UPDATE')
       AND NOT has_column_privilege('exdb_worker', 'notify.heartbeats', 'channel_id', 'UPDATE')
       AND NOT has_table_privilege('exdb_worker', 'notify.heartbeats', 'DELETE')
       AND NOT has_table_privilege('exdb_gateway', 'notify.heartbeats', 'SELECT') AS ok;
