//go:build pgit

package capabilities

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agent"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgtest"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// sharedDatabase is where a role that is no superuser gets rights in pg_catalog.
const sharedDatabase = "schema_check"

// schemaLab changes the database postgres and one of its own, and sets both back.
func schemaLab(t *testing.T, h *harness) func(database, sql string) {
	t.Helper()
	do := func(database, sql string) {
		t.Helper()
		c, err := h.env.connect(context.Background(), h.in, database)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		for _, s := range strings.Split(sql, ";\n") {
			if _, err := c.Query(context.Background(), s); err != nil {
				t.Fatalf("%s: %v", s, err)
			}
		}
	}
	// Also at the start: a run that was killed left it behind.
	restore := func() {
		do("", `DROP DATABASE IF EXISTS `+sharedDatabase+` WITH (FORCE)`)
		do("", `DO $$BEGIN IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'schema_check') THEN
			DROP OWNED BY schema_check; DROP ROLE schema_check; END IF; END$$`)
	}
	restore()
	t.Cleanup(restore)
	do("", `CREATE ROLE schema_check`)
	do("", `CREATE DATABASE `+sharedDatabase+` OWNER schema_check`)
	return do
}

func TestAJobAsksForTheSystemSchemaFirst(t *testing.T) {
	for _, in := range pgtest.Instances(t) {
		t.Run(in.LocalName, func(t *testing.T) {
			h := newHarness(t, in)
			do := schemaLab(t, h)
			inspect := func(database string) error {
				_, err := h.run("postgres.extensions.inspect@2",
					h.job("postgres.extensions.inspect@2", obj("cluster", h.cluster(), "database", database)))
				return err
			}
			if err := inspect(sharedDatabase); err != nil {
				t.Fatal(err)
			}
			// What an extension puts there belongs to a superuser, also when the
			// owner of the database creates it.
			do(sharedDatabase, `SET ROLE schema_check;
				CREATE EXTENSION citext SCHEMA pg_catalog;
				RESET ROLE;
				CREATE EXTENSION hstore SCHEMA pg_catalog`)
			if err := inspect(sharedDatabase); err != nil {
				t.Errorf("extensions in pg_catalog: %v", err)
			}
			for name, c := range map[string][2]string{
				"a right": {`GRANT CREATE ON SCHEMA pg_catalog TO schema_check`, `REVOKE CREATE ON SCHEMA pg_catalog FROM schema_check`},
				"everybody's right": {`GRANT CREATE ON SCHEMA pg_catalog TO PUBLIC`,
					`REVOKE CREATE ON SCHEMA pg_catalog FROM PUBLIC`},
				"the schema": {`ALTER SCHEMA pg_catalog OWNER TO schema_check`, `ALTER SCHEMA pg_catalog OWNER TO postgres`},
				"a function": {`CREATE FUNCTION pg_catalog.schema_check() RETURNS int LANGUAGE sql AS 'SELECT 1';
					ALTER FUNCTION pg_catalog.schema_check() OWNER TO schema_check`, `DROP FUNCTION pg_catalog.schema_check()`},
				// More of the names that are asked for: the statement itself fails.
				"another aclexplode": {`CREATE FUNCTION pg_catalog.aclexplode(VARIADIC anyarray) RETURNS int LANGUAGE sql AS 'SELECT 1';
					CREATE FUNCTION pg_catalog.aclexplode(anyelement) RETURNS int LANGUAGE sql AS 'SELECT 1';
					ALTER FUNCTION pg_catalog.aclexplode(anyarray) OWNER TO schema_check`,
					`DROP FUNCTION pg_catalog.aclexplode(anyarray);
					DROP FUNCTION pg_catalog.aclexplode(anyelement)`},
				"another pg_is_in_recovery": {`CREATE FUNCTION pg_catalog.pg_is_in_recovery(int DEFAULT 1) RETURNS boolean LANGUAGE sql AS 'SELECT true';
					ALTER FUNCTION pg_catalog.pg_is_in_recovery(int) OWNER TO schema_check`, `DROP FUNCTION pg_catalog.pg_is_in_recovery(int)`},
				"another pg_control_system": {`CREATE FUNCTION pg_catalog.pg_control_system(int DEFAULT 1) RETURNS int LANGUAGE sql AS 'SELECT 1';
					ALTER FUNCTION pg_catalog.pg_control_system(int) OWNER TO schema_check`, `DROP FUNCTION pg_catalog.pg_control_system(int)`},
				"a type": {`CREATE DOMAIN pg_catalog.schema_check AS text;
					ALTER DOMAIN pg_catalog.schema_check OWNER TO schema_check`, `DROP DOMAIN pg_catalog.schema_check`},
				"a view": {`ALTER VIEW pg_catalog.pg_stat_archiver OWNER TO schema_check`, `ALTER VIEW pg_catalog.pg_stat_archiver OWNER TO postgres`},
				"an operator": {`CREATE OPERATOR pg_catalog.<<<<> (LEFTARG = bool, RIGHTARG = bool, FUNCTION = pg_catalog.booleq);
					ALTER OPERATOR pg_catalog.<<<<> (bool, bool) OWNER TO schema_check`, `DROP OPERATOR pg_catalog.<<<<> (bool, bool)`},
			} {
				do(sharedDatabase, `SET allow_system_table_mods = on;
					`+c[0])
				err := inspect(sharedDatabase)
				if !errors.Is(err, pgwire.ErrSystemSchemaShared) ||
					!strings.HasPrefix(err.Error(), "system_schema_shared: database "+sharedDatabase+": ") {
					t.Errorf("%s: %v", name, err)
				}
				// The right is one of the database.
				if err := inspect("postgres"); err != nil {
					t.Errorf("%s: another database: %v", name, err)
				}
				do(sharedDatabase, `SET allow_system_table_mods = on;
					`+c[1])
				if err := inspect(sharedDatabase); err != nil {
					t.Errorf("%s, taken back: %v", name, err)
				}
			}

			// The precondition leaves it to the job to say so.
			args := obj("cluster", h.cluster())
			do("", `CREATE FUNCTION pg_catalog.pg_control_system(int DEFAULT 1) RETURNS int LANGUAGE sql AS 'SELECT 1'`)
			reload := h.job("postgres.reload@2", args)
			_, err := h.run("postgres.reload@2", reload)
			do("", `DROP FUNCTION pg_catalog.pg_control_system(int)`)
			if !errors.Is(err, pgwire.ErrSystemSchemaShared) {
				t.Errorf("another pg_control_system in postgres: %v", err)
			}

			// Nor do those that do not ask, where a name of theirs is not unique.
			do("", `CREATE FUNCTION pg_catalog.current_setting(text, int DEFAULT 1) RETURNS text LANGUAGE sql AS 'SELECT NULL::text'`)
			for _, key := range []string{"postgres.status@1", "wal.archive_status@1", "wal.archive_status@2"} {
				if _, err := h.run(key, h.job(key, args)); !errors.Is(err, pgwire.ErrSystemSchemaShared) {
					t.Errorf("another current_setting: %s: %v", key, err)
				}
			}
			do("", `DROP FUNCTION pg_catalog.current_setting(text, int)`)

			// What is asked before the answer, or without one, reads no view.
			c, err := h.env.connect(context.Background(), in, "")
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			for _, m := range regexp.MustCompile(`(?:FROM|JOIN) pg_catalog\.(\w+) `).FindAllStringSubmatch(pgwire.SystemSchemaSQL, -1) {
				rows, err := c.Query(context.Background(), `SELECT relkind::text AS kind FROM pg_catalog.pg_class WHERE oid = $1::regclass`, "pg_catalog."+m[1])
				if err != nil || rows.Each()[0].Text("kind") != "r" {
					t.Errorf("%s is no table: %v", m[1], err)
				}
			}

			// Every capability, by its place in asksFirst.
			do("", `GRANT CREATE ON SCHEMA pg_catalog TO schema_check`)
			args = obj("cluster", h.cluster(), "database", "postgres", "source", "postgresql")
			for key, c := range h.caps {
				if why := asksFirst[key]; why == noDatabase || why == ofTheEngine {
					continue // no session: TestOnlyJobsAndTheSetupAskForTheSystemSchema
				}
				ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
				run := agent.NewRun(c.EffectStep(), time.Now, func(string, canon.Value) ([]byte, bool) { return nil, false })
				h.helper.run = run
				_, err := c.Run(ctx, &verify.Job{Args: args}, run)
				cancel()
				if asks := errors.Is(err, pgwire.ErrSystemSchemaShared); asks != (asksFirst[key] == "") || asks && (run.EffectPassed() || len(run.Steps()) > 0) {
					t.Errorf("%s: %v, steps %v", key, err, run.Steps())
				}
			}
			for _, s := range Services(h.env)(context.Background()) {
				if s.ServiceState != "running" || s.WALDirectoryBytes != 0 {
					t.Errorf("the heartbeat: %+v", s)
				}
			}

			// An operation that began to change the host comes to its end.
			for _, continues := range []bool{false, true} {
				key := "postgres.reload@2"
				run := agent.NewRun(h.caps[key].EffectStep(), time.Now, nil)
				run.Continues = continues
				h.helper.run = run
				_, err := h.caps[key].Run(context.Background(), h.job(key, obj("cluster", h.cluster())), run)
				if continues && err != nil || !continues && !errors.Is(err, pgwire.ErrSystemSchemaShared) {
					t.Errorf("continues %v: %v", continues, err)
				}
			}
			do("", `REVOKE CREATE ON SCHEMA pg_catalog FROM schema_check`)
		})
	}
}

