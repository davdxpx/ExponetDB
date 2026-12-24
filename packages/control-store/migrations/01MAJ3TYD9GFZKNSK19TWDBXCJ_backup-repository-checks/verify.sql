-- check: a check keeps its subject, outcome, what was seen, when and by whom
SELECT (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
         WHERE a.attrelid = 'backups.repository_checks'::regclass AND a.attnum > 0 AND NOT a.attisdropped)
       = ARRAY['operation_id', 'repository_id', 'subject', 'outcome', 'observed', 'checked_at', 'recorded_by', 'recorded_at'] AS ok;

-- check: a record is guarded, and never changed, deleted or truncated
SELECT count(*) = 3 AND bool_and(t.tgenabled = 'O') AS ok
  FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = 'backups.repository_checks'::regclass AND NOT t.tgisinternal
   AND t.tgname IN ('repository_checks_by_operation', 'repository_checks_append_only', 'repository_checks_no_truncate');

-- check: only the worker records; nobody changes
SELECT has_table_privilege('exdb_worker', 'backups.repository_checks', 'INSERT')
   AND has_table_privilege('exdb_worker', 'backups.repository_checks', 'SELECT')
   AND has_table_privilege('exdb_serve', 'backups.repository_checks', 'SELECT')
   AND NOT has_table_privilege('exdb_serve', 'backups.repository_checks', 'INSERT')
   AND NOT has_table_privilege('exdb_worker', 'backups.repository_checks', 'UPDATE')
   AND NOT has_table_privilege('exdb_worker', 'backups.repository_checks', 'DELETE') AS ok;
