//go:build pglab

package helper

// Fault drills of the backup storage (exponetdb-docs/14-roadmap/fault-drills.md):
// the real pgBackRest backs a real PostgreSQL up into an object storage that
// fails on purpose. The storage is a stand-in in this process that speaks the
// part of S3 which pgBackRest uses; everything else is the real thing. After
// every drill what the node reports is compared with what the storage holds.
// It runs as root, every night:
//
//	go test -tags pglab -count=1 -run TestDrill -v ./internal/helper/

import (
	"bytes"
	"crypto/ed25519"
	"crypto/md5"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"encoding/xml"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/clock"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/schema"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

const (
	drillPort   = 55393
	drillBucket = "drill"
)

type storedObject struct {
	data    []byte
	changed time.Time
}

// storage is the object storage of the drills, with its faults.
type storage struct {
	mu      sync.Mutex
	objects map[string]storedObject
	uploads map[string]map[int][]byte
	seq     int
	// away closes every connection without an answer.
	away bool
	// full refuses every object that is to be stored.
	full bool
	// delay is waited before every answer.
	delay time.Duration
	// awayAfter takes the storage away once this many more files of a backup were stored.
	awayAfter int
	// stored counts the files of backups stored since the last reset.
	stored int
}

func (s *storage) set(change func(*storage)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change(s)
}

func (s *storage) copyOf() map[string]storedObject {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]storedObject, len(s.objects))
	for k, v := range s.objects {
		out[k] = v
	}
	return out
}

func (s *storage) storedFiles() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stored
}

func refuseObject(w http.ResponseWriter, status int, code string) {
	w.WriteHeader(status)
	fmt.Fprintf(w, "<Error><Code>%s</Code></Error>", code)
}

func (s *storage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	delay := s.delay
	s.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.away {
		panic(http.ErrAbortHandler)
	}
	key := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/"+drillBucket), "/")
	q := r.URL.Query()
	put := func(data []byte) {
		if strings.HasPrefix(key, "repo/backup/") {
			s.stored++
			if s.awayAfter > 0 && s.stored >= s.awayAfter {
				s.away, s.awayAfter = true, 0
				panic(http.ErrAbortHandler)
			}
		}
		s.objects[key] = storedObject{data, time.Now().UTC()}
		sum := md5.Sum(data)
		w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
	}
	switch {
	case s.full && (r.Method == http.MethodPut || q.Has("uploads")):
		refuseObject(w, http.StatusForbidden, "QuotaExceeded")
	case r.Method == http.MethodGet && key == "":
		s.list(w, q)
	case r.Method == http.MethodPost && q.Has("delete"):
		var in struct {
			Object []struct{ Key string }
		}
		if err := xml.Unmarshal(body, &in); err != nil {
			refuseObject(w, http.StatusBadRequest, "MalformedXML")
			return
		}
		for _, o := range in.Object {
			delete(s.objects, o.Key)
		}
		fmt.Fprint(w, "<DeleteResult></DeleteResult>")
	case r.Method == http.MethodPost && q.Has("uploads"):
		s.seq++
		id := strconv.Itoa(s.seq)
		s.uploads[id] = map[int][]byte{}
		fmt.Fprintf(w, "<InitiateMultipartUploadResult><UploadId>%s</UploadId></InitiateMultipartUploadResult>", id)
	case r.Method == http.MethodPut && q.Has("partNumber"):
		n, _ := strconv.Atoi(q.Get("partNumber"))
		s.uploads[q.Get("uploadId")][n] = body
		w.Header().Set("ETag", `"`+strconv.Itoa(n)+`"`)
	case r.Method == http.MethodPost && q.Has("uploadId"):
		parts := s.uploads[q.Get("uploadId")]
		var data []byte
		for n := 1; n <= len(parts); n++ {
			data = append(data, parts[n]...)
		}
		put(data)
		fmt.Fprint(w, `<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>`)
	case r.Method == http.MethodPut:
		put(body)
	case r.Method == http.MethodDelete:
		delete(s.objects, key)
		w.WriteHeader(http.StatusNoContent)
	default:
		o, ok := s.objects[key]
		if !ok {
			refuseObject(w, http.StatusNotFound, "NoSuchKey")
			return
		}
		http.ServeContent(w, r, "", o.changed, bytes.NewReader(o.data))
	}
}

