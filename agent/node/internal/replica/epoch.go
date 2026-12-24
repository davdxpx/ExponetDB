package replica

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

type action string

const (
	actionNone  action = ""
	actionFence action = "fence"
	// actionFenced: the signal is durable. From here on somebody else may be the
	// primary, and no step starts this server without the signal.
	actionFenced  action = "fenced"
	actionPromote action = "promote"
	actionHold    action = "hold"
	// actionHoldAsked: a hold began after a promotion was asked for, and has not
	// yet found out whether that was carried out. Only then may a server without
	// the signal be started.
	actionHoldAsked action = "hold-asked"
	actionFollow    action = "follow"
	// actionPlace: a fresh copy of the primary becomes this member's data
	// directory. It then follows.
	actionPlace action = "place"
	// actionRepromote is a promotion that is being done a second time. The
	// server accepted writes before it, so the switchover can only go forward.
	actionRepromote action = "repromote"
	// actionConvert: a copy of the old major version is turned into this member's
	// cluster, beside its empty data directory (major.go).
	actionConvert action = "convert"
	// actionUpgraded: that cluster gets its place. It is read-only until Promote.
	actionUpgraded action = "upgraded"
)

type epochRecord struct {
	Epoch  int64
	Action action
	// Timeline is the latest one this member is known to belong to: the one it
	// was told to follow, or the one its last fence ended. 0 is none yet. Steps
	// that do not know one keep it.
	Timeline int64
}

const epochSchema = "exponetdb.replica-epoch/v1"

func (r epochRecord) bytes() []byte {
	return []byte(epochSchema + " " + strconv.FormatInt(r.Epoch, 10) + " " + string(r.Action) + " " +
		strconv.FormatInt(r.Timeline, 10) + "\n")
}

func parseEpoch(data []byte) (epochRecord, error) {
	bad := errors.New("replica: the epoch file is damaged")
	f := strings.Split(strings.TrimSuffix(string(data), "\n"), " ")
	if len(f) != 4 || f[0] != epochSchema {
		return epochRecord{}, bad
	}
	n, err := strconv.ParseInt(f[1], 10, 64)
	timeline, terr := strconv.ParseInt(f[3], 10, 64)
	r := epochRecord{Epoch: n, Action: action(f[2]), Timeline: timeline}
	if err != nil || terr != nil || n < 1 || timeline < 0 || string(r.bytes()) != string(data) {
		return epochRecord{}, bad
	}
	switch r.Action {
	case actionFence, actionFenced, actionPromote, actionRepromote, actionHold, actionHoldAsked, actionFollow, actionPlace,
		actionConvert, actionUpgraded:
		return r, nil
	}
	return epochRecord{}, bad
}

// readEpoch reads the last step the member began. A missing file is a member
// that never took part in a switchover; a damaged one refuses every step.
func (m *Member) readEpoch() (epochRecord, error) {
	path, name, err := fsafe.Split(m.EpochFile)
	if err != nil {
		return epochRecord{}, err
	}
	dir, err := fsafe.OpenDir(path)
	if err != nil {
		return epochRecord{}, err
	}
	defer dir.Close()
	data, _, err := dir.ReadFile(name, 256)
	if errors.Is(err, fsafe.ErrNotExist) {
		return epochRecord{}, nil
	}
	if err != nil {
		return epochRecord{}, err
	}
	return parseEpoch(data)
}

// admits says whether a member whose last step was r may do a in epoch e. In
// one epoch a member has one part: the primary is fenced and then follows, the
// standby is promoted, or it is held and then follows, or it is built from a copy
// and then follows, or it is made from an older major version and then promoted.
func (r epochRecord) admits(e int64, a action) bool {
	if e < 1 || e < r.Epoch {
		return false
	}
	if e > r.Epoch || a == r.Action {
		return true
	}
	return a == actionFenced && r.Action == actionFence ||
		a == actionFollow && (r.Action == actionFence || r.Action == actionFenced || r.Action == actionHold || r.Action == actionPlace) ||
		a == actionHold && r.Action == actionHoldAsked ||
		a == actionUpgraded && r.Action == actionConvert || a == actionPromote && r.Action == actionUpgraded ||
		a == actionRepromote && r.Action == actionPromote || a == actionPromote && r.Action == actionRepromote
}

// known refuses a step the member may not do, and reports whether the step had
// already begun.
func (m *Member) known(epoch int64, a action) (bool, error) {
	r, err := m.readEpoch()
	if err != nil {
		return false, err
	}
	if !r.admits(epoch, a) {
		return false, ErrSuperseded
	}
	return r.Epoch == epoch && r.Action == a, nil
}

// enter records the step durably before it has any effect.
func (m *Member) enter(epoch int64, a action) error { return m.enterOn(epoch, a, 0) }

// enterOn is enter for a step that also settles the member's timeline.
func (m *Member) enterOn(epoch int64, a action, timeline int64) error {
	r, err := m.readEpoch()
	if err != nil {
		return err
	}
	if !r.admits(epoch, a) {
		return ErrSuperseded
	}
	next := epochRecord{Epoch: epoch, Action: a, Timeline: timeline}
	if timeline == 0 {
		next.Timeline = r.Timeline
	}
	if next == r {
		return nil
	}
	path, name, err := fsafe.Split(m.EpochFile)
	if err != nil {
		return err
	}
	dir, err := fsafe.OpenDir(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Install(name, next.bytes(), fsafe.Owner{UID: os.Geteuid(), GID: os.Getegid(), Mode: 0o600})
}

// lock lets one step run at a time on a member, across processes: the lock file
// lies beside the epoch file. It waits no longer than the context.
//
// The files of a copy end with it (Major.Discard). An order that arrives later
// does nothing and leaves nothing: neither a lock file nor, because it ends here, a
// record. The second look is for a copy that was removed while the order waited.
func (m *Member) lock(ctx context.Context) (func(), error) {
	if gone, err := m.gone(); err != nil {
		return nil, err
	} else if gone {
		return nil, ErrNoCopy
	}
	unlock, err := m.lockFile(ctx)
	if err != nil {
		return nil, err
	}
	gone, err := m.gone()
	if err == nil && !gone {
		return unlock, nil
	}
	defer unlock()
	if err != nil {
		return nil, err
	}
	if err := os.Remove(m.lockPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return nil, ErrNoCopy
}

func (m *Member) gone() (bool, error) {
	if m.removed == nil {
		return false, nil
	}
	return m.removed()
}

func (m *Member) lockPath() string { return m.EpochFile + ".lock" }

// lockFile holds the file that is at the path: whoever waited can get the lock of
// one that was removed meanwhile, and the next order would not see it.
func (m *Member) lockFile(ctx context.Context) (func(), error) {
	for {
		f, err := os.OpenFile(m.lockPath(), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
		if err != nil {
			return nil, err
		}
		if err := waitForLock(ctx, f); err != nil {
			_ = f.Close()
			return nil, err
		}
		held, err := f.Stat()
		if err != nil {
			_ = f.Close()
			return nil, err
		}
		there, err := os.Lstat(m.lockPath())
		if err == nil && os.SameFile(held, there) {
			return func() { _ = f.Close() }, nil
		}
		_ = f.Close()
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
}

func waitForLock(ctx context.Context, f *os.File) error {
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			return err
		}
		if err := pause(ctx); err != nil {
			return fmt.Errorf("replica: another step still runs here: %w", err)
		}
	}
}
