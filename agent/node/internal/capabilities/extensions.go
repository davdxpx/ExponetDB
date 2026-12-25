package capabilities

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agent"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// ----- extensions (per database) -----

func installedExtensions(ctx context.Context, c *pgwire.Conn) (canon.Array, string, error) {
	rows, err := c.Query(ctx, `SELECT e.extname, e.extversion, n.nspname FROM pg_catalog.pg_extension e
		JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace ORDER BY 1 LIMIT 1024`)
	if err != nil {
		return nil, "", err
	}
	installed := canon.Array{}
	for _, r := range rows.Each() {
		installed = append(installed, obj("name", bound(r.Text("extname"), 256), "version", bound(r.Text("extversion"), 256),
			"schema", bound(r.Text("nspname"), 256)))
	}
	d, err := digest(obj("installed", installed))
	return installed, d, err
}

// maxEventTriggers bounds the names stated in a result; a database with more
// enabled event triggers states the first ones by name.
const maxEventTriggers = 64

// enabledEventTriggers are the names of the event triggers that are not
// disabled, in order.
func enabledEventTriggers(ctx context.Context, c *pgwire.Conn) (canon.Array, error) {
	rows, err := c.Query(ctx, `SELECT evtname FROM pg_catalog.pg_event_trigger WHERE evtenabled <> 'D' ORDER BY 1 LIMIT $1`,
		strconv.Itoa(maxEventTriggers))
	if err != nil {
		return nil, err
	}
	names := canon.Array{}
	for _, r := range rows.Each() {
		names = append(names, canon.String(bound(r.Text("evtname"), 256)))
	}
	return names, nil
}

// extensionsInspect is both majors: @1 has no word on event triggers.
type extensionsInspect struct {
	clusterBound
	eventTriggers bool
}

func (p extensionsInspect) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	_, c, err := p.env.session(ctx, run, job.Args, text(job.Args, "database"))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	installed, d, err := installedExtensions(ctx, c)
	if err != nil {
		return nil, err
	}
	rows, err := c.Query(ctx, `SELECT a.name, a.default_version,
		(SELECT array_to_string(array_agg(v.version ORDER BY v.version), chr(31)) FROM pg_catalog.pg_available_extension_versions v
		  WHERE v.name = a.name) AS versions
		FROM pg_catalog.pg_available_extensions a ORDER BY 1 LIMIT 2048`)
	if err != nil {
		return nil, err
	}
	available := canon.Array{}
	for _, r := range rows.Each() {
		versions := canon.Array{}
		for i, v := range strings.Split(r.Text("versions"), "\x1f") {
			if v == "" || i == 256 {
				continue
			}
			versions = append(versions, canon.String(bound(v, 256)))
		}
		var def any
		if v := r.TextOrNil("default_version"); v != nil {
			def = bound(*v, 256)
		}
		available = append(available, obj("name", bound(r.Text("name"), 256), "defaultVersion", def, "versions", versions))
	}
	if !p.eventTriggers {
		if err := step(run, "inspect"); err != nil {
			return nil, err
		}
		return obj("extensionsDigest", d, "installed", installed, "available", available), nil
	}
	held, err := c.EventTriggersHeld(ctx)
	if err != nil {
		return nil, err
	}
	enabled, err := enabledEventTriggers(ctx, c)
	if err != nil {
		return nil, err
	}
	if err := step(run, "inspect"); err != nil {
		return nil, err
	}
	return obj("extensionsDigest", d, "installed", installed, "available", available,
		"eventTriggersHeld", held, "enabledEventTriggers", enabled), nil
}

// extensionsApply is both majors: @1 does not state the event triggers.
type extensionsApply struct {
	clusterBound
	eventTriggers bool
}

// holdEventTriggers makes sure that no event trigger runs for the change: the
// session keeps them off (PostgreSQL 17 and later), or none is enabled and
// none can become enabled before the transaction ends. It returns the ones
// that will not run.
func holdEventTriggers(ctx context.Context, c *pgwire.Conn) (canon.Array, error) {
	held, err := c.EventTriggersHeld(ctx)
	if err != nil {
		return nil, err
	}
	if !held {
		if err := c.Exec(ctx, "LOCK TABLE pg_catalog.pg_event_trigger IN SHARE MODE"); err != nil {
			return nil, err
		}
	}
	enabled, err := enabledEventTriggers(ctx, c)
	if err != nil {
		return nil, err
	}
	if !held && len(enabled) > 0 {
		names := make([]string, 0, len(enabled))
		for _, n := range enabled {
			names = append(names, string(n.(canon.String)))
		}
		return nil, preconditionf("event triggers are enabled in this database (%s) and this PostgreSQL version cannot keep them from running for one session: a superuser disables them for the change (ALTER EVENT TRIGGER ... DISABLE) and enables them again after it",
			strings.Join(names, ", "))
	}
	return enabled, nil
}