func (s *storage) list(w http.ResponseWriter, q url.Values) {
	prefix, delimiter := q.Get("prefix"), q.Get("delimiter")
	folders := map[string]bool{}
	var keys []string
	for k := range s.objects {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		if i := strings.Index(k[len(prefix):], "/"); delimiter != "" && i >= 0 {
			folders[k[:len(prefix)+i+1]] = true
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fmt.Fprint(w, "<ListBucketResult><IsTruncated>false</IsTruncated>")
	for _, k := range keys {
		o := s.objects[k]
		fmt.Fprintf(w, "<Contents><Key>%s</Key><LastModified>%s</LastModified><Size>%d</Size></Contents>",
			k, o.changed.Format("2006-01-02T15:04:05.000Z"), len(o.data))
	}
	for f := range folders {
		fmt.Fprintf(w, "<CommonPrefixes><Prefix>%s</Prefix></CommonPrefixes>", f)
	}
	fmt.Fprint(w, "</ListBucketResult>")
}

// drillLab is a cluster that archives and backs up into the storage.
type drillLab struct {
	*lab
	s    *storage
	runs int
}

func newDrillLab(t *testing.T) *drillLab {
	if os.Geteuid() != 0 {
		t.Fatal("the drills run as root (they create a disposable cluster as the postgres user)")
	}
	pg, err := user.Lookup("postgres")
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := strconv.Atoi(pg.Uid)
	gid, _ := strconv.Atoi(pg.Gid)
	dir, err := os.MkdirTemp("/tmp", "exd")
	if err != nil {
		t.Fatal(err)
	}
	l := &lab{t: t, dir: dir, uid: uid, gid: gid, pgBin: "/usr/lib/postgresql/" + labMajor() + "/bin", data: dir + "/pg/data", sock: dir + "/pg/sock",
		conf: dir + "/etc/pgbackrest.conf"}
	s := &storage{objects: map[string]storedObject{}, uploads: map[string]map[int][]byte{}}
	server := httptest.NewTLSServer(s)
	t.Cleanup(func() {
		stop := exec.Command(l.pgBin+"/pg_ctl", "-D", l.data, "-m", "immediate", "-w", "stop")
		stop.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
		if out, err := stop.CombinedOutput(); err != nil {
			t.Errorf("the drill cluster was not stopped: %s", out)
		}
		server.Close()
		_ = os.RemoveAll(dir)
	})
	l.mkdir(dir, 0o711, 0, 0)
	for _, d := range []string{"/pg", "/log", "/lock", "/spool", "/copy"} {
		l.mkdir(dir+d, 0o750, uid, gid)
	}
	l.mkdir(l.sock, 0o750, uid, gid)
	for d, mode := range map[string]os.FileMode{"/etc": 0o755, "/engine": 0o711, "/repos": 0o755, "/state": 0o700, "/bin": 0o755} {
		l.mkdir(dir+d, mode, 0, 0)
	}
	self, _ := os.Executable()
	bin, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir+"/bin/helper.test", bin, 0o755); err != nil {
		t.Fatal(err)
	}
	ca := dir + "/etc/storage-ca.pem"
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o644); err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, 33)
	_, _ = rand.Read(raw)
	l.pass = nodecrypto.B64U(raw)
	address, _ := url.Parse(server.URL)
	conf := "[global]\nrepo1-type=s3\nrepo1-path=/repo\nrepo1-s3-bucket=" + drillBucket + "\nrepo1-s3-region=drill\nrepo1-s3-uri-style=path" +
		"\nrepo1-s3-endpoint=" + address.Hostname() + "\nrepo1-storage-port=" + address.Port() + "\nrepo1-storage-ca-file=" + ca +
		"\nrepo1-s3-key=drill\nrepo1-s3-key-secret=drill\nrepo1-cipher-type=aes-256-cbc\nrepo1-cipher-pass=" + l.pass +
		"\nio-timeout=5\narchive-timeout=30\nlog-path=" + dir + "/log\nlock-path=" + dir + "/lock\nspool-path=" + dir + "/spool\nstart-fast=y\n" +
		"\n[lab]\npg1-path=" + l.data + "\npg1-socket-path=" + l.sock + "\npg1-port=" + strconv.Itoa(drillPort) + "\n"
	if err := os.WriteFile(l.conf, []byte(conf), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(l.conf, 0, gid); err != nil {
		t.Fatal(err)
	}
	l.as(l.pgBin+"/initdb", "-D", l.data, "-A", "trust", "--data-checksums", "-U", "postgres")
	f, err := os.OpenFile(l.data+"/postgresql.conf", os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(f, "port = %d\nlisten_addresses = ''\nunix_socket_directories = '%s'\narchive_mode = on\n"+
		"archive_command = 'pgbackrest --config=%s --stanza=lab archive-push %%p'\nwal_level = replica\nautovacuum = off\n", drillPort, l.sock, l.conf)
	f.Close()
	l.as(l.pgBin+"/pg_ctl", "-D", l.data, "-l", dir+"/pg/server.log", "-w", "start")
	d := &drillLab{lab: l, s: s}
	d.engine("stanza-create")
	d.query("CREATE TABLE public.accounts (id int PRIMARY KEY)")
	d.query("INSERT INTO public.accounts SELECT generate_series(1, 100)")

	l.clk = &clock.Fixed{T: time.Now().UTC(), Synced: true}
	ledger, err := journal.OpenLedger(dir+"/state", "effects.log", l.clk.Now)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ledger.Close() })
	trustPath := dir + "/state/helper-trust.json"
	if err := SaveTrust(trustPath, &Trust{Schema: TrustSchema, InstallationID: installation, NodeID: node,
		JobKeys: []state.JobKey{{KeyID: keyID, PublicKey: nodecrypto.B64U(ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey))}}}); err != nil {
		t.Fatal(err)
	}
	sv, err := schema.Protocol()
	if err != nil {
		t.Fatal(err)
	}
	l.h = &Helper{
		Config: &config.Config{Schema: config.Schema, StateDirectory: "/var/lib/exponetdb-node", HelperSocket: "/run/x.sock",
			PgBackRestConfig: l.conf, Instances: []config.Instance{{
				LocalName: labMajor() + "/lab", Unit: "postgresql@" + labMajor() + "-lab.service", Port: drillPort, SocketDirectory: l.sock, DataDirectory: l.data,
				ConfigFile: l.data + "/postgresql.conf", HbaFile: l.data + "/pg_hba.conf", ManagedInclude: l.data + "/conf.d/90.conf"}}},
		Schema: sv, Clock: l.clk, Ledger: ledger, Runner: ExecRunner{}, TrustPath: trustPath, TrustOwner: 0,
		StagingDirectory: dir + "/state", StateDirectory: dir + "/state",
		Paths:      Paths{Engine: dir + "/engine", Repositories: dir + "/repos"},
		supervisor: &directSupervisor{binary: dir + "/bin/helper.test", logDir: dir, procs: map[string]*labProc{}},
	}
	l.mode(labRepo, ModeOwned)
	return d
}

