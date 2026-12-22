// Package replica holds the host-side steps of a physical standby and of a
// switchover by hand (ADR-0043): fence the primary, promote the standby,
// follow the new primary, and hold a standby that must not be promoted.
//
// Two rules keep two servers from accepting writes at the same time, and
// neither depends on an answer that reaches the Control Plane:
//
//   - A fenced server is one whose data directory holds standby.signal.
//     PostgreSQL itself then refuses every write, however the server is
//     started: by the service manager after a crash, after a reboot, or by
//     hand. The file is durable before the server is stopped.
//   - Every step carries the epoch of its switchover. A member keeps the
//     highest epoch it acted on, durably, and refuses a step of a lower one, so
//     a step that arrives late (a delayed or repeated job) does nothing.
//
// Every step may be repeated: it reads the server's state first and reports
// what is true, whether this call or an earlier one made it so. Nothing here
// decides that a switchover should happen; the caller does, from a plan.
package replica

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

var (
	// ErrSuperseded: the member already acted on a later epoch, or did another
	// step in this one that excludes the asked one.
	ErrSuperseded = errors.New("replica: a later switchover step already ran here")
	// ErrNotPrimary: a server that is no primary cannot be fenced.
	ErrNotPrimary = errors.New("replica: the server is not a primary")
	// ErrWritable: the server accepts writes and must be fenced first.
	ErrWritable = errors.New("replica: the server accepts writes")
	// ErrBehind: the standby has not replayed everything the fenced primary
	// wrote; it was not promoted.
	ErrBehind = errors.New("replica: the standby has not replayed the primary's last write")
	// ErrDiverged: the server holds WAL the new primary never had. It cannot
	// follow and must be built again.
	ErrDiverged = errors.New("replica: the server wrote WAL the new primary does not have")
	// ErrOtherHistory: the server belongs to another cluster or timeline.
	ErrOtherHistory = errors.New("replica: the server has another history")
)

const (
	signalFile = "standby.signal"
	// SlotPrefix starts the name of every replication slot ExponetDB creates.
	SlotPrefix = "exponetdb_"
	pollEvery  = 100 * time.Millisecond
)

// LSN is a write-ahead log position.
type LSN uint64

// ParseLSN reads PostgreSQL's X/Y notation.
func ParseLSN(s string) (LSN, error) {
	hi, lo, ok := strings.Cut(s, "/")
	h, err1 := strconv.ParseUint(hi, 16, 32)
	l, err2 := strconv.ParseUint(lo, 16, 32)
	if !ok || err1 != nil || err2 != nil {
		return 0, fmt.Errorf("replica: %q is not an LSN", s)
	}
	return LSN(h<<32 | l), nil
}

func (l LSN) String() string { return fmt.Sprintf("%X/%X", uint64(l)>>32, uint32(l)) }

// Position is where a server's history ends: everything it ever wrote on the
// timeline is at or before LSN.
type Position struct {
	SystemIdentifier string
	Timeline         int64
	LSN              LSN
}

// Promotion is the start of a new timeline.
type Promotion struct {
	Timeline       int64
	ParentTimeline int64
	// SwitchLSN is where the new timeline leaves its parent.
	SwitchLSN LSN
}

// State is what a member is right now.
type State struct {
	Position
	InRecovery bool
}

// Server starts and stops the PostgreSQL service of a member.
type Server interface {
	// Start returns once the service was started; it need not accept
	// connections yet. Starting a running server is no error.
	Start(ctx context.Context) error
	// Stop is a fast shutdown. Stopping a stopped server is no error.
	Stop(ctx context.Context) error
}

// Member is one PostgreSQL server of a replicated cluster, on its own host.
type Member struct {
	DataDirectory string
	// ConnectionFile is ExponetDB's own configuration file for the upstream
	// connection, included by the server's configuration.
	ConnectionFile string
	// EpochFile keeps the highest epoch the member acted on, outside the data
	// directory: a copy of the data directory never carries it along.
	EpochFile string
	Server    Server
	Connect   func(ctx context.Context) (*pgwire.Conn, error)

	mu sync.Mutex
}

// ----- reading -----

