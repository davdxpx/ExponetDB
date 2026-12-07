-- check: discards are an append-only table of the migrations schema
SELECT EXISTS (SELECT FROM pg_catalog.pg_trigger t
                WHERE t.tgrelid = 'migrations.bundle_discards'::regclass
                  AND t.tgname = 'bundle_discards_append_only' AND NOT t.tgisinternal
                  AND t.tgenabled = 'O') AS ok;

-- check: serve records a discard, nobody changes or removes one
SELECT has_table_privilege('exdb_serve', 'migrations.bundle_discards', 'INSERT')
       AND NOT has_table_privilege('exdb_worker', 'migrations.bundle_discards', 'INSERT')
       AND NOT has_table_privilege('exdb_serve', 'migrations.bundle_discards', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'migrations.bundle_discards', 'DELETE')
       AND has_table_privilege('exdb_worker', 'migrations.bundle_discards', 'SELECT') AS ok;
