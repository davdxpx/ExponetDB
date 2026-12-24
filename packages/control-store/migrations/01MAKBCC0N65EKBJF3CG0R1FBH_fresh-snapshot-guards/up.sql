-- Guards that decide by rows of other transactions need a snapshot of now
-- (control-database.md §4, "Isolation of writes").

CREATE FUNCTION control.require_read_committed() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'EXC01',
      MESSAGE = format('%I.%I is written under READ COMMITTED only', TG_TABLE_SCHEMA, TG_TABLE_NAME);
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION control.require_read_committed() FROM PUBLIC;

-- The audit chain last, because nearly every transaction ends there. Some
-- transactions write these tables in another order, so a deadlock with running
-- work stays possible; the migration then fails as a whole and is run again.
CREATE TRIGGER identities_read_committed BEFORE INSERT OR UPDATE ON auth.identities
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER role_bindings_read_committed BEFORE INSERT OR UPDATE ON auth.role_bindings
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER web_sessions_read_committed BEFORE INSERT OR UPDATE ON auth.web_sessions
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER clients_read_committed BEFORE UPDATE ON oauth.clients
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER grants_read_committed BEFORE UPDATE ON oauth.grants
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER service_account_responsibles_read_committed BEFORE INSERT ON oauth.service_account_responsibles
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER signout_epochs_read_committed BEFORE INSERT OR UPDATE ON breakglass.signout_epochs
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER plan_approvals_read_committed BEFORE INSERT ON approvals.plan_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER authorization_windows_read_committed BEFORE INSERT OR UPDATE ON approvals.authorization_windows
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER authorization_window_plans_read_committed BEFORE INSERT OR UPDATE ON approvals.authorization_window_plans
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER environments_read_committed BEFORE UPDATE ON registry.environments
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER servers_read_committed BEFORE UPDATE ON registry.servers
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER clusters_read_committed BEFORE UPDATE ON registry.clusters
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER databases_read_committed BEFORE UPDATE ON registry.databases
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER repositories_read_committed BEFORE INSERT OR UPDATE ON backups.repositories
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER bundle_revisions_read_committed BEFORE DELETE ON migrations.bundle_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
CREATE TRIGGER audit_events_read_committed BEFORE INSERT ON audit.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION control.require_read_committed();
