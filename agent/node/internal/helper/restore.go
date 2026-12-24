package helper

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// Restores into scratch (ADR-0038): pgBackRest restores the backup into the
// run's empty scratch directory as the engine user; engine-run then starts
// a temporary PostgreSQL on a Unix socket inside the scratch directory (no
// TCP listener, archiving off, the node's own pg_hba and configuration),
// waits for the recovery to end, runs the requested checks and stops the
// cluster again, so that a discard only removes files.

const (
	scratchConf  = "exponetdb-scratch.conf"
	scratchHba   = "exponetdb-scratch-hba.conf"
	scratchIdent = "exponetdb-scratch-ident.conf"
)

func (e *engineRun) phase(name string) func(ok bool) {
	i := len(e.outcome.Phases)
	e.outcome.Phases = append(e.outcome.Phases, phaseItem{Name: name, StartedAt: e.now(), Outcome: "running"})
	return func(ok bool) {
		fin := e.now()
		e.outcome.Phases[i].FinishedAt = &fin
		e.outcome.Phases[i].Outcome = map[bool]string{true: "passed", false: "failed"}[ok]
	}
}

func (e *engineRun) num(o canon.Object, name string) *int64 {
	v, _ := o.Get(name)
	n, ok := v.(canon.Number)
	if !ok {
		return nil
	}
	i := int64(n)
	return &i
}

func (e *engineRun) target() restoreTarget {
	v, _ := e.args.Get("target")
	t, _ := v.(canon.Object)
	opt := func(name string) *string {
		v, _ := t.Get(name)
		s, ok := v.(canon.String)
		if !ok {
			return nil
		}
		str := string(s)
		return &str
	}
	return restoreTarget{Label: opt("label"), Time: opt("time"), Lsn: opt("lsn"), Timeline: e.num(t, "timeline")}
}

// restoreTypeArgs is pgBackRest's restore argv for the target: time, lsn or
// default (replay to the end of the archive; a label chooses the backup it
// starts from). A backup with no point in time is never "immediate": that
// stops at the end of the backup, and a drill must reach the archive's WAL end
// (TC-009, D-01); pgBackRest also refuses --target-timeline after it
// (error 031). The timeline goes only with a type that takes one, and every
// type built here does.
func restoreTypeArgs(t restoreTarget) ([]string, error) {
	var args []string
	switch {
	case t.Time != nil:
		at, err := time.Parse(time.RFC3339Nano, *t.Time)
		if err != nil {
			return nil, errors.New("the target time is not a timestamp")
		}
		args = append(args, "--type=time", "--target="+at.UTC().Format("2006-01-02 15:04:05.999999")+"+00", "--target-action=promote")
	case t.Lsn != nil:
		if !lsnRE.MatchString(strings.ToUpper(*t.Lsn)) {
			return nil, errors.New("the target LSN is not an LSN")
		}
		args = append(args, "--type=lsn", "--target="+strings.ToUpper(*t.Lsn), "--target-action=promote")
	default:
		args = append(args, "--type=default")
	}
	if t.Label != nil {
		if !labelRE.MatchString(*t.Label) {
			return nil, errors.New("the label is not a pgBackRest label")
		}
		args = append(args, "--set="+*t.Label)
	}
	if t.Timeline != nil {
		args = append(args, "--target-timeline="+strconv.FormatInt(*t.Timeline, 10))
	}
	return args, nil
}

// scratchDir opens the run's scratch directory: no symlink on its path, a
// directory the engine user owns, 0700.
func (e *engineRun) scratchDir() (*fsafe.Dir, error) {
	parent, err := fsafe.OpenDirSearch(filepath.Dir(e.rec.ScratchDirectory))
	if err != nil {
		return nil, err
	}
	d, err := parent.OpenDir(filepath.Base(e.rec.ScratchDirectory))
	parent.Close()
	if err != nil {
		return nil, err
	}
	o, err := d.Owner()
	if err != nil || (!e.o.skipChecks && o.UID != os.Geteuid()) || o.Mode&0o077 != 0 {
		d.Close()
		return nil, errors.New("the scratch directory is not the engine user's private directory")
	}
	return d, nil
}

