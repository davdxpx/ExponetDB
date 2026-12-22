-- Fewer and better messages (self-observability.md §8.3). Quiet hours belong to a channel that
-- carries messages: from and to are times of day in the named time zone. They change like
-- everything else of a channel, by its own operation under the channel guard.
ALTER TABLE notify.channels
  ADD COLUMN quiet_from text CHECK (quiet_from ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN quiet_to   text CHECK (quiet_to ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN quiet_zone text CHECK (quiet_zone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$');
ALTER TABLE notify.channels ADD CONSTRAINT channels_quiet_check CHECK (
  num_nulls(quiet_from, quiet_to, quiet_zone) IN (0, 3)
  AND (quiet_from IS NULL OR (quiet_from <> quiet_to AND kind <> 'heartbeat')));
GRANT UPDATE (quiet_from, quiet_to, quiet_zone) ON notify.channels TO exdb_worker;

-- What a channel has still to be told about an alert: written with the change of the alert, taken
-- out when the message that tells it is queued. It waits only while the channel has quiet hours or
-- is disabled.
CREATE TABLE notify.alert_queue (
  channel_id text        NOT NULL REFERENCES notify.channels (channel_id) ON DELETE RESTRICT,
  alert_id   text        NOT NULL REFERENCES notify.alerts (alert_id) ON DELETE RESTRICT,
  event      text        NOT NULL CHECK (event IN ('alert.opened', 'alert.escalated', 'alert.resolved', 'alert.reminder')),
  queued_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (channel_id, alert_id)
);
GRANT SELECT ON notify.alert_queue TO exdb_serve, exdb_worker;
GRANT INSERT, DELETE ON notify.alert_queue TO exdb_worker;

-- The weekly message of each channel, once per week (the Monday it is for).
CREATE TABLE notify.weekly_messages (
  channel_id text        NOT NULL REFERENCES notify.channels (channel_id) ON DELETE RESTRICT,
  week       date        NOT NULL CHECK (extract(isodow FROM week) = 1),
  queued_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (channel_id, week)
);
GRANT SELECT ON notify.weekly_messages TO exdb_serve, exdb_worker;
GRANT INSERT ON notify.weekly_messages TO exdb_worker;

-- How often people were reminded of an open critical alert, and when last. When the watch last looked
-- and did not find it over: only then it is told again. Whether the condition was gone for a while
-- without an all-clear, and when an alert that somebody had acknowledged came back after that: only a
-- later acknowledgement counts then.
ALTER TABLE notify.alerts
  ADD COLUMN reminders   integer     NOT NULL DEFAULT 0 CHECK (reminders >= 0),
  ADD COLUMN reminded_at timestamptz,
  ADD COLUMN seen_at     timestamptz,
  ADD COLUMN was_gone    boolean     NOT NULL DEFAULT false,
  ADD COLUMN returned_at timestamptz;
GRANT UPDATE (reminders, reminded_at, seen_at, was_gone, returned_at) ON notify.alerts TO exdb_worker;

-- How often the same condition came back, and whether somebody acknowledged an alert.
CREATE INDEX alerts_by_condition ON notify.alerts (dedup_key, opened_at DESC);
CREATE INDEX notifications_by_alert ON notify.notifications ((subject -> 'alert' ->> 'alertId'))
  WHERE kind = 'installation.alert';