const stateSQL = `SELECT pg_catalog.pg_is_in_recovery() AS recovery,
	(SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS id,
	CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_last_wal_replay_lsn()
		ELSE pg_catalog.pg_current_wal_flush_lsn() END::text AS lsn,
	(SELECT max(substr(name, 1, 8)) FROM pg_catalog.pg_ls_waldir() WHERE name ~ '^[0-9A-F]{24}$') AS timeline`

// readState reads the member's role and position. The timeline is the highest
// one with a WAL segment here: the control file names a new timeline only after
// the first checkpoint on it.
func readState(ctx context.Context, c *pgwire.Conn) (State, error) {
	rows, err := c.Query(ctx, stateSQL)
	if err != nil {
		return State{}, err
	}
	if len(rows.Each()) != 1 {
		return State{}, errors.New("replica: the server's state cannot be read")
	}
	r := rows.Each()[0]
	s := State{InRecovery: r.Bool("recovery")}
	s.SystemIdentifier = r.Text("id")
	if s.Timeline, err = strconv.ParseInt(r.Text("timeline"), 16, 64); err != nil {
		return State{}, errors.New("replica: the timeline cannot be read")
	}
	if s.LSN, err = ParseLSN(r.Text("lsn")); err != nil {
		return State{}, err
	}
	return s, nil
}

// Inspect reads the member's state.
func (m *Member) Inspect(ctx context.Context) (State, error) {
	c, err := m.Connect(ctx)
	if err != nil {
		return State{}, err
	}
	defer c.Close()
	return readState(ctx, c)
}

// ready waits until the server accepts connections.
func (m *Member) ready(ctx context.Context) (*pgwire.Conn, error) {
	for {
		c, err := m.Connect(ctx)
		if err == nil {
			return c, nil
		}
		if werr := pause(ctx); werr != nil {
			return nil, fmt.Errorf("replica: the server does not accept connections: %w", err)
		}
	}
}

func pause(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(pollEvery):
		return nil
	}
}

// ----- fence -----

// Fence makes the primary read-only for good and returns where its history
// ends. Afterwards the server runs as a standby without a primary: it still
// answers reads and still sends its last WAL to a standby that had lost the
// connection.
func (m *Member) Fence(ctx context.Context, epoch int64) (Position, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return Position{}, err
	}
	if !rec.admits(epoch, actionFence) {
		return Position{}, ErrSuperseded
	}
	if rec.Action != actionFence {
		// Only a primary is fenced. A server that was already being fenced, in
		// this epoch or an earlier one, may be read-only by now.
		c, err := m.Connect(ctx)
		if err != nil {
			return Position{}, err
		}
		s, err := readState(ctx, c)
		_ = c.Close()
		if err != nil {
			return Position{}, err
		}
		if s.InRecovery {
			return Position{}, ErrNotPrimary
		}
	}
	if err := m.enter(epoch, actionFence); err != nil {
		return Position{}, err
	}
	if err := m.writeSignal(); err != nil {
		return Position{}, err
	}
	// A server that cannot be asked is stopped too: only one seen in recovery
	// is known to refuse writes.
	if s, err := m.Inspect(ctx); err != nil || !s.InRecovery {
		if err := m.Server.Stop(ctx); err != nil {
			return Position{}, fmt.Errorf("replica: stop the primary: %w", err)
		}
	}
	if err := m.Server.Start(ctx); err != nil {
		return Position{}, fmt.Errorf("replica: start the fenced server: %w", err)
	}
	c, err := m.ready(ctx)
	if err != nil {
		return Position{}, err
	}
	defer c.Close()
	return endOfHistory(ctx, c)
}

