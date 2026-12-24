-- One agent identity on two hosts (enrollment.md §6). Owner: exdb_migrate.
CREATE SCHEMA node_identity AUTHORIZATION exdb_migrate;
REVOKE ALL ON SCHEMA node_identity FROM PUBLIC;
GRANT USAGE ON SCHEMA node_identity TO exdb_gateway, exdb_serve;

-- Certificates whose successor the node has used, by hash. A certificate that
-- was replaced and never succeeded in use (an answer lost on the way, a crash
-- before the agent stored it) is never here: a single agent may still hold it.
CREATE TABLE node_identity.retired_certificates (
  node_id            text        NOT NULL REFERENCES nodes.nodes (node_id) ON DELETE RESTRICT,
  certificate_sha256 bytea       NOT NULL CHECK (octet_length(certificate_sha256) = 32),
  retired_at         timestamptz NOT NULL,
  PRIMARY KEY (node_id, certificate_sha256)
);

-- When a retired certificate of a node was presented again.
CREATE TABLE node_identity.duplicates (
  node_id       text        PRIMARY KEY REFERENCES nodes.nodes (node_id) ON DELETE RESTRICT,
  first_seen_at timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL CHECK (last_seen_at >= first_seen_at)
);

-- `nodes.served_node` of the nodes bundle, with the same signature, owner and
-- refusals, and one more line: where it retires the replaced certificate, it
-- keeps the hash. TLS refuses a node certificate after 72 hours, so a hash
-- older than that is of no use. It runs inside the gateway's functions, which
-- are the owner's.
CREATE OR REPLACE FUNCTION nodes.served_node(p_node_id text, p_certificate bytea, p_allow_pending boolean) RETURNS nodes.nodes
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  n nodes.nodes%ROWTYPE;
BEGIN
  SELECT * INTO n FROM nodes.nodes WHERE node_id = p_node_id FOR UPDATE;
  IF NOT FOUND OR p_certificate IS NULL
     OR NOT (n.certificate = p_certificate OR coalesce(n.previous_certificate = p_certificate, false))
     OR NOT (n.state IN ('active', 'degraded') OR (coalesce(p_allow_pending, false) AND n.state = 'pending_binding')) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXN06', MESSAGE = 'the certificate is not this node''s current one, or the node is not served';
  END IF;
  -- The first use of a renewed certificate retires the one it replaced.
  IF n.previous_certificate IS NOT NULL AND n.certificate = p_certificate THEN
    UPDATE nodes.nodes SET previous_certificate = NULL WHERE node_id = p_node_id;
    DELETE FROM node_identity.retired_certificates r
     WHERE r.node_id = p_node_id AND r.retired_at < clock_timestamp() - interval '4 days';
    INSERT INTO node_identity.retired_certificates (node_id, certificate_sha256, retired_at)
    VALUES (p_node_id, sha256(n.previous_certificate), clock_timestamp())
    ON CONFLICT (node_id, certificate_sha256) DO NOTHING;
  END IF;
  RETURN n;
END
$fn$;

-- The gateway asks after it refused a certificate. Returns the node's server
-- when this is the first time, else NULL. Five minutes: requests in flight at
-- the renewal (a long poll lasts at most 25 seconds) still carry the old
-- certificate and say nothing.
CREATE FUNCTION node_identity.note_refused(p_node_id text, p_certificate bytea) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_server_id text;
  now_ timestamptz := clock_timestamp();
BEGIN
  SELECT n.server_id INTO v_server_id
    FROM nodes.nodes n
    JOIN node_identity.retired_certificates r ON r.node_id = n.node_id
   WHERE n.node_id = p_node_id AND n.state IN ('active', 'degraded')
     AND r.certificate_sha256 = sha256(p_certificate)
     AND r.retired_at < now_ - interval '5 minutes';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO node_identity.duplicates (node_id, first_seen_at, last_seen_at)
  VALUES (p_node_id, now_, now_) ON CONFLICT (node_id) DO NOTHING;
  IF FOUND THEN
    RETURN v_server_id;
  END IF;
  UPDATE node_identity.duplicates SET last_seen_at = now_
   WHERE node_id = p_node_id AND last_seen_at < now_ - interval '1 minute';
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION node_identity.note_refused(text, bytea) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION node_identity.note_refused(text, bytea) TO exdb_gateway;
GRANT SELECT ON node_identity.duplicates TO exdb_serve;
