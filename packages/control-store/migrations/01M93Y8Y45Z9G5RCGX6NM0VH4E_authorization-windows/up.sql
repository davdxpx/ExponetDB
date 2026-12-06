-- Maturation D-8: authorization windows. Owner: exdb_migrate. serve creates, uses and revokes
-- windows; the guards decide on the database clock what a row may become.

-- A CLI step-up may now be bound to the creation of a window for a set of plans (binding v2: the
-- set's digest is part of binding_digest; plan_id, plan_hash and token_id stay empty).
ALTER TABLE stepup.step_ups DROP CONSTRAINT step_ups_action_check;
ALTER TABLE stepup.step_ups ADD CONSTRAINT step_ups_action_check
  CHECK (action IN ('plan.apply', 'node.enrollment_token.reveal', 'authorization_window.create'));

CREATE TABLE approvals.authorization_windows (
  window_id        text        PRIMARY KEY CHECK (window_id ~ '^awn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  identity_id      text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  client_kind      text        NOT NULL CHECK (client_kind IN ('web', 'cli')),
  session_id       text        REFERENCES auth.web_sessions (session_id) ON DELETE RESTRICT,
  reauth_event_id  text        REFERENCES auth.reauth_events (reauth_event_id) ON DELETE RESTRICT,
  grant_id         text        REFERENCES oauth.grants (grant_id) ON DELETE RESTRICT,
  step_up_id       text        REFERENCES stepup.step_ups (step_up_id) ON DELETE RESTRICT,
  max_class        text        NOT NULL CHECK (max_class IN ('low', 'standard', 'high')),
  tiers            text[]      NOT NULL CHECK (tiers <@ ARRAY['prod', 'nonprod', 'unknown']::text[]
                                               AND cardinality(tiers) BETWEEN 1 AND 3),
  actions          text[]      NOT NULL CHECK (actions = ARRAY['plan.apply']::text[]),
  digest           text        NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  policy_version   text        NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 256),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at       timestamptz NOT NULL,
  max_uses         integer     NOT NULL CHECK (max_uses BETWEEN 1 AND 25),
  uses             integer     NOT NULL DEFAULT 0 CHECK (uses >= 0 AND uses <= max_uses),
  revoked_at       timestamptz,
  revoked_by       text        CHECK (revoked_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  -- The Web App proves presence with its session's proof; the CLI with a confirmed step-up of its grant.
  CHECK ((client_kind = 'web') = (session_id IS NOT NULL AND reauth_event_id IS NOT NULL
                                  AND grant_id IS NULL AND step_up_id IS NULL)),
  CHECK ((client_kind = 'cli') = (grant_id IS NOT NULL AND step_up_id IS NOT NULL
                                  AND session_id IS NULL AND reauth_event_id IS NULL))
);
CREATE INDEX authorization_windows_by_identity ON approvals.authorization_windows (identity_id, expires_at DESC);

CREATE TABLE approvals.authorization_window_plans (
  window_id  text        NOT NULL REFERENCES approvals.authorization_windows (window_id) ON DELETE RESTRICT,
  plan_id    text        NOT NULL REFERENCES operations.plans (plan_id) ON DELETE RESTRICT,
  plan_hash  text        NOT NULL CHECK (plan_hash ~ '^sha256:'),
  used_at    timestamptz,
  PRIMARY KEY (window_id, plan_id)
);
CREATE INDEX authorization_window_plans_by_plan ON approvals.authorization_window_plans (plan_id);

-- A window is born with a fresh proof of its live person, unused and unrevoked, lasting at most
-- 15 minutes from the database time of its insert. Afterwards it only counts a use (one at a time,
-- before it expires, while it is not revoked) or is revoked once; everything else is fixed.
CREATE FUNCTION approvals.authorization_window_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  proof timestamptz;
  requested interval;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'an authorization window is never deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT FROM auth.identities i
                    WHERE i.identity_id = NEW.identity_id AND i.kind = 'human' AND i.state = 'active') THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'an authorization window belongs to an active human';
    END IF;
    IF NEW.client_kind = 'web' THEN
      IF NOT EXISTS (SELECT FROM auth.web_sessions s
                      WHERE s.session_id = NEW.session_id AND s.identity_id = NEW.identity_id
                        AND s.revoked_at IS NULL AND s.assurance = 'full'
                        AND s.absolute_expires_at > clock_timestamp()
                        AND s.last_seen_at + interval '30 minutes' > clock_timestamp()) THEN
        RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a window is created through an own live Web App session';
      END IF;
      SELECT r.occurred_at INTO proof FROM auth.reauth_events r
       WHERE r.reauth_event_id = NEW.reauth_event_id AND r.identity_id = NEW.identity_id
         AND (r.session_id = NEW.session_id OR r.session_id IS NULL)
         AND r.method IN ('passkey', 'totp');
    ELSE
      IF NOT EXISTS (SELECT FROM oauth.grants g
                      WHERE g.grant_id = NEW.grant_id AND g.identity_id = NEW.identity_id
                        AND g.state = 'active' AND g.client_kind = 'cli') THEN
        RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a CLI window belongs to an active CLI grant of its person';
      END IF;
      SELECT s.reauth_at INTO proof FROM stepup.step_ups s
       WHERE s.step_up_id = NEW.step_up_id AND s.identity_id = NEW.identity_id AND s.grant_id = NEW.grant_id
         AND s.action = 'authorization_window.create' AND s.state = 'confirmed'
         AND s.receipt_expires_at > clock_timestamp();
    END IF;
    IF proof IS NULL OR proof < clock_timestamp() - interval '300 seconds' THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01',
        MESSAGE = 'an authorization window needs a passkey or TOTP proof of at most 300 seconds';
    END IF;
    IF NEW.uses <> 0 OR NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a window starts unused and unrevoked';
    END IF;
    requested := NEW.expires_at - NEW.created_at;
    NEW.created_at := clock_timestamp();
    NEW.expires_at := NEW.created_at + least(greatest(requested, interval '1 second'), interval '15 minutes');
    RETURN NEW;
  END IF;
  IF (NEW.window_id, NEW.identity_id, NEW.client_kind, NEW.session_id, NEW.reauth_event_id, NEW.grant_id,
      NEW.step_up_id, NEW.max_class, NEW.tiers, NEW.actions, NEW.digest, NEW.policy_version,
      NEW.created_at, NEW.expires_at, NEW.max_uses)
     IS DISTINCT FROM
     (OLD.window_id, OLD.identity_id, OLD.client_kind, OLD.session_id, OLD.reauth_event_id, OLD.grant_id,
      OLD.step_up_id, OLD.max_class, OLD.tiers, OLD.actions, OLD.digest, OLD.policy_version,
      OLD.created_at, OLD.expires_at, OLD.max_uses) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'an authorization window keeps what it was created with';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a revoked window never changes';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    IF NEW.uses <> OLD.uses THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a revocation counts no use';
    END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.uses <> OLD.uses + 1 OR OLD.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'EXR01',
      MESSAGE = 'a window counts one use at a time, before it expires and while it is not revoked';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION approvals.authorization_window_guard() FROM PUBLIC;
CREATE TRIGGER authorization_windows_guard BEFORE INSERT OR UPDATE OR DELETE ON approvals.authorization_windows
  FOR EACH ROW EXECUTE FUNCTION approvals.authorization_window_guard();
CREATE TRIGGER authorization_windows_no_truncate BEFORE TRUNCATE ON approvals.authorization_windows
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- The list is written in the window's own creating transaction: each plan is the window
-- person's own active plan at its current hash, up to max_uses plans. Afterwards a listed plan
-- is marked used once, together with the window's use count, while the window holds.
CREATE FUNCTION approvals.authorization_window_plan_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  w approvals.authorization_windows%ROWTYPE;
  listed integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a window''s plan list never shrinks';
  END IF;
  SELECT * INTO w FROM approvals.authorization_windows WHERE window_id = NEW.window_id;
  IF TG_OP = 'INSERT' THEN
    IF w.window_id IS NULL
       OR (SELECT x.xmin FROM approvals.authorization_windows x WHERE x.window_id = NEW.window_id)::text
          <> pg_current_xact_id()::xid::text THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a window''s plans are listed when it is created';
    END IF;
    IF NOT EXISTS (SELECT FROM operations.plans p
                    WHERE p.plan_id = NEW.plan_id AND p.plan_hash = NEW.plan_hash AND p.state = 'active'
                      AND p.actor_kind = 'human' AND p.actor_id = w.identity_id
                      AND p.client_kind = w.client_kind) THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01',
        MESSAGE = 'a window lists its person''s own active plans at their current hash, made through its client';
    END IF;
    SELECT count(*) INTO listed FROM approvals.authorization_window_plans WHERE window_id = NEW.window_id;
    IF listed >= w.max_uses OR NEW.used_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a window lists at most max_uses unused plans';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.window_id, NEW.plan_id, NEW.plan_hash) IS DISTINCT FROM (OLD.window_id, OLD.plan_id, OLD.plan_hash)
     OR OLD.used_at IS NOT NULL OR NEW.used_at IS NULL
     OR w.revoked_at IS NOT NULL OR w.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'EXR01', MESSAGE = 'a listed plan is used once, while its window holds';
  END IF;
  NEW.used_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION approvals.authorization_window_plan_guard() FROM PUBLIC;
CREATE TRIGGER authorization_window_plans_guard BEFORE INSERT OR UPDATE OR DELETE ON approvals.authorization_window_plans
  FOR EACH ROW EXECUTE FUNCTION approvals.authorization_window_plan_guard();
CREATE TRIGGER authorization_window_plans_no_truncate BEFORE TRUNCATE ON approvals.authorization_window_plans
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT, INSERT ON approvals.authorization_windows TO exdb_serve;
GRANT UPDATE (uses, revoked_at, revoked_by) ON approvals.authorization_windows TO exdb_serve;
GRANT SELECT, INSERT ON approvals.authorization_window_plans TO exdb_serve;
GRANT UPDATE (used_at) ON approvals.authorization_window_plans TO exdb_serve;
GRANT SELECT ON approvals.authorization_windows, approvals.authorization_window_plans TO exdb_worker;
