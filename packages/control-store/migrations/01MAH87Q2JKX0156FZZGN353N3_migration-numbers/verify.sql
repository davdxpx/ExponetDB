-- check: reservations and releases are append-only
SELECT count(*) = 2 AS ok FROM pg_catalog.pg_trigger t
 WHERE (t.tgrelid, t.tgname) IN (
         ('migrations.number_reservations'::regclass, 'number_reservations_append_only'),
         ('migrations.number_releases'::regclass, 'number_releases_append_only'))
   AND NOT t.tgisinternal AND t.tgenabled = 'O';

-- check: serve records them, nobody changes or removes one
SELECT bool_and(has_table_privilege('exdb_serve', t, 'INSERT')
                AND NOT has_table_privilege('exdb_serve', t, 'UPDATE')
                AND NOT has_table_privilege('exdb_serve', t, 'DELETE')
                AND NOT has_table_privilege('exdb_worker', t, 'INSERT')
                AND has_table_privilege('exdb_worker', t, 'SELECT')) AS ok
  FROM unnest(ARRAY['migrations.number_reservations', 'migrations.number_releases']) AS t;
