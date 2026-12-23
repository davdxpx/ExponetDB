package helper

import (
	"archive/tar"
	"bytes"
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
)

const wholeGlobals = "CREATE ROLE app;\n--\n-- PostgreSQL database cluster dump complete\n--\n"

func tarOf(files ...string) string {
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	_ = w.WriteHeader(&tar.Header{Name: "work/dump/", Typeflag: tar.TypeDir, Mode: 0o700})
	for i := 0; i < len(files); i += 2 {
		_ = w.WriteHeader(&tar.Header{Name: "work/dump/" + files[i], Typeflag: tar.TypeReg, Mode: 0o600, Size: int64(len(files[i+1]))})
		_, _ = w.Write([]byte(files[i+1]))
	}
	_ = w.Close()
	return b.String()
}

// listOf is restic ls --json of the same snapshot.
func listOf(archive string) string {
	list := `{"time":"2026-12-22T00:00:00Z","struct_type":"snapshot"}` + "\n"
	files := tar.NewReader(strings.NewReader(archive))
	for h, err := files.Next(); err == nil; h, err = files.Next() {
		kind := map[byte]string{tar.TypeReg: "file", tar.TypeDir: "dir"}[h.Typeflag]
		list += fmt.Sprintf(`{"type":%q,"path":%q,"size":%d,"struct_type":"node"}`+"\n", kind, "/"+h.Name, h.Size)
	}
	return list
}

func TestSnapshotVerification(t *testing.T) {
	// Larger than a pipe, so an engine that stops early leaves restic with data to write.
	big := strings.Repeat("rows ", 60_000)
	good := tarOf("app.dump", big, "other_db.dump", "rows", "globals.sql", strings.Repeat("-- role\n", 2_000)+wholeGlobals)
	for _, c := range []struct {
		name, archive string
		exit          int
		state         string
		errors        int64
		excerpt       string
		list          string
		lsExit        int
	}{
		{"whole", good, 0, "succeeded", 0, "2 database dumps and the roles were read", "", 0},
		{"a damaged dump", tarOf("app.dump", "BAD"+big, "globals.sql", wholeGlobals), 0, "failed", 1, "app.dump is damaged", "", 0},
		{"a dump with a strange name", tarOf("a b;c.dump", "BAD", "globals.sql", wholeGlobals), 0, "failed", 1, "a dump is damaged", "", 0},
		{"globals cut off", tarOf("app.dump", "rows", "globals.sql", "CREATE ROLE app;\n"), 0, "failed", 1, "globals.sql is damaged", "", 0},
		{"no globals", tarOf("app.dump", "rows"), 0, "failed", 1, "no globals.sql", "", 0},
		{"no dump", tarOf("globals.sql", wholeGlobals), 0, "failed", 1, "no database dump", "", 0},
		{"nothing", tarOf(), 0, "failed", 2, "no database dump", "", 0},
		{"restic fails after whole files", good, 1, "failed", -1, "restic could not read the snapshot to its end (exit 1)", "", 0},
		{"the stream ends in a dump", good[:20_000], 0, "failed", -1, "could not be checked to their end", "", 0},
		{"the list fails", good, 0, "failed", -1, "restic could not read the snapshot to its end (exit 1)", "", 1},
		{"pg_restore is killed", tarOf("app.dump", "DIE"+big, "globals.sql", wholeGlobals), 0, "failed", -1, "pg_restore could not run or was stopped", "", 0},
		{"pg_restore cannot start", tarOf("app.dump", "LIB"+big, "globals.sql", wholeGlobals), 0, "failed", -1, "pg_restore could not run or was stopped", "", 0},
		{"a list that is not understood", good, 0, "failed", -1, "could not be checked to their end", `{"type":"regular","path":"/work/dump/app.dump","size":4}` + "\n", 0},
		{"the closing words inside another line", tarOf("app.dump", "rows", "globals.sql", "COMMENT ON ROLE a IS 'PostgreSQL database cluster dump complete"), 0, "failed", 1, "globals.sql is damaged", "", 0},
		{"a file is listed and not handed out", tarOf("app.dump", "rows", "globals.sql", wholeGlobals), 0, "failed", 1, "1 files of the snapshot are listed", `{"type":"file","path":"/work/dump/app.dump","size":4}` + "\n" + `{"type":"file","path":"/work/dump/globals.sql","size":` + strconv.Itoa(len(wholeGlobals)) + `}` + "\n" + `{"type":"file","path":"/work/dump/other.dump","size":9}` + "\n", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			if c.list == "" {
				c.list = listOf(c.archive)
			}
			b := newBackupEnv(t)
			b.mode("adopted_observed")
			dir := b.root + "/etc/exponetdb-node/repositories/" + repoID
			writeFile(t, dir+"/repository", "s3:https://objects.example.test/bucket\n", 0o600)
			writeFile(t, dir+"/password", resticPass, 0o600)
			args := canon.Object{{Name: "cluster", Value: runArg(runArgs(runA, "logical", resticRepo()), "cluster")}, {Name: "repository", Value: resticRepo()},
				{Name: "runId", Value: canon.String(runA)}, {Name: "snapshot", Value: canon.String(strings.Repeat("cd", 32))}}
			b.mustCall(OpBackupVerify, b.job("backup.verify", args, major(2)))
			fx := &fakeExec{fn: func(e engineCmd) (int, string) {
				if e.Path == Restic && e.Args[0] == "ls" {
					return c.lsExit, c.list
				}
				if e.Path == Restic {
					return c.exit, c.archive
				}
				head := make([]byte, 3)
				_, _ = io.ReadFull(e.In, head)
				switch string(head) {
				case "BAD":
					return 1, ""
				case "DIE":
					return -1, ""
				case "LIB":
					return 127, ""
				}
				_, _ = io.Copy(io.Discard, e.In)
				return 0, "table secret_name"
			}}
			b.engine(runA, fx, context.Background())
			argv := fx.argv()
			if argv[0] != Restic+" ls --json --no-cache --no-lock "+strings.Repeat("cd", 32) || (len(argv) == 1) != (c.lsExit != 0) ||
				len(argv) > 1 && argv[1] != Restic+" dump --no-cache --no-lock --archive tar "+strings.Repeat("cd", 32)+" /" {
				t.Fatalf("engines %q", argv)
			}
			b.setUnit(UnitName(runA), "")
			st := b.status(b.record(runA))
			outcome, _ := st.Get("outcome")
			errs, _ := outcome.(canon.Object).Get("verifyErrors")
			want := canon.Value(canon.Number(c.errors))
			if c.errors < 0 {
				want = canon.Null{}
			}
			if str(st, "state") != c.state || errs != want || !strings.Contains(str(st, "excerpt"), c.excerpt) || strings.Contains(str(st, "excerpt"), "secret_name") {
				t.Fatalf("state %s, errors %v, excerpt %q", str(st, "state"), errs, str(st, "excerpt"))
			}
		})
	}
}

func runArg(o canon.Object, name string) canon.Value {
	v, _ := o.Get(name)
	return v
}
