-- check: a rejection may keep a reason in words; an approval never does
SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = 'approvals.plan_approvals'::regclass AND a.attname = 'reason'
                  AND NOT a.attnotnull AND NOT a.attisdropped)
       AND EXISTS (SELECT FROM pg_catalog.pg_constraint c
                    WHERE c.conrelid = 'approvals.plan_approvals'::regclass
                      AND c.conname = 'plan_approvals_reason_check' AND c.convalidated)
       AND NOT EXISTS (SELECT FROM approvals.plan_approvals WHERE reason IS NOT NULL AND decision <> 'rejected') AS ok;

-- check: serve writes the reason with the decision and never changes it
SELECT has_column_privilege('exdb_serve', 'approvals.plan_approvals', 'reason', 'INSERT')
   AND has_column_privilege('exdb_serve', 'approvals.plan_approvals', 'reason', 'SELECT')
   AND NOT has_column_privilege('exdb_serve', 'approvals.plan_approvals', 'reason', 'UPDATE')
   AND has_column_privilege('exdb_worker', 'approvals.plan_approvals', 'reason', 'SELECT')
   AND NOT has_column_privilege('exdb_worker', 'approvals.plan_approvals', 'reason', 'INSERT') AS ok;
