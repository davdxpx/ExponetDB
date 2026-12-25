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
//     hand. The file is durable before the end of the primary's history is
//     reported, and so before anybody else is promoted. One thing would
//     end that state again, a recovery target in the configuration; a server
//     that has one is refused, and never started as a standby.
//   - Every step carries the epoch of its switchover. A member keeps the
//     highest epoch it acted on, durably, and refuses a step of a lower one, so
//     a step that arrives late (a delayed or repeated job) does nothing.
//
// Every step may be repeated: it reads the server's state first and reports
// what is true, whether this call or an earlier one made it so. Nothing here
// decides that a switchover should happen; the caller does, from a plan.
package replica

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

var (
	// ErrSuperseded: the member already acted on a later epoch, or did another
	// step in this one that excludes the asked one.
	ErrSuperseded = errors.New("replica: a later switchover step already ran here")
	// ErrNotPrimary: the step needs a primary.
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
	// ErrPromotedItself: the server lost standby.signal though no step promoted
	// it, so it is or would be a primary. No step starts it. A person decides
	// which of the two servers goes on, and builds the other one again.
	ErrPromotedItself = errors.New("replica: the server lost standby.signal, but not by a step, and no step starts it")
	// ErrUnfinished: the primary's own promotion was cut short and has to be
	// repeated before the server can be fenced.
	ErrUnfinished = errors.New("replica: the server's last promotion is not finished")
)

