// Package diskuse asks the kernel how full mounts are without waiting for one
// that hangs.
package diskuse

import (
	"sync"
	"syscall"
	"time"
)

// wait is how long all the paths of one call have to answer. The kernel answers
// from memory; only a mount whose disk or server went away takes longer.
const wait = 2 * time.Second

// ask is one question under way; answered closes when the fields are set.
type ask struct {
	answered chan struct{}
	st       syscall.Statfs_t
	err      error
}

// asks keeps one question per path. A statfs that hangs cannot be ended and
// holds a thread of the process, so later callers join it instead of asking
// again.
type asks struct {
	statfs   func(string, *syscall.Statfs_t) error
	mu       sync.Mutex
	underWay map[string]*ask
}

var kernel = &asks{statfs: syscall.Statfs}

// Of returns the state of the file systems under paths. One that cannot be read
// or does not answer in time is left out.
func Of(paths []string) map[string]syscall.Statfs_t { return kernel.of(paths, wait) }

func (a *asks) of(paths []string, wait time.Duration) map[string]syscall.Statfs_t {
	asked := make(map[string]*ask, len(paths))
	for _, p := range paths {
		if asked[p] == nil {
			asked[p] = a.begin(p)
		}
	}
	over := time.NewTimer(wait)
	defer over.Stop()
	late := false
	out := make(map[string]syscall.Statfs_t, len(asked))
	for p, k := range asked {
		if !late {
			select {
			case <-k.answered:
			case <-over.C:
				late = true
			}
		}
		select {
		case <-k.answered:
			if k.err == nil {
				out[p] = k.st
			}
		default:
		}
	}
	return out
}

func (a *asks) begin(path string) *ask {
	a.mu.Lock()
	defer a.mu.Unlock()
	if k := a.underWay[path]; k != nil {
		return k
	}
	k := &ask{answered: make(chan struct{})}
	if a.underWay == nil {
		a.underWay = map[string]*ask{}
	}
	a.underWay[path] = k
	go func() {
		k.err = a.statfs(path, &k.st)
		a.mu.Lock()
		delete(a.underWay, path)
		a.mu.Unlock()
		close(k.answered)
	}()
	return k
}
