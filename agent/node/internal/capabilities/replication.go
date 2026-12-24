package capabilities

import (
	"context"
	"errors"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agent"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// ----- replication (observation only, ADR-0043 §7) -----

type replicationInspect struct{ clusterBound }

// memberSQL reads what this server is, in one statement.
//
// The timeline of a primary is the one it writes on. That of a standby is the
// highest its control file names or its receiver got WAL on; the control file
// can be a moment behind (replica.readState has the same rule).
//
// The lag of a standby is an estimate against the server it streams from: the
// time since the last message once everything reported was replayed, otherwise
// the age of the last commit it replayed. A receiver calls itself streaming
// before the first message arrived, and still has the position of the
// connection before then: both of its times are equal until that message
// (replica.Follow has the same rule). Until then, and without a receiver, the
// lag is unknown, and null.
const memberSQL = `WITH here AS (
	SELECT pg_catalog.pg_is_in_recovery() AS standby, pg_catalog.pg_last_wal_receive_lsn() AS received,
		pg_catalog.pg_last_wal_replay_lsn() AS replayed, pg_catalog.pg_last_xact_replay_timestamp() AS committed
), receiver AS (
	SELECT status, received_tli, slot_name, GREATEST(flushed_lsn, written_lsn) > receive_start_lsn AS got_wal,
		CASE WHEN heard THEN last_msg_receipt_time END AS heard_at, CASE WHEN heard THEN latest_end_lsn END AS reported,
		heard AND status = 'streaming' AS streams
		FROM (SELECT *, last_msg_send_time IS DISTINCT FROM last_msg_receipt_time AS heard FROM pg_catalog.pg_stat_wal_receiver) w
)
SELECT h.standby, pg_catalog.clock_timestamp() AS read_at,
	CASE WHEN h.standby THEN h.replayed ELSE pg_catalog.pg_current_wal_lsn() END::text AS position,
	CASE WHEN h.standby THEN GREATEST((SELECT timeline_id FROM pg_catalog.pg_control_checkpoint()),
			(SELECT min_recovery_end_timeline FROM pg_catalog.pg_control_recovery()),
			CASE WHEN r.got_wal THEN r.received_tli END)
		ELSE (('x' || substr(pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn()), 1, 8))::bit(32))::int END AS timeline,
	h.received::text AS received, h.committed,
	CASE WHEN h.standby THEN pg_catalog.pg_is_wal_replay_paused() END AS paused,
	COALESCE(pg_catalog.current_setting('primary_conninfo', true), '') <> '' AS upstream,
	r.status, r.received_tli, r.slot_name, r.heard_at, r.reported::text AS reported,
	CASE WHEN r.streams THEN pg_catalog.pg_wal_lsn_diff(r.reported, h.replayed)::bigint END AS lag_bytes,
	CASE WHEN r.streams THEN round(extract(epoch FROM pg_catalog.clock_timestamp()
		- CASE WHEN h.replayed >= r.reported THEN r.heard_at ELSE h.committed END) * 1000)::bigint END AS lag_ms
	FROM here h LEFT JOIN receiver r ON true`

// followersSQL reads the servers and programs that stream from this one. The
// lag in time is PostgreSQL's own measurement; it is null when nothing was
// written for a while. The name a client gave itself is not read (F1).
const followersSQL = `SELECT s.slot_name, a.usename, a.state, a.sync_state, a.replay_lsn::text AS replayed, a.reply_time,
	pg_catalog.pg_wal_lsn_diff(CASE WHEN pg_catalog.pg_is_in_recovery()
		THEN GREATEST(pg_catalog.pg_last_wal_receive_lsn(), pg_catalog.pg_last_wal_replay_lsn())
		ELSE pg_catalog.pg_current_wal_lsn() END, a.replay_lsn)::bigint AS lag_bytes,
	round(extract(epoch FROM a.replay_lag) * 1000)::bigint AS lag_ms, count(*) OVER () AS total
	FROM pg_catalog.pg_stat_replication a LEFT JOIN pg_catalog.pg_replication_slots s ON s.active_pid = a.pid
	ORDER BY s.slot_name, a.pid LIMIT 64`

const slotsSQL = `SELECT slot_name, slot_type = 'physical' AS physical, active, wal_status,
	CASE WHEN NOT pg_catalog.pg_is_in_recovery()
		THEN pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), restart_lsn)::bigint END AS retained,
	count(*) OVER () AS total
	FROM pg_catalog.pg_replication_slots ORDER BY slot_name LIMIT 64`

// A standby needs the five numbers at least as high as its primary.
const replicationSettingsSQL = `SELECT pg_catalog.current_setting('wal_level') AS wal_level,
	pg_catalog.current_setting('hot_standby')::bool AS hot_standby,
	pg_catalog.current_setting('max_connections')::bigint AS connections,
	pg_catalog.current_setting('max_worker_processes')::bigint AS workers,
	pg_catalog.current_setting('max_wal_senders')::bigint AS senders,
	pg_catalog.current_setting('max_prepared_transactions')::bigint AS prepared,
	pg_catalog.current_setting('max_locks_per_transaction')::bigint AS locks,
	(SELECT CASE WHEN setting::bigint >= 0 THEN setting::bigint * 1048576 END
		FROM pg_catalog.pg_settings WHERE name = 'max_slot_wal_keep_size') AS slot_keep`

func (p replicationInspect) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	_, c, err := p.env.session(ctx, job.Args, "")
	if err != nil {
		return nil, err
	}
	defer c.Close()
	var read [4][]pgwire.Row
	for i, sql := range []string{memberSQL, followersSQL, slotsSQL, replicationSettingsSQL} {
		rows, err := c.Query(ctx, sql)
		if err != nil {
			return nil, err
		}
		read[i] = rows.Each()
	}
	end, err := c.Query(ctx, `SELECT pg_catalog.pg_is_in_recovery() AS standby`)
	if err != nil {
		return nil, err
	}
	if len(read[0]) != 1 || len(read[3]) != 1 || len(end.Each()) != 1 {
		return nil, errors.New("the server's replication state cannot be read")
	}
	m, set := read[0][0], read[3][0]
	// The lists were read after the role: they belong to it only if it stayed.
	if m.Bool("standby") != end.Each()[0].Bool("standby") {
		return nil, errors.New("the server was promoted while it was read")
	}
	role, standby := "primary", any(nil)
	if m.Bool("standby") {
		role = "standby"
		var receiver any
		if !m.Null("status") {
			receiver = obj("status", bound(m.Text("status"), 16), "timeline", intOrNil(m, "received_tli"), "slot", nameOrNil(m, "slot_name"),
				"lastMessageAt", timeOrNil(m, "heard_at"), "reportedLsn", m.TextOrNil("reported"))
		}
		standby = obj("upstreamConfigured", m.Bool("upstream"), "receiver", receiver, "receivedLsn", m.TextOrNil("received"),
			"replayPaused", m.Bool("paused"), "lastReplayedCommitAt", timeOrNil(m, "committed"),
			"lagBytes", bytesOrNil(m, "lag_bytes"), "lagMilliseconds", lagOrNil(m, "lag_ms"))
	}
	followers, slots := canon.Array{}, canon.Array{}
	for _, r := range read[1] {
		followers = append(followers, obj("slot", nameOrNil(r, "slot_name"), "role", nameOrNil(r, "usename"),
			"state", shortOrNil(r, "state"), "syncState", shortOrNil(r, "sync_state"), "replayedLsn", r.TextOrNil("replayed"),
			"lastReplyAt", timeOrNil(r, "reply_time"), "lagBytes", bytesOrNil(r, "lag_bytes"), "lagMilliseconds", lagOrNil(r, "lag_ms")))
	}
	for _, r := range read[2] {
		slots = append(slots, obj("name", bound(r.Text("slot_name"), 256), "physical", r.Bool("physical"), "active", r.Bool("active"),
			"walStatus", shortOrNil(r, "wal_status"), "retainedBytes", bytesOrNil(r, "retained")))
	}
	if err := step(run, "inspect"); err != nil {
		return nil, err
	}
	return obj("readAt", timeOrNil(m, "read_at"), "role", role, "timeline", m.Int("timeline"), "positionLsn", m.TextOrNil("position"),
		"standby", standby, "followers", followers, "followersTotal", total(read[1]), "slots", slots, "slotsTotal", total(read[2]),
		"settings", obj("walLevel", bound(set.Text("wal_level"), 16), "hotStandby", set.Bool("hot_standby"),
			"maxConnections", set.Int("connections"), "maxWorkerProcesses", set.Int("workers"), "maxWalSenders", set.Int("senders"),
			"maxPreparedTransactions", set.Int("prepared"), "maxLocksPerTransaction", set.Int("locks"),
			"maxSlotWalKeepBytes", intOrNil(set, "slot_keep"))), nil
}