const (
	signalFile = "standby.signal"
	// SlotPrefix starts the name of every replication slot ExponetDB creates.
	SlotPrefix = "exponetdb_"
	pollEvery  = 100 * time.Millisecond
	// steady is how long one WAL receiver has to stream without an end. A
	// connection whose WAL is gone ends at the first message.
	steady = time.Second
	// heldWait is how long Hold waits for a server that may not come up at all.
	heldWait = 10 * time.Second
	// askWait is how long Hold waits for one answer of a server that may hang.
	askWait = 5 * time.Second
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

// Switch is where a timeline ended: the next one left it at LSN.
type Switch struct {
	Timeline int64
	LSN      LSN
}

// Promotion is the start of a new timeline.
type Promotion struct {
	Timeline int64
	// Ancestors are the timelines before it, oldest first. A standby that
	// missed a promotion is still on one of them.
	Ancestors []Switch
	// LSN is a position the new primary had already written on the new
	// timeline: a standby that replayed it does follow.
	LSN LSN
}

// State is what a member is right now.
type State struct {
	Position
	InRecovery bool
}

// Held is what Hold found.
type Held struct {
	State
	// Promoted: the server is no standby any more and may have accepted writes
	// of its own. The old primary must not be released; the switchover can only
	// go forward. The rest may be empty then.
	Promoted bool
	// Down: the server was not promoted and did not accept connections in time,
	// because it is broken or still replays much WAL. Its position is not known.
	Down bool
	// Unchecked, only with Down: the settings of the next start could not be
	// read, so the server was not started. A line that PostgreSQL refuses may hide
	// a recovery target, which would make it a primary by itself after a later
	// start. The fenced primary must not be released on this answer: correct the
	// files ("postgres -C recovery_target" on the host says what is wrong) and
	// repeat Hold.
	Unchecked bool
}

// Server starts and stops the PostgreSQL service of a member.
type Server interface {
	// Start returns once the service was started; it need not accept
	// connections yet. Starting a running server is no error.
	Start(ctx context.Context) error
	// Stop is a fast shutdown. Stopping a stopped server is no error. It returns
	// nil only when no server runs on the data directory, however it was started.
	Stop(ctx context.Context) error
	// Setting returns the value the next start would use, with every
	// configuration file and command-line option of the service, whether or not
	// the server runs (postgres -C). Nothing but the line's end is cut off. The
	// fence rests on it: an option of the service that is left out here is not
	// checked.
	Setting(ctx context.Context, name string) (string, error)
}

// Member is one PostgreSQL server of a replicated cluster, on its own host.
type Member struct {
	DataDirectory string
	// ConnectionFile is ExponetDB's own configuration file for the upstream
	// connection, included by the server's configuration.
	ConnectionFile string
	// EpochFile keeps the highest epoch the member acted on, its part in it and
	// the timeline it belongs to, outside the data
	// directory: a copy of the data directory never carries it along.
	EpochFile string
	Server    Server
	Connect   func(ctx context.Context) (*pgwire.Conn, error)
	// removed says of a temporary copy whether it was removed. nil for a server of
	// its own.
	removed func() (bool, error)
}

// ----- reading -----

// The timeline of a primary is the one it writes on, that of a standby what
// its control file names. The names of the WAL files prove neither: a promotion
// that was cut short leaves files of a timeline that never began.
const stateSQL = `SELECT pg_catalog.pg_is_in_recovery() AS recovery,
	(SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS id,
	CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_last_wal_replay_lsn()
		ELSE pg_catalog.pg_current_wal_flush_lsn() END::text AS lsn,
	CASE WHEN pg_catalog.pg_is_in_recovery() THEN NULL
		ELSE substr(pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn()), 1, 8) END AS writes,
	GREATEST((SELECT timeline_id FROM pg_catalog.pg_control_checkpoint()),
		(SELECT min_recovery_end_timeline FROM pg_catalog.pg_control_recovery())) AS follows,
	(SELECT received_tli FROM pg_catalog.pg_stat_wal_receiver
		WHERE GREATEST(flushed_lsn, written_lsn) > receive_start_lsn) AS receives`

// readState reads the member's role and position. The timeline of a standby is
// what it seems to be: the control file can name an earlier one, and the
// receiver names the one it asks for, which the primary may refuse. WAL that
// arrived makes that unlikely, not impossible. A step that depends on the
// timeline of a standby uses nameTimeline.
func readState(ctx context.Context, c *pgwire.Conn) (State, error) {
	s, receives, err := readControl(ctx, c)
	if s.InRecovery {
		s.Timeline = max(s.Timeline, receives)
	}
	return s, err
}

func readControl(ctx context.Context, c *pgwire.Conn) (s State, receives int64, err error) {
	rows, err := c.Query(ctx, stateSQL)
	if err != nil {
		return State{}, 0, err
	}
	if len(rows.Each()) != 1 {
		return State{}, 0, errors.New("replica: the server's state cannot be read")
	}
	r := rows.Each()[0]
	s = State{InRecovery: r.Bool("recovery")}
	s.SystemIdentifier = r.Text("id")
	if w := r.TextOrNil("writes"); w != nil {
		if s.Timeline, err = strconv.ParseInt(*w, 16, 64); err != nil {
			return State{}, 0, errors.New("replica: the timeline cannot be read")
		}
	} else {
		s.Timeline = r.Int("follows")
	}
	if s.LSN, err = ParseLSN(r.Text("lsn")); err != nil {
		return State{}, 0, err
	}
	if !r.Null("receives") {
		receives = r.Int("receives")
	}
	return s, receives, nil
}

// nameTimeline reads the state of a standby with the timeline it replays now.
// A restart point writes the timeline of the last checkpoint it replayed to the
// control file; a second one, which has nothing left to do, that of the last
// record. While replay goes on the name may be of a moment before. The position
// is from before the restart points, so it never lies past the end of the
// timeline named with it because replay went on in between.
func nameTimeline(ctx context.Context, c *pgwire.Conn) (State, error) {
	before, _, err := readControl(ctx, c)
	if err != nil {
		return State{}, err
	}
	for range 2 {
		if err := c.Exec(ctx, `CHECKPOINT`); err != nil {
			return State{}, err
		}
	}
	s, _, err := readControl(ctx, c)
	if s.InRecovery {
		s.LSN = before.LSN
	}
	return s, err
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

// outOfTime reports whether err came because the step's time ended. That can
// also end a query, whose own error may come a moment before the context's.
func outOfTime(ctx context.Context, err error) bool {
	return ctx.Err() != nil || errors.Is(err, os.ErrDeadlineExceeded)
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
	unlock, err := m.lock(ctx)
	if err != nil {
		return Position{}, err
	}
	defer unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return Position{}, err
	}
	fence := actionFence
	if rec.Action == actionFenced {
		fence = actionFenced
	}
	if !rec.admits(epoch, fence) {
		return Position{}, ErrSuperseded
	}
	// Only a primary is fenced. A server that was already being fenced, in this
	// epoch or an earlier one, may be read-only or down by now.
	begun := rec.Action == actionFence || rec.Action == actionFenced
	c, err := m.Connect(ctx)
	if err != nil && !begun {
		return Position{}, err
	}
	writable := false
	if err == nil {
		defer c.Close()
		s, err := readState(ctx, c)
		if err != nil && !begun {
			return Position{}, err
		}
		if err == nil && s.InRecovery && !begun {
			return Position{}, ErrNotPrimary
		}
		if writable = err == nil && !s.InRecovery; writable {
			if err := m.checkConfiguration(ctx, c); err != nil {
				return Position{}, err
			}
			if err := checkFinished(ctx, c, s.Timeline); err != nil {
				return Position{}, err
			}
		}
	}
	// It must not turn to the server it followed in an earlier role.
	if err := m.writeConnection(noUpstream("latest")); err != nil {
		return Position{}, err
	}
	if writable {
		if err := m.checkIncluded(ctx, c); err != nil {
			return Position{}, err
		}
	}
	if err := m.enter(epoch, fence); err != nil {
		return Position{}, err
	}
	fenced, err := m.intoRecovery(ctx, fence == actionFence, func() error { return m.enter(epoch, actionFenced) })
	if err != nil {
		return Position{}, err
	}
	defer fenced.Close()
	// Also what changed while the server was down: no end is reported for a
	// server that could end its recovery by itself.
	if err := m.checkConfiguration(ctx, fenced); err != nil {
		return Position{}, err
	}
	if err := m.checkIncluded(ctx, fenced); err != nil {
		return Position{}, err
	}
	end, err := endOfHistory(ctx, fenced)
	if err != nil {
		return Position{}, err
	}
	return end, m.enterOn(epoch, actionFenced, end.Timeline)
}

// checkFinished refuses a primary beside the history of a later timeline: a
// promotion that was cut short left it. Started as a standby, the server would
// look for its WAL on that timeline.
func checkFinished(ctx context.Context, c *pgwire.Conn, timeline int64) error {
	rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_ls_waldir()
		WHERE name ~ '^[0-9A-F]{8}[.]history$' AND substr(name, 1, 8) COLLATE "C" > $1`, fmt.Sprintf("%08X", timeline))
	if err != nil {
		return err
	}
	if rows.Each()[0].Int("n") != 0 {
		return ErrUnfinished
	}
	return nil
}

// intoRecovery restarts a primary as a standby. The signal is written between a
// clean stop and the start: a server that crashed instead first recovers as the
// primary it still is. As a standby without a primary it might wait for ever
// for the end of a transaction that was open in the crash. recovers allows that
// start; signaled runs once the signal is durable.
func (m *Member) intoRecovery(ctx context.Context, recovers bool, signaled func() error) (*pgwire.Conn, error) {
	for {
		signal, err := m.hasSignal()
		if err != nil {
			return nil, err
		}
		// A server that cannot be asked is stopped too: only one seen in
		// recovery is known to refuse writes.
		s, err := m.Inspect(ctx)
		if err != nil || !s.InRecovery {
			if err := m.Server.Stop(ctx); err != nil {
				return nil, fmt.Errorf("replica: stop the primary: %w", err)
			}
			if !signal {
				clean, err := m.shutDownCleanly()
				if err != nil {
					return nil, err
				}
				if !clean {
					if !recovers {
						return nil, ErrPromotedItself
					}
					c, err := m.startAny(ctx)
					if err != nil {
						return nil, err
					}
					_ = c.Close()
					continue
				}
			}
		}
		if !signal {
			if err := m.writeSignal(); err != nil {
				return nil, err
			}
		}
		if err := signaled(); err != nil {
			return nil, err
		}
		return m.start(ctx)
	}
}

// errUnread: the configuration of a server that would start as a standby cannot
// be read, so the server was not started.
var errUnread = errors.New("replica: the server's configuration cannot be read")

// errDown: the server cannot be started or does not accept connections. Where it
// would come up as a standby, its recovery targets were checked.
var errDown = errors.New("replica: the server does not come up")

// start starts a standby and waits until it accepts connections. Without the
// signal it might come up as a primary, and with a recovery target it could end
// its recovery before anybody asks it: neither is started.
func (m *Member) start(ctx context.Context) (*pgwire.Conn, error) {
	signal, err := m.hasSignal()
	if err != nil {
		return nil, err
	}
	if !signal {
		return nil, ErrPromotedItself
	}
	if err := m.checkNextStart(ctx); err != nil {
		return nil, err
	}
	return m.launch(ctx)
}

// checkNextStart refuses a standby that its next start would give a recovery
// target.
func (m *Member) checkNextStart(ctx context.Context) error {
	for _, name := range recoveryTargets {
		v, err := m.Server.Setting(ctx, name)
		if err != nil {
			// The reason may quote a value of the configuration.
			return fmt.Errorf("%w (postgres -C %s on the host says why)", errUnread, name)
		}
		if v != "" {
			return fmt.Errorf("%w: %s: %s", ErrConfiguration, name, targetSet)
		}
	}
	return nil
}

// startAny also starts a server without the signal. Only for one that nobody
// was promoted in place of: a primary whose fence has not written the signal,
// and a server whose own promotion was asked for.
func (m *Member) startAny(ctx context.Context) (*pgwire.Conn, error) {
	signal, err := m.hasSignal()
	if err != nil {
		return nil, err
	}
	if signal {
		return m.start(ctx)
	}
	return m.launch(ctx)
}

func (m *Member) launch(ctx context.Context) (*pgwire.Conn, error) {
	if err := m.Server.Start(ctx); err != nil {
		return nil, fmt.Errorf("%w: %w", errDown, err)
	}
	c, err := m.ready(ctx)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errDown, err)
	}
	return c, nil
}

// standing connects to the server, and starts it first when it can only come up
// as a standby: a step that was cut short may have left it stopped. A server
// without the signal is never started here, it might accept writes.
func (m *Member) standing(ctx context.Context) (*pgwire.Conn, error) {
	signal, err := m.hasSignal()
	if err != nil {
		return nil, err
	}
	if signal {
		return m.start(ctx)
	}
	return m.ready(ctx)
}

func (m *Member) hasSignal() (bool, error) {
	dir, err := fsafe.OpenDir(m.DataDirectory)
	if err != nil {
		return false, err
	}
	defer dir.Close()
	info, err := dir.Lstat(signalFile)
	return err == nil && info.Kind != fsafe.KindNone, err
}

// shutDownCleanly reads from the control file of a stopped server whether it
// ended with a shutdown checkpoint. The state is the fifth 32-bit word, after
// the system identifier and the two versions.
func (m *Member) shutDownCleanly() (bool, error) {
	data, err := fsafe.OpenDir(m.DataDirectory)
	if err != nil {
		return false, err
	}
	defer data.Close()
	control, err := readControlFile(data)
	if err != nil {
		return false, err
	}
	const shutDown, shutDownInRecovery = 1, 2
	state := binary.NativeEndian.Uint32(control[16:20])
	return state == shutDown || state == shutDownInRecovery, nil
}

// readControlFile reads the start of a data directory's control file: the
// system identifier (64 bits), two versions and the state (32 bits each).
func readControlFile(data *fsafe.Dir) ([]byte, error) {
	global, err := data.OpenDir("global")
	if err != nil {
		return nil, err
	}
	defer global.Close()
	control, _, err := global.ReadFile("pg_control", 1<<16)
	if err != nil {
		return nil, err
	}
	if len(control) < 20 {
		return nil, errors.New("replica: the control file cannot be read")
	}
	return control, nil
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
	return installSignal(dir)
}

func installSignal(dir *fsafe.Dir) error {
	o, err := dir.Owner()
	if err != nil {
		return err
	}
	return dir.Install(signalFile, nil, fsafe.Owner{UID: o.UID, GID: o.GID, Mode: 0o600})
}

// ----- promote -----

// NoFollower is the slot of a promotion after which no standby follows.
const NoFollower = "-"

// Promote makes the standby the primary, once it has replayed everything up to
// the fenced primary's end. This is the point of no return of a switchover.
// Without that proof it is not promoted (ErrBehind), and nothing changed.
//
// slot is the one the old primary will read through. It exists before the
// promotion, so the new primary keeps the WAL the old one needs from its first
// moment on. When nobody will follow, NoFollower says so.
//
// To give a switchover up, the fenced server itself is promoted: Hold first
// proves in a later epoch that the standby was not and will not be promoted,
// Fence in that epoch reports the end, and Promote in the next one releases it.
func (m *Member) Promote(ctx context.Context, epoch int64, end Position, slot string) (Promotion, error) {
	unlock, err := m.lock(ctx)
	if err != nil {
		return Promotion{}, err
	}
	defer unlock()
	if slot != NoFollower && !slotRE.MatchString(slot) {
		return Promotion{}, fmt.Errorf("replica: %q is not a slot name of ExponetDB", slot)
	}
	rec, err := m.readEpoch()
	if err != nil {
		return Promotion{}, err
	}
	if !rec.admits(epoch, actionPromote) {
		return Promotion{}, ErrSuperseded
	}
	// An order with the end of an earlier switchover: this member has followed
	// somebody since, who writes. The record knows it before anything of that
	// timeline arrives; PostgreSQL may not know it yet after a crash.
	if rec.Timeline > end.Timeline {
		return Promotion{}, ErrOtherHistory
	}
	connect, step := m.standing, actionPromote
	switch rec.Action {
	case actionPromote, actionHoldAsked:
		// Its promotion may have ended in a crash: down, and without the signal.
		// The other server was fenced before that was asked for, and is released
		// only when Hold found this one not promoted. A forced takeover breaks
		// that reasoning and has to replace this record first (ADR-0043 §6).
		connect = m.startAny
	case actionRepromote:
		connect, step = m.startAny, actionRepromote
	}
	c, err := connect(ctx)
	if err != nil {
		return Promotion{}, err
	}
	defer func() { _ = c.Close() }()
	s, err := readState(ctx, c)
	if err != nil {
		return Promotion{}, err
	}
	if s.SystemIdentifier != end.SystemIdentifier {
		return Promotion{}, ErrOtherHistory
	}
	if !s.InRecovery && s.Timeline == end.Timeline && s.LSN >= end.LSN &&
		(rec.Action == actionPromote || rec.Action == actionRepromote || rec.Action == actionHoldAsked) {
		// PostgreSQL crashed inside the promotion and came back as a primary
		// without a new timeline. It has everything, but an unfinished timeline
		// may lie beside it. Take it back into recovery on its own timeline and
		// promote it properly; what it wrote meanwhile stays.
		// From here on the server may be in recovery again and still have
		// accepted writes: the record says so before anything else does.
		if err := m.checkConfiguration(ctx, c); err != nil {
			return Promotion{}, err
		}
		step = actionRepromote
		if err := m.enter(epoch, step); err != nil {
			return Promotion{}, err
		}
		if err := m.writeConnection(noUpstream("current")); err != nil {
			return Promotion{}, err
		}
		again, err := m.intoRecovery(ctx, true, func() error { return nil })
		if err != nil {
			return Promotion{}, err
		}
		_ = c.Close()
		c = again
		if _, err := endOfHistory(ctx, c); err != nil {
			return Promotion{}, err
		}
		if s, err = readState(ctx, c); err != nil {
			return Promotion{}, err
		}
	}
	if !s.InRecovery {
		return m.accept(ctx, c, epoch, end, step, slot)
	}
	if err := m.checkConfiguration(ctx, c); err != nil {
		return Promotion{}, err
	}
	if err := m.checkIncluded(ctx, c); err != nil {
		return Promotion{}, err
	}
	last := s.LSN
	late := func(err error) error {
		if !outOfTime(ctx, err) {
			return err
		}
		return fmt.Errorf("%w: it is at %s, the end is %s", ErrBehind, last, end.LSN)
	}
	for s.LSN < end.LSN || s.Timeline != end.Timeline {
		if s.LSN >= end.LSN || s.Timeline > end.Timeline {
			// The timeline is not named yet, or only asked for.
			if s, err = nameTimeline(ctx, c); err != nil {
				return Promotion{}, late(err)
			}
			if !s.InRecovery {
				// An earlier attempt was still being carried out.
				return m.accept(ctx, c, epoch, end, step, slot)
			}
			if s.Timeline > end.Timeline {
				return Promotion{}, ErrOtherHistory
			}
			if s.LSN >= end.LSN && s.Timeline == end.Timeline {
				break
			}
		}
		if err := pause(ctx); err != nil {
			return Promotion{}, late(err)
		}
		if s, err = readState(ctx, c); err != nil {
			return Promotion{}, late(err)
		}
		if !s.InRecovery {
			return m.accept(ctx, c, epoch, end, step, slot)
		}
		last = s.LSN
	}
	if err := m.enter(epoch, step); err != nil {
		return Promotion{}, err
	}
	if err := ensureSlot(ctx, c, slot); err != nil {
		return Promotion{}, err
	}
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_promote(true, 50) AS done`)
	if err != nil {
		return Promotion{}, err
	}
	if len(rows.Each()) != 1 || !rows.Each()[0].Bool("done") {
		return Promotion{}, errors.New("replica: the promotion did not finish in time")
	}
	return m.promoted(ctx, c, epoch, end, step)
}

