-- The members of a cluster (ADR-0043 §1): the servers that hold a standby. The
-- primary is registry.clusters.server_id and never a row here. What is observed
-- (role, lag, slot) is not stored: the registry says what a person approved.
CREATE TABLE registry.cluster_members (
  added_by_operation_id   text        PRIMARY KEY REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  cluster_id              text        NOT NULL REFERENCES registry.clusters (cluster_id) ON DELETE RESTRICT,
  server_id               text        NOT NULL REFERENCES registry.servers (server_id) ON DELETE RESTRICT,
  added_at                timestamptz NOT NULL,
  removed_at              timestamptz,
  removed_by_operation_id text        UNIQUE REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  CHECK ((removed_at IS NULL) = (removed_by_operation_id IS NULL))
);
CREATE UNIQUE INDEX cluster_members_one_live ON registry.cluster_members (cluster_id, server_id)
  WHERE removed_at IS NULL;
CREATE INDEX cluster_members_by_server ON registry.cluster_members (server_id) WHERE removed_at IS NULL;

-- SECURITY DEFINER: the worker need not hold UPDATE on the rows it locks. The locks are
-- FOR SHARE and held to the end of the transaction: a change of the cluster's server or
-- state, a retirement and a revocation of the node wait for the member, or it waits for
-- them, and the second one reads what the first one wrote.
CREATE FUNCTION registry.cluster_member_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_cluster record;
  v_state   text;
  v_report  jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.added_by_operation_id, NEW.cluster_id, NEW.server_id, NEW.added_at)
       IS DISTINCT FROM (OLD.added_by_operation_id, OLD.cluster_id, OLD.server_id, OLD.added_at)
       OR OLD.removed_at IS NOT NULL OR NEW.removed_by_operation_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member of a cluster changes only by its removal, once';
    END IF;
    IF NOT EXISTS (SELECT FROM operations.operations o WHERE o.operation_id = NEW.removed_by_operation_id
                      AND o.kind = 'registry.cluster.member.remove') THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member is removed by its own registry.cluster.member.remove operation';
    END IF;
    NEW.removed_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.removed_at IS NOT NULL OR NEW.removed_by_operation_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member starts not removed';
  END IF;
  IF NOT EXISTS (SELECT FROM operations.operations o WHERE o.operation_id = NEW.added_by_operation_id
                    AND o.kind = 'registry.cluster.member.add') THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member is added by its own registry.cluster.member.add operation';
  END IF;
  SELECT c.server_id, c.state, c.management_mode, c.system_identifier INTO v_cluster
    FROM registry.clusters c WHERE c.cluster_id = NEW.cluster_id FOR SHARE;
  IF v_cluster.state IS DISTINCT FROM 'active' OR v_cluster.management_mode IS DISTINCT FROM 'agent' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'only an active cluster that the node agent manages gets a member';
  END IF;
  IF v_cluster.server_id = NEW.server_id THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'the server of a cluster is its primary, not a member';
  END IF;
  SELECT s.state INTO v_state FROM registry.servers s WHERE s.server_id = NEW.server_id FOR SHARE;
  IF v_state IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG06', MESSAGE = 'a retired server becomes no member of a cluster';
  END IF;
  SELECT n.clusters INTO v_report FROM nodes.nodes n
   WHERE n.server_id = NEW.server_id AND n.state IN ('active', 'degraded') FOR SHARE;
  IF v_report IS NULL OR (SELECT count(*) FROM jsonb_array_elements(v_report) r
       WHERE jsonb_typeof(r) = 'object' AND r ->> 'systemIdentifier' = v_cluster.system_identifier) <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'the live node of the member''s server reports the cluster''s system identifier exactly once';
  END IF;
  NEW.added_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION registry.cluster_member_guard() FROM PUBLIC;
CREATE TRIGGER cluster_members_guard BEFORE INSERT OR UPDATE ON registry.cluster_members
  FOR EACH ROW EXECUTE FUNCTION registry.cluster_member_guard();
CREATE TRIGGER cluster_members_no_delete BEFORE DELETE ON registry.cluster_members
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER cluster_members_no_truncate BEFORE TRUNCATE ON registry.cluster_members
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- The other side of the same rules. The updated row is locked before these run, so a member
-- written meanwhile is committed; only READ COMMITTED reads it then, an older snapshot would not.
CREATE FUNCTION registry.cluster_keeps_members() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'members are checked under READ COMMITTED only';
  END IF;
  IF NEW.state = 'retired' AND EXISTS (SELECT FROM registry.cluster_members m
       WHERE m.cluster_id = NEW.cluster_id AND m.removed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a cluster with a member is not retired';
  END IF;
  IF EXISTS (SELECT FROM registry.cluster_members m
       WHERE m.cluster_id = NEW.cluster_id AND m.server_id = NEW.server_id AND m.removed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member of a cluster does not become its server while it is a member';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION registry.cluster_keeps_members() FROM PUBLIC;
CREATE TRIGGER clusters_members_guard BEFORE UPDATE ON registry.clusters
  FOR EACH ROW WHEN (NEW.state IS DISTINCT FROM OLD.state OR NEW.server_id IS DISTINCT FROM OLD.server_id)
  EXECUTE FUNCTION registry.cluster_keeps_members();

CREATE FUNCTION registry.server_keeps_membership() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'members are checked under READ COMMITTED only';
  END IF;
  IF EXISTS (SELECT FROM registry.cluster_members m WHERE m.server_id = NEW.server_id AND m.removed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG06', MESSAGE = 'a server that is a member of a cluster is not retired';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION registry.server_keeps_membership() FROM PUBLIC;
CREATE TRIGGER servers_members_guard BEFORE UPDATE ON registry.servers
  FOR EACH ROW WHEN (NEW.state = 'retired' AND OLD.state <> 'retired')
  EXECUTE FUNCTION registry.server_keeps_membership();

-- Every cluster whose data a server holds: its own clusters and those it is a member of.
CREATE VIEW registry.server_clusters AS
SELECT c.server_id, c.cluster_id, 'primary'::text AS held_as
  FROM registry.clusters c WHERE c.server_id IS NOT NULL
UNION ALL
SELECT m.server_id, m.cluster_id, 'member'::text
  FROM registry.cluster_members m WHERE m.removed_at IS NULL;

-- Server tier: the highest tier of the clusters whose data it holds.
CREATE OR REPLACE VIEW registry.server_tiers AS
SELECT s.server_id,
       CASE WHEN bool_or(ct.derived_tier = 'prod') THEN 'prod'
            WHEN bool_or(ct.derived_tier = 'nonprod') THEN 'nonprod' END AS derived_tier
  FROM registry.servers s
  LEFT JOIN registry.server_clusters sc ON sc.server_id = s.server_id
  LEFT JOIN registry.cluster_tiers ct ON ct.cluster_id = sc.cluster_id
 GROUP BY s.server_id;

GRANT SELECT ON registry.cluster_members, registry.server_clusters TO exdb_serve, exdb_worker;
GRANT INSERT (added_by_operation_id, cluster_id, server_id, added_at) ON registry.cluster_members TO exdb_worker;
GRANT UPDATE (removed_at, removed_by_operation_id) ON registry.cluster_members TO exdb_worker;
