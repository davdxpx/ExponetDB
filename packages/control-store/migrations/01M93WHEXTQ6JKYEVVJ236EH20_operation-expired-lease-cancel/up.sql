-- STB-02: serve may cancel a queued operation whose worker lease has run out (a worker crashed
-- or gave up between its claim and its start). Owner: exdb_migrate. The guard of the
-- operation-force-release bundle, unchanged except for that one case: the cancel clears the
-- expired lease in the guard (serve has no grant on the lease columns); a live lease still
-- refuses serve.
CREATE OR REPLACE FUNCTION operations.operation_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('awaiting_approval', 'queued')
       OR NOT operations.state_admits(NEW.state, NEW.apply_outcome, NEW.verification_outcome)
       OR NEW.lease_owner IS NOT NULL OR NEW.attempt <> 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'an operation starts awaiting approval or queued, unleased';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (NEW.operation_id, NEW.plan_id, NEW.kind, NEW.kind_version, NEW.actor_kind, NEW.actor_id,
      NEW.client_kind, NEW.client_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.operation_id, OLD.plan_id, OLD.kind, OLD.kind_version, OLD.actor_kind, OLD.actor_id,
      OLD.client_kind, OLD.client_id, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'operation identity is immutable';
  END IF;
  IF OLD.state IN ('succeeded', 'failed', 'verification_failed', 'canceled') THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'a finished operation never changes';
  END IF;
  IF NEW.state <> OLD.state AND NOT (operations.transition_allowed(OLD.state, NEW.state)
                                     OR operations.recovery_transition_allowed(OLD.state, NEW.state)
                                     OR operations.release_transition_allowed(OLD.state, NEW.state)) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'operation state transition not allowed';
  END IF;
  IF NOT operations.state_admits(NEW.state, NEW.apply_outcome, NEW.verification_outcome) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'outcomes do not match the operation state';
  END IF;
  -- STB-02: serve's cancel of a queued operation whose lease ran out clears that lease here; serve
  -- has no grant on the lease columns, and a lease nobody renews no longer protects a start.
  IF current_user = 'exdb_serve' AND OLD.state = 'queued' AND NEW.state = 'canceled'
     AND OLD.lease_owner IS NOT NULL AND OLD.lease_expires_at < clock_timestamp()
     AND NEW.lease_owner IS NOT DISTINCT FROM OLD.lease_owner THEN
    NEW.lease_owner := NULL;
    NEW.lease_expires_at := NULL;
  END IF;
  IF NEW.state IN ('succeeded', 'failed', 'verification_failed', 'canceled') AND NEW.lease_owner IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'a finished operation holds no lease';
  END IF;
  IF NEW.state IN ('running', 'verifying', 'needs_reconciliation') AND NEW.lease_owner IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO01', MESSAGE = 'a working operation needs a lease';
  END IF;
  -- serve decides approvals and cancellations before execution; everything
  -- from execution on belongs to the worker.
  IF current_user = 'exdb_serve'
     AND NOT (OLD.state IN ('awaiting_approval', 'queued') AND NEW.state IN ('queued', 'canceled')
              AND (OLD.lease_owner IS NULL
                   OR (OLD.state = 'queued' AND NEW.state = 'canceled'
                       AND OLD.lease_expires_at < clock_timestamp()))) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXO02', MESSAGE = 'serve may only approve or cancel an operation that has not started';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