// Run creates or updates extensions in order, in one transaction, never
// with CASCADE: a dependency is its own step. No event trigger runs for it. A version the server does not
// have (a missing package) is refused before anything changes.
func (p extensionsApply) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	_, c, err := p.env.session(ctx, run, job.Args, text(job.Args, "database"))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	// Read committed: each check sees what is true when it runs, not when the transaction began.
	if err := c.Exec(ctx, "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE"); err != nil {
		return nil, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = c.Exec(context.WithoutCancel(ctx), "ROLLBACK")
		}
	}()
	_, d, err := installedExtensions(ctx, c)
	if err != nil {
		return nil, err
	}
	if d != text(job.Args, "expectedExtensionsDigest") {
		return nil, preconditionf("the extensions changed since the plan")
	}
	steps := list(job.Args, "steps")
	for _, item := range steps {
		st, _ := item.(canon.Object)
		rows, err := c.Query(ctx, `SELECT 1 FROM pg_catalog.pg_available_extension_versions WHERE name = $1 AND version = $2`,
			text(st, "name"), text(st, "version"))
		if err != nil {
			return nil, err
		}
		if len(rows.Values) == 0 {
			return nil, preconditionf("extension %s %s is not available on the host (a missing package)", text(st, "name"), text(st, "version"))
		}
	}
	unrun, err := holdEventTriggers(ctx, c)
	if err != nil {
		return nil, err
	}
	if err := step(run, "check"); err != nil {
		return nil, err
	}
	if err := run.BeginEffect(); err != nil {
		return nil, err
	}
	for i, item := range steps {
		st, _ := item.(canon.Object)
		name, version := quoteIdent(text(st, "name")), quoteLiteral(text(st, "version"))
		var sql string
		switch text(st, "op") {
		case "create":
			sql = "CREATE EXTENSION " + name + " WITH SCHEMA " + quoteIdent(text(st, "schema")) + " VERSION " + version
		case "update":
			sql = "ALTER EXTENSION " + name + " UPDATE TO " + version
		default:
			return nil, fmt.Errorf("step %d: unknown op", i)
		}
		if err := c.Exec(ctx, sql); err != nil {
			return nil, fmt.Errorf("step %d (%s %s): %w", i, text(st, "op"), text(st, "name"), err)
		}
	}
	if err := c.Exec(ctx, "COMMIT"); err != nil {
		return nil, err
	}
	committed = true
	if err := step(run, "execute"); err != nil {
		return nil, err
	}
	installed, d, err := installedExtensions(ctx, c)
	if err != nil {
		return nil, err
	}
	if !p.eventTriggers {
		return obj("extensionsDigest", d, "installed", installed), nil
	}
	return obj("extensionsDigest", d, "installed", installed, "eventTriggersNotRun", unrun), nil
}

// ----- WAL (observation only) -----

type walStatus struct{ clusterBound }

func (p walStatus) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	_, c, err := p.env.session(ctx, run, job.Args, "")
	if err != nil {
		return nil, err
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT CASE WHEN pg_catalog.pg_is_in_recovery() THEN NULL ELSE pg_catalog.pg_current_wal_lsn()::text END AS lsn,
		(SELECT coalesce(sum(size), 0) FROM pg_catalog.pg_ls_waldir()) AS bytes,
		pg_catalog.current_setting('max_wal_size'::pg_catalog.text) AS max, w.wal_records, w.wal_bytes
		FROM pg_catalog.pg_stat_wal w`)
	if err != nil {
		return nil, err
	}
	r := rows.Each()[0]
	slots, err := c.Query(ctx, `SELECT slot_name, active, wal_status,
		CASE WHEN pg_catalog.pg_is_in_recovery() OR restart_lsn IS NULL THEN NULL
		     ELSE pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), restart_lsn)::bigint END AS retained
		FROM pg_catalog.pg_replication_slots ORDER BY 1 LIMIT 64`)
	if err != nil {
		return nil, err
	}
	list := canon.Array{}
	for _, s := range slots.Each() {
		var status, retained any
		if v := s.TextOrNil("wal_status"); v != nil {
			status = bound(*v, 16)
		}
		if !s.Null("retained") {
			retained = s.Int("retained")
		}
		list = append(list, obj("name", bound(s.Text("slot_name"), 256), "active", s.Bool("active"), "walStatus", status, "retainedBytes", retained))
	}
	var lsn, records, bytes any
	if v := r.TextOrNil("lsn"); v != nil {
		lsn = *v
	}
	if !r.Null("wal_records") {
		records = r.Int("wal_records")
	}
	if !r.Null("wal_bytes") {
		bytes = int64(r.Float("wal_bytes"))
	}
	if err := step(run, "inspect"); err != nil {
		return nil, err
	}
	return obj("currentLsn", lsn, "walDirectoryBytes", int64(r.Float("bytes")), "maxWalSize", bound(r.Text("max"), 32),
		"slots", list, "walRecords", records, "walBytes", bytes), nil
}

type walArchiveStatus struct {
	clusterBound
	// waiting: also the files that wait for the archive (@2).
	waiting bool
}

// The same questions the Control Plane asks when it reads a database itself
// (packages/postgres/src/archiving.ts, health.md §3.1; a test there holds the
// two together). A read of the directory that waits for the disk keeps its
// backend after everybody gave up, so none starts beside another.
const (
	archivingBusySQL = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_stat_activity s
   WHERE s.usename = session_user AND s.pid <> pg_catalog.pg_backend_pid() AND s.state = 'active'
     AND s.query LIKE '%pg_ls_archive_statusdir%'
     AND s.query_start < pg_catalog.clock_timestamp() - interval '2 seconds') AS busy`
	archivingSQL = `WITH server AS (
  SELECT pg_catalog.current_setting('archive_mode') = 'always'
      OR (pg_catalog.current_setting('archive_mode') = 'on' AND NOT pg_catalog.pg_is_in_recovery()) AS active
), waiting AS (
  SELECT count(*) AS files, min(f.modification) AS oldest,
         -- A promotion marks its history file, and PostgreSQL archives that one first.
         max(f.modification) FILTER (WHERE f.name LIKE '%.history.ready') AS promoted
    FROM pg_catalog.pg_ls_archive_statusdir() f WHERE f.name LIKE '%.ready'
)
SELECT w.files, w.oldest,
       CASE WHEN w.files > 0 THEN greatest(0, floor(extract(epoch FROM pg_catalog.clock_timestamp()
         - greatest(w.oldest, w.promoted, a.last_archived_time, a.stats_reset, pg_catalog.pg_postmaster_start_time()))))::bigint
       END AS stalled
  FROM server v, waiting w, pg_catalog.pg_stat_archiver a WHERE v.active`
	// The server ends the read after this; the agent gives up a little later,
	// for a server that cannot end it: one that waits for its disk.
	archivingDeadline = 2 * time.Second
)