func (d *drillLab) query(q string) string { return d.sqlAt(d.sock, drillPort, "postgres", q) }

func (d *drillLab) engine(args ...string) string {
	return d.as("/usr/bin/pgbackrest", append([]string{"--config=" + d.conf, "--stanza=lab"}, args...)...)
}

func (d *drillLab) target() canon.Object {
	return canon.Object{{Name: "localName", Value: canon.String(labMajor() + "/lab")},
		{Name: "systemIdentifier", Value: canon.String(d.query("SELECT system_identifier::text FROM pg_control_system()"))}}
}

func (d *drillLab) nextRun() string {
	d.runs++
	return fmt.Sprintf("run_01M7000000000000000000D%03d", d.runs)
}

// start begins a full backup; the refusal is nil when it started.
func (d *drillLab) start() (string, *ErrorBody) {
	run := d.nextRun()
	_, refusal := d.call(OpBackupRun, "backup.run", runArgsOf(d.target(), d.repo(), run, "full"))
	return run, refusal
}

// halfway starts a backup into a slow storage and returns once some of its files are stored.
func (d *drillLab) halfway() string {
	d.t.Helper()
	d.s.set(func(s *storage) { s.stored, s.delay = 0, 60*time.Millisecond })
	run, refusal := d.start()
	if refusal != nil {
		d.t.Fatalf("the backup was refused: %+v", refusal)
	}
	for i := 0; d.s.storedFiles() < 50; i++ {
		if state := d.state(run); state != "running" || i > 600 {
			console, _ := os.ReadFile(d.dir + "/log/lab-backup.log")
			d.t.Fatalf("only %d files stored, state %s\n%s", d.s.storedFiles(), state, console)
		}
		time.Sleep(100 * time.Millisecond)
	}
	return run
}

// engineProcesses matches the backup program of this lab only: its configuration file lies in the drill's own directory.
func (d *drillLab) engineProcesses() string { return "pgbackrest.*" + d.conf + ".* backup" }

