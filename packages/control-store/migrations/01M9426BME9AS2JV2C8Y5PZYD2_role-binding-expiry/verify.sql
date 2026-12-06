-- check: role bindings carry an optional end that the owner role never has
SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = 'auth.role_bindings'::regclass AND a.attname = 'expires_at'
                  AND NOT a.attnotnull AND NOT a.attisdropped)
       AND EXISTS (SELECT FROM pg_catalog.pg_constraint c
                    WHERE c.conrelid = 'auth.role_bindings'::regclass
                      AND c.conname = 'role_bindings_owner_never_expires' AND c.convalidated)
       AND EXISTS (SELECT FROM pg_catalog.pg_constraint c
                    WHERE c.conrelid = 'auth.role_bindings'::regclass
                      AND c.conname = 'role_bindings_expiry_after_creation' AND c.convalidated)
       AND pg_get_constraintdef((SELECT c.oid FROM pg_catalog.pg_constraint c
                                  WHERE c.conrelid = 'auth.role_bindings'::regclass
                                    AND c.conname = 'role_bindings_revoke_reason_check')) LIKE '%expired%'
       AND NOT EXISTS (SELECT FROM auth.role_bindings WHERE expires_at IS NOT NULL AND role_id = 'owner') AS ok;

-- check: the end is fixed and an expiry mark needs a passed end
SELECT pg_get_functiondef('auth.role_binding_expiry_guard()'::regprocedure) LIKE '%the end of a role binding never changes%'
   AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
                WHERE t.tgrelid = 'auth.role_bindings'::regclass AND t.tgname = 'role_bindings_expiry_guard'
                  AND t.tgenabled = 'O') AS ok;

-- check: the worker inserts and revokes bindings; serve only reads them
SELECT has_column_privilege('exdb_worker', 'auth.role_bindings', 'expires_at', 'INSERT')
   AND NOT has_column_privilege('exdb_worker', 'auth.role_bindings', 'expires_at', 'UPDATE')
   AND has_column_privilege('exdb_serve', 'auth.role_bindings', 'expires_at', 'SELECT')
   AND NOT has_column_privilege('exdb_serve', 'auth.role_bindings', 'expires_at', 'INSERT') AS ok;
