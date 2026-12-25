package replica

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// The host-side steps of a new PostgreSQL major version (ADR-0045). The cluster
// is never upgraded itself: a base backup of it runs as a standby on the old
// version, beside the data directory of an empty instance of the new one, and is
// turned into the new version there. The caller, an operation with an epoch,
// runs them in this order:
//
//  1. Prepare, then pg_basebackup with CopyArguments into the CopyDirectory of
//     OldCopy, PlaceCopy, and OldCopy().Follow;
//  2. for the real change only: Fence on the primary, and Hold on its standby,
//     which could still be promoted;
//  3. OldCopy().Promote with the primary's end, or in a rehearsal with a position
//     of the primary the copy has to have; then DropSlot for the copy's slot;
//  4. Convert;
//  5. in a rehearsal Trial, then Discard: that is all of it;
//  6. PlaceNew: the new cluster gets its place and runs read-only;
//  7. New.Promote with the position PlaceNew reported: it is open, and there is no
//     way back;
//  8. Discard.
//
// Until step 7 nothing accepts a write but servers that only this host's own
// steps reach. Giving up is GiveUp in a later epoch. Only when that says that the
// new server was not promoted may the old primary be released.

var (
	// ErrCopySpent: this copy was already used by another epoch. It cannot be
	// used again; the step needs a new one.
	ErrCopySpent = errors.New("replica: the copy was used up by another attempt")
	// ErrDifferent: the upgraded cluster does not hold what the old one held.
	ErrDifferent = errors.New("replica: the upgraded cluster differs from the old one")
	// ErrCollation: this host sorts text differently from the host the indexes
	// were built on, or that cannot be excluded.
	ErrCollation = errors.New("replica: this host's version of a collation is not the one the indexes were built with")
)

// RefusedError is a program that ended without its result: pg_upgrade, or a server
// that does not start. The reason is its own text, which can hold names out of
// the database and values of the configuration: it is data, never an order.
type RefusedError struct{ Program, Reason string }

func (e *RefusedError) Error() string { return "replica: " + e.Program + " refused" }

// FindingError is ErrDifferent or ErrCollation with what was found, at most ten
// names. They are out of the databases: data, and not part of the message.
type FindingError struct {
	Kind  error
	Names []string
}

func (e *FindingError) Error() string { return e.Kind.Error() }
func (e *FindingError) Unwrap() error { return e.Kind }

// Programs runs PostgreSQL's programs as the user of the servers.
type Programs interface {
	// Run returns what the program wrote to its two streams once it has ended, or
	// was ended with the programs it started because the context did. A PostgreSQL
	// server that was started meanwhile may stay. The environment sets LC_ALL=C.
	//
	// It starts nothing while a program it started earlier for the same directory
	// still lives, also one whose agent ended: two runs of pg_upgrade would remove
	// each other's files.
	Run(ctx context.Context, directory, program string, args ...string) (stdout, stderr string, err error)
}

// Limits are the settings a standby must not have lower than the server whose
// WAL it replays.
type Limits map[string]int64

var limitNames = []string{"max_connections", "max_locks_per_transaction", "max_prepared_transactions", "max_wal_senders", "max_worker_processes"}

// Major is one move into a new major version, on the host of the new instance.
type Major struct {
	// New is the instance of the new version. Its configuration lies outside its
	// data directory, which is empty until PlaceNew.
	New *Member
	// Copy is the epoch the copy is made in. It names the working directory.
	Copy int64
	// Superuser is the role the old cluster was created with (oid 10).
	Superuser      string
	OldBin, NewBin string
	Programs       Programs
}

const (
	workSuffix     = ".exponetdb-major-"
	upgradedSuffix = ".exponetdb-upgraded-"
	serverLog      = "server.log"
	// privatePort only names the socket: no private server listens on a network.
	privatePort = 50432
	// socketPathMax is what the kernel takes for the path of a socket.
	socketPathMax = 107
	// firstTarget: older programs do not know --missing-stats-only and
	// --no-data-checksums.
	firstTarget = 180000
)

func (u *Major) suffix() string { return strconv.FormatInt(u.Copy, 10) }
func (u *Major) work() string   { return u.New.DataDirectory + workSuffix + u.suffix() }
func (u *Major) socket() string { return u.work() + "/run" }

// UpgradedDirectory holds the new cluster until PlaceNew. It lies beside the data
// directory, so that one rename brings it there.
func (u *Major) UpgradedDirectory() string {
	return u.New.DataDirectory + upgradedSuffix + u.suffix()
}

// OldCopy is the copy as a member of the old cluster.
func (u *Major) OldCopy() *Member {
	data := u.work() + "/old"
	return &Member{removed: u.removed, DataDirectory: data, ConnectionFile: u.work() + "/upstream.conf", EpochFile: u.New.EpochFile + "-copy-" + u.suffix(),
		Server:  &privateServer{u: u, bin: u.OldBin, data: data, conf: u.work() + "/old.conf"},
		Connect: func(ctx context.Context) (*pgwire.Conn, error) { return u.connect(ctx, "postgres") }}
}

// removed: Discard began. It records that before it removes anything.
func (u *Major) removed() (bool, error) {
	last, err := u.New.closed(copiesSuffix)
	return last >= u.Copy, err
}

func (u *Major) upgraded() *privateServer {
	return &privateServer{u: u, bin: u.NewBin, data: u.UpgradedDirectory(), conf: u.work() + "/new.conf"}
}

