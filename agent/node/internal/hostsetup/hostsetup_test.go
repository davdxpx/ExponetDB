package hostsetup

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
		Files:    map[string]string{configPath: digest(nil)},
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

func TestAddLineAndTheWayBack(t *testing.T) {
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
	undo, err := h.addLine(testHba, hbaLine, "copy")
	if err != nil {
		t.Fatal(err)
	}
	if got := read(file); got != lineNote+hbaLine+before {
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
	if undo, err = h.addLine(testHba, hbaLine, "copy"); err != nil {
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
	if _, err := h.addLine(testHba, hbaLine, "copy"); err == nil {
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
		"too old":                          func(c *Cluster) { c.Major = 15 },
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
	answer = "16  main 5432 online,recovery postgres /data/16 /log\n17  two  5433 down postgres /data/17 /log\n"
	got, err := h.clusters(context.Background())
	if err != nil || len(got) != 2 || !got[0].Online || got[1].Online || got[1].LocalName != "17/two" || got[1].Port != 5433 {
		t.Errorf("%+v %v", got, err)
	}
	for _, bad := range []string{"16 main", "16 ../x 5432 online postgres /d /l", "16 main x online postgres /d /l"} {
		answer = bad
		if _, err := h.clusters(context.Background()); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestWhatTheAgentsLogSays(t *testing.T) {
	h := testHost(t)
	const connected, ended = `{"level":"INFO","msg":"connected to ExponetDB"}`, `{"level":"WARN","msg":"session ended","error":"hello: refused\u001b[31m"}`
	for _, c := range []struct {
		log       string
		connected bool
		reason    string
	}{
		{"", false, ""},
		{connected, true, ""},
		{ended + "\n" + connected, true, ""},
		{connected + "\n" + ended, false, "hello: refused[31m"},
		{"configuration: bad", false, "configuration: bad"},
		{connected + "\nnoise", true, ""},
	} {
		h.Run = func(_ context.Context, cmd Command) (string, error) {
			if cmd.Args[len(cmd.Args)-1] != "_SYSTEMD_INVOCATION_ID=ab12" {
				return "", errors.New("the log of another start")
			}
			return c.log, nil
		}
		ok, reason, err := h.agentLog(context.Background(), "ab12")
		if err != nil || ok != c.connected || reason != c.reason {
			t.Errorf("%q: %v %q %v", c.log, ok, reason, err)
		}
	}
	if _, _, err := h.agentLog(context.Background(), "x --file=/etc/shadow"); err == nil {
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
