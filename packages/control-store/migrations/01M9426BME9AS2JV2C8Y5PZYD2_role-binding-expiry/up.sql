-- Time-bound role bindings (authorization.md §3.1). The end is optional,
-- written once by the creating operation (the worker's INSERT) and fixed
-- afterwards; the authorization code ignores a binding whose end has passed,
-- and the worker's expiry sweep marks it revoked with reason 'expired'.
ALTER TABLE auth.role_bindings
  ADD COLUMN expires_at timestamptz,
  DROP CONSTRAINT role_bindings_revoke_reason_check,
  ADD CONSTRAINT role_bindings_revoke_reason_check
    CHECK (revoke_reason IS NULL OR revoke_reason IN ('operation', 'identity_erased', 'expired')),
  ADD CONSTRAINT role_bindings_owner_never_expires CHECK (expires_at IS NULL OR role_id <> 'owner'),
  ADD CONSTRAINT role_bindings_expiry_after_creation CHECK (expires_at IS NULL OR expires_at > created_at);

CREATE INDEX role_bindings_expiring ON auth.role_bindings (expires_at)
  WHERE state = 'active' AND expires_at IS NOT NULL;

CREATE FUNCTION auth.role_binding_expiry_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.expires_at IS NOT NULL
       AND (NEW.expires_at <= clock_timestamp() OR NEW.expires_at > clock_timestamp() + interval '366 days') THEN
      RAISE EXCEPTION USING ERRCODE = 'EXU06', MESSAGE = 'a role binding ends in the future, at most 366 days ahead';
    END IF;
    IF NEW.revoke_reason = 'expired' THEN
      RAISE EXCEPTION USING ERRCODE = 'EXU06', MESSAGE = 'a role binding starts active';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION USING ERRCODE = 'EXU06', MESSAGE = 'the end of a role binding never changes';
  END IF;
  IF NEW.revoke_reason = 'expired'
     AND (OLD.expires_at IS NULL OR OLD.expires_at > clock_timestamp() OR NEW.revoked_by_operation_id IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXU06', MESSAGE = 'a role binding is marked expired only after its end';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION auth.role_binding_expiry_guard() FROM PUBLIC;
CREATE TRIGGER role_bindings_expiry_guard BEFORE INSERT OR UPDATE ON auth.role_bindings
  FOR EACH ROW EXECUTE FUNCTION auth.role_binding_expiry_guard();
