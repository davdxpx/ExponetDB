-- The notification outbox (break-glass.md §8.2). Owner: exdb_migrate. serve writes in-product
-- notifications, acknowledgements and queued deliveries in the transaction of the event; the
-- worker runs the channel operations and attempts the deliveries. Nothing here holds a reason, a
-- note, a URL path or a secret: a channel's endpoint and signing secret are one sealed secret of
-- the secrets store (consumer worker), and the table keeps only its id and the endpoint's host.
CREATE SCHEMA notify AUTHORIZATION exdb_migrate;
REVOKE ALL ON SCHEMA notify FROM PUBLIC;
GRANT USAGE ON SCHEMA notify TO exdb_serve, exdb_worker;

CREATE TABLE notify.channels (
  channel_id              text        PRIMARY KEY CHECK (channel_id ~ '^nch_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  kind                    text        NOT NULL CHECK (kind IN ('webhook', 'email')),
  name                    text        NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$'),
  endpoint_host           text        CHECK (endpoint_host IS NULL OR endpoint_host ~ '^[a-z0-9]([a-z0-9.-]{0,253}[a-z0-9])?$'),
  secret_id               text        CHECK (secret_id IS NULL OR secret_id ~ '^sec_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  state                   text        NOT NULL CHECK (state IN ('enabled', 'disabled')),
  revision                integer     NOT NULL CHECK (revision >= 1),
  created_by_operation_id text        NOT NULL REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  changed_by_operation_id text        NOT NULL REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (kind <> 'webhook' OR (endpoint_host IS NOT NULL AND secret_id IS NOT NULL))
);

-- A channel is created and changed only by an unfinished operation of its own kind, once per
-- operation; kind and creation never change, the revision grows by one per change, nothing is
-- deleted. The times are the database's.
CREATE FUNCTION notify.channel_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a notification channel is never deleted; it is disabled' USING ERRCODE = 'EXO11';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 1 OR NEW.created_by_operation_id <> NEW.changed_by_operation_id
       OR NOT EXISTS (SELECT FROM operations.operations o WHERE o.operation_id = NEW.created_by_operation_id
                        AND o.kind = 'notify.channel.create' AND o.state = 'running') THEN
      RAISE EXCEPTION 'a channel is created by its own running operation' USING ERRCODE = 'EXO11';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.changed_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (NEW.channel_id, NEW.kind, NEW.name, NEW.created_by_operation_id, NEW.created_at)
     IS DISTINCT FROM (OLD.channel_id, OLD.kind, OLD.name, OLD.created_by_operation_id, OLD.created_at)
     OR NEW.revision <> OLD.revision + 1
     OR NEW.changed_by_operation_id = OLD.changed_by_operation_id
     OR NOT EXISTS (SELECT FROM operations.operations o WHERE o.operation_id = NEW.changed_by_operation_id
                      AND o.kind = 'notify.channel.change' AND o.state = 'running') THEN
    RAISE EXCEPTION 'a channel changes by its own running operation, one revision at a time' USING ERRCODE = 'EXO11';
  END IF;
  NEW.changed_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION notify.channel_guard() FROM PUBLIC;
CREATE TRIGGER channels_guard BEFORE INSERT OR UPDATE OR DELETE ON notify.channels
  FOR EACH ROW EXECUTE FUNCTION notify.channel_guard();
CREATE TRIGGER channels_no_truncate BEFORE TRUNCATE ON notify.channels
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- In-product notifications: one per recipient and event; the subject holds ids, paths, tiers,
-- rules and times only.
CREATE TABLE notify.notifications (
  notification_id       text        PRIMARY KEY CHECK (notification_id ~ '^ntf_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  kind                  text        NOT NULL CHECK (kind IN ('breakglass.activated', 'breakglass.escalated',
                                      'breakglass.revoked', 'breakglass.review_due', 'breakglass.review_overdue',
                                      'notification.delivery_abandoned')),
  recipient_identity_id text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  grant_id              text        REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  activation_id         text        REFERENCES breakglass.activations (activation_id) ON DELETE RESTRICT,
  subject               jsonb       NOT NULL CHECK (jsonb_typeof(subject) = 'object' AND octet_length(subject::text) <= 4096),
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX notifications_by_recipient ON notify.notifications (recipient_identity_id, notification_id);
CREATE INDEX notifications_by_activation ON notify.notifications (activation_id) WHERE activation_id IS NOT NULL;
CREATE INDEX notifications_by_grant ON notify.notifications (grant_id) WHERE grant_id IS NOT NULL;

-- An acknowledgement, once, by the recipient.
CREATE TABLE notify.acknowledgements (
  notification_id text        PRIMARY KEY REFERENCES notify.notifications (notification_id) ON DELETE RESTRICT,
  identity_id     text        NOT NULL REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  acknowledged_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- External deliveries: one per event and channel (and recipient for e-mail). The payload is the
-- signed body (break-glass.md §8.2): never a reason, a note or a secret.
CREATE TABLE notify.deliveries (
  delivery_id           text        PRIMARY KEY CHECK (delivery_id ~ '^ndl_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  channel_id            text        NOT NULL REFERENCES notify.channels (channel_id) ON DELETE RESTRICT,
  event                 text        NOT NULL CHECK (event ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND char_length(event) <= 64),
  grant_id              text        REFERENCES breakglass.grants (grant_id) ON DELETE RESTRICT,
  activation_id         text        REFERENCES breakglass.activations (activation_id) ON DELETE RESTRICT,
  recipient_identity_id text        REFERENCES auth.identities (identity_id) ON DELETE RESTRICT,
  payload               jsonb       NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 8192),
  status                text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'abandoned')),
  attempts              integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_attempt_at       timestamptz,
  last_error_code       text        CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  sent_at               timestamptz,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX deliveries_due ON notify.deliveries (next_attempt_at) WHERE status IN ('pending', 'failed');
CREATE INDEX deliveries_by_grant ON notify.deliveries (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX deliveries_by_activation ON notify.deliveries (activation_id) WHERE activation_id IS NOT NULL;

-- A delivery is queued pending; its facts never change; attempts only grow; sent and abandoned
-- are final. Times are the database's.
CREATE FUNCTION notify.delivery_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a delivery is never deleted' USING ERRCODE = 'EXO11';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.attempts <> 0 OR NEW.sent_at IS NOT NULL OR NEW.last_attempt_at IS NOT NULL THEN
      RAISE EXCEPTION 'a delivery is queued pending and unattempted' USING ERRCODE = 'EXO11';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.next_attempt_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (NEW.delivery_id, NEW.channel_id, NEW.event, NEW.grant_id, NEW.activation_id, NEW.recipient_identity_id,
      NEW.payload, NEW.created_at)
     IS DISTINCT FROM
     (OLD.delivery_id, OLD.channel_id, OLD.event, OLD.grant_id, OLD.activation_id, OLD.recipient_identity_id,
      OLD.payload, OLD.created_at)
     OR NEW.attempts < OLD.attempts
     OR OLD.status IN ('sent', 'abandoned') THEN
    RAISE EXCEPTION 'a delivery changes only its attempts and outcome until it is final' USING ERRCODE = 'EXO11';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION notify.delivery_guard() FROM PUBLIC;
CREATE TRIGGER deliveries_guard BEFORE INSERT OR UPDATE OR DELETE ON notify.deliveries
  FOR EACH ROW EXECUTE FUNCTION notify.delivery_guard();
CREATE TRIGGER deliveries_no_truncate BEFORE TRUNCATE ON notify.deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- Notifications and acknowledgements are insert-only; an acknowledgement is the recipient's.
CREATE FUNCTION notify.inbox_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'notifications and acknowledgements are never changed or deleted' USING ERRCODE = 'EXO11';
  END IF;
  IF TG_TABLE_NAME = 'notifications' THEN
    NEW.created_at := clock_timestamp();
  ELSE
    IF NOT EXISTS (SELECT FROM notify.notifications n
                    WHERE n.notification_id = NEW.notification_id AND n.recipient_identity_id = NEW.identity_id) THEN
      RAISE EXCEPTION 'only the recipient acknowledges a notification' USING ERRCODE = 'EXO11';
    END IF;
    NEW.acknowledged_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION notify.inbox_guard() FROM PUBLIC;
CREATE TRIGGER notifications_guard BEFORE INSERT OR UPDATE OR DELETE ON notify.notifications
  FOR EACH ROW EXECUTE FUNCTION notify.inbox_guard();
CREATE TRIGGER acknowledgements_guard BEFORE INSERT OR UPDATE OR DELETE ON notify.acknowledgements
  FOR EACH ROW EXECUTE FUNCTION notify.inbox_guard();
CREATE TRIGGER notifications_no_truncate BEFORE TRUNCATE ON notify.notifications
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER acknowledgements_no_truncate BEFORE TRUNCATE ON notify.acknowledgements
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT ON notify.channels, notify.notifications, notify.acknowledgements, notify.deliveries
  TO exdb_serve, exdb_worker;
GRANT INSERT ON notify.notifications, notify.acknowledgements, notify.deliveries TO exdb_serve, exdb_worker;
GRANT INSERT ON notify.channels TO exdb_worker;
GRANT UPDATE (endpoint_host, secret_id, state, revision, changed_by_operation_id, changed_at) ON notify.channels
  TO exdb_worker;
GRANT UPDATE (status, attempts, next_attempt_at, last_attempt_at, last_error_code, sent_at) ON notify.deliveries
  TO exdb_worker;
