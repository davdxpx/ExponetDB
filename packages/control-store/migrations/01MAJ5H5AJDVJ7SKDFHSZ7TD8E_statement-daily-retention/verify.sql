-- check: a delete is still judged by the append-only trigger, now by the day of the row
SELECT count(*) = 1 AS ok FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = 'observation.statement_daily'::regclass AND t.tgname = 'statement_daily_no_delete'
   AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NOT NULL
   AND t.tgfoid = 'control.reject_change()'::regprocedure;

-- check: a row keeps its day, and the table is never truncated
SELECT count(*) = 2 AS ok FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = 'observation.statement_daily'::regclass
   AND t.tgname IN ('statement_daily_key_fixed', 'statement_daily_no_truncate')
   AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgfoid = 'control.reject_change()'::regprocedure;

-- check: neither the worker nor serve deletes a day itself
SELECT NOT has_table_privilege('exdb_worker', 'observation.statement_daily', 'DELETE')
   AND NOT has_table_privilege('exdb_serve', 'observation.statement_daily', 'DELETE') AS ok;

-- check: only the worker prunes
SELECT has_function_privilege('exdb_worker', 'observation.prune_statement_daily(integer, integer)', 'EXECUTE')
   AND NOT has_function_privilege('exdb_serve', 'observation.prune_statement_daily(integer, integer)', 'EXECUTE') AS ok;
