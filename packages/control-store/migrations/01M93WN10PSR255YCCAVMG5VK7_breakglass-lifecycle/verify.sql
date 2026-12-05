-- check: the lifecycle tables exist and only serve and the worker use them
SELECT has_table_privilege('exdb_serve', 'breakglass.activations', 'INSERT')
       AND has_table_privilege('exdb_serve', 'breakglass.revocations', 'INSERT')
       AND has_table_privilege('exdb_serve', 'breakglass.uses', 'INSERT')
       AND has_table_privilege('exdb_worker', 'breakglass.revocations', 'INSERT')
       AND has_table_privilege('exdb_worker', 'breakglass.events', 'INSERT')
       AND NOT has_table_privilege('exdb_worker', 'breakglass.activations', 'INSERT')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.revocations', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.events', 'DELETE')
       AND NOT has_table_privilege('exdb_gateway', 'breakglass.revocations', 'SELECT')
       AND NOT has_column_privilege('exdb_worker', 'breakglass.grants', 'revoked_at', 'UPDATE') AS ok;

-- check: the guards, the revocation trigger and the system revocation triggers are in place
SELECT count(*) = 10 AS ok
  FROM pg_catalog.pg_trigger t
 WHERE NOT t.tgisinternal AND (t.tgrelid::regclass::text, t.tgname) IN (
   ('breakglass.activations', 'activations_guard'),
   ('breakglass.grant_activation', 'grant_activation_guard'),
   ('breakglass.revocations', 'revocations_guard'),
   ('breakglass.uses', 'uses_guard'),
   ('breakglass.events', 'events_guard'),
   ('breakglass.revocations', 'revocations_apply'),
   ('breakglass.grants', 'grants_revoked_needs_record'),
   ('auth.identities', 'identities_breakglass_revoke'),
   ('auth.role_bindings', 'role_bindings_breakglass_revoke'),
   ('auth.web_sessions', 'web_sessions_breakglass_revoke'));

-- check: the CLI step-up admits a break-glass activation
SELECT pg_get_constraintdef(c.oid) LIKE '%breakglass.activate%' AS ok
  FROM pg_catalog.pg_constraint c
 WHERE c.conrelid = 'stepup.step_ups'::regclass AND c.conname = 'step_ups_action_check';
