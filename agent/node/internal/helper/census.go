package helper

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// The census of a restore (check `census`): the node reads every table of
// the restored cluster and counts its rows before the scratch cluster stops.
// A restore that starts and answers a probe can still hold nothing; only
// counting shows that the data came back.

const (
	maxSafeInteger = 1<<53 - 1

	restoreExecuteCensus = "restore.execute@2"
	runStatusCensus      = "run.status@2"

	// maxCensusDatabases is the contract's RESTORE_CENSUS_DATABASES.
	maxCensusDatabases = 256
	maxCensusTables    = 100000
	// censusStatement bounds the count of one table.
	censusStatement = 4 * time.Hour
)

type censusDatabase struct {
	Name        string `json:"name"`
	Tables      int64  `json:"tables"`
	EmptyTables int64  `json:"emptyTables"`
	Rows        int64  `json:"rows"`
	Grants      int64  `json:"grants"`
	Policies    int64  `json:"policies"`
}

type censusItem struct {
	// NextTransactionID (with its epoch) dates the restored state: what the source cluster wrote
	// with an earlier transaction id belongs to it.
	NextTransactionID int64            `json:"nextTransactionId"`
	Roles             int64            `json:"roles"`
	Databases         []censusDatabase `json:"databases"`
}

// censusTables are the tables that count as data: not the system's, not
// ExponetDB's own ledger, not an extension's (its tables come with the
// extension and would hide an empty database).
const censusTables = `FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE c.relkind IN ('r', 'p') AND c.relpersistence <> 't'
	  AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'exponetdb')
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
		WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')`

func (e *engineRun) censusConnect(ctx context.Context, port int, db string) (*pgwire.Conn, error) {
	// Only a sequential scan reads the table itself; an index could answer for a damaged heap.
	settings := append(e.checkSettings(), "enable_indexscan=off", "enable_indexonlyscan=off", "enable_bitmapscan=off")
	return pgwire.Connect(ctx, pgwire.Options{SocketDirectory: e.rec.ScratchDirectory, Port: port, User: e.rec.EngineUser.Name,
		Database: db, StatementTimeout: censusStatement, Settings: settings})
}

// census counts the restored cluster. The numbers are kept only when every
// table was read, so a partial count never looks like a whole one.
func (e *engineRun) census(ctx context.Context, port int) (string, string) {
	c, err := e.censusConnect(ctx, port, "postgres")
	if err != nil {
		return "error", "the scratch cluster cannot be reached"
	}
	roles, err := c.Query(ctx, `SELECT count(*) AS n,
		pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::pg_catalog.text::pg_catalog.int8 AS xid
		FROM pg_catalog.pg_roles WHERE rolname !~ '^pg_'`)
	if err != nil || len(roles.Each()) != 1 {
		_ = c.Close()
		return "error", "the roles cannot be counted"
	}
	// Every database but PostgreSQL's own templates: one marked as a template can hold data. What
	// an interrupted DROP DATABASE left behind (datconnlimit -2) is no database any more.
	dbs, err := c.Query(ctx, `SELECT datname, datallowconn FROM pg_catalog.pg_database
		WHERE datname NOT IN ('template0', 'template1') AND datconnlimit <> -2 ORDER BY 1`)
	_ = c.Close()
	if err != nil {
		return "error", "the databases cannot be listed"
	}
	if len(dbs.Each()) > maxCensusDatabases {
		return "error", fmt.Sprintf("the cluster has more than %d databases", maxCensusDatabases)
	}
	census := &censusItem{NextTransactionID: roles.Each()[0].Int("xid"), Roles: roles.Each()[0].Int("n"), Databases: []censusDatabase{}}
	var tables, rows, closed int64
	for _, r := range dbs.Each() {
		if !r.Bool("datallowconn") {
			closed++
			continue
		}
		d, outcome, detail := e.censusOf(ctx, port, r.Text("datname"))
		if outcome != "" {
			return outcome, detail
		}
		census.Databases = append(census.Databases, d)
		tables += d.Tables
		rows += d.Rows
	}
	e.outcome.Census = census
	detail := fmt.Sprintf("%d tables, %d rows, %d roles in %d databases", tables, rows, census.Roles, len(census.Databases))
	if closed > 0 {
		detail += fmt.Sprintf("; %d databases accept no connections and were not counted", closed)
	}
	if tables == 0 {
		return "failed", "the restored cluster holds no table (" + detail + ")"
	}
	return "passed", detail
}

