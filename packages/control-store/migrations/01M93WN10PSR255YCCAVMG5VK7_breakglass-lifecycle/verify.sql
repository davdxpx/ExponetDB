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

-- check: the CLI step-up admits a break-glass activation and still an authorization window
SELECT pg_get_constraintdef(c.oid) LIKE '%breakglass.activate%'
       AND pg_get_constraintdef(c.oid) LIKE '%authorization_window.create%' AS ok
  FROM pg_catalog.pg_constraint c
 WHERE c.conrelid = 'stepup.step_ups'::regclass AND c.conname = 'step_ups_action_check';

-- check: a Web activation's proof is written and used by serve only, once
SELECT has_table_privilege('exdb_serve', 'breakglass.activation_proofs', 'INSERT')
       AND has_column_privilege('exdb_serve', 'breakglass.activation_proofs', 'used_at', 'UPDATE')
       AND NOT has_column_privilege('exdb_serve', 'breakglass.activation_proofs', 'digest', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.activation_proofs', 'DELETE')
       AND NOT has_table_privilege('exdb_worker', 'breakglass.activation_proofs', 'INSERT')
       AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
                    WHERE t.tgrelid = 'breakglass.activation_proofs'::regclass
                      AND t.tgname = 'activation_proofs_guard') AS ok;

-- check: the sign-out epoch is read by serve and raised only through its function
SELECT has_table_privilege('exdb_serve', 'breakglass.signout_epochs', 'SELECT')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.signout_epochs', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'breakglass.signout_epochs', 'INSERT')
       AND has_function_privilege('exdb_serve', 'breakglass.bump_signout_epoch(text)', 'EXECUTE')
       AND has_function_privilege('exdb_serve', 'breakglass.lock_active_owner(text, text, text, bigint)', 'EXECUTE') AS ok;

-- check: serve and the worker end a person's grants on recovery and erase through one function
SELECT has_function_privilege('exdb_serve', 'breakglass.end_for_identity(text, text)', 'EXECUTE')
       AND has_function_privilege('exdb_worker', 'breakglass.end_for_identity(text, text)', 'EXECUTE')
       AND NOT has_function_privilege('exdb_gateway', 'breakglass.end_for_identity(text, text)', 'EXECUTE') AS ok;
