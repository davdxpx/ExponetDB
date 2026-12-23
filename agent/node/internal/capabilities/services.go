package capabilities

import (
	"context"
	"errors"
	"io/fs"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
)

const (
	// serviceLimit bounds the look at one instance. All are looked at side by
	// side, so instances that hang delay a heartbeat by this much and no more.
	serviceLimit = 3 * time.Second
	// maxServices is the contract's limit of the heartbeat's clusters.
	maxServices = 32
	// sqlstateCannotConnectNow: the server starts, stops or is not ready yet.
	sqlstateCannotConnectNow = "57P03"
)

const serviceSQL = `SELECT EXISTS (SELECT FROM pg_catalog.pg_settings WHERE pending_restart) AS pending_restart,
	(SELECT coalesce(sum(size), 0) FROM pg_catalog.pg_ls_waldir()) AS wal,
	failed_count, last_archived_time, last_failed_time FROM pg_catalog.pg_stat_archiver`

// Services reports every operator-mapped instance for the heartbeat
// (protocol.md §3), also one that does not run: an instance that is left out
// would keep the state it had when the agent connected.
func Services(e *Env) func(ctx context.Context) []protocol.HeartbeatRequestCluster {
	return func(ctx context.Context) []protocol.HeartbeatRequestCluster {
		instances := e.Config.Instances
		if len(instances) > maxServices {
			instances = instances[:maxServices]
		}
		out := make([]protocol.HeartbeatRequestCluster, len(instances))
		var wg sync.WaitGroup
		for i, in := range instances {
			wg.Go(func() {
				look, cancel := context.WithTimeout(ctx, serviceLimit)
				defer cancel()
				out[i] = e.service(look, in)
			})
		}
		wg.Wait()
		return out
	}
}

// service looks at one instance. The message has no word for "not read" beside
// the numbers, so they stay zero when they were not read; the WAL directory of
// a server is never empty, which tells the two apart (protocol.md §3).
func (e *Env) service(ctx context.Context, in config.Instance) protocol.HeartbeatRequestCluster {
	out := protocol.HeartbeatRequestCluster{LocalName: in.LocalName}
	c, err := e.connect(ctx, in, "")
	out.ServiceState = serviceState(err)
	if err != nil {
		return out
	}
	defer c.Close()
	rows, err := c.Query(ctx, serviceSQL)
	if err != nil || len(rows.Each()) == 0 {
		// It took the session and then hung, or went down: not reported as
		// running. A server that refuses the statement itself runs.
		var refused *pgwire.Error
		if !errors.As(err, &refused) || strings.HasPrefix(refused.Code, "57P") {
			out.ServiceState = "unknown"
		}
		return out
	}
	r := rows.Each()[0]
	at := func(col string) *string {
		if v := r.TextOrNil(col); v != nil {
			if t, ok := pgTime(*v); ok {
				s := t.Format(time.RFC3339Nano)
				return &s
			}
		}
		return nil
	}
	out.PendingRestart = r.Bool("pending_restart")
	out.WALDirectoryBytes = r.Int("wal")
	out.Archiver = protocol.HeartbeatRequestClusterArchiver{
		FailedCount: r.Int("failed_count"), LastArchivedAt: at("last_archived_time"), LastFailedAt: at("last_failed_time"),
	}
	return out
}

// serviceState reads the state from the attempt to connect. Nobody listening
// on the instance's socket is "stopped". A server that refuses the session for
// a reason of its own (too many connections, no such role) runs. One that
// starts or stops answers both with the same code, and a server that does not
// answer in time may be anything: "unknown".
func serviceState(err error) string {
	var refused *pgwire.Error
	switch {
	case err == nil, errors.Is(err, pgwire.ErrAuthentication):
		return "running"
	case errors.As(err, &refused):
		if refused.Code == sqlstateCannotConnectNow {
			return "unknown"
		}
		return "running"
	case errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, fs.ErrNotExist):
		return "stopped"
	default:
		return "unknown"
	}
}
