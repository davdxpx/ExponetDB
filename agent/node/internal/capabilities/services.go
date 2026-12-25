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
	// lookLimit is how long a heartbeat or a hello waits for the instances.
	lookLimit = 3 * time.Second
	// lookStatementLimit ends the statement on the server, before the
	// agent stops waiting for it.
	lookStatementLimit = 2 * time.Second
	// maxServices is the contract's limit of the heartbeat's clusters.
	maxServices = 32
)

const serviceSQL = `SELECT EXISTS (SELECT FROM pg_catalog.pg_settings WHERE pending_restart) AS pending_restart,
	(SELECT coalesce(sum(size), 0) FROM pg_catalog.pg_ls_waldir()) AS wal,
	failed_count, last_archived_time, last_failed_time FROM pg_catalog.pg_stat_archiver`

// looks keeps one look per instance under way. One that outlasts its caller
// keeps its connection and is joined by the next caller, never started a second
// time: a session that waits for a lock while it starts does not notice that
// its client went away, so a new look every 15 s would use up the connections
// of a server that hangs.
type looks[T any] struct {
	mu       sync.Mutex
	underWay map[string]*look[T]
}

// look is one look at one instance; found is set before done closes.
type look[T any] struct {
	done  chan struct{}
	found T
}

func (l *looks[T]) begin(in config.Instance, at func(config.Instance) T) *look[T] {
	l.mu.Lock()
	defer l.mu.Unlock()
	if k := l.underWay[in.LocalName]; k != nil {
		return k
	}
	k := &look[T]{done: make(chan struct{})}
	if l.underWay == nil {
		l.underWay = map[string]*look[T]{}
	}
	l.underWay[in.LocalName] = k
	go func() {
		k.found = at(in)
		l.mu.Lock()
		delete(l.underWay, in.LocalName)
		l.mu.Unlock()
		close(k.done)
	}()
	return k
}

// all looks at every instance side by side and waits lookLimit for them
// together; missing answers for one that has not said anything by then.
func (l *looks[T]) all(ctx context.Context, instances []config.Instance, at, missing func(config.Instance) T) []T {
	started := make([]*look[T], len(instances))
	for i, in := range instances {
		started[i] = l.begin(in, at)
	}
	wait, cancel := context.WithTimeout(ctx, lookLimit)
	defer cancel()
	out := make([]T, len(instances))
	for i, k := range started {
		select {
		case <-k.done:
			out[i] = k.found
			continue
		default:
		}
		select {
		case <-k.done:
			out[i] = k.found
		case <-wait.Done():
			out[i] = missing(instances[i])
		}
	}
	return out
}

// glance opens the session of a look. It has no deadline of its own: it ends
// when the server answers or goes away.
func (e *Env) glance(in config.Instance) (*pgwire.Conn, error) {
	return pgwire.Connect(context.Background(), pgwire.Options{
		SocketDirectory: in.SocketDirectory, Port: in.Port, User: e.role(), Database: "postgres",
		StatementTimeout: lookStatementLimit,
	})
}

// Services reports every operator-mapped instance for the heartbeat
// (protocol.md §3), also one that does not run: an instance that is left out
// would keep the state it had when the agent connected.
func Services(e *Env) func(ctx context.Context) []protocol.HeartbeatRequestCluster {
	var l looks[protocol.HeartbeatRequestCluster]
	return func(ctx context.Context) []protocol.HeartbeatRequestCluster {
		instances := e.Config.Instances
		if len(instances) > maxServices {
			instances = instances[:maxServices]
		}
		return l.all(ctx, instances, e.service, func(in config.Instance) protocol.HeartbeatRequestCluster {
			return protocol.HeartbeatRequestCluster{LocalName: in.LocalName, ServiceState: "unknown"}
		})
	}
}

// service looks at one instance. The message has no word for "not read" beside
// the numbers, so they stay zero when they were not read; the WAL directory of
// a server is never empty, which tells the two apart (protocol.md §3).
func (e *Env) service(in config.Instance) protocol.HeartbeatRequestCluster {
	out := protocol.HeartbeatRequestCluster{LocalName: in.LocalName}
	c, err := e.glance(in)
	out.ServiceState = serviceState(err)
	if err != nil {
		return out
	}
	defer c.Close()
	// The numbers stay unread where the system schema is not a superuser's alone.
	// The limit is the server's: a look that gave up would be begun again.
	if err = c.CheckSystemSchema(context.Background(), 0); errors.Is(err, pgwire.ErrSystemSchemaShared) {
		return out
	}
	var rows *pgwire.Rows
	if err == nil {
		rows, err = c.Query(context.Background(), serviceSQL)
	}
	if err != nil || len(rows.Each()) == 0 {
		// It took the session and then went down: not reported as running. A
		// server that refuses or ends the statement itself runs.
		var refused *pgwire.Error
		if !errors.As(err, &refused) || notServing(refused) {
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
// starts or stops says so with codes that do not tell the two apart: "unknown".
func serviceState(err error) string {
	var refused *pgwire.Error
	switch {
	case err == nil, errors.Is(err, pgwire.ErrAuthentication):
		return "running"
	case errors.As(err, &refused):
		if notServing(refused) {
			return "unknown"
		}
		return "running"
	case errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, fs.ErrNotExist):
		return "stopped"
	default:
		return "unknown"
	}
}

// notServing: the server starts, stops or is not ready yet (class 57P).
func notServing(e *pgwire.Error) bool { return strings.HasPrefix(e.Code, "57P") }
