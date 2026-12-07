-- The row holds of break-glass and notification writes (REV-BG R8-1, R9-1). The lock order of
-- every path: identity rows, grant rows (each in id order), plan and operation rows, the audit
-- chain. A transaction that will write rows referencing identities or grants after its first audit
-- event (notifications, deliveries, grant events, revocations) calls this first with every such
-- row. A key share conflicts only with an update lock (a revocation, an acceptance, a sign-out
-- everywhere, a recovery, an erasure, a role-binding change), so the caller waits for those before
-- it holds anything they want. It reads nothing back but the count of rows held.
CREATE FUNCTION breakglass.hold_rows(p_identities text[], p_grants text[]) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  held integer := 0;
  r record;
BEGIN
  FOR r IN SELECT i.identity_id FROM auth.identities i
            WHERE i.identity_id = ANY (coalesce(p_identities, '{}'))
            ORDER BY i.identity_id FOR KEY SHARE LOOP
    held := held + 1;
  END LOOP;
  FOR r IN SELECT g.grant_id FROM breakglass.grants g
            WHERE g.grant_id = ANY (coalesce(p_grants, '{}'))
            ORDER BY g.grant_id FOR KEY SHARE LOOP
    held := held + 1;
  END LOOP;
  RETURN held;
END
$fn$;
REVOKE ALL ON FUNCTION breakglass.hold_rows(text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION breakglass.hold_rows(text[], text[]) TO exdb_serve, exdb_worker;
