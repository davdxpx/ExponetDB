// Package pgcensus says what counts as data in a census. The count of a
// restored cluster and that of its source must mean the same tables, or the
// two cannot be compared.
package pgcensus

// Tables selects the tables that count as data (aliases c, n): not the
// system's, not ExponetDB's own ledger, not an extension's (its tables come
// with the extension and would hide an empty database).
const Tables = `FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE c.relkind IN ('r', 'p') AND c.relpersistence <> 't'
	  AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'exponetdb')
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
		WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')`

// Databases selects every database but PostgreSQL's own templates: one
// marked as a template can hold data. What an interrupted DROP DATABASE left
// behind (datconnlimit -2) is no database any more.
const Databases = `FROM pg_catalog.pg_database
	WHERE datname NOT IN ('template0', 'template1') AND datconnlimit <> -2`

// Roles selects the roles of the cluster without the built-in ones.
const Roles = `FROM pg_catalog.pg_authid WHERE rolname !~ '^pg_'`

const snapshotEnd = `pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::pg_catalog.text::pg_catalog.int8`

// NextTransactionID is the cluster's next transaction id with its epoch, the
// one age() counts from. A snapshot ends after the last completed transaction;
// those that are still open come on top.
const NextTransactionID = `(` + snapshotEnd + ` + pg_catalog.age((` + snapshotEnd + ` % 4294967296)::pg_catalog.text::pg_catalog.xid))`

const (
	// MaxDatabases is the contract's RESTORE_CENSUS_DATABASES.
	MaxDatabases = 256
	// MaxTables bounds the tables of one database.
	MaxTables = 100000
)
