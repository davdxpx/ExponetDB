package agentupdate

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
)

// Units is what the update does with systemd; the guard's tests replace it.
type Units interface {
	// Stop stops the agent, the helper's socket and the helper.
	Stop() error
	// StopNow stops the units of a version on trial: what does not end soon
	// is killed.
	StopNow() error
	// Start clears the failure counters and starts the socket and the agent,
	// each whatever becomes of the other, without waiting for them.
	Start() error
	// Reload makes systemd read the unit files again.
	Reload() error
	// StartGuard starts the watcher without waiting for it.
	StartGuard() error
	// Look reads how the units are now.
	Look() (Look, error)
	// RunActive: a backup or restore run is active on this host.
	RunActive() (bool, error)
}

// Look is the state of the units at one moment.
type Look struct {
	// AgentStart identifies the agent's current or last start.
	AgentStart string
	// AgentRunning: the agent's process runs.
	AgentRunning bool
	// AgentStarting: systemd is starting the agent or will do so by itself.
	AgentStarting bool
	// AgentActive: running, starting or stopping.
	AgentActive bool
	// SocketActive: listening, starting or stopping.
	SocketActive bool
	// SocketListening: the helper's socket accepts connections.
	SocketListening bool
	// HelperRunning: running, starting or stopping.
	HelperRunning bool
	// HelperFailed: systemd gave up on the helper or its socket.
	HelperFailed bool
}

func (l Look) active() bool { return l.AgentActive || l.HelperRunning || l.SocketActive }

// Timings of the guard.
type Timings struct {
	// Grace lets the agent deliver the answer of the job that ordered the
	// update before it is stopped.
	Grace time.Duration
	// Poll is the pause between two looks.
	Poll time.Duration
	// Deadline is how long the new version has to be confirmed.
	Deadline time.Duration
	// Settle is how long the old version has to run undisturbed after a
	// return to count as back, and Back how long it may take to get there.
	Settle, Back time.Duration
	// Lock is how long the guard waits for the lock.
	Lock time.Duration
}

// DefaultTimings are those of ADR-0042 §5.
var DefaultTimings = Timings{
	Grace: 10 * time.Second, Poll: time.Second, Deadline: 15 * time.Minute,
	Settle: 15 * time.Second, Back: 2 * time.Minute, Lock: 30 * time.Second,
}

// Limits of the watch.
const (
	// maxAgentStarts: so many further starts of the agent end the watch.
	maxAgentStarts = 3
	// maxWatches: the start of the watch with this number returns.
	maxWatches = 3
	// startWithin: an update that could not start in this time is abandoned.
	startWithin = 10 * time.Minute
	// lockWait bounds the helper's wait for the lock.
	lockWait = 2 * time.Minute
)

// Updater works on the layout of one host.
type Updater struct {
	Lib, State string
	OwnerUID   int
	Arch       string
	Keys       []agentrelease.Key
	Units      Units
	Timings    Timings
	Log        func(format string, args ...any)
	// Event is called at each step; the seam of the crash tests, nil in a
	// release build.
	Event func(step string)
	// writeFile replaces fsutil.WriteAtomic in the tests of a full disk.
	writeFile func(path string, data []byte, perm os.FileMode) error
}

func (u *Updater) event(step string) {
	if u.Event != nil {
		u.Event(step)
	}
}

func (u *Updater) logf(format string, args ...any) {
	if u.Log != nil {
		u.Log(format, args...)
	}
}

// lock takes the lock helper and guard share. It is gone with the process
// that holds it.
func (u *Updater) lock() (func(), error) { return u.lockWithin(lockWait) }

var errLockBusy = errors.New("agent update: the lock is not free")

func (u *Updater) lockWithin(wait time.Duration) (func(), error) {
	if err := u.checkDir(u.State); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(u.State, lockName), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	for until := time.Now().Add(wait); ; time.Sleep(50 * time.Millisecond) {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = f.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EINTR) {
			_ = f.Close()
			return nil, err
		}
		if time.Now().After(until) {
			_ = f.Close()
			return nil, errLockBusy
		}
	}
}

// Confirm records that ExponetDB ran jobs through the new version: called by
// the new helper, for a job it verified, with its own version. Only the update
// that is being watched can be confirmed; a second confirmation changes
// nothing.
func (u *Updater) Confirm(id, digest, version string) error {
	unlock, err := u.lock()
	if err != nil {
		return err
	}
	defer unlock()
	r, err := u.Record()
	if err != nil {
		return err
	}
	if r == nil || r.ID != id || r.ManifestSHA256 != digest || r.To != version {
		return errors.New("agent update: this is not the update being watched")
	}
	if r.State == StateConfirmed {
		return nil
	}
	now, err := u.linked(linkCurrent)
	if err != nil {
		return err
	}
	if r.State != StateWatching || now != r.To {
		return fmt.Errorf("agent update: the update is %s and cannot be confirmed", r.State)
	}
	next := *r
	next.State = StateConfirmed
	return u.write(r, next)
}
