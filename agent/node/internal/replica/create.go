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
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// Creating a standby, and building one again, are the same steps (ADR-0043 §7),
// each with the epoch of that operation:
//
//  1. EnsureSlot and Source on the primary. The slot has a name that was never
//     used before, which carries the epoch: a standby that is built again goes on
//     reading through its own until it is replaced, and a late DropSlot of an old
//     name never meets a slot in use;
//  2. DiscardCopies on the standby's host, then pg_basebackup with CopyArguments
//     into CopyDirectory, beside the data directory;
//  3. Place: the copy becomes the data directory. One that was there is moved
//     aside, never deleted;
//  4. Follow;
//  5. DropSlot on the primary for the slot of the replaced standby.
//
// DiscardReplaced, with a new Source, is an order of its own that a person gives,
// after a Follow that succeeded.
//
// A standby that is given up is stopped, and DropSlot ends what it left on the
// primary.
//
// The server's configuration lies outside the data directory. A copy brings the
// primary's postgresql.auto.conf along: what is in it applies to the standby too,
// and Follow refuses a connection that is set there.

var (
	// ErrNoCopy: there is no complete base backup of this epoch to place.
	ErrNoCopy = errors.New("replica: there is no complete copy of the primary for this step")
	// ErrNotReplaceable: the data directory cannot be exchanged as it is.
	ErrNotReplaceable = errors.New("replica: the data directory cannot be exchanged")
)

const (
	copySuffix     = ".exponetdb-copy-"
	replacedSuffix = ".exponetdb-old-"
	// removedSuffix: decided, and on its way out.
	removedSuffix = ".exponetdb-removed-"
	// manifestFile is written last and by a rename: a base backup that has it is
	// complete.
	manifestFile = "backup_manifest"
	// labelFile is there until a server first starts on the base backup.
	labelFile = "backup_label"
	// placedFile names, in a data directory, the epoch it was placed in. A copy of
	// a primary brings the primary's along, of an earlier epoch.
	placedFile = "exponetdb.placed"
	// automaticFile holds what ALTER SYSTEM set. It is part of every copy.
	automaticFile = "postgresql.auto.conf"
)

// Source is the primary a standby is copied from.
type Source struct {
	SystemIdentifier string
	Promotion
}

// Source reads what a standby copied from this primary follows. It refuses a
// primary that a plain copy cannot reproduce.
func (m *Member) Source(ctx context.Context) (Source, error) {
	c, err := m.Connect(ctx)
	if err != nil {
		return Source{}, err
	}
	defer c.Close()
	s, err := readState(ctx, c)
	if err != nil {
		return Source{}, err
	}
	if s.InRecovery {
		return Source{}, ErrNotPrimary
	}
	if err := checkFinished(ctx, c, s.Timeline); err != nil {
		return Source{}, err
	}
	if err := checkTablespaces(ctx, c); err != nil {
		return Source{}, err
	}
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_read_file($1, 0, 1048576, true) AS v`, automaticFile)
	if err != nil {
		return Source{}, err
	}
	if v := rows.Each()[0].TextOrNil("v"); v != nil {
		if err := checkAutomatic(*v); err != nil {
			return Source{}, err
		}
	}
	p, err := readHistory(ctx, c, s)
	return Source{SystemIdentifier: s.SystemIdentifier, Promotion: p}, err
}

// checkTablespaces: their directories lie outside the data directory, at paths
// that belong to the primary's host.
func checkTablespaces(ctx context.Context, c *pgwire.Conn) error {
	rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_tablespace WHERE spcname NOT IN ('pg_default', 'pg_global')`)
	if err != nil {
		return err
	}
	if rows.Each()[0].Int("n") != 0 {
		return fmt.Errorf("%w: the primary has tablespaces of its own", ErrConfiguration)
	}
	return nil
}

// checkAutomatic refuses what a copy would bring along and a standby must not
// have. The primary itself ignores all of it.
func checkAutomatic(content string) error {
	for _, line := range strings.Split(content, "\n") {
		name, _, _ := strings.Cut(strings.TrimSpace(line), "=")
		name = strings.ToLower(strings.TrimSpace(name))
		if slices.Contains(recoveryTargets, name) ||
			slices.Contains([]string{"primary_conninfo", "primary_slot_name", "recovery_target_timeline", "hot_standby"}, name) {
			return fmt.Errorf("%w: %s: %s of the primary sets it, and the copy would too", ErrConfiguration, name, automaticFile)
		}
	}
	return nil
}

