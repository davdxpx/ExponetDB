-- check: epochs, copies and members are guarded and never deleted
SELECT count(*) = 9 AS ok FROM pg_trigger
 WHERE NOT tgisinternal AND tgenabled = 'O'
   AND (tgrelid, tgname) IN (
     ('registry.cluster_epochs'::regclass, 'cluster_epochs_guard'),
     ('registry.cluster_epochs'::regclass, 'cluster_epochs_no_change'),
     ('registry.cluster_epochs'::regclass, 'cluster_epochs_no_truncate'),
     ('registry.standby_copies'::regclass, 'standby_copies_guard'),
     ('registry.standby_copies'::regclass, 'standby_copies_no_delete'),
     ('registry.standby_copies'::regclass, 'standby_copies_no_truncate'),
     ('registry.cluster_members'::regclass, 'cluster_members_guard'),
     ('registry.cluster_members'::regclass, 'cluster_members_no_delete'),
     ('registry.cluster_members'::regclass, 'cluster_members_no_truncate'));

-- check: at most one copy per cluster that is not known to be over
SELECT EXISTS (SELECT FROM pg_indexes WHERE schemaname = 'registry' AND indexname = 'standby_copies_one_open_per_cluster'
                 AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%unknown%') AS ok;

-- check: every member that was there before is an active one without an epoch
SELECT NOT EXISTS (SELECT FROM registry.cluster_members WHERE epoch IS NULL AND state <> 'active') AS ok;

-- check: only the worker writes, and never what identifies a row
SELECT has_column_privilege('exdb_worker', 'registry.cluster_epochs', 'epoch', 'INSERT')
   AND has_column_privilege('exdb_worker', 'registry.cluster_members', 'state', 'UPDATE')
   AND has_column_privilege('exdb_worker', 'registry.standby_copies', 'state', 'UPDATE')
   AND NOT has_any_column_privilege('exdb_worker', 'registry.cluster_epochs', 'UPDATE')
   AND NOT has_column_privilege('exdb_worker', 'registry.standby_copies', 'epoch', 'UPDATE')
   AND NOT has_table_privilege('exdb_worker', 'registry.cluster_epochs', 'DELETE')
   AND NOT has_table_privilege('exdb_worker', 'registry.standby_copies', 'DELETE')
   AND NOT has_any_column_privilege('exdb_serve', 'registry.cluster_epochs', 'INSERT')
   AND NOT has_any_column_privilege('exdb_serve', 'registry.standby_copies', 'INSERT')
   AND NOT has_any_column_privilege('exdb_serve', 'registry.standby_copies', 'UPDATE')
   AND NOT has_any_column_privilege('exdb_serve', 'registry.cluster_members', 'UPDATE')
   AND has_table_privilege('exdb_serve', 'registry.standby_copies', 'SELECT') AS ok;
