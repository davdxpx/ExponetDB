-- Break-glass v2 lifecycle (break-glass.md §8.3). Owner: exdb_migrate. Every table here is
-- insert-only; nothing is updated or deleted. The frozen breakglass.grants keeps its guard: a
-- revocation sets revoked_at once, through the trigger of breakglass.revocations only.

-- An activation: one person, one reason, 1 to 5 targets (one grant per target).
CREATE TABLE breakglass.activations (
  activation_id     text        PRIMARY KEY CHECK (activation_id ~ '^bga_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  identity_id       text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  incident_ref      text        CHECK (incident_ref IS NULL OR incident_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,63}$'),
  risk_tier         text        NOT NULL CHECK (risk_tier IN ('elevated', 'high', 'critical')),
  notification_mode text        NOT NULL CHECK (notification_mode IN ('external', 'degraded_acknowledged')),
  client_kind       text        NOT NULL CHECK (client_kind IN ('web', 'cli')),
  reauth_at         timestamptz,
  based_on_plan_id  text        CHECK (based_on_plan_id IS NULL OR based_on_plan_id ~ '^pln_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  reason_sha256     text        NOT NULL CHECK (reason_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  target_count      integer     NOT NULL CHECK (target_count BETWEEN 1 AND 5),
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX activations_by_identity ON breakglass.activations (identity_id, created_at);

CREATE TABLE breakglass.grant_activation (
  grant_id      text PRIMARY KEY REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  activation_id text NOT NULL REFERENCES breakglass.activations (activation_id) ON DELETE RESTRICT
);
CREATE INDEX grant_activation_by_activation ON breakglass.grant_activation (activation_id);

-- A revocation. kind system has no person; a person's revocation names who.
CREATE TABLE breakglass.revocations (
  grant_id    text        PRIMARY KEY REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  revoked_by  text        REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  kind        text        NOT NULL CHECK (kind IN ('self', 'owner', 'admin', 'system')),
  cause       text        NOT NULL CHECK (cause IN ('manual', 'emergency_stop', 'identity_disabled',
                                                    'identity_erased', 'role_removed', 'sessions_revoked')),
  reason      text        CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'system') = (revoked_by IS NULL)),
  CHECK ((kind = 'system') = (cause IN ('identity_disabled', 'identity_erased', 'role_removed', 'sessions_revoked')))
);

-- The uses of a grant: one row per counted use, numbered as the grant counted it.
CREATE TABLE breakglass.uses (
  grant_id     text        NOT NULL REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  use_no       integer     NOT NULL CHECK (use_no >= 1),
  plan_id      text        NOT NULL REFERENCES operations.plans (plan_id) ON DELETE RESTRICT,
  operation_id text        NOT NULL UNIQUE REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  used_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (grant_id, use_no)
);

-- Lifecycle events: once-only kinds are unique per grant.
CREATE TABLE breakglass.events (
  event_id bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  grant_id text        NOT NULL REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  kind     text        NOT NULL CHECK (kind IN ('expired', 'review_due', 'review_overdue', 'escalated',
                                                'plans_invalidated', 'operations_stopped', 'revocation_audited')),
  at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  detail   jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object' AND octet_length(detail::text) <= 4096)
);
CREATE UNIQUE INDEX events_once ON breakglass.events (grant_id, kind)
  WHERE kind IN ('expired', 'review_due', 'review_overdue', 'escalated', 'revocation_audited');
CREATE INDEX events_by_grant ON breakglass.events (grant_id, event_id);

-- Insert-only, with the database's clock.
CREATE FUNCTION breakglass.lifecycle_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'break-glass lifecycle records are never changed or deleted' USING ERRCODE = 'EXO11';
  END IF;
  IF TG_TABLE_NAME = 'activations' THEN
    NEW.created_at := clock_timestamp();
  ELSIF TG_TABLE_NAME = 'revocations' THEN
    NEW.recorded_at := clock_timestamp();
  ELSIF TG_TABLE_NAME = 'uses' THEN
    NEW.used_at := clock_timestamp();
    IF NOT EXISTS (SELECT FROM breakglass.grants g WHERE g.grant_id = NEW.grant_id AND g.uses = NEW.use_no) THEN
      RAISE EXCEPTION 'a use is recorded with the use count the grant counted' USING ERRCODE = 'EXO11';
    END IF;
  ELSIF TG_TABLE_NAME = 'events' THEN
    NEW.at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.lifecycle_guard() FROM PUBLIC;
CREATE TRIGGER activations_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.activations
  FOR EACH ROW EXECUTE FUNCTION breakglass.lifecycle_guard();
CREATE TRIGGER grant_activation_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.grant_activation
  FOR EACH ROW EXECUTE FUNCTION breakglass.lifecycle_guard();
