-- Maturation REV-APR P1-1: the plans a window step-up is bound to, for the confirming page.
CREATE TABLE stepup.step_up_plans (
  step_up_id text NOT NULL REFERENCES stepup.step_ups (step_up_id) ON DELETE RESTRICT,
  plan_id    text NOT NULL REFERENCES operations.plans (plan_id) ON DELETE RESTRICT,
  plan_hash  text NOT NULL CHECK (plan_hash ~ '^sha256:'),
  PRIMARY KEY (step_up_id, plan_id)
);

-- Written only in the creating transaction of a window step-up, at most 25 plans; never changed.
CREATE FUNCTION stepup.step_up_plans_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  bound text;
  born text;
  listed integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'the plans of a step-up never change' USING ERRCODE = 'EXO12';
  END IF;
  SELECT s.action, s.xmin::text INTO bound, born FROM stepup.step_ups s WHERE s.step_up_id = NEW.step_up_id;
  IF bound IS DISTINCT FROM 'authorization_window.create' OR born <> pg_current_xact_id()::xid::text THEN
    RAISE EXCEPTION 'a window step-up lists its plans when it is created' USING ERRCODE = 'EXO12';
  END IF;
  SELECT count(*) INTO listed FROM stepup.step_up_plans WHERE step_up_id = NEW.step_up_id;
  IF listed >= 25 THEN
    RAISE EXCEPTION 'a window step-up lists at most 25 plans' USING ERRCODE = 'EXO12';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION stepup.step_up_plans_guard() FROM PUBLIC;
CREATE TRIGGER step_up_plans_guard BEFORE INSERT OR UPDATE OR DELETE ON stepup.step_up_plans
  FOR EACH ROW EXECUTE FUNCTION stepup.step_up_plans_guard();
CREATE TRIGGER step_up_plans_no_truncate BEFORE TRUNCATE ON stepup.step_up_plans
  FOR EACH STATEMENT EXECUTE FUNCTION control.reject_change();

GRANT SELECT, INSERT ON stepup.step_up_plans TO exdb_serve;
