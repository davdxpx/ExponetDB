-- check: authorization windows and their plan lists exist, guarded, never deleted
SELECT to_regclass('approvals.authorization_windows') IS NOT NULL
   AND to_regclass('approvals.authorization_window_plans') IS NOT NULL
   AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
                WHERE t.tgrelid = 'approvals.authorization_windows'::regclass
                  AND t.tgname = 'authorization_windows_guard' AND t.tgenabled = 'O')
   AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
                WHERE t.tgrelid = 'approvals.authorization_window_plans'::regclass
                  AND t.tgname = 'authorization_window_plans_guard' AND t.tgenabled = 'O') AS ok;

-- check: a window lasts at most 15 minutes and 25 plans, never for a critical plan
SELECT pg_get_functiondef('approvals.authorization_window_guard()'::regprocedure) LIKE '%300 seconds%'
   AND pg_get_functiondef('approvals.authorization_window_guard()'::regprocedure) LIKE '%15 minutes%'
   AND NOT EXISTS (SELECT FROM approvals.authorization_windows
                    WHERE expires_at > created_at + interval '15 minutes' OR max_uses > 25 OR uses > max_uses
                       OR max_class NOT IN ('low', 'standard', 'high')) AS ok;

-- check: serve creates, counts and revokes; it cannot rewrite what a window was created with
SELECT has_table_privilege('exdb_serve', 'approvals.authorization_windows', 'INSERT')
   AND has_column_privilege('exdb_serve', 'approvals.authorization_windows', 'uses', 'UPDATE')
   AND NOT has_column_privilege('exdb_serve', 'approvals.authorization_windows', 'expires_at', 'UPDATE')
   AND NOT has_column_privilege('exdb_serve', 'approvals.authorization_windows', 'identity_id', 'UPDATE')
   AND NOT has_table_privilege('exdb_serve', 'approvals.authorization_windows', 'DELETE')
   AND NOT has_column_privilege('exdb_serve', 'approvals.authorization_window_plans', 'plan_hash', 'UPDATE') AS ok;

-- check: a CLI step-up may be bound to a window's creation
SELECT EXISTS (SELECT FROM pg_catalog.pg_constraint c
                WHERE c.conrelid = 'stepup.step_ups'::regclass AND c.conname = 'step_ups_action_check'
                  AND pg_get_constraintdef(c.oid) LIKE '%authorization_window.create%') AS ok;
