package replica

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

// ErrNoData: the data directory is not there or empty, so nothing can be closed.
// A volume that is not mounted looks the same, and comes back.
var ErrNoData = errors.New("replica: there is no data in the server's place")

// Forced ends a server that does not stop.
type Forced interface {
	// StopByForce ends the service and the server on the data directory, however
	// it was started, without waiting for a clean shutdown. The service must not
	// bring it back by itself afterwards.
	StopByForce(ctx context.Context) error
}

// Closed is what is known of a server that was closed by force.
type Closed struct {
	// Last is the last checkpoint the server recorded, empty when even that cannot
	// be read. It wrote more: this is at least, never the end.
	Last Position
	// Unchecked: the settings of the next start could not be read. If somebody
	// corrects them, a recovery target among them could open the server again. It
	// ends once another data directory has its place.
	Unchecked bool
}

// Close ends a primary that Fence cannot fence: it does not start, or does not
// stop, or its data is damaged. Its host has to answer. Afterwards the signal is
// there and no process uses the data; the server is not started, so nobody knows
// where its history ends.
//
// The proof comes after the signal: a service manager can start a killed server
// again in between.
func (m *Member) Close(ctx context.Context, epoch int64, by Forced) (Closed, error) {
	unlock, err := m.lock(ctx)
	if err != nil {
		return Closed{}, err
	}
	defer unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return Closed{}, err
	}
	done := rec.Epoch == epoch && rec.Action == actionClosed
	if !done && !rec.admits(epoch, actionClose) {
		return Closed{}, ErrSuperseded
	}
	path, name, err := fsafe.Split(m.DataDirectory)
	if err != nil {
		return Closed{}, err
	}
	parent, err := fsafe.OpenDir(path)
	if err != nil {
		return Closed{}, err
	}
	defer parent.Close()
	if there, err := holdsData(parent, name); err != nil {
		return Closed{}, err
	} else if !there {
		return Closed{}, ErrNoData
	}
	if signal, err := m.hasSignal(); err != nil {
		return Closed{}, err
	} else if signal && !ended(rec.Action) && rec.Action != actionReturned {
		return Closed{}, ErrNotPrimary
	}
	// Like a fenced server, it must not turn to the one it followed earlier.
	if err := m.writeConnection(noUpstream("latest")); err != nil {
		return Closed{}, err
	}
	unchecked, err := m.checkClosed(ctx)
	if err != nil {
		return Closed{}, err
	}
	if !done {
		if err := m.enter(epoch, actionClose); err != nil {
			return Closed{}, err
		}
	}
	for {
		if err := by.StopByForce(ctx); err != nil {
			return Closed{}, fmt.Errorf("replica: end the server: %w", err)
		}
		// Written again each time: a server that was started meanwhile and
		// promoted by somebody has removed it.
		if err := m.writeSignal(); err != nil {
			return Closed{}, err
		}
		used, err := inUse(parent, name)
		if err != nil {
			return Closed{}, err
		}
		if !used {
			break
		}
		if err := pause(ctx); err != nil {
			return Closed{}, fmt.Errorf("replica: a process still uses the data directory: %w", err)
		}
	}
	data, err := parent.OpenDir(name)
	if err != nil {
		return Closed{}, err
	}
	defer data.Close()
	// What cannot be read stays unknown.
	last, _ := lastCheckpoint(data)
	if done {
		return Closed{Last: last, Unchecked: unchecked}, nil
	}
	return Closed{Last: last, Unchecked: unchecked}, m.enterOn(epoch, actionClosed, max(rec.Timeline, last.Timeline))
}

// checkClosed refuses what would end the read-only state by itself, as far as the
// configuration can be read.
func (m *Member) checkClosed(ctx context.Context) (unchecked bool, err error) {
	for _, name := range append(slices.Clone(recoveryTargets), "primary_conninfo") {
		v, err := m.Server.Setting(ctx, name)
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		if err != nil {
			return true, nil
		}
		if v != "" {
			return false, fmt.Errorf("%w: %s is set", ErrConfiguration, name)
		}
	}
	return false, nil
}

// holdsData tells a data directory, also a damaged one, from a place that is
// missing or empty.
func holdsData(parent *fsafe.Dir, name string) (bool, error) {
	info, err := parent.Lstat(name)
	if err != nil || info.Kind == fsafe.KindNone {
		return false, err
	}
	if info.Kind != fsafe.KindDir {
		return false, fmt.Errorf("%w: it is not a directory", ErrNotReplaceable)
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return false, err
	}
	defer dir.Close()
	names, err := dir.Names()
	// A file system's own directory is no data.
	return slices.ContainsFunc(names, func(n string) bool { return n != "lost+found" }), err
}

// lastCheckpoint reads the system identifier, the last checkpoint and its timeline
// from the control file. Their places are the same in PostgreSQL 16 to 18.
func lastCheckpoint(data *fsafe.Dir) (Position, error) {
	control, err := readControlFile(data)
	if err != nil {
		return Position{}, err
	}
	if len(control) < 52 {
		return Position{}, errors.New("replica: the control file cannot be read")
	}
	return Position{SystemIdentifier: strconv.FormatUint(binary.NativeEndian.Uint64(control[:8]), 10),
		LSN: LSN(binary.NativeEndian.Uint64(control[32:40])), Timeline: int64(binary.NativeEndian.Uint32(control[48:52]))}, nil
}

// sharedMemory is a test seam: every process can read it.
var sharedMemory = func() ([]byte, error) { return os.ReadFile("/proc/sysvipc/shm") }

// inUse reports whether any process of a PostgreSQL server uses the directory at
// name, or may. The first process of a server that was killed leaves others behind,
// which end their current work and can still confirm a write. They hold the shared
// memory that postmaster.pid names.
func inUse(parent *fsafe.Dir, name string) (bool, error) {
	if runs, err := serverRunsIn(parent, name); err != nil || runs {
		return runs, err
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return false, err
	}
	defer dir.Close()
	content, _, err := dir.ReadFile(pidFile, 1<<12)
	if errors.Is(err, fsafe.ErrNotExist) {
		return false, nil // removed by the last process of a server that ended in order
	}
	if err != nil {
		return false, err
	}
	const line = 6
	lines := strings.Split(string(content), "\n")
	if len(lines) <= line {
		return false, nil // it had not got that far
	}
	of := strings.Fields(lines[line])
	if len(of) != 2 {
		return false, nil
	}
	table, err := sharedMemory()
	if err != nil {
		return false, fmt.Errorf("%w: %w", errUnclear, err)
	}
	key, err := strconv.ParseUint(of[0], 10, 64)
	if err != nil {
		return false, fmt.Errorf("%w: %s cannot be read", errUnclear, pidFile)
	}
	for _, row := range strings.Split(string(table), "\n") {
		f := strings.Fields(row)
		if len(f) < 7 || f[1] != of[1] {
			continue
		}
		// Here the key is a signed number.
		if k, err := strconv.ParseInt(f[0], 10, 64); err != nil || uint32(k) != uint32(key) {
			continue
		}
		return f[6] != "0", nil
	}
	return false, nil
}
