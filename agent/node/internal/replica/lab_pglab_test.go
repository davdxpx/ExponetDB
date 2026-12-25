//go:build pglab

package replica

// The switchover lab (ADR-0043): pairs of real PostgreSQL servers on this
// machine, switched back and forth while clients write to both, with the
// replication link cut or stalled, orders and answers lost or late, servers
// crashing, and switchovers given up, all at random. It runs as root:
//
//	go test -tags pglab -count=1 -run TestPglab -v ./internal/replica
//
// EXDB_REPLICA_ROUNDS is the number of switchovers in all (default 24),
// EXDB_REPLICA_SEED repeats a run's random choices, EXDB_REPLICA_MAJORS names
// the installed majors to use (default: every one from 16 on).
//
// What it does not prove: two machines, systemd, and the Control Plane's own
// conductor. The conductor here is a test program that follows the ADR's
// rules, and the service manager is pg_ctl.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/rand"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
	"github.com/davdxpx/ExponetDB/agent/node/internal/procfs"
)

// ----- a server under a service manager -----

type node struct {
	name     string
	bin, dir string
	port     int
	conf     string   // the server's postgresql.conf
	options  []string // of the service, with a configuration outside the data directory
	cred     *syscall.Credential
	link     *link // how the other node reaches this one
	member   *Member
	built    atomic.Int64 // the epoch it was last built in; its slot has that name
	// down is held while the service is stopped or started on purpose, so that
	// the crash of the lab does not race with it.
	down sync.Mutex
}

func (n *node) run(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, n.bin+"/"+name, args...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: n.cred}
	// A file, not a pipe: the postmaster would inherit the pipe and keep it open.
	f, err := os.CreateTemp("", "exdb-replica-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	cmd.Stdout, cmd.Stderr = f, f
	err = cmd.Run()
	out, _ := os.ReadFile(f.Name())
	return string(out), err
}

func (n *node) running() bool {
	_, err := n.run(context.Background(), "pg_ctl", "status", "-D", n.dir+"/data")
	return err == nil
}

// settle waits while the server is between its start and its lock file. A service
// manager knows the process it started; pg_ctl sees none then, would start a second
// one, and would wait for ever for the end of the first.
func (n *node) settle(ctx context.Context) error {
	for !n.running() && launching(n.dir+"/data") {
		if err := pause(ctx); err != nil {
			return fmt.Errorf("%s does not get to its lock file: %w", n.name, err)
		}
	}
	return nil
}

// launching: some process was started for the data directory.
func launching(data string) bool {
	all, _ := filepath.Glob("/proc/[0-9]*/cmdline")
	for _, f := range all {
		if _, err := os.Readlink(filepath.Dir(f) + "/exe"); err != nil {
			continue // a thread of the kernel, or gone
		}
		if args, err := procfs.CommandLine(filepath.Dir(f)); err == nil && bytes.Contains(args, []byte("\x00-D\x00"+data+"\x00")) {
			return true
		}
	}
	return false
}

func (n *node) start(ctx context.Context) error {
	if err := n.settle(ctx); err != nil {
		return err
	}
	if n.running() {
		return nil
	}
	out, err := n.run(ctx, "pg_ctl", "start", "-W", "-s", "-D", n.dir+"/data", "-l", n.dir+"/server.log", "-o", strings.Join(n.options, " "))
	// A server that is just being started has not written its process id yet.
	for i := 0; i < 50 && err != nil && !n.running() && strings.Contains(out, "is empty"); i++ {
		if err := pause(ctx); err != nil {
			return err
		}
		out, err = n.run(ctx, "pg_ctl", "start", "-W", "-s", "-D", n.dir+"/data", "-l", n.dir+"/server.log", "-o", strings.Join(n.options, " "))
	}
	if err != nil && !n.running() {
		return fmt.Errorf("start %s: %w: %s", n.name, err, out)
	}
	return n.settle(ctx)
}

func (n *node) stop(ctx context.Context, mode string) error {
	if err := n.settle(ctx); err != nil {
		return err
	}
	if !n.running() {
		return nil
	}
	if out, err := n.run(ctx, "pg_ctl", "stop", "-w", "-t", "60", "-s", "-m", mode, "-D", n.dir+"/data"); err != nil && n.running() {
		return fmt.Errorf("stop %s: %w: %s", n.name, err, out)
	}
	return nil
}

func (n *node) Start(ctx context.Context) error {
	n.down.Lock()
	defer n.down.Unlock()
	return n.start(ctx)
}

func (n *node) Stop(ctx context.Context) error {
	n.down.Lock()
	defer n.down.Unlock()
	return n.stop(ctx, "fast")
}

func (n *node) Setting(ctx context.Context, name string) (string, error) {
	cmd := exec.CommandContext(ctx, n.bin+"/postgres", append([]string{"-C", name, "-D", n.dir + "/data"}, n.options...)...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: n.cred}
	// Only its output: notices about the files go to the error stream.
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("read %s: %w", name, err)
	}
	return strings.TrimSuffix(string(out), "\n"), nil
}

// crash ends the server without a shutdown; the service manager starts it again.
func (n *node) crash(ctx context.Context) error {
	n.down.Lock()
	defer n.down.Unlock()
	if err := n.stop(ctx, "immediate"); err != nil {
		return err
	}
	return n.start(ctx)
}

// agent runs the steps on a node. It can end around a stop or a start: the step
// does not go on, whether or not the server heard of it.
type agent struct {
	Server
	mu    sync.Mutex
	rnd   *rand.Rand
	odds  int    // one call in odds ends the agent; 0 is never
	dies  string // the next call that ends it: "stop" or "start"
	skip  int    // that many calls of dies pass first
	ended int
}

var errAgentEnded = errors.New("the agent ended here")

func (a *agent) do(ctx context.Context, what string, f func(context.Context) error) error {
	a.mu.Lock()
	before, after := false, a.dies == what && a.skip == 0
	if a.dies == what && a.skip > 0 {
		a.skip--
	} else if after {
		a.dies = ""
	} else if a.odds > 0 && a.rnd.Intn(a.odds) == 0 {
		before = a.rnd.Intn(2) == 0
		after = !before
	}
	if before || after {
		a.ended++
	}
	a.mu.Unlock()
	if before {
		return errAgentEnded
	}
	if err := f(ctx); err != nil {
		return err
	}
	if after {
		return errAgentEnded
	}
	return nil
}

