package helper

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
)

// VC-060: prepare answered space_insufficient but an execute was accepted anyway and filled the
// disk; and prepare measured the engine directory, not the filesystem of the scratch directory.
func TestRestoreSpaceIsCheckedAtExecuteOnTheScratchFilesystem(t *testing.T) {
	b := newBackupEnv(t)
	scratch := b.root + "/var/lib/exponetdb-node-engine/scratch"
	if err := os.MkdirAll(scratch, 0o711); err != nil {
		t.Fatal(err)
	}
	var measured []string
	free := int64(1000) // far below the 23 MB backup of the fixture
	saved := freeSpace
	freeSpace = func(path string) (int64, error) {
		measured = append(measured, path)
		return free, nil
	}
	t.Cleanup(func() { freeSpace = saved })

	args := restoreJobArgs(runA, 55402)
	r := b.mustCall(OpRestorePrepare, b.job("restore.prepare", restoreJobArgs(runA, 55402)[:5]))
	if !hasString(list(r, "refusals"), "space_insufficient") {
		t.Fatalf("prepare: %v", r)
	}
	if len(measured) == 0 || !strings.HasSuffix(measured[len(measured)-1], "/scratch") {
		t.Fatalf("prepare measured %v, not the scratch directory", measured)
	}
	// execute repeats the check before anything is written.
	b.mustRefuse(OpRestoreExecute, b.job("restore.execute", args), CodePreconditionFailed)
	if _, err := os.Lstat(scratch + "/" + runA); !os.IsNotExist(err) {
		t.Fatal("a refused execute created the scratch directory")
	}
	if len(b.run.find(SystemdRun, "--unit=")) != 0 {
		t.Fatal("a refused execute started a run")
	}
	// With room, the same execute starts.
	free = 1 << 40
	b.mustCall(OpRestoreExecute, b.job("restore.execute", args))
}

// A drill whose filesystem runs low while the files are copied is stopped, says why and ends as
// failed, so its copy is discarded. A recovery, which a person started, goes on.
func TestADrillStopsBeforeTheDiskIsFull(t *testing.T) {
	saved, every := freeSpace, spaceWatchEvery
	t.Cleanup(func() { freeSpace, spaceWatchEvery = saved, every })
	spaceWatchEvery = time.Millisecond
	var free atomic.Int64
	freeSpace = func(string) (int64, error) { return free.Load(), nil }

	restore := func(run, purpose string, left int64) (*fakeExec, canon.Object) {
		b := newBackupEnv(t)
		free.Store(1 << 40)
		args := restoreJobArgs(run, 55402)
		args[3].Value = canon.String(purpose)
		b.mustCall(OpRestoreExecute, b.job("restore.execute", args))
		fx := &fakeExec{fn: func(c engineCmd) (int, string) { return 0, pgbrInfoFixture(sysid) }}
		fx.block = func(c engineCmd) bool {
			if c.Args[len(c.Args)-1] != "restore" {
				return false
			}
			free.Store(left)
			if purpose == "recovery" {
				time.Sleep(50 * time.Millisecond) // many looks of a watch, if there were one
			}
			return purpose == "drill"
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		b.engine(run, fx, ctx)
		if ctx.Err() != nil {
			t.Fatal("nothing stopped the restore")
		}
		b.setUnit(UnitName(run), "")
		return fx, b.status(b.record(run))
	}
	// A twentieth of what was free at the start is the reserve.
	_, st := restore(runA, "drill", 1<<40/20-1)
	if str(st, "state") != "failed" || !strings.Contains(str(st, "excerpt"), errDrillSpace.Error()) {
		t.Fatalf("%v", st)
	}
	_, st = restore(runB, "recovery", 1)
	if e := str(st, "excerpt"); strings.Contains(e, errDrillSpace.Error()) || strings.Contains(e, "cancel request") {
		t.Fatalf("a recovery was stopped: %v", st)
	}
}

// Once the files are there, half of what is still free stays free.
func TestTheReserveOfADrillAfterTheCopy(t *testing.T) {
	saved, every := freeSpace, spaceWatchEvery
	t.Cleanup(func() { freeSpace, spaceWatchEvery = saved, every })
	spaceWatchEvery = time.Millisecond
	var free atomic.Int64
	freeSpace = func(string) (int64, error) { return free.Load(), nil }
	free.Store(1000)
	ctx, w, err := watchSpace(context.Background(), "/scratch")
	if err != nil {
		t.Fatal(err)
	}
	defer w.stop(nil)
	free.Store(400)
	w.copied()
	free.Store(200)
	time.Sleep(20 * time.Millisecond)
	if ctx.Err() != nil {
		t.Fatal("stopped at the reserve, not below it")
	}
	free.Store(199)
	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("not stopped below the reserve")
	}
	if !errors.Is(context.Cause(ctx), errDrillSpace) {
		t.Fatalf("cause %v", context.Cause(ctx))
	}
}
