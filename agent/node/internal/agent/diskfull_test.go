package agent

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testdisk"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// smallDisk moves the node's state onto a small disk of its own.
func (e *env) smallDisk() *testdisk.Disk {
	e.t.Helper()
	disk := testdisk.New(e.t, "16m")
	disk.CopyFrom(e.cfg.StateDirectory)
	store, err := state.Open(disk.Path, os.Getuid())
	if err != nil {
		e.t.Fatal(err)
	}
	e.store, e.cfg.StateDirectory = store, disk.Path
	return disk
}

// untilBroken fills and empties the disk around a job at a time until a
// journal record is what does not fit (the journal's last page takes some
// more on a full disk). It returns with the disk full and the journal broken.
func (e *env) untilBroken(a *Agent, disk *testdisk.Disk) {
	e.t.Helper()
	works := func() bool {
		return !a.waitsForMend() && a.journal.Err() == nil && a.nonces.Err() == nil && a.buffer.Len() == 0
	}
	for i := byte(10); i < 90; i++ {
		waitFor(e.t, "the agent to work again", works)
		disk.Fill()
		id := fmt.Sprintf("job_01JB2Z6G8M4Q7R9T1V3W5X7Z%02d", i)
		e.gw.Enqueue(e.job(id, nonce(i), "agent.diagnostics", noArgs()))
		waitFor(e.t, "a failed write", func() bool { return a.waitsForMend() })
		if a.journal.Err() != nil {
			return
		}
		disk.Empty()
	}
	e.t.Fatal("no journal record ever failed")
}

func (e *env) mending(boundary func(string, string), caps ...Capability) Options {
	o := e.options(boundary, caps...)
	o.MendInterval = 100 * time.Millisecond
	return o
}

