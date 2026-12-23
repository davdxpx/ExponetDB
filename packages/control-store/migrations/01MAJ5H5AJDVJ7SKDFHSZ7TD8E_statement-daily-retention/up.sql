-- The daily aggregates of statements leave after their retention
-- (data-retention.md §1: 400 days by default, 90 days to 5 years).
-- A day of the last 90 days stays, whoever deletes.
CREATE OR REPLACE TRIGGER statement_daily_no_delete BEFORE DELETE ON observation.statement_daily
  FOR EACH ROW WHEN (OLD.day >= (clock_timestamp() AT TIME ZONE 'UTC')::date - 90)
  EXECUTE FUNCTION control.reject_change();
-- The rollup rewrites the numbers of a day, never whose they are: a row cannot be moved to an
-- older day and then removed.
CREATE TRIGGER statement_daily_key_fixed BEFORE UPDATE ON observation.statement_daily
  FOR EACH ROW WHEN ((OLD.target_id, OLD.day, OLD.statement_key) IS DISTINCT FROM (NEW.target_id, NEW.day, NEW.statement_key))
  EXECUTE FUNCTION control.reject_change();
CREATE TRIGGER statement_daily_no_truncate BEFORE TRUNCATE ON observation.statement_daily
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

-- The worker's only way to delete: one bounded step per call, so that each step is a
-- short transaction of its own. It walks the primary key target by target and never reads
-- a day that stays. The retention is longer than the rollup looks back (28 days at most),
-- so a removed day is never written again.
CREATE FUNCTION observation.prune_statement_daily(p_retention_days integer, p_max_rows integer) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog SET timezone = 'UTC' SET lock_timeout = '5s' AS $fn$
DECLARE
  target  text;
  cutoff  date;
  step    integer;
  removed integer := 0;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 90 OR p_retention_days > 1830 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'retention must be between 90 and 1830 days';
  END IF;
  IF p_max_rows IS NULL OR p_max_rows < 1 OR p_max_rows > 10000 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'rows per step must be between 1 and 10000';
  END IF;
  cutoff := clock_timestamp()::date - p_retention_days;
  FOR target IN SELECT t.target_id FROM registry.targets t ORDER BY t.target_id LOOP
    DELETE FROM observation.statement_daily d
     USING (SELECT e.target_id, e.day, e.statement_key
              FROM observation.statement_daily e
             WHERE e.target_id = target AND e.day < cutoff
             ORDER BY e.target_id, e.day, e.statement_key
             LIMIT p_max_rows - removed
               FOR UPDATE SKIP LOCKED) x
     WHERE d.target_id = x.target_id AND d.day = x.day AND d.statement_key = x.statement_key;
    GET DIAGNOSTICS step = ROW_COUNT;
    removed := removed + step;
    EXIT WHEN removed >= p_max_rows;
  END LOOP;
  RETURN removed;
END
$fn$;
REVOKE ALL ON FUNCTION observation.prune_statement_daily(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION observation.prune_statement_daily(integer, integer) TO exdb_worker;
