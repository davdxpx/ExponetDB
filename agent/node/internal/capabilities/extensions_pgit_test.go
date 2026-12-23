//go:build pgit

package capabilities

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

const (
	eventDatabase = "exdb_event_triggers"
	eventOwner    = "exdb_event_owner"
)

// eventLab is a database of an ordinary owner whose event triggers call a
// function of that owner, which records every run in own.ran. Its own
// sessions keep event triggers off where the server can, so only a session
// under test can leave a record.
type eventLab struct {
	*harness
	args canon.Object
}

func newEventLab(t *testing.T, h *harness) *eventLab {
	t.Helper()
	l := &eventLab{harness: h}
	drop := func() {
		h.sql(`DROP DATABASE IF EXISTS ` + eventDatabase + ` WITH (FORCE)`)
		h.sql(`DROP ROLE IF EXISTS ` + eventOwner)
	}
	drop()
	h.sql(`CREATE ROLE ` + eventOwner)
	h.sql(`CREATE DATABASE ` + eventDatabase + ` OWNER ` + eventOwner)
	t.Cleanup(drop)
	l.do(`SET ROLE `+eventOwner,
		`CREATE SCHEMA own`,
		`CREATE TABLE own.ran (at text)`,
		`CREATE FUNCTION own.note() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
		   INSERT INTO own.ran VALUES (tg_event || ' ' || tg_tag);
		 END $$`)
	l.do(`CREATE EVENT TRIGGER note_start ON ddl_command_start EXECUTE FUNCTION own.note()`,
		`CREATE EVENT TRIGGER note_end ON ddl_command_end EXECUTE FUNCTION own.note()`)
	if l.held() {
		l.do(`CREATE EVENT TRIGGER note_login ON login EXECUTE FUNCTION own.note()`,
			`ALTER EVENT TRIGGER note_login ENABLE ALWAYS`)
	}
	l.do(`TRUNCATE own.ran`)
	l.args = obj("cluster", h.cluster(), "database", eventDatabase)
	return l
}

// do runs the statements in one session of the agent's role.
func (l *eventLab) do(statements ...string) {
	l.t.Helper()
	c := l.conn()
	defer c.Close()
	for _, q := range statements {
		if err := c.Exec(context.Background(), q); err != nil {
			l.t.Fatalf("%s: %v", q, err)
		}
	}
}

func (l *eventLab) conn() *pgwire.Conn {
	l.t.Helper()
	c, err := l.env.connect(context.Background(), l.in, eventDatabase)
	if err != nil {
		l.t.Fatal(err)
	}
	return c
}

func (l *eventLab) held() bool {
	l.t.Helper()
	c := l.conn()
	defer c.Close()
	held, err := c.EventTriggersHeld(context.Background())
	if err != nil {
		l.t.Fatal(err)
	}
	return held
}

func (l *eventLab) one(q string) string {
	l.t.Helper()
	c := l.conn()
	defer c.Close()
	rows, err := c.Query(context.Background(), q)
	if err != nil {
		l.t.Fatalf("%s: %v", q, err)
	}
	return *rows.Values[0][0]
}

func (l *eventLab) step(inspected canon.Object, op string) canon.Object {
	l.t.Helper()
	for _, a := range list(inspected, "available") {
		if a := a.(canon.Object); text(a, "name") == "pg_trgm" {
			return obj("cluster", l.cluster(), "database", eventDatabase, "expectedExtensionsDigest", text(inspected, "extensionsDigest"),
				"steps", canon.Array{obj("op", op, "name", "pg_trgm", "schema", "public", "version", text(a, "defaultVersion"))})
		}
	}
	l.t.Fatal("pg_trgm is not available")
	return nil
}

func namesOf(o canon.Object, key string) string {
	var out []string
	for _, n := range list(o, key) {
		out = append(out, string(n.(canon.String)))
	}
	return strings.Join(out, " ")
}

