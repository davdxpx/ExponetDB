//go:build pgit

package capabilities

import (
	"strconv"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
)

// TestCensus: what existed before a transaction is counted apart from what
// came or changed after it, so a restored state is compared with its own past.
func TestCensus(t *testing.T) {
	eachMajor(t, func(t *testing.T, h *harness) {
		drop := func() {
			h.sql(`DROP TABLE IF EXISTS public.census_old, public.census_changed, public.census_new, public.census_unlogged CASCADE`)
			h.sql(`DROP ROLE IF EXISTS exdb_census_old`)
			h.sql(`DROP ROLE IF EXISTS exdb_census_new`)
			h.sql(`DROP DATABASE IF EXISTS exdb_census_db`)
			h.sql(`DROP DATABASE IF EXISTS exdb_census_closed`)
		}
		drop()
		t.Cleanup(drop)
		number := func(o canon.Object, name string) int64 {
			t.Helper()
			v, _ := o.Get(name)
			n, ok := v.(canon.Number)
			if !ok {
				t.Fatalf("%s: %v", name, v)
			}
			return int64(n)
		}
		census := func(before int64) (canon.Object, map[string]canon.Object) {
			t.Helper()
			out := h.must("postgres.census@1", obj("cluster", h.cluster(), "beforeTransactionId", before))
			dbs := map[string]canon.Object{}
			for _, d := range list(out, "databases") {
				dbs[text(d.(canon.Object), "name")] = d.(canon.Object)
			}
			return out, dbs
		}
		next := func() int64 {
			n, err := strconv.ParseInt(h.sql(`SELECT pg_snapshot_xmax(pg_current_snapshot())::text`)[0], 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			return n
		}
		_, dbs := census(next())
		base := dbs["postgres"]

		h.sql(`CREATE ROLE exdb_census_old`)
		h.sql(`CREATE DATABASE exdb_census_closed ALLOW_CONNECTIONS false`)
		h.sql(`CREATE TABLE public.census_old AS SELECT g FROM generate_series(1, 500) g`)
		h.sql(`GRANT SELECT, INSERT ON public.census_old TO exdb_census_old`)
		h.sql(`CREATE POLICY p ON public.census_old USING (true)`)
		h.sql(`CREATE TABLE public.census_changed (a int)`)
		h.sql(`CREATE UNLOGGED TABLE public.census_unlogged AS SELECT g FROM generate_series(1, 70) g`)
		h.sql(`ANALYZE public.census_old, public.census_unlogged`)
		// A frozen row keeps its age: it is old, not new.
		h.sql(`VACUUM (FREEZE) pg_catalog.pg_class`)
		at := next()
		h.sql(`CREATE ROLE exdb_census_new`)
		h.sql(`CREATE DATABASE exdb_census_db`)
		h.sql(`CREATE TABLE public.census_new (a int)`)
		h.sql(`GRANT SELECT ON public.census_new, public.census_changed TO exdb_census_new`)
		h.sql(`CREATE POLICY q ON public.census_new USING (true)`)

		out, dbs := census(at)
		if number(out, "nextTransactionId") <= at || number(out, "roles") != number(out, "rolesBefore")+1 {
			t.Fatalf("%s", mustJSON(out))
		}
		if _, listed := dbs["exdb_census_closed"]; listed {
			t.Fatal("a database that accepts no connection was counted")
		}
		if boolOf(dbs["exdb_census_db"], "before") || !boolOf(dbs["postgres"], "before") {
			t.Fatalf("databases: %s", mustJSON(out))
		}
		got := dbs["postgres"]
		for name, want := range map[string]int64{
			"tables": 4, "tablesBefore": 2, // the changed table is left out, never missed
			"policies": 2, "policiesBefore": 1,
			"estimatedRows": 500, "estimatedRowsBefore": 500, // nothing of the unlogged table
		} {
			if n := number(got, name) - number(base, name); n != want {
				t.Errorf("%s: %d more, want %d", name, n, want)
			}
		}
		// The owner's own privileges appear with the first grant.
		if all, before := number(got, "grants"), number(got, "grantsBefore"); before < 2 || all <= before {
			t.Errorf("grants %d, before %d", all, before)
		}
	})
}
