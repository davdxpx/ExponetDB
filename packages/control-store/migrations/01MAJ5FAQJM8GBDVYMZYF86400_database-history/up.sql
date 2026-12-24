-- The history of a target's activity and storage (performance.md §7). Owner: exdb_migrate.
CREATE TABLE observation.activity_samples (
  sample_id              text        NOT NULL CHECK (sample_id ~ '^smp_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  target_id              text        NOT NULL,
  generation             integer     NOT NULL CHECK (generation >= 1),
  sampled_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome                text        NOT NULL CHECK (outcome IN ('ok', 'not_permitted', 'failed')),
  error_code             text        CHECK (error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  duration_ms            integer     NOT NULL CHECK (duration_ms >= 0),
  -- client connections of the target's database, without the sampler's own
  connections            integer     CHECK (connections >= 0),
  active                 integer     CHECK (active >= 0),
  idle_in_transaction    integer     CHECK (idle_in_transaction >= 0),
  lock_waits             integer     CHECK (lock_waits >= 0),
  longest_lock_wait_ms   bigint      CHECK (longest_lock_wait_ms >= 0),
  longest_transaction_ms bigint      CHECK (longest_transaction_ms >= 0),
  -- connections of the whole server against its limit
  server_connections     integer     CHECK (server_connections >= 0),
  max_connections        integer     CHECK (max_connections >= 1),
  -- cumulative since stats_since; a difference is taken only while that stays the same
  deadlocks              bigint      CHECK (deadlocks >= 0),
  stats_since            timestamptz,
  -- [{application, role, connections, active, idleInTransaction, lockWaits}], the largest first
  applications           jsonb       CHECK (jsonb_typeof(applications) = 'array' AND jsonb_array_length(applications) <= 20
                                            AND octet_length(applications::text) <= 32768),
  applications_truncated boolean,
  CHECK ((outcome = 'ok') = (error_code IS NULL)),
  CHECK (CASE WHEN outcome = 'ok'
              THEN num_nulls(connections, active, idle_in_transaction, lock_waits, server_connections,
                             max_connections, deadlocks, applications, applications_truncated) = 0
              ELSE num_nonnulls(connections, active, idle_in_transaction, lock_waits, longest_lock_wait_ms,
                                longest_transaction_ms, server_connections, max_connections, deadlocks, stats_since,
                                applications, applications_truncated) = 0 END),
  PRIMARY KEY (sample_id, sampled_at)
) PARTITION BY RANGE (sampled_at);
CREATE INDEX activity_samples_by_target ON observation.activity_samples (target_id, sampled_at DESC);

CREATE TABLE observation.storage_samples (
  sample_id      text        NOT NULL CHECK (sample_id ~ '^smp_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  target_id      text        NOT NULL,
  generation     integer     NOT NULL CHECK (generation >= 1),
  sampled_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome        text        NOT NULL CHECK (outcome IN ('ok', 'not_permitted', 'failed')),
  error_code     text        CHECK (error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  duration_ms    integer     NOT NULL CHECK (duration_ms >= 0),
  database_bytes bigint      CHECK (database_bytes >= 0),
  relations      integer     CHECK (relations BETWEEN 0 AND 600),
  -- more tables or indexes exist than are measured
  truncated      boolean,
  stats_since    timestamptz,
  CHECK ((outcome = 'ok') = (error_code IS NULL)),
  CHECK (CASE WHEN outcome = 'ok' THEN num_nulls(database_bytes, relations, truncated) = 0
              ELSE num_nonnulls(database_bytes, relations, truncated, stats_since) = 0 END),
  PRIMARY KEY (sample_id, sampled_at)
) PARTITION BY RANGE (sampled_at);
CREATE INDEX storage_samples_by_target ON observation.storage_samples (target_id, sampled_at DESC);

-- One row per relation and UTC day: the last measurement of the day.
CREATE TABLE observation.relation_daily (
  target_id         text        NOT NULL,
  generation        integer     NOT NULL CHECK (generation >= 1),
  day               date        NOT NULL,
  kind              text        NOT NULL CHECK (kind IN ('table', 'index')),
  schema_name       text        NOT NULL CHECK (octet_length(schema_name) BETWEEN 1 AND 252),
  table_name        text        NOT NULL CHECK (octet_length(table_name) BETWEEN 1 AND 252),
  -- empty for a table; a name of 63 bytes can be longer in UTF-8
  index_name        text        NOT NULL CHECK (octet_length(index_name) <= 252),
  sample_id         text        NOT NULL CHECK (sample_id ~ '^smp_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  sampled_at        timestamptz NOT NULL,
  stats_since       timestamptz,
  -- the relation behind the name: one that was dropped and created again counts from zero
  relation_oid      oid         NOT NULL,
  size_bytes        bigint      NOT NULL CHECK (size_bytes >= 0),
  index_bytes       bigint      CHECK (index_bytes >= 0),
  -- an index that enforces a rule (unique, primary key, exclusion): never unused
  enforces          boolean,
  -- cumulative since stats_since
  scans             bigint      NOT NULL CHECK (scans >= 0),
  sequential_scans  bigint      CHECK (sequential_scans >= 0),
  live_rows         bigint      CHECK (live_rows >= 0),
  dead_rows         bigint      CHECK (dead_rows >= 0),
  vacuums           bigint      CHECK (vacuums >= 0),
  autovacuums       bigint      CHECK (autovacuums >= 0),
  autoanalyzes      bigint      CHECK (autoanalyzes >= 0),
  last_vacuum_at    timestamptz,
  CHECK ((kind = 'table') = (index_name = '')),
  CHECK (CASE kind WHEN 'table'
              THEN enforces IS NULL AND num_nulls(index_bytes, sequential_scans, live_rows, dead_rows, vacuums, autovacuums, autoanalyzes) = 0
              ELSE enforces IS NOT NULL AND num_nonnulls(index_bytes, sequential_scans, live_rows, dead_rows, vacuums, autovacuums, autoanalyzes,
                                last_vacuum_at) = 0 END),
  PRIMARY KEY (target_id, generation, day, schema_name, table_name, index_name)
) PARTITION BY RANGE (day);
CREATE INDEX relation_daily_by_relation ON observation.relation_daily
  (target_id, generation, schema_name, table_name, index_name, day DESC);

CREATE TRIGGER activity_samples_append_only BEFORE UPDATE OR DELETE ON observation.activity_samples
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER storage_samples_append_only BEFORE UPDATE OR DELETE ON observation.storage_samples
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER relation_daily_no_delete BEFORE DELETE ON observation.relation_daily
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();

-- ----- partitions: a day of activity, a month of storage -----

CREATE FUNCTION observation.ensure_history_partitions() RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog SET timezone = 'UTC' SET lock_timeout = '5s' AS $fn$
DECLARE
  today   date := date_trunc('day', clock_timestamp())::date;
  start   date;
  created integer := 0;
  name    text;
BEGIN
  PERFORM pg_advisory_xact_lock(1163412546, 1537273331);
  FOR i IN 0 .. 2 LOOP
    start := today + i;
    name := format('activity_samples_d%s', to_char(start, 'YYYYMMDD'));
    IF to_regclass(format('observation.%I', name)) IS NULL THEN
      EXECUTE format('CREATE TABLE observation.%I PARTITION OF observation.activity_samples FOR VALUES FROM (%L) TO (%L)',
                     name, start::timestamptz, (start + 1)::timestamptz);
      EXECUTE format('REVOKE ALL ON observation.%I FROM PUBLIC', name);
      created := created + 1;
    END IF;
  END LOOP;
  FOR i IN 0 .. 1 LOOP
    start := (date_trunc('month', today) + make_interval(months => i))::date;
    -- storage_samples before relation_daily, as every read and write of them does
    name := format('storage_samples_m%s', to_char(start, 'YYYYMM'));
    IF to_regclass(format('observation.%I', name)) IS NULL THEN
      EXECUTE format('CREATE TABLE observation.%I PARTITION OF observation.storage_samples FOR VALUES FROM (%L) TO (%L)',
                     name, start::timestamptz, (start + interval '1 month')::timestamptz);
      EXECUTE format('REVOKE ALL ON observation.%I FROM PUBLIC', name);
      created := created + 1;
    END IF;
    name := format('relation_daily_m%s', to_char(start, 'YYYYMM'));
    IF to_regclass(format('observation.%I', name)) IS NULL THEN
      EXECUTE format('CREATE TABLE observation.%I PARTITION OF observation.relation_daily FOR VALUES FROM (%L) TO (%L)',
                     name, start, (start + interval '1 month')::date);
      EXECUTE format('REVOKE ALL ON observation.%I FROM PUBLIC', name);
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END
$fn$;
REVOKE ALL ON FUNCTION observation.ensure_history_partitions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION observation.ensure_history_partitions() TO exdb_worker;

CREATE FUNCTION observation.drop_expired_history_partitions(p_activity_days integer, p_storage_days integer) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog SET timezone = 'UTC' SET lock_timeout = '5s' AS $fn$
DECLARE
  part    record;
  dropped integer := 0;
  today   date := date_trunc('day', clock_timestamp())::date;
  -- the first day after the partition
  bound   date;
BEGIN
  IF p_activity_days IS NULL OR p_activity_days < 7 OR p_activity_days > 400
     OR p_storage_days IS NULL OR p_storage_days < 90 OR p_storage_days > 800 THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = 'activity is kept 7 to 400 days and storage 90 to 800 days';
  END IF;
  PERFORM pg_advisory_xact_lock(1163412546, 1537273331);
  FOR part IN
    SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE (i.inhparent = 'observation.activity_samples'::regclass AND c.relname ~ '^activity_samples_d[0-9]{8}$')
        OR (i.inhparent = 'observation.relation_daily'::regclass AND c.relname ~ '^relation_daily_m[0-9]{6}$')
        OR (i.inhparent = 'observation.storage_samples'::regclass AND c.relname ~ '^storage_samples_m[0-9]{6}$')
     -- relation_daily last, as every read and write takes them
     ORDER BY c.relname LIKE 'relation%', c.relname
  LOOP
    IF part.relname LIKE 'activity%' THEN
      bound := to_date(right(part.relname, 8), 'YYYYMMDD') + 1;
      CONTINUE WHEN bound > today - p_activity_days;
    ELSE
      bound := (to_date(right(part.relname, 6), 'YYYYMM') + interval '1 month')::date;
      CONTINUE WHEN bound > today - p_storage_days;
    END IF;
    EXECUTE format('DROP TABLE observation.%I', part.relname);
    dropped := dropped + 1;
  END LOOP;
  RETURN dropped;
END
$fn$;
REVOKE ALL ON FUNCTION observation.drop_expired_history_partitions(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION observation.drop_expired_history_partitions(integer, integer) TO exdb_worker;

SELECT observation.ensure_history_partitions();

-- ----- privileges: the worker samples, serve only reads -----
GRANT SELECT ON observation.activity_samples, observation.storage_samples, observation.relation_daily
  TO exdb_serve, exdb_worker;
GRANT INSERT ON observation.activity_samples, observation.storage_samples TO exdb_worker;
GRANT INSERT, UPDATE ON observation.relation_daily TO exdb_worker;
