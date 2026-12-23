package replica

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// inventory is what has to be the same before and after a new major version. The
// keys hold names out of the databases. What belongs to a database begins with
// inDatabase.
type inventory map[string]string

var plainName = strings.NewReplacer("%", "%25", ":", "%3A")

// inDatabase ends at the key's first colon, whatever the database is called.
func inDatabase(name string) string { return plainName.Replace(name) + ": " }

func isSorting(k string) bool {
	_, what, _ := strings.Cut(k, ": ")
	return strings.HasPrefix(what, sortingKey)
}

const (
	rowsKey  = "rows of "
	tableKey = "relations of kind r"
	// sortingKey is the version of the library this server itself sorts with. Two
	// versions of PostgreSQL on one host can use two versions of it.
	sortingKey = "sorting by "
)

// differences names at most ten keys, sorted, and how many more there are.
func (a inventory) differences(b inventory) []string {
	var out []string
	for k, v := range a {
		if w, ok := b[k]; !ok || v != w {
			out = append(out, k)
		}
	}
	for k := range b {
		if _, ok := a[k]; !ok {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	if n := len(out) - 10; n > 0 {
		out = append(out[:10], "and "+strconv.Itoa(n)+" more")
	}
	return out
}

// resorted takes the versions of the sorting out of both and names those that
// differ. One that only one side has was used by something that does not come
// along, for example an index whose building failed.
func resorted(a, b inventory) []string {
	before, after := inventory{}, inventory{}
	for k, v := range a {
		if w, ok := b[k]; ok && isSorting(k) {
			before[k], after[k] = v, w
		}
	}
	for _, side := range []inventory{a, b} {
		maps.DeleteFunc(side, func(k, _ string) bool { return isSorting(k) })
	}
	return before.differences(after)
}

func (a inventory) totals() (databases int, tables, rows int64) {
	rows = -1
	for k, v := range a {
		_, what, ofDatabase := strings.Cut(k, ": ")
		n, _ := strconv.ParseInt(v, 10, 64)
		switch {
		case !ofDatabase:
		case what == "encoding":
			databases++
		case what == tableKey:
			tables += n
		case strings.HasPrefix(what, rowsKey):
			rows = max(rows, 0) + n
		}
	}
	return databases, tables, rows
}

// Not compared: what a new version changes by itself. PostgreSQL 18 stores NOT
// NULL as a constraint, and every version brings roles of its own.
const (
	// leftBehind is an index that pg_dump, and so pg_upgrade, does not carry over:
	// one whose building failed.
	leftBehind          = `NOT ((i.indisvalid OR c.relkind = 'I') AND i.indisready)`
	clusterInventorySQL = `SELECT 'roles' AS k, count(*) || ' ' || pg_catalog.md5(coalesce(pg_catalog.string_agg(pg_catalog.concat_ws(' ', rolname, rolsuper,
			rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit, rolpassword, rolvaliduntil), ',' ORDER BY rolname COLLATE "C"), '')) AS v
		FROM pg_catalog.pg_authid WHERE rolname !~ '^pg_'
		UNION ALL SELECT 'memberships of roles', count(*)::text FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.member WHERE r.rolname !~ '^pg_'
		UNION ALL SELECT 'settings of roles and databases', count(*)::text FROM pg_catalog.pg_db_role_setting`
	databaseInventorySQL = `WITH own AS (SELECT oid, nspname FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema')
		SELECT 'encoding' AS k, pg_catalog.concat_ws(' ', pg_catalog.pg_encoding_to_char(encoding), datlocprovider, datcollate, datctype) AS v
			FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
		UNION ALL SELECT 'relations of kind ' || relkind::text, count(*)::text FROM pg_catalog.pg_class c JOIN own ON own.oid = c.relnamespace
			WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indexrelid = c.oid AND ` + leftBehind + `) GROUP BY relkind
		UNION ALL SELECT 'constraints of kind ' || contype::text, count(*)::text FROM pg_catalog.pg_constraint n JOIN own ON own.oid = n.connamespace WHERE contype <> 'n' GROUP BY contype
		UNION ALL SELECT '` + sortingKey + `the database', coalesce(pg_catalog.pg_database_collation_actual_version(oid), 'none')
			FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
		UNION ALL SELECT '` + sortingKey + `' || n.nspname || '.' || c.collname || ' ' || c.collencoding, coalesce(pg_catalog.pg_collation_actual_version(c.oid), 'none')
			FROM pg_catalog.pg_collation c JOIN pg_catalog.pg_namespace n ON n.oid = c.collnamespace WHERE c.oid < 12000 AND c.collprovider = 'i' OR ` + usedCollation + `
		UNION ALL SELECT 'functions', count(*)::text FROM pg_catalog.pg_proc p JOIN own ON own.oid = p.pronamespace
		UNION ALL SELECT 'triggers', count(*)::text FROM pg_catalog.pg_trigger WHERE NOT tgisinternal
		UNION ALL SELECT 'policies', count(*)::text FROM pg_catalog.pg_policy
		UNION ALL SELECT 'large objects', count(*)::text FROM pg_catalog.pg_largeobject_metadata
		UNION ALL SELECT 'extension ' || extname, extversion FROM pg_catalog.pg_extension
		UNION ALL SELECT 'sequence ' || schemaname || '.' || sequencename, coalesce(last_value::text, 'unused') FROM pg_catalog.pg_sequences`
	// The view does not show where a sequence begins that was set but not used.
	unusedSQL = `SELECT schemaname || '.' || sequencename AS name, pg_catalog.format('%I.%I', schemaname, sequencename) AS quoted
		FROM pg_catalog.pg_sequences WHERE last_value IS NULL ORDER BY 1`
	countedSQL = `SELECT n.nspname || '.' || c.relname AS name, pg_catalog.format('%I.%I', n.nspname, c.relname) AS quoted
		FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relkind IN ('r', 'm') AND (c.relkind = 'r' OR c.relispopulated) AND c.relpersistence <> 't'
			AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY 1`
	// A version is recorded for the database and for every collation something
	// uses. C has none. Nothing records who uses one of PostgreSQL's own (below
	// 12000), so their version counts always.
	collationSQL = `SELECT (SELECT count(*) FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
				AND datcollversion IS DISTINCT FROM pg_catalog.pg_database_collation_actual_version(oid))
		+ (SELECT count(*) FROM pg_catalog.pg_collation c WHERE collversion IS NOT NULL
				AND collversion IS DISTINCT FROM pg_catalog.pg_collation_actual_version(c.oid)
				AND (c.oid < 12000 OR ` + usedCollation + `)) AS n`
	usedCollation = `EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.refclassid = 'pg_catalog.pg_collation'::regclass AND d.refobjid = c.oid)`
)

func databases(ctx context.Context, c *pgwire.Conn) ([]string, error) {
	rows, err := c.Query(ctx, `SELECT datname FROM pg_catalog.pg_database WHERE datallowconn ORDER BY datname`)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, r := range rows.Each() {
		out = append(out, r.Text("datname"))
	}
	return out, nil
}

// eachDatabase runs f in every database that accepts connections.
func eachDatabase(ctx context.Context, connect func(context.Context, string) (*pgwire.Conn, error), f func(c *pgwire.Conn, database string) error) error {
	c, err := connect(ctx, "postgres")
	if err != nil {
		return err
	}
	names, err := databases(ctx, c)
	_ = c.Close()
	if err != nil {
		return err
	}
	for _, name := range names {
		c, err := connect(ctx, name)
		if err != nil {
			return err
		}
		err = f(c, name)
		_ = c.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func (u *Major) takeInventory(ctx context.Context, countRows, collations bool) (inventory, error) {
	out := inventory{}
	add := func(c *pgwire.Conn, prefix, sql string) error {
		rows, err := c.Query(ctx, sql)
		if err != nil {
			return err
		}
		for _, r := range rows.Each() {
			out[prefix+r.Text("k")] = r.Text("v")
		}
		return nil
	}
	c, err := u.connect(ctx, "postgres")
	if err != nil {
		return nil, err
	}
	err = add(c, "", clusterInventorySQL)
	_ = c.Close()
	if err != nil {
		return nil, err
	}
	return out, eachDatabase(ctx, u.connect, func(c *pgwire.Conn, database string) error {
		if collations {
			rows, err := c.Query(ctx, collationSQL)
			if err != nil {
				return err
			}
			if rows.Each()[0].Int("n") != 0 {
				return &FindingError{ErrCollation, []string{database}}
			}
		}
		if err := add(c, inDatabase(database), databaseInventorySQL); err != nil {
			return err
		}
		rows, err := c.Query(ctx, unusedSQL)
		if err != nil {
			return err
		}
		for _, r := range rows.Each() {
			n, err := c.Query(ctx, `SELECT last_value::text AS n FROM `+r.Text("quoted"))
			if err != nil {
				return err
			}
			out[inDatabase(database)+"sequence "+r.Text("name")] = "from " + n.Each()[0].Text("n")
		}
		if !countRows {
			return nil
		}
		if rows, err = c.Query(ctx, countedSQL); err != nil {
			return err
		}
		for _, r := range rows.Each() {
			n, err := c.Query(ctx, `SELECT count(*)::text AS n FROM ONLY `+r.Text("quoted"))
			if err != nil {
				return err
			}
			out[inDatabase(database)+rowsKey+r.Text("name")] = n.Each()[0].Text("n")
		}
		return nil
	})
}

// setQuiet: settings of a role or a database must not end a long count.
func setQuiet(ctx context.Context, c *pgwire.Conn) error {
	// PostgreSQL 16 does not know transaction_timeout.
	_, err := c.Query(ctx, `SELECT pg_catalog.set_config(name, '0', false) AS v FROM pg_catalog.pg_settings
		WHERE name IN ('statement_timeout', 'lock_timeout', 'transaction_timeout', 'idle_in_transaction_session_timeout')`)
	return err
}

func (u *Major) extensionsBehind(ctx context.Context) ([]string, error) {
	var out []string
	err := eachDatabase(ctx, u.connect, func(c *pgwire.Conn, database string) error {
		rows, err := c.Query(ctx, `SELECT name FROM pg_catalog.pg_available_extensions WHERE installed_version <> default_version ORDER BY name`)
		if err != nil {
			return err
		}
		for _, r := range rows.Each() {
			out = append(out, database+"/"+r.Text("name"))
		}
		return nil
	})
	return out, err
}

// Obstacle is something on the primary that the move to a new major version does
// not carry over, or not without a person's word.
type Obstacle struct {
	// Kind is tablespace, prepared_transaction, logical_slot, subscription,
	// archive_always, unlogged_table or invalid_index.
	Kind string
	// Name is out of the database, with the database's name in front of a table's
	// or an index's.
	Name string
}

const obstaclesMax = 100

// Obstacles reads them before the plan and once more right before the fence. more
// means that there are others: nobody can accept what is not named. A person can
// accept an unlogged table, whose content is lost, on the old primary too, and an
// index whose building failed: it is not there afterwards.
func (m *Member) Obstacles(ctx context.Context, connect func(ctx context.Context, database string) (*pgwire.Conn, error)) (out []Obstacle, more bool, err error) {
	read := func(c *pgwire.Conn, prefix, sql string) error {
		rows, err := c.Query(ctx, sql+` LIMIT `+strconv.Itoa(obstaclesMax+1))
		if err != nil {
			return err
		}
		for _, r := range rows.Each() {
			if more = more || len(out) == obstaclesMax; !more {
				out = append(out, Obstacle{Kind: r.Text("kind"), Name: prefix + r.Text("name")})
			}
		}
		return nil
	}
	c, err := m.Connect(ctx)
	if err != nil {
		return nil, false, err
	}
	s, err := readState(ctx, c)
	if err == nil && s.InRecovery {
		err = ErrNotPrimary
	}
	if err == nil {
		err = read(c, "", `SELECT * FROM (SELECT 'tablespace' AS kind, spcname::text AS name FROM pg_catalog.pg_tablespace WHERE spcname NOT IN ('pg_default', 'pg_global')
			UNION ALL SELECT 'prepared_transaction', gid FROM pg_catalog.pg_prepared_xacts
			UNION ALL SELECT 'logical_slot', slot_name::text FROM pg_catalog.pg_replication_slots WHERE slot_type = 'logical'
			UNION ALL SELECT 'subscription', subname::text FROM pg_catalog.pg_subscription
			UNION ALL SELECT 'archive_always', 'archive_mode' WHERE pg_catalog.current_setting('archive_mode') = 'always') o ORDER BY 1, 2`)
	}
	_ = c.Close()
	if err != nil {
		return nil, false, err
	}
	err = eachDatabase(ctx, connect, func(c *pgwire.Conn, database string) error {
		return read(c, database+".", `SELECT 'unlogged_table' AS kind, n.nspname || '.' || c.relname AS name FROM pg_catalog.pg_class c
			JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relpersistence = 'u' AND c.relkind IN ('r', 'S')
			UNION ALL SELECT 'invalid_index', n.nspname || '.' || c.relname FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
			JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE `+leftBehind+` AND n.nspname !~ '^pg_' ORDER BY 1, 2`)
	})
	if err != nil {
		return nil, false, errors.Join(err, ctx.Err())
	}
	return out, more, nil
}