// endOfHistory waits until the server has replayed all WAL it has: its
// startup process then waits for more, between two attempts or for a stream.
// The position read after that is the end, also when the server had crashed.
func endOfHistory(ctx context.Context, c *pgwire.Conn) (Position, error) {
	for {
		rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_stat_activity WHERE backend_type = 'startup'
			AND wait_event IN ('RecoveryRetrieveRetryInterval', 'RecoveryWalStream')`)
		if err != nil {
			return Position{}, err
		}
		s, err := readState(ctx, c)
		if err != nil {
			return Position{}, err
		}
		if !s.InRecovery {
			return Position{}, ErrWritable
		}
		if len(rows.Each()) == 1 && rows.Each()[0].Int("n") == 1 {
			return s.Position, nil
		}
		if err := pause(ctx); err != nil {
			return Position{}, fmt.Errorf("replica: the fenced server has not replayed its own WAL: %w", err)
		}
	}
}

func (m *Member) writeSignal() error {
	dir, err := fsafe.OpenDir(m.DataDirectory)
	if err != nil {
		return err
	}
	defer dir.Close()
	o, err := dir.Owner()
	if err != nil {
		return err
	}
	return dir.Install(signalFile, nil, fsafe.Owner{UID: o.UID, GID: o.GID, Mode: 0o600})
}

// ----- promote -----

// Promote makes the standby the primary, once it has replayed everything up to
// the fenced primary's end. This is the point of no return of a switchover.
// Without that proof it is not promoted (ErrBehind), and nothing changed.
//
// To give a switchover up, the fenced server itself is promoted: Hold first
// proves in a later epoch that the standby was not and will not be promoted,
// Fence in that epoch reports the end, and Promote in the next one releases it.
func (m *Member) Promote(ctx context.Context, epoch int64, end Position) (Promotion, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.known(epoch, actionPromote); err != nil {
		return Promotion{}, err
	}
	c, err := m.ready(ctx)
	if err != nil {
		return Promotion{}, err
	}
	defer c.Close()
	s, err := readState(ctx, c)
	if err != nil {
		return Promotion{}, err
	}
	if s.SystemIdentifier != end.SystemIdentifier {
		return Promotion{}, ErrOtherHistory
	}
	if !s.InRecovery {
		return promoted(ctx, c, end)
	}
	for s.LSN < end.LSN || s.Timeline != end.Timeline {
		if s.Timeline > end.Timeline {
			return Promotion{}, ErrOtherHistory
		}
		if err := pause(ctx); err != nil {
			return Promotion{}, fmt.Errorf("%w: it is at %s, the end is %s", ErrBehind, s.LSN, end.LSN)
		}
		if s, err = readState(ctx, c); err != nil {
			return Promotion{}, err
		}
	}
	if err := m.enter(epoch, actionPromote); err != nil {
		return Promotion{}, err
	}
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_promote(true, 50) AS done`)
	if err != nil {
		return Promotion{}, err
	}
	if len(rows.Each()) != 1 || !rows.Each()[0].Bool("done") {
		return Promotion{}, errors.New("replica: the promotion did not finish in time")
	}
	return promoted(ctx, c, end)
}