func (u *Major) connect(ctx context.Context, database string) (*pgwire.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, askWait)
	defer cancel()
	c, err := pgwire.Connect(ctx, pgwire.Options{SocketDirectory: u.socket(), Port: privatePort, User: u.Superuser, Database: database})
	if err != nil {
		return nil, err
	}
	if err := setQuiet(ctx, c); err != nil {
		_ = c.Close()
		return nil, err
	}
	return c, nil
}

// valid refuses what cannot be written into a configuration file or an option.
func (u *Major) valid() error {
	if u.Copy < 1 || !roleRE.MatchString(u.Superuser) {
		return errors.New("replica: the epoch of the copy or the name of the superuser is not valid")
	}
	for _, p := range []string{u.New.DataDirectory, u.OldBin, u.NewBin} {
		if !pathRE.MatchString(p) || path.Clean(p) != p {
			return errors.New("replica: a directory of the new version is not valid")
		}
	}
	if len(u.socket())+len("/.s.PGSQL.50432") > socketPathMax {
		return fmt.Errorf("%w: the path of the data directory is too long for a socket beside it", ErrConfiguration)
	}
	return nil
}

// ----- the private servers -----

// privateServer is a server that no service starts and no client reaches. It is
// started with a configuration file of its own, whatever its directory holds.
type privateServer struct {
	u               *Major
	bin, data, conf string
}

func (s *privateServer) options() string { return "-c config_file=" + s.conf }

// running does not ask pg_ctl: that one takes any living process with the number
// in postmaster.pid for the server, and would stop it.
func (s *privateServer) running(ctx context.Context) (bool, error) {
	if ok, err := isThere(s.data); err != nil || !ok {
		return false, err
	}
	parentPath, name, err := fsafe.Split(s.data)
	if err != nil {
		return false, err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return false, err
	}
	defer parent.Close()
	for {
		pid, ours, err := serverProcess(parent, name)
		// pg_ctl starts it as postgres, so another program is not this server.
		if err != nil && !errors.Is(err, errRenamed) {
			return false, err
		}
		if ours && pid < 0 {
			// initdb was ended and the process it had started is not gone yet.
			// Nothing can stop it but itself.
			if err := pause(ctx); err != nil {
				return false, err
			}
			continue
		}
		if pid != 0 && !ours {
			// PostgreSQL would not start beside it.
			data, err := parent.OpenDir(name)
			if err != nil {
				return false, err
			}
			defer data.Close()
			if err := data.Remove(pidFile); err != nil && !errors.Is(err, fsafe.ErrNotExist) {
				return false, err
			}
		}
		return ours, nil
	}
}

func (s *privateServer) Start(ctx context.Context) error {
	if on, err := s.running(ctx); err != nil || on {
		return err
	}
	work, err := fsafe.OpenDir(s.u.work())
	if err != nil {
		return err
	}
	defer work.Close()
	// What it says from here on is about this start.
	if err := work.Remove(serverLog); err != nil && !errors.Is(err, fsafe.ErrNotExist) {
		return err
	}
	// It waits, and ends at once when the server does.
	_, _, err = s.u.Programs.Run(ctx, s.u.work(), s.bin+"/pg_ctl", "start", "-w", "-t", "3600", "-s", "-D", s.data, "-l", s.u.work()+"/"+serverLog, "-o", s.options())
	if err == nil || ctx.Err() != nil {
		return errors.Join(err, ctx.Err())
	}
	said, _, readErr := work.ReadFile(serverLog, 16<<20)
	return errors.Join(err, readErr, &RefusedError{Program: "postgres", Reason: tail(string(said))})
}

func (s *privateServer) Stop(ctx context.Context) error {
	if on, err := s.running(ctx); err != nil || !on {
		return err
	}
	_, _, stopErr := s.u.Programs.Run(ctx, s.u.work(), s.bin+"/pg_ctl", "stop", "-w", "-t", "600", "-s", "-m", "fast", "-D", s.data)
	if on, err := s.running(ctx); err != nil {
		return err
	} else if on {
		return fmt.Errorf("replica: the private server does not stop: %w", errors.Join(stopErr, errDown))
	}
	return nil
}

func (s *privateServer) Setting(ctx context.Context, name string) (string, error) {
	out, _, err := s.u.Programs.Run(ctx, s.u.work(), s.bin+"/postgres", "-C", name, "-D", s.data, "-c", "config_file="+s.conf)
	return strings.TrimSuffix(out, "\n"), err
}