func (a *agent) Stop(ctx context.Context) error  { return a.do(ctx, "stop", a.Server.Stop) }
func (a *agent) Start(ctx context.Context) error { return a.do(ctx, "start", a.Server.Start) }

// put lays a file into the data directory in one step: a server that runs would
// give up over one that it finds there and may not read yet.
func (n *node) put(name string, content []byte) error {
	aside := n.dir + "/put"
	return errors.Join(os.WriteFile(aside, content, 0o600), os.Chown(aside, int(n.cred.Uid), int(n.cred.Gid)),
		os.Rename(aside, n.dir+"/data/"+name))
}

func (n *node) agent() *agent { return n.member.Server.(*agent) }

func (n *node) connect(ctx context.Context) (*pgwire.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return pgwire.Connect(ctx, pgwire.Options{SocketDirectory: n.dir, Port: n.port, User: "postgres", Database: "postgres"})
}

// answerWait is long for a slow machine. A test has a minute at least.
const answerWait = 30 * time.Second

// comingOrGoing are the answers of a server that is starting or about to stop.
var comingOrGoing = []string{"57P03", "57P01", "57P02"}

// answers waits for a server that is still starting. Every question of a test goes
// through here: the lab starts a server as a service manager does, without waiting.
// What a server that is up refuses is an answer, and is not asked again.
func (n *node) answers(ctx context.Context) (*pgwire.Conn, error) {
	wait, cancel := context.WithTimeout(ctx, answerWait)
	defer cancel()
	began := time.Now()
	var last error
	for {
		c, err := n.connect(wait)
		var said *pgwire.Error
		if err == nil || errors.As(err, &said) && !slices.Contains(comingOrGoing, said.Code) || errors.Is(err, pgwire.ErrAuthentication) {
			return c, err
		}
		if last == nil || wait.Err() == nil {
			last = err
		}
		if pause(wait) != nil {
			return nil, fmt.Errorf("%s does not answer for %s: %w", n.name, time.Since(began).Round(time.Millisecond), last)
		}
	}
}

// comesUp starts the server and waits until it answers.
func (n *node) comesUp(ctx context.Context) error {
	if err := n.Start(ctx); err != nil {
		return err
	}
	c, err := n.answers(ctx)
	if err != nil {
		return err
	}
	return c.Close()
}

func (n *node) state(ctx context.Context) (State, error) {
	c, err := n.answers(ctx)
	if err != nil {
		return State{}, err
	}
	defer c.Close()
	return readState(ctx, c)
}

func (n *node) one(ctx context.Context, sql string) (string, error) {
	c, err := n.answers(ctx)
	if err != nil {
		return "", err
	}
	defer c.Close()
	rows, err := c.Query(ctx, sql)
	if err != nil {
		return "", err
	}
	if len(rows.Each()) != 1 {
		return "", errors.New("not one row")
	}
	return rows.Each()[0].Text("v"), nil
}

// ----- the network between the servers -----

type link struct {
	ln      net.Listener
	to      string
	mu      sync.Mutex
	cut     bool
	stalled atomic.Bool
	trap    atomic.Pointer[string] // the link stalls when these bytes come by
	conns   map[net.Conn]bool
}

func newLink(t *testing.T, to int) *link {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l := &link{ln: ln, to: "127.0.0.1:" + strconv.Itoa(to), conns: map[net.Conn]bool{}}
	t.Cleanup(func() { _ = ln.Close(); l.set(true, false) })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go l.serve(c)
		}
	}()
	return l
}

func (l *link) port() int { return l.ln.Addr().(*net.TCPAddr).Port }

func (l *link) add(c net.Conn) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cut {
		_ = c.Close()
		return false
	}
	l.conns[c] = true
	return true
}

func (l *link) serve(c net.Conn) {
	if !l.add(c) {
		return
	}
	defer c.Close()
	u, err := net.Dial("tcp", l.to)
	if err != nil || !l.add(u) {
		return
	}
	defer u.Close()
	pipe := func(dst, src net.Conn) {
		buf := make([]byte, 32*1024)
		for {
			n, err := src.Read(buf)
			if s := l.trap.Load(); s != nil && bytes.Contains(buf[:n], []byte(*s)) {
				l.stalled.Store(true)
			}
			// A stalled link keeps the connection and delivers nothing.
			for l.stalled.Load() {
				time.Sleep(20 * time.Millisecond)
			}
			if n > 0 {
				if _, werr := dst.Write(buf[:n]); werr != nil {
					break
				}
			}
			if err != nil {
				break
			}
		}
		_ = dst.Close()
		_ = src.Close()
	}
	go pipe(u, c)
	pipe(c, u)
}

func (l *link) set(cut, stalled bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cut = cut
	l.stalled.Store(stalled)
	if cut {
		for c := range l.conns {
			_ = c.Close()
		}
		l.conns = map[net.Conn]bool{}
	}
}

// works waits for the end of an outage.
func (l *link) works(ctx context.Context) error {
	for {
		l.mu.Lock()
		ok := !l.cut && !l.stalled.Load()
		l.mu.Unlock()
		if ok {
			return nil
		}
		if err := pause(ctx); err != nil {
			return err
		}
	}
}

// ----- a replicated pair -----

type pair struct {
	t     *testing.T
	log   func(string, ...any)
	rnd   *rand.Rand
	nodes [2]*node
	epoch int64

	stopWriters chan struct{}
	writers     sync.WaitGroup
	mu          sync.Mutex
	acked       []string
	refused     int
	late        sync.WaitGroup  // orders that still travel
	life        context.Context // ends when the test is cleaned up
	stats       map[string]int
}

var lastPort atomic.Int64

// freePort is a port below the ones the system gives to connections, so that
// nothing takes it before PostgreSQL does. No two servers of a run share one.
func freePort(t *testing.T) int {
	for range 1000 {
		port := 20000 + (os.Getpid()*50+int(lastPort.Add(1)))%12000
		ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port))
		if err == nil {
			_ = ln.Close()
			return port
		}
	}
	t.Fatal("no free port")
	return 0
}

const labConf = `
listen_addresses = '127.0.0.1'
hba_file = '%[1]s/hba.conf'
unix_socket_directories = '%[1]s'
port = %[2]d
include_if_exists = '%[1]s/upstream.conf'
fsync = on
shared_buffers = 32MB
max_connections = 30
max_wal_senders = 5
max_replication_slots = 5
hot_standby = on
max_slot_wal_keep_size = 256MB
wal_receiver_timeout = 2s
wal_sender_timeout = %[3]s
wal_retrieve_retry_interval = 200ms
wal_receiver_status_interval = 200ms
logging_collector = off
`

