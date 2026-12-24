-- check: one live membership per cluster and server
SELECT EXISTS (SELECT FROM pg_indexes WHERE schemaname = 'registry' AND indexname = 'cluster_members_one_live'
                 AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%removed_at IS NULL%') AS ok;

-- check: members are guarded, never deleted, and both parents ask for them
SELECT count(*) = 5 AS ok FROM pg_trigger
 WHERE NOT tgisinternal AND tgenabled = 'O'
   AND (tgrelid, tgname) IN (
     ('registry.cluster_members'::regclass, 'cluster_members_guard'),
     ('registry.cluster_members'::regclass, 'cluster_members_no_delete'),
     ('registry.cluster_members'::regclass, 'cluster_members_no_truncate'),
     ('registry.clusters'::regclass, 'clusters_members_guard'),
     ('registry.servers'::regclass, 'servers_members_guard'));

-- check: a server's tier counts the clusters it is a member of
SELECT pg_catalog.pg_get_viewdef('registry.server_tiers'::regclass) LIKE '%server_clusters%'
   AND pg_catalog.pg_get_viewdef('registry.server_clusters'::regclass) LIKE '%cluster_members%' AS ok;

-- check: only the worker writes members, and only their removal afterwards
SELECT has_column_privilege('exdb_worker', 'registry.cluster_members', 'cluster_id', 'INSERT')
   AND has_column_privilege('exdb_worker', 'registry.cluster_members', 'removed_by_operation_id', 'UPDATE')
   AND NOT has_column_privilege('exdb_worker', 'registry.cluster_members', 'server_id', 'UPDATE')
   AND NOT has_table_privilege('exdb_worker', 'registry.cluster_members', 'DELETE')
   AND NOT has_any_column_privilege('exdb_serve', 'registry.cluster_members', 'INSERT')
   AND NOT has_any_column_privilege('exdb_serve', 'registry.cluster_members', 'UPDATE')
   AND has_table_privilege('exdb_serve', 'registry.server_clusters', 'SELECT')
   AND has_table_privilege('exdb_serve', 'registry.server_tiers', 'SELECT') AS ok;
