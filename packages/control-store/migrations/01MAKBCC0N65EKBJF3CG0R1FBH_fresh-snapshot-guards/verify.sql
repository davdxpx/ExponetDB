-- check: every guarded table refuses its writes of another isolation level, with an enabled trigger
-- tgtype of a statement trigger: 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE.
SELECT count(*) = 17 AS ok
  FROM (VALUES ('auth.identities', 'identities_read_committed', 22),
               ('auth.role_bindings', 'role_bindings_read_committed', 22),
               ('auth.web_sessions', 'web_sessions_read_committed', 22),
               ('oauth.service_account_responsibles', 'service_account_responsibles_read_committed', 6),
               ('breakglass.signout_epochs', 'signout_epochs_read_committed', 22),
               ('approvals.plan_approvals', 'plan_approvals_read_committed', 6),
               ('approvals.authorization_windows', 'authorization_windows_read_committed', 22),
               ('approvals.authorization_window_plans', 'authorization_window_plans_read_committed', 22),
               ('oauth.clients', 'clients_read_committed', 18),
               ('oauth.grants', 'grants_read_committed', 18),
               ('registry.environments', 'environments_read_committed', 18),
               ('registry.databases', 'databases_read_committed', 18),
               ('registry.servers', 'servers_read_committed', 18),
               ('registry.clusters', 'clusters_read_committed', 18),
               ('backups.repositories', 'repositories_read_committed', 22),
               ('migrations.bundle_revisions', 'bundle_revisions_read_committed', 10),
               ('audit.audit_events', 'audit_events_read_committed', 6)) AS e (tab, trig, events)
  JOIN pg_catalog.pg_trigger t ON t.tgrelid = e.tab::regclass AND t.tgname = e.trig AND t.tgtype = e.events
 WHERE t.tgenabled = 'O' AND t.tgqual IS NULL AND t.tgattr = ''::int2vector
   AND t.tgfoid = 'control.require_read_committed()'::regprocedure;

-- check: the function belongs to the schema owner and no login of a process may run it by itself
SELECT pg_catalog.pg_get_userbyid(p.proowner) = 'exdb_migrate'
   AND NOT EXISTS (SELECT FROM unnest(ARRAY['exdb_serve', 'exdb_worker', 'exdb_gateway', 'exdb_audit_maint']) AS r
                    WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS ok
  FROM pg_catalog.pg_proc p WHERE p.oid = 'control.require_read_committed()'::regprocedure;
