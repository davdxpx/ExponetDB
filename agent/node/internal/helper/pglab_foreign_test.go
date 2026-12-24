//go:build pglab

package helper

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
)

// runs reports a process that is not merely waiting for its parent.
func runs(pid int) bool {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	return err == nil && !strings.Contains(string(data), ") Z ")
}

// onAnotherHost runs drills on a machine that never held the cluster, while
// the cluster itself is down: a helper with its own engine directory, no
// PostgreSQL instance, and a pgBackRest configuration that knows the
// repository only (ADR-0044 §1).
func (l *lab) onAnotherHost(drill canon.Object) {
	t := l.t
	t.Helper()
	host := l.dir + "/host2"
	l.mkdir(host, 0o755, 0, 0)
	l.mkdir(host+"/engine", 0o711, 0, 0)
	l.mkdir(host+"/state", 0o700, 0, 0)
	for _, d := range []string{"/log", "/lock", "/spool"} {
		l.mkdir(host+d, 0o750, l.uid, l.gid)
	}
	put := func(path, content string, mode os.FileMode) {
		if err := os.WriteFile(path, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
	}
	conf := host + "/pgbackrest.conf"
	put(conf, "[global]\nrepo1-path="+l.dir+"/repo\nrepo1-cipher-type=aes-256-cbc\nrepo1-cipher-pass="+l.pass+"\nlog-path="+host+"/log\nlock-path="+host+
		"/lock\nspool-path="+host+"/spool\n\n[lab]\npg1-path="+host+"/none\n", 0o640)
	if err := os.Chown(conf, 0, l.gid); err != nil {
		t.Fatal(err)
	}
	put(host+"/foreign-clusters.json", foreignFile(fmt.Sprintf(`{"localName":"%s/lab","systemIdentifier":"%s","use":"drill","engineUser":"postgres"}`,
		labMajor(), l.sysid())), 0o600)
	ledger, err := journal.OpenLedger(host+"/state", "effects.log", l.clk.Now)
	if err != nil {
		t.Fatal(err)
	}
	defer ledger.Close()
	first, sup := l.h, &directSupervisor{binary: l.dir + "/bin/helper.test", logDir: host, procs: map[string]*labProc{}}
	second := *l.h.Config
	second.PgBackRestConfig, second.Instances = conf, []config.Instance{}
	l.h = &Helper{Config: &second, Schema: first.Schema, Clock: l.clk, Ledger: ledger, Runner: ExecRunner{}, TrustPath: first.TrustPath, TrustOwner: 0,
		StagingDirectory: host + "/state", StateDirectory: host + "/state",
		Paths:      Paths{Engine: host + "/engine", Repositories: l.dir + "/repos", ForeignClusters: host + "/foreign-clusters.json"},
		supervisor: sup}
	defer func() { l.h = first }()

	// The drill needs nothing of the host the cluster runs on.
	args := func(run string) canon.Object {
		a := append(canon.Object{}, drill...)
		a[2].Value = canon.String(run)
		return a
	}
	ok, killed, aborted := "run_01M70000000000000000000R21", "run_01M70000000000000000000R22", "run_01M70000000000000000000R23"
	jobs := map[string]canon.Object{ok: args(ok), killed: args(killed), aborted: args(aborted)}
	l.as(l.pgBin+"/pg_ctl", "-D", l.data, "-m", "fast", "-w", "stop")
	defer l.as(l.pgBin+"/pg_ctl", "-D", l.data, "-l", l.dir+"/pg/server.log", "-w", "start")

	prep := l.must(OpRestorePrepare, "restore.prepare", jobs[ok][:5])
	if ecr, _ := prep.Get("engineCanRead"); ecr != canon.Bool(true) || len(list2(prep, "refusals")) != 0 {
		t.Fatalf("prepare on another host: %v", prep)
	}
	st := l.wait(ok, l.must(OpRestoreExecute, "restore.execute@2", jobs[ok]), 10*time.Minute)
	if str(st, "state") != "succeeded" {
		t.Fatalf("a drill on another host: %v", st)
	}
	checks, _ := outcomeOf(st).Get("checks")
	for _, c := range checks.(canon.Array) {
		if o, _ := c.(canon.Object).Get("outcome"); o != canon.String("passed") {
			t.Fatalf("check not passed: %v", c)
		}
	}
	scratch := host + "/engine/scratch/"
	if !gone(scratch + ok) {
		t.Fatal("the copy stayed on the other host")
	}

	// A run that is killed leaves its server and its copy; an aborted one
	// removes both itself.
	started := func(run string) int {
		l.must(OpRestoreExecute, "restore.execute@2", jobs[run])
		for i := 0; i < 3000; i++ {
			if data, err := os.ReadFile(scratch + run + "/postmaster.pid"); err == nil {
				if pid, err := strconv.Atoi(strings.SplitN(string(data), "\n", 2)[0]); err == nil {
					return pid
				}
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("the server of %s did not start", run)
		return 0
	}
	pid := started(killed)
	unit := sup.procs[UnitName(killed)]
	if err := unit.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-unit.done
	if gone(scratch+killed) || !runs(pid) {
		t.Fatal("the killed drill left nothing to look for")
	}
	if left, err := l.h.SweepForeign(t.Context()); err != nil || left != 0 || !gone(scratch+killed) {
		t.Fatalf("the killed drill's copy: %d left, %v", left, err)
	}
	if runs(pid) {
		t.Fatal("the killed drill's server still runs")
	}
	pid = started(aborted)
	l.must(OpRunCancel, "run.cancel", canon.Object{{Name: "runId", Value: canon.String(aborted)}})
	<-sup.procs[UnitName(aborted)].done
	if names, err := os.ReadDir(scratch + aborted); err != nil || len(names) != 0 || runs(pid) {
		t.Fatalf("the aborted drill left %d entries (%v)", len(names), err)
	}
	if left, err := l.h.SweepForeign(t.Context()); err != nil || left != 0 || !gone(scratch+aborted) {
		t.Fatalf("the aborted drill's directory: %d left, %v", left, err)
	}
	fmt.Fprintf(&l.log, "another host: a drill with the cluster down, a killed and an aborted one; no copy stayed\n")
}
