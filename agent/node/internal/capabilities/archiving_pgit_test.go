//go:build pgit

package capabilities

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// wal.archive_status@2 against a real archiver: a command that hangs and an
// empty one are never counted by PostgreSQL, and only the waiting files tell.
// The limit of ten minutes belongs to the Control Plane; here the seconds have
// to grow while nothing leaves, and to stay away while nothing waits.
func TestArchiveStatusNamesWhatWaits(t *testing.T) {
	eachMajor(t, func(t *testing.T, h *harness) {
		cl := h.cluster()
		major, name, _ := strings.Cut(h.in.LocalName, "/")
		restart := func() {
			t.Helper()
			if out, err := exec.Command("pg_ctlcluster", major, name, "restart", "-m", "immediate").CombinedOutput(); err != nil {
				t.Fatalf("restart: %v: %s", err, out)
			}
		}
		command := func(c string) {
			t.Helper()
			h.sql(`ALTER SYSTEM SET archive_command = '` + c + `'`)
			h.sql(`SELECT pg_reload_conf()`)
			time.Sleep(500 * time.Millisecond)
		}
		segment := func() {
			h.sql(`SELECT pg_logical_emit_message(false, 'x', 'y')`)
			h.sql(`SELECT pg_switch_wal()`)
		}
		status := func() canon.Object {
			t.Helper()
			return h.must("wal.archive_status@2", obj("cluster", cl))
		}
		field := func(o canon.Object, name string) string { return mustJSON(member(o, name)) }
		unknown := func(o canon.Object, why string) {
			t.Helper()
			for _, f := range []string{"waitingFiles", "oldestWaitingAt", "stalledSeconds"} {
				if field(o, f) != "null" {
					t.Fatalf("%s: %s", why, mustJSON(o))
				}
			}
		}
		eventually := func(what string, ok func(canon.Object) bool) canon.Object {
			t.Helper()
			for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(200 * time.Millisecond) {
				o := status()
				if ok(o) {
					return o
				}
				if time.Now().After(deadline) {
					t.Fatalf("%s: %s", what, mustJSON(o))
				}
			}
		}
		none := func(o canon.Object) bool {
			return field(o, "waitingFiles") == "0" && field(o, "oldestWaitingAt") == "null" && field(o, "stalledSeconds") == "null"
		}
		stands := func(o canon.Object) bool {
			s := field(o, "stalledSeconds")
			return s != "null" && s != "0" && s != "1"
		}
		t.Cleanup(func() {
			h.sql(`ALTER SYSTEM RESET archive_mode`)
			h.sql(`ALTER SYSTEM RESET archive_command`)
			restart()
		})

		unknown(status(), "archiving is off")
		h.sql(`ALTER SYSTEM SET archive_mode = 'on'`)
		h.sql(`ALTER SYSTEM SET archive_command = 'true'`)
		restart()
		segment()
		eventually("nothing waits", none)

		// An older Control Plane asks for @1 and gets what it always got.
		if v1 := h.must("wal.archive_status@1", obj("cluster", cl)); len(v1) != 7 {
			t.Fatalf("%s", mustJSON(v1))
		}

		command("sleep 120")
		segment()
		o := eventually("the command hangs", stands)
		if field(o, "failedCount") != "0" || field(o, "waitingFiles") == "0" || field(o, "oldestWaitingAt") == "null" {
			t.Fatalf("%s", mustJSON(o))
		}

		// Nor are they known where the system schema is not a superuser's alone.
		h.sql(`GRANT CREATE ON SCHEMA pg_catalog TO PUBLIC`)
		o = status()
		h.sql(`REVOKE CREATE ON SCHEMA pg_catalog FROM PUBLIC`)
		unknown(o, "a shared system schema")
		if field(o, "archiveMode") != `"on"` {
			t.Fatalf("%s", mustJSON(o))
		}

		// A list that does not come leaves the counters, and only the three values are missing.
		slow, err := pgwire.Connect(context.Background(), pgwire.Options{SocketDirectory: h.in.SocketDirectory, Port: h.in.Port,
			User: "exponetdb_node", Database: "postgres", Settings: []string{"allow_system_table_mods=on"}})
		if err != nil {
			t.Fatal(err)
		}
		defer slow.Close()
		exec1 := func(q string) {
			t.Helper()
			if err := slow.Exec(context.Background(), q); err != nil {
				t.Fatalf("%s: %v", q, err)
			}
		}
		put := false
		putBack := func() {
			if put {
				return
			}
			put = true
			exec1(`DROP FUNCTION IF EXISTS pg_catalog.pg_ls_archive_statusdir()`)
			exec1(`ALTER FUNCTION pg_catalog.pg_ls_archive_statusdir_real() RENAME TO pg_ls_archive_statusdir`)
		}
		exec1(`ALTER FUNCTION pg_catalog.pg_ls_archive_statusdir() RENAME TO pg_ls_archive_statusdir_real`)
		// Before the connection closes, also when the test stops here.
		defer putBack()
		unknown(status(), "no list")
		exec1(`CREATE FUNCTION pg_catalog.pg_ls_archive_statusdir(OUT name text, OUT size bigint, OUT modification timestamptz)
			RETURNS SETOF record LANGUAGE sql AS 'SELECT ''x.ready'', 0::bigint, now() FROM (SELECT pg_catalog.pg_sleep(20)) s'`)
		began := time.Now()
		unknown(status(), "a slow list")
		if took := time.Since(began); took < 1900*time.Millisecond || took > 5*time.Second {
			t.Fatalf("a slow list took %s", took)
		}
		putBack()

		// The hanging command ends with the server; an empty one is not counted either.
		h.sql(`ALTER SYSTEM SET archive_command = ''`)
		restart()
		if o := eventually("the command is empty", stands); field(o, "failedCount") != "0" {
			t.Fatalf("%s", mustJSON(o))
		}
		command("true")
		eventually("everything left", none)
	})
}