// censusOf counts one database; outcome is empty when every table was read.
func (e *engineRun) censusOf(ctx context.Context, port int, name string) (d censusDatabase, outcome, detail string) {
	d.Name = name
	c, err := e.censusConnect(ctx, port, name)
	if err != nil {
		return d, "error", "database " + name + " cannot be reached"
	}
	defer c.Close()
	list, err := c.Query(ctx, fmt.Sprintf(`SELECT n.nspname, c.relname, c.relkind::text AS k, c.relpersistence::text AS p,
		coalesce((SELECT a.amname FROM pg_catalog.pg_am a WHERE a.oid = c.relam), '') AS am,
		(SELECT count(*) FROM pg_catalog.aclexplode(c.relacl)) AS grants,
		(SELECT count(*) FROM pg_catalog.pg_policy y WHERE y.polrelid = c.oid) AS policies
		%s ORDER BY 1, 2 LIMIT %d`, censusTables, maxCensusTables+1))
	if err != nil {
		return d, "error", "the tables of database " + name + " cannot be listed"
	}
	if len(list.Each()) > maxCensusTables {
		return d, "error", fmt.Sprintf("database %s has more than %d tables", name, maxCensusTables)
	}
	for _, t := range list.Each() {
		d.Tables++
		d.Grants += t.Int("grants")
		d.Policies += t.Int("policies")
		// A partitioned table holds its rows in its partitions, which are listed themselves.
		// An unlogged table is empty after every recovery: that says nothing about the backup.
		if t.Text("k") == "p" || t.Text("p") == "u" {
			continue
		}
		table := name + "." + t.Text("nspname") + "." + t.Text("relname")
		if t.Text("am") != "heap" {
			// Another access method is an extension's library, which is not loaded here.
			return d, "error", "table " + table + " is not stored as a heap and cannot be counted"
		}
		// ONLY: an inheritance child, which may be foreign, is counted as itself.
		n, err := c.Query(ctx, `SELECT count(*) AS n FROM ONLY `+quoteIdentifier(t.Text("nspname"))+`.`+quoteIdentifier(t.Text("relname")))
		if err != nil || len(n.Each()) != 1 {
			var pe *pgwire.Error
			if errors.As(err, &pe) && pe.Code != "57014" && ctx.Err() == nil {
				return d, "failed", "table " + table + " cannot be read (" + pe.Code + ")"
			}
			return d, "error", "the count of table " + table + " was interrupted"
		}
		rows := n.Each()[0].Int("n")
		d.Rows += rows
		if rows == 0 {
			d.EmptyTables++
		}
	}
	return d, "", ""
}

// censusValue is the census as run.status@2 states it, from the outcome the
// engine user wrote: bounded again, null when anything does not fit.
func censusValue(c *censusItem) canon.Value {
	if c == nil || c.NextTransactionID <= 0 || c.NextTransactionID > maxSafeInteger || c.Roles < 0 || c.Roles > maxSafeInteger || len(c.Databases) > maxCensusDatabases {
		return canon.Null{}
	}
	dbs := canon.Array{}
	for _, d := range c.Databases {
		if d.Name == "" || len(d.Name) > 63 {
			return canon.Null{}
		}
		o := canon.Object{{Name: "name", Value: canon.String(d.Name)}}
		for _, m := range []struct {
			name string
			n    int64
		}{{"tables", d.Tables}, {"emptyTables", d.EmptyTables}, {"rows", d.Rows}, {"grants", d.Grants}, {"policies", d.Policies}} {
			if m.n < 0 || m.n > maxSafeInteger {
				return canon.Null{}
			}
			o = append(o, canon.Member{Name: m.name, Value: canon.Number(m.n)})
		}
		dbs = append(dbs, o)
	}
	return canon.Object{{Name: "nextTransactionId", Value: canon.Number(c.NextTransactionID)}, {Name: "roles", Value: canon.Number(c.Roles)}, {Name: "databases", Value: dbs}}
}

// outcomeFor fits a recorded outcome to the major that asks: run.status@1
// knows neither the census nor its check, and a run recorded by an earlier
// helper has none.
func outcomeFor(capability string, v canon.Value) canon.Value {
	o, ok := v.(canon.Object)
	if !ok {
		return v
	}
	_, has := o.Get("census")
	if capability == runStatusCensus {
		if has {
			return o
		}
		return append(append(canon.Object{}, o...), canon.Member{Name: "census", Value: canon.Null{}})
	}
	out := canon.Object{}
	for _, m := range o {
		switch m.Name {
		case "census":
			continue
		case "checks":
			checks := canon.Array{}
			list, _ := m.Value.(canon.Array)
			for _, c := range list {
				co, _ := c.(canon.Object)
				if name, _ := co.Get("check"); name != canon.String("census") {
					checks = append(checks, c)
				}
			}
			m.Value = checks
		}
		out = append(out, m)
	}
	return out
}