// accept takes a server that is a primary already as the result of the step,
// also after a promotion that this package did not make: from here on it counts.
func (m *Member) accept(ctx context.Context, c *pgwire.Conn, epoch int64, end Position, step action, slot string) (Promotion, error) {
	p, err := m.promoted(ctx, c, epoch, end, step)
	if err != nil {
		return Promotion{}, err
	}
	if step == actionPromote {
		if err := m.enter(epoch, step); err != nil {
			return Promotion{}, err
		}
	}
	// The order may be a late one, and the slot dropped since. Nobody would read
	// it any more, and it would hold WAL for ever.
	if closed, err := m.closed(slotsSuffix); err != nil {
		return Promotion{}, err
	} else if closed >= epoch {
		return Promotion{}, ErrSuperseded
	}
	return p, ensureSlot(ctx, c, slot)
}

// promoted reads the promotion and closes a second one.
func (m *Member) promoted(ctx context.Context, c *pgwire.Conn, epoch int64, end Position, step action) (Promotion, error) {
	p, err := readPromotion(ctx, c, end)
	if err == nil && step == actionRepromote {
		err = m.enter(epoch, actionPromote)
	}
	return p, err
}

// readPromotion reads from the server's own timeline history how it became the
// primary, and accepts it only as the continuation of end.
func readPromotion(ctx context.Context, c *pgwire.Conn, end Position) (Promotion, error) {
	s, err := readState(ctx, c)
	if err != nil {
		return Promotion{}, err
	}
	if s.InRecovery {
		return Promotion{}, errors.New("replica: the server is still a standby")
	}
	p, err := readHistory(ctx, c, s)
	if err != nil {
		return Promotion{}, err
	}
	n := len(p.Ancestors)
	if n == 0 || p.Ancestors[n-1].Timeline != end.Timeline || p.Ancestors[n-1].LSN < end.LSN {
		return Promotion{}, ErrOtherHistory
	}
	return p, nil
}

