-- An operation that runs in slices (ADR-0049). It stays `running` between them; returned_at says
-- that its worker gave it back on purpose. The transaction that ends the lease writes it, the one
-- that takes the next lease removes it: a worker that vanished leaves none.
CREATE TABLE operations.operation_slices (
  operation_id       text        PRIMARY KEY REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  returned_at        timestamptz,
  returned_by        text        CHECK (returned_by ~ '^prc_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  next_at            timestamptz,
  paused_at          timestamptz,
  -- who paused it; null: the run itself
  paused_by          text        CHECK (paused_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  pause_reason       text        CHECK (pause_reason IN ('person', 'no_progress')),
  stop_requested_at  timestamptz,
  stop_requested_by  text        CHECK (stop_requested_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  -- a copy for the screen: the target's event log decides how far the run is
  progress           jsonb       NOT NULL DEFAULT '{}'
                                 CHECK (jsonb_typeof(progress) = 'object' AND octet_length(progress::text) <= 8192),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((returned_at IS NULL) = (returned_by IS NULL) AND (returned_at IS NULL) = (next_at IS NULL)),
  CHECK ((paused_at IS NULL) = (pause_reason IS NULL)),
  CHECK ((paused_by IS NOT NULL) = (pause_reason IS NOT DISTINCT FROM 'person')),
  CHECK ((stop_requested_at IS NULL) = (stop_requested_by IS NULL))
);

GRANT SELECT ON operations.operation_slices TO exdb_serve, exdb_worker;
GRANT INSERT ON operations.operation_slices TO exdb_worker;
GRANT UPDATE (returned_at, returned_by, next_at, paused_at, paused_by, pause_reason, progress, updated_at)
  ON operations.operation_slices TO exdb_worker;
-- A person pauses, continues or stops a run; only the worker takes it up and gives it back.
GRANT UPDATE (paused_at, paused_by, pause_reason, stop_requested_at, stop_requested_by, updated_at)
  ON operations.operation_slices TO exdb_serve;
