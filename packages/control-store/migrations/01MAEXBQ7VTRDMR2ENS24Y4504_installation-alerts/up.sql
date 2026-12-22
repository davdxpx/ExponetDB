-- Alerts of the installation (self-observability.md §8). Written by the worker's self-watch only,
-- read by serve and the worker. An alert is not audited: it must still open while the audit chain
-- cannot be written. The texts are composed by ExponetDB from codes, counts, times and registered
-- names; no error text of a host or a database, no secret and no address is stored here.
CREATE TABLE notify.alerts (
  alert_id      text        PRIMARY KEY CHECK (alert_id ~ '^alr_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  code          text        NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- One open alert per condition and subject.
  dedup_key     text        NOT NULL CHECK (char_length(dedup_key) BETWEEN 1 AND 256),
  severity      text        NOT NULL CHECK (severity IN ('warning', 'critical')),
  subject_kind  text        NOT NULL CHECK (subject_kind IN ('installation', 'node', 'cluster', 'repository')),
  subject_id    text        CHECK (subject_id ~ '^[a-z]{3}_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  title         text        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  cause         text        NOT NULL CHECK (char_length(cause) BETWEEN 1 AND 600),
  consequence   text        NOT NULL CHECK (char_length(consequence) BETWEEN 1 AND 600),
  next_step     text        NOT NULL CHECK (char_length(next_step) BETWEEN 1 AND 600),
  state         text        NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
  opened_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  escalated_at  timestamptz,
  -- Since when the condition is no longer seen; the alert resolves once that lasted.
  clear_since   timestamptz,
  resolved_at   timestamptz,
  CHECK ((subject_kind = 'installation') = (subject_id IS NULL)),
  CHECK ((state = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE UNIQUE INDEX alerts_open ON notify.alerts (dedup_key) WHERE state = 'open';
CREATE INDEX alerts_by_time ON notify.alerts (opened_at DESC, alert_id DESC);

-- What an alert is about never changes; its severity only rises while it is open; resolved is
-- final; nothing is deleted. The times are the database's.
CREATE FUNCTION notify.alert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'an alert is never deleted; it is resolved' USING ERRCODE = 'EXO11';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' OR NEW.escalated_at IS NOT NULL OR NEW.clear_since IS NOT NULL THEN
      RAISE EXCEPTION 'an alert is recorded open' USING ERRCODE = 'EXO11';
    END IF;
    NEW.opened_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.state = 'resolved'
     OR (NEW.alert_id, NEW.code, NEW.dedup_key, NEW.subject_kind, NEW.subject_id, NEW.opened_at)
        IS DISTINCT FROM
        (OLD.alert_id, OLD.code, OLD.dedup_key, OLD.subject_kind, OLD.subject_id, OLD.opened_at)
     OR (OLD.severity = 'critical' AND NEW.severity <> 'critical') THEN
    RAISE EXCEPTION 'an open alert only rises, clears or resolves' USING ERRCODE = 'EXO11';
  END IF;
  IF NEW.severity <> OLD.severity THEN
    NEW.escalated_at := clock_timestamp();
  ELSIF (NEW.title, NEW.cause, NEW.consequence, NEW.next_step)
        IS DISTINCT FROM (OLD.title, OLD.cause, OLD.consequence, OLD.next_step) THEN
    RAISE EXCEPTION 'the words of an alert change only when its severity rises' USING ERRCODE = 'EXO11';
  END IF;
  IF NEW.state = 'resolved' THEN
    NEW.resolved_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION notify.alert_guard() FROM PUBLIC;
CREATE TRIGGER alerts_guard BEFORE INSERT OR UPDATE OR DELETE ON notify.alerts
  FOR EACH ROW EXECUTE FUNCTION notify.alert_guard();
CREATE TRIGGER alerts_no_truncate BEFORE TRUNCATE ON notify.alerts
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT ON notify.alerts TO exdb_serve, exdb_worker;
GRANT INSERT ON notify.alerts TO exdb_worker;
GRANT UPDATE (severity, title, cause, consequence, next_step, state, escalated_at, clear_since, resolved_at)
  ON notify.alerts TO exdb_worker;

-- The closed list of in-product notifications grows by the two an alert writes.
ALTER TABLE notify.notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notify.notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
  'breakglass.activated', 'breakglass.escalated', 'breakglass.revoked', 'breakglass.review_due',
  'breakglass.review_overdue', 'notification.delivery_abandoned',
  'installation.alert', 'installation.alert_resolved'));
