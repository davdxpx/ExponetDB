-- The objection window of critical break-glass activations (OD-75 (b), operations-engine.md §8).
-- Owner: exdb_migrate. Both tables are insert-only.

-- The window of an activation: written by the trigger below, never by a caller. No row means the
-- activation has no window. opens_at is fixed here once: an owner who leaves or joins later
-- changes nothing.
CREATE TABLE breakglass.objection_windows (
  activation_id text        PRIMARY KEY REFERENCES breakglass.activations (activation_id) ON DELETE RESTRICT,
  opens_at      timestamptz NOT NULL,
  other_owners  integer     NOT NULL CHECK (other_owners >= 1)
);

-- Another owner's release of one grant before its window ends.
CREATE TABLE breakglass.releases (
  grant_id    text        PRIMARY KEY REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  released_by text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  released_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- How many other people are owners now, or were within the last 24 hours. The 24 hours keep a
-- person from removing or disabling the other owner first and activating without a window after.
CREATE FUNCTION breakglass.other_owners(p_identity text) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT count(DISTINCT b.identity_id)::integer
    FROM auth.role_bindings b JOIN auth.identities i ON i.identity_id = b.identity_id
   WHERE b.role_id = 'owner' AND b.identity_id <> p_identity
     AND (b.state = 'active' OR b.revoked_at > clock_timestamp() - interval '24 hours')
     AND (i.state = 'active'
          OR (i.activated_at IS NOT NULL
              AND i.state_changed_at > clock_timestamp() - interval '24 hours'));
$fn$;
REVOKE ALL ON FUNCTION breakglass.other_owners(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.other_owners(text) TO exdb_serve;

-- From when a grant may be used: its release, else the end of its window, or NULL without one.
CREATE FUNCTION breakglass.usable_from(p_grant text) RETURNS timestamptz
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT coalesce((SELECT r.released_at FROM breakglass.releases r WHERE r.grant_id = p_grant),
                  (SELECT w.opens_at FROM breakglass.grant_activation ga
                     JOIN breakglass.objection_windows w ON w.activation_id = ga.activation_id
                    WHERE ga.grant_id = p_grant));
$fn$;
REVOKE ALL ON FUNCTION breakglass.usable_from(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.usable_from(text) TO exdb_serve, exdb_worker;

-- Whether a person may release a grant early: another owner than its holder, and both of them
-- active now with a binding and an identity that stood unchanged since 24 hours before the
-- activation. An owner made, enrolled or enabled again later than that may be in the hand of the
-- other: one person would ask and release. They can still object.
CREATE FUNCTION breakglass.may_release(p_grant text, p_identity text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT EXISTS (
    SELECT FROM breakglass.grants g
      JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
      JOIN breakglass.activations a ON a.activation_id = ga.activation_id
     WHERE g.grant_id = p_grant AND g.identity_id <> p_identity
       AND 2 = (SELECT count(DISTINCT b.identity_id)
                  FROM auth.role_bindings b JOIN auth.identities i ON i.identity_id = b.identity_id
                 WHERE b.identity_id IN (p_identity, g.identity_id)
                   AND b.role_id = 'owner' AND b.state = 'active' AND i.state = 'active'
                   AND b.created_at <= a.created_at - interval '24 hours'
                   AND i.state_changed_at <= a.created_at - interval '24 hours'));
$fn$;
REVOKE ALL ON FUNCTION breakglass.may_release(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.may_release(text, text) TO exdb_serve;

-- A critical activation gets its window with its own row, whoever records it. created_at is the
-- database's clock (activations_guard sets it before this runs).
CREATE FUNCTION breakglass.objection_window_open() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  others integer;
BEGIN
  IF NEW.risk_tier = 'critical' THEN
    others := breakglass.other_owners(NEW.identity_id);
    IF others > 0 THEN
      INSERT INTO breakglass.objection_windows (activation_id, opens_at, other_owners)
      VALUES (NEW.activation_id, NEW.created_at + interval '10 minutes', others);
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.objection_window_open() FROM PUBLIC;
CREATE TRIGGER activations_objection_window AFTER INSERT ON breakglass.activations
  FOR EACH ROW EXECUTE FUNCTION breakglass.objection_window_open();

CREATE TRIGGER objection_windows_no_change BEFORE UPDATE OR DELETE ON breakglass.objection_windows
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER objection_windows_no_truncate BEFORE TRUNCATE ON breakglass.objection_windows
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- No use before the window opened, whatever the caller checked.
CREATE FUNCTION breakglass.use_needs_open_window() RETURNS trigger LANGUAGE plpgsql
  SET search_path = '' AS $fn$
BEGIN
  IF breakglass.usable_from(NEW.grant_id) > clock_timestamp() THEN
    RAISE EXCEPTION 'the grant is still in its objection window' USING ERRCODE = 'EXO11';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.use_needs_open_window() FROM PUBLIC;
CREATE TRIGGER grants_use_needs_open_window BEFORE UPDATE OF uses ON breakglass.grants
  FOR EACH ROW WHEN (NEW.uses > OLD.uses) EXECUTE FUNCTION breakglass.use_needs_open_window();

-- A release: by a person who may (breakglass.may_release), for a grant that still waits. The time
-- is the database's.
CREATE FUNCTION breakglass.releases_guard() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'break-glass lifecycle records are never changed or deleted' USING ERRCODE = 'EXO11';
  END IF;
  NEW.released_at := clock_timestamp();
  IF NOT breakglass.may_release(NEW.grant_id, NEW.released_by) OR NOT EXISTS (
    SELECT FROM breakglass.grants g
      JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
      JOIN breakglass.objection_windows w ON w.activation_id = ga.activation_id
     WHERE g.grant_id = NEW.grant_id AND g.revoked_at IS NULL AND w.opens_at > NEW.released_at) THEN
    RAISE EXCEPTION 'a waiting grant is released only between two owners of at least 24 hours before it'
      USING ERRCODE = 'EXO11';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.releases_guard() FROM PUBLIC;
CREATE TRIGGER releases_guard BEFORE INSERT OR UPDATE OR DELETE ON breakglass.releases
  FOR EACH ROW EXECUTE FUNCTION breakglass.releases_guard();
CREATE TRIGGER releases_no_truncate BEFORE TRUNCATE ON breakglass.releases
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT ON breakglass.objection_windows, breakglass.releases TO exdb_serve, exdb_worker;
GRANT INSERT ON breakglass.releases TO exdb_serve;
