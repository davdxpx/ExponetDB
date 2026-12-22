//go:build pglab

package helper

import (
	"context"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// TestPglabCensus counts disposable clusters of the real PostgreSQL: one
// without a table never passes, whatever else it holds, and a table that
// cannot be read never passes as counted.
func TestPglabCensus(t *testing.T) {
	pg, err := user.Lookup("postgres")
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := strconv.Atoi(pg.Uid)
	gid, _ := strconv.Atoi(pg.Gid)
	dir, err := os.MkdirTemp("/tmp", "exc")
	if err != nil {
		t.Fatal(err)
	}
	const port = 55392
	l := &lab{t: t, dir: dir, uid: uid, gid: gid, pgBin: "/usr/lib/postgresql/" + labMajor() + "/bin", data: dir + "/data", sock: dir + "/sock"}
	t.Cleanup(func() {
		stop := exec.Command(l.pgBin+"/pg_ctl", "-D", l.data, "-m", "immediate", "-w", "stop")
		stop.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
		if out, err := stop.CombinedOutput(); err != nil {
			t.Errorf("the lab cluster was not stopped: %s", out)
		}
		_ = os.RemoveAll(dir)
	})
	l.mkdir(dir, 0o711, uid, gid)
	l.mkdir(l.sock, 0o755, uid, gid)
	l.as(l.pgBin+"/initdb", "-D", l.data, "-A", "trust", "--data-checksums", "-U", "postgres")
	conf := "port = " + strconv.Itoa(port) + "\nlisten_addresses = ''\nunix_socket_directories = '" + l.sock + "'\nautovacuum = off\n"
	f, err := os.OpenFile(l.data+"/postgresql.conf", os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(conf)
	f.Close()
	start := func() { l.as(l.pgBin+"/pg_ctl", "-D", l.data, "-l", dir+"/server.log", "-w", "start") }
	start()
	sql := func(db, q string) string { return l.sqlAt(l.sock, port, db, q) }
	major, _ := strconv.Atoi(labMajor())
	take := func() (string, string, *censusItem) {
		e := &engineRun{rec: &runRecord{ScratchDirectory: l.sock, PostgresMajor: major, EngineUser: engineUser{Name: "postgres"}}}
		outcome, detail := e.census(context.Background(), port)
		return outcome, detail, e.outcome.Census
	}

	// Started, reachable, and empty: failed, with the zero stated.
	if outcome, detail, c := take(); outcome != "failed" || !strings.Contains(detail, "0 tables, 0 rows") || c == nil {
		t.Fatalf("an empty cluster: %s %q", outcome, detail)
	}
	// ExponetDB's own ledger and an extension's table are no data of the application.
	sql("postgres", "CREATE DATABASE app")
	sql("app", "CREATE SCHEMA exponetdb; CREATE TABLE exponetdb.ledger (id int); INSERT INTO exponetdb.ledger VALUES (1)")
	sql("app", "CREATE EXTENSION pg_trgm; CREATE TABLE public.ext (id int); ALTER EXTENSION pg_trgm ADD TABLE public.ext")
	sql("app", "CREATE VIEW public.v AS SELECT 1 AS x")
	if outcome, detail, _ := take(); outcome != "failed" {
		t.Fatalf("a cluster without application tables: %s %q", outcome, detail)
	}

	// Rows behind row security, in partitions, in an inheritance child and under odd names all count once.
	sql("app", `CREATE ROLE reader; CREATE TABLE public.accounts (id int PRIMARY KEY); INSERT INTO public.accounts SELECT generate_series(1, 500);
		ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY; ALTER TABLE public.accounts FORCE ROW LEVEL SECURITY;
		CREATE POLICY p ON public.accounts USING (false); GRANT SELECT, INSERT ON public.accounts TO reader;
		CREATE TABLE public.parts (id int) PARTITION BY RANGE (id); CREATE TABLE public.parts_a PARTITION OF public.parts FOR VALUES FROM (0) TO (100);
		INSERT INTO public.parts SELECT generate_series(1, 20);
		CREATE TABLE public.parent (id int); CREATE TABLE public.child () INHERITS (public.parent); INSERT INTO public.child VALUES (1);
		CREATE UNLOGGED TABLE public.scratch (id int); INSERT INTO public.scratch VALUES (1);
		CREATE SCHEMA "Odd ""s"; CREATE TABLE "Odd ""s"."T 1" (id int); INSERT INTO "Odd ""s"."T 1" VALUES (1), (2)`)
	outcome, detail, c := take()
	if outcome != "passed" || c == nil || len(c.Databases) != 2 {
		t.Fatalf("a filled cluster: %s %q", outcome, detail)
	}
	// Tables: accounts, parts, parts_a, parent, child, scratch, T 1. Grants: the owner's and reader's on accounts.
	d := c.Databases[0]
	owner := int64(7)
	if major >= 17 {
		owner = 8 // MAINTAIN
	}
	if want := (censusDatabase{Name: "app", Tables: 7, EmptyTables: 1, Rows: 523, Grants: owner + 2, Policies: 1}); d != want {
		t.Fatalf("census %+v, want %+v", d, want)
	}
	if c.Roles != 2 {
		t.Fatalf("roles %d", c.Roles)
	}

	// A role the restored catalog sets for the session never shortens the count: not under row
	// security, not for a role without any right.
	sql("app", `CREATE POLICY few ON public.accounts FOR SELECT TO reader USING (id <= 10); ALTER DATABASE app SET role = 'reader'`)
	if outcome, detail, c := take(); outcome != "passed" || c.Databases[0].Rows != 523 {
		t.Fatalf("a database that sets a role: %s %q", outcome, detail)
	}
	sql("postgres", `ALTER DATABASE app RESET role; ALTER ROLE postgres IN DATABASE app SET role = 'reader'`)
	if outcome, detail, c := take(); outcome != "passed" || c.Databases[0].Rows != 523 {
		t.Fatalf("a role setting in a database: %s %q", outcome, detail)
	}
	sql("postgres", `ALTER ROLE postgres IN DATABASE app RESET role`)

	// A database marked as a template holds data and counts; one without connections is named, and what
	// an interrupted DROP DATABASE left behind does not stop the count.
	sql("postgres", "CREATE DATABASE marked IS_TEMPLATE true")
	sql("marked", "CREATE TABLE public.m AS SELECT 1 AS id")
	sql("postgres", "CREATE DATABASE closed ALLOW_CONNECTIONS false")
	sql("postgres", "CREATE DATABASE dropped")
	sql("postgres", "UPDATE pg_database SET datconnlimit = -2 WHERE datname = 'dropped'")
	if outcome, detail, c := take(); outcome != "passed" || len(c.Databases) != 3 || c.Databases[1] != (censusDatabase{Name: "marked", Tables: 1, Rows: 1}) ||
		!strings.Contains(detail, "1 databases accept no connections") {
		t.Fatalf("templates and closed databases: %s %q %+v", outcome, detail, c)
	}

	// A damaged table: reading it fails, so the census does, and no numbers are kept, also where a
	// past repair left a setting that hides damage.
	sql("postgres", "ALTER DATABASE app SET zero_damaged_pages = on; ALTER DATABASE app SET ignore_checksum_failure = on")
	path := sql("app", "SELECT pg_relation_filepath('public.accounts')")
	sql("app", "CHECKPOINT")
	l.as(l.pgBin+"/pg_ctl", "-D", l.data, "-m", "fast", "-w", "stop")
	file := filepath.Join(l.data, path)
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	for i := 4000; i < 4100; i++ {
		data[i] ^= 0xff
	}
	if err := os.WriteFile(file, data, 0o600); err != nil {
		t.Fatal(err)
	}
	start()
	if outcome, detail, c := take(); outcome != "failed" || !strings.Contains(detail, "app.public.accounts cannot be read") || c != nil {
		t.Fatalf("a damaged table: %s %q %v", outcome, detail, c)
	}
}