// waitingFiles asks for the files that wait for the archive, once the system
// schema is found a superuser's alone (Conn.CheckSystemSchema). Whatever keeps
// it from an answer leaves the three values null, "not known": the counters
// of the archiver are read before and stay valid.
func waitingFiles(ctx context.Context, c *pgwire.Conn) (files, oldest, stalled any) {
	ctx, cancel := context.WithTimeout(ctx, archivingDeadline+time.Second)
	defer cancel()
	if c.CheckSystemSchema(ctx, pgwire.SystemSchemaLimit) != nil {
		return nil, nil, nil
	}
	busy, err := c.Query(ctx, archivingBusySQL)
	if err != nil || busy.Each()[0].Bool("busy") {
		return nil, nil, nil
	}
	if err := c.Exec(ctx, "SET statement_timeout = "+strconv.FormatInt(archivingDeadline.Milliseconds(), 10)); err != nil {
		return nil, nil, nil
	}
	rows, err := c.Query(ctx, archivingSQL)
	if err != nil || len(rows.Each()) == 0 {
		return nil, nil, nil
	}
	r := rows.Each()[0]
	if r.Null("stalled") {
		return r.Int("files"), nil, nil
	}
	at, ok := pgTime(r.Text("oldest"))
	if !ok {
		return nil, nil, nil
	}
	return r.Int("files"), at, r.Int("stalled")
}

func (p walArchiveStatus) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	// Not session: the restore points of the backups count on this answer.
	_, c, err := p.env.identified(ctx, job.Args, "")
	if err != nil {
		return nil, err
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT pg_catalog.current_setting('archive_mode'::pg_catalog.text) AS mode, archived_count, failed_count,
		last_archived_wal, last_archived_time, last_failed_wal, last_failed_time FROM pg_catalog.pg_stat_get_archiver()`)
	if err != nil {
		return nil, c.SharedIfNotUnique(err)
	}
	r := rows.Each()[0]
	name := func(col string) any {
		if v := r.TextOrNil(col); v != nil {
			return bound(*v, 256)
		}
		return nil
	}
	at := func(col string) any {
		if v := r.TextOrNil(col); v != nil {
			if t, ok := pgTime(*v); ok {
				return t
			}
		}
		return nil
	}
	if err := step(run, "inspect"); err != nil {
		return nil, err
	}
	out := obj("archiveMode", bound(r.Text("mode"), 16), "archivedCount", r.Int("archived_count"), "failedCount", r.Int("failed_count"),
		"lastArchivedWal", name("last_archived_wal"), "lastArchivedAt", at("last_archived_time"),
		"lastFailedWal", name("last_failed_wal"), "lastFailedAt", at("last_failed_time"))
	if p.waiting {
		files, oldest, stalled := waitingFiles(ctx, c)
		out = append(out, obj("waitingFiles", files, "oldestWaitingAt", oldest, "stalledSeconds", stalled)...)
	}
	return out, nil
}

// ----- the helper's reads, forwarded -----

// forwarded is a capability the root helper answers in full (service status,
// package audit and plan): the agent passes the signed job and returns the
// helper's typed result, which the agent still checks against the schema.
type forwarded struct {
	unbound
	op string
}

func (f forwarded) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	out, err := f.env.Helper.Call(ctx, f.op, job.Envelope)
	if err != nil {
		return nil, err
	}
	if err := step(run, "helper"); err != nil {
		return nil, err
	}
	return out, nil
}