// CopyDirectory is where the base backup of an epoch is written.
func (m *Member) CopyDirectory(epoch int64) string {
	return m.DataDirectory + copySuffix + strconv.FormatInt(epoch, 10)
}

// CopyArguments are the arguments of pg_basebackup, which runs as the user of
// the standby's server. It syncs the copy before it ends.
func CopyArguments(up Upstream, directory string) ([]string, error) {
	info, err := up.connection()
	if err != nil {
		return nil, err
	}
	if !pathRE.MatchString(directory) {
		return nil, errors.New("replica: the copy's directory is not valid")
	}
	return []string{"--pgdata=" + directory, "--format=plain", "--wal-method=stream", "--slot=" + up.Slot, "--checkpoint=fast",
		"--manifest-checksums=SHA256", "--no-password", "--dbname=" + info}, nil
}

// Place makes the copy of this epoch the data directory and starts the server as
// a standby that already turns to the primary: a copy taken beside a transaction
// with many subtransactions opens only once it got more WAL. Follow then proves
// that it follows. What was in the place has to be empty or a standby of the same
// cluster; the latter stays beside it (DiscardReplaced).
//
// A server that is or may be a primary is never replaced: it can hold the only
// copy of a write. An old primary is fenced first. One that lost its signal but
// not by a step is moved away by a person.
func (m *Member) Place(ctx context.Context, epoch int64, source Source, up Upstream) error {
	unlock, err := m.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	connection, err := up.render()
	if err != nil {
		return err
	}
	rec, err := m.readEpoch()
	if err != nil {
		return err
	}
	if !rec.admits(epoch, actionPlace) {
		return ErrSuperseded
	}
	begun := rec.Epoch == epoch && rec.Action == actionPlace
	switch rec.Action {
	case actionRepromote:
		// In recovery or not, it accepted writes.
		return ErrWritable
	case actionPromote, actionHoldAsked:
		// Only these records let a server that went down in its promotion start
		// again. Promote or Hold first finds out what became of it.
		return ErrUnfinished
	}
	if source.Timeline < 1 || source.Timeline < rec.Timeline {
		return ErrOtherHistory
	}
	if (rec.Action == actionFence || rec.Action == actionFenced) && source.Timeline == rec.Timeline {
		// Nobody was promoted in its place: it is still the one to release.
		return ErrOtherHistory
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
	suffix := strconv.FormatInt(epoch, 10)
	fresh, aside := name+copySuffix+suffix, name+replacedSuffix+suffix

	if placed, err := placedIn(parent, name, epoch); err != nil {
		return err
	} else if begun && placed {
		// Whatever lies beside it: the step ended before its answer.
		if err := parent.Sync(name); err != nil {
			return err
		}
		return m.startPlaced(ctx, epoch, connection)
	}
	// The copy waits under the name the replaced directory gets, so that one
	// exchange settles both. It may have been brought there before.
	waits, err := placedIn(parent, aside, epoch)
	if err != nil {
		return err
	}
	from := fresh
	if waits {
		from = aside
	}
	if err := prepareCopy(parent, from, epoch, source); err != nil {
		return err
	}
	old, err := replaceable(parent, name, source, rec.Action)
	if err != nil {
		return err
	}
	if there, err := parent.Lstat(aside); err != nil {
		return err
	} else if !waits && there.Kind != fsafe.KindNone {
		return fmt.Errorf("%w: something lies at the name it would get", ErrNotReplaceable)
	}
	if old {
		// Asked before the server is stopped. The signal is there, but a server
		// that runs may be a primary all the same.
		if s, err := m.ask(ctx); err == nil && !s.InRecovery {
			return ErrWritable
		}
	}
	if err := m.enterOn(epoch, actionPlace, source.Timeline); err != nil {
		return err
	}
	if old && !waits {
		if err := parent.Move(fresh, aside); err != nil {
			return err
		}
		from = aside
	}
	if err := m.Server.Stop(ctx); err != nil {
		return fmt.Errorf("replica: stop the standby: %w", err)
	}
	// A promotion that was on its way has ended now, one way or the other.
	if again, err := replaceable(parent, name, source, rec.Action); err != nil {
		return err
	} else if again != old {
		return fmt.Errorf("%w: it changed meanwhile", ErrNotReplaceable)
	}
	if old {
		err = parent.Exchange(from, name)
	} else {
		err = parent.Move(from, name)
	}
	if err != nil {
		if placed, perr := placedIn(parent, name, epoch); old && perr == nil && !placed {
			// The old standby is still in its place, and goes on.
			if c, serr := m.start(ctx); serr == nil {
				_ = c.Close()
			}
		}
		return err
	}
	if old {
		// Started between the stop and the exchange, it goes on running under the
		// directory's new name, and no stop of the service would find it there.
		runs, err := serverRunsIn(parent, aside)
		if err != nil {
			return err
		}
		if runs {
			if err := parent.Exchange(aside, name); err != nil {
				return err
			}
			return fmt.Errorf("%w: the server was started meanwhile", ErrNotReplaceable)
		}
	}
	return m.startPlaced(ctx, epoch, connection)
}

// startPlaced starts the server on the placed directory and proves that it is
// that one which answers, and not the old one, started a moment before the
// exchange and seen by nobody.
func (m *Member) startPlaced(ctx context.Context, epoch int64, connection []byte) error {
	if err := m.giveConnection(ctx, connection); err != nil {
		return err
	}
	for again := false; ; again = true {
		c, err := m.start(ctx)
		if err != nil {
			return err
		}
		ours, err := m.runsOnPlaced(ctx, c, epoch)
		if err == nil && ours {
			defer c.Close()
			if err := m.checkConfiguration(ctx, c); err != nil {
				return err
			}
			return m.checkIncluded(ctx, c)
		}
		_ = c.Close()
		if err != nil {
			return err
		}
		if again {
			return fmt.Errorf("%w: another server than the new one answers", ErrNotReplaceable)
		}
		if err := m.Server.Stop(ctx); err != nil {
			return fmt.Errorf("replica: stop the replaced server: %w", err)
		}
	}
}

func (m *Member) runsOnPlaced(ctx context.Context, c *pgwire.Conn, epoch int64) (bool, error) {
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_read_file($1, 0, 64, true) AS v`, placedFile)
	if err != nil {
		return false, err
	}
	v := rows.Each()[0].TextOrNil("v")
	return v != nil && *v == strconv.FormatInt(epoch, 10), nil
}

// placedIn reports whether the directory at name was prepared by Place in the
// epoch.
func placedIn(parent *fsafe.Dir, name string, epoch int64) (bool, error) {
	info, err := parent.Lstat(name)
	if err != nil || info.Kind != fsafe.KindDir {
		return false, err
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return false, err
	}
	defer dir.Close()
	content, _, err := dir.ReadFile(placedFile, 64)
	if errors.Is(err, fsafe.ErrNotExist) {
		return false, nil
	}
	return err == nil && string(content) == strconv.FormatInt(epoch, 10), err
}

// prepareCopy accepts a complete base backup of the source on which no server
// ever ran, and makes it a standby's: the signal is durable before the copy gets
// its place, so that no start brings up a second primary.
func prepareCopy(parent *fsafe.Dir, name string, epoch int64, source Source) error {
	if info, err := parent.Lstat(name); err != nil {
		return err
	} else if info.Kind != fsafe.KindDir {
		return ErrNoCopy
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return err
	}
	defer dir.Close()
	for _, file := range []string{manifestFile, labelFile} {
		info, err := dir.Lstat(file)
		if err != nil {
			return err
		}
		if info.Kind != fsafe.KindFile {
			return fmt.Errorf("%w: it has no %s", ErrNoCopy, file)
		}
	}
	if err := sameCluster(dir, source); err != nil {
		return err
	}
	automatic, _, err := dir.ReadFile(automaticFile, 1<<20)
	if err != nil && !errors.Is(err, fsafe.ErrNotExist) {
		return err
	}
	if err := checkAutomatic(string(automatic)); err != nil {
		return err
	}
	if err := installSignal(dir); err != nil {
		return err
	}
	o, err := dir.Owner()
	if err != nil {
		return err
	}
	return dir.Install(placedFile, []byte(strconv.FormatInt(epoch, 10)), fsafe.Owner{UID: o.UID, GID: o.GID, Mode: 0o600})
}

// replaceable reports whether a standby of the source's cluster lies at name.
// Nothing or an empty directory is none; everything else is refused. last is what
// the member did last.
func replaceable(parent *fsafe.Dir, name string, source Source, last action) (bool, error) {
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
	if same, err := dir.SameMount(parent); err != nil {
		return false, err
	} else if !same {
		return false, fmt.Errorf("%w: it is a mount point; the server needs a directory below it", ErrNotReplaceable)
	}
	if below, err := parent.MountsBelow(name); err != nil {
		return false, err
	} else if below {
		return false, fmt.Errorf("%w: something is mounted below it", ErrNotReplaceable)
	}
	names, err := dir.Names()
	if err != nil || len(names) == 0 {
		return false, err
	}
	if err := sameCluster(dir, source); err != nil {
		return false, err
	}
	if !slices.Contains(names, signalFile) {
		return false, ErrWritable
	}
	// A server that ran as a primary beside a signal that somebody else put there
	// says so in its control file, whether or not it answers. After a fence the
	// file can still be of the time before, and that of a base backup is the
	// primary's until a server first starts on it.
	const shutDown, shuttingDown, inProduction = 1, 3, 6
	control, err := readControlFile(dir)
	if err != nil {
		return false, err
	}
	state := binary.NativeEndian.Uint32(control[16:20])
	unused := slices.Contains(names, labelFile)
	if !unused && last != actionFence && last != actionFenced && last != actionPlace &&
		(state == shutDown || state == shuttingDown || state == inProduction) {
		return false, ErrWritable
	}
	return true, nil
}

func sameCluster(dir *fsafe.Dir, source Source) error {
	control, err := readControlFile(dir)
	if err != nil {
		return err
	}
	if strconv.FormatUint(binary.NativeEndian.Uint64(control[:8]), 10) != source.SystemIdentifier {
		return ErrOtherHistory
	}
	return nil
}

// DiscardCopies removes the base backups of this epoch and of earlier ones that
// were not placed. The caller makes sure that none is being written.
func (m *Member) DiscardCopies(ctx context.Context, epoch int64) error {
	unlock, err := m.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return err
	}
	if !rec.admits(epoch, actionPlace) || rec.Epoch == epoch {
		// Place may be about to use it.
		return ErrSuperseded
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
	names, err := parent.Names()
	if err != nil {
		return err
	}
	for _, n := range names {
		of, ok := strings.CutPrefix(n, name+copySuffix)
		e, err := strconv.ParseInt(of, 10, 64)
		if !ok || err != nil || strconv.FormatInt(e, 10) != of || e > epoch {
			continue
		}
		if _, err := parent.RemoveAll(ctx, n); err != nil {
			return err
		}
	}
	return nil
}

// DiscardReplaced removes the data directory that Place moved aside in the epoch.
// It can hold the last rows the primary confirmed. So the caller asks the primary
// again after Place (Source), and the server that replaced it first has to have
// everything up to there.
//
// Nothing here can tell what only the replaced server had, such as the rows of an
// old primary that wrote on after a takeover: they are gone afterwards. That is
// why no other step calls this one, and a person orders it.
//
// A removal that was cut short goes on with the next call.
func (m *Member) DiscardReplaced(ctx context.Context, epoch int64, primary Source) error {
	unlock, err := m.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	rec, err := m.readEpoch()
	if err != nil {
		return err
	}
	if epoch < 1 || rec.Epoch < epoch || rec.Action != actionFollow && rec.Action != actionPromote {
		return fmt.Errorf("%w: the new standby does not follow yet", ErrNotReplaceable)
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
	aside, removed := name+replacedSuffix+strconv.FormatInt(epoch, 10), name+removedSuffix+strconv.FormatInt(epoch, 10)
	if _, err := parent.RemoveAll(ctx, removed); err != nil {
		return err
	}
	if info, err := parent.Lstat(aside); err != nil || info.Kind == fsafe.KindNone {
		return err
	}
	if runs, err := serverRunsIn(parent, aside); err != nil {
		return err
	} else if runs {
		return fmt.Errorf("%w: a server still runs on the replaced one", ErrNotReplaceable)
	}
	if below, err := parent.MountsBelow(aside); err != nil {
		return err
	} else if below {
		return fmt.Errorf("%w: something is mounted below the replaced one", ErrNotReplaceable)
	}
	c, err := m.Connect(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	if err := hasEverything(ctx, c, rec, primary); err != nil {
		return err
	}
	// A removal that ends in the middle must not look like a directory again.
	if err := parent.Move(aside, removed); err != nil {
		return err
	}
	_, err = parent.RemoveAll(ctx, removed)
	return err
}

// hasEverything waits until a standby has replayed what the primary had written
// when it was asked, over a stream of the primary's timeline.
func hasEverything(ctx context.Context, c *pgwire.Conn, rec epochRecord, primary Source) error {
	for {
		s, err := readState(ctx, c)
		if err != nil {
			return err
		}
		if s.SystemIdentifier != primary.SystemIdentifier {
			return ErrOtherHistory
		}
		if !s.InRecovery {
			// Promote had the proof that nothing was missing.
			if rec.Action != actionPromote {
				return ErrPromotedItself
			}
			return nil
		}
		rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_stat_wal_receiver WHERE status = 'streaming'
			AND last_msg_send_time IS DISTINCT FROM last_msg_receipt_time AND received_tli = $1::int4
			AND pg_catalog.pg_last_wal_replay_lsn() >= $2::pg_lsn`, strconv.FormatInt(primary.Timeline, 10), primary.LSN.String())
		if err != nil {
			return err
		}
		if primary.Timeline == rec.Timeline && rows.Each()[0].Int("n") == 1 {
			return nil
		}
		if err := pause(ctx); err != nil {
			return fmt.Errorf("%w: the new standby does not follow, or has not received everything: %w", ErrNotReplaceable, err)
		}
	}
}

