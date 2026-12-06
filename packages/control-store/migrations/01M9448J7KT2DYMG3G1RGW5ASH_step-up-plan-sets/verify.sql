-- check: a window step-up's plans are kept, guarded, never changed
SELECT to_regclass('stepup.step_up_plans') IS NOT NULL
   AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
                WHERE t.tgrelid = 'stepup.step_up_plans'::regclass
                  AND t.tgname = 'step_up_plans_guard' AND t.tgenabled = 'O')
   AND has_table_privilege('exdb_serve', 'stepup.step_up_plans', 'INSERT')
   AND NOT has_table_privilege('exdb_serve', 'stepup.step_up_plans', 'UPDATE')
   AND NOT has_table_privilege('exdb_serve', 'stepup.step_up_plans', 'DELETE') AS ok;
