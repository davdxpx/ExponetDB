package helper

import (
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgcensus"
)

func TestOutcomeForEachMajor(t *testing.T) {
	check := func(name string) canon.Value {
		return canon.Object{{Name: "check", Value: canon.String(name)}, {Name: "outcome", Value: canon.String("passed")}}
	}
	census := censusValue(&censusItem{NextTransactionID: 800, Roles: 1, Databases: []censusDatabase{{Name: "app", Tables: 1, Rows: 2}}})
	recorded := canon.Object{{Name: "checks", Value: canon.Array{check("probe_simple"), check("census")}}, {Name: "census", Value: census}}

	first, _ := outcomeFor("run.status@1", recorded).(canon.Object)
	if _, has := first.Get("census"); has {
		t.Fatal("run.status@1 states a census it does not know")
	}
	if checks, _ := first.Get("checks"); len(checks.(canon.Array)) != 1 {
		t.Fatalf("run.status@1 states the census check: %v", checks)
	}
	second, _ := outcomeFor(runStatusCensus, recorded).(canon.Object)
	if got, _ := second.Get("census"); got == (canon.Null{}) {
		t.Fatal("run.status@2 lost the census")
	}
	// A run an earlier helper recorded has none, and says so.
	old, _ := outcomeFor(runStatusCensus, canon.Object{{Name: "checks", Value: canon.Array{}}}).(canon.Object)
	if got, has := old.Get("census"); !has || got != (canon.Null{}) {
		t.Fatalf("an earlier run states the census %v", got)
	}
}

func TestCensusValueRefusesWhatTheContractDoes(t *testing.T) {
	long := make([]byte, 64)
	for i := range long {
		long[i] = 'x'
	}
	for name, c := range map[string]*censusItem{
		"none":           nil,
		"negative roles": {Roles: -1},
		"negative rows":  {Databases: []censusDatabase{{Name: "a", Rows: -1}}},
		"unsafe integer": {Databases: []censusDatabase{{Name: "a", Rows: maxSafeInteger + 1}}},
		"no name":        {Databases: []censusDatabase{{}}},
		"long name":      {Databases: []censusDatabase{{Name: string(long)}}},
		"too many":       {Databases: make([]censusDatabase, pgcensus.MaxDatabases+1)},
	} {
		// Each is refused for what its name says, not for a missing transaction id.
		if c != nil {
			c.NextTransactionID = 800
		}
		if _, null := censusValue(c).(canon.Null); !null {
			t.Errorf("%s: not refused", name)
		}
	}
	if _, null := censusValue(&censusItem{Roles: 1}).(canon.Null); !null {
		t.Error("a census that does not date the restored state: not refused")
	}
}
