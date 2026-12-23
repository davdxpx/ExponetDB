package hostsetup

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

type quietUnits struct{ running bool }

func (quietUnits) Look() (agentupdate.Look, error) { return agentupdate.Look{}, nil }
func (quietUnits) Stop() error                     { return nil }
func (quietUnits) StopNow() error                  { return nil }
func (quietUnits) Start() error                    { return nil }
func (quietUnits) Reload() error                   { return nil }
func (quietUnits) StartGuard() error               { return nil }
func (u quietUnits) RunActive() (bool, error)      { return u.running, nil }

type wallClock struct{}

func (wallClock) Now() time.Time              { return time.Now() }
func (wallClock) Synchronized() (bool, error) { return true, nil }

func removalHost(t *testing.T) *Host {
	t.Helper()
	h := testHost(t)
	h.Clock = wallClock{}
	h.Updater = &agentupdate.Updater{Lib: h.path(agentupdate.DefaultLib), State: h.path(agentupdate.DefaultState), Units: quietUnits{}}
	return h
}

func write(t *testing.T, h *Host, file, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(h.path(file)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.path(file), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestJobsWithoutAnEndKeepTheAgent(t *testing.T) {
	h := removalHost(t)
	idle := func(give bool) (*Removal, error) {
		p := &Removal{}
		return p, h.checkIdle(p, RemovalOptions{GiveUpJobs: give})
	}
	if _, err := idle(false); err != nil {
		t.Fatalf("no agent state: %v", err)
	}
	dir := h.path(agentState + "/" + state.JournalDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := journal.Init(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := idle(false); err != nil {
		t.Fatalf("no job: %v", err)
	}
	j, err := journal.Open(dir, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	const id = "job_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z"
	if err := errors.Join(j.Accept(journal.Accepted{JobID: id}), j.Start(id)); err != nil {
		t.Fatal(err)
	}
	refused := func(what string) {
		t.Helper()
		if _, err := idle(false); err == nil || !strings.Contains(err.Error(), id) {
			t.Errorf("%s: %v", what, err)
		}
	}
	refused("a running job")
	if err := errors.Join(j.Stated(id, "sha256:"+strings.Repeat("0", 64), "failed"), j.Interrupt(id)); err != nil {
		t.Fatal(err)
	}
	refused("an interrupted job ExponetDB does not know about")
	if p, err := idle(true); err != nil || len(p.Unfinished) != 1 {
		t.Errorf("given up: %v %v", p.Unfinished, err)
	}
	if err := errors.Join(j.Delivered(id), j.Close()); err != nil {
		t.Fatal(err)
	}
	if _, err := idle(false); err != nil {
		t.Errorf("a reported job: %v", err)
	}
	entries, _ := os.ReadDir(dir)
	if err := os.WriteFile(filepath.Join(dir, entries[0].Name()), []byte("broken\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := idle(false); err == nil || !strings.Contains(err.Error(), "cannot be read") {
		t.Errorf("a broken journal: %v", err)
	}
	if _, err := idle(true); err != nil {
		t.Errorf("a broken journal, given up: %v", err)
	}
}

// answers makes psql answer by what is asked.
func answers(t *testing.T, h *Host, f facts, use *roleUse) {
	t.Helper()
	h.LookupUser = func(name string) (User, error) {
		if name == agentUser {
			return User{}, user.UnknownUserError(name)
		}
		return User{UID: 26, GID: 26}, nil
	}
	h.Run = func(_ context.Context, c Command) (string, error) {
		switch sql := c.Args[len(c.Args)-1]; {
		case sql == factsQuery:
			data, err := json.Marshal(f)
			return string(data), err
		case sql == roleUseQuery && use != nil:
			data, err := json.Marshal(use)
			return string(data), err
		case sql == roleUseQuery:
			return "", nil
		}
		return "", errors.New("not asked for")
	}
}

func TestWhatHappensToTheRole(t *testing.T) {
	r := testRecord()
	mine := roleComment(r.ID)
	for name, c := range map[string]struct {
		use                 *roleUse
		record              *Record
		recovery, standbys  bool
		drop, lock, rulesGo bool
	}{
		"its own":                         {use: &roleUse{Comment: mine, Login: true}, record: r, drop: true, rulesGo: true},
		"gone already":                    {record: r, rulesGo: true},
		"it owns something":               {use: &roleUse{Comment: mine, Login: true, Uses: 1}, record: r, lock: true, rulesGo: true},
		"it has members":                  {use: &roleUse{Comment: mine, Login: true, Members: 1}, record: r, lock: true, rulesGo: true},
		"locked by an interrupted run":    {use: &roleUse{Comment: mine, Uses: 1}, record: r, rulesGo: true},
		"somebody else's":                 {use: &roleUse{Comment: "", Login: true}, record: r},
		"of another setup":                {use: &roleUse{Comment: roleComment("x"), Login: true}, record: r},
		"no record":                       {use: &roleUse{Comment: mine, Login: true}},
		"a standby":                       {use: &roleUse{Comment: mine, Login: true}, record: r, recovery: true},
		"a primary with standbys":         {use: &roleUse{Comment: mine, Login: true}, record: r, standbys: true},
		"somebody else's without sign-in": {use: &roleUse{Comment: ""}, record: r, rulesGo: true},
	} {
		t.Run(name, func(t *testing.T) {
			h := removalHost(t)
			write(t, h, testHba, hbaLines+"local all all peer\n")
			write(t, h, testIdent, identLines)
			cluster := goodCluster()
			f := cluster.facts
			f.Recovery, f.Standbys = c.recovery, c.standbys
			answers(t, h, f, c.use)
			a, err := h.assess(context.Background(), &cluster, c.record)
			if err != nil {
				t.Fatal(err)
			}
			if a.drop != c.drop || a.lock != c.lock || a.hba != c.rulesGo || a.ident != c.rulesGo {
				t.Errorf("%+v", a)
			}
			if stays := c.use != nil && !c.drop; stays != strings.Contains(strings.Join(a.kept, "\n"), "the role ") {
				t.Errorf("kept: %q", a.kept)
			}
		})
	}
}

func TestOnlyWholeLinesOfTheSetupGo(t *testing.T) {
	h := removalHost(t)
	const others = "local all all peer\r\nhost all all all scram-sha-256"
	changed := strings.Replace(hbaLines, "reject", "trust", 1)
	write(t, h, testHba, "# above\n"+hbaLines+others)
	write(t, h, testIdent, changed)
	undo, err := h.removeLines(testHba, hbaLines)
	if err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(h.path(testHba)); string(data) != "# above\n"+others {
		t.Errorf("%q", data)
	}
	if err := undo(); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(h.path(testHba)); string(data) != "# above\n"+hbaLines+others {
		t.Errorf("undone: %q", data)
	}
	cluster := goodCluster()
	f := cluster.facts
	f.Hba = testIdent // a file whose lines somebody changed
	answers(t, h, f, nil)
	a, err := h.assess(context.Background(), &cluster, testRecord())
	if err != nil || a.hba || !strings.Contains(strings.Join(a.kept, "\n"), "not as the setup wrote them") {
		t.Errorf("%+v %v", a, err)
	}
}

func TestALinkOfSomebodyElseStays(t *testing.T) {
	h := removalHost(t)
	l := agentupdate.Links()[0]
	if goes, err := h.linkGoes(l); err != nil || !goes {
		t.Errorf("none: %v %v", goes, err)
	}
	if err := os.MkdirAll(filepath.Dir(h.path(l[0])), 0o755); err != nil {
		t.Fatal(err)
	}
	for target, want := range map[string]bool{l[1]: true, "/opt/mine": false, "": false} {
		_ = os.Remove(h.path(l[0]))
		var err error
		if target == "" {
			err = os.WriteFile(h.path(l[0]), nil, 0o755)
		} else {
			err = os.Symlink(target, h.path(l[0]))
		}
		if err != nil {
			t.Fatal(err)
		}
		if goes, err := h.linkGoes(l); err != nil || goes != want {
			t.Errorf("%q: %v %v", target, goes, err)
		}
	}
}