// PostgreSQL's default is 60 s: with it, a sender outlives a stalled link.
var senderTimeouts = []string{"60s", "2s"}

func newPair(t *testing.T, bin string, seed int64) *pair { return newPairOf(t, bin, seed) }

// newPairOf takes more options for initdb.
func newPairOf(t *testing.T, bin string, seed int64, options ...string) *pair {
	senderTimeout := senderTimeouts[int(seed%2)]
	u, err := user.Lookup("postgres")
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	root, err := os.MkdirTemp("", "exr")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	p := &pair{t: t, rnd: rand.New(rand.NewSource(seed)), epoch: 0, stopWriters: make(chan struct{}), stats: map[string]int{}}
	var end context.CancelFunc
	p.life, end = context.WithCancel(context.Background())
	begin := time.Now()
	var logMu sync.Mutex
	var lines []string
	p.log = func(f string, a ...any) {
		logMu.Lock()
		defer logMu.Unlock()
		lines = append(lines, fmt.Sprintf("%8.3f ", time.Since(begin).Seconds())+fmt.Sprintf(f, a...))
	}
	t.Cleanup(func() {
		end()
		p.late.Wait()
		for _, n := range p.nodes {
			if n != nil {
				_ = n.stop(context.Background(), "immediate")
			}
		}
		if t.Failed() {
			logMu.Lock()
			defer logMu.Unlock()
			t.Logf("seed %d, files kept in %s; the last steps:\n%s", seed, root, strings.Join(lines[max(0, len(lines)-80):], "\n"))
			return
		}
		_ = os.RemoveAll(root)
	})
	for i, name := range []string{"a", "b"} {
		dir := filepath.Join(root, name)
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(dir, uid, gid); err != nil {
			t.Fatal(err)
		}
		n := &node{name: name, bin: bin, dir: dir, port: freePort(t), cred: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
		n.link = newLink(t, n.port)
		n.conf = fmt.Sprintf(labConf, n.dir, n.port, senderTimeout)
		epochs := filepath.Join(root, "epoch-"+name)
		if err := os.Mkdir(epochs, 0o700); err != nil {
			t.Fatal(err)
		}
		n.member = &Member{DataDirectory: dir + "/data", ConnectionFile: dir + "/upstream.conf", EpochFile: epochs + "/epoch",
			Server: &agent{Server: n, rnd: rand.New(rand.NewSource(seed ^ int64(i+1)))}, Connect: n.connect}
		p.nodes[i] = n
	}
	a, b := p.nodes[0], p.nodes[1]
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	must := func(out string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}
	for _, n := range p.nodes {
		must("", os.WriteFile(n.dir+"/hba.conf", []byte("local all all trust\nhost replication exponetdb_replica 127.0.0.1/32 trust\n"), 0o644))
	}
	must(a.run(ctx, "initdb", append([]string{"-D", a.dir + "/data", "-U", "postgres", "--auth=trust", "--no-sync", "-E", "UTF8", "--locale=C"}, options...)...))
	must("", os.WriteFile(a.dir+"/data/postgresql.conf", []byte(a.conf), 0o644))
	must("", a.Start(ctx))
	c, err := a.answers(ctx)
	must("", err)
	must("", c.Exec(ctx, `CREATE ROLE exponetdb_replica LOGIN REPLICATION`))
	must("", c.Exec(ctx, `CREATE TABLE public.w (id text PRIMARY KEY, node text NOT NULL)`))
	_ = c.Close()
	// The standby is made by the same steps as on a real host.
	source, err := p.copy(ctx, a, b, 1)
	must("", err)
	must("", b.member.Place(ctx, 1, source, p.upstream(a, b)))
	p.epoch = 1
	must("", b.member.Follow(ctx, 1, p.upstream(a, b), source.Promotion))
	return p
}

func slotOf(n *node) string { return SlotPrefix + n.name + strconv.FormatInt(n.built.Load(), 10) }

func (p *pair) upstream(primary, standby *node) Upstream {
	return Upstream{Host: "127.0.0.1", Port: primary.link.port(), User: "exponetdb_replica", ApplicationName: slotOf(standby),
		Slot: slotOf(standby), SSLMode: "disable"}
}

// write keeps writing one row at a time to one server, whatever it is, and
// keeps every row the server confirmed.
func (p *pair) write(n *node) {
	p.writers.Add(1)
	go func() {
		defer p.writers.Done()
		var c *pgwire.Conn
		for i := 0; ; i++ {
			select {
			case <-p.stopWriters:
				if c != nil {
					_ = c.Close()
				}
				return
			default:
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			var err error
			if c == nil {
				c, err = n.connect(ctx)
			}
			if err == nil {
				id := n.name + "-" + strconv.Itoa(i)
				if err = c.Exec(ctx, `INSERT INTO public.w VALUES ($1, $2)`, id, n.name); err == nil {
					p.mu.Lock()
					p.acked = append(p.acked, id)
					p.mu.Unlock()
				}
			}
			cancel()
			if err != nil {
				var pe *pgwire.Error
				if errors.As(err, &pe) && pe.Code == "25006" {
					p.mu.Lock()
					p.refused++
					p.mu.Unlock()
				}
				if c != nil {
					_ = c.Close()
				}
				c = nil
				time.Sleep(15 * time.Millisecond)
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()
}

// ----- the conductor and its bad line -----

var errLost = errors.New("no answer")

// order sends a step to a host over a line that may lose the order, lose the
// answer, or deliver the order late, after the conductor stopped waiting.
func order[T any](p *pair, what string, f func(context.Context) (T, error)) (T, error) {
	var zero T
	p.stats["orders"]++
	switch roll := p.rnd.Intn(100); {
	case roll < 10:
		p.log("%s: the order is lost", what)
		p.stats["orders lost"]++
		return zero, errLost
	case roll < 20:
		delay := time.Duration(p.rnd.Intn(3000)) * time.Millisecond
		p.log("%s: the order travels for %s", what, delay)
		p.stats["orders late"]++
		p.late.Add(1)
		go func() {
			defer p.late.Done()
			time.Sleep(delay)
			ctx, cancel := context.WithTimeout(p.life, 20*time.Second)
			defer cancel()
			_, err := f(ctx)
			p.log("%s: the late order ran: %v", what, err)
		}()
		return zero, errLost
	case roll < 32:
		// The program that does the step ends somewhere in the middle of it.
		life := time.Duration(p.rnd.Intn(1200)) * time.Millisecond
		p.stats["steps cut short"]++
		ctx, cancel := context.WithTimeout(context.Background(), life)
		defer cancel()
		_, err := f(ctx)
		p.log("%s: cut short after %s: %v", what, life, err)
		return zero, errLost
	default:
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		v, err := f(ctx)
		if roll < 44 {
			p.log("%s: done (%v), the answer is lost", what, err)
			p.stats["answers lost"]++
			return zero, errLost
		}
		p.log("%s: %v %v", what, v, err)
		return v, err
	}
}

// until repeats an order until its host answers; a refusal by the epoch rule
// is final, everything else is asked again.
func until[T any](p *pair, what string, f func(context.Context) (T, error)) T {
	deadline := time.Now().Add(90 * time.Second)
	for {
		v, err := order(p, what, f)
		if err == nil {
			return v
		}
		if errors.Is(err, ErrSuperseded) || time.Now().After(deadline) {
			p.t.Fatalf("%s: %v", what, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

type none struct{}

func noValue(f func(context.Context) error) func(context.Context) (none, error) {
	return func(ctx context.Context) (none, error) { return none{}, f(ctx) }
}

// trouble cuts or stalls the replication link and crashes servers at random
// moments until it is told to end; the link then works again.
func (p *pair) trouble(seed int64) (end func()) {
	stop, done := make(chan struct{}), make(chan struct{})
	rnd := rand.New(rand.NewSource(seed))
	var cuts, stalls, crashes int
	go func() {
		defer close(done)
		wait := func(ms int) bool {
			select {
			case <-stop:
				return false
			case <-time.After(time.Duration(rnd.Intn(ms)) * time.Millisecond):
				return true
			}
		}
		for i := 0; i < 6 && wait(250); i++ {
			n := p.nodes[rnd.Intn(2)]
			switch rnd.Intn(5) {
			case 0, 1:
				cuts++
				p.log("the link to %s is cut", n.name)
				n.link.set(true, false)
			case 2, 3:
				stalls++
				p.log("the link to %s stalls", n.name)
				n.link.set(false, true)
			case 4:
				crashes++
				p.log("%s crashes", n.name)
				if err := n.crash(context.Background()); err != nil {
					p.log("crash: %v", err)
				}
			}
			wait(1200)
			n.link.set(false, false)
			p.log("the link to %s works", n.name)
		}
	}()
	return func() {
		close(stop)
		<-done
		p.stats["links cut"] += cuts
		p.stats["links stalled"] += stalls
		p.stats["crashes"] += crashes
	}
}

// switchover moves the primary from one node to the other the way the ADR
// says, and returns which node is the primary afterwards.
func (p *pair) switchover(from, to *node) (primary, standby *node) {
	p.epoch++
	e := p.epoch
	giveUp := func() (*node, *node) {
		p.stats["given up"]++
		p.epoch++
		e := p.epoch
		// First make sure the standby is not and will not be promoted.
		held := until(p, "hold "+to.name, func(ctx context.Context) (Held, error) {
			h, err := to.member.Hold(ctx, e)
			if err == nil && h.Unchecked {
				err = errors.New("the standby's configuration was not checked")
			}
			return h, err
		})
		if held.Promoted {
			p.log("%s had been promoted: only forward", to.name)
			p.stats["given up too late"]++
			return nil, nil
		}
		end := until(p, "fence "+from.name+" to release it", func(ctx context.Context) (Position, error) { return from.member.Fence(ctx, e) })
		if held.Down {
			p.stats["held while down"]++
		} else if held.LSN > end.LSN {
			p.t.Fatalf("%s is at %s, past the end %s of %s", to.name, held.LSN, end.LSN, from.name)
		}
		p.epoch++
		promo := until(p, "release "+from.name, func(ctx context.Context) (Promotion, error) { return from.member.Promote(ctx, e+1, end, slotOf(to)) })
		p.finish(from, to, e+1, promo)
		return from, to
	}
	var end Position
	for {
		if p.rnd.Intn(12) == 0 {
			return giveUp()
		}
		v, err := order(p, "fence "+from.name, func(ctx context.Context) (Position, error) { return from.member.Fence(ctx, e) })
		if err == nil {
			end = v
			break
		}
	}
	var promo Promotion
	last, slot := e, slotOf(from)
	for tries := 0; ; tries++ {
		// An order that runs late still has the epoch and the slot it was given.
		v, err := order(p, "promote "+to.name, func(ctx context.Context) (Promotion, error) { return to.member.Promote(ctx, e, end, slot) })
		if err == nil {
			promo = v
			break
		}
		if tries > 8 || p.rnd.Intn(6) == 0 {
			if a, b := giveUp(); a != nil {
				return a, b
			}
			// Hold said it is the primary: finish the promotion in a later epoch.
			p.epoch++
			last = p.epoch
			promo = until(p, "finish the promotion of "+to.name, func(ctx context.Context) (Promotion, error) {
				return to.member.Promote(ctx, last, end, slot)
			})
			break
		}
	}
	p.finish(to, from, last, promo)
	return to, from
}

func (p *pair) finish(primary, standby *node, e int64, promo Promotion) {
	p.epoch = max(p.epoch, e)
	broken, was := standby.unstartable(), ""
	if broken || p.rnd.Intn(8) == 0 {
		p.stats["built again"]++
		if broken {
			p.stats["did not start"]++
		}
		was = slotOf(standby)
		e, promo = p.build(primary, standby)
	}
	until(p, standby.name+" follows "+primary.name, noValue(func(ctx context.Context) error {
		return standby.member.Follow(ctx, e, p.upstream(primary, standby), promo)
	}))
	if was != "" {
		until(p, "drop the slot "+was, noValue(func(ctx context.Context) error { return primary.member.DropSlot(ctx, e, was) }))
	}
	if p.rnd.Intn(2) == 0 {
		until(p, "discard what "+standby.name+" was", noValue(func(ctx context.Context) error {
			now, err := primary.member.Source(ctx)
			if err != nil {
				return err
			}
			return standby.member.DiscardReplaced(ctx, e, now)
		}))
	}
}

// build makes the standby again from the primary, in an operation of its own.
// After a copy that failed, the next one waits until the link works: over a cut
// link it fails within milliseconds, and two short outages would use up every
// try. The tries are for what goes wrong without an outage.
func (p *pair) build(primary, standby *node) (int64, Promotion) {
	p.epoch++
	e := p.epoch
	p.log("%s is built again in epoch %d", standby.name, e)
	for tries := 0; ; tries++ {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		source, err := p.copy(ctx, primary, standby, e)
		if err != nil {
			p.log("copy %s: %v", primary.name, err)
			_ = primary.link.works(ctx)
		}
		cancel()
		if err == nil {
			until(p, "place the copy on "+standby.name, noValue(func(ctx context.Context) error {
				return standby.member.Place(ctx, e, source, p.upstream(primary, standby))
			}))
			return e, source.Promotion
		}
		if tries > 20 {
			p.t.Fatalf("copy %s: %v", primary.name, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// copy makes a base backup of the primary for the standby, with a new slot.
func (p *pair) copy(ctx context.Context, primary, standby *node, e int64) (Source, error) {
	standby.built.Store(e)
	up := p.upstream(primary, standby)
	if err := primary.member.EnsureSlot(ctx, e, up.Slot); err != nil {
		return Source{}, err
	}
	source, err := primary.member.Source(ctx)
	if err != nil {
		return Source{}, err
	}
	if err := standby.member.DiscardCopies(ctx, e); err != nil {
		return Source{}, err
	}
	dir := standby.member.CopyDirectory(e)
	args, err := CopyArguments(up, dir)
	if err != nil {
		return Source{}, err
	}
	if out, err := standby.run(ctx, "pg_basebackup", args...); err != nil {
		return Source{}, fmt.Errorf("%w: %s", err, out)
	}
	// On a real host the configuration lies outside the data directory.
	return source, os.WriteFile(dir+"/postgresql.conf", []byte(standby.conf), 0o644)
}

// unstartable: PostgreSQL refuses to start this standby. After a crash early in
// the stream of a new timeline, a segment of it that holds no WAL yet can hide
// the segments of the timelines before it.
func (n *node) unstartable() bool {
	n.down.Lock()
	defer n.down.Unlock()
	if n.running() {
		return false
	}
	log, err := os.ReadFile(n.dir + "/server.log")
	if err != nil {
		return false
	}
	i := strings.LastIndex(string(log), "starting PostgreSQL")
	last := string(log[max(0, i):])
	return strings.Contains(last, "previous recovered WAL file came from timeline") &&
		strings.Contains(last, "shutting down due to startup process failure")
}

// ----- what must hold -----

func (p *pair) ackedRows() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.acked...)
}

// missing counts the confirmed rows a server does not have.
func missing(ctx context.Context, n *node, acked []string) (int, error) {
	c, err := n.answers(ctx)
	if err != nil {
		return 0, err
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT count(*) AS n FROM pg_catalog.unnest($1::text[]) AS a(id) WHERE NOT EXISTS (SELECT 1 FROM public.w WHERE w.id = a.id)`,
		"{"+strings.Join(acked, ",")+"}")
	if err != nil {
		return 0, err
	}
	return int(rows.Each()[0].Int("n")), nil
}

// check: one primary and one standby of it, and every confirmed row on both.
func (p *pair) check(primary, standby *node) error {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c, err := primary.answers(ctx)
	if err != nil {
		return err
	}
	_ = c.Close()
	ps, err := primary.state(ctx)
	if err != nil {
		return err
	}
	acked := p.ackedRows()
	var ss State
	for {
		if ss, err = standby.member.Inspect(ctx); err == nil {
			if ps.InRecovery || !ss.InRecovery {
				return fmt.Errorf("two or no primaries: %s %+v, %s %+v", primary.name, ps, standby.name, ss)
			}
			if ss.LSN >= ps.LSN && ss.Timeline == ps.Timeline {
				break
			}
		}
		if perr := pause(ctx); perr != nil {
			return fmt.Errorf("the standby does not catch up: %+v %+v %v", ps, ss, err)
		}
	}
	for _, n := range []*node{primary, standby} {
		lost, err := missing(ctx, n, acked)
		if err != nil {
			return err
		}
		if lost != 0 {
			return fmt.Errorf("%d of %d confirmed rows are missing on %s", lost, len(acked), n.name)
		}
	}
	slots, err := standby.one(ctx, `SELECT count(*)::text AS v FROM pg_replication_slots`)
	if err != nil || slots != "0" {
		return fmt.Errorf("the standby keeps %s slots (%v)", slots, err)
	}
	slots, err = primary.one(ctx, `SELECT coalesce(string_agg(slot_name, ' '), 'none') AS v FROM pg_replication_slots`)
	if err != nil || slots != slotOf(standby) {
		return fmt.Errorf("the slots of the primary are %s, not %s (%v)", slots, slotOf(standby), err)
	}
	return nil
}

// same compares all rows of both servers, once nobody writes any more.
func (p *pair) same() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var got [2]string
	for i, n := range p.nodes {
		var err error
		if got[i], err = n.one(ctx, `SELECT count(*) || ' ' || md5(string_agg(id || node, ',' ORDER BY id)) AS v FROM public.w`); err != nil {
			return err
		}
	}
	if got[0] != got[1] {
		return fmt.Errorf("the servers hold different rows: %s and %s", got[0], got[1])
	}
	return nil
}

func labMajors(t *testing.T) []string {
	if os.Geteuid() != 0 {
		t.Fatal("the lab runs as root (it starts PostgreSQL as its own user)")
	}
	var out []string
	if v := os.Getenv("EXDB_REPLICA_MAJORS"); v != "" {
		out = strings.Split(v, ",")
	} else {
		for m := 16; m < 30; m++ {
			if _, err := os.Stat(fmt.Sprintf("/usr/lib/postgresql/%d/bin/postgres", m)); err == nil {
				out = append(out, strconv.Itoa(m))
			}
		}
	}
	if len(out) == 0 {
		t.Fatal("no PostgreSQL 16 or later is installed")
	}
	return out
}

func labInt(name string, def int64) int64 {
	if n, err := strconv.ParseInt(os.Getenv(name), 10, 64); err == nil && n > 0 {
		return n
	}
	return def
}

const labPairs = 4

func TestPglabSwitchover(t *testing.T) {
	majors := labMajors(t)
	rounds := int(labInt("EXDB_REPLICA_ROUNDS", 24))
	seed := labInt("EXDB_REPLICA_SEED", time.Now().UnixNano())
	t.Logf("%d switchovers, PostgreSQL %s, EXDB_REPLICA_SEED=%d", rounds, strings.Join(majors, ", "), seed)
	for i := 0; i < labPairs; i++ {
		major := majors[i%len(majors)]
		share := rounds / labPairs
		if i < rounds%labPairs {
			share++
		}
		t.Run(fmt.Sprintf("pair%d_pg%s", i, major), func(t *testing.T) {
			t.Parallel()
			p := newPair(t, "/usr/lib/postgresql/"+major+"/bin", seed+int64(i))
			primary, standby := p.nodes[0], p.nodes[1]
			p.write(primary)
			p.write(standby)
			primary.agent().odds, standby.agent().odds = 12, 12
			var stop sync.Once
			halt := func() { stop.Do(func() { close(p.stopWriters); p.writers.Wait() }) }
			t.Cleanup(halt)
			switched := 0
			for r := 0; r < share; r++ {
				p.log("===== round %d: %s is the primary", r, primary.name)
				before := primary
				end := p.trouble(p.rnd.Int63())
				primary, standby = p.switchover(primary, standby)
				end()
				if primary != before {
					switched++
				}
				if err := p.check(primary, standby); err != nil {
					t.Fatalf("round %d: %v", r, err)
				}
			}
			// Orders that are still on their way find a later epoch.
			p.late.Wait()
			halt()
			if err := p.check(primary, standby); err != nil {
				t.Fatalf("after the late orders: %v", err)
			}
			if err := p.same(); err != nil {
				t.Fatal(err)
			}
			p.stats["agent ended"] = primary.agent().ended + standby.agent().ended
			// Rare, and PostgreSQL's own doing. Often would be a defect of a step.
			if n := p.stats["did not start"]; n > 1+share/20 {
				t.Fatalf("%d of %d rounds needed a new standby", n, share)
			}
			acked := len(p.ackedRows())
			if acked == 0 || p.refused == 0 {
				t.Fatalf("the writers proved nothing: %d confirmed, %d refused", acked, p.refused)
			}
			t.Logf("%d rounds, %d switched, %d rows confirmed and none lost, %d writes refused by a read-only server, %v",
				share, switched, acked, p.refused, p.stats)
		})
	}
}

// The checks of the lab find what they are for: a standby promoted while the
// old primary still accepts writes.
func TestPglabFindsTwoPrimaries(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[len(majors)-1]+"/bin", 1)
	a, b := p.nodes[0], p.nodes[1]
	p.write(a)
	p.write(b)
	time.Sleep(300 * time.Millisecond)
	if _, err := b.one(context.Background(), `SELECT pg_promote(true, 50)::text AS v`); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	close(p.stopWriters)
	p.writers.Wait()
	if err := p.check(b, a); err == nil {
		t.Fatal("two primaries were not noticed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	lost, err := missing(ctx, b, p.ackedRows())
	if err != nil || lost == 0 {
		t.Fatalf("no lost row was noticed: %d %v", lost, err)
	}
	// The old primary cannot follow any more, and is told so.
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	s, err := b.state(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Promote(ctx, 2, end, slotOf(a)); !errors.Is(err, ErrOtherHistory) {
		t.Fatalf("a promotion before the fence was accepted: %v", err)
	}
	h, err := b.one(ctx, fmt.Sprintf(`SELECT pg_read_file('pg_wal/%08X.history') AS v`, s.Timeline))
	if err != nil {
		t.Fatal(err)
	}
	ancestors, err := parseHistory(h)
	if err != nil {
		t.Fatal(err)
	}
	err = a.member.Follow(ctx, 2, p.upstream(b, a), Promotion{Timeline: s.Timeline, Ancestors: ancestors})
	if !errors.Is(err, ErrDiverged) {
		t.Fatalf("a diverged server was made to follow: %v", err)
	}
}

// A standby that lacks WAL is not promoted, and gets the rest from the fenced
// server once the link works again.
func TestPglabWaitsForTheLastWrite(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[0]+"/bin", 1)
	a, b := p.nodes[0], p.nodes[1]
	a.link.set(true, false)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	c, err := a.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Exec(ctx, `INSERT INTO public.w VALUES ('last', 'a')`); err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	p.acked = []string{"last"}
	if _, err := b.member.Fence(ctx, 2); !errors.Is(err, ErrNotPrimary) {
		t.Fatalf("a standby was fenced: %v", err)
	}
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	short, stop := context.WithTimeout(ctx, 2*time.Second)
	_, err = b.member.Promote(short, 2, end, slotOf(a))
	stop()
	if !errors.Is(err, ErrBehind) {
		t.Fatalf("a standby without the last write: %v", err)
	}
	// A crash does not bring the fenced server back as a primary.
	if err := a.crash(ctx); err != nil {
		t.Fatal(err)
	}
	a.link.set(false, false)
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	p.finish(b, a, 2, promo)
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// A promotion that was asked for and not finished does not happen after Hold
// has answered.
func TestPglabHoldEndsAPendingPromotion(t *testing.T) {
	t.Run("by_a_step", func(t *testing.T) { holdEndsAPendingPromotion(t, true) })
	// A person asked for it: nothing here knows.
	t.Run("by_hand", func(t *testing.T) { holdEndsAPendingPromotion(t, false) })
}

func holdEndsAPendingPromotion(t *testing.T, recorded bool) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[len(majors)-1]+"/bin", 1)
	b := p.nodes[1]
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	// What Promote leaves when its process dies right after it asked, with a
	// server too slow to act on it.
	if recorded {
		if err := b.member.enter(2, actionPromote); err != nil {
			t.Fatal(err)
		}
	}
	v, err := b.one(ctx, `SELECT pid::text AS v FROM pg_stat_activity WHERE backend_type = 'startup'`)
	if err != nil {
		t.Fatal(err)
	}
	startup, err := strconv.Atoi(v)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(startup, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	if _, err := b.one(ctx, `SELECT pg_promote(false)::text AS v`); err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(500 * time.Millisecond)
		_ = syscall.Kill(startup, syscall.SIGCONT)
	}()
	held, err := b.member.Hold(ctx, 3)
	if err != nil {
		t.Fatal(err)
	}
	// The request is settled: from here on no step may start this server without
	// its signal.
	if r, err := b.member.readEpoch(); err != nil || r != (epochRecord{3, actionHold, 1}) {
		t.Fatalf("the record says %+v, %v", r, err)
	}
	time.Sleep(2 * time.Second)
	after, err := b.state(ctx)
	if err != nil || after.InRecovery != held.InRecovery {
		t.Fatalf("held as %+v, later %+v (%v)", held, after, err)
	}
	if _, err := b.member.Promote(ctx, 2, held.Position, SlotPrefix+"a"); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("the earlier promotion: %v", err)
	}
}

// A primary that crashes while it is being fenced comes back read-only, and
// its end covers what it had confirmed.
func TestPglabFenceAcrossACrash(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[0]+"/bin", 1)
	a := p.nodes[0]
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	c, err := a.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Exec(ctx, `INSERT INTO public.w SELECT 'bulk-' || g, repeat('x', 200) FROM generate_series(1, 200000) g`); err != nil {
		t.Fatal(err)
	}
	s, err := readState(ctx, c)
	_ = c.Close()
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.enter(2, actionFence); err != nil {
		t.Fatal(err)
	}
	if err := a.member.writeSignal(); err != nil {
		t.Fatal(err)
	}
	if err := a.crash(ctx); err != nil {
		t.Fatal(err)
	}
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if end.LSN < s.LSN || end.Timeline != s.Timeline || end.SystemIdentifier != s.SystemIdentifier {
		t.Fatalf("the end %+v is before the confirmed position %+v", end, s)
	}
	if n, err := a.one(ctx, `SELECT count(*)::text AS v FROM public.w`); err != nil || n != "200000" {
		t.Fatalf("%s rows, %v", n, err)
	}
	if _, err := a.one(ctx, `INSERT INTO public.w VALUES ('late', 'a') RETURNING id AS v`); err == nil {
		t.Fatal("the fenced server accepted a write")
	}
}

func (n *node) exec(ctx context.Context, sql string) error {
	c, err := n.answers(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	return c.Exec(ctx, sql)
}

// forLateServers is the limit d of a whole test that starts servers many times,
// longer when tooling/dev/slow-postgres.sh makes each start take longer. The
// limits of the single steps stay as they are.
func forLateServers(d time.Duration) time.Duration {
	late, err := strconv.ParseFloat(os.Getenv("EXDB_SLOW_PG_SECONDS"), 64)
	if err != nil {
		return d
	}
	return time.Duration(float64(d) * (1 + late))
}

func labContext(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), forLateServers(time.Minute))
	t.Cleanup(cancel)
	return ctx
}

// labRound gives one round of a test that goes through many the time a whole
// test has. One limit for all rounds together says how fast the machine is, not
// whether a step hangs; this one still ends a step that does. A test that fails
// says how long each round took.
func labRound(t *testing.T, what string, round func(ctx context.Context)) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), forLateServers(time.Minute))
	defer cancel()
	began := time.Now()
	defer func() { t.Logf("%s: %s", what, time.Since(began).Round(time.Millisecond)) }()
	round(ctx)
}

// Configuration that would undo the fence later is refused before anything
// happens: the primary goes on, unfenced.
func TestPglabRefusesConfiguration(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[0]+"/bin", 1)
	a, b := p.nodes[0], p.nodes[1]
	ctx := labContext(t)
	auto := func(n *node, line string) {
		t.Helper()
		if err := os.WriteFile(n.dir+"/data/postgresql.auto.conf", []byte(line+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for i, line := range []string{
		"recovery_target_time = '2020-01-01 00:00:00+00'",
		"recovery_target = 'immediate'",
		"primary_conninfo = 'host=other'",
		"recovery_target_timeline = 'latest'",
		"primary_slot_name = 'other'",
		"hot_standby = off",
		"max_connections = 5",
		"nonsense",
	} {
		auto(a, line)
		if _, err := a.member.Fence(ctx, int64(2+i)); !errors.Is(err, ErrConfiguration) {
			t.Fatalf("%s: the fence said %v", line, err)
		}
		if err := a.exec(ctx, `INSERT INTO public.w VALUES ('`+strconv.Itoa(i)+`', 'a')`); err != nil {
			t.Fatalf("%s: the refused fence changed the primary: %v", line, err)
		}
	}
	// Also when the server already runs with it.
	auto(a, "hot_standby = off")
	for _, f := range []func(context.Context) error{a.Stop, a.comesUp} {
		if err := f(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := a.member.Fence(ctx, 19); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("hot_standby is off: the fence said %v", err)
	}
	auto(a, "")
	for _, f := range []func(context.Context) error{a.Stop, a.comesUp} {
		if err := f(ctx); err != nil {
			t.Fatal(err)
		}
	}
	end, err := a.member.Fence(ctx, 20)
	if err != nil {
		t.Fatal(err)
	}
	auto(b, "recovery_target_action = 'promote'\nrecovery_target_xid = '900'")
	if _, err := b.member.Promote(ctx, 20, end, slotOf(a)); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("the promotion said %v", err)
	}
	auto(b, "")
	promo, err := b.member.Promote(ctx, 20, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	auto(a, "recovery_target_xid = '900'")
	if err := a.member.Follow(ctx, 20, p.upstream(b, a), promo); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("following said %v", err)
	}
	auto(a, "")
	if err := a.member.Follow(ctx, 20, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// The new primary keeps the WAL for the old one from its first moment, however
// late the old one comes. And a standby that cannot get its WAL is never
// reported as following.
func TestPglabKeepsTheWALOfTheOldPrimary(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	for _, major := range []string{majors[0], majors[len(majors)-1]} {
		p := newPair(t, "/usr/lib/postgresql/"+major+"/bin", 1)
		a, b := p.nodes[0], p.nodes[1]
		ctx := labContext(t)
		churn := func() {
			t.Helper()
			for i := 0; i < 4; i++ {
				for _, sql := range []string{`INSERT INTO public.w SELECT gen_random_uuid(), 'b' FROM generate_series(1, 1000)`, `SELECT pg_switch_wal()`, `CHECKPOINT`} {
					if err := b.exec(ctx, sql); err != nil {
						t.Fatal(err)
					}
				}
			}
		}
		end, err := a.member.Fence(ctx, 2)
		if err != nil {
			t.Fatal(err)
		}
		promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
		if err != nil {
			t.Fatal(err)
		}
		churn()
		if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); err != nil {
			t.Fatalf("PostgreSQL %s: %v", major, err)
		}
		if err := p.check(b, a); err != nil {
			t.Fatal(err)
		}
		// Now the WAL is gone.
		if err := a.Stop(ctx); err != nil {
			t.Fatal(err)
		}
		if err := b.exec(ctx, `SELECT pg_drop_replication_slot('`+slotOf(a)+`')`); err != nil {
			t.Fatal(err)
		}
		churn()
		if err := b.member.EnsureSlot(ctx, 3, slotOf(a)); err != nil {
			t.Fatal(err)
		}
		if err := a.Start(ctx); err != nil {
			t.Fatal(err)
		}
		st, err := b.state(ctx)
		if err != nil {
			t.Fatal(err)
		}
		promo.LSN = st.LSN
		for i := 0; i < 5; i++ {
			short, stop := context.WithTimeout(ctx, time.Second)
			err := a.member.Follow(short, 3, p.upstream(b, a), promo)
			stop()
			if err == nil {
				t.Fatalf("PostgreSQL %s: a standby without its WAL was reported as following", major)
			}
		}
	}
}

// A slot that lost its WAL is replaced; one still in use by a dead connection
// does not stay behind.
func TestPglabSlots(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[len(majors)-1]+"/bin", 0) // wal_sender_timeout 60 s
	a, b := p.nodes[0], p.nodes[1]
	ctx := labContext(t)
	if err := a.exec(ctx, `ALTER SYSTEM SET max_slot_wal_keep_size = '1MB'`); err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `SELECT pg_reload_conf()`); err != nil {
		t.Fatal(err)
	}
	const other = SlotPrefix + "other"
	if err := a.member.EnsureSlot(ctx, 1, other); err != nil {
		t.Fatal(err)
	}
	status := func() string {
		t.Helper()
		v, err := a.one(ctx, `SELECT wal_status AS v FROM pg_replication_slots WHERE slot_name = '`+other+`'`)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	// The standby's own slot keeps up: before every checkpoint the standby has
	// confirmed all the WAL there is.
	confirmed := func() {
		t.Helper()
		for {
			v, err := a.one(ctx, `SELECT COALESCE(restart_lsn >= pg_current_wal_flush_lsn(), false)::text AS v
				FROM pg_replication_slots WHERE slot_name = '`+slotOf(b)+`'`)
			if err != nil {
				t.Fatal(err)
			}
			if v == "true" {
				return
			}
			if err := pause(ctx); err != nil {
				t.Fatal("the lab's standby does not keep up")
			}
		}
	}
	for i := 0; i < 20 && status() != "lost"; i++ {
		for _, sql := range []string{`INSERT INTO public.w SELECT gen_random_uuid(), 'a' FROM generate_series(1, 1000)`, `SELECT pg_switch_wal()`} {
			if err := a.exec(ctx, sql); err != nil {
				t.Fatal(err)
			}
		}
		confirmed()
		if err := a.exec(ctx, `CHECKPOINT`); err != nil {
			t.Fatal(err)
		}
	}
	if status() != "lost" {
		t.Fatal("the lab could not make a slot lose its WAL")
	}
	if err := b.member.EnsureSlot(ctx, 1, other); !errors.Is(err, ErrNotPrimary) {
		t.Fatalf("a slot on a standby: %v", err)
	}
	if err := a.member.EnsureSlot(ctx, 1, other); err != nil || status() == "lost" {
		t.Fatalf("a slot without its WAL was accepted: %v, %s", err, status())
	}
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	// The standby gets the end and streams, then the link stalls: the sender on
	// the fenced server keeps its slot.
	for {
		s, err := b.state(ctx)
		if err != nil {
			t.Fatal(err)
		}
		v, err := a.one(ctx, `SELECT active::text AS v FROM pg_replication_slots WHERE slot_name = '`+slotOf(b)+`'`)
		if err != nil {
			t.Fatal(err)
		}
		if s.LSN >= end.LSN && v == "true" {
			break
		}
		if err := pause(ctx); err != nil {
			t.Fatal("the lab's standby did not get the end")
		}
	}
	a.link.set(false, true)
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if v, err := a.one(ctx, `SELECT active::text AS v FROM pg_replication_slots WHERE slot_name = '`+slotOf(b)+`'`); err != nil || v != "true" {
		t.Fatalf("the lab has no slot in use: %s %v", v, err)
	}
	if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	a.link.set(false, false)
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// A second promotion that was given up leaves a server that was started to stay
// on its own timeline. It follows all the same.
func TestPglabFollowsAfterStayingOnItsTimeline(t *testing.T) {
	t.Parallel()
	majors := labMajors(t)
	p := newPair(t, "/usr/lib/postgresql/"+majors[0]+"/bin", 0)
	a, b := p.nodes[0], p.nodes[1]
	ctx := labContext(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.writeConnection(noUpstream("current")); err != nil {
		t.Fatal(err)
	}
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.Start(ctx); err != nil {
		t.Fatal(err)
	}
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// PostgreSQL crashes inside the promotion: it comes back as a primary on the
// old timeline, beside files of the timeline that never began. The step is
// finished properly, and the pair can be switched again.
func TestPglabCrashInsideThePromotion(t *testing.T) {
	majors := labMajors(t)
	for i, major := range majors {
		for _, history := range []bool{false, true} {
			for _, held := range []bool{false, true} {
				t.Run(fmt.Sprintf("pg%s_history_%v_held_%v", major, history, held), func(t *testing.T) {
					t.Parallel()
					p := newPair(t, "/usr/lib/postgresql/"+major+"/bin", int64(i))
					a, b := p.nodes[0], p.nodes[1]
					ctx := labContext(t)
					end, err := a.member.Fence(ctx, 2)
					if err != nil {
						t.Fatal(err)
					}
					crashInPromotion(t, ctx, b, end, history)
					p.acked = []string{"between"}
					e := int64(2)
					if held {
						s, err := b.member.Hold(ctx, 3)
						if err != nil || !s.Promoted || s.Timeline != 1 {
							t.Fatalf("held: %+v %v", s, err)
						}
						e = 4
					}
					promo, err := b.member.Promote(ctx, e, end, slotOf(a))
					if err != nil {
						t.Fatal(err)
					}
					if promo.Ancestors[len(promo.Ancestors)-1].Timeline != 1 || promo.Timeline < 2 {
						t.Fatalf("%+v", promo)
					}
					p.finish(b, a, e, promo)
					if err := p.check(b, a); err != nil {
						t.Fatal(err)
					}
					// And back.
					if end, err = b.member.Fence(ctx, e+1); err != nil {
						t.Fatal(err)
					}
					if promo, err = a.member.Promote(ctx, e+1, end, slotOf(b)); err != nil {
						t.Fatal(err)
					}
					p.finish(a, b, e+1, promo)
					if err := p.check(a, b); err != nil {
						t.Fatal(err)
					}
				})
			}
		}
	}
}
