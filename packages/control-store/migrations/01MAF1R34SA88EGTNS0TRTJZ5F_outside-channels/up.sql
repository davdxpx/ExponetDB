-- Channels that reach people outside the product (self-observability.md §8.3, §8.4). The settings
-- of a mail server and the address of an outside watcher are sealed like a webhook's: this
-- schema keeps the id of the secret and the host.
ALTER TABLE notify.channels DROP CONSTRAINT channels_kind_check;
ALTER TABLE notify.channels ADD CONSTRAINT channels_kind_check
  CHECK (kind IN ('webhook', 'email', 'heartbeat'));
ALTER TABLE notify.channels ADD CONSTRAINT channels_sealed_check
  CHECK (endpoint_host IS NOT NULL AND secret_id IS NOT NULL);

-- The last call of each heartbeat channel, written by the worker only. A call is no delivery: it
-- carries nothing, and a missed one is never made up for.
CREATE TABLE notify.heartbeats (
  channel_id      text        PRIMARY KEY REFERENCES notify.channels (channel_id) ON DELETE RESTRICT,
  last_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_success_at timestamptz,
  -- Since when every call failed; null while they succeed.
  failing_since   timestamptz,
  last_error_code text        CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{0,63}$')
);
GRANT SELECT ON notify.heartbeats TO exdb_serve, exdb_worker;
GRANT INSERT, UPDATE (last_attempt_at, last_success_at, failing_since, last_error_code) ON notify.heartbeats TO exdb_worker;

-- Whether a channel still works is asked every few seconds: what failed on it, and what was sent since.
CREATE INDEX deliveries_failed ON notify.deliveries (channel_id, created_at) WHERE status IN ('failed', 'abandoned');
CREATE INDEX deliveries_sent ON notify.deliveries (channel_id, sent_at) WHERE status = 'sent';
