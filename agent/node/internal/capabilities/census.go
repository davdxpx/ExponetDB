package capabilities

import (
	"context"
	"fmt"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agent"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgcensus"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// ----- postgres.census -----

// censusSettings keep the census from ever holding up the cluster it reads:
// it writes nothing, waits for no lock and gives up on a slow catalog.
var censusSettings = []string{"default_transaction_read_only=on", "lock_timeout=2s"}

const censusStatement = 60 * time.Second

type postgresCensus struct{ clusterBound }

// Run counts what the running cluster holds, from its catalogs alone: no
// table is read, and its rows are PostgreSQL's own estimate.
//
// "Before" are the objects whose catalog row was last written before the
// given transaction: a restored state that ends there must hold them. The
// row's age decides (a frozen or bootstrap row is the oldest there is); one
// that PostgreSQL can no longer place is left out, never counted as before.
func (p postgresCensus) Run(ctx context.Context, job *verify.Job, run *agent.Run) (canon.Object, error) {
	v, _ := job.Args.Get("beforeTransactionId")
	before, _ := v.(canon.Number)
	in, c, err := p.env.session(ctx, job.Args, "")
	if err != nil {
		return nil, err
	}
	_ = c.Close()
	open := func(database string) (*pgwire.Conn, error) {
		return pgwire.Connect(ctx, pgwire.Options{SocketDirectory: in.SocketDirectory, Port: in.Port, User: p.env.role(),
			Database: database, StatementTimeout: censusStatement, Settings: censusSettings})
	}
	if c, err = open("postgres"); err != nil {
		return nil, err
	}
	defer c.Close()
	// Bigint on both sides: the distance to an old transaction can exceed an integer.
	old := func(xmin string) string {
		return fmt.Sprintf(`(pg_catalog.age(%s)::pg_catalog.int8 > %s - %d)`, xmin, pgcensus.NextTransactionID, int64(before))
	}
	roles, err := c.Query(ctx, fmt.Sprintf(`SELECT %s AS next, count(*) AS n, count(*) FILTER (WHERE %s) AS before %s`,
		pgcensus.NextTransactionID, old("xmin"), pgcensus.Roles))
	if err != nil {
		return nil, err
	}
	dbs, err := c.Query(ctx, fmt.Sprintf(`SELECT datname, datallowconn, %s AS before %s ORDER BY 1`, old("xmin"), pgcensus.Databases))
	if err != nil {
		return nil, err
	}
	if len(dbs.Each()) > pgcensus.MaxDatabases {
		return nil, fmt.Errorf("the cluster has more than %d databases", pgcensus.MaxDatabases)
	}
	databases := canon.Array{}
	for _, d := range dbs.Each() {
		if !d.Bool("datallowconn") {
			continue
		}
		name := d.Text("datname")
		counted, err := censusDatabase(ctx, open, name, old)
		if err != nil {
			return nil, fmt.Errorf("a database cannot be counted: %w", err)
		}
		databases = append(databases, append(obj("name", name, "before", d.Bool("before")), counted...))
	}
	if err := step(run, "read"); err != nil {
		return nil, err
	}
	r := roles.Each()[0]
	return obj("nextTransactionId", r.Int("next"), "roles", r.Int("n"), "rolesBefore", r.Int("before"), "databases", databases), nil
}

func censusDatabase(ctx context.Context, open func(string) (*pgwire.Conn, error), name string, old func(string) string) (canon.Object, error) {
	c, err := open(name)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	// A partitioned table holds its rows in its partitions; an unlogged one is empty after every restore.
	rows, err := c.Query(ctx, fmt.Sprintf(`WITH t AS (
		SELECT %s AS before,
			(SELECT count(*) FROM pg_catalog.aclexplode(c.relacl)) AS grants,
			CASE WHEN c.relkind = 'r' AND c.relpersistence = 'p' THEN
				CASE WHEN c.reltuples > 0 THEN c.reltuples::pg_catalog.int8 ELSE pg_catalog.pg_stat_get_live_tuples(c.oid) END ELSE 0 END AS rows,
			c.oid %s)
		SELECT count(*) AS tables, count(*) FILTER (WHERE before) AS tables_before,
			coalesce(sum(rows), 0)::pg_catalog.int8 AS rows, coalesce(sum(rows) FILTER (WHERE before), 0)::pg_catalog.int8 AS rows_before,
			coalesce(sum(grants), 0)::pg_catalog.int8 AS grants, coalesce(sum(grants) FILTER (WHERE before), 0)::pg_catalog.int8 AS grants_before,
			(SELECT count(*) FROM pg_catalog.pg_policy y JOIN t ON t.oid = y.polrelid) AS policies,
			(SELECT count(*) FROM pg_catalog.pg_policy y JOIN t ON t.oid = y.polrelid WHERE %s) AS policies_before
		FROM t`, old("c.xmin"), pgcensus.Tables, old("y.xmin")))
	if err != nil {
		return nil, err
	}
	r := rows.Each()[0]
	return obj("tables", r.Int("tables"), "tablesBefore", r.Int("tables_before"),
		"estimatedRows", r.Int("rows"), "estimatedRowsBefore", r.Int("rows_before"),
		"grants", r.Int("grants"), "grantsBefore", r.Int("grants_before"),
		"policies", r.Int("policies"), "policiesBefore", r.Int("policies_before")), nil
}