func (e *engineRun) restore(ctx context.Context) {
	if e.rec.PgBackRest == nil {
		e.note("the run has no pgBackRest repository")
		return
	}
	port := int(*e.num(e.args, "port"))
	e.outcome.Port = &port
	done := e.phase("restore")
	// The stanza must be the source cluster's (ADR-0038 §1).
	if _, ok := e.ownStanza(ctx); !ok {
		done(false)
		return
	}
	dir, err := e.scratchDir()
	if err != nil {
		e.note("refused: %v", err)
		done(false)
		return
	}
	names, err := dir.Names()
	dir.Close()
	if err != nil || len(names) != 0 {
		e.note("refused: the scratch directory is not empty")
		done(false)
		return
	}
	t := e.target()
	typeArgs, err := restoreTypeArgs(t)
	if err != nil {
		e.note("refused: %v", err)
		done(false)
		return
	}
	scratch := e.rec.ScratchDirectory
	copied := func() {}
	if e.str("purpose") == "drill" {
		watched, watch, err := watchSpace(ctx, scratch)
		if err != nil {
			e.note("the free space of the scratch directory's filesystem cannot be read")
			done(false)
			return
		}
		ctx, copied = watched, watch.copied
		defer func() {
			if errors.Is(context.Cause(watched), errDrillSpace) {
				e.note("stopped: %v", errDrillSpace)
			}
			watch.stop(nil)
		}()
	}
	args := e.pgbr(append([]string{"--pg1-path=" + scratch, "--archive-mode=off",
		"--tablespace-map-all=" + scratch + "/exponetdb-tablespaces", "--log-level-console=info"}, append(typeArgs, "restore")...)...)
	e.effect = true
	code, err := e.exec(ctx, PgBackRest, args, nil, nil)
	if err != nil || code != 0 {
		e.note("pgBackRest restore failed (exit %d)", code)
		if err == nil {
			e.outcome.ExitCode = &code
		}
		done(false)
		return
	}
	e.outcome.ExitCode = &code
	copied()
	if r := e.writeScratchConfig(); r != "" {
		e.note("%s", r)
		done(false)
		return
	}
	if r := e.sanitizeAutoConf(); r != "" {
		e.note("%s", r)
		done(false)
		return
	}
	done(true)
	recovered := e.phase("recover")
	proc, log, err := e.startScratch(port)
	if err != nil {
		e.note("the scratch cluster did not start: %v", err)
		recovered(false)
		return
	}
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		end := e.phase("stop")
		end(e.stopScratch(ctx, proc))
	}
	defer stop()
	if err := e.waitPromoted(ctx, proc, port); err != nil {
		e.note("recovery did not end: %v", err)
		e.note("%s", log.String())
		recovered(false)
		return
	}
	if err := e.noWorkers(ctx, port); err != nil {
		e.note("refused to verify: %v", err)
		recovered(false)
		return
	}
	recovered(true)
	verified := e.phase("verify")
	ok := e.runChecks(ctx, port, e.requestedChecks(), &t)
	verified(ok)
	stop()
	if ok && e.outcome.Phases[len(e.outcome.Phases)-1].Outcome == "passed" {
		e.outcome.State = "succeeded"
	}
}

func (e *engineRun) reverify(ctx context.Context) {
	port := int(*e.num(e.args, "port"))
	e.outcome.Port = &port
	if _, err := e.scratchDir(); err != nil {
		e.note("refused: %v", err)
		return
	}
	verified := e.phase("verify")
	proc, log, err := e.startScratch(port)
	if err != nil {
		e.note("the scratch cluster did not start: %v", err)
		verified(false)
		return
	}
	if err := e.waitPromoted(ctx, proc, port); err != nil {
		e.note("the scratch cluster is not ready: %v", err)
		e.note("%s", log.String())
		verified(false)
		end := e.phase("stop")
		end(e.stopScratch(ctx, proc))
		return
	}
	if err := e.noWorkers(ctx, port); err != nil {
		e.note("refused to verify: %v", err)
		verified(false)
		end := e.phase("stop")
		end(e.stopScratch(ctx, proc))
		return
	}
	ok := e.runChecks(ctx, port, e.requestedChecks(), nil)
	verified(ok)
	end := e.phase("stop")
	stoppedOK := e.stopScratch(ctx, proc)
	end(stoppedOK)
	if ok && stoppedOK {
		e.outcome.State = "succeeded"
	}
}

