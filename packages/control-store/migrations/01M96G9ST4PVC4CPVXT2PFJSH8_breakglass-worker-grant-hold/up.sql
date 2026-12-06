-- The worker's grant hold (REV-BG R8-1): the lock order is identity, grant rows in grant-id
-- order, plan and operation rows, then the audit chain. A lifecycle step of the worker calls this
-- first with every grant it will touch; a key share conflicts with the update lock of an
-- acceptance, an approval check or a revocation, so the worker waits for them before it holds
-- anything they want. It reads nothing back but the count of rows held.
CREATE FUNCTION breakglass.hold_grants(p_grants text[]) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  held integer := 0;
  g record;
BEGIN
  FOR g IN SELECT gr.grant_id FROM breakglass.grants gr
            WHERE gr.grant_id = ANY (p_grants)
            ORDER BY gr.grant_id FOR KEY SHARE LOOP
    held := held + 1;
  END LOOP;
  RETURN held;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.hold_grants(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.hold_grants(text[]) TO exdb_worker;
