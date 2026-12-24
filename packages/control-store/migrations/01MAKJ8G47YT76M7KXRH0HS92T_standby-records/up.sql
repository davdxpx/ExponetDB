-- What the Control Store knows before it builds a standby (ADR-0043 §7).

-- One more exclusivity domain: the steps on the servers of one cluster exclude each other.
ALTER TABLE operations.operation_locks
  DROP CONSTRAINT operation_locks_domain_key_check,
  ADD CONSTRAINT operation_locks_domain_key_check CHECK (char_length(domain_key) <= 128 AND domain_key ~
    '^(target:tgt_[0-7][0-9A-HJKMNP-TV-Z]{25}:(schema|maintenance)|cluster:cls_[0-7][0-9A-HJKMNP-TV-Z]{25}:(config|backup|replication)|node:nod_[0-7][0-9A-HJKMNP-TV-Z]{25}:packages)$');

-- The epochs of a cluster (ADR-0043 §4): a server refuses a step of a lower one. The bound is
-- what every reader of the number can hold exactly.
CREATE TABLE registry.cluster_epochs (
  cluster_id   text        NOT NULL REFERENCES registry.clusters (cluster_id) ON DELETE RESTRICT,
  epoch        bigint      NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
  operation_id text        NOT NULL UNIQUE REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  taken_at     timestamptz NOT NULL,
  PRIMARY KEY (cluster_id, epoch)
);

-- SECURITY DEFINER in all guards here: the worker need not hold UPDATE on the rows they lock.
CREATE FUNCTION registry.cluster_epoch_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_cluster record;
  v_last    bigint;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'epochs are taken under READ COMMITTED only';
  END IF;
  IF NOT EXISTS (SELECT FROM operations.operations o WHERE o.operation_id = NEW.operation_id
                    AND o.kind IN ('cluster.standby.create', 'cluster.standby.rebuild',
                                   'cluster.standby.stop', 'cluster.standby.erase')) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'an epoch is taken by an operation on a standby';
  END IF;
  SELECT c.state, c.management_mode INTO v_cluster
    FROM registry.clusters c WHERE c.cluster_id = NEW.cluster_id FOR NO KEY UPDATE;
  IF v_cluster.state IS DISTINCT FROM 'active' OR v_cluster.management_mode IS DISTINCT FROM 'agent' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'only an active cluster that the node agent manages gets an epoch';
  END IF;
  SELECT coalesce(max(e.epoch), 0) INTO v_last FROM registry.cluster_epochs e WHERE e.cluster_id = NEW.cluster_id;
  -- A gap is allowed: a Control Store that was restored goes on after what the hosts recorded.
  -- Its size is not: a host that names an absurd number must not use up all that follow.
  IF NEW.epoch <= v_last OR NEW.epoch > v_last + 1000000 THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'an epoch follows the last one of its cluster, at most a million above it';
  END IF;
  NEW.taken_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION registry.cluster_epoch_guard() FROM PUBLIC;
CREATE TRIGGER cluster_epochs_guard BEFORE INSERT ON registry.cluster_epochs
  FOR EACH ROW EXECUTE FUNCTION registry.cluster_epoch_guard();
CREATE TRIGGER cluster_epochs_no_change BEFORE UPDATE OR DELETE ON registry.cluster_epochs
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER cluster_epochs_no_truncate BEFORE TRUNCATE ON registry.cluster_epochs
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- A member without an epoch is one that a person recorded (registry.cluster.member.add): its
-- standby was made by somebody else, and it is active.
ALTER TABLE registry.cluster_members
  ADD COLUMN state text NOT NULL DEFAULT 'active' CHECK (state IN ('building', 'active', 'stopped')),
  ADD COLUMN epoch bigint,
  ADD COLUMN state_operation_id text REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  ADD COLUMN state_changed_at timestamptz,
  ADD CONSTRAINT cluster_members_epoch FOREIGN KEY (cluster_id, epoch)
    REFERENCES registry.cluster_epochs (cluster_id, epoch) ON DELETE RESTRICT,
  ADD CONSTRAINT cluster_members_state_with_epoch CHECK (
    (epoch IS NULL) = (state_operation_id IS NULL) AND (epoch IS NULL) = (state_changed_at IS NULL)
    AND (epoch IS NOT NULL OR state = 'active'));