func (e *engineRun) requestedChecks() []string {
	v, _ := e.args.Get("checks")
	var out []string
	for _, c := range v.(canon.Array) {
		out = append(out, string(c.(canon.String)))
	}
	return out
}

// writeScratchConfig writes the node's own configuration, pg_hba and
// pg_ident for the scratch cluster (never the restored ones).
func (e *engineRun) writeScratchConfig() string {
	dir, err := e.scratchDir()
	if err != nil {
		return "the scratch directory cannot be opened after the restore"
	}
	defer dir.Close()
	version, _, err := dir.ReadFile("PG_VERSION", 16)
	if err != nil || strings.TrimSpace(string(version)) != strconv.Itoa(e.rec.PostgresMajor) {
		return "the restored cluster is not of the run's PostgreSQL major"
	}
	s := e.rec.ScratchDirectory
	conf := strings.Join([]string{
		"# Written by the ExponetDB node for a scratch restore; never a served cluster.",
		"listen_addresses = ''",
		"unix_socket_directories = '" + s + "'",
		"archive_mode = off",
		"hba_file = '" + s + "/" + scratchHba + "'",
		"ident_file = '" + s + "/" + scratchIdent + "'",
		"ssl = off",
		"logging_collector = off",
		"cluster_name = 'exponetdb-scratch'",
		// Recovery checks max_connections and its kin against the source only
		// for hot standby; the scratch cluster takes no connection before it
		// is promoted, so the defaults serve any source.
		"hot_standby = off",
		"",
	}, "\n")
	o := fsafe.Owner{UID: os.Geteuid(), GID: os.Getegid(), Mode: 0o600}
	for name, content := range map[string]string{
		scratchConf:  conf,
		scratchHba:   "local all all peer\n",
		scratchIdent: "",
	} {
		if err := dir.Create(name, []byte(content), o); err != nil {
			return "the scratch configuration could not be written"
		}
	}
	return ""
}

// startScratch starts the scratch postmaster directly (no shell, no pg_ctl):
// the command line overrides what a restored postgresql.auto.conf could set
// (archiving, listeners, sockets, files).
func (e *engineRun) startScratch(port int) (engineProc, *tail, error) {
	s := e.rec.ScratchDirectory
	bin := e.rec.PostgresBin + "/postgres"
	if err := e.binary(bin); err != nil {
		return nil, nil, err
	}
	args := []string{"-D", s,
		"-c", "config_file=" + s + "/" + scratchConf,
		"-c", "hba_file=" + s + "/" + scratchHba,
		"-c", "ident_file=" + s + "/" + scratchIdent,
		"-c", "port=" + strconv.Itoa(port),
		"-c", "listen_addresses=",
		"-c", "unix_socket_directories=" + s,
		"-c", "unix_socket_permissions=0700",
		"-c", "archive_mode=off",
		"-c", "ssl=off",
		"-c", "logging_collector=off",
		"-c", "hot_standby=off",
	}
	args = append(args, e.neutralizing()...)
	log := &tail{n: 8 * 1024}
	p, err := e.o.exec.start(engineCmd{Path: bin, Args: args, Out: &lockedWriter{w: log}})
	return p, log, err
}

// neutralizing are the command-line settings that keep the restored
// server's code and connections from running (review findings B-4, C-2).
// The command line outranks every configuration file, and the restored
// postgresql.auto.conf is moved aside anyway (sanitizeAutoConf):
//   - no library is loaded: shared, session and local preload lists empty,
//     libraries only from the binaries' own $libdir, no JIT provider;
//   - no background worker runs: no logical replication worker (a restored
//     enabled subscription would connect to its real publisher and advance
//     its slot), no worker processes at all, no WAL sender, no autovacuum
//     (ANALYZE evaluates expression indexes, which can call restored
//     functions), no login event trigger (PostgreSQL 17 and later);
//   - no shell command of the restored configuration: restore_command is
//     the node's own (the restore) or none (a reverification), no
//     recovery_end_command, no archive_cleanup_command, no primary_conninfo.
func (e *engineRun) neutralizing() []string {
	set := []string{
		"shared_preload_libraries=", "session_preload_libraries=", "local_preload_libraries=",
		"dynamic_library_path=$libdir", "jit=off",
		"max_logical_replication_workers=0", "max_worker_processes=0", "max_parallel_workers=0",
		"max_wal_senders=0", "autovacuum=off",
		"recovery_end_command=", "archive_cleanup_command=", "primary_conninfo=", "primary_slot_name=",
		"restore_command=" + e.restoreCommand(),
	}
	if e.rec.PostgresMajor >= 17 {
		set = append(set, "event_triggers=off", "sync_replication_slots=off")
	}
	var args []string
	for _, kv := range set {
		args = append(args, "-c", kv)
	}
	return args
}

