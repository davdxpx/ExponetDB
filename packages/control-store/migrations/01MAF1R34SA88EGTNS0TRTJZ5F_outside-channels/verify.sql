-- check: a channel may be a heartbeat, and every channel has its host and its sealed secret
SELECT (SELECT pg_get_constraintdef(c.oid) LIKE '%heartbeat%' AND c.convalidated
          FROM pg_catalog.pg_constraint c
         WHERE c.conrelid = 'notify.channels'::regclass AND c.conname = 'channels_kind_check')
       AND EXISTS (SELECT FROM pg_catalog.pg_constraint c
                    WHERE c.conrelid = 'notify.channels'::regclass AND c.conname = 'channels_sealed_check'
                      AND c.convalidated) AS ok;

-- check: only the worker writes how the attempts on a channel went, serve reads it, nobody deletes it
SELECT has_table_privilege('exdb_serve', 'notify.channel_health', 'SELECT')
       AND NOT has_table_privilege('exdb_serve', 'notify.channel_health', 'INSERT')
       AND has_table_privilege('exdb_worker', 'notify.channel_health', 'INSERT')
       AND has_column_privilege('exdb_worker', 'notify.channel_health', 'last_success_at', 'UPDATE')
       AND NOT has_column_privilege('exdb_worker', 'notify.channel_health', 'channel_id', 'UPDATE')
       AND NOT has_table_privilege('exdb_worker', 'notify.channel_health', 'DELETE')
       AND NOT has_table_privilege('exdb_gateway', 'notify.channel_health', 'SELECT') AS ok;
