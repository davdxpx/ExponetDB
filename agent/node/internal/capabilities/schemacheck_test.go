package capabilities

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agent"
)

// asksFirst says of every capability whether it asks, before it begins, if the
// system schema of the database is a superuser's alone (Env.session); "" does,
// anything else is why not. A new capability has to be put in here.
var asksFirst = map[string]string{
	"postgres.reload@2":             "",
	"postgres.restart.plan@2":       "",
	"postgres.restart@1":            "",
	"postgres.config.inspect@2":     "",
	"postgres.config.plan@2":        "",
	"postgres.config.apply@2":       "",
	"postgres.hba.inspect@2":        "",
	"postgres.hba.apply@2":          "",
	"postgres.tls.inspect@1":        "",
	"postgres.tls.plan@1":           "",
	"postgres.tls.rotate@1":         "",
	"postgres.roles.inspect@2":      "",
	"postgres.roles.plan@2":         "",
	"postgres.roles.apply@2":        "",
	"postgres.extensions.inspect@1": "",
	"postgres.extensions.apply@1":   "",
	"postgres.extensions.inspect@2": "",
	"postgres.extensions.apply@2":   "",
	"disk.stats@1":                  "", // with a cluster
	"log.inspect@2":                 "", // of PostgreSQL
	"wal.status@1":                  "",

	// Their statements give every argument the exact type and read no view.
	"postgres.status@1":    "says whether the server runs, also then",
	"wal.archive_status@1": "the restore points of the backups count on it",
	// Its counters are those of @1; the files that wait stay unknown.
	"wal.archive_status@2": "the restore points of the backups count on it",

	"system.health@1":          noDatabase,
	"system.reboot_required@1": noDatabase,
	"memory.stats@1":           noDatabase,
	"cpu.stats@1":              noDatabase,
	"service.status@1":         noDatabase,
	"packages.audit@1":         noDatabase,
	"packages.plan_update@1":   noDatabase,

	"backup.list@1":     ofTheEngine,
	"backup.list@2":     ofTheEngine,
	"backup.timers@1":   ofTheEngine,
	"backup.run@1":      ofTheEngine,
	"backup.verify@1":   ofTheEngine,
	"backup.verify@2":   ofTheEngine,
	"backup.expire@1":   ofTheEngine,
	"run.status@1":      ofTheEngine,
	"run.status@2":      ofTheEngine,
	"run.cancel@1":      ofTheEngine,
	"restore.prepare@1": ofTheEngine,
	"restore.execute@1": ofTheEngine,
	"restore.execute@2": ofTheEngine,
	"restore.verify@1":  ofTheEngine,
	"restore.discard@1": ofTheEngine,
}

const (
	noDatabase  = "opens no session on a database"
	ofTheEngine = "the helper does it with the backup engine: a backup must not wait for this; the agent opens no session"
)

func TestEveryCapabilityIsSortedByWhetherItAsksFirst(t *testing.T) {
	var keys []string
	for _, c := range All(&Env{}) {
		keys = append(keys, c.Key())
		if _, ok := asksFirst[c.Key()]; !ok {
			t.Errorf("%s is not in asksFirst", c.Key())
		}
	}
	for key := range asksFirst {
		if !slices.Contains(keys, key) {
			t.Errorf("asksFirst has %s, which does not exist", key)
		}
	}
}

// Backups by a timer, the helper and the update of the agent never ask, so
// that a refusal cannot keep them from running.
func TestOnlyJobsAndTheSetupAskForTheSystemSchema(t *testing.T) {
	var found []string
	err := filepath.WalkDir("../..", func(file string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(file, ".go") || strings.HasSuffix(file, "_test.go") {
			return err
		}
		data, err := os.ReadFile(file)
		if strings.Contains(string(data), "SystemSchema") {
			found = append(found, filepath.ToSlash(strings.TrimPrefix(file, "../../")))
		}
		// These work without a session of their own.
		for _, dir := range []string{"internal/agent/", "internal/agentupdate/"} {
			if strings.Contains(filepath.ToSlash(file), dir) && strings.Contains(string(data), "internal/pgwire") {
				t.Errorf("%s opens sessions", file)
			}
		}
		return err
	})
	want := []string{"internal/capabilities/env.go", "internal/capabilities/extensions.go", "internal/capabilities/services.go", "internal/hostsetup/postgres.go", "internal/hostsetup/remove.go",
		"internal/hostsetup/setup.go", "internal/pgwire/pgwire.go"}
	if err != nil || !slices.Equal(found, want) {
		t.Errorf("%v %q", err, found)
	}
}

// A call with one value names its type, and what does not ask reads no view:
// then it means PostgreSQL's own function or table and nothing else.
func TestStatementsNameTheTypeOfALoneValue(t *testing.T) {
	alone := regexp.MustCompile(`\w+\(\s*(?:[Ee]?'[^']*'|\$\d+)\s*\)`)
	for _, dir := range []string{".", "../hostsetup"} {
		files, err := filepath.Glob(dir + "/*.go")
		if err != nil || len(files) == 0 {
			t.Fatal(err)
		}
		for _, file := range files {
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			if strings.HasSuffix(file, "_test.go") {
				continue
			}
			// Asked only after the check, in the words of the Control Plane.
			checked := strings.NewReplacer(archivingBusySQL, "", archivingSQL, "").Replace(string(data))
			if m := alone.FindAllString(checked, -1); m != nil {
				t.Errorf("%s: %q", file, m)
			}
			if strings.Contains(string(data), "last_archived_wal, last_archived_time, last_failed_wal, last_failed_time FROM") &&
				!strings.Contains(string(data), "FROM pg_catalog.pg_stat_get_archiver()`") {
				t.Errorf("%s: wal.archive_status reads a view", file)
			}
		}
	}
}

// An operation counts as begun by a step that is running. A job that only
// reads has no step to begin with, whatever it calls, so it journals none.
func TestAJobThatOnlyReadsJournalsNoBeginning(t *testing.T) {
	reads := 0
	for _, c := range All(&Env{}) {
		if c.EffectStep() != "" {
			continue // TestEffectStepsAreTheContracts holds which have one
		}
		reads++
		run := agent.NewRun(c.EffectStep(), time.Now, nil, func(_ int, name, state string) error {
			t.Errorf("%s: step %s is %s", c.Key(), name, state)
			return nil
		})
		if err := run.BeginEffect(); err != nil || len(run.Steps()) != 0 {
			t.Errorf("%s: %v, steps %v", c.Key(), err, run.Steps())
		}
	}
	if reads == 0 {
		t.Error("no capability only reads")
	}
}