var shellSafeRE = regexp.MustCompile(`^[A-Za-z0-9/._-]+$`)

// restoreCommand is the node's own WAL fetch for a restore's recovery:
// PostgreSQL runs it through a shell, so it holds only the fixed binary,
// the checked configuration paths, the stanza and the repo index. A
// reverification fetches nothing.
func (e *engineRun) restoreCommand() string {
	p := e.rec.PgBackRest
	if e.rec.Purpose != "restore" || p == nil || !shellSafeRE.MatchString(p.Config) || (p.Include != "" && !shellSafeRE.MatchString(p.Include)) ||
		!shellSafeRE.MatchString(e.rec.ScratchDirectory) {
		return ""
	}
	// archive-get checks that the server's directory is pg1-path.
	args := append([]string{PgBackRest}, pgbrBase(p.Config, p.Include, p.Stanza, p.Repo)...)
	return strings.Join(append(args, "--pg1-path="+e.rec.ScratchDirectory), " ") + ` archive-get %f "%p"`
}

// checkSettings are the fixed settings of every check session: no library
// loaded into it, no JIT, read-only transactions, and (17 and later) no
// login event trigger.
func (e *engineRun) checkSettings() []string {
	// role: the restored catalog may hold ALTER DATABASE … SET role, and a check would then see only
	// what that role sees. row_security=off makes a filtered read an error instead of a shorter one,
	// and a damaged page is an error, never an empty page, whatever a past repair set.
	set := []string{"session_preload_libraries=", "local_preload_libraries=", "jit=off", "default_transaction_read_only=on",
		"role=none", "row_security=off", "zero_damaged_pages=off", "ignore_checksum_failure=off"}
	if e.rec.PostgresMajor >= 17 {
		set = append(set, "event_triggers=off")
	}
	return set
}

// connect opens a session whose statements have the time of the census: one index or table of any
// size at a drill's limited speed. The unit's own limit bounds the run.
func (e *engineRun) connect(ctx context.Context, port int, db string) (*pgwire.Conn, error) {
	return pgwire.Connect(ctx, pgwire.Options{SocketDirectory: e.rec.ScratchDirectory, Port: port, User: e.rec.EngineUser.Name,
		Database: db, StatementTimeout: censusStatement, Settings: e.checkSettings()})
}

// recoverySettings are the postgresql.auto.conf lines a scratch restore
// keeps: the recovery target pgBackRest wrote for this run.
var recoverySettingRE = regexp.MustCompile(`^\s*(recovery_target|recovery_target_name|recovery_target_time|recovery_target_xid|recovery_target_lsn|recovery_target_inclusive|recovery_target_timeline|recovery_target_action)\s*=\s*'(?:[^'\\]|'')*'\s*$`)

// sanitizeAutoConf moves the restored postgresql.auto.conf aside (kept as
// evidence, never read) and writes one with only the recovery target lines
// (review finding B-4): ALTER SYSTEM settings of the source never apply to
// the scratch cluster.
func (e *engineRun) sanitizeAutoConf() string {
	dir, err := e.scratchDir()
	if err != nil {
		return "the scratch directory cannot be opened after the restore"
	}
	defer dir.Close()
	data, _, err := dir.ReadFile("postgresql.auto.conf", 1<<20)
	if err != nil && !errors.Is(err, fsafe.ErrNotExist) {
		return "the restored postgresql.auto.conf cannot be read safely"
	}
	o := fsafe.Owner{UID: os.Geteuid(), GID: os.Getegid(), Mode: 0o600}
	if err == nil {
		if err := dir.Create("exponetdb-restored-postgresql.auto.conf", data, o); err != nil {
			return "the restored postgresql.auto.conf could not be kept aside"
		}
	}
	kept := []string{"# Written by the ExponetDB node: the recovery target of this scratch restore only."}
	for _, line := range strings.Split(string(data), "\n") {
		if recoverySettingRE.MatchString(line) {
			kept = append(kept, strings.TrimSpace(line))
		}
	}
	if err := dir.Install("postgresql.auto.conf", []byte(strings.Join(kept, "\n")+"\n"), o); err != nil {
		return "postgresql.auto.conf could not be replaced"
	}
	return ""
}