// A full disk stops jobs and nothing else: once there is room the same
// process accepts jobs again, and what the full disk cut off gets its one
// statement without running again.
func TestAFullDiskHealsWithoutARestart(t *testing.T) {
	e := enrolled(t)
	disk := e.smallDisk()
	runs := &atomic.Int32{}
	var fillAt atomic.Value
	fillAt.Store("")
	a, _ := e.launchWith(e.mending(func(_, point string) {
		if fillAt.CompareAndSwap(point, "") {
			disk.Fill()
		}
	}, counted{runs}))

	// The disk fills while the job runs: its statement cannot be stored.
	fillAt.Store("executed")
	e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
	waitFor(t, "the job to be left open", func() bool { return noted(a, "statement of "+job1+" not stored") })
	// Jobs that arrive now do not run and are not recorded.
	e.gw.Enqueue(e.job(job2, nonce(2), "postgres.status", statusArgs()))
	c := e.gw.WaitCompletion(t, job2, 5*time.Second)
	if c.Request.Outcome != "rejected" || *c.Request.RejectionReason != verify.JournalCorrupt || a.journal.Known(job2) {
		t.Fatalf("a job on a full disk: %+v", c.Request)
	}
	if n := runs.Load(); n != 1 {
		t.Fatalf("%d runs on a full disk", n)
	}
	if e.gw.Received(job1) != 0 {
		t.Fatal("a statement was sent that is not stored")
	}

	disk.Empty()
	waitFor(t, "every job to be settled", func() bool {
		return a.journal.Err() == nil && len(a.journal.Unsettled()) == 0 && a.buffer.Len() == 0
	})
	c = e.gw.WaitCompletion(t, job1, 10*time.Second)
	if c.Request.Outcome != "failed" || c.Request.OutputExcerpt == nil || *c.Request.OutputExcerpt != interruptedExcerpt || !c.NR1Valid {
		t.Fatalf("the interrupted job: %+v", c.Request)
	}
	e.gw.Enqueue(e.job(job3, nonce(3), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job3, 10*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("a job after the disk had room again: %+v", c.Request)
	}
	// The same envelope again never runs.
	e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
	time.Sleep(500 * time.Millisecond)
	if n := runs.Load(); n != 1 || e.gw.Received(job1) != 1 {
		t.Fatalf("%d runs, %d statements of the first job", n, e.gw.Received(job1))
	}
	// The same for a record of the journal itself; the journal is not taken
	// back while the disk is full.
	e.untilBroken(a, disk)
	for until := time.Now().Add(500 * time.Millisecond); time.Now().Before(until); time.Sleep(5 * time.Millisecond) {
		if a.journal.Err() == nil {
			t.Fatal("the journal was opened again on a full disk")
		}
	}
	disk.Empty()
	waitFor(t, "the journal to be opened again", func() bool { return a.journal.Err() == nil && !a.waitsForMend() })
	e.gw.Enqueue(e.job(job4, nonce(4), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job4, 10*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("a job after the journal was opened again: %+v", c.Request)
	}
	if err := errors.Join(a.journal.Err(), a.nonces.Err(), a.brokenErr()); err != nil {
		t.Fatal(err)
	}
	// What the file holds is what the process knows.
	onDisk, err := journal.OpenReadOnly(e.store.Path(state.JournalDir), e.clk.Now)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{job1, job2, job3, job4} {
		if onDisk.State(id) != a.journal.State(id) {
			t.Fatalf("%s: %q on disk, %q in memory", id, onDisk.State(id), a.journal.State(id))
		}
	}
}

// Damage is not healed: a journal that lost a record while the disk was full
// refuses every job until a person repairs it.
func TestAJournalThatLostRecordsIsNotHealed(t *testing.T) {
	e := enrolled(t)
	disk := e.smallDisk()
	a, _ := e.launchWith(e.mending(nil))
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	e.gw.WaitCompletion(t, job1, 5*time.Second)
	waitFor(t, "the delivery", func() bool { return a.buffer.Len() == 0 })
	disk.Fill()
	e.untilBroken(a, disk)
	path := filepath.Join(e.store.Path(state.JournalDir), "journal.log")
	if err := os.Truncate(path, 0); err != nil {
		t.Fatal(err)
	}
	disk.Empty()
	waitFor(t, "the integrity failure", func() bool { return a.brokenErr() != nil })
	e.gw.Enqueue(e.job(job5, nonce(9), "agent.diagnostics", noArgs()))
	c := e.gw.WaitCompletion(t, job5, 5*time.Second)
	if c.Request.Outcome != "rejected" || *c.Request.RejectionReason != verify.JournalCorrupt {
		t.Fatalf("%+v", c.Request)
	}
}

// A job that waits because the journal is full lets it compact within the
// hour; no job that comes later has to be refused for that.
func TestAJobLeftOpenByAFullJournalCompacts(t *testing.T) {
	e := enrolled(t)
	a, err := New(e.options(nil))
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		err     error
		ago     time.Duration
		compact bool
	}{
		{fmt.Errorf("stated: %w", journal.ErrFull), 2 * time.Hour, true},
		{journal.ErrFull, 30 * time.Minute, false},
		{errors.New("no space left on device"), 2 * time.Hour, false},
	} {
		a.lastCompaction = a.now().Add(-c.ago)
		a.leaveUnsettled(c.err)
		if a.lastCompaction.IsZero() != c.compact {
			t.Errorf("%v after %v: compacts %v", c.err, c.ago, a.lastCompaction.IsZero())
		}
	}
}

// The journal reaches its limit between a job's statement and the record of
// it: the job is settled once a compaction made room, and the next one runs.
func TestAJobCutOffByAFullJournalIsSettled(t *testing.T) {
	e := enrolled(t)
	clk := &movingClock{t: e.clk.T}
	var cut atomic.Bool
	o := e.mending(func(_, point string) {
		if point != "stored" || !cut.CompareAndSwap(true, false) {
			return
		}
		info, err := os.Stat(filepath.Join(e.store.Path(state.JournalDir), "journal.log"))
		if err != nil {
			t.Error(err)
			return
		}
		t.Cleanup(journal.LimitForTest(info.Size() + 10))
	})
	o.Clock = clk
	a, stop := e.launchWith(o)
	for i, id := range []string{job2, job3} {
		e.gw.Enqueue(e.job(id, nonce(byte(2+i)), "agent.diagnostics", noArgs()))
		waitFor(t, "a settled read", func() bool { p, _ := a.journal.Position(id); return p.Settled != "" })
	}
	later := e.clk.T.Add(journal.ReadRetention + 24*time.Hour)
	clk.Set(later)
	cut.Store(true)
	e.gw.Enqueue(e.gw.Job(t, e.gw.Key, job1, nonce(1), "agent.diagnostics", noArgs(), later))
	waitFor(t, "the full journal", func() bool { return noted(a, "stored, not journaled: journal_full") })
	if e.gw.Received(job1) != 0 {
		t.Fatal("a statement was sent that is not journaled")
	}
	// Compaction runs at most hourly for this.
	later = later.Add(2 * time.Hour)
	clk.Set(later)
	if c := e.gw.WaitCompletion(t, job1, 10*time.Second); c.Request.Outcome != "succeeded" || !c.NR1Valid {
		t.Fatalf("%+v", c.Request)
	}
	waitFor(t, "the agent to accept jobs", func() bool { return !a.waitsForMend() })
	e.gw.Enqueue(e.gw.Job(t, e.gw.Key, job4, nonce(4), "agent.diagnostics", noArgs(), later))
	if c := e.gw.WaitCompletion(t, job4, 10*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
	stop() // before the limit is restored
}
