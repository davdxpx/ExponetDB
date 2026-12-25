//go:build pgit

package hostsetup

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgtest"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// The sessions of the setup and the removal have settings of their own: what
// the server is asked has the same answer however its database is set up.
func TestTheAnswersDoNotDependOnTheDatabase(t *testing.T) {
	ctx := context.Background()
	for _, in := range pgtest.Instances(t) {
		t.Run(in.LocalName, func(t *testing.T) {
			h := &Host{Run: Execute, LookupUser: LookupUser}
			major, err := strconv.Atoi(strings.Split(in.LocalName, "/")[0])
			if err != nil {
				t.Fatal(err)
			}
			c := &Cluster{LocalName: in.LocalName, Major: major, Port: in.Port, Owner: "postgres", facts: facts{Sockets: in.SocketDirectory}}
			ask := func(sql string) string {
				t.Helper()
				c.unproven = nil // also what sets the schema back
				out, err := h.asOwner(ctx, c, sql)
				if err != nil {
					t.Fatalf("%s: %v", sql, err)
				}
				return out
			}
			questions := []string{factsQuery, callersQuery, roleUseQuery}
			var before []string
			for _, sql := range questions {
				before = append(before, ask(sql))
			}
			const session = `SELECT concat_ws(' ', pg_catalog.current_setting('search_path'), current_user, pg_catalog.current_setting('transaction_isolation'))`
			questions, before = append(questions, session), append(before, "pg_catalog postgres read committed")
			// Also at the start: a run that was killed left it behind.
			restore := func() {
				ask(`SET ROLE NONE; REVOKE CREATE ON SCHEMA pg_catalog FROM PUBLIC;
					DROP FUNCTION IF EXISTS pg_catalog.pg_is_in_recovery(int); ALTER DATABASE postgres RESET ALL;
					DROP SCHEMA IF EXISTS setup_test CASCADE; DROP ROLE IF EXISTS setup_test`)
			}
			restore()
			t.Cleanup(restore)
			changes := []string{
				`CREATE SCHEMA setup_test;
				CREATE FUNCTION setup_test.fails(text[], text[]) RETURNS boolean LANGUAGE sql AS 'SELECT 1 / 0 = 0';
				CREATE OPERATOR setup_test.= (LEFTARG = text[], RIGHTARG = text[], FUNCTION = setup_test.fails);
				ALTER DATABASE postgres SET search_path = setup_test, pg_catalog`,
				`CREATE ROLE setup_test; ALTER DATABASE postgres SET role = setup_test`,
				`ALTER DATABASE postgres SET default_transaction_isolation = serializable;
				ALTER DATABASE postgres SET default_transaction_read_only = on`,
			}
			if major >= 17 {
				changes = append(changes, `ALTER DATABASE postgres SET transaction_timeout = '1ms'`,
					`CREATE SCHEMA setup_test; CREATE FUNCTION setup_test.begin() RETURNS event_trigger LANGUAGE plpgsql
						AS $$BEGIN PERFORM pg_catalog.set_config('search_path', 'setup_test', false); END$$;
					CREATE EVENT TRIGGER setup_test ON login EXECUTE FUNCTION setup_test.begin()`)
			}
			if err := h.checkSystemSchema(ctx, c); err != nil {
				t.Error(err)
			}
			ask(`GRANT CREATE ON SCHEMA pg_catalog TO PUBLIC`)
			if err := h.checkSystemSchema(ctx, c); !errors.Is(err, pgwire.ErrSystemSchemaShared) {
				t.Errorf("everybody may create in pg_catalog: %v", err)
			}
			restore()
			// The words of psql for more functions of a name than PostgreSQL's own.
			ask(`CREATE FUNCTION pg_catalog.pg_is_in_recovery(int DEFAULT 1) RETURNS boolean LANGUAGE sql AS 'SELECT true'`)
			if err := h.checkSystemSchema(ctx, c); !errors.Is(err, pgwire.ErrSystemSchemaShared) {
				t.Errorf("another pg_is_in_recovery: %v", err)
			}
			restore()
			for _, change := range changes {
				ask(change)
				for i, sql := range questions {
					if after, err := h.asOwner(ctx, c, sql); err != nil || after != before[i] {
						t.Errorf("after %s\nanother answer to question %d: %v\n%s\n%s", change, i, err, before[i], after)
					}
				}
				restore()
			}
		})
	}
}