CREATE TRIGGER revocations_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.revocations
  FOR EACH ROW EXECUTE FUNCTION breakglass.lifecycle_guard();
CREATE TRIGGER uses_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.uses
  FOR EACH ROW EXECUTE FUNCTION breakglass.lifecycle_guard();
CREATE TRIGGER events_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.events
  FOR EACH ROW EXECUTE FUNCTION breakglass.lifecycle_guard();
CREATE TRIGGER activations_no_truncate BEFORE TRUNCATE ON breakglass.activations
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER grant_activation_no_truncate BEFORE TRUNCATE ON breakglass.grant_activation
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER revocations_no_truncate BEFORE TRUNCATE ON breakglass.revocations
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER uses_no_truncate BEFORE TRUNCATE ON breakglass.uses
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON breakglass.events
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- A revocation sets the grant's revoked_at to its own time, once: a grant already revoked (or a
-- revocation of an unknown grant) refuses the revocation. Owned by exdb_migrate, so the worker
-- (whose access changes revoke grants) needs no update right on the frozen table.
CREATE FUNCTION breakglass.revocation_apply() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  UPDATE breakglass.grants SET revoked_at = NEW.recorded_at
   WHERE grant_id = NEW.grant_id AND revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the grant is unknown or already revoked' USING ERRCODE = 'EXO11';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.revocation_apply() FROM PUBLIC;
CREATE TRIGGER revocations_apply AFTER INSERT ON breakglass.revocations
  FOR EACH ROW EXECUTE FUNCTION breakglass.revocation_apply();

-- No revocation of a grant without its revocation record (checked at commit).
CREATE FUNCTION breakglass.revoked_needs_record() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
     AND NOT EXISTS (SELECT FROM breakglass.revocations r WHERE r.grant_id = NEW.grant_id) THEN
    RAISE EXCEPTION 'a grant is revoked only by a revocation record' USING ERRCODE = 'EXO11';
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.revoked_needs_record() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER grants_revoked_needs_record AFTER UPDATE OF revoked_at ON breakglass.grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION breakglass.revoked_needs_record();

