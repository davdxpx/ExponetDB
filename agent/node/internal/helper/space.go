package helper

import (
	"context"
	"errors"
	"sync/atomic"
	"time"
)

// The disk watch of a drill (restore.md §6). A drill proves a backup and is
// never worth a full disk under the running cluster, so it stops before that;
// a recovery is a person's and goes on.

// errDrillSpace is why a drill was stopped by its own watch.
var errDrillSpace = errors.New("the free space of the scratch directory's filesystem fell below the drill's reserve")

// spaceWatchEvery is a variable so tests need not wait.
var spaceWatchEvery = 500 * time.Millisecond

type spaceWatch struct {
	path    string
	reserve atomic.Int64
	stop    context.CancelCauseFunc
}

// watchSpace cancels the returned context when the filesystem of path has
// less than the reserve free, or cannot be measured any more. While the files
// are copied the reserve is a twentieth of what was free at the start: the
// node checked that the backup fits, and only something else can use up more.
func watchSpace(ctx context.Context, path string) (context.Context, *spaceWatch, error) {
	free, err := freeSpace(path)
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	w := &spaceWatch{path: path, stop: cancel}
	w.reserve.Store(free / 20)
	go func() {
		t := time.NewTicker(spaceWatchEvery)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			if free, err := freeSpace(path); err != nil || free < w.reserve.Load() {
				cancel(errDrillSpace)
				return
			}
		}
	}()
	return ctx, w, nil
}

// copied sets the reserve for the replay and the checks, whose use nobody
// knows beforehand: half of what is free once the files are there.
func (w *spaceWatch) copied() {
	free, err := freeSpace(w.path)
	if err != nil {
		w.stop(errDrillSpace)
		return
	}
	w.reserve.Store(free / 2)
}
