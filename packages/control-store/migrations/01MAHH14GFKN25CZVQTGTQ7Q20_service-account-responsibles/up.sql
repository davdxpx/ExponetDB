-- Who is responsible for a service account after its creation (identity.md §5). The first
-- person stays in oauth.service_accounts, which never changes; every later one is a row here.
CREATE TABLE oauth.service_account_responsibles (
  change_number           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  identity_id             text        NOT NULL REFERENCES oauth.service_accounts (identity_id) ON DELETE RESTRICT,
  previous_identity_id    text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  responsible_identity_id text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  changed_by_identity_id  text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  changed_at              timestamptz NOT NULL,
  CHECK (previous_identity_id <> responsible_identity_id)
);
CREATE INDEX service_account_responsibles_latest
  ON oauth.service_account_responsibles (identity_id, change_number DESC);

-- The one answer to "who is responsible now".
CREATE VIEW oauth.current_responsibles AS
  SELECT s.identity_id,
         coalesce(c.responsible_identity_id, s.responsible_identity_id) AS responsible_identity_id,
         coalesce(c.changed_at, s.created_at) AS responsible_since
    FROM oauth.service_accounts s
    LEFT JOIN LATERAL (SELECT r.responsible_identity_id, r.changed_at
                         FROM oauth.service_account_responsibles r
                        WHERE r.identity_id = s.identity_id
                        ORDER BY r.change_number DESC
                        LIMIT 1) c ON true;

-- Who holds the private key behind each public key of a service client: whoever registered it on
-- the client. A rotation by somebody else keeps the holders of the keys that stay.
-- The hash is of what the private key belongs to: the modulus of an RSA key, the curve and x of
-- another one. Another "kid", another spelling of the same numbers (unused bits of base64url,
-- leading zeros), another RSA exponent or the mirrored point does not make it another key.
CREATE FUNCTION oauth.client_key_hash(p_key jsonb) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
  SELECT encode(sha256(convert_to(
           coalesce(p_key ->> 'kty', '') || '|' || coalesce(p_key ->> 'crv', '') || (
             SELECT coalesce(string_agg('|' || m.name || '=' || ltrim(encode(decode(rpad(
                      translate(CASE length(m.value) % 4 WHEN 1 THEN left(m.value, -1) ELSE m.value END, '-_', '+/'),
                      (length(m.value) + 2) / 4 * 4, '='), 'base64'), 'hex'), '0'), '' ORDER BY m.name), '')
               FROM (VALUES ('n', p_key ->> 'n'), ('x', p_key ->> 'x')) m (name, value)
              WHERE m.value IS NOT NULL), 'UTF8')), 'hex')
$fn$;
REVOKE ALL ON FUNCTION oauth.client_key_hash(jsonb) FROM PUBLIC;
CREATE TABLE oauth.client_key_holders (
  client_id          text        NOT NULL REFERENCES oauth.clients (client_id) ON DELETE RESTRICT,
  key_hash           text        NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  holder_identity_id text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  recorded_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (client_id, key_hash, holder_identity_id)
);
-- The same key pair can be on two clients: its holders are found by the key, wherever they registered it.
CREATE INDEX client_key_holders_by_key ON oauth.client_key_holders (key_hash);
CREATE INDEX client_key_holders_by_person ON oauth.client_key_holders (holder_identity_id);

-- Runs with the schema owner's rights, so no caller registers a key without a holder; a server
-- that does not know the table fills it too.
CREATE FUNCTION oauth.record_client_key_holders() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  INSERT INTO oauth.client_key_holders (client_id, key_hash, holder_identity_id)
  SELECT DISTINCT NEW.client_id, oauth.client_key_hash(k.value), NEW.approved_by_identity_id
    FROM jsonb_array_elements(NEW.jwks -> 'keys') k
   WHERE NEW.approved_by_identity_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR oauth.client_key_hash(k.value) NOT IN (
            SELECT oauth.client_key_hash(o.value) FROM jsonb_array_elements(OLD.jwks -> 'keys') o))
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION oauth.record_client_key_holders() FROM PUBLIC;
CREATE TRIGGER clients_record_key_holders AFTER INSERT OR UPDATE OF jwks ON oauth.clients
  FOR EACH ROW WHEN (NEW.service_identity_id IS NOT NULL)
  EXECUTE FUNCTION oauth.record_client_key_holders();
CREATE TRIGGER client_key_holders_append_only BEFORE UPDATE OR DELETE ON oauth.client_key_holders
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER client_key_holders_no_truncate BEFORE TRUNCATE ON oauth.client_key_holders
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();
-- Nobody recorded who registered which of the keys that exist already: the person who registered
-- the client and the last one who replaced its keys count as holders of all of them.
INSERT INTO oauth.client_key_holders (client_id, key_hash, holder_identity_id)
SELECT DISTINCT c.client_id, oauth.client_key_hash(k.value), who.identity_id
  FROM oauth.clients c
 CROSS JOIN LATERAL jsonb_array_elements(c.jwks -> 'keys') k
 CROSS JOIN LATERAL (VALUES (c.created_by_identity_id), (c.approved_by_identity_id)) who (identity_id)
 WHERE c.service_identity_id IS NOT NULL AND who.identity_id IS NOT NULL;

