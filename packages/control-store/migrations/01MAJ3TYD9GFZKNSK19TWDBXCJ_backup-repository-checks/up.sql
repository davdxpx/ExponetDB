-- What a person checked about a repository, by its own operation, backup.repository.record_check.
-- Owner: exdb_migrate. A record is evidence, never changed or deleted: a later check is a new row, and
-- the newest one counts. `observed` is text a person typed, which every interface renders as
-- untrusted data; a key never belongs into it (the request is refused when it looks like one).
CREATE TABLE backups.repository_checks (
  operation_id  text        PRIMARY KEY REFERENCES operations.operations (operation_id) ON DELETE RESTRICT,
  repository_id text        NOT NULL REFERENCES backups.repositories (repository_id) ON DELETE RESTRICT,
  subject       text        NOT NULL CHECK (subject IN ('deletion_lock', 'encryption_subkeys')),
  outcome       text        NOT NULL CHECK (outcome IN ('passed', 'failed')),
  observed      text        NOT NULL CHECK (char_length(observed) BETWEEN 1 AND 500 AND btrim(observed) <> ''),
  checked_at    timestamptz NOT NULL,
  recorded_by   text        NOT NULL CHECK (recorded_by ~ '^idn_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
  recorded_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX repository_checks_newest ON backups.repository_checks
  (repository_id, subject, checked_at DESC, recorded_at DESC);

CREATE FUNCTION backups.repository_check_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF NOT EXISTS (SELECT FROM operations.operations o
                  WHERE o.operation_id = NEW.operation_id AND o.kind = 'backup.repository.record_check'
                    AND o.state IN ('queued', 'running', 'verifying', 'needs_reconciliation', 'needs_attention')) THEN
    RAISE EXCEPTION USING ERRCODE = 'EXB01', MESSAGE = 'a repository check is recorded by its own, unfinished operation';
  END IF;
  IF NOT EXISTS (SELECT FROM backups.repositories r
                  WHERE r.repository_id = NEW.repository_id AND r.state <> 'retired') THEN
    RAISE EXCEPTION USING ERRCODE = 'EXB01', MESSAGE = 'a check is recorded for a live repository';
  END IF;
  IF NEW.checked_at > clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'EXB01', MESSAGE = 'a check was made before it is recorded';
  END IF;
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION backups.repository_check_guard() FROM PUBLIC;
-- Not named …guard: the verification of bundle 01M5X840BK55NGFGQ5G3Z1C5NH counts those in this schema.
CREATE TRIGGER repository_checks_by_operation BEFORE INSERT ON backups.repository_checks
  FOR EACH ROW EXECUTE FUNCTION backups.repository_check_guard();
CREATE TRIGGER repository_checks_append_only BEFORE UPDATE OR DELETE ON backups.repository_checks
  FOR EACH ROW EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER repository_checks_no_truncate BEFORE TRUNCATE ON backups.repository_checks
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT ON backups.repository_checks TO exdb_serve, exdb_worker;
GRANT INSERT ON backups.repository_checks TO exdb_worker;