-- System revocation: every grant of the identity that is not revoked and not yet expired ends.
CREATE FUNCTION breakglass.revoke_for_identity(p_identity text, p_cause text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  n integer;
BEGIN
  -- A manual revocation committed meanwhile wins; the access change never fails over it (REV-BG F-8).
  INSERT INTO breakglass.revocations (grant_id, revoked_by, kind, cause)
  SELECT g.grant_id, NULL, 'system', p_cause
    FROM breakglass.grants g
   WHERE g.identity_id = p_identity AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
   ORDER BY g.grant_id
  ON CONFLICT (grant_id) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.revoke_for_identity(text, text) FROM PUBLIC;

CREATE FUNCTION breakglass.on_identity_change() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF NEW.state = 'disabled' AND OLD.state IS DISTINCT FROM 'disabled' THEN
    PERFORM breakglass.revoke_for_identity(NEW.identity_id, 'identity_disabled');
  ELSIF NEW.state = 'erased' AND OLD.state IS DISTINCT FROM 'erased' THEN
    PERFORM breakglass.revoke_for_identity(NEW.identity_id, 'identity_erased');
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.on_identity_change() FROM PUBLIC;
CREATE TRIGGER identities_breakglass_revoke AFTER UPDATE OF state ON auth.identities
  FOR EACH ROW EXECUTE FUNCTION breakglass.on_identity_change();

-- Activation is owner-only: removing the identity's last active owner binding ends its grants.
CREATE FUNCTION breakglass.on_binding_change() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF OLD.state = 'active' AND NEW.state <> 'active' AND NEW.role_id = 'owner'
     AND NOT EXISTS (SELECT FROM auth.role_bindings b
                      WHERE b.identity_id = NEW.identity_id AND b.role_id = 'owner' AND b.state = 'active') THEN
    PERFORM breakglass.revoke_for_identity(NEW.identity_id, 'role_removed');
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.on_binding_change() FROM PUBLIC;
CREATE TRIGGER role_bindings_breakglass_revoke AFTER UPDATE OF state ON auth.role_bindings
  FOR EACH ROW EXECUTE FUNCTION breakglass.on_binding_change();

-- The sign-out epoch of a person (REV-BG R3-2): raised by every sign-out everywhere and every
-- recovery, also one that ends no other session. An activation reads it when its request begins
-- and locks the row for share under its lock: a sign-out committed after the request began
-- refuses the activation (even from the very session that signed the others out, which stays
-- live), and one that comes later waits for the activation and then revokes its grants.
CREATE TABLE breakglass.signout_epochs (
  identity_id text   PRIMARY KEY REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  epoch       bigint NOT NULL CHECK (epoch >= 0)
);
GRANT SELECT ON breakglass.signout_epochs TO exdb_serve, exdb_worker;

CREATE FUNCTION breakglass.bump_signout_epoch(p_identity text) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $fn$
  INSERT INTO breakglass.signout_epochs (identity_id, epoch) VALUES (p_identity, 1)
  ON CONFLICT (identity_id) DO UPDATE SET epoch = breakglass.signout_epochs.epoch + 1;
$fn$;
REVOKE ALL ON FUNCTION breakglass.bump_signout_epoch(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.bump_signout_epoch(text) TO exdb_serve;

-- Signing out everywhere, or a recovery, ends the person's grants (a stolen session must not keep one).
CREATE FUNCTION breakglass.on_sessions_revoked() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF OLD.revoke_reason IS NULL AND NEW.revoke_reason IN ('others_revoked', 'recovery', 'out_of_band_recovery') THEN
    PERFORM breakglass.bump_signout_epoch(NEW.identity_id);
    PERFORM breakglass.revoke_for_identity(NEW.identity_id, 'sessions_revoked');
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.on_sessions_revoked() FROM PUBLIC;
CREATE TRIGGER web_sessions_breakglass_revoke AFTER UPDATE OF revoke_reason ON auth.web_sessions
  FOR EACH ROW EXECUTE FUNCTION breakglass.on_sessions_revoked();

GRANT SELECT ON breakglass.activations, breakglass.grant_activation, breakglass.revocations,
                breakglass.uses, breakglass.events TO exdb_serve, exdb_worker;
GRANT INSERT ON breakglass.activations, breakglass.grant_activation, breakglass.revocations,
                breakglass.uses, breakglass.events TO exdb_serve;
GRANT INSERT ON breakglass.revocations, breakglass.events TO exdb_worker;

-- The CLI activates break-glass through a browser-confirmed step-up (ADR-0026, break-glass.md
-- §8.3): the step-up action list is widened by one action (same name of the check; the rows it
-- admitted before stay admitted). This bundle comes after the authorization-windows bundle, which
-- widened the same check by authorization_window.create; the list keeps that action.
ALTER TABLE stepup.step_ups DROP CONSTRAINT step_ups_action_check;
ALTER TABLE stepup.step_ups ADD CONSTRAINT step_ups_action_check
  CHECK (action IN ('plan.apply', 'node.enrollment_token.reveal', 'authorization_window.create',
                    'breakglass.activate'));

-- The CLI step-up of an activation shows the person what they confirm (REV-BG F-3): targets,
-- rules, duration, uses, incident reference and the mode, never the reason; the binding carries a
-- digest of the whole activation request in plan_hash.
ALTER TABLE stepup.step_ups ADD COLUMN activation_summary jsonb
  CHECK (activation_summary IS NULL OR (jsonb_typeof(activation_summary) = 'object'
                                        AND octet_length(activation_summary::text) <= 4096));
ALTER TABLE stepup.step_ups ADD CONSTRAINT step_ups_activation_summary
  CHECK ((action = 'breakglass.activate') = (activation_summary IS NOT NULL AND plan_hash IS NOT NULL));

-- An activation locks its person's owner bindings, then the identity, then the credential the
-- request came with (the Web App session or the CLI's OAuth grant), for share, in the order the
-- erase and sign-out paths take them, and learns whether the person is still an active owner and
-- that credential still live (REV-BG F-1, N-2): an access change, a sign-out everywhere, a
-- recovery or a grant revocation either waits for the activation and then sees (and revokes) its
-- grants, or commits first and the activation refuses. A session is live while it is not revoked,
-- not expired and of the identity's current session epoch; a grant while it is active and not
-- expired. Exactly one of the two credentials is named. The person's sign-out epoch is locked for
-- share after the identity and before the credential and must still be p_epoch, the epoch when the
-- activation's request began (REV-BG R3-2). One lock order for every path that ends a person's
-- access or grants (REV-BG N-5): the identity first, then owner bindings, the sign-out epoch, then
-- sessions, OAuth grants and break-glass grants; erase, every recovery and sign-out everywhere
-- take the identity FOR UPDATE first through breakglass.end_for_identity. serve may lock
-- no access row itself; this function locks exactly these rows and answers one boolean.
CREATE FUNCTION breakglass.lock_active_owner(p_identity text, p_session text, p_grant text,
                                             p_epoch bigint)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  owner_active boolean := false;
  identity_state text;
  identity_epoch integer;
  credential_live boolean := false;
  signout_epoch bigint;
  b record;
BEGIN
  IF (p_session IS NULL) = (p_grant IS NULL) THEN
    RETURN false;
  END IF;
  SELECT i.state, i.session_epoch INTO identity_state, identity_epoch
    FROM auth.identities i WHERE i.identity_id = p_identity FOR SHARE;
  FOR b IN SELECT rb.state FROM auth.role_bindings rb
            WHERE rb.identity_id = p_identity AND rb.role_id = 'owner'
            ORDER BY rb.binding_id FOR SHARE LOOP
    owner_active := owner_active OR b.state = 'active';
  END LOOP;
  INSERT INTO breakglass.signout_epochs (identity_id, epoch) VALUES (p_identity, 0)
  ON CONFLICT (identity_id) DO NOTHING;
  SELECT e.epoch INTO signout_epoch FROM breakglass.signout_epochs e
   WHERE e.identity_id = p_identity FOR SHARE;
  IF signout_epoch IS DISTINCT FROM p_epoch THEN
    RETURN false;
  END IF;
  IF p_session IS NOT NULL THEN
    SELECT s.revoked_at IS NULL AND s.absolute_expires_at > clock_timestamp()
           AND s.session_epoch = identity_epoch
      INTO credential_live
      FROM auth.web_sessions s
     WHERE s.session_id = p_session AND s.identity_id = p_identity FOR SHARE;
  ELSE
    SELECT g.state = 'active' AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      INTO credential_live
      FROM oauth.grants g
     WHERE g.grant_id = p_grant AND g.identity_id = p_identity AND g.kind = 'delegated'
       FOR SHARE;
  END IF;
  RETURN owner_active AND identity_state = 'active' AND coalesce(credential_live, false);
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.lock_active_owner(text, text, text, bigint) FROM PUBLIC;

-- Ends a person's break-glass standing on a compromise path (REV-BG N-5, N-6): locks the identity
-- FOR UPDATE first (the common lock order), raises the sign-out epoch so an activation in flight
-- refuses, and revokes every open grant of the person as a system revocation. Called by every
-- recovery (recovery-code login, completed recovery, out-of-band recovery link, operator
-- recover-owner) and by erase, whatever number of web sessions they end: an attacker may hold only
-- a CLI token. Answers the number of grants revoked.
CREATE FUNCTION breakglass.end_for_identity(p_identity text, p_cause text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF p_cause NOT IN ('sessions_revoked', 'identity_erased') THEN
    RAISE EXCEPTION 'unknown cause' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM auth.identities i WHERE i.identity_id = p_identity FOR UPDATE;
  PERFORM breakglass.bump_signout_epoch(p_identity);
  RETURN breakglass.revoke_for_identity(p_identity, p_cause);
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.end_for_identity(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.end_for_identity(text, text) TO exdb_serve, exdb_worker;
GRANT EXECUTE ON FUNCTION breakglass.lock_active_owner(text, text, text, bigint) TO exdb_serve;

-- A Web App activation's proof (REV-BG follow-up of F-3): the re-authentication that confirms an
-- activation names its content, and the proof is bound to the activation digest (the same
-- digest the CLI's step-up binds). The activation consumes exactly one unused proof of its own
-- session with that digest, made at most 300 seconds earlier on the database clock; a proof for
-- other content, an older or a used one is refused. A proof is written once and used once.
CREATE TABLE breakglass.activation_proofs (
  reauth_event_id text        PRIMARY KEY REFERENCES auth.reauth_events (reauth_event_id) ON DELETE RESTRICT,
  session_id      text        NOT NULL REFERENCES auth.web_sessions (session_id) ON DELETE RESTRICT,
  identity_id     text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  digest          text        NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  used_at         timestamptz,
  activation_id   text        REFERENCES breakglass.activations (activation_id) ON DELETE RESTRICT,
  CHECK ((used_at IS NULL) = (activation_id IS NULL))
);
CREATE INDEX activation_proofs_open ON breakglass.activation_proofs (session_id, digest)
  WHERE used_at IS NULL;

CREATE FUNCTION breakglass.activation_proof_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.used_at IS NOT NULL THEN
      RAISE EXCEPTION 'an activation proof is written unused' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT FROM auth.reauth_events r
                    WHERE r.reauth_event_id = NEW.reauth_event_id
                      AND r.session_id = NEW.session_id AND r.identity_id = NEW.identity_id) THEN
      RAISE EXCEPTION 'an activation proof names its own re-authentication' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
     AND (to_jsonb(NEW) - ARRAY['used_at', 'activation_id'])
         = (to_jsonb(OLD) - ARRAY['used_at', 'activation_id']) THEN
    NEW.used_at := clock_timestamp();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'an activation proof is used once and never changes otherwise'
    USING ERRCODE = '55000';
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.activation_proof_guard() FROM PUBLIC;
CREATE TRIGGER activation_proofs_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.activation_proofs
  FOR EACH ROW EXECUTE FUNCTION breakglass.activation_proof_guard();
GRANT SELECT, INSERT ON breakglass.activation_proofs TO exdb_serve;
GRANT UPDATE (used_at, activation_id) ON breakglass.activation_proofs TO exdb_serve;