// engineEnded waits until no process of a stopped backup is left. On a host the end of the systemd
// unit ends them all; here a child of the program finishes its file first and holds the lock until then.
func (d *drillLab) engineEnded() {
	d.t.Helper()
	for i := 0; exec.Command("pgrep", "-f", d.engineProcesses()).Run() == nil; i++ {
		if i > 300 {
			d.t.Fatal("a process of the stopped backup is still running")
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (d *drillLab) backup() (string, canon.Object) {
	d.t.Helper()
	run, refusal := d.start()
	if refusal != nil {
		d.t.Fatalf("the backup was refused: %+v", refusal)
	}
	return run, d.wait(run, nil, 4*time.Minute)
}

// verify checks one stored backup by its label.
func (d *drillLab) verify(label string) canon.Object {
	d.t.Helper()
	run := d.nextRun()
	return d.wait(run, d.must(OpBackupVerify, "backup.verify", canon.Object{{Name: "cluster", Value: d.target()}, {Name: "repository", Value: d.repo()},
		{Name: "runId", Value: canon.String(run)}, {Name: "label", Value: canon.String(label)}, {Name: "snapshot", Value: canon.Null{}}}), 2*time.Minute)
}

func (d *drillLab) state(run string) string {
	d.t.Helper()
	data, err := os.ReadFile(d.dir + "/engine/runs/" + run + "/record.json")
	if err != nil {
		d.t.Fatal(err)
	}
	var rec runRecord
	if err := decodeStrict(data, &rec); err != nil {
		d.t.Fatal(err)
	}
	return str(d.must(OpRunStatus, "run.status", statusArgs(rec)), "state")
}

// reported is what the node says the storage holds; ok is false when it says that it cannot read it.
func (d *drillLab) reported() (labels []string, ok bool) {
	d.t.Helper()
	r, refusal := d.call(OpBackupList, "backup.list@2", canon.Object{{Name: "cluster", Value: d.target()}, {Name: "repository", Value: d.repo()},
		{Name: "backupOffset", Value: canon.Number(0)}, {Name: "gapOffset", Value: canon.Number(0)}})
	if refusal != nil {
		return nil, false
	}
	out, _ := canon.Canonicalize(r)
	var in struct {
		Stanza struct {
			Status string `json:"status"`
		} `json:"stanza"`
		Backups []struct {
			Label string `json:"label"`
		} `json:"backups"`
	}
	if err := json.Unmarshal(out, &in); err != nil {
		d.t.Fatal(err)
	}
	if in.Stanza.Status != "ok" {
		if len(in.Backups) > 0 {
			d.t.Fatalf("a storage in state %s with a list: %s", in.Stanza.Status, out)
		}
		return nil, false
	}
	for _, b := range in.Backups {
		labels = append(labels, b.Label)
	}
	return labels, true
}

// held is the truth: the backups whose manifest lies in the storage.
func (d *drillLab) held() []string {
	var labels []string
	for k := range d.s.copyOf() {
		if p := strings.Split(k, "/"); len(p) == 5 && p[1] == "backup" && p[4] == "backup.manifest" {
			labels = append(labels, p[3])
		}
	}
	sort.Strings(labels)
	return labels
}

// expectReportIsTrue compares the list of the node with the storage.
func (d *drillLab) expectReportIsTrue() []string {
	d.t.Helper()
	reported, ok := d.reported()
	if !ok {
		d.t.Fatal("the node cannot read a storage that answers")
	}
	sort.Strings(reported)
	if held := d.held(); strings.Join(reported, " ") != strings.Join(held, " ") {
		d.t.Fatalf("the node reports %v, the storage holds %v", reported, held)
	}
	return reported
}

// restored brings the newest state back beside the cluster and counts its rows.
func (d *drillLab) restored() string {
	d.t.Helper()
	d.archived()
	copyDir, copySock := d.dir+"/copy/data"+strconv.Itoa(d.runs), d.dir+"/copy"
	d.engine("--pg1-path="+copyDir, "restore")
	d.as(d.pgBin+"/pg_ctl", "-D", copyDir, "-l", copyDir+".log", "-w", "-o",
		"-c port="+strconv.Itoa(drillPort+1)+" -c unix_socket_directories="+copySock+" -c archive_mode=off", "start")
	defer d.as(d.pgBin+"/pg_ctl", "-D", copyDir, "-m", "immediate", "-w", "stop")
	for i := 0; d.sqlAt(copySock, drillPort+1, "postgres", "SELECT pg_is_in_recovery()::text") != "false"; i++ {
		if i > 100 {
			d.t.Fatal("the restored copy did not end its recovery")
		}
		time.Sleep(200 * time.Millisecond)
	}
	return d.sqlAt(copySock, drillPort+1, "postgres", "SELECT count(*)::text FROM public.accounts")
}

// archived ends the current WAL file and waits until it lies in the storage.
func (d *drillLab) archived() {
	d.t.Helper()
	d.query("SELECT pg_logical_emit_message(true, 'drill', 'end of file')")
	last := d.query("SELECT pg_walfile_name(pg_current_wal_insert_lsn())")
	d.query("SELECT pg_switch_wal()")
	for i := 0; ; i++ {
		for k := range d.s.copyOf() {
			if strings.HasPrefix(k, "repo/archive/") && strings.Contains(k, "/"+last+"-") {
				return
			}
		}
		if i > 400 {
			d.t.Fatalf("%s was never archived", last)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (d *drillLab) rows() string { return d.query("SELECT count(*)::text FROM public.accounts") }

func (d *drillLab) add() {
	d.query("INSERT INTO public.accounts SELECT max(id) + g FROM public.accounts, generate_series(1, 10) g GROUP BY g")
}

// TestDrillStorage runs the faults one after the other over one cluster: each starts from what the last one left.
func TestDrillStorage(t *testing.T) {
	d := newDrillLab(t)
	drill := func(name string, run func(*testing.T)) {
		t.Run(name, func(t *testing.T) {
			outer := d.t
			d.t = t
			defer func() { d.t = outer }()
			defer d.s.set(func(s *storage) { s.away, s.full, s.delay, s.awayAfter = false, false, 0, 0 })
			run(t)
		})
		if t.Failed() {
			t.FailNow()
		}
	}
	_, first := d.backup()
	if str(first, "state") != "succeeded" {
		t.Fatalf("the first backup: %v", first)
	}

	drill("the storage is away before the backup", func(t *testing.T) {
		before := d.expectReportIsTrue()
		d.s.set(func(s *storage) { s.away = true })
		if run, refusal := d.start(); refusal == nil {
			if st := d.wait(run, nil, 4*time.Minute); str(st, "state") != "failed" {
				t.Fatalf("a backup without a storage ended %v", st)
			}
		}
		if labels, ok := d.reported(); ok {
			t.Fatalf("the node reports %v without having read the storage", labels)
		}
		d.s.set(func(s *storage) { s.away = false })
		if after := d.expectReportIsTrue(); len(after) != len(before) {
			t.Fatalf("before %v, after %v", before, after)
		}
	})

	drill("the storage goes away in the middle of the backup", func(t *testing.T) {
		before := d.expectReportIsTrue()
		d.s.set(func(s *storage) { s.stored, s.awayAfter = 0, 100 })
		_, st := d.backup()
		if n := d.s.storedFiles(); n < 100 {
			t.Fatalf("the storage went away after %d files only", n)
		}
		if str(st, "state") != "failed" {
			t.Fatalf("a backup whose storage went away ended %v", st)
		}
		d.s.set(func(s *storage) { s.away = false })
		if after := d.expectReportIsTrue(); len(after) != len(before) {
			t.Fatalf("before %v, after %v", before, after)
		}
		d.add()
		if _, st := d.backup(); str(st, "state") != "succeeded" {
			t.Fatalf("the next backup ended %v", st)
		}
		d.expectReportIsTrue()
		if got, want := d.restored(), d.rows(); got != want {
			t.Fatalf("%s rows came back, %s were written", got, want)
		}
	})

	drill("the storage is full", func(t *testing.T) {
		before := d.expectReportIsTrue()
		d.s.set(func(s *storage) { s.full = true })
		if run, refusal := d.start(); refusal == nil {
			if st := d.wait(run, nil, 4*time.Minute); str(st, "state") != "failed" {
				t.Fatalf("a backup into a full storage ended %v", st)
			}
		}
		if after := d.expectReportIsTrue(); len(after) != len(before) {
			t.Fatalf("before %v, after %v", before, after)
		}
	})

	drill("the storage is slow", func(t *testing.T) {
		before := d.held()
		run := d.halfway()
		if state := d.state(run); state != "running" {
			t.Fatalf("a backup that is still storing files is shown as %s", state)
		}
		if labels, ok := d.reported(); ok && len(labels) != len(before) {
			t.Fatalf("the unfinished backup is listed: %v", labels)
		}
		if st := d.wait(run, nil, 4*time.Minute); str(st, "state") != "succeeded" {
			t.Fatalf("ended %v", st)
		}
		if after := d.expectReportIsTrue(); len(after) != len(before)+1 {
			t.Fatalf("before %v, after %v", before, after)
		}
	})

	drill("the backup is canceled halfway", func(t *testing.T) {
		before := d.expectReportIsTrue()
		run := d.halfway()
		d.must(OpRunCancel, "run.cancel", canon.Object{{Name: "runId", Value: canon.String(run)}})
		if st := d.wait(run, nil, 4*time.Minute); str(st, "state") != "failed" || !strings.Contains(str(st, "excerpt"), "after the engine began") {
			t.Fatalf("ended %v", st)
		}
		d.engineEnded()
		if after := d.expectReportIsTrue(); len(after) != len(before) {
			t.Fatalf("before %v, after %v", before, after)
		}
	})

	drill("the backup program is killed halfway", func(t *testing.T) {
		before := d.expectReportIsTrue()
		run := d.halfway()
		if out, err := exec.Command("pkill", "-KILL", "-f", d.engineProcesses()).CombinedOutput(); err != nil {
			t.Fatalf("nothing was killed: %v %s", err, out)
		}
		if st := d.wait(run, nil, 4*time.Minute); str(st, "state") != "failed" {
			t.Fatalf("ended %v", st)
		}
		d.engineEnded()
		if after := d.expectReportIsTrue(); len(after) != len(before) {
			t.Fatalf("before %v, after %v", before, after)
		}
	})

	drill("the storage is away while the database keeps writing", func(t *testing.T) {
		d.s.set(func(s *storage) { s.away = true })
		for range 4 {
			d.add()
			d.query("SELECT pg_switch_wal()")
		}
		time.Sleep(3 * time.Second)
		d.s.set(func(s *storage) { s.away = false })
		if got, want := d.restored(), d.rows(); got != want {
			t.Fatalf("%s rows came back, %s were written", got, want)
		}
		out, _ := canon.Canonicalize(d.must(OpBackupList, "backup.list@2", canon.Object{{Name: "cluster", Value: d.target()}, {Name: "repository", Value: d.repo()},
			{Name: "backupOffset", Value: canon.Number(0)}, {Name: "gapOffset", Value: canon.Number(0)}}))
		if !strings.Contains(string(out), `"gaps":[]`) {
			t.Fatalf("the archive has a gap: %s", out)
		}
	})

	drill("the storage comes back with an old state", func(t *testing.T) {
		old := d.s.copyOf()
		before := d.expectReportIsTrue()
		d.add()
		_, st := d.backup()
		if str(st, "state") != "succeeded" {
			t.Fatalf("ended %v", st)
		}
		stored := d.expectReportIsTrue()
		label := stored[len(stored)-1]
		if st := d.verify(label); str(st, "state") != "succeeded" {
			t.Fatalf("the check of a stored backup ended %v", st)
		}
		// The old state from the middle of this backup: its files are there, its end is not.
		halfway := maps.Clone(old)
		for name, object := range d.s.copyOf() {
			if strings.Contains(name, "/"+label+"/") && !strings.HasSuffix(name, "/backup.manifest") {
				halfway[name] = object
			}
		}
		// The old state from before it comes last: nothing of the backup is left, not even the
		// interrupted one it may have continued under the same label.
		maps.DeleteFunc(old, func(name string, _ storedObject) bool { return strings.Contains(name, "/"+label+"/") })
		for _, state := range []map[string]storedObject{halfway, old} {
			d.s.set(func(s *storage) { s.objects = state })
			// The backup that was reported as done is gone: the node says so at once.
			after := d.expectReportIsTrue()
			if strings.Join(after, " ") != strings.Join(before, " ") {
				t.Fatalf("before %v, after %v", before, after)
			}
			// A check of exactly this backup never passes.
			st := d.verify(label)
			result, _ := st.Get("outcome")
			outcome, _ := result.(canon.Object)
			counted, _ := outcome.Get("verifyErrors")
			if errors, _ := counted.(canon.Number); str(st, "state") != "failed" || errors < 1 {
				t.Fatalf("the check of a backup that is gone ended %v", st)
			}
		}
		// A new backup closes the hole: everything comes back.
		if _, st := d.backup(); str(st, "state") != "succeeded" {
			t.Fatalf("the next backup ended %v", st)
		}
		d.expectReportIsTrue()
		if got, want := d.restored(), d.rows(); got != want {
			t.Fatalf("%s rows came back, %s were written", got, want)
		}
	})
}
