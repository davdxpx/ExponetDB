package helper

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
)

const drillEntry = `{"localName":"17/main","systemIdentifier":"` + sysid + `","use":"drill","engineUser":"postgres"}`

func foreignFile(entries ...string) string {
	return `{"schema":"exponetdb.node-foreign-clusters/v1","clusters":[` + strings.Join(entries, ",") + `]}`
}

func TestForeignClustersFile(t *testing.T) {
	standby := `{"localName":"17/main","systemIdentifier":"` + sysid + `","use":"standby","instance":"17/copy"}`
	later := `{"use":"mirror","anything":{"of":["a","newer","release"]}}`
	list, err := parseForeignClusters([]byte(foreignFile(drillEntry, standby, later)))
	if err != nil || len(list) != 2 || list[0].EngineUser != "postgres" || list[1].Instance != "17/copy" {
		t.Fatalf("%+v %v", list, err)
	}
	if list, err := parseForeignClusters([]byte(foreignFile())); err != nil || len(list) != 0 {
		t.Fatalf("%+v %v", list, err)
	}
	for name, file := range map[string]string{
		"not json":               `nothing`,
		"another schema":         strings.Replace(foreignFile(drillEntry), "/v1", "/v2", 1),
		"unknown member of file": strings.Replace(foreignFile(drillEntry), `"clusters"`, `"extra":1,"clusters"`, 1),
		"no use":                 foreignFile(`{"localName":"17/main","systemIdentifier":"1","engineUser":"postgres"}`),
		"unknown member":         foreignFile(strings.Replace(drillEntry, `"use"`, `"port":1,"use"`, 1)),
		"drill without a user":   foreignFile(`{"localName":"17/main","systemIdentifier":"1","use":"drill"}`),
		"drill with an instance": foreignFile(strings.Replace(drillEntry, `"use"`, `"instance":"17/copy","use"`, 1)),
		"standby with a user":    foreignFile(strings.Replace(standby, `"use"`, `"engineUser":"postgres","use"`, 1)),
		"standby without one":    foreignFile(`{"localName":"17/main","systemIdentifier":"1","use":"standby"}`),
		"a user that is a path":  foreignFile(strings.Replace(drillEntry, "postgres", "../postgres", 1)),
		"a name that is a path":  foreignFile(strings.Replace(drillEntry, "17/main", "17/../x", 1)),
		"an identifier of text":  foreignFile(strings.Replace(drillEntry, sysid, "abc", 1)),
		"two for one use":        foreignFile(drillEntry, drillEntry),
	} {
		if _, err := parseForeignClusters([]byte(file)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// newForeignEnv is a host whose own instance is another cluster than the
// one the jobs name; the operator allows a drill of that one.
func newForeignEnv(t testing.TB) *benv {
	t.Helper()
	b := newBackupEnv(t)
	b.control("99")
	b.allow(foreignFile(drillEntry))
	b.h.lookupName = func(name string) (int, int, error) {
		switch name {
		case "postgres":
			return b.uid, b.gid, nil
		case "root":
			return 0, 0, nil
		case "exponetdb":
			return 54321, 54321, nil
		}
		return 0, 0, errors.New("no such user")
	}
	return b
}

func (b *benv) allow(file string) {
	writeFile(b.t, b.root+ForeignClustersFile, file, 0o600)
}

// control writes the system identifier of the host's own instance; "" leaves
// a file that cannot be read as one.
func (b *benv) control(id string) {
	data := make([]byte, 8192)
	if id == "" {
		data = nil
	} else {
		var n uint64
		fmt.Sscan(id, &n)
		binary.NativeEndian.PutUint64(data, n)
	}
	writeFile(b.t, b.root+b.in.DataDirectory+"/global/pg_control", string(data), 0o600)
}

func (b *benv) scratch(run string) string {
	return b.root + "/var/lib/exponetdb-node-engine/scratch/" + run
}

func (b *benv) free(n int64) {
	saved := freeSpace
	freeSpace = func(string) (int64, error) { return n, nil }
	b.t.Cleanup(func() { freeSpace = saved })
}

func (b *benv) sweep() int {
	b.t.Helper()
	left, err := b.h.SweepForeign(context.Background())
	if err != nil {
		b.t.Fatal(err)
	}
	return left
}

// refusal is mustRefuse with what the helper says.
func (b *benv) refusal(op string, job []byte, code string) *helperproto.ErrorBody {
	b.t.Helper()
	_, r := b.call(op, job)
	if r == nil || r.Code != code {
		b.t.Fatalf("%s: %+v, not %s", op, r, code)
	}
	return r
}

func gone(path string) bool {
	_, err := os.Lstat(path)
	return os.IsNotExist(err)
}

func TestADrillRunsWhereTheClusterIsNot(t *testing.T) {
	for _, instances := range []string{"another cluster's instance", "no instance"} {
		t.Run(instances, func(t *testing.T) {
			b := newForeignEnv(t)
			if instances == "no instance" {
				b.h.Config.Instances = nil
			}
			r := b.mustCall(OpRestorePrepare, b.job("restore.prepare", restoreJobArgs(runA, 55402)[:5]))
			if err := b.h.Schema.ValidateResult("restore.prepare@1", r); err != nil {
				t.Fatal(err)
			}
			if ecr, _ := r.Get("engineCanRead"); ecr != canon.Bool(true) || len(list(r, "refusals")) != 0 {
				t.Fatalf("%v", r)
			}
			b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
			rec := b.record(runA)
			if rec.PostgresMajor != 17 || rec.SystemIdentifier != sysid || rec.EngineUser != (engineUser{Name: "postgres", UID: b.uid, GID: b.gid}) {
				t.Fatalf("%+v", rec)
			}
			info, err := os.Lstat(b.runsRoot() + "/" + runA + "/" + foreignMark)
			if err != nil || info.Mode().Perm() != 0o640 || ownerOf(info) != b.h.rootUID() {
				t.Fatalf("mark: %v %v", info, err)
			}
			start := strings.Join(b.run.find(SystemdRun, "--unit=")[0].Args, " ")
			if !strings.Contains(start, fmt.Sprintf("--property=User=%d", b.uid)) || !strings.Contains(start, "--property=ReadWritePaths="+b.scratch(runA)+" ") {
				t.Fatal(start)
			}
		})
	}
}

func TestAHostsOwnClusterNeedsNoEntry(t *testing.T) {
	b := newForeignEnv(t)
	b.control(sysid)
	b.allow(`not even json`)
	b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
	if !gone(b.runsRoot() + "/" + runA + "/" + foreignMark) {
		t.Fatal("a drill of the host's own cluster is marked for removal")
	}
	// Its copy stays until it is discarded, however often the helper looks.
	b.setUnit(UnitName(runA), "failed")
	if b.sweep() != 0 || gone(b.scratch(runA)) {
		t.Fatal("the copy of the host's own cluster was removed")
	}
}

func TestADrillElsewhereIsRefused(t *testing.T) {
	recovery := func(a canon.Object) canon.Object { a[3].Value = canon.String("recovery"); return a }
	other := func(a canon.Object) canon.Object {
		a[0].Value = canon.Object{{Name: "localName", Value: canon.String("17/main")}, {Name: "systemIdentifier", Value: canon.String("42")}}
		return a
	}
	for name, c := range map[string]struct {
		change func(b *benv)
		args   func(canon.Object) canon.Object
		says   string
		code   string
		// prepare lists the fault among its refusals instead of refusing.
		listed string
		root   bool
	}{
		"no file":          {change: func(b *benv) { _ = os.Remove(b.root + ForeignClustersFile) }, says: "does not allow a drill"},
		"an invalid file":  {change: func(b *benv) { b.allow(`{}`) }, says: "not valid"},
		"others may write": {change: func(b *benv) { _ = os.Chmod(b.root+ForeignClustersFile, 0o666) }, says: "unsafe owner or mode"},
		"no entry":         {change: func(b *benv) { b.allow(foreignFile()) }, says: "no entry for a drill"},
		"only a standby": {change: func(b *benv) {
			b.allow(foreignFile(`{"localName":"17/main","systemIdentifier":"` + sysid + `","use":"standby","instance":"17/copy"}`))
		}, says: "no entry for a drill"},
		"another cluster":         {args: other, says: "no entry for a drill"},
		"a recovery":              {args: recovery, says: ""},
		"an unread instance":      {change: func(b *benv) { b.control(""); b.h.Config.Instances[0].LocalName = "17/other" }, says: "unknown whether it holds", code: CodeFailed},
		"root":                    {change: func(b *benv) { b.allow(foreignFile(strings.Replace(drillEntry, "postgres", "root", 1))) }, says: "root or the agent's user"},
		"the agent":               {change: func(b *benv) { b.allow(foreignFile(strings.Replace(drillEntry, "postgres", "exponetdb", 1))) }, says: "root or the agent's user"},
		"an unknown user":         {change: func(b *benv) { b.allow(foreignFile(strings.Replace(drillEntry, "postgres", "nobody2", 1))) }, says: "does not exist"},
		"keys others read":        {change: func(b *benv) { _ = os.Chmod(b.root+"/etc/pgbackrest/pgbackrest.conf", 0o644) }, says: "other users of this host can read"},
		"keys of a strange group": {change: func(b *benv) { _ = os.Chown(b.root+"/etc/pgbackrest/pgbackrest.conf", -1, 54321) }, says: "other users of this host can read", root: true},
		"keys in conf.d":          {change: func(b *benv) { writeFile(b.t, b.root+"/etc/pgbackrest/conf.d/a.conf", "[global]\n", 0o644) }, says: "other users of this host can read"},
		"no such PostgreSQL":      {change: func(b *benv) { _ = os.RemoveAll(b.root + "/usr/lib/postgresql/17") }, says: ""},
		"no pgBackRest":           {change: func(b *benv) { _ = os.Remove(b.root + PgBackRest) }, says: "pgbackrest is not installed"},
		"another major":           {change: func(b *benv) { b.info = strings.Replace(b.info, `,"version":"17"}`, `,"version":"15"}`, 1) }, says: "PostgreSQL major"},
		"another stanza":          {change: func(b *benv) { b.info = pgbrInfoFixture("42") }, says: "does not belong", listed: "system_identifier_mismatch"},
		"less than twice":         {change: func(b *benv) { b.free(2*23176062 - 1) }, says: "twice the backup's size", listed: "space_insufficient"},
		"an unknown size":         {change: func(b *benv) { b.info = strings.ReplaceAll(b.info, `,"size":23176062}`, `}`) }, says: "size is unknown", listed: "space_insufficient"},
	} {
		t.Run(name, func(t *testing.T) {
			if c.root && os.Geteuid() != 0 {
				t.Skip("only root gives files away")
			}
			b := newForeignEnv(t)
			if c.change != nil {
				c.change(b)
			}
			args := func() canon.Object {
				a := restoreJobArgs(runA, 55402)
				if c.args != nil {
					a = c.args(a)
				}
				return a
			}
			code := c.code
			if code == "" {
				code = CodePreconditionFailed
			}
			if c.listed != "" {
				r := b.mustCall(OpRestorePrepare, b.job("restore.prepare", args()[:5]))
				if !hasString(list(r, "refusals"), c.listed) {
					t.Fatalf("%v", r)
				}
			} else if ref := b.refusal(OpRestorePrepare, b.job("restore.prepare", args()[:5]), code); !strings.Contains(ref.Message, c.says) ||
				(code == CodePreconditionFailed && name != "a recovery") != strings.HasPrefix(ref.Message, drillRefused) {
				t.Fatal(ref.Message)
			}
			if ref := b.refusal(OpRestoreExecute, b.job("restore.execute", args()), code); !strings.Contains(ref.Message, c.says) ||
				(code == CodePreconditionFailed && name != "a recovery") != strings.HasPrefix(ref.Message, drillRefused) {
				t.Fatal(ref.Message)
			}
			if !gone(b.scratch(runA)) || len(b.run.find(SystemdRun, "--unit=")) != 0 {
				t.Fatal("a refused drill left something")
			}
		})
	}
	// Exactly twice the size is enough.
	b := newForeignEnv(t)
	b.free(2 * 23176062)
	b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
}

func TestOneDrillAtATimeOnALentHost(t *testing.T) {
	b := newForeignEnv(t)
	second := strings.Replace(drillEntry, sysid, "42", 1)
	b.allow(foreignFile(drillEntry, second))
	b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
	b.setUnit(UnitName(runA), "active")
	b.info = pgbrInfoFixture("42")
	args := restoreJobArgs(runB, 55403)
	args[0].Value = canon.Object{{Name: "localName", Value: canon.String("17/main")}, {Name: "systemIdentifier", Value: canon.String("42")}}
	if ref := b.refusal(OpRestoreExecute, b.job("restore.execute", args), CodePreconditionFailed); !strings.Contains(ref.Message, "active on this host") {
		t.Fatal(ref.Message)
	}
	// The running one is not swept away under its engine.
	if b.sweep() != 0 || gone(b.scratch(runA)) {
		t.Fatal("the copy of a running drill was removed")
	}
	// Once it ended, the next start removes its copy first.
	b.setUnit(UnitName(runA), "failed")
	b.mustCall(OpRestoreExecute, b.job("restore.execute", args))
	if !gone(b.scratch(runA)) || gone(b.scratch(runB)) {
		t.Fatal("the next drill did not remove the ended one's copy")
	}
}

func TestNoCopyOfAnotherHostsClusterStays(t *testing.T) {
	left := func(t *testing.T) *benv {
		b := newForeignEnv(t)
		b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
		writeFile(t, b.scratch(runA)+"/base/1/1234", "data", 0o600)
		writeFile(t, b.scratch(runA)+"/PG_VERSION", "17\n", 0o600)
		return b
	}
	t.Run("after a kill", func(t *testing.T) {
		b := left(t)
		b.setUnit(UnitName(runA), "failed")
		if b.sweep() != 0 || !gone(b.scratch(runA)) {
			t.Fatal("the copy is still there")
		}
	})
	t.Run("after a reboot", func(t *testing.T) {
		// systemd knows the transient unit no more, and the pid file names
		// a process number that belongs to nobody.
		b := left(t)
		writeFile(t, b.scratch(runA)+"/postmaster.pid", "4711\n"+b.scratch(runA)+"\n", 0o600)
		b.clk.T = b.clk.T.Add(time.Hour)
		b.setUnit(UnitName(runA), "")
		if b.sweep() != 0 || !gone(b.scratch(runA)) {
			t.Fatal("the copy is still there")
		}
	})
	t.Run("when its status is read", func(t *testing.T) {
		b := left(t)
		rec := b.record(runA)
		b.setUnit(rec.Unit, "active")
		b.status(rec)
		if gone(b.scratch(runA)) {
			t.Fatal("the copy of a running drill was removed")
		}
		b.setUnit(rec.Unit, "failed")
		if st := b.status(rec); str(st, "state") != "failed" || !gone(b.scratch(runA)) {
			t.Fatalf("%v", st)
		}
	})
	t.Run("without a record", func(t *testing.T) {
		b := left(t)
		if err := os.Remove(b.runsRoot() + "/" + runA + "/record.json"); err != nil {
			t.Fatal(err)
		}
		if b.sweep() != 0 || !gone(b.scratch(runA)) {
			t.Fatal("the copy is still there")
		}
	})
	t.Run("while systemd does not answer", func(t *testing.T) {
		b := left(t)
		b.run.fn = func(c Command) (Output, error) {
			if c.Path == Systemctl {
				return Output{}, errors.New("no bus")
			}
			return b.answer(c)
		}
		if b.sweep() != 1 || gone(b.scratch(runA)) {
			t.Fatal("a copy was removed that may be in use")
		}
	})
	t.Run("one that cannot be removed", func(t *testing.T) {
		b := left(t)
		rec := b.record(runA)
		b.setUnit(rec.Unit, "failed")
		// Its process number is one that says nothing about the server.
		writeFile(t, b.scratch(runA)+"/postmaster.pid", "1\n"+b.scratch(runA)+"\n", 0o600)
		if b.sweep() != 1 || gone(b.scratch(runA)) {
			t.Fatal("a copy that may be in use was removed or not counted")
		}
		if st := b.status(rec); !strings.Contains(str(st, "excerpt"), "could not be removed yet") {
			t.Fatalf("%v", st)
		}
		next := restoreJobArgs(runB, 55403)
		for op, job := range map[string][]byte{OpRestorePrepare: b.job("restore.prepare", next[:5]), OpRestoreExecute: b.job("restore.execute", next)} {
			if ref := b.refusal(op, job, CodePreconditionFailed); ref.Message != drillRefused+copyLeft {
				t.Fatal(ref.Message)
			}
		}
	})
	t.Run("said of its own run only", func(t *testing.T) {
		b := newForeignEnv(t)
		b.control(sysid)
		b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
		rec := b.record(runA)
		b.setUnit(rec.Unit, "failed")
		root := b.root + "/var/lib/exponetdb-node-engine/scratch"
		if err := errors.Join(os.Rename(root, root+"2"), os.Symlink(root+"2", root)); err != nil {
			t.Fatal(err)
		}
		if st := b.status(rec); strings.Contains(str(st, "excerpt"), "could not be removed") {
			t.Fatalf("%v", st)
		}
	})
	t.Run("without its run directory", func(t *testing.T) {
		b := left(t)
		if err := os.RemoveAll(b.runsRoot() + "/" + runA); err != nil {
			t.Fatal(err)
		}
		if b.sweep() != 0 || gone(b.scratch(runA)) {
			t.Fatal("a directory of unknown origin was removed or counted")
		}
	})
	t.Run("in steps that let others in", func(t *testing.T) {
		b := left(t)
		b.setUnit(UnitName(runA), "failed")
		saved := sweepStep
		sweepStep = time.Nanosecond
		t.Cleanup(func() { sweepStep = saved })
		if b.sweep() != 1 || gone(b.scratch(runA)) {
			t.Fatal("a pass went on after its time")
		}
		sweepStep = saved
		if b.sweep() != 0 || !gone(b.scratch(runA)) {
			t.Fatal("the next pass did not finish")
		}
	})
	t.Run("a mark of another user", func(t *testing.T) {
		if os.Geteuid() != 0 {
			t.Skip("only root gives files away")
		}
		b := left(t)
		b.setUnit(UnitName(runA), "failed")
		if err := os.Chown(b.runsRoot()+"/"+runA+"/"+foreignMark, b.uid, b.gid); err != nil {
			t.Fatal(err)
		}
		if b.sweep() != 0 || gone(b.scratch(runA)) {
			t.Fatal("a mark that is not root's was followed")
		}
	})
	t.Run("a repeated discard and a verification", func(t *testing.T) {
		b := left(t)
		b.setUnit(UnitName(runA), "failed")
		reverify := canon.Object{{Name: "runId", Value: canon.String(runA)}, {Name: "verifyRunId", Value: canon.String(runB)},
			{Name: "port", Value: canon.Number(55403)}, {Name: "checks", Value: canon.Array{canon.String("probe_simple")}}}
		if ref := b.refusal(OpRestoreVerify, b.job("restore.verify", reverify), CodePreconditionFailed); !strings.Contains(ref.Message, "removed when the run ended") {
			t.Fatal(ref.Message)
		}
		b.sweep()
		if r := b.mustCall(OpRestoreDiscard, discardJob(b)); boolOf(r, "removed") {
			t.Fatalf("%v", r)
		}
	})
}

// The run itself empties the directory before it says how it ended.
func TestTheRunEmptiesItsCopy(t *testing.T) {
	for _, own := range []bool{false, true} {
		b := newForeignEnv(t)
		if own {
			b.control(sysid)
		}
		b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
		fx := &fakeExec{fn: func(c engineCmd) (int, string) {
			args := strings.Join(c.Args, " ")
			switch {
			case strings.HasSuffix(args, " info"):
				return 0, pgbrInfoFixture(sysid)
			case strings.HasSuffix(args, " restore"):
				writeFile(t, b.scratch(runA)+"/PG_VERSION", "17\n", 0o600)
				writeFile(t, b.scratch(runA)+"/base/1/1234", "data", 0o600)
				writeFile(t, b.scratch(runA)+"/postgresql.auto.conf", "", 0o600)
			}
			return 0, ""
		}}
		// The last time asked for is the one the outcome names.
		atEnd := 0
		if err := EngineRun(context.Background(), EngineOptions{RunsRoot: b.runsRoot(), RunID: runA, RecordOwner: b.h.rootUID(), exec: fx, skipChecks: true,
			now: func() time.Time {
				names, err := os.ReadDir(b.scratch(runA))
				if err != nil {
					t.Fatal(err)
				}
				atEnd = len(names)
				return time.Now()
			}}); err != nil {
			t.Fatal(err)
		}
		if own != (atEnd != 0) {
			t.Fatalf("own cluster %v: %d entries when the run said how it ended", own, atEnd)
		}
	}
}

func TestACopyThatStaysFailsItsRun(t *testing.T) {
	b := newForeignEnv(t)
	b.mustCall(OpRestoreExecute, b.job("restore.execute", restoreJobArgs(runA, 55402)))
	fx := &fakeExec{fn: func(c engineCmd) (int, string) {
		switch args := strings.Join(c.Args, " "); {
		case strings.HasSuffix(args, " info"):
			return 0, pgbrInfoFixture(sysid)
		case strings.HasSuffix(args, " restore"):
			// Deeper than a removal goes.
			writeFile(t, b.scratch(runA)+strings.Repeat("/d", 200)+"/f", "data", 0o600)
		}
		return 0, ""
	}}
	b.engine(runA, fx, context.Background())
	rec := b.record(runA)
	b.setUnit(rec.Unit, "")
	if st := b.status(rec); str(st, "state") != "failed" || !strings.Contains(str(st, "excerpt"), "could not be removed") {
		t.Fatalf("%v", st)
	}
}

type signalProc struct {
	sent []syscall.Signal
	done chan struct{}
}

func (p *signalProc) signal(s syscall.Signal) error {
	p.sent = append(p.sent, s)
	close(p.done)
	return nil
}
func (p *signalProc) wait() (int, error)      { return 0, nil }
func (p *signalProc) exited() <-chan struct{} { return p.done }

func TestAnAbortedForeignDrillStopsAtOnce(t *testing.T) {
	aborted, cancel := context.WithCancel(context.Background())
	cancel()
	for _, c := range []struct {
		foreign bool
		ctx     context.Context
		first   syscall.Signal
	}{{false, aborted, syscall.SIGINT}, {true, context.Background(), syscall.SIGINT}, {true, aborted, syscall.SIGQUIT}} {
		p := &signalProc{done: make(chan struct{})}
		(&engineRun{foreign: c.foreign}).stopScratch(c.ctx, p)
		if len(p.sent) != 1 || p.sent[0] != c.first {
			t.Fatalf("foreign %v: %v", c.foreign, p.sent)
		}
	}
}