-- The base copies (ADR-0037, ADR-0043 §7). One epoch has one copy, so an order that arrives
-- twice, or late, never starts a second one.
CREATE TABLE registry.standby_copies (
  run_id          text        PRIMARY KEY CHECK (run_id ~ '^run_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  cluster_id      text        NOT NULL REFERENCES registry.clusters (cluster_id) ON DELETE RESTRICT,
  epoch           bigint      NOT NULL,
  node_id         text        NOT NULL REFERENCES nodes.nodes (node_id) ON DELETE RESTRICT,
  operation_id    text        NOT NULL REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  start_job_id    text        CHECK (start_job_id ~ '^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  start_args_hash text        CHECK (start_args_hash ~ '^sha256:[0-9a-f]{64}$'),
  state           text        NOT NULL CHECK (state IN ('starting', 'running', 'succeeded', 'failed', 'canceled', 'lost', 'unknown')),
  started_at      timestamptz,
  finished_at     timestamptz,
  last_status_at  timestamptz,
  progress        jsonb       CHECK (jsonb_typeof(progress) = 'object' AND octet_length(progress::text) <= 16384),
  outcome         jsonb       CHECK (jsonb_typeof(outcome) = 'object' AND octet_length(outcome::text) <= 16384),
  error_code      text        CHECK (error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  created_at      timestamptz NOT NULL,
  UNIQUE (cluster_id, epoch),
  FOREIGN KEY (cluster_id, epoch) REFERENCES registry.cluster_epochs (cluster_id, epoch) ON DELETE RESTRICT,
  CHECK ((start_job_id IS NULL) = (start_args_hash IS NULL)),
  CHECK ((state IN ('succeeded', 'failed', 'canceled', 'lost')) = (finished_at IS NOT NULL)),
  CHECK (state NOT IN ('failed', 'canceled', 'lost') OR error_code IS NOT NULL),
  CHECK (state <> 'succeeded' OR (error_code IS NULL AND start_job_id IS NOT NULL))
);
CREATE UNIQUE INDEX standby_copies_one_open_per_cluster ON registry.standby_copies (cluster_id)
  WHERE state IN ('starting', 'running', 'unknown');

CREATE FUNCTION registry.standby_copy_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_server text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'members are checked under READ COMMITTED only';
    END IF;
    IF NEW.state <> 'starting' OR NEW.start_job_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a copy starts in starting, before its job';
    END IF;
    -- The locks are held to the end of the transaction: the next epoch and the member's next
    -- change wait for the copy. The cluster first, as everybody who takes both does.
    PERFORM FROM registry.clusters c WHERE c.cluster_id = NEW.cluster_id FOR NO KEY UPDATE;
    IF NEW.epoch IS DISTINCT FROM (SELECT max(e.epoch) FROM registry.cluster_epochs e WHERE e.cluster_id = NEW.cluster_id) THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a copy starts in the newest epoch of its cluster';
    END IF;
    SELECT m.server_id INTO v_server FROM registry.cluster_members m
     WHERE m.cluster_id = NEW.cluster_id AND m.removed_at IS NULL AND m.state = 'building'
       AND m.epoch = NEW.epoch AND m.state_operation_id = NEW.operation_id FOR SHARE;
    IF v_server IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a copy belongs to the member that its operation builds in this epoch';
    END IF;
    IF NOT EXISTS (SELECT FROM nodes.nodes n WHERE n.node_id = NEW.node_id AND n.server_id = v_server
                      AND n.state IN ('active', 'degraded')) THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a copy runs on the live node of the member''s server';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.run_id, NEW.cluster_id, NEW.epoch, NEW.node_id, NEW.operation_id, NEW.created_at)
     IS DISTINCT FROM (OLD.run_id, OLD.cluster_id, OLD.epoch, OLD.node_id, OLD.operation_id, OLD.created_at)
     OR OLD.start_job_id IS NOT NULL
        AND (NEW.start_job_id, NEW.start_args_hash) IS DISTINCT FROM (OLD.start_job_id, OLD.start_args_hash) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a copy keeps its identity and the job that started it';
  END IF;
  IF OLD.state IN ('succeeded', 'failed', 'canceled', 'lost') THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a finished copy never changes';
  END IF;
  IF NEW.state = 'starting' AND OLD.state <> 'starting' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a copy starts once';
  END IF;
  NEW.finished_at := CASE WHEN NEW.state IN ('succeeded', 'failed', 'canceled', 'lost') THEN clock_timestamp() END;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION registry.standby_copy_guard() FROM PUBLIC;
CREATE TRIGGER standby_copies_guard BEFORE INSERT OR UPDATE ON registry.standby_copies
  FOR EACH ROW EXECUTE FUNCTION registry.standby_copy_guard();
CREATE TRIGGER standby_copies_no_delete BEFORE DELETE ON registry.standby_copies
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER standby_copies_no_truncate BEFORE TRUNCATE ON registry.standby_copies
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- The guard of the members, with their states. A server that gets a standby is a member before
-- anything is copied, so its node does not report the cluster yet; for a recorded member the
-- rule stays as it was. The lock on the cluster is one that two members exclude each other by.
CREATE OR REPLACE FUNCTION registry.cluster_member_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_cluster record;
  v_state   text;
  v_report  jsonb;
  v_by      text;
  v_kind    text;
  v_epoch   bigint;
  v_newest  boolean;
  v_live    boolean;
  v_added   text;
  v_ours    boolean;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'members are checked under READ COMMITTED only';
  END IF;
  -- The operation that acts, and the epoch it took for this cluster, if any.
  v_by := CASE WHEN TG_OP = 'INSERT' THEN NEW.added_by_operation_id
               ELSE coalesce(NEW.removed_by_operation_id, NEW.state_operation_id) END;
  SELECT o.kind, e.epoch INTO v_kind, v_epoch FROM operations.operations o
    LEFT JOIN registry.cluster_epochs e ON e.operation_id = o.operation_id AND e.cluster_id = NEW.cluster_id
   WHERE o.operation_id = v_by;
  -- A host refuses a step of any epoch but the newest, so nothing begins or ends in an older one.
  v_newest := v_epoch = (SELECT max(e.epoch) FROM registry.cluster_epochs e WHERE e.cluster_id = NEW.cluster_id);

  IF TG_OP = 'UPDATE' THEN
    IF (NEW.added_by_operation_id, NEW.cluster_id, NEW.server_id, NEW.added_at)
       IS DISTINCT FROM (OLD.added_by_operation_id, OLD.cluster_id, OLD.server_id, OLD.added_at)
       OR OLD.removed_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member of a cluster changes only its state and by its removal, once';
    END IF;
    -- An open copy still writes the data the next state would be about.
    IF EXISTS (SELECT FROM registry.standby_copies r WHERE r.cluster_id = NEW.cluster_id
                  AND r.state IN ('starting', 'running', 'unknown')) THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member does not change while a copy of its cluster is open';
    END IF;
    PERFORM FROM nodes.nodes n
      WHERE n.server_id = NEW.server_id AND n.state IN ('active', 'degraded') FOR SHARE;
    v_live := FOUND;
    -- What can be in the place: a standby that somebody else made (the member was recorded), or
    -- one of ours, from the first copy that succeeded on this server.
    SELECT o.kind INTO v_added FROM operations.operations o WHERE o.operation_id = OLD.added_by_operation_id;
    v_ours := EXISTS (SELECT FROM registry.standby_copies r JOIN nodes.nodes n ON n.node_id = r.node_id
                       WHERE r.cluster_id = OLD.cluster_id AND n.server_id = OLD.server_id
                         AND r.state = 'succeeded' AND r.created_at >= OLD.added_at);
    IF NEW.removed_by_operation_id IS NOT NULL THEN
      IF (NEW.state, NEW.epoch, NEW.state_operation_id, NEW.state_changed_at)
         IS DISTINCT FROM (OLD.state, OLD.epoch, OLD.state_operation_id, OLD.state_changed_at) THEN
        RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a removed member keeps its last state';
      END IF;
      -- A standby that ExponetDB built has a slot on the primary, so it is stopped first, and data,
      -- so it is erased. By record it ends only when no agent is left that could erase it. The
      -- operation that began to build it may take back what never became one.
      IF NOT coalesce(CASE v_kind
           WHEN 'registry.cluster.member.remove' THEN OLD.state = 'active' AND NOT v_ours OR OLD.state = 'stopped' AND NOT v_live
           WHEN 'cluster.standby.erase'          THEN OLD.state = 'stopped' AND v_newest AND v_epoch > OLD.epoch
           WHEN 'cluster.standby.create'         THEN OLD.state = 'building' AND v_by = OLD.added_by_operation_id
                                                      AND v_by = OLD.state_operation_id
         END, false) THEN
        RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member is removed by its own registry.cluster.member.remove operation, or as a stopped standby whose data is erased';
      END IF;
      NEW.removed_at := clock_timestamp();
      RETURN NEW;
    END IF;
    IF NOT coalesce(v_newest AND NEW.epoch = v_epoch AND CASE
         WHEN NEW.state = 'building' THEN v_kind = 'cluster.standby.rebuild' AND v_epoch > coalesce(OLD.epoch, 0)
         WHEN v_kind = 'cluster.standby.stop' THEN NEW.state = 'stopped' AND (OLD.state = 'building' OR OLD.state = 'active' AND v_ours)
                                                   AND v_epoch > OLD.epoch
         -- The operation that builds ends its work with what the host found in the place: its own
         -- copy, or after a failed rebuild the standby from before, running or not.
         ELSE OLD.state = 'building' AND v_by = OLD.state_operation_id
              AND (v_ours OR v_added = 'registry.cluster.member.add')
       END, false) THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member changes its state by the operation of that step, in the epoch it took';
    END IF;
    IF NEW.state = 'building' THEN
      IF NOT v_live THEN
        RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a standby is built on a server with a live node';
      END IF;
      -- Only a cluster from before the rule has two; building one would lock the other out.
      IF EXISTS (SELECT FROM registry.cluster_members m WHERE m.cluster_id = NEW.cluster_id
                    AND m.server_id <> NEW.server_id AND m.removed_at IS NULL) THEN
        RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a cluster has one member for now, and another one is there';
      END IF;
    END IF;
    NEW.removed_at := NULL;
    NEW.state_changed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF NEW.removed_at IS NOT NULL OR NEW.removed_by_operation_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member starts not removed';
  END IF;
  IF NOT coalesce(CASE v_kind
       WHEN 'registry.cluster.member.add' THEN NEW.state = 'active' AND NEW.epoch IS NULL AND NEW.state_operation_id IS NULL
       WHEN 'cluster.standby.create'      THEN NEW.state = 'building' AND v_newest AND NEW.epoch = v_epoch AND NEW.state_operation_id = v_by
     END, false) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a member is added by its own registry.cluster.member.add operation, or by the operation that builds it in its epoch';
  END IF;
  SELECT c.server_id, c.state, c.management_mode, c.system_identifier INTO v_cluster
    FROM registry.clusters c WHERE c.cluster_id = NEW.cluster_id FOR NO KEY UPDATE;
  IF v_cluster.state IS DISTINCT FROM 'active' OR v_cluster.management_mode IS DISTINCT FROM 'agent' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'only an active cluster that the node agent manages gets a member';
  END IF;
  IF v_cluster.server_id = NEW.server_id THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'the server of a cluster is its primary, not a member';
  END IF;
  -- One for now: every standby of a cluster would log in with the same role, and building one
  -- renews its password. Not an index, so that a cluster that has two already stays valid.
  IF EXISTS (SELECT FROM registry.cluster_members m WHERE m.cluster_id = NEW.cluster_id AND m.removed_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a cluster has one member for now, and this one has it already';
  END IF;
  SELECT s.state INTO v_state FROM registry.servers s WHERE s.server_id = NEW.server_id FOR SHARE;
  IF v_state IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXG06', MESSAGE = 'a retired server becomes no member of a cluster';
  END IF;
  SELECT n.clusters INTO v_report FROM nodes.nodes n
   WHERE n.server_id = NEW.server_id AND n.state IN ('active', 'degraded') FOR SHARE;
  IF NEW.state = 'building' THEN
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'a standby is built on a server with a live node';
    END IF;
    NEW.state_changed_at := clock_timestamp();
  ELSE
    IF v_report IS NULL OR (SELECT count(*) FROM jsonb_array_elements(v_report) r
         WHERE jsonb_typeof(r) = 'object' AND r ->> 'systemIdentifier' = v_cluster.system_identifier) <> 1 THEN
      RAISE EXCEPTION USING ERRCODE = 'EXG07', MESSAGE = 'the live node of the member''s server reports the cluster''s system identifier exactly once';
    END IF;
    NEW.state_changed_at := NULL;
  END IF;
  NEW.added_at := clock_timestamp();
  RETURN NEW;
END
$fn$;

GRANT SELECT ON registry.cluster_epochs, registry.standby_copies TO exdb_serve, exdb_worker;
GRANT INSERT (cluster_id, epoch, operation_id) ON registry.cluster_epochs TO exdb_worker;
GRANT INSERT (state, epoch, state_operation_id) ON registry.cluster_members TO exdb_worker;
GRANT UPDATE (state, epoch, state_operation_id) ON registry.cluster_members TO exdb_worker;
GRANT INSERT (run_id, cluster_id, epoch, node_id, operation_id, state) ON registry.standby_copies TO exdb_worker;
GRANT UPDATE (start_job_id, start_args_hash, state, started_at, last_status_at, progress, outcome, error_code)
  ON registry.standby_copies TO exdb_worker;