// noWorkers asserts that no replication or background worker of the
// restored catalog runs (review finding C-2): a scratch cluster with one is
// stopped at once and the run fails.
func (e *engineRun) noWorkers(ctx context.Context, port int) error {
	c, err := e.connect(ctx, port, "postgres")
	if err != nil {
		return err
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT (SELECT count(*) FROM pg_catalog.pg_stat_subscription WHERE pid IS NOT NULL) AS subs,
		(SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE backend_type IN ('logical replication launcher',
			'logical replication worker', 'logical replication apply worker', 'logical replication tablesync worker',
			'logical replication parallel worker', 'parallel worker', 'walsender', 'autovacuum worker', 'background worker',
			'slotsync worker')) AS workers`)
	if err != nil || len(rows.Each()) != 1 {
		return errors.New("the workers of the scratch cluster cannot be read")
	}
	r := rows.Each()[0]
	if r.Int("subs") != 0 || r.Int("workers") != 0 {
		return fmt.Errorf("the scratch cluster runs %d subscription and %d other workers", r.Int("subs"), r.Int("workers"))
	}
	return nil
}

// waitPromoted waits until the scratch cluster accepts connections and is
// out of recovery, or the postmaster exits (a recovery target not reached
// stops it: PostgreSQL 13 and later).
func (e *engineRun) waitPromoted(ctx context.Context, p engineProc, port int) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-p.exited():
			code, _ := p.wait()
			return fmt.Errorf("the postmaster exited (%d)", code)
		case <-time.After(time.Second):
		}
		cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		c, err := e.connect(cctx, port, "postgres")
		if err == nil {
			rows, qerr := c.Query(cctx, `SELECT pg_catalog.pg_is_in_recovery() AS r`)
			_ = c.Close()
			if qerr == nil && len(rows.Each()) == 1 && !rows.Each()[0].Bool("r") {
				cancel()
				return nil
			}
		}
		cancel()
	}
}

// emptyScratch removes what the run restored; the directory itself is root's
// to remove. Until it is done the run has no outcome, and a copy that cannot
// be removed fails the run.
func (e *engineRun) emptyScratch() {
	remove := func() error {
		dir, err := e.scratchDir()
		if err != nil {
			return err
		}
		defer dir.Close()
		names, err := dir.Names()
		if err != nil {
			return err
		}
		for _, n := range names {
			if _, err := dir.RemoveAll(context.Background(), n); err != nil {
				return err
			}
		}
		return nil
	}
	// The last process of a killed server may still write for a moment.
	for try := 0; ; try++ {
		err := remove()
		if err == nil {
			return
		}
		if try == 5 {
			e.note("the restored copy could not be removed: %v", err)
			e.outcome.State = "failed"
			return
		}
		time.Sleep(time.Second)
	}
}

// stopScratch: a fast shutdown, then immediate, then a kill. An aborted run
// whose copy is not kept skips the first: a clean end would write for minutes.
func (e *engineRun) stopScratch(ctx context.Context, p engineProc) bool {
	type stopStep struct {
		sig  syscall.Signal
		wait time.Duration
	}
	steps := []stopStep{{syscall.SIGINT, 2 * time.Minute}, {syscall.SIGQUIT, 30 * time.Second}, {syscall.SIGKILL, 10 * time.Second}}
	if e.foreign && ctx.Err() != nil {
		steps = steps[1:]
	}
	for _, step := range steps {
		select {
		case <-p.exited():
			return step.sig == syscall.SIGINT
		default:
		}
		_ = p.signal(step.sig)
		select {
		case <-p.exited():
			return step.sig == syscall.SIGINT
		case <-time.After(step.wait):
		}
	}
	return false
}

// ----- checks -----

func (e *engineRun) check(name, outcome, detail string) {
	var d *string
	if detail != "" {
		d = &detail
	}
	e.outcome.Checks = append(e.outcome.Checks, checkItem{Check: name, Outcome: outcome, Detail: d})
}

// runChecks runs the requested checks; it reports whether none failed or
// erred (not_run is not a failure here; the Control Plane never counts it
// as passed).
func (e *engineRun) runChecks(ctx context.Context, port int, checks []string, t *restoreTarget) bool {
	ok := true
	for _, c := range checks {
		outcome, detail := "error", ""
		switch c {
		case "recovery_target_reached":
			if t == nil {
				outcome, detail = "not_run", "a reverification does not recover"
				break
			}
			outcome, detail = e.checkRecovery(ctx, port, *t)
		case "probe_simple":
			outcome, detail = e.probe(ctx, port, false)
		case "probe_extended":
			outcome, detail = e.probe(ctx, port, true)
		case "amcheck":
			outcome, detail = e.amcheck(ctx, port)
		case "row_counts":
			outcome, detail = e.rowCounts(ctx, port)
		case "census":
			outcome, detail = e.census(ctx, port)
		default:
			continue
		}
		e.check(c, outcome, detail)
		ok = ok && (outcome == "passed" || outcome == "not_run")
	}
	return ok
}

func (e *engineRun) checkRecovery(ctx context.Context, port int, t restoreTarget) (string, string) {
	c, err := e.connect(ctx, port, "postgres")
	if err != nil {
		return "error", "the scratch cluster cannot be reached"
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT pg_catalog.pg_is_in_recovery() AS r, pg_catalog.pg_last_wal_replay_lsn()::text AS lsn,
		pg_catalog.pg_last_xact_replay_timestamp() AS at, (SELECT timeline_id FROM pg_catalog.pg_control_checkpoint()) AS tl`)
	if err != nil || len(rows.Each()) != 1 {
		return "error", "the recovery state cannot be read"
	}
	r := rows.Each()[0]
	if v := r.TextOrNil("lsn"); v != nil {
		l := strings.ToUpper(*v)
		e.outcome.RecoveryReachedLsn = &l
	}
	var at time.Time
	if v := r.TextOrNil("at"); v != nil {
		if parsed, ok := pgTimestamp(*v); ok {
			at = parsed
			s := parsed.Format(time.RFC3339Nano)
			e.outcome.RecoveryReachedAt = &s
		}
	}
	if tl := r.Int("tl"); tl > 0 {
		e.outcome.Timeline = &tl
	}
	if r.Bool("r") {
		return "failed", "the cluster is still in recovery"
	}
	switch {
	case t.Time != nil:
		target, _ := time.Parse(time.RFC3339Nano, *t.Time)
		if !at.IsZero() && at.After(target) {
			return "failed", "a transaction after the target time was replayed"
		}
		if at.IsZero() {
			return "passed", "recovery ended at the target time (no commit after the backup was replayed)"
		}
		return "passed", "recovery ended at the target time (last replayed commit " + at.Format(time.RFC3339) + ")"
	case t.Lsn != nil:
		target, _ := parseLsn(*t.Lsn)
		got, ok := parseLsn(strOr(e.outcome.RecoveryReachedLsn))
		if !ok || got < target {
			return "failed", "the replayed LSN is before the target LSN"
		}
		return "passed", "replayed to " + strOr(e.outcome.RecoveryReachedLsn)
	}
	return "passed", "recovery ended and the cluster was promoted"
}

