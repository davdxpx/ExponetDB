//go:build pgit

package pgwire_test

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgtest"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

func connect(t *testing.T, port int, socket string) *pgwire.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := pgwire.Connect(ctx, pgwire.Options{SocketDirectory: socket, Port: port, User: "exponetdb_node", Database: "postgres"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestQueriesOnEveryMajor(t *testing.T) {
	for _, in := range pgtest.Instances(t) {
		t.Run(in.LocalName, func(t *testing.T) {
			c := connect(t, in.Port, in.SocketDirectory)
			ctx := context.Background()
			if !strings.HasPrefix(c.Parameter("server_version"), in.LocalName[:2]) {
				t.Fatalf("server_version %q", c.Parameter("server_version"))
			}
			rows, err := c.Query(ctx, `SELECT $1::text AS a, $2::int AS b, $3::text AS n, current_setting('search_path') AS sp, current_user AS u`,
				"it's \\ text", 42, nil)
			if err != nil {
				t.Fatal(err)
			}
			r := rows.Each()[0]
			if r.Text("a") != "it's \\ text" || r.Int("b") != 42 || !r.Null("n") || r.Text("sp") != "pg_catalog" || r.Text("u") != "exponetdb_node" {
				t.Fatalf("%+v", rows)
			}
			// A parameter is a value, never SQL.
			rows, err = c.Query(ctx, `SELECT count(*) AS n FROM pg_roles WHERE rolname = $1`, "x' OR '1'='1")
			if err != nil || rows.Each()[0].Int("n") != 0 {
				t.Fatalf("%v %+v", err, rows)
			}
			// Errors carry their SQLSTATE; the session goes on.
			_, err = c.Query(ctx, `SELECT 1/0`)
			var pe *pgwire.Error
			if !errors.As(err, &pe) || pe.Code != "22012" {
				t.Fatalf("%v", err)
			}
			if _, err := c.Query(ctx, `SELECT 1`); err != nil {
				t.Fatal(err)
			}
			// A transaction block.
			if err := c.Exec(ctx, "BEGIN"); err != nil || !c.InTransaction() {
				t.Fatal("no transaction")
			}
			if err := c.Exec(ctx, "ROLLBACK"); err != nil || c.InTransaction() {
				t.Fatal("transaction left open")
			}
			// A context that ends cancels the statement on the server.
			cctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
			start := time.Now()
			_, err = c.Query(cctx, `SELECT pg_sleep(30)`)
			cancel()
			if err == nil || time.Since(start) > 10*time.Second {
				t.Fatalf("not canceled: %v", err)
			}
		})
	}
}

// What a database's owner or administrator configures for the database never
// reaches a session of the node: not its role, not its libraries, not its
// event triggers (a login trigger would run before the first statement).
func TestASessionTakesNothingFromTheDatabase(t *testing.T) {
	for _, in := range pgtest.Instances(t) {
		t.Run(in.LocalName, func(t *testing.T) {
			ctx := context.Background()
			c := connect(t, in.Port, in.SocketDirectory)
			do := func(q string) {
				t.Helper()
				if err := c.Exec(ctx, q); err != nil {
					t.Fatalf("%s: %v", q, err)
				}
			}
			drop := func() {
				do(`DROP DATABASE IF EXISTS exdb_session_settings WITH (FORCE)`)
				do(`DROP ROLE IF EXISTS exdb_session_owner`)
			}
			drop()
			do(`CREATE ROLE exdb_session_owner`)
			do(`CREATE DATABASE exdb_session_settings OWNER exdb_session_owner`)
			defer drop()
			do(`ALTER DATABASE exdb_session_settings SET role = 'exdb_session_owner'`)
			do(`ALTER DATABASE exdb_session_settings SET search_path = 'public'`)
			do(`ALTER DATABASE exdb_session_settings SET local_preload_libraries = 'missing_library'`)
			s, err := pgwire.Connect(ctx, pgwire.Options{SocketDirectory: in.SocketDirectory, Port: in.Port,
				User: "exponetdb_node", Database: "exdb_session_settings"})
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			rows, err := s.Query(ctx, `SELECT current_user AS u, current_setting('search_path') AS sp, current_setting('local_preload_libraries') AS l,
				current_setting('event_triggers', true) AS e`)
			if err != nil {
				t.Fatal(err)
			}
			r := rows.Each()[0]
			events := "off"
			if in.LocalName[:2] == "16" {
				events = ""
			}
			if r.Text("u") != "exponetdb_node" || r.Text("sp") != "pg_catalog" || r.Text("l") != "" || r.Text("e") != events {
				t.Fatalf("%q %q %q %q", r.Text("u"), r.Text("sp"), r.Text("l"), r.Text("e"))
			}
			want := pgwire.ProgramSettings
			if events == "off" {
				want = "-c event_triggers=off " + pgwire.ProgramSettings
			}
			major, _ := strconv.Atoi(in.LocalName[:2])
			if got := pgwire.ProgramOptions(ctx, pgwire.Options{SocketDirectory: in.SocketDirectory, Port: in.Port,
				User: "exponetdb_node", Database: "exdb_session_settings"}, major); got != want {
				t.Fatalf("a program gets %q", got)
			}
			if held, err := s.EventTriggersHeld(ctx); err != nil || held != (events == "off") {
				t.Fatalf("held %v %v", held, err)
			}
		})
	}
}