// readHistory reads how the timeline of a server came about.
func readHistory(ctx context.Context, c *pgwire.Conn, s State) (Promotion, error) {
	p := Promotion{Timeline: s.Timeline, LSN: s.LSN}
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_read_file('pg_wal/' || $1 || '.history', 0, 1048576, true) AS h`,
		fmt.Sprintf("%08X", s.Timeline))
	if err != nil {
		return Promotion{}, err
	}
	if h := rows.Each()[0].TextOrNil("h"); h != nil {
		p.Ancestors, err = parseHistory(*h)
	}
	return p, err
}

// parseHistory reads a timeline history file, oldest timeline first.
func parseHistory(history string) ([]Switch, error) {
	var out []Switch
	for _, line := range strings.Split(history, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 || strings.HasPrefix(f[0], "#") {
			continue
		}
		bad := errors.New("replica: the timeline history cannot be read")
		if len(f) < 2 {
			return nil, bad
		}
		tl, err := strconv.ParseInt(f[0], 10, 64)
		if err != nil || len(out) > 0 && tl <= out[len(out)-1].Timeline {
			return nil, bad
		}
		at, err := ParseLSN(f[1])
		if err != nil {
			return nil, err
		}
		out = append(out, Switch{Timeline: tl, LSN: at})
	}
	return out, nil
}

// ----- hold -----

// Hold makes sure that no earlier step promotes this standby any more, and
// reports what the server is. Promoted means it is too late: the switchover can
// only go forward, with Promote in a later epoch.
//
// A standby that does not start any more is held too, or the fenced primary
// could never be released: PostgreSQL removes the signal before a promoted
// server accepts writes, so with the signal it was not promoted. Its slot then
// stays until the next Hold or Follow that reaches it. The caller's deadline has
// to leave heldWait after the stop.
//
// A held standby gets no more WAL until Follow, unless somebody set a connection
// outside ExponetDB's file.
//
// Every Hold restarts a server that has the signal: a promotion that somebody
// asked for, and a setting that only the running server still has, cannot be
// seen otherwise.
//
// A standby with a recovery target is not held (ErrConfiguration, with the
// setting's name): it could end its recovery later. The way on is to remove the
// setting and repeat Hold in the same epoch.
func (m *Member) Hold(ctx context.Context, epoch int64) (Held, error) {
	unlock, err := m.lock(ctx)
	if err != nil {
		return Held{}, err
	}
	defer unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return Held{}, err
	}
	asked := rec.Action == actionPromote || rec.Action == actionHoldAsked
	hold := actionHold
	if asked {
		hold = actionHoldAsked
	}
	if !rec.admits(epoch, hold) {
		return Held{}, ErrSuperseded
	}
	if rec.Action == actionRepromote {
		// In recovery or not, it accepted writes the fenced server never had.
		// The record stays, so that every later step knows.
		return Held{Promoted: true}, nil
	}
	if err := m.enter(epoch, hold); err != nil {
		return Held{}, err
	}
	// The fenced primary goes on, on a new timeline. This server must not get
	// there by itself, unrecorded: only Follow connects it again.
	if err := m.writeConnection(noUpstream("latest")); err != nil {
		return Held{}, err
	}
	// A promotion may have been asked for and still be under way, by a step or by
	// a person, and the server may run with settings its files no longer have.
	// A stop ends both. Without the signal a promotion was carried out, and a
	// stop would only set back a crash recovery.
	signal, err := m.hasSignal()
	if err != nil {
		return Held{}, err
	}
	if s, err := m.ask(ctx); signal && (err != nil || s.InRecovery) {
		if err := m.Server.Stop(ctx); err != nil {
			return Held{}, fmt.Errorf("replica: stop the standby: %w", err)
		}
		if signal, err = m.hasSignal(); err != nil {
			return Held{}, err
		}
		if !signal && !asked {
			return Held{}, ErrPromotedItself
		}
		if signal && asked {
			// The promotion was not carried out, and never will be.
			if err := m.enter(epoch, actionHold); err != nil {
				return Held{}, err
			}
			asked = false
		}
	}
	connect := m.standing
	if asked {
		connect = m.startAny
	}
	wait, cancel := context.WithTimeout(ctx, heldWait)
	defer cancel()
	c, err := connect(wait)
	if err != nil {
		// Also when the service manager reports the failed start.
		signal, serr := m.hasSignal()
		if serr != nil || ctx.Err() != nil || errors.Is(err, ErrConfiguration) {
			return Held{}, err
		}
		if signal {
			return Held{Down: true, Unchecked: !errors.Is(err, errDown)}, nil
		}
		if c, err = m.ready(ctx); err != nil {
			if !asked {
				err = fmt.Errorf("%w: %w", ErrPromotedItself, err)
			}
			return Held{}, err
		}
	}
	defer c.Close()
	s, err := m.settled(ctx, c)
	if err != nil {
		return Held{}, err
	}
	if !s.InRecovery {
		return Held{State: s, Promoted: true}, nil
	}
	if err := checkTargets(ctx, c); err != nil {
		return Held{}, err
	}
	// The slot of the promotion that does not happen.
	return Held{State: s}, dropSlots(ctx, c, "")
}

// ask is Inspect for a server that may hang.
func (m *Member) ask(ctx context.Context) (State, error) {
	ctx, cancel := context.WithTimeout(ctx, askWait)
	defer cancel()
	return m.Inspect(ctx)
}

// settled reads what the server is once that is final. PostgreSQL removes the
// signal some time before a promoted server leaves recovery: in recovery and
// without the signal it is about to accept writes, now or at its next start.
// Once it was seen so, the end of the time says that, wherever it comes.
func (m *Member) settled(ctx context.Context, c *pgwire.Conn) (State, error) {
	late := func(err error) error {
		return fmt.Errorf("replica: the server is in recovery without %s and can become a primary; if no promotion is under way, build the standby again: %w", signalFile, err)
	}
	for seen := false; ; seen = true {
		s, err := readState(ctx, c)
		if err != nil && seen && outOfTime(ctx, err) {
			return State{}, late(err)
		}
		if err != nil || !s.InRecovery {
			return s, err
		}
		signal, err := m.hasSignal()
		if err != nil || signal {
			return s, err
		}
		if err := pause(ctx); err != nil {
			return State{}, late(err)
		}
	}
}

// ----- slots and follow -----

// EnsureSlot creates the physical replication slot a standby reads through,
// with its WAL reserved from now on, on a primary. It serves a standby that is
// created or rebuilt; a switchover makes its slot in Promote.
func (m *Member) EnsureSlot(ctx context.Context, epoch int64, slot string) error {
	unlock, err := m.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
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
	if closed, err := m.closed(slotsSuffix); err != nil {
		return err
	} else if closed >= epoch {
		return ErrSuperseded
	}
	c, err := m.standing(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	// A late order must not leave a slot on a standby: nobody would drop it.
	if s, err := readState(ctx, c); err != nil {
		return err
	} else if s.InRecovery {
		return ErrNotPrimary
	}
	return ensureSlot(ctx, c, slot)
}

// ensureSlot returns once the slot exists and keeps WAL. A slot that lost its
// WAL (max_slot_wal_keep_size) never works again and is replaced; whether its
// reader still gets everything it needs shows when it follows.
func ensureSlot(ctx context.Context, c *pgwire.Conn, slot string) error {
	if slot == NoFollower {
		return nil
	}
	rows, err := c.Query(ctx, `SELECT slot_type = 'physical' AS physical,
		(restart_lsn IS NOT NULL AND wal_status IS DISTINCT FROM 'lost') AS usable
		FROM pg_catalog.pg_replication_slots WHERE slot_name = $1`, slot)
	if err != nil {
		return err
	}
	if len(rows.Each()) == 1 {
		r := rows.Each()[0]
		if !r.Bool("physical") {
			return fmt.Errorf("replica: the slot %s is not a physical one", slot)
		}
		if r.Bool("usable") {
			return nil
		}
		if err := c.Exec(ctx, `SELECT pg_catalog.pg_drop_replication_slot($1)`, slot); err != nil {
			return err
		}
	}
	return c.Exec(ctx, `SELECT pg_catalog.pg_create_physical_replication_slot($1, true)`, slot)
}

// dropSlots removes every slot of ExponetDB on a server that is a standby now:
// nobody reads through them any more, and they would hold its WAL for ever. A
// sender whose reader is gone keeps its slot until wal_sender_timeout; it is
// ended. With only, it is that one slot of ExponetDB.
func dropSlots(ctx context.Context, c *pgwire.Conn, only string) error {
	const own = ` FROM pg_catalog.pg_replication_slots WHERE slot_type = 'physical'
		AND pg_catalog.starts_with(slot_name, $1) AND ($2 = '' OR slot_name = $2)`
	for {
		if err := c.Exec(ctx, `SELECT pg_catalog.pg_drop_replication_slot(slot_name)`+own+` AND NOT active`, SlotPrefix, only); err != nil {
			var pe *pgwire.Error
			// 55006: a reader took the slot in between.
			if !errors.As(err, &pe) || pe.Code != "55006" {
				return err
			}
		}
		rows, err := c.Query(ctx, `SELECT count(pg_catalog.pg_terminate_backend(active_pid)) AS ended, count(*) AS n`+own, SlotPrefix, only)
		if err != nil {
			return err
		}
		if rows.Each()[0].Int("n") == 0 {
			return nil
		}
		if err := pause(ctx); err != nil {
			return fmt.Errorf("replica: a replication slot of the earlier role is still in use: %w", err)
		}
	}
}

// Follow makes a fenced or standing-by server follow the new primary. It
// returns once the server has replayed what the new primary wrote after its
// promotion and a connection made by this step streams steadily. When nobody
// writes and the position is exactly the end of a WAL segment, the first
// message is a keepalive: the deadline has to leave half of
// wal_receiver_timeout (30 s by default) for it.
func (m *Member) Follow(ctx context.Context, epoch int64, up Upstream, p Promotion) error {
	unlock, err := m.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	begun, err := m.known(epoch, actionFollow)
	if err != nil {
		return err
	}
	content, err := up.render()
	if err != nil {
		return err
	}
	if err := m.placeFinished(epoch); err != nil {
		return err
	}
	if err := m.openWith(ctx, epoch, content, p.Timeline); err != nil {
		return err
	}
	c, err := m.standing(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = c.Close() }()
	// Without the signal its next start would make it a primary.
	s, err := m.settled(ctx, c)
	if err != nil {
		return err
	}
	if s.InRecovery {
		if s, err = nameTimeline(ctx, c); err != nil {
			return err
		}
	}
	if !s.InRecovery {
		return ErrWritable
	}
	before := p.Ancestors
	if s.Timeline != p.Timeline {
		i := slices.IndexFunc(p.Ancestors, func(a Switch) bool { return a.Timeline == s.Timeline })
		if i < 0 {
			return ErrOtherHistory
		}
		if at := p.Ancestors[i].LSN; s.LSN > at {
			return fmt.Errorf("%w: it is at %s, its timeline ended at %s", ErrDiverged, s.LSN, at)
		}
		before = p.Ancestors[:i]
	}
	// Two servers that were each promoted by hand can give one number to two
	// timelines, and PostgreSQL does not notice: the ways there have to agree.
	// Promotions at the very same position cannot be told apart.
	if own, err := readHistory(ctx, c, s); err != nil {
		return err
	} else if !slices.Equal(own.Ancestors, before) {
		return ErrOtherHistory
	}
	if err := m.checkConfiguration(ctx, c); err != nil {
		return err
	}
	if err := m.enterOn(epoch, actionFollow, p.Timeline); err != nil {
		return err
	}
	rows, err := c.Query(ctx, `SELECT pg_catalog.current_setting('recovery_target_timeline') = 'latest' AS latest,
		COALESCE((SELECT received_tli FROM pg_catalog.pg_stat_wal_receiver WHERE status = 'streaming'), 0) AS receives`)
	if err != nil {
		return err
	}
	// Only a start changes the timeline a server follows when it was started to
	// stay on its own, or when an attempt that broke off left it looking for one
	// that never began.
	receives := rows.Each()[0].Int("receives")
	onItsWay := receives == p.Timeline || slices.ContainsFunc(p.Ancestors, func(a Switch) bool { return a.Timeline == receives && s.LSN < a.LSN })
	restart := !rows.Each()[0].Bool("latest") || begun && !onItsWay
	// Only a connection made now proves anything: an old one may have been
	// silent for a while, and everything up to p.LSN replayed long ago.
	if err := m.disconnect(ctx, c); err != nil {
		return err
	}
	if err := m.writeConnection(content); err != nil {
		return err
	}
	if err := dropSlots(ctx, c, ""); err != nil {
		return err
	}
	if !restart {
		if err := c.Exec(ctx, `SELECT pg_catalog.pg_reload_conf()`); err != nil {
			return err
		}
	} else {
		if err := m.Server.Stop(ctx); err != nil {
			return fmt.Errorf("replica: stop the standby: %w", err)
		}
		again, err := m.start(ctx)
		if err != nil {
			return err
		}
		_ = c.Close()
		c = again
	}
	var receiver int64
	var since time.Time
	// PostgreSQL shows a receiver as streaming before the primary has answered. Its
	// two times differ only once a message came.
	for {
		rows, err := c.Query(ctx, `SELECT pid FROM pg_catalog.pg_stat_wal_receiver
			WHERE status = 'streaming' AND last_msg_send_time IS DISTINCT FROM last_msg_receipt_time AND received_tli = $1::int4 AND slot_name = $2 AND sender_host = $3 AND sender_port = $4::int4
			AND pg_catalog.pg_last_wal_replay_lsn() >= $5::pg_lsn`,
			strconv.FormatInt(p.Timeline, 10), up.Slot, up.Host, strconv.Itoa(up.Port), p.LSN.String())
		if err != nil {
			return err
		}
		var pid int64
		if len(rows.Each()) == 1 {
			pid = rows.Each()[0].Int("pid")
		}
		if pid == 0 || pid != receiver {
			receiver, since = pid, time.Now()
		} else if time.Since(since) >= steady {
			return nil
		}
		if err := pause(ctx); err != nil {
			return fmt.Errorf("replica: the server does not get the new primary's WAL (its log names the reason): %w", err)
		}
	}
}

// placeFinished refuses to follow with the server that Place was to replace in
// this epoch.
func (m *Member) placeFinished(epoch int64) error {
	rec, err := m.readEpoch()
	if err != nil || rec.Epoch != epoch || rec.Action != actionPlace {
		return err
	}
	path, name, err := fsafe.Split(m.DataDirectory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(path)
	if err != nil {
		return err
	}
	defer parent.Close()
	if placed, err := placedIn(parent, name, epoch); err != nil || placed {
		return err
	}
	return fmt.Errorf("%w: the copy is not in its place yet", ErrNotReplaceable)
}

// openWith gives a standby that does not answer the connection to the primary
// before anybody waits for it. It may need more WAL to accept connections at all,
// when a transaction with many subtransactions was open at its last restart
// point. Whether it can follow is asked once it answers.
//
// The record of a fence or a promotion says what the server may hold, or lets it
// start again, and stays: such a server needs no more WAL than it has.
func (m *Member) openWith(ctx context.Context, epoch int64, connection []byte, timeline int64) error {
	rec, err := m.readEpoch()
	if err != nil {
		return err
	}
	switch rec.Action {
	case actionNone, actionHold, actionFollow, actionPlace:
	default:
		return nil
	}
	signal, err := m.hasSignal()
	if err != nil || !signal {
		return err
	}
	if _, err := m.ask(ctx); err == nil {
		return nil
	}
	// Refused before the record: Hold may still have to be repeated.
	if err := m.checkNextStart(ctx); err != nil {
		return err
	}
	if err := m.enterOn(epoch, actionFollow, timeline); err != nil {
		return err
	}
	return m.giveConnection(ctx, connection)
}

// giveConnection writes the connection file. A server that runs and does not
// answer could never be told to read it: it is stopped before. When the file says
// the same already, the server may only need time, and no stop sets it back.
func (m *Member) giveConnection(ctx context.Context, connection []byte) error {
	path, name, err := fsafe.Split(m.ConnectionFile)
	if err != nil {
		return err
	}
	dir, err := fsafe.OpenDir(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	now, _, err := dir.ReadFile(name, 1<<16)
	if err != nil && !errors.Is(err, fsafe.ErrNotExist) {
		return err
	}
	if err == nil && bytes.Equal(now, connection) {
		return nil
	}
	if _, err := m.ask(ctx); err != nil {
		if err := m.Server.Stop(ctx); err != nil {
			return fmt.Errorf("replica: stop the standby: %w", err)
		}
	}
	return m.writeConnection(connection)
}

// disconnect ends the standby's connection to its primary. PostgreSQL ends a
// WAL receiver only when its settings change.
func (m *Member) disconnect(ctx context.Context, c *pgwire.Conn) error {
	if err := m.writeConnection(noUpstream("latest")); err != nil {
		return err
	}
	if err := m.checkIncluded(ctx, c); err != nil {
		return err
	}
	if err := c.Exec(ctx, `SELECT pg_catalog.pg_reload_conf()`); err != nil {
		return err
	}
	for {
		rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_stat_wal_receiver`)
		if err != nil {
			return err
		}
		if rows.Each()[0].Int("n") == 0 {
			return nil
		}
		if err := pause(ctx); err != nil {
			return fmt.Errorf("replica: the standby's old connection does not end: %w", err)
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