// No extension change, inspection or plain connection of the agent runs an
// event trigger of the database, in both majors of the capability.
func TestExtensionChangesRunNoEventTrigger(t *testing.T) {
	eachMajor(t, func(t *testing.T, h *harness) {
		for _, major := range []string{"@1", "@2"} {
			t.Run(major, func(t *testing.T) {
				l := newEventLab(t, h)
				held := l.held()
				if want := h.in.LocalName[:2] != "16"; held != want {
					t.Fatalf("event triggers held: %v", held)
				}
				enabled := "note_end note_start"
				if held {
					enabled = "note_end note_login note_start"
				}
				inspected := l.must("postgres.extensions.inspect"+major, l.args)
				if major == "@2" && (boolOf(inspected, "eventTriggersHeld") != held || namesOf(inspected, "enabledEventTriggers") != enabled) {
					t.Fatalf("%s", mustJSON(obj("held", boolOf(inspected, "eventTriggersHeld"), "enabled", namesOf(inspected, "enabledEventTriggers"))))
				}
				key := "postgres.extensions.apply" + major
				out, err := l.run(key, l.job(key, l.step(inspected, "create")))
				if !held {
					// PostgreSQL 16: refused before the effect, naming them and the way out.
					if !errors.Is(err, ErrPrecondition) || !strings.Contains(err.Error(), "note_end, note_start") ||
						!strings.Contains(err.Error(), "ALTER EVENT TRIGGER") {
						t.Fatalf("%v", err)
					}
					for _, s := range l.steps {
						if s.Name == "execute" {
							t.Fatal("the refusal came after the effect began")
						}
					}
					if n := l.one(`SELECT count(*) FROM own.ran`); n != "0" {
						t.Fatalf("%s runs", n)
					}
					if n := l.one(`SELECT count(*) FROM pg_extension WHERE extname = 'pg_trgm'`); n != "0" {
						t.Fatal("the extension was created")
					}
					// Disabled for the change: it goes through.
					l.do(`ALTER EVENT TRIGGER note_start DISABLE`, `ALTER EVENT TRIGGER note_end DISABLE`, `TRUNCATE own.ran`)
					out, err = l.run(key, l.job(key, l.step(inspected, "create")))
					enabled = ""
				}
				if err != nil {
					t.Fatal(err)
				}
				if major == "@2" && namesOf(out, "eventTriggersNotRun") != enabled {
					t.Fatalf("not run: %q", namesOf(out, "eventTriggersNotRun"))
				}
				if n := l.one(`SELECT count(*) FROM pg_extension WHERE extname = 'pg_trgm'`); n != "1" {
					t.Fatal("the extension was not created")
				}
				if ran := l.one(`SELECT coalesce(string_agg(at, ', '), 'none') FROM own.ran`); ran != "none" {
					t.Fatalf("ran: %s", ran)
				}
			})
		}
	})
}

// The triggers of the lab are live, so the test above does not pass because
// nothing would run anyway.
func TestTheEventTriggersOfTheLabAreLive(t *testing.T) {
	eachMajor(t, func(t *testing.T, h *harness) {
		l := newEventLab(t, h)
		c := l.conn()
		defer c.Close()
		ctx := context.Background()
		if l.held() {
			if err := c.Exec(ctx, `SET event_triggers = on`); err != nil {
				t.Fatal(err)
			}
		}
		if err := c.Exec(ctx, `CREATE EXTENSION pg_trgm SCHEMA public`); err != nil {
			t.Fatal(err)
		}
		if ran := l.one(`SELECT string_agg(DISTINCT at, ', ') FROM own.ran WHERE at LIKE '%EXTENSION'`); ran !=
			"ddl_command_end CREATE EXTENSION, ddl_command_start CREATE EXTENSION" {
			t.Fatalf("ran: %s", ran)
		}
	})
}

// An event trigger cannot become enabled between the check and the change:
// on PostgreSQL 16 the check holds the catalog until the transaction ends.
func TestNoEventTriggerAppearsDuringTheChange(t *testing.T) {
	eachMajor(t, func(t *testing.T, h *harness) {
		l := newEventLab(t, h)
		if l.held() {
			return
		}
		l.do(`ALTER EVENT TRIGGER note_start DISABLE`, `ALTER EVENT TRIGGER note_end DISABLE`)
		ctx := context.Background()
		c := l.conn()
		defer c.Close()
		if err := c.Exec(ctx, "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE"); err != nil {
			t.Fatal(err)
		}
		if names, err := holdEventTriggers(ctx, c); err != nil || len(names) != 0 {
			t.Fatalf("%v %v", names, err)
		}
		other := l.conn()
		defer other.Close()
		if err := other.Exec(ctx, `SET lock_timeout = '200ms'`); err != nil {
			t.Fatal(err)
		}
		var refused *pgwire.Error
		if err := other.Exec(ctx, `ALTER EVENT TRIGGER note_end ENABLE`); !errors.As(err, &refused) || refused.Code != "55P03" {
			t.Fatalf("enabled during the change: %v", err)
		}
	})
}

// Settings stored for the database do not decide how a change runs: the
// extension is created in spite of a read-only default and of time limits.
func TestTheChangeIgnoresStoredTransactionSettings(t *testing.T) {
	eachMajor(t, func(t *testing.T, h *harness) {
		l := newEventLab(t, h)
		for _, s := range []string{"default_transaction_isolation = 'repeatable read'", "default_transaction_read_only = on",
			"default_transaction_deferrable = on", "lock_timeout = '1ms'", "idle_in_transaction_session_timeout = '1ms'",
			"idle_session_timeout = '1ms'", "search_path = own"} {
			l.do(`ALTER DATABASE ` + eventDatabase + ` SET ` + s)
		}
		if l.one(`SELECT coalesce(current_setting('transaction_timeout', true), '')`) != "" {
			l.do(`ALTER DATABASE ` + eventDatabase + ` SET transaction_timeout = '1ms'`)
		}
		if got := l.one(`SELECT current_setting('default_transaction_isolation') || ' ' || current_setting('default_transaction_read_only')
			|| ' ' || current_setting('lock_timeout') || ' ' || current_setting('search_path')`); got != "read committed off 0 pg_catalog" {
			t.Fatalf("%s", got)
		}
		l.do(`ALTER EVENT TRIGGER note_start DISABLE`, `ALTER EVENT TRIGGER note_end DISABLE`)
		inspected := l.must("postgres.extensions.inspect@2", l.args)
		if _, err := l.run("postgres.extensions.apply@2", l.job("postgres.extensions.apply@2", l.step(inspected, "create"))); err != nil {
			t.Fatal(err)
		}
	})
}
