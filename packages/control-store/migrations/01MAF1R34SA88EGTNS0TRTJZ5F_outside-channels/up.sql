-- Channels that reach people outside the product (self-observability.md §8.3, §8.4). The settings
-- of a mail server and the address of an outside watcher are sealed like a webhook's: this
-- schema keeps the id of the secret and the host.
ALTER TABLE notify.channels DROP CONSTRAINT channels_kind_check;
ALTER TABLE notify.channels ADD CONSTRAINT channels_kind_check
  CHECK (kind IN ('webhook', 'email', 'heartbeat'));
ALTER TABLE notify.channels ADD CONSTRAINT channels_sealed_check
  CHECK (endpoint_host IS NOT NULL AND secret_id IS NOT NULL);

-- How the attempts on each channel went: messages and the calls of a heartbeat, written by the
-- worker only. It belongs to one revision of the channel: attempts with other settings do not count.
CREATE TABLE notify.channel_health (
  channel_id      text        PRIMARY KEY REFERENCES notify.channels (channel_id) ON DELETE RESTRICT,
  revision        integer     NOT NULL CHECK (revision >= 1),
  last_attempt_at timestamptz NOT NULL,
  last_success_at timestamptz,
  -- The failures in a row, and since when; none while the attempts succeed. Those within seconds
  -- of the one counted last are not counted.
  failures        integer     NOT NULL CHECK (failures >= 0),
  counted_at      timestamptz NOT NULL,
  failing_since   timestamptz,
  last_error_code text        CHECK (last_error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  logins_refused  integer     NOT NULL CHECK (logins_refused >= 0),
  -- When a test message was last queued, and how many since the channel last failed.
  tested_at       timestamptz,
  tests           integer     NOT NULL CHECK (tests >= 0),
  CHECK ((failures = 0) = (failing_since IS NULL)),
  CHECK ((failures = 0) = (last_error_code IS NULL))
);
GRANT SELECT ON notify.channel_health TO exdb_serve, exdb_worker;
GRANT INSERT, UPDATE (revision, last_attempt_at, last_success_at, failures, counted_at, failing_since,
                       last_error_code, logins_refused, tested_at, tests)
  ON notify.channel_health TO exdb_worker;