-- Credentials somebody left behind that were kept on purpose. A client's keys are kept one by
-- one, and a decision holds only while the key is in use: a key that ended does not come back.
CREATE TABLE oauth.kept_credentials (
  decision_number     bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  credential_id       text        NOT NULL CHECK (credential_id ~ '^(key|grt|cli)_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  key_hash            text        CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  holder_identity_id  text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  decided_by_identity_id text     NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  decided_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((key_hash IS NOT NULL) = (credential_id LIKE 'cli\_%'))
);
CREATE INDEX kept_credentials_by_credential ON oauth.kept_credentials (credential_id, holder_identity_id);
CREATE TRIGGER kept_credentials_append_only BEFORE UPDATE OR DELETE ON oauth.kept_credentials
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER kept_credentials_no_truncate BEFORE TRUNCATE ON oauth.kept_credentials
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- Every live credential of an active service account with each person who set it up: whoever
-- created the API key or the machine grant, and whoever holds one of the client's keys (with or
-- without a grant: the next grant would be used with them). "decided" is a decision to keep it
-- after that person left; for an active person nothing is decided yet. No hash of a secret.
-- Every part names its columns: PostgreSQL prints an unnamed constant differently after an export
-- and a restore, and the check of a restored store compares the printed definition.
CREATE VIEW oauth.live_service_credentials AS
  SELECT c.credential_id, c.kind, c.label, c.identity_id, c.set_up_by_identity_id, c.expires_at,
         c.kept AND p.state IN ('disabled', 'erased') AS decided
    FROM (SELECT k.key_id AS credential_id, 'api_key' AS kind, k.label, k.identity_id,
                 k.created_by_identity_id AS set_up_by_identity_id, k.expires_at,
                 EXISTS (SELECT FROM oauth.kept_credentials d WHERE d.credential_id = k.key_id
                            AND d.holder_identity_id = k.created_by_identity_id) AS kept
            FROM oauth.api_keys k
           WHERE k.revoked_at IS NULL AND k.expires_at > clock_timestamp()
           UNION ALL
          SELECT g.grant_id AS credential_id, 'machine_grant' AS kind, NULL AS label, g.identity_id,
                 g.created_by_identity_id AS set_up_by_identity_id, g.expires_at,
                 EXISTS (SELECT FROM oauth.kept_credentials d WHERE d.credential_id = g.grant_id
                            AND d.holder_identity_id = g.created_by_identity_id) AS kept
            FROM oauth.grants g
           WHERE g.kind = 'machine' AND g.state = 'active' AND g.expires_at > clock_timestamp()
           UNION ALL
          SELECT cl.client_id AS credential_id, 'client_keys' AS kind, NULL AS label,
                 cl.service_identity_id AS identity_id, h.holder_identity_id AS set_up_by_identity_id,
                 NULL AS expires_at,
                 bool_and(EXISTS (SELECT FROM oauth.kept_credentials d WHERE d.credential_id = cl.client_id
                                     AND d.holder_identity_id = h.holder_identity_id AND d.key_hash = h.key_hash)) AS kept
            FROM oauth.clients cl
           CROSS JOIN LATERAL jsonb_array_elements(cl.jwks -> 'keys') k
            JOIN oauth.client_key_holders h ON h.key_hash = oauth.client_key_hash(k.value)
           WHERE cl.service_identity_id IS NOT NULL AND cl.state = 'active'
           GROUP BY cl.client_id, h.holder_identity_id) c
    JOIN auth.identities i ON i.identity_id = c.identity_id
    JOIN auth.identities p ON p.identity_id = c.set_up_by_identity_id
   WHERE i.state = 'active';

-- Runs with the caller's rights. The account's identity is locked first, so two changes of one
-- account follow each other, and the new person's, so nobody is named while being disabled.
CREATE FUNCTION oauth.service_account_responsible_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM FROM auth.identities i WHERE i.identity_id = NEW.identity_id FOR UPDATE;
  PERFORM FROM auth.identities i WHERE i.identity_id = NEW.responsible_identity_id FOR SHARE;
  NEW.previous_identity_id := (SELECT c.responsible_identity_id FROM oauth.current_responsibles c
                                WHERE c.identity_id = NEW.identity_id);
  IF NEW.previous_identity_id IS NULL
     OR NEW.previous_identity_id = NEW.responsible_identity_id
     OR NOT EXISTS (SELECT FROM auth.identities i WHERE i.identity_id = NEW.responsible_identity_id
                     AND i.kind = 'human' AND i.state = 'active')
     OR NOT EXISTS (SELECT FROM auth.identities i WHERE i.identity_id = NEW.changed_by_identity_id
                     AND i.kind = 'human' AND i.state = 'active') THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO02',
      MESSAGE = 'a service account is given to another active person, by a person';
  END IF;
  NEW.changed_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION oauth.service_account_responsible_guard() FROM PUBLIC;
CREATE TRIGGER service_account_responsibles_guard BEFORE INSERT ON oauth.service_account_responsibles
  FOR EACH ROW EXECUTE FUNCTION oauth.service_account_responsible_guard();
CREATE TRIGGER service_account_responsibles_append_only BEFORE UPDATE OR DELETE ON oauth.service_account_responsibles
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER service_account_responsibles_no_truncate BEFORE TRUNCATE ON oauth.service_account_responsibles
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT, INSERT ON oauth.service_account_responsibles, oauth.kept_credentials TO exdb_serve;
GRANT SELECT ON oauth.client_key_holders TO exdb_serve;
GRANT EXECUTE ON FUNCTION oauth.client_key_hash(jsonb) TO exdb_serve, exdb_worker;
GRANT SELECT ON oauth.live_service_credentials, oauth.current_responsibles TO exdb_serve, exdb_worker;