func intOrNil(r pgwire.Row, col string) any {
	if r.Null(col) {
		return nil
	}
	return r.Int(col)
}

// bytesOrNil is a distance between two positions. The second one may have been
// read a moment later: then nothing is missing. SQL's GREATEST would make 0 of
// an unknown distance too.
func bytesOrNil(r pgwire.Row, col string) any {
	if r.Null(col) {
		return nil
	}
	return max(r.Int(col), 0)
}

// lagOrNil: two clocks can disagree. A negative lag proves nothing, and is
// never shown as 0.
func lagOrNil(r pgwire.Row, col string) any {
	if r.Null(col) || r.Int(col) < 0 {
		return nil
	}
	return r.Int(col)
}

func boundOrNil(r pgwire.Row, col string, n int) any {
	if v := r.TextOrNil(col); v != nil {
		return bound(*v, n)
	}
	return nil
}

func nameOrNil(r pgwire.Row, col string) any  { return boundOrNil(r, col, 256) }
func shortOrNil(r pgwire.Row, col string) any { return boundOrNil(r, col, 16) }

func timeOrNil(r pgwire.Row, col string) any {
	if v := r.TextOrNil(col); v != nil {
		if t, ok := pgTime(*v); ok {
			return t
		}
	}
	return nil
}

// total is the number of rows before the limit of a list.
func total(rows []pgwire.Row) int64 {
	if len(rows) == 0 {
		return 0
	}
	return rows[0].Int("total")
}
