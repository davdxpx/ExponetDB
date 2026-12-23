-- check: changes of the responsible person are guarded and append-only
SELECT count(*) = 3 AS ok FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = 'oauth.service_account_responsibles'::regclass AND NOT t.tgisinternal AND t.tgenabled = 'O'
   AND t.tgname IN ('service_account_responsibles_guard', 'service_account_responsibles_append_only',
                    'service_account_responsibles_no_truncate');

-- check: every service account has exactly one responsible person now
SELECT (SELECT count(*) FROM oauth.current_responsibles) = (SELECT count(*) FROM oauth.service_accounts)
   AND NOT EXISTS (SELECT FROM oauth.current_responsibles WHERE responsible_identity_id IS NULL) AS ok;

-- check: serve records a change, nobody rewrites one, the worker only reads who is responsible
SELECT has_table_privilege('exdb_serve', 'oauth.service_account_responsibles', 'INSERT')
   AND NOT has_table_privilege('exdb_serve', 'oauth.service_account_responsibles', 'UPDATE')
   AND NOT has_table_privilege('exdb_serve', 'oauth.service_account_responsibles', 'DELETE')
   AND NOT has_table_privilege('exdb_worker', 'oauth.service_account_responsibles', 'INSERT')
   AND has_table_privilege('exdb_serve', 'oauth.current_responsibles', 'SELECT')
   AND has_table_privilege('exdb_worker', 'oauth.current_responsibles', 'SELECT')
   AND has_table_privilege('exdb_worker', 'oauth.live_service_credentials', 'SELECT')
   AND has_table_privilege('exdb_serve', 'oauth.live_service_credentials', 'SELECT')
   AND NOT has_table_privilege('exdb_worker', 'oauth.api_keys', 'SELECT') AS ok;

-- check: every key of a service client has a holder, and only the trigger names one
SELECT NOT EXISTS (
         SELECT FROM oauth.clients c CROSS JOIN LATERAL jsonb_array_elements(c.jwks -> 'keys') k
          WHERE c.service_identity_id IS NOT NULL AND c.created_by_identity_id IS NOT NULL
            AND NOT EXISTS (SELECT FROM oauth.client_key_holders h
                             WHERE h.client_id = c.client_id AND h.key_hash = oauth.client_key_hash(k.value)))
   AND EXISTS (SELECT FROM pg_catalog.pg_trigger t WHERE t.tgrelid = 'oauth.clients'::regclass
                AND t.tgname = 'clients_record_key_holders' AND t.tgenabled = 'O')
   AND NOT has_table_privilege('exdb_serve', 'oauth.client_key_holders', 'INSERT, UPDATE, DELETE') AS ok;

-- check: a decision to keep a credential is recorded once and never rewritten
SELECT has_table_privilege('exdb_serve', 'oauth.kept_credentials', 'INSERT')
   AND NOT has_table_privilege('exdb_serve', 'oauth.kept_credentials', 'UPDATE, DELETE')
   AND (SELECT count(*) = 4 FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid IN ('oauth.kept_credentials'::regclass, 'oauth.client_key_holders'::regclass)
           AND NOT t.tgisinternal AND t.tgenabled = 'O') AS ok;