func isThere(directory string) (bool, error) {
	parentPath, name, err := fsafe.Split(directory)
	if err != nil {
		return false, err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if errors.Is(err, fsafe.ErrNotExist) || errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer parent.Close()
	info, err := parent.Lstat(name)
	return err == nil && info.Kind == fsafe.KindDir, err
}

// privateConfiguration: no network, no archive, no jobs of anybody. A promoted
// copy with the primary's configuration would write into the primary's archive
// and run its scheduled jobs a second time.
func (u *Major) privateConfiguration(limits Limits, libraries []string, more string) ([]byte, error) {
	var b strings.Builder
	b.WriteString("# Written by the ExponetDB node for a server that nobody else reaches (ADR-0045).\n" +
		"listen_addresses = ''\nport = " + strconv.Itoa(privatePort) + "\n" +
		"unix_socket_directories = '" + u.socket() + "'\nunix_socket_permissions = 0700\n" +
		"hba_file = '" + u.work() + "/hba.conf'\n" +
		"archive_mode = off\nmax_logical_replication_workers = 0\nwal_level = replica\nhot_standby = on\n" +
		"logging_collector = off\nshared_preload_libraries = '" + strings.Join(libraries, ",") + "'\n")
	for _, name := range limitNames {
		n, ok := limits[name]
		if !ok || n < 0 {
			return nil, fmt.Errorf("replica: the value of %s is not known", name)
		}
		b.WriteString(name + " = " + strconv.FormatInt(n, 10) + "\n")
	}
	b.WriteString(more)
	return []byte(b.String()), nil
}

// eventTriggersOff: pg_upgrade and its programs connect to every database as the
// superuser, and none of them runs an event trigger there. The setting exists
// since PostgreSQL 17, so always in the new server.
const eventTriggersOff = "event_triggers = off\n"

// upgradeLibraries may be loaded while pg_upgrade runs: some extensions cannot be
// restored without their library. None of them starts work of its own.
var upgradeLibraries = []string{"pg_stat_statements", "pgaudit"}

// ----- the copy -----

// Limits reads them from the primary.
func (m *Member) Limits(ctx context.Context) (Limits, error) {
	c, err := m.Connect(ctx)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	out := Limits{}
	for _, name := range limitNames {
		rows, err := c.Query(ctx, `SELECT pg_catalog.current_setting($1) AS v`, name)
		if err != nil {
			return nil, err
		}
		if out[name], err = strconv.ParseInt(rows.Each()[0].Text("v"), 10, 64); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// Prepare makes the working directory of the copy, before the base backup.
func (u *Major) Prepare(ctx context.Context, limits Limits) error {
	if err := u.valid(); err != nil {
		return err
	}
	unlock, err := u.New.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	if rec, err := u.New.readEpoch(); err != nil {
		return err
	} else if rec.Epoch > u.Copy {
		return ErrSuperseded
	}
	if removed, err := u.removed(); err != nil {
		return err
	} else if removed {
		return ErrSuperseded
	}
	// Convert asks again, but then the primary is fenced already.
	if err := u.placeIsFree(); err != nil {
		return err
	}
	parentPath, _, err := fsafe.Split(u.New.DataDirectory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	o, err := parent.Owner()
	if err != nil {
		return err
	}
	if o.UID == 0 {
		return fmt.Errorf("%w: the directory above the data directory belongs to root, not to the user of the server", ErrConfiguration)
	}
	o.Mode = 0o700
	for _, d := range []string{u.work(), u.socket()} {
		if err := makeDirectory(d, o); err != nil {
			return err
		}
	}
	conf, err := u.privateConfiguration(limits, nil, "include_if_exists = '"+u.work()+"/upstream.conf'\n")
	if err != nil {
		return err
	}
	work, err := fsafe.OpenDir(u.work())
	if err != nil {
		return err
	}
	defer work.Close()
	o.Mode = 0o600
	// The directory of the socket admits nobody but the servers' user and root.
	if err := work.Install("hba.conf", []byte("local all all trust\nlocal replication all reject\n"), o); err != nil {
		return err
	}
	return work.Install("old.conf", conf, o)
}

func makeDirectory(directory string, o fsafe.Owner) error {
	parentPath, name, err := fsafe.Split(directory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	err = parent.Mkdir(name, o)
	if !errors.Is(err, fsafe.ErrExist) {
		return err
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return err
	}
	defer dir.Close()
	if is, err := dir.Owner(); err != nil || is == o {
		return err
	}
	names, err := dir.Names()
	if err != nil {
		return err
	}
	if len(names) != 0 {
		return fmt.Errorf("%w: a working directory of the new version belongs to somebody else", ErrConfiguration)
	}
	// A cut left it between its creation and its owner.
	if err := parent.RemoveDir(name); err != nil {
		return err
	}
	return parent.Mkdir(name, o)
}

// PlaceCopy starts the base backup as a standby on the old version. What ALTER
// SYSTEM set on the primary came along and would win over the private
// configuration, so it is taken out first.
func (u *Major) PlaceCopy(ctx context.Context, source Source, up Upstream) error {
	if err := u.valid(); err != nil {
		return err
	}
	old := u.OldCopy()
	fresh := old.CopyDirectory(u.Copy)
	if ok, err := isThere(fresh); err != nil {
		return err
	} else if ok {
		dir, err := fsafe.OpenDir(fresh)
		if err != nil {
			return err
		}
		o, err := dir.Owner()
		if err == nil {
			o.Mode = 0o600
			err = dir.Install(automaticFile, nil, o)
		}
		_ = dir.Close()
		if err != nil {
			return err
		}
	}
	return old.Place(ctx, u.Copy, source, up)
}

// ----- convert -----

// phase is how far Convert got, beside the epoch file.
type phase struct {
	Schema string `json:"schema"`
	Epoch  int64  `json:"epoch"`
	// Step: "begun" before the copy is touched, "linked" once pg_upgrade ended
	// well, "compared" once the new cluster was found complete, "closing" once it
	// has its marks and was stopped, "settled" once it can only start as a standby.
	Step string `json:"step"`
	// CountRows is what the first attempt was asked: both sides are read alike.
	CountRows bool      `json:"countRows"`
	Before    inventory `json:"before,omitempty"`
	Report    Report    `json:"report"`
}

const phaseSchema = "exponetdb.major-phase/v1"

var phaseSteps = []string{"begun", "linked", "compared", "closing", "settled"}

// Report is what Convert found and how long its parts took.
type Report struct {
	FromVersion string `json:"fromVersion"`
	ToVersion   string `json:"toVersion"`
	Databases   int    `json:"databases"`
	Tables      int64  `json:"tables"`
	// Rows is -1 when they were not counted.
	Rows int64 `json:"rows"`
	// ExtensionsBehind have a newer version, as database/extension.
	ExtensionsBehind []string `json:"extensionsBehind,omitempty"`
	// Upgrade is the time of pg_upgrade, Statistics of the missing statistics, and
	// All of the whole step. A step that was repeated reports its last run.
	Upgrade    time.Duration `json:"upgrade"`
	Statistics time.Duration `json:"statistics"`
	All        time.Duration `json:"all"`
}

// ConvertOptions differ between a rehearsal and the real change.
type ConvertOptions struct {
	Jobs int
	// CountRows counts every table before and after: the time grows with the size.
	// A repeated step does what the first attempt was asked.
	CountRows bool
	// Mark writes into the new cluster before it can only be read, for example the
	// identity markers of its targets. It may run twice.
	Mark func(ctx context.Context, connect func(ctx context.Context, database string) (*pgwire.Conn, error)) error
}

func (u *Major) readPhase() (phase, error) {
	dir, name, err := u.phaseFile()
	if err != nil {
		return phase{}, err
	}
	defer dir.Close()
	data, _, err := dir.ReadFile(name, 64<<20)
	if errors.Is(err, fsafe.ErrNotExist) {
		return phase{}, nil
	}
	if err != nil {
		return phase{}, err
	}
	var p phase
	if err := json.Unmarshal(data, &p); err != nil || p.Schema != phaseSchema || p.Epoch < 1 || !slices.Contains(phaseSteps, p.Step) {
		return phase{}, errors.New("replica: the record of the upgrade is damaged")
	}
	return p, nil
}

func (u *Major) writePhase(p phase) error {
	p.Schema = phaseSchema
	data, err := json.Marshal(p)
	if err != nil {
		return err
	}
	dir, name, err := u.phaseFile()
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Install(name, data, fsafe.Owner{UID: os.Geteuid(), GID: os.Getegid(), Mode: 0o600})
}

func (u *Major) phaseFile() (*fsafe.Dir, string, error) {
	p, name, err := fsafe.Split(u.New.EpochFile + "-major-" + u.suffix())
	if err != nil {
		return nil, "", err
	}
	dir, err := fsafe.OpenDir(p)
	return dir, name, err
}

// Convert turns the promoted copy into a cluster of the new version that can only
// start as a standby. It may be repeated wherever it ended: until the new cluster
// first starts after pg_upgrade, the files it shares with the copy are unchanged,
// and the copy is used once more.
func (u *Major) Convert(ctx context.Context, epoch int64, o ConvertOptions) (Report, error) {
	if err := u.valid(); err != nil {
		return Report{}, err
	}
	unlock, err := u.New.lock(ctx)
	if err != nil {
		return Report{}, err
	}
	defer unlock()
	if _, err := u.New.known(epoch, actionConvert); err != nil {
		return Report{}, err
	}
	began := time.Now()
	p, err := u.readPhase()
	if err != nil {
		return Report{}, err
	}
	if p.Epoch != 0 && p.Epoch != epoch {
		return Report{}, ErrCopySpent
	}
	if p.Step == "settled" {
		return p.Report, nil
	}
	if there, err := isThere(u.work()); err != nil {
		return Report{}, err
	} else if !there {
		return Report{}, ErrNoCopy
	}
	// A late order must not start the copy's server meanwhile.
	old := u.OldCopy()
	unlockCopy, err := old.lock(ctx)
	if err != nil {
		return Report{}, err
	}
	defer unlockCopy()
	// Only a copy that this epoch promoted has what the primary had at its end.
	if rec, err := old.readEpoch(); err != nil {
		return Report{}, err
	} else if rec.Epoch != epoch || rec.Action != actionPromote {
		return Report{}, fmt.Errorf("%w: it was not promoted in this epoch", ErrNoCopy)
	}
	if err := u.placeIsFree(); err != nil {
		return Report{}, err
	}
	if err := u.New.enter(epoch, actionConvert); err != nil {
		return Report{}, err
	}
	if p.Step == "" {
		// Recorded before pg_upgrade: another epoch must not take a copy that this
		// one may have used.
		p = phase{Epoch: epoch, Step: "begun", CountRows: o.CountRows}
		if err := u.writePhase(p); err != nil {
			return Report{}, err
		}
	}
	o.CountRows = p.CountRows
	if p.Step == "begun" {
		if err := u.upgrade(ctx, old, o, &p); err != nil {
			return Report{}, err
		}
		p.Step = "linked"
		if err := u.writePhase(p); err != nil {
			return Report{}, err
		}
	}
	if p.Step == "linked" || p.Step == "compared" {
		if err := u.settle(ctx, o, &p); err != nil {
			return Report{}, err
		}
		p.Step, p.Report.All = "closing", time.Since(began)
		if err := u.writePhase(p); err != nil {
			return Report{}, err
		}
	}
	dir, err := fsafe.OpenDir(u.UpgradedDirectory())
	if err != nil {
		return Report{}, err
	}
	defer dir.Close()
	// From here on every start is a start as a standby.
	if err := installSignal(dir); err != nil {
		return Report{}, err
	}
	owner, err := dir.Owner()
	if err != nil {
		return Report{}, err
	}
	owner.Mode = 0o600
	if err := dir.Install(placedFile, []byte(strconv.FormatInt(epoch, 10)), owner); err != nil {
		return Report{}, err
	}
	p.Step = "settled"
	return p.Report, u.writePhase(p)
}

// placeIsFree: the new instance has no data yet, and what gets its place there
// keeps its configuration.
func (u *Major) placeIsFree() error {
	parentPath, name, err := fsafe.Split(u.New.DataDirectory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	info, err := parent.Lstat(name)
	if err != nil || info.Kind == fsafe.KindNone {
		return err
	}
	if info.Kind != fsafe.KindDir {
		return fmt.Errorf("%w: it is not a directory", ErrNotReplaceable)
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return err
	}
	defer dir.Close()
	if same, err := dir.SameMount(parent); err != nil {
		return err
	} else if !same {
		return fmt.Errorf("%w: it is a mount point; the server needs a directory below it", ErrNotReplaceable)
	}
	names, err := dir.Names()
	if err == nil && len(names) != 0 {
		err = fmt.Errorf("%w: the new instance already has data", ErrNotReplaceable)
	}
	return err
}

func (u *Major) upgrade(ctx context.Context, old *Member, o ConvertOptions, p *phase) error {
	parentPath, name, err := fsafe.Split(u.UpgradedDirectory())
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	place, err := parent.Owner()
	if err != nil {
		return err
	}
	// postgres -C reads no configuration without a data directory.
	place.Mode = 0o700
	if err := makeDirectory(u.New.DataDirectory, place); err != nil {
		return err
	}
	conf, err := u.newConfiguration(ctx)
	if err != nil {
		return err
	}
	// What an attempt that was cut short left, also the servers of pg_upgrade.
	if err := errors.Join(u.upgraded().Stop(ctx), old.Server.Stop(ctx)); err != nil {
		return err
	}
	if err := unlinkOld(old.DataDirectory); err != nil {
		return err
	}
	if _, err := parent.RemoveAll(ctx, name); err != nil {
		return err
	}
	work, err := fsafe.OpenDir(u.work())
	if err != nil {
		return err
	}
	defer work.Close()
	owner, err := work.Owner()
	if err != nil {
		return err
	}
	owner.Mode = 0o600
	if err := work.Install("new.conf", conf, owner); err != nil {
		return err
	}

	c, err := old.launch(ctx)
	if err != nil {
		return err
	}
	facts, err := readFacts(ctx, c)
	_ = c.Close()
	if err != nil {
		return err
	}
	if p.Before, err = u.takeInventory(ctx, o.CountRows, true); err != nil {
		return err
	}
	if err := old.Server.Stop(ctx); err != nil {
		return err
	}
	if err := closedAsPrimary(old.DataDirectory); err != nil {
		return err
	}
	if out, errOut, err := u.Programs.Run(ctx, u.work(), u.NewBin+"/initdb", u.initdbArguments(facts)...); err != nil {
		return failed(ctx, err, "initdb", out+errOut)
	}
	began := time.Now()
	out, errOut, err := u.Programs.Run(ctx, u.work(), u.NewBin+"/pg_upgrade", u.upgradeArguments(facts, o.Jobs)...)
	if err != nil {
		return failed(ctx, err, "pg_upgrade", out+errOut+u.upgradeReports())
	}
	p.Report = Report{FromVersion: facts.version, Upgrade: time.Since(began)}
	return nil
}

// newConfiguration has the values the instance itself will run with: a standby
// refuses lower ones than the server before it had.
func (u *Major) newConfiguration(ctx context.Context) ([]byte, error) {
	setting := func(name string) (string, error) {
		v, err := u.New.Server.Setting(ctx, name)
		if err != nil {
			return "", fmt.Errorf("%w (postgres -C %s on the host says why)", errUnread, name)
		}
		return v, nil
	}
	for _, name := range []string{"config_file", "hba_file"} {
		v, err := setting(name)
		if err != nil {
			return nil, err
		}
		if !strings.HasPrefix(v, "/") || strings.HasPrefix(path.Clean(v)+"/", u.New.DataDirectory+"/") {
			return nil, fmt.Errorf("%w: %s: it has to lie outside the data directory", ErrConfiguration, name)
		}
	}
	if err := u.New.checkNextStart(ctx); err != nil {
		return nil, err
	}
	v, err := setting("server_version_num")
	if err != nil {
		return nil, err
	}
	if n, err := strconv.Atoi(v); err != nil || n < firstTarget {
		return nil, fmt.Errorf("%w: server_version_num: only a move to PostgreSQL 18 or later was tried", ErrConfiguration)
	}
	if v, err = setting("archive_mode"); err != nil {
		return nil, err
	} else if v == "always" {
		return nil, fmt.Errorf("%w: archive_mode: it would archive before the server is opened", ErrConfiguration)
	}
	// The new cluster has no archive yet. One of the old cluster can hold a
	// timeline that it would take for its own.
	if v, err = setting("restore_command"); err != nil {
		return nil, err
	} else if v != "" {
		return nil, fmt.Errorf("%w: restore_command: it has to be empty until the new server is open", ErrConfiguration)
	}
	// One in the file wins over the option the service gives.
	if v, err = setting("data_directory"); err != nil {
		return nil, err
	} else if path.Clean(v) != u.New.DataDirectory {
		return nil, fmt.Errorf("%w: data_directory: it is not the instance's", ErrConfiguration)
	}
	limits := Limits{}
	for _, name := range limitNames {
		v, err := setting(name)
		if err != nil {
			return nil, err
		}
		if limits[name], err = strconv.ParseInt(v, 10, 64); err != nil {
			return nil, fmt.Errorf("%w: %s", ErrConfiguration, name)
		}
	}
	if v, err = setting("shared_preload_libraries"); err != nil {
		return nil, err
	}
	var libraries []string
	for _, l := range strings.Split(v, ",") {
		if l = strings.Trim(strings.TrimSpace(l), `"`); slices.Contains(upgradeLibraries, l) {
			libraries = append(libraries, l)
		}
	}
	return u.privateConfiguration(limits, libraries, eventTriggersOff)
}

// unlinkOld makes the copy usable again after pg_upgrade was cut short while it
// linked. It renamed the control file, so that nobody starts the old cluster
// beside the new one, which is removed here.
func unlinkOld(directory string) error {
	data, err := fsafe.OpenDir(directory)
	if err != nil {
		return err
	}
	defer data.Close()
	global, err := data.OpenDir("global")
	if err != nil {
		return err
	}
	defer global.Close()
	now, err := global.Lstat("pg_control")
	if err != nil || now.Kind != fsafe.KindNone {
		return err
	}
	return global.Move("pg_control.old", "pg_control")
}

// closedAsPrimary: the server ended with a shutdown checkpoint, not in recovery.
func closedAsPrimary(directory string) error {
	data, err := fsafe.OpenDir(directory)
	if err != nil {
		return err
	}
	defer data.Close()
	control, err := readControlFile(data)
	if err != nil {
		return err
	}
	if binary.NativeEndian.Uint32(control[16:20]) != 1 {
		return errors.New("replica: the private server did not shut down cleanly")
	}
	return nil
}

type facts struct {
	version   string
	checksums bool
	segment   int64 // MiB
}

func readFacts(ctx context.Context, c *pgwire.Conn) (facts, error) {
	rows, err := c.Query(ctx, `SELECT pg_catalog.current_setting('server_version_num') AS version,
		pg_catalog.current_setting('data_checksums') = 'on' AS checksums,
		(SELECT setting::bigint / 1048576 FROM pg_catalog.pg_settings WHERE name = 'wal_segment_size') AS segment`)
	if err != nil {
		return facts{}, err
	}
	r := rows.Each()[0]
	return facts{version: r.Text("version"), checksums: r.Bool("checksums"), segment: r.Int("segment")}, nil
}

// initdbArguments: pg_upgrade needs both clusters to agree on the checksums and
// the segment size. Encoding and locale come with the databases. The access file
// in the data directory admits nobody, should a service ever read it.
func (u *Major) initdbArguments(f facts) []string {
	checksums := "--no-data-checksums"
	if f.checksums {
		checksums = "--data-checksums"
	}
	return []string{"--pgdata=" + u.UpgradedDirectory(), "--username=" + u.Superuser, "--auth=reject", "--encoding=UTF8", "--no-locale",
		"--wal-segsize=" + strconv.FormatInt(f.segment, 10), checksums}
}

func (u *Major) upgradeArguments(f facts, jobs int) []string {
	port := strconv.Itoa(privatePort)
	old := "-c config_file=" + u.work() + "/old.conf"
	if v, err := strconv.Atoi(f.version); err == nil && v >= 170000 {
		old += " -c event_triggers=off"
	}
	return []string{"--link", "--jobs=" + strconv.Itoa(max(1, jobs)), "--username=" + u.Superuser,
		"--old-datadir=" + u.OldCopy().DataDirectory, "--new-datadir=" + u.UpgradedDirectory(),
		"--old-bindir=" + u.OldBin, "--new-bindir=" + u.NewBin, "--socketdir=" + u.socket(),
		"--old-port=" + port, "--new-port=" + port,
		"--old-options=" + old, "--new-options=" + u.upgraded().options()}
}

func failed(ctx context.Context, err error, program, said string) error {
	return errors.Join(&RefusedError{Program: program, Reason: tail(said)}, err, ctx.Err())
}

const reasonMax = 32 << 10

func tail(s string) string { return strings.ToValidUTF8(s[max(0, len(s)-reasonMax):], "") }

// upgradeReports reads the lists pg_upgrade writes about what it refused.
func (u *Major) upgradeReports() string {
	base := u.UpgradedDirectory() + "/pg_upgrade_output.d"
	top, err := fsafe.OpenDir(base)
	if err != nil {
		return ""
	}
	defer top.Close()
	runs, _ := top.Names()
	slices.Sort(runs)
	var b strings.Builder
	for _, run := range runs {
		dir, err := top.OpenDir(run)
		if err != nil {
			continue
		}
		files, _ := dir.Names()
		slices.Sort(files)
		for _, f := range files {
			if !strings.HasSuffix(f, ".txt") || b.Len() > reasonMax {
				continue
			}
			if content, _, err := dir.ReadFile(f, reasonMax); err == nil {
				b.WriteString("\n" + f + ":\n" + string(content))
			}
		}
		_ = dir.Close()
	}
	return b.String()
}

// settle completes and compares the new cluster, writes the marks into it and
// stops it. The comparison is recorded before the marks: they are no difference.
func (u *Major) settle(ctx context.Context, o ConvertOptions, p *phase) error {
	m := &Member{DataDirectory: u.UpgradedDirectory(), Server: u.upgraded(),
		Connect: func(ctx context.Context) (*pgwire.Conn, error) { return u.connect(ctx, "postgres") }}
	c, err := m.launch(ctx)
	if err != nil {
		return err
	}
	f, err := readFacts(ctx, c)
	_ = c.Close()
	if err != nil {
		return err
	}
	if p.Step == "linked" {
		p.Report.ToVersion = f.version
		if err := u.compare(ctx, o, p); err != nil {
			return err
		}
		p.Step = "compared"
		if err := u.writePhase(*p); err != nil {
			return err
		}
	}
	if o.Mark != nil {
		if err := o.Mark(ctx, u.connect); err != nil {
			return err
		}
	}
	if err := m.Server.Stop(ctx); err != nil {
		return err
	}
	return closedAsPrimary(m.DataDirectory)
}

func (u *Major) compare(ctx context.Context, o ConvertOptions, p *phase) error {
	began := time.Now()
	if out, errOut, err := u.Programs.Run(ctx, u.work(), u.NewBin+"/vacuumdb", "--all", "--analyze-in-stages", "--missing-stats-only",
		"--maintenance-db=dbname=postgres host="+u.socket()+" port="+strconv.Itoa(privatePort)+" user="+u.Superuser+
			" options='-c event_triggers=off -c role=none -c local_preload_libraries= -c statement_timeout=0 -c lock_timeout=0 -c transaction_timeout=0'", "--jobs="+strconv.Itoa(max(1, o.Jobs))); err != nil {
		return failed(ctx, err, "vacuumdb", out+errOut)
	}
	p.Report.Statistics = time.Since(began)
	after, err := u.takeInventory(ctx, o.CountRows, false)
	if err != nil {
		return err
	}
	if d := resorted(p.Before, after); len(d) != 0 {
		return &FindingError{ErrCollation, d}
	}
	if d := p.Before.differences(after); len(d) != 0 {
		return &FindingError{ErrDifferent, d}
	}
	p.Before = nil
	p.Report.Databases, p.Report.Tables, p.Report.Rows = after.totals()
	p.Report.ExtensionsBehind, err = u.extensionsBehind(ctx)
	return err
}

// ----- the new server -----

// Trial starts the converted cluster once with the instance's own configuration,
// where a missing library or a wrong certificate shows, and stops it again. Only
// a rehearsal does this. Clients on the host could read from it meanwhile.
func (u *Major) Trial(ctx context.Context, epoch int64) error {
	if err := u.valid(); err != nil {
		return err
	}
	unlock, err := u.New.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	if begun, err := u.New.known(epoch, actionConvert); err != nil {
		return err
	} else if p, err := u.readPhase(); err != nil {
		return err
	} else if !begun || p.Step != "settled" || p.Epoch != epoch {
		return ErrNoCopy
	}
	if err := u.writeTrialConfiguration(ctx); err != nil {
		return err
	}
	server := &privateServer{u: u, bin: u.NewBin, data: u.UpgradedDirectory(), conf: u.work() + "/trial.conf"}
	trial := &Member{DataDirectory: server.data, ConnectionFile: u.New.ConnectionFile, Server: server, Connect: u.New.Connect}
	if err := server.Stop(ctx); err != nil {
		return err
	}
	if err := trial.writeConnection(noUpstream("latest")); err != nil {
		return err
	}
	return errors.Join(u.try(ctx, trial, epoch), server.Stop(ctx))
}

// writeTrialConfiguration: the real one, but nobody comes in from the network and
// nothing goes into the archive.
func (u *Major) writeTrialConfiguration(ctx context.Context) error {
	file, err := u.New.Server.Setting(ctx, "config_file")
	if err != nil {
		return fmt.Errorf("%w (postgres -C config_file on the host says why)", errUnread)
	}
	if !pathRE.MatchString(file) {
		return fmt.Errorf("%w: config_file", ErrConfiguration)
	}
	work, err := fsafe.OpenDir(u.work())
	if err != nil {
		return err
	}
	defer work.Close()
	o, err := work.Owner()
	if err != nil {
		return err
	}
	o.Mode = 0o600
	return work.Install("trial.conf", []byte("include '"+file+"'\nlisten_addresses = ''\narchive_mode = off\n"+
		"external_pid_file = ''\nlogging_collector = off\nlog_destination = 'stderr'\ndata_directory = '"+u.UpgradedDirectory()+"'\n"), o)
}

func (u *Major) try(ctx context.Context, trial *Member, epoch int64) error {
	c, err := trial.start(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	// Another server may answer at the instance's address.
	if ours, err := trial.runsOnPlaced(ctx, c, epoch); err != nil {
		return err
	} else if !ours {
		return fmt.Errorf("%w: another server than the new one answers", ErrNotReplaceable)
	}
	if err := trial.checkConfiguration(ctx, c); err != nil {
		return err
	}
	return trial.checkIncluded(ctx, c)
}

// PlaceNew gives the converted cluster its place and starts it with its service:
// read-only, until New.Promote opens it. It returns the position that Promote
// asks for.
func (u *Major) PlaceNew(ctx context.Context, epoch int64) (Position, error) {
	if err := u.valid(); err != nil {
		return Position{}, err
	}
	unlock, err := u.New.lock(ctx)
	if err != nil {
		return Position{}, err
	}
	defer unlock()
	if _, err := u.New.known(epoch, actionUpgraded); err != nil {
		return Position{}, err
	}
	parentPath, name, err := fsafe.Split(u.New.DataDirectory)
	if err != nil {
		return Position{}, err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return Position{}, err
	}
	defer parent.Close()
	placed, err := placedIn(parent, name, epoch)
	if err != nil {
		return Position{}, err
	}
	if placed {
		if err := parent.Sync(name); err != nil {
			return Position{}, err
		}
	} else {
		p, err := u.readPhase()
		if err != nil {
			return Position{}, err
		}
		if p.Step != "settled" || p.Epoch != epoch {
			return Position{}, ErrNoCopy
		}
		if err := u.placeIsFree(); err != nil {
			return Position{}, err
		}
		if err := u.upgraded().Stop(ctx); err != nil {
			return Position{}, err
		}
		if err := u.New.enterOn(epoch, actionUpgraded, 1); err != nil {
			return Position{}, err
		}
		if err := parent.Move(name+upgradedSuffix+u.suffix(), name); err != nil {
			return Position{}, err
		}
	}
	if err := u.New.startPlaced(ctx, epoch, noUpstream("latest")); err != nil {
		return Position{}, err
	}
	c, err := u.New.ready(ctx)
	if err != nil {
		return Position{}, err
	}
	defer c.Close()
	return endOfHistory(ctx, c)
}

// GiveUp makes sure that the new server was not and will not be opened, in a
// later epoch than the change. Promoted means that it was: then the change can
// only go forward.
func (u *Major) GiveUp(ctx context.Context, epoch int64) (Held, error) {
	unlock, err := u.New.lock(ctx)
	if err != nil {
		return Held{}, err
	}
	ours, err := u.reachedItsPlace()
	if err == nil && !ours {
		// Nothing of this change can be opened. Whatever still arrives for it does
		// nothing. A server of somebody else in the place is not touched.
		err = u.New.enter(epoch, actionHold)
	}
	unlock()
	if err != nil || !ours {
		return Held{}, err
	}
	return u.New.Hold(ctx, epoch)
}

// reachedItsPlace reports whether this change's cluster is, or may be, in its
// place. Once the opening was asked for, a directory that is missing or empty
// proves nothing: its volume may not be mounted. Before that, the record keeps
// every order from opening what comes back.
func (u *Major) reachedItsPlace() (bool, error) {
	rec, err := u.New.readEpoch()
	if err != nil {
		return false, err
	}
	if rec.Epoch > u.Copy && (rec.Action == actionPromote || rec.Action == actionRepromote || rec.Action == actionHoldAsked) {
		return true, nil
	}
	placed, err := u.placedEpoch()
	if err != nil || placed > u.Copy {
		return err == nil, err
	}
	p, err := u.readPhase()
	if err != nil {
		return false, err
	}
	if rec.Epoch > u.Copy && (rec.Action == actionUpgraded || p.Step == "settled") {
		// There is a complete cluster. If it did not get its place, it lies beside.
		if there, err := isThere(u.UpgradedDirectory()); err != nil {
			return false, err
		} else if !there {
			return false, fmt.Errorf("%w: the new cluster is neither in its place nor beside it", ErrNotReplaceable)
		}
	}
	return false, nil
}

// placedEpoch is the epoch that placed what is in the instance's place, 0 for
// nothing or somebody else's.
func (u *Major) placedEpoch() (int64, error) {
	if there, err := isThere(u.New.DataDirectory); err != nil || !there {
		return 0, err
	}
	dir, err := fsafe.OpenDir(u.New.DataDirectory)
	if err != nil {
		return 0, err
	}
	defer dir.Close()
	content, _, err := dir.ReadFile(placedFile, 64)
	if errors.Is(err, fsafe.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(string(content), 10, 64)
}

// Discard removes the copy and whatever was made of it, but nothing that is in
// its place. The copy's files are the new cluster's under a second name, so no
// server may ever start on them again.
func (u *Major) Discard(ctx context.Context, epoch int64) error {
	if err := u.valid(); err != nil {
		return err
	}
	unlock, err := u.New.lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	rec, err := u.New.readEpoch()
	if err != nil {
		return err
	}
	if rec.Epoch > epoch || epoch < u.Copy {
		return ErrSuperseded
	}
	parentPath, name, err := fsafe.Split(u.New.DataDirectory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	if rec.Action == actionUpgraded {
		if placed, err := placedIn(parent, name, rec.Epoch); err != nil {
			return err
		} else if !placed {
			return fmt.Errorf("%w: the new cluster is not in its place yet", ErrNoCopy)
		}
	}
	// From here on every order for the copy that is still on its way is late.
	if err := u.New.close(copiesSuffix, u.Copy); err != nil {
		return err
	}
	old := u.OldCopy()
	// Not old.lock, which refuses from now on.
	unlockCopy, err := old.lockFile(ctx)
	if err != nil {
		return err
	}
	defer unlockCopy()
	if there, err := isThere(u.work()); err != nil {
		return err
	} else if there {
		if err := errors.Join(old.Server.Stop(ctx), u.upgraded().Stop(ctx)); err != nil {
			return err
		}
	}
	for _, d := range []string{name + upgradedSuffix + u.suffix(), name + workSuffix + u.suffix()} {
		if _, err := parent.RemoveAll(ctx, d); err != nil {
			return err
		}
	}
	// The records go last: they say that the copy was used.
	dir, record, err := u.phaseFile()
	if err != nil {
		return err
	}
	defer dir.Close()
	_, copyRecord, err := fsafe.Split(old.EpochFile)
	if err != nil {
		return err
	}
	for _, f := range []string{record, copyRecord, copyRecord + ".lock", copyRecord + slotsSuffix} {
		if info, err := dir.Lstat(f); err != nil {
			return err
		} else if info.Kind == fsafe.KindNone {
			continue
		}
		if err := dir.Remove(f); err != nil {
			return err
		}
	}
	return nil
}