// serverRunsIn reports whether a PostgreSQL server has the directory at name as
// its data directory, under whatever name it was started.
func serverRunsIn(parent *fsafe.Dir, name string) (bool, error) {
	dir, err := parent.OpenDir(name)
	if err != nil {
		return false, err
	}
	defer dir.Close()
	content, _, err := dir.ReadFile("postmaster.pid", 1<<12)
	if errors.Is(err, fsafe.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	line, _, _ := strings.Cut(string(content), "\n")
	pid, err := strconv.Atoi(strings.TrimSpace(line))
	if err != nil || pid < 1 {
		return false, nil
	}
	at, err := os.Stat("/proc/" + strconv.Itoa(pid) + "/cwd")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		// Not allowed to look: it may be one.
		return true, nil
	}
	here, err := os.Stat(parent.Path() + "/" + name)
	return err == nil && os.SameFile(at, here), err
}

// DropSlot removes the slot of a standby that is replaced or given up from the
// primary. That standby has to be stopped before, or it takes the slot again.
func (m *Member) DropSlot(ctx context.Context, epoch int64, slot string) error {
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
	// From here on an order to create a slot that is still on its way is late.
	if err := m.closeSlots(epoch); err != nil {
		return err
	}
	c, err := m.standing(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	if s, err := readState(ctx, c); err != nil {
		return err
	} else if s.InRecovery {
		return ErrNotPrimary
	}
	return dropSlots(ctx, c, slot)
}

// The epoch of the last DropSlot lies beside the epoch file: building a standby
// is no step of the primary's own, so its record does not know of it.
func (m *Member) slotsClosed() (int64, error) {
	dir, name, err := m.slotsFile()
	if err != nil {
		return 0, err
	}
	defer dir.Close()
	content, _, err := dir.ReadFile(name, 64)
	if errors.Is(err, fsafe.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	epoch, err := strconv.ParseInt(string(content), 10, 64)
	if err != nil {
		return 0, errors.New("replica: the slot file is damaged")
	}
	return epoch, nil
}

func (m *Member) closeSlots(epoch int64) error {
	last, err := m.slotsClosed()
	if err != nil || last >= epoch {
		return err
	}
	dir, name, err := m.slotsFile()
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Install(name, []byte(strconv.FormatInt(epoch, 10)), fsafe.Owner{UID: os.Geteuid(), GID: os.Getegid(), Mode: 0o600})
}

func (m *Member) slotsFile() (*fsafe.Dir, string, error) {
	path, name, err := fsafe.Split(m.EpochFile)
	if err != nil {
		return nil, "", err
	}
	dir, err := fsafe.OpenDir(path)
	return dir, name + ".slots", err
}
