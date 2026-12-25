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
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

const (
	testHba   = "/etc/postgresql/16/main/pg_hba.conf"
	testIdent = "/etc/postgresql/16/main/pg_ident.conf"
)

func testHost(t *testing.T) *Host {
	t.Helper()
	root := t.TempDir()
	for _, dir := range []string{"/var/lib", "/etc/postgresql/16/main"} {
		if err := os.MkdirAll(root+dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return &Host{Root: root, OwnerUID: os.Getuid(), Say: func(string, ...any) {}, ConnectWithin: time.Second}
}

func testRecord() *Record {
	id := strings.Repeat("0", 26)
	return &Record{Schema: RecordSchema, ID: strings.Repeat("ab", 16), Version: "1.0.0", UID: -1,
		Files:    map[string][]string{configPath: {digest(nil)}},
		Clusters: []RecordCluster{{LocalName: "16/main", HbaFile: testHba, IdentFile: testIdent}},
		Node:     RecordNode{InstallationID: "ins_" + id, ServerID: "srv_" + id, Gateway: "https://10.30.0.1:7443", JobKeys: []string{"sha256:x"}}}
}

func TestRecordIsReadBackAsWritten(t *testing.T) {
	h := testHost(t)
	if r, err := h.LoadRecord(); r != nil || err != nil {
		t.Fatalf("a new host: %v, %v", r, err)
	}
	want := testRecord()
	if err := h.saveRecord(want); err != nil {
		t.Fatal(err)
	}
	got, err := h.LoadRecord()
	if err != nil {
		t.Fatal(err)
	}
	a, _ := json.Marshal(want)
	b, _ := json.Marshal(got)
	if string(a) != string(b) {
		t.Fatalf("%s\n%s", a, b)
	}
}

// The record decides what is removed with administrator rights later.
func TestRecordOfSomebodyElseIsRefused(t *testing.T) {
	edit := func(change func(string) string) func(t *testing.T, h *Host) {
		return func(t *testing.T, h *Host) {
			data, err := os.ReadFile(h.path(recordPath))
			if err != nil {
				t.Fatal(err)
			}
			after := change(string(data))
			if after == string(data) {
				t.Fatal("the test changed nothing")
			}
			if err := os.WriteFile(h.path(recordPath), []byte(after), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	replace := func(from, to string) func(t *testing.T, h *Host) {
		return edit(func(s string) string { return strings.Replace(s, from, to, 1) })
	}
	chmod := func(path string, mode os.FileMode) func(t *testing.T, h *Host) {
		return func(t *testing.T, h *Host) {
			if err := os.Chmod(h.path(path), mode); err != nil {
				t.Fatal(err)
			}
		}
	}
	for name, damage := range map[string]func(t *testing.T, h *Host){
		"others can write the file":      chmod(recordPath, 0o602),
		"others can read the file":       chmod(recordPath, 0o604),
		"others can write the directory": chmod(recordDirectory, 0o777),
		"a link": func(t *testing.T, h *Host) {
			real := h.path(recordPath)
			if err := os.Rename(real, real+".real"); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(real+".real", real); err != nil {
				t.Fatal(err)
			}
		},
		"an unknown member":       replace(`"user"`, `"more": 1, "user"`),
		"a member twice":          replace(`"user"`, `"user": true, "user"`),
		"another schema":          replace("setup/v1", "setup/v2"),
		"a file of the system":    replace(configPath, "/etc/passwd"),
		"an access file outside":  replace(testHba, "/etc/shadow"),
		"an access file by a way": replace(testHba, "/etc/postgresql/../shadow"),
		"cut off":                 edit(func(s string) string { return s[:len(s)/2] }),
	} {
		t.Run(name, func(t *testing.T) {
			h := testHost(t)
			if err := h.saveRecord(testRecord()); err != nil {
				t.Fatal(err)
			}
			damage(t, h)
			if r, err := h.LoadRecord(); err == nil || r != nil {
				t.Fatalf("accepted: %+v", r)
			}
		})
	}
}

func TestAddLinesAndTheWayBack(t *testing.T) {
	h := testHost(t)
	if err := h.saveRecord(testRecord()); err != nil {
		t.Fatal(err)
	}
	const before = "local all postgres peer\nno newline at the end"
	file := h.path(testHba)
	if err := os.WriteFile(file, []byte(before), 0o640); err != nil {
		t.Fatal(err)
	}
	read := func(path string) string {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	undo, err := h.addLines(testHba, hbaLines, "copy")
	if err != nil {
		t.Fatal(err)
	}
	if got := read(file); got != hbaLines+before {
		t.Fatalf("%q", got)
	}
	if got := read(h.path(recordDirectory + "/copy")); got != before {
		t.Fatalf("the copy: %q", got)
	}
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o640 {
		t.Fatalf("%v %v", info.Mode(), err)
	}
	if err := undo(); err != nil || read(file) != before {
		t.Fatalf("%v, %q", err, read(file))
	}
	// Somebody else's change is never overwritten.
	if undo, err = h.addLines(testHba, hbaLines, "copy"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("other"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := undo(); err == nil || read(file) != "other" {
		t.Fatalf("%v, %q", err, read(file))
	}
	// Neither is a file behind a link.
	if err := os.Rename(file, file+".real"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(file+".real", file); err != nil {
		t.Fatal(err)
	}
	if _, err := h.addLines(testHba, hbaLines, "copy"); err == nil {
		t.Fatal("a link was followed")
	}
}

func goodCluster() Cluster {
	return Cluster{LocalName: "16/main", Major: 16, Port: 5432, Online: true, Owner: "postgres", facts: facts{
		Hba: testHba, Ident: testIdent, Config: "/etc/postgresql/16/main/postgresql.conf",
		Data: "/var/lib/postgresql/16/main", Sockets: "/var/run/postgresql, /tmp",
		Cert: "/etc/ssl/certs/ssl-cert-snakeoil.pem", Key: "/etc/ssl/private/ssl-cert-snakeoil.key"}}
}

func TestWhichClustersFit(t *testing.T) {
	c := goodCluster()
	if err := c.fits(nil); err != nil {
		t.Fatal(err)
	}
	role := func(super, login bool) func(*Cluster) {
		return func(c *Cluster) {
			data, _ := json.Marshal(map[string]any{"role": map[string]any{"super": super, "login": login}})
			if err := json.Unmarshal(data, &c.facts); err != nil {
				t.Fatal(err)
			}
		}
	}
	standby := goodCluster()
	role(true, true)(&standby)
	standby.facts.Recovery = true
	if err := standby.fits(nil); err != nil {
		t.Errorf("a standby that has the role: %v", err)
	}
	for want, change := range map[string]func(*Cluster){
		"not below /etc/postgresql":        func(c *Cluster) { c.facts.Hba = "/srv/pg_hba.conf" },
		"no local socket":                  func(c *Cluster) { c.facts.Sockets = "" },
		"pg_hba.conf has an error":         func(c *Cluster) { c.facts.HbaErrors = []string{"x"} },
		"pg_ident.conf has an error":       func(c *Cluster) { c.facts.IdentErrors = []string{"x"} },
		"over the network":                 func(c *Cluster) { c.facts.HostRules = 1 },
		"for other users already":          func(c *Cluster) { c.facts.OtherMappings = 1 },
		"is no superuser that may sign in": role(false, true),
		"set up its primary first":         func(c *Cluster) { c.facts.Recovery = true },
	} {
		c := goodCluster()
		change(&c)
		if err := c.fits(nil); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
	}
	other := &RecordCluster{LocalName: "16/main", HbaFile: testHba + "x", IdentFile: testIdent}
	if err := c.fits(other); err == nil {
		t.Error("other files than the interrupted setup's")
	}
}

func TestConfigurationNamesOnlyTheClustersOwnCertificate(t *testing.T) {
	c := goodCluster()
	p := &Plan{Clusters: []Cluster{c}}
	data, err := p.configuration()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "tls") || !strings.Contains(string(data), `"socketDirectory": "/var/run/postgresql"`) {
		t.Errorf("%s", data)
	}
	p.Clusters[0].facts.Cert = "/etc/postgresql/16/main/server.crt"
	p.Clusters[0].facts.Key = "/etc/postgresql/16/main/server.key"
	if data, err = p.configuration(); err != nil || !strings.Contains(string(data), `"tlsKeyFile": "/etc/postgresql/16/main/server.key"`) {
		t.Errorf("%v %s", err, data)
	}
}

func TestClustersOfTheHost(t *testing.T) {
	h := testHost(t)
	if _, err := h.clusters(context.Background()); err == nil {
		t.Error("a host without pg_lsclusters")
	}
	if err := os.MkdirAll(filepath.Dir(h.path(lsclusters)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.path(lsclusters), nil, 0o755); err != nil {
		t.Fatal(err)
	}
	answer := ""
	h.Run = func(context.Context, Command) (string, error) { return answer, nil }
	answer = "16  main 5432 online,recovery postgres /data/16 /log\n17  two  5433 down postgres /data/17 /log\n" +
		"9.6 old 5434 online postgres /d /l\n15 main 5435 online postgres /d /l\n16 Prod 5436 down postgres /d /l\n"
	got, err := h.clusters(context.Background())
	if err != nil || len(got) != 5 || !got[0].Online || got[1].Online || got[1].LocalName != "17/two" || got[1].Port != 5433 {
		t.Errorf("%+v %v", got, err)
	}
	for i, want := range []string{"", "", "version 9.6 is too old", "version 15 is too old", "does not support its name"} {
		if unfit := got[i].Unfit; !strings.Contains(unfit, want) || (want == "") != (unfit == "") {
			t.Errorf("%s: %q", got[i].LocalName, unfit)
		}
	}
	answer = "16 main"
	if _, err := h.clusters(context.Background()); err == nil {
		t.Error("a line that is cut off")
	}
}

// fakePostgres answers pg_lsclusters and psql for clusters that all look like goodCluster.
func fakePostgres(t *testing.T, h *Host, lines string) {
	t.Helper()
	for path, text := range map[string]string{lsclusters: "", testHba: "", testIdent: "", "/etc/postgresql/16/main/postgresql.conf": "include_dir = 'conf.d'\n"} {
		if err := os.MkdirAll(filepath.Dir(h.path(path)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(h.path(path), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	h.LookupUser = func(name string) (User, error) {
		if name == agentUser {
			return User{}, user.UnknownUserError(name)
		}
		return User{UID: 26, GID: 26}, nil
	}
	h.Run = func(_ context.Context, c Command) (string, error) {
		switch filepath.Base(c.Path) {
		case "pg_lsclusters":
			return lines, nil
		case "psql":
			if c.Args[len(c.Args)-1] == pgwire.SystemSchemaSQL {
				return "own", nil
			}
			data, err := json.Marshal(goodCluster().facts)
			return string(data), err
		}
		return "", errors.New("not here")
	}
}

func TestWhichClustersAreChosen(t *testing.T) {
	const two = "16 main 5432 online postgres /d /l\n16 two 5433 online postgres /d /l\n15 old 5434 online postgres /d /l\n16 Prod 5435 down postgres /d /l\n"
	begun := &Record{Clusters: []RecordCluster{{LocalName: "16/main", HbaFile: testHba, IdentFile: testIdent}}}
	gone := &Record{Clusters: []RecordCluster{{LocalName: "17/gone", HbaFile: testHba, IdentFile: testIdent}}}
	for name, c := range map[string]struct {
		record  *Record
		names   []string
		chosen  string
		refusal string
	}{
		"every one that fits":                    {nil, nil, "16/main 16/two", ""},
		"the named one":                          {nil, []string{"16/two"}, "16/two", ""},
		"a named one that is too old":            {nil, []string{"15/old"}, "", "too old"},
		"a named one without support":            {nil, []string{"16/Prod"}, "", "does not support"},
		"those of the interrupted setup":         {begun, nil, "16/main", ""},
		"one more than before":                   {begun, []string{"16/two"}, "16/main 16/two", ""},
		"the interrupted setup's one is no more": {gone, nil, "16/main 16/two", ""},
	} {
		h := testHost(t)
		fakePostgres(t, h, two)
		plan := &Plan{Record: c.record}
		err := h.choose(context.Background(), plan, c.names)
		var chosen []string
		for _, c := range plan.Clusters {
			chosen = append(chosen, c.LocalName)
		}
		if c.refusal == "" && (err != nil || strings.Join(chosen, " ") != c.chosen) || c.refusal != "" && (err == nil || !strings.Contains(err.Error(), c.refusal)) {
			t.Errorf("%s: %v %v", name, chosen, err)
		}
	}
	// A link in the place of an access file is found before anything changes.
	h := testHost(t)
	fakePostgres(t, h, two)
	if err := os.Remove(h.path(testHba)); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("elsewhere", h.path(testHba)); err != nil {
		t.Fatal(err)
	}
	if err := h.choose(context.Background(), &Plan{}, []string{"16/main"}); err == nil || !strings.Contains(err.Error(), "has to be a plain file") {
		t.Errorf("a link: %v", err)
	}
}

// What somebody wrote while the setup worked is never lost.
func TestAddLinesSeesALateChange(t *testing.T) {
	h := testHost(t)
	if err := h.saveRecord(testRecord()); err != nil {
		t.Fatal(err)
	}
	file := h.path(testHba)
	if err := os.WriteFile(file, []byte("before\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	fsafe.FaultHook = func(step fsafe.Step, _, name string) error {
		if step == fsafe.AfterFileSync && name == "pg_hba.conf" {
			return os.WriteFile(file, []byte("late\n"), 0o640)
		}
		return nil
	}
	defer func() { fsafe.FaultHook = nil }()
	_, err := h.addLines(testHba, hbaLines, "copy")
	data, _ := os.ReadFile(file)
	if !errors.Is(err, fsafe.ErrChanged) || string(data) != "late\n" {
		t.Errorf("%v %q", err, data)
	}
	if entries, _ := os.ReadDir(filepath.Dir(file)); len(entries) != 1 {
		t.Errorf("a temporary file stayed: %v", entries)
	}
}

func TestAUserThatExistsAlready(t *testing.T) {
	h := testHost(t)
	h.LookupUser = func(string) (User, error) { return User{UID: 900, GID: 900}, nil }
	for shell, fine := range map[string]bool{"/usr/sbin/nologin": true, "/bin/false": true, "/bin/bash": false, "": false} {
		h.Run = func(context.Context, Command) (string, error) {
			return "exponetdb-node:x:900:900:ExponetDB node agent:/var/lib/exponetdb-node:" + shell + "\n", nil
		}
		u, err := h.agentUser(context.Background(), nil)
		if err != nil || !u.there || u.ours || (u.fits() == nil) != fine {
			t.Errorf("%q: %+v %v", shell, u, err)
		}
	}
	entry := "exponetdb-node:x:900:900:ExponetDB node agent:/var/lib/exponetdb-node:/usr/sbin/nologin\n"
	h.Run = func(context.Context, Command) (string, error) { return entry, nil }
	for name, c := range map[string]struct {
		uid    int
		entry  string
		theirs bool
	}{
		"the setup's own":                    {900, entry, false},
		"another one since":                  {901, entry, true},
		"another one with the same id":       {900, strings.Replace(entry, "ExponetDB node agent", "A person", 1), true},
		"cut off before its id was recorded": {-1, entry, false},
		"somebody else's then":               {-1, strings.Replace(entry, "/var/lib", "/home", 1), true},
	} {
		entry = c.entry
		if u, err := h.agentUser(context.Background(), &Record{User: true, UID: c.uid}); u.ours == c.theirs || err != nil {
			t.Errorf("%s: %+v %v", name, u, err)
		}
	}
}

func TestFilesSomebodyChangedAreKept(t *testing.T) {
	h := testHost(t)
	if err := os.MkdirAll(h.path(configDirectory), 0o755); err != nil {
		t.Fatal(err)
	}
	plan := &Plan{Record: testRecord(), Clusters: []Cluster{goodCluster()}}
	ours, err := plan.configuration()
	if err != nil {
		t.Fatal(err)
	}
	if err := h.saveRecord(plan.Record); err != nil {
		t.Fatal(err)
	}
	if err := h.place(plan.Record, configPath, ours); err != nil {
		t.Fatal(err)
	}
	// Another version's content over its own, as after an interruption.
	if err := h.place(plan.Record, configPath, append(ours, '\n')); err != nil {
		t.Fatal(err)
	}
	if err := h.unchangedSince(plan, ours); err != nil || plan.keepConfig {
		t.Fatalf("its own file: %v %v", err, plan.keepConfig)
	}
	for text, want := range map[string]string{
		strings.Replace(string(ours), `"disabledCapabilities": []`, `"disabledCapabilities": ["packages.plan_update@1"]`, 1): "",
		strings.ReplaceAll(string(ours), "16/main", "16/other"):                                                              "lacks PostgreSQL 16/main",
		"nonsense": "not valid",
	} {
		plan.keepConfig = false
		if err := os.WriteFile(h.path(configPath), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		err := h.unchangedSince(plan, ours)
		if want == "" && (err != nil || !plan.keepConfig) || want != "" && (err == nil || !strings.Contains(err.Error(), want)) {
			t.Errorf("%q: %v", want, err)
		}
		if err := h.place(plan.Record, configPath, ours); err == nil {
			t.Error("somebody else's file was replaced")
		}
	}
}

func TestAWrongTokenIsCorrectedOnlyWhileNothingCameOfIt(t *testing.T) {
	h := testHost(t)
	r := testRecord()
	if err := h.notEnrolled(r); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(h.path(agentState), 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := os.Create(h.path(agentState + "/lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := h.notEnrolled(r); err != nil {
		t.Fatalf("a lock nobody holds: %v", err)
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	if err := h.notEnrolled(r); err == nil || !strings.Contains(err.Error(), "still enrolling") {
		t.Errorf("a running enrollment: %v", err)
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.path(statePath), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := h.notEnrolled(r); err == nil || !strings.Contains(err.Error(), "meanwhile") {
		t.Errorf("a finished enrollment: %v", err)
	}
}

// An enrollment outlives a setup that was killed: the next one waits for it.
func TestEnrollWaitsForTheOneStillRunning(t *testing.T) {
	h := testHost(t)
	h.LookupUser = func(string) (User, error) { return User{UID: os.Getuid(), GID: os.Getgid()}, nil }
	runs := 0
	h.Run = func(context.Context, Command) (string, error) {
		runs++
		if runs == 1 {
			return "", fmt.Errorf("exponetdb-node: exit status 1: %w", state.ErrLocked)
		}
		return "", errors.New("the token was used")
	}
	err := h.enroll(context.Background(), &Plan{}, testRecord())
	if runs != 2 || err == nil || !strings.Contains(err.Error(), "may count this token as used") {
		t.Errorf("%d %v", runs, err)
	}
}

func TestWhatTheAgentsLogSays(t *testing.T) {
	h := testHost(t)
	const connected, ended = `{"level":"INFO","msg":"connected to ExponetDB"}`, `{"level":"WARN","msg":"session ended","error":"hello: refused\u001b[31m"}`
	for _, c := range []struct {
		log  string
		want agentWords
	}{
		{"", agentWords{}},
		{connected, agentWords{connected: true}},
		{ended + "\n" + connected, agentWords{connected: true}},
		{connected + "\n" + ended, agentWords{ended: true, reason: "hello: refused[31m"}},
		{"configuration: bad", agentWords{reason: "configuration: bad"}},
		{connected + "\nnoise", agentWords{connected: true}},
	} {
		h.Run = func(_ context.Context, cmd Command) (string, error) {
			if cmd.Args[len(cmd.Args)-1] != "_SYSTEMD_INVOCATION_ID=ab12" {
				return "", errors.New("the log of another start")
			}
			return c.log, nil
		}
		if got, err := h.agentLog(context.Background(), "ab12"); err != nil || got != c.want {
			t.Errorf("%q: %+v %v", c.log, got, err)
		}
	}
	if _, err := h.agentLog(context.Background(), "x --file=/etc/shadow"); err == nil {
		t.Error("an id that is none")
	}
}

func TestExecuteKeepsTheEndOfTheErrorOutput(t *testing.T) {
	out, err := Execute(context.Background(), Command{Path: "/bin/sh", Args: []string{"-c", `cat; echo "bad \033[31mend" >&2; exit 3`}, Stdin: []byte("in")})
	if out != "in" || err == nil || !strings.Contains(err.Error(), "bad [31mend") || strings.Contains(err.Error(), "\x1b") {
		t.Errorf("%q %v", out, err)
	}
	if _, err := Execute(context.Background(), Command{Path: "/bin/sleep", Args: []string{"5"}, Timeout: 50 * time.Millisecond}); err == nil ||
		!strings.Contains(err.Error(), "no answer within") {
		t.Errorf("%v", err)
	}
}

// stopCounter counts how often the agent was stopped.
type stopCounter struct {
	quietUnits
	stops int
}

func (u *stopCounter) Stop() error { u.stops++; return nil }

// An unfinished setup that is repeated leaves an agent alone that was updated
// to a newer version in between.
func TestARepeatedSetupTakesNoUpdateBack(t *testing.T) {
	h := testHost(t)
	units := &stopCounter{}
	h.Updater = &agentupdate.Updater{Lib: h.path(agentupdate.DefaultLib), State: h.path(agentupdate.DefaultState), Units: units}
	if err := os.MkdirAll(h.Updater.Lib, 0o755); err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(h.Updater.Lib, "current")
	if err := os.Symlink("versions/1.1.0", current); err != nil {
		t.Fatal(err)
	}
	err := h.install(&Plan{Manifest: &agentrelease.Manifest{Version: "1.0.0"}}, false)
	if err == nil || !strings.Contains(err.Error(), "use the package of 1.1.0") || units.stops != 0 {
		t.Fatalf("%v, stopped %d times", err, units.stops)
	}
}

func TestASharedSystemSchemaIsRefusedBeforeTheSetup(t *testing.T) {
	ctx := context.Background()
	h := testHost(t)
	lets, answer := true, "own"
	h.LookupUser = func(string) (User, error) { return User{UID: 26, GID: 26}, nil }
	h.Run = func(_ context.Context, c Command) (string, error) {
		switch sql := c.Args[len(c.Args)-1]; {
		case !lets:
			return "", errors.New("no password supplied")
		case sql == pgwire.SystemSchemaSQL && answer == "":
			return "", errors.New("canceling statement due to statement timeout")
		case sql == pgwire.SystemSchemaSQL:
			return answer, nil
		}
		return "1", nil
	}
	c := goodCluster()
	for given, want := range map[string]error{"own": nil, "shared": pgwire.ErrSystemSchemaShared,
		"standby": pgwire.ErrSystemSchemaShared, "": pgwire.ErrSystemSchemaUnread, "?": pgwire.ErrSystemSchemaUnread} {
		answer = given
		err := h.checkSystemSchema(ctx, &c)
		if !errors.Is(err, want) || want == nil && err != nil || strings.Contains(fmt.Sprint(err), "on its primary") != (given == "standby") {
			t.Errorf("%q: %v", given, err)
		}
	}
	// What a cluster that lets nobody in means is said by those who ask it next.
	// Once it does, it is asked for its schema before anything else.
	lets, answer = false, "shared"
	if err := h.checkSystemSchema(ctx, &c); err != nil {
		t.Error(err)
	}
	if _, err := h.asOwner(ctx, &c, "SELECT 1"); err == nil || errors.Is(err, pgwire.ErrSystemSchemaShared) {
		t.Error(err)
	}
	lets = true
	for range 2 {
		if _, err := h.asOwner(ctx, &c, "SELECT 1"); !errors.Is(err, pgwire.ErrSystemSchemaShared) {
			t.Error(err)
		}
	}
	answer = ""
	if err := h.checkSystemSchema(ctx, &c); err == nil {
		t.Error("no answer is a yes")
	}
	if _, err := h.asOwner(ctx, &c, "SELECT 1"); !errors.Is(err, pgwire.ErrSystemSchemaUnread) {
		t.Error(err)
	}
	answer = "own"
	if _, err := h.asOwner(ctx, &c, "SELECT 1"); err != nil {
		t.Error(err)
	}
}

// The setup and the removal refuse before they begin; one that was interrupted
// comes to its end.
func TestTheSetupAndTheRemovalAskForTheSystemSchemaFirst(t *testing.T) {
	ctx := context.Background()
	begun := testRecord()
	begun.Clusters = []RecordCluster{{LocalName: "16/main", HbaFile: testHba, IdentFile: testIdent}}
	removing := testRecord()
	removing.Removal = &RecordRemoval{}
	host := func() (*Host, *bool) {
		h := removalHost(t)
		fakePostgres(t, h, "16 main 5432 online postgres /d /l\n")
		write(t, h, lsclusters, "")
		write(t, h, "/proc/self/mountinfo", "")
		answer, asked := h.Run, false
		h.Run = func(ctx context.Context, c Command) (string, error) {
			if c.Args[len(c.Args)-1] == pgwire.SystemSchemaSQL {
				asked = true
				return "shared", nil
			}
			return answer(ctx, c)
		}
		return h, &asked
	}
	for _, r := range []*Record{nil, begun} {
		h, asked := host()
		err := h.choose(ctx, &Plan{Record: r}, nil)
		if *asked != (r == nil) || errors.Is(err, pgwire.ErrSystemSchemaShared) != (r == nil) {
			t.Errorf("setup, begun %v: asked %v, %v", r != nil, *asked, err)
		}
	}
	for _, r := range []*Record{nil, begun, removing} {
		h, asked := host()
		err := h.examine(ctx, &Removal{Record: r}, RemovalOptions{})
		if first := r != removing; *asked != first || errors.Is(err, pgwire.ErrSystemSchemaShared) != first {
			t.Errorf("removal, begun %v: asked %v, %v", !first, *asked, err)
		}
	}
}