// promoted reads from the server's own timeline history how it became the
// primary, and accepts it only as the continuation of end.
func promoted(ctx context.Context, c *pgwire.Conn, end Position) (Promotion, error) {
	s, err := readState(ctx, c)
	if err != nil {
		return Promotion{}, err
	}
	if s.InRecovery {
		return Promotion{}, errors.New("replica: the server is still a standby")
	}
	p := Promotion{Timeline: s.Timeline}
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_read_file('pg_wal/' || $1 || '.history', 0, 1048576, true) AS h`,
		fmt.Sprintf("%08X", s.Timeline))
	if err != nil {
		return Promotion{}, err
	}
	if h := rows.Each()[0].TextOrNil("h"); h != nil {
		p.ParentTimeline, p.SwitchLSN, err = lastSwitch(*h)
	}
	if err != nil {
		return Promotion{}, err
	}
	if p.ParentTimeline != end.Timeline || p.SwitchLSN < end.LSN {
		return Promotion{}, ErrOtherHistory
	}
	return p, nil
}

// lastSwitch is the last entry of a timeline history file: the parent
// timeline and where the new one left it.
func lastSwitch(history string) (int64, LSN, error) {
	var parent int64
	var at LSN
	for _, line := range strings.Split(history, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 || strings.HasPrefix(f[0], "#") {
			continue
		}
		tl, err := strconv.ParseInt(f[0], 10, 64)
		if err != nil {
			return 0, 0, errors.New("replica: the timeline history cannot be read")
		}
		if at, err = ParseLSN(f[1]); err != nil {
			return 0, 0, err
		}
		parent = tl
	}
	return parent, at, nil
}

// ----- hold -----

// Hold makes sure that no earlier step promotes this standby any more, and
// reports what the server is. InRecovery false means it had already been
// promoted: the switchover can only go forward.
func (m *Member) Hold(ctx context.Context, epoch int64) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return State{}, err
	}
	if err := m.enter(epoch, actionHold); err != nil {
		return State{}, err
	}
	if rec.Action == actionPromote || rec.Action == actionHold {
		// A promotion may have been asked for and still be under way, also when
		// an earlier hold did not get to its end.
		// PostgreSQL forgets the request at a start; what the server is after
		// it is final.
		if s, err := m.Inspect(ctx); err != nil || s.InRecovery {
			if err := m.Server.Stop(ctx); err != nil {
				return State{}, fmt.Errorf("replica: stop the standby: %w", err)
			}
		}
		if err := m.Server.Start(ctx); err != nil {
			return State{}, fmt.Errorf("replica: start the standby: %w", err)
		}
	}
	c, err := m.ready(ctx)
	if err != nil {
		return State{}, err
	}
	defer c.Close()
	return readState(ctx, c)
}

// ----- slots and follow -----

// EnsureSlot creates the physical replication slot a standby reads through,
// with its WAL reserved from now on.
func (m *Member) EnsureSlot(ctx context.Context, epoch int64, slot string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !slotRE.MatchString(slot) {
		return fmt.Errorf("replica: %q is not a slot name of ExponetDB", slot)
	}
	rec, err := m.readEpoch()
	if err != nil {
		return err
	}
	if rec.Epoch > epoch {
		return ErrSuperseded
	}
	c, err := m.ready(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	return c.Exec(ctx, `SELECT pg_catalog.pg_create_physical_replication_slot($1, true)
		WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_replication_slots WHERE slot_name = $1)`, slot)
}

// Follow makes a fenced or standing-by server follow the new primary, and
// returns once it streams the new timeline.
func (m *Member) Follow(ctx context.Context, epoch int64, up Upstream, p Promotion) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.known(epoch, actionFollow); err != nil {
		return err
	}
	content, err := up.render()
	if err != nil {
		return err
	}
	c, err := m.ready(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	s, err := readState(ctx, c)
	if err != nil {
		return err
	}
	switch {
	case !s.InRecovery:
		return ErrWritable
	case s.Timeline > p.Timeline || s.Timeline < p.ParentTimeline:
		return ErrOtherHistory
	case s.Timeline == p.ParentTimeline && s.LSN > p.SwitchLSN:
		return fmt.Errorf("%w: it is at %s, the new timeline began at %s", ErrDiverged, s.LSN, p.SwitchLSN)
	}
	if err := m.enter(epoch, actionFollow); err != nil {
		return err
	}
	if err := m.writeConnection(content); err != nil {
		return err
	}
	// The slots this server kept as a primary have no reader any more and
	// would hold its WAL for ever.
	if err := c.Exec(ctx, `SELECT pg_catalog.pg_drop_replication_slot(slot_name) FROM pg_catalog.pg_replication_slots
		WHERE slot_type = 'physical' AND NOT active AND pg_catalog.starts_with(slot_name, $1)`, SlotPrefix); err != nil {
		return err
	}
	if err := c.Exec(ctx, `SELECT pg_catalog.pg_reload_conf()`); err != nil {
		return err
	}
	for {
		rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_stat_wal_receiver
			WHERE status = 'streaming' AND received_tli = $1::int4 AND slot_name = $2`, strconv.FormatInt(p.Timeline, 10), up.Slot)
		if err != nil {
			return err
		}
		if rows.Each()[0].Int("n") == 1 {
			return nil
		}
		if err := pause(ctx); err != nil {
			return fmt.Errorf("replica: the server does not stream from the new primary: %w", err)
		}
	}
}

func (m *Member) writeConnection(content []byte) error {
	data, err := fsafe.OpenDir(m.DataDirectory)
	if err != nil {
		return err
	}
	o, err := data.Owner()
	_ = data.Close()
	if err != nil {
		return err
	}
	path, name, err := fsafe.Split(m.ConnectionFile)
	if err != nil {
		return err
	}
	dir, err := fsafe.OpenDir(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Install(name, content, fsafe.Owner{UID: o.UID, GID: o.GID, Mode: 0o600})
}