// The jobs that read, plans too, leave their operation as not begun in the
// journal on the disk: the job that changes something then asks first.
func TestAnOperationThatOnlyReadHasNotBegun(t *testing.T) {
	for _, in := range pgtest.Instances(t) {
		t.Run(in.LocalName, func(t *testing.T) {
			h := newHarness(t, in)
			dir := t.TempDir()
			if err := journal.Init(dir); err != nil {
				t.Fatal(err)
			}
			j, err := journal.Open(dir, time.Now)
			if err != nil {
				t.Fatal(err)
			}
			defer j.Close()
			onDisk := func() bool {
				t.Helper()
				disk, err := journal.OpenReadOnly(dir, time.Now)
				if err != nil {
					t.Fatal(err)
				}
				defer disk.Close()
				return disk.Began(operationID)
			}
			do := func(key string, args canon.Object) {
				t.Helper()
				job, steps := h.job(key, args), 0
				if err := j.Accept(journal.Accepted{JobID: job.JobID, OperationID: job.OperationID, Capability: key}); err != nil {
					t.Fatal(err)
				}
				if err := j.Start(job.JobID); err != nil {
					t.Fatal(err)
				}
				h.atStep = func(name, state string, _ func()) error {
					steps++
					return j.Step(job.JobID, steps-1, name, state)
				}
				defer func() { h.atStep = nil }()
				if _, err := h.run(key, job); err != nil {
					t.Fatalf("%s: %v", key, err)
				}
				if steps == 0 {
					t.Errorf("%s journals no step", key)
				}
			}
			cl := h.cluster()
			change := canon.Array{obj("name", "work_mem", "value", "24MB")}
			names := canon.Array{canon.String("db.exdb.test")}
			now := time.Now().UTC()
			reads := map[string]canon.Object{
				"postgres.status@1":             obj("cluster", cl),
				"postgres.restart.plan@2":       obj("cluster", cl),
				"postgres.config.inspect@2":     obj("cluster", cl),
				"postgres.config.plan@2":        obj("cluster", cl, "changes", change),
				"postgres.hba.inspect@2":        obj("cluster", cl),
				"postgres.tls.inspect@1":        obj("cluster", cl),
				"postgres.tls.plan@1":           obj("cluster", cl, "dnsNames", names, "ipAddresses", canon.Array{}),
				"postgres.roles.inspect@2":      obj("cluster", cl, "expectSettings", canon.Array{}),
				"postgres.roles.plan@2":         obj("cluster", cl, "roles", canon.Array{}),
				"postgres.extensions.inspect@1": obj("cluster", cl, "database", "postgres"),
				"postgres.extensions.inspect@2": obj("cluster", cl, "database", "postgres"),
				"disk.stats@1":                  obj("cluster", cl),
				"wal.status@1":                  obj("cluster", cl),
				"wal.archive_status@1":          obj("cluster", cl),
				"wal.archive_status@2":          obj("cluster", cl),
				"log.inspect@2": obj("source", "postgresql", "cluster", cl, "since", now.Add(-time.Minute).Format(time.RFC3339),
					"until", now.Format(time.RFC3339), "minSeverity", "info", "maxLines", 50),
			}
			for key, why := range asksFirst {
				if c := h.caps[key]; c.EffectStep() == "" && why != noDatabase && why != ofTheEngine && reads[key] == nil {
					t.Errorf("%s reads a database and is not here", key)
				}
			}
			for key, args := range reads {
				do(key, args)
				if onDisk() {
					t.Fatalf("%s began the operation", key)
				}
			}
			do("postgres.reload@2", obj("cluster", cl))
			if !onDisk() {
				t.Error("a change did not begin the operation")
			}
		})
	}
}

// A server that does not answer in time is no yes, and has a reason of its own.
func TestASystemSchemaThatIsNotReadIsNoYes(t *testing.T) {
	in := pgtest.Instances(t)[0]
	h := newHarness(t, in)
	ctx := context.Background()
	holder, err := h.env.connect(ctx, in, "")
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	c, err := h.env.connect(ctx, in, "")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for _, s := range []string{`BEGIN`, `LOCK TABLE pg_catalog.pg_operator IN ACCESS EXCLUSIVE MODE`} {
		if _, err := holder.Query(ctx, s); err != nil {
			t.Fatal(err)
		}
	}
	at := time.Now()
	err = c.CheckSystemSchema(ctx, pgwire.SystemSchemaLimit)
	if !errors.Is(err, pgwire.ErrSystemSchemaUnread) || errors.Is(err, pgwire.ErrSystemSchemaShared) || time.Since(at) > 20*time.Second {
		t.Fatalf("%v after %s", err, time.Since(at))
	}
}
