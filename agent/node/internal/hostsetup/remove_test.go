package hostsetup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

type quietUnits struct{ running, active bool }

func (u quietUnits) Look() (agentupdate.Look, error) {
	return agentupdate.Look{AgentActive: u.active}, nil
}
func (quietUnits) Stop() error                { return nil }
func (quietUnits) StopNow() error             { return nil }
func (quietUnits) Start() error               { return nil }
func (quietUnits) Reload() error              { return nil }
func (quietUnits) StartGuard() error          { return nil }
func (u quietUnits) RunActive() (bool, error) { return u.running, nil }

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
		return p, h.checkIdle(context.Background(), p, RemovalOptions{GiveUpJobs: give})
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
	// A removal began and the host was restarted: with its unit still there,
	// the agent came back and may have taken this job.
	again := func() error {
		r := testRecord()
		r.Removal = &RecordRemoval{}
		return h.checkIdle(context.Background(), &Removal{Record: r}, RemovalOptions{})
	}
	if err := again(); err != nil {
		t.Errorf("without its unit: %v", err)
	}
	write(t, h, agentUnit, "")
	if err := again(); err == nil || !strings.Contains(err.Error(), id) {
		t.Errorf("with its unit: %v", err)
	}
	if err := os.Remove(h.path(agentUnit)); err != nil {
		t.Fatal(err)
	}
	h.Updater.Units = quietUnits{active: true}
	if err := again(); err == nil || !strings.Contains(err.Error(), id) {
		t.Errorf("running: %v", err)
	}
	h.Updater.Units = quietUnits{}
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
		foreign, included   bool
		drop, lock, rulesGo bool
	}{
		"its own":                          {use: &roleUse{Comment: mine, Login: true}, record: r, drop: true, rulesGo: true},
		"gone already":                     {record: r, rulesGo: true},
		"it owns something":                {use: &roleUse{Comment: mine, Login: true, Uses: 1}, record: r, lock: true, rulesGo: true},
		"it has members":                   {use: &roleUse{Comment: mine, Login: true, Members: 1}, record: r, lock: true, rulesGo: true},
		"locked by an interrupted run":     {use: &roleUse{Comment: mine, Uses: 1}, record: r, rulesGo: true},
		"somebody else's":                  {use: &roleUse{Comment: "", Login: true}, record: r},
		"of another setup":                 {use: &roleUse{Comment: roleComment("x"), Login: true}, record: r},
		"no record":                        {use: &roleUse{Comment: mine, Login: true}},
		"a standby":                        {use: &roleUse{Comment: roleComment("primary"), Login: true}, record: r, recovery: true},
		"a standby, locked by its primary": {use: &roleUse{Comment: roleComment("primary")}, record: r, recovery: true},
		"a rule of somebody else":          {use: &roleUse{Comment: mine, Login: true}, record: r, foreign: true},
		"a rule in an included file":       {use: &roleUse{Comment: mine, Login: true}, record: r, included: true},
		"a primary with standbys":          {use: &roleUse{Comment: mine, Login: true}, record: r, standbys: true},
		"somebody else's without sign-in":  {use: &roleUse{Comment: ""}, record: r, rulesGo: true},
	} {
		t.Run(name, func(t *testing.T) {
			h := removalHost(t)
			write(t, h, testHba, hbaLines+"local all all peer\n")
			write(t, h, testIdent, identLines)
			if c.foreign {
				write(t, h, testHba, hbaLines+"local all exponetdb_node peer map=other\n")
			}
			cluster := goodCluster()
			f := cluster.facts
			f.Recovery, f.Standbys = c.recovery, c.standbys
			if c.included {
				f.Foreign = []string{"/etc/postgresql/16/main/extra.conf"}
			}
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

func TestABlockCountsOnlyFromTheStartOfALine(t *testing.T) {
	for _, c := range []struct {
		data, rest string
		found      bool
	}{
		{"", "", false},
		{hbaLines, "", true},
		{hbaLines + hbaLines + "x", "x", true},
		{"x\n" + hbaLines + "y\n", "x\ny\n", true},
		{"# " + hbaLines + "local all postgres peer\n", "# " + hbaLines + "local all postgres peer\n", false},
	} {
		if rest, found := without([]byte(c.data), hbaLines); string(rest) != c.rest || found != c.found {
			t.Errorf("%q: %q %v", c.data, rest, found)
		}
	}
}

func TestAClusterThatCannotBeAskedIsNeverPassedOver(t *testing.T) {
	h := removalHost(t)
	write(t, h, testHba, hbaLines)
	write(t, h, testIdent, "")
	stopped := Cluster{LocalName: "16/main"}
	if _, err := h.outOfReach(context.Background(), &Removal{}, &stopped); err == nil {
		t.Error("a stopped cluster with the rules, unknown to the record")
	}
	p := &Removal{}
	if skip, err := h.outOfReach(context.Background(), p, &Cluster{LocalName: "16/main", Online: true, Unfit: "x"}); err != nil || !skip || len(p.Kept) != 1 {
		t.Errorf("an unsupported one: %v %v %q", skip, err, p.Kept)
	}
	write(t, h, testHba, "# exponetdb_node\n")
	p = &Removal{}
	if skip, err := h.outOfReach(context.Background(), p, &stopped); err != nil || !skip || len(p.Kept) != 0 {
		t.Errorf("one without anything: %v %v %q", skip, err, p.Kept)
	}
	p = &Removal{Record: testRecord()}
	h.lookElsewhere(p, nil)
	if len(p.Kept) != 1 || !strings.Contains(p.Kept[0], "renamed or dropped") {
		t.Errorf("gone: %q", p.Kept)
	}
}

// A cluster that lets nobody in is passed over only when nothing of the agent
// can be in it.
func TestAClosedClusterIsUnrelatedOnlyWithoutAnyTrace(t *testing.T) {
	for name, c := range map[string]struct {
		hba, listed string
		want        bool
	}{
		"plain":                       {"# include @authcomment@ exponetdb_node\nlocal all all scram-sha-256\n", "16/main", true},
		"the role":                    {"local all exponetdb_node peer\n", "16/main", false},
		"another file":                {"include access.conf\n", "16/main", false},
		"a list of users in a file":   {"local all admins,@users peer\n", "16/main", false},
		"one of the setup is missing": {"local all all scram-sha-256\n", "16/other", false},
	} {
		h := removalHost(t)
		const hba, ident = "/etc/postgresql/16/two/pg_hba.conf", "/etc/postgresql/16/two/pg_ident.conf"
		write(t, h, lsclusters, "")
		write(t, h, hba, c.hba)
		write(t, h, ident, "")
		h.LookupUser = func(string) (User, error) { return User{UID: 26, GID: 26}, nil }
		h.Run = func(_ context.Context, r Command) (string, error) {
			switch last := r.Args[len(r.Args)-1]; {
			case r.Path == lsclusters:
				version, cluster, _ := strings.Cut(c.listed, "/")
				return version + " " + cluster + " 5432 online postgres /var/lib/postgresql/" + c.listed + " /var/log/x\n", nil
			case last == "hba_file":
				return hba + "\n", nil
			case last == "ident_file":
				return ident + "\n", nil
			}
			return "", errors.New("no password supplied")
		}
		p := &Removal{Record: testRecord()}
		skip, err := h.outOfReach(context.Background(), p, &Cluster{LocalName: "16/two", Owner: "postgres", Online: true})
		if err != nil || skip != c.want || (len(p.Kept) == 1) != c.want {
			t.Errorf("%s: %v %v %q", name, skip, err, p.Kept)
		}
	}
}

type exitCode int

func (e exitCode) Error() string { return "exit" }
func (e exitCode) ExitCode() int { return int(e) }

func TestOnlyAClearAnswerSaysThatTheGroupIsNotThere(t *testing.T) {
	h := testHost(t)
	for _, c := range []struct {
		err          error
		there, fails bool
	}{{nil, true, false}, {exitCode(2), false, false}, {exitCode(1), false, true}, {errors.New("no answer"), false, true}} {
		h.Run = func(context.Context, Command) (string, error) {
			if c.err != nil {
				return "", fmt.Errorf("getent: %w", c.err)
			}
			return "", nil
		}
		if there, err := h.groupThere(context.Background()); there != c.there || (err != nil) != c.fails {
			t.Errorf("%v: %v %v", c.err, there, err)
		}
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