func pgTimestamp(s string) (time.Time, bool) {
	for _, layout := range []string{"2006-01-02 15:04:05.999999-07", "2006-01-02 15:04:05.999999-07:00", "2006-01-02 15:04:05-07"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func (e *engineRun) probe(ctx context.Context, port int, extended bool) (string, string) {
	c, err := e.connect(ctx, port, "postgres")
	if err != nil {
		return "error", "the scratch cluster cannot be reached"
	}
	defer c.Close()
	if extended {
		rows, err := c.Query(ctx, `SELECT $1::int4 + 1 AS v`, 41)
		if err != nil || len(rows.Each()) != 1 || rows.Each()[0].Text("v") != "42" {
			return "failed", "the extended-protocol probe did not answer 42"
		}
		return "passed", ""
	}
	rows, err := c.SimpleQuery(ctx, `SELECT 1 AS v`)
	if err != nil || len(rows.Each()) != 1 || rows.Each()[0].Text("v") != "1" {
		return "failed", "the simple-protocol probe did not answer 1"
	}
	return "passed", ""
}

func (e *engineRun) databases(ctx context.Context, port int) ([]string, error) {
	c, err := e.connect(ctx, port, "postgres")
	if err != nil {
		return nil, err
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT datname FROM pg_catalog.pg_database
		WHERE datallowconn AND NOT datistemplate AND datconnlimit <> -2 ORDER BY 1 LIMIT 256`)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, r := range rows.Each() {
		out = append(out, r.Text("datname"))
	}
	return out, nil
}

// amcheck runs bt_index_check on every valid B-tree index of every
// database that has the amcheck extension; a database without it is not
// checked, and the check is then not_run, never passed (ADR-0038 §4).
func (e *engineRun) amcheck(ctx context.Context, port int) (string, string) {
	dbs, err := e.databases(ctx, port)
	if err != nil {
		return "error", "the databases cannot be listed"
	}
	checked, failed, missing, skipped := 0, 0, 0, 0
	// What was found before a check that stopped stays found.
	stopped := func(why string) (string, string) {
		if failed > 0 {
			return "failed", fmt.Sprintf("%d of %d indexes failed bt_index_check, then %s", failed, checked, why)
		}
		return "error", why
	}
	for _, db := range dbs {
		c, err := e.connect(ctx, port, db)
		if err != nil {
			return stopped("a database cannot be reached")
		}
		ext, err := c.Query(ctx, `SELECT n.nspname FROM pg_catalog.pg_extension x JOIN pg_catalog.pg_namespace n ON n.oid = x.extnamespace WHERE x.extname = 'amcheck'`)
		if err != nil {
			_ = c.Close()
			return stopped("the extensions cannot be read")
		}
		if len(ext.Each()) == 0 {
			missing++
			_ = c.Close()
			continue
		}
		nsp := quoteIdentifier(ext.Each()[0].Text("nspname"))
		// The function called is the extension's own C function from the
		// binaries' $libdir, never a restored function of that name (review
		// finding B-4); it is called with its exact signature (regclass).
		own, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.pg_proc p
			JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e'
			JOIN pg_catalog.pg_extension x ON x.oid = d.refobjid AND x.extname = 'amcheck'
			JOIN pg_catalog.pg_language l ON l.oid = p.prolang
			WHERE p.proname = 'bt_index_check' AND p.pronamespace = x.extnamespace AND l.lanname = 'c'
			  AND p.probin = '$libdir/amcheck' AND p.proargtypes = '2205'::pg_catalog.oidvector`)
		if err != nil || len(own.Each()) != 1 || own.Each()[0].Int("n") != 1 {
			_ = c.Close()
			return stopped("bt_index_check is not the amcheck extension's C function")
		}
		// Comparing entries calls the operator class's support functions. Only PostgreSQL's own and an
		// installed extension's C functions are called, never a restored one. Arrays, records and
		// ranges compare their parts with the parts' own operator classes, so they count as
		// foreign as soon as the database has any such class.
		idx, err := c.Query(ctx, `WITH foreign_family AS (
				SELECT DISTINCT ap.amprocfamily AS oid FROM pg_catalog.pg_amproc ap
				JOIN pg_catalog.pg_opfamily bf ON bf.oid = ap.amprocfamily
				JOIN pg_catalog.pg_am ba ON ba.oid = bf.opfmethod AND ba.amname = 'btree'
				JOIN pg_catalog.pg_proc p ON p.oid = ap.amproc::pg_catalog.oid
				WHERE NOT ((p.prolang = 12 AND p.oid < 16384)
					OR (p.prolang = 13 AND p.probin ~ '^[$]libdir/[A-Za-z0-9_.-]+$' AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
						WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid
						  AND d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype = 'e'))))
			SELECT c.oid::int8 AS oid, EXISTS (
				SELECT 1 FROM pg_catalog.unnest(i.indclass::pg_catalog.oid[]) k(opc)
				JOIN pg_catalog.pg_opclass o ON o.oid = k.opc
				WHERE o.opcfamily IN (SELECT f.oid FROM foreign_family f)
				   OR (EXISTS (SELECT 1 FROM foreign_family) AND o.opcintype IN (
					'pg_catalog.anyarray'::pg_catalog.regtype, 'pg_catalog.record'::pg_catalog.regtype,
					'pg_catalog.anyrange'::pg_catalog.regtype, 'pg_catalog.anymultirange'::pg_catalog.regtype))
			) AS restored FROM pg_catalog.pg_index i
			JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
			JOIN pg_catalog.pg_am am ON am.oid = c.relam
			WHERE am.amname = 'btree' AND i.indisvalid AND i.indisready AND c.relpersistence <> 't'
			ORDER BY 1 LIMIT 100000`)
		if err != nil {
			_ = c.Close()
			return stopped("the indexes cannot be listed")
		}
		for _, r := range idx.Each() {
			if r.Bool("restored") {
				skipped++
				continue
			}
			if _, err := c.Query(ctx, `SELECT `+nsp+`.bt_index_check($1::pg_catalog.oid::pg_catalog.regclass)`, r.Text("oid")); err != nil {
				var pe *pgwire.Error
				// A server or a statement that was stopped says nothing about the index.
				if !errors.As(err, &pe) || strings.HasPrefix(pe.Code, "57") {
					_ = c.Close()
					return stopped("the index check was interrupted")
				}
				failed++
			}
			checked++
		}
		_ = c.Close()
	}
	detail := fmt.Sprintf("%d indexes checked in %d of %d databases", checked, len(dbs)-missing, len(dbs))
	switch {
	case failed > 0:
		return "failed", fmt.Sprintf("%d of %d indexes failed bt_index_check", failed, checked)
	case skipped > 0:
		return "not_run", detail + fmt.Sprintf("; %d indexes compare with functions of the database itself and were not checked", skipped)
	case missing > 0 || len(dbs) == 0:
		return "not_run", detail + "; amcheck is missing in the others"
	}
	return "passed", detail
}

func quoteIdentifier(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

func (e *engineRun) rowCounts(ctx context.Context, port int) (string, string) {
	if len(e.rec.RowCounts) == 0 {
		return "not_run", "no tables were configured"
	}
	outside := 0
	// What was found before a count that stopped stays found.
	stopped := func(why string) (string, string) {
		if outside > 0 {
			return "failed", fmt.Sprintf("%d of %d tables are outside their bounds, then %s", outside, len(e.rec.RowCounts), why)
		}
		return "error", why
	}
	for _, rc := range e.rec.RowCounts {
		if !safeDatabaseRE.MatchString(rc.Database) || !managedIdentRE.MatchString(rc.Schema) || !managedIdentRE.MatchString(rc.Table) {
			return stopped("a configured table name is invalid")
		}
		c, err := e.connect(ctx, port, rc.Database)
		if err != nil {
			return stopped("database " + rc.Database + " cannot be reached")
		}
		// Only a plain or partitioned table without foreign partitions is
		// counted, a plain one without its inheritance children (ONLY): a
		// view would run restored code, a foreign table would reach its
		// server (review findings B-4, C-2).
		kind, err := c.Query(ctx, `SELECT c.relkind::text AS k, c.oid::int8 AS oid,
			(c.relkind = 'p' AND EXISTS (SELECT 1 FROM pg_catalog.pg_partition_tree(c.oid) t
				JOIN pg_catalog.pg_class f ON f.oid = t.relid WHERE f.relkind = 'f')) AS foreign_part
			FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1 AND c.relname = $2`, rc.Schema, rc.Table)
		if err != nil || len(kind.Each()) != 1 || kind.Each()[0].Bool("foreign_part") ||
			(kind.Each()[0].Text("k") != "r" && kind.Each()[0].Text("k") != "p") {
			_ = c.Close()
			return stopped("table " + rc.Schema + "." + rc.Table + " is not a local table")
		}
		only := "ONLY "
		if kind.Each()[0].Text("k") == "p" {
			only = ""
		}
		rows, err := c.Query(ctx, `SELECT count(*) AS n FROM `+only+quoteIdentifier(rc.Schema)+`.`+quoteIdentifier(rc.Table))
		_ = c.Close()
		if err != nil || len(rows.Each()) != 1 {
			return stopped("table " + rc.Schema + "." + rc.Table + " cannot be counted")
		}
		n := rows.Each()[0].Int("n")
		if n < rc.Min || n > rc.Max {
			outside++
		}
	}
	if outside > 0 {
		return "failed", fmt.Sprintf("%d of %d tables are outside their bounds", outside, len(e.rec.RowCounts))
	}
	return "passed", fmt.Sprintf("%d tables within their bounds", len(e.rec.RowCounts))
}
