-- check: samples are append-only and days are never deleted
SELECT count(*) = 3 AS ok FROM pg_catalog.pg_trigger
 WHERE NOT tgisinternal AND tgparentid = 0
   AND tgname IN ('activity_samples_append_only', 'storage_samples_append_only', 'relation_daily_no_delete');

-- check: serve only reads; the worker never deletes
SELECT has_table_privilege('exdb_serve', 'observation.activity_samples', 'SELECT')
   AND NOT has_table_privilege('exdb_serve', 'observation.activity_samples', 'INSERT')
   AND NOT has_table_privilege('exdb_serve', 'observation.relation_daily', 'UPDATE')
   AND NOT has_table_privilege('exdb_worker', 'observation.activity_samples', 'DELETE')
   AND NOT has_table_privilege('exdb_worker', 'observation.storage_samples', 'UPDATE')
   AND NOT has_table_privilege('exdb_worker', 'observation.relation_daily', 'DELETE') AS ok;

-- check: only the worker makes and drops partitions
SELECT has_function_privilege('exdb_worker', 'observation.ensure_history_partitions()', 'EXECUTE')
   AND NOT has_function_privilege('exdb_serve', 'observation.drop_expired_history_partitions(integer, integer)', 'EXECUTE') AS ok;

-- check: there is a partition for now
SELECT to_regclass(format('observation.activity_samples_d%s', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDD'))) IS NOT NULL
   AND to_regclass(format('observation.relation_daily_m%s', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMM'))) IS NOT NULL
   AND to_regclass(format('observation.storage_samples_m%s', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMM'))) IS NOT NULL AS ok;
