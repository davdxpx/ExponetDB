//go:build pglab

package replica

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"math/rand"
	"net"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// The lab of a new major version (ADR-0045): a pair on the old version, clients
// that write all the time to it and to the new server, and the same bad line,
// crashes and steps cut short as in the switchover lab.

// labPrograms runs them as the servers' user. ended is asked before and after
// each one: an error ends the step there.
type labPrograms struct {
	cred  *syscall.Credential
	mu    sync.Mutex
	ended func(when, program string) error
}

func (l *labPrograms) ask(when, program string) error {
	l.mu.Lock()
	f := l.ended
	l.mu.Unlock()
	if f == nil {
		return nil
	}
	return f(when, program[strings.LastIndex(program, "/")+1:])
}

func (l *labPrograms) set(f func(when, program string) error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ended = f
}

func (l *labPrograms) Run(ctx context.Context, directory, program string, args ...string) (string, string, error) {
	if err := l.ask("before", program); err != nil {
		return "", "", err
	}
	var files [2]*os.File
	for i := range files {
		f, err := os.CreateTemp("", "exdb-major-*")
		if err != nil {
			return "", "", err
		}
		defer os.Remove(f.Name())
		defer f.Close()
		files[i] = f
	}
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Dir, cmd.Env = directory, []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.Stdout, cmd.Stderr = files[0], files[1]
	// Its own group, so that what it started ends with it.
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: l.cred, Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	err := cmd.Run()
	// A server that was just started when its program was ended stays. The next step
	// has to see it, so it gets the time to write its lock file.
	for _, a := range args {
		data := a[strings.Index(a, "=")+1:] // --old-datadir=…, or what follows -D
		if !strings.HasPrefix(data, "/") || !exists(data+"/PG_VERSION") {
			continue
		}
		for until := time.Now().Add(answerWait); !exists(data+"/postmaster.pid") && launching(data) && time.Now().Before(until); {
			time.Sleep(pollEvery)
		}
	}
	out, _ := os.ReadFile(files[0].Name())
	errOut, _ := os.ReadFile(files[1].Name())
	if err == nil {
		err = l.ask("after", program)
	}
	return string(out), string(errOut), err
}

type majorLab struct {
	*pair
	old, second, fresh *node
	programs           *labPrograms
	newBin             string
	checksums          bool
	broken             bool // the second is unstartable, and counted
}

// content is what an application may have, beside the table the clients write.
var content = []string{
	`CREATE ROLE app LOGIN PASSWORD 'x'`, `ALTER ROLE app SET statement_timeout = '7s'`, `GRANT pg_monitor TO app`,
	`CREATE SCHEMA "Odd name"`, `CREATE TABLE "Odd name"."Tab le" (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, v text NOT NULL)`,
	`INSERT INTO "Odd name"."Tab le" (v) SELECT md5(g::text) FROM generate_series(1, 5000) g`,
	`CREATE TABLE public.parts (id int, k int) PARTITION BY RANGE (k)`, `CREATE TABLE public.parts_1 PARTITION OF public.parts FOR VALUES FROM (0) TO (10)`,
	`INSERT INTO public.parts SELECT g, g % 10 FROM generate_series(1, 1000) g`,
	`CREATE STATISTICS public.st ON id, k FROM public.parts_1`, `ANALYZE`,
	`CREATE MATERIALIZED VIEW public.mv AS SELECT count(*) AS n FROM public.parts`, `CREATE SEQUENCE public.never_used`,
	`CREATE SEQUENCE public.set_ahead`, `SELECT setval('public.set_ahead', 100, false)`,
	`SELECT lo_create(4711)`, `ALTER SYSTEM SET work_mem = '5MB'`, `CREATE DATABASE app_db`, `CREATE EXTENSION pg_stat_statements SCHEMA public`,
}

func newMajorLab(t *testing.T, from, to string, seed int64) *majorLab {
	p := newPair(t, "/usr/lib/postgresql/"+from+"/bin", seed)
	l := &majorLab{pair: p, old: p.nodes[0], second: p.nodes[1], newBin: "/usr/lib/postgresql/" + to + "/bin"}
	ctx := labContext(t)
	for _, sql := range content {
		if err := l.old.exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	// Both kinds of old clusters: with checksums and without.
	if seed%2 == 0 {
		for _, n := range p.nodes {
			if err := n.stop(ctx, "fast"); err != nil {
				t.Fatal(err)
			}
			if out, err := n.run(ctx, "pg_checksums", "--enable", "--no-sync", "-D", n.dir+"/data"); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			if err := n.comesUp(ctx); err != nil {
				t.Fatal(err)
			}
		}
		l.checksums = true
	}
	dir := l.old.root() + "/n"
	n := &node{name: "n", bin: l.newBin, dir: dir, port: freePort(t), cred: l.old.cred, options: []string{"-c", "config_file=" + dir + "/postgresql.conf"}}
	n.conf = fmt.Sprintf(labConf, n.dir, n.port, "60s") + "shared_preload_libraries = 'pg_stat_statements'\n"
	for _, d := range []string{dir, l.old.root() + "/epoch-n"} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(os.Chown(dir, int(n.cred.Uid), int(n.cred.Gid)), os.WriteFile(dir+"/postgresql.conf", []byte(n.conf), 0o644),
		os.WriteFile(dir+"/hba.conf", []byte("local all all trust\n"), 0o644)); err != nil {
		t.Fatal(err)
	}
	n.member = &Member{DataDirectory: dir + "/data", ConnectionFile: dir + "/upstream.conf", EpochFile: l.old.root() + "/epoch-n/epoch",
		Server: &agent{Server: n, rnd: rand.New(rand.NewSource(seed))}, Connect: n.connect}
	l.fresh, l.programs = n, &labPrograms{cred: n.cred}
	t.Cleanup(func() {
		l.programs.set(nil)
		stop := context.Background()
		_ = n.stop(stop, "immediate")
		for e := range p.epoch + 1 {
			if u := l.major(e); exists(u.work()) {
				_ = errors.Join(u.OldCopy().Server.Stop(stop), u.upgraded().Stop(stop))
			}
		}
	})
	return l
}

func (l *majorLab) major(copied int64) *Major {
	return &Major{New: l.fresh.member, Copy: copied, Superuser: "postgres", OldBin: l.old.bin, NewBin: l.newBin, Programs: l.programs}
}

func (l *majorLab) copySlot(e int64) string { return SlotPrefix + "major" + strconv.FormatInt(e, 10) }

func (l *majorLab) copyUpstream(e int64) Upstream {
	return Upstream{Host: "127.0.0.1", Port: l.old.link.port(), User: "exponetdb_replica", ApplicationName: l.copySlot(e), Slot: l.copySlot(e), SSLMode: "disable"}
}

// takeCopy makes the copy of an epoch and lets it follow.
func (l *majorLab) takeCopy(ctx context.Context, e int64) (Source, error) {
	u := l.major(e)
	limits, err := l.old.member.Limits(ctx)
	if err != nil {
		return Source{}, err
	}
	if err := u.Prepare(ctx, limits); err != nil {
		return Source{}, err
	}
	old := u.OldCopy()
	if err := l.old.member.EnsureSlot(ctx, e, l.copySlot(e)); err != nil {
		return Source{}, err
	}
	source, err := l.old.member.Source(ctx)
	if err != nil {
		return Source{}, err
	}
	if err := old.DiscardCopies(ctx, e); err != nil {
		return Source{}, err
	}
	args, err := CopyArguments(l.copyUpstream(e), old.CopyDirectory(e))
	if err != nil {
		return Source{}, err
	}
	if out, err := l.old.run(ctx, "pg_basebackup", args...); err != nil {
		return Source{}, fmt.Errorf("%w: %s", err, out)
	}
	if err := u.PlaceCopy(ctx, source, l.copyUpstream(e)); err != nil {
		return Source{}, err
	}
	return source, l.busy(ctx, func() error { return old.Follow(ctx, e, l.copyUpstream(e), source.Promotion) })
}

// busy keeps the primary writing: an idle one is silent for up to fifteen
// seconds, and nobody can tell a standby that has everything from one that is
// not reached.
func (l *majorLab) busy(ctx context.Context, f func() error) error {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			_ = l.old.exec(ctx, `SELECT pg_logical_emit_message(true, 'lab', 'busy')`)
			_ = pause(ctx)
		}
	}()
	defer func() { cancel(); <-done }()
	return f()
}

// promoted is a copy that ran on until now, as a rehearsal takes it: made in one
// epoch and opened in the next, l.epoch.
func (l *majorLab) promoted(ctx context.Context) (*Major, error) {
	l.epoch += 2
	e := l.epoch
	source, err := l.takeCopy(ctx, e-1)
	if err != nil {
		return nil, err
	}
	at := Position{SystemIdentifier: source.SystemIdentifier, Timeline: source.Timeline, LSN: source.LSN}
	u := l.major(e - 1)
	_, err = u.OldCopy().Promote(ctx, e, at, NoFollower)
	return u, err
}

func markNew(ctx context.Context, connect func(context.Context, string) (*pgwire.Conn, error)) error {
	c, err := connect(ctx, "postgres")
	if err != nil {
		return err
	}
	defer c.Close()
	return c.Exec(ctx, `CREATE TABLE IF NOT EXISTS public.marked AS SELECT 1 AS generation`)
}

func majorPairs(t *testing.T) [][2]string {
	majors := labMajors(t)
	last := majors[len(majors)-1]
	if n, err := strconv.Atoi(last); err != nil || n < 18 || len(majors) < 2 {
		t.Fatal("the lab of a new major version needs PostgreSQL 18 and an older one")
	}
	var out [][2]string
	for _, m := range majors[:len(majors)-1] {
		out = append(out, [2]string{m, last})
	}
	return out
}

func labMajor(t *testing.T) (*majorLab, context.Context) {
	t.Parallel()
	pairs := majorPairs(t)
	return newMajorLab(t, pairs[len(pairs)-1][0], pairs[len(pairs)-1][1], 0), labContext(t)
}

// The way the ADR describes it, at random with everything that can go wrong.
func TestPglabMajorChange(t *testing.T) {
	pairs := majorPairs(t)
	rounds := int(labInt("EXDB_MAJOR_ROUNDS", 4))
	seed := labInt("EXDB_REPLICA_SEED", time.Now().UnixNano())
	t.Logf("%d changes, EXDB_REPLICA_SEED=%d", rounds, seed)
	// Rare. Often would be a defect of a step.
	var notStarted atomic.Int64
	t.Cleanup(func() {
		if n := int(notStarted.Load()); n > 1+rounds/20 {
			t.Errorf("%d standbys in %d changes did not start any more", n, rounds)
		}
	})
	for i := range rounds {
		of := pairs[i%len(pairs)]
		t.Run(fmt.Sprintf("%d_from_%s_to_%s", i, of[0], of[1]), func(t *testing.T) {
			t.Parallel()
			l := newMajorLab(t, of[0], of[1], seed+int64(i))
			l.run()
			notStarted.Add(int64(l.stats["did not start"]))
		})
	}
}

func (l *majorLab) run() {
	t := l.t
	for _, n := range []*node{l.old, l.second, l.fresh} {
		l.write(n)
		n.agent().odds = 15
	}
	var once sync.Once
	halt := func() { once.Do(func() { close(l.stopWriters); l.writers.Wait() }) }
	t.Cleanup(halt)
	for tries := 0; ; tries++ {
		if l.rnd.Intn(3) == 0 {
			l.rehearse()
		}
		opened := l.change(tries < 4)
		primary := l.old
		if opened {
			primary = l.fresh
		}
		if err := l.only(primary); err != nil {
			t.Fatal(err)
		}
		if opened {
			break
		}
	}
	l.late.Wait()
	halt()
	if err := l.only(l.fresh); err != nil {
		t.Fatalf("after the late orders: %v", err)
	}
	if acked := len(l.ackedRows()); acked == 0 || l.refused == 0 {
		t.Fatalf("the writers proved nothing: %d confirmed, %d refused", acked, l.refused)
	}
	t.Logf("%d rows confirmed and none lost, %d writes refused, %v", len(l.ackedRows()), l.refused, l.stats)
}

// rehearse does all of it on a copy while the primary goes on.
func (l *majorLab) rehearse() {
	l.stats["rehearsed"]++
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	u, err := l.promoted(ctx)
	if err != nil {
		l.t.Fatalf("rehearsal: %v", err)
	}
	e := l.epoch
	if err := l.old.member.DropSlot(ctx, e, l.copySlot(u.Copy)); err != nil {
		l.t.Fatalf("rehearsal: %v", err)
	}
	r, err := u.Convert(ctx, e, ConvertOptions{Jobs: 2, CountRows: true, Mark: markNew})
	if err != nil {
		l.t.Fatalf("rehearsal: %v", err)
	}
	if r.Rows < 6000 || r.Databases < 3 || r.Tables < 3 {
		l.t.Fatalf("rehearsal counted %+v", r)
	}
	if err := u.Trial(ctx, e); err != nil {
		l.t.Fatalf("rehearsal: %v", err)
	}
	if err := u.Discard(ctx, e); err != nil {
		l.t.Fatalf("rehearsal: %v", err)
	}
	if left := l.leftovers(); left != "" {
		l.t.Fatalf("a rehearsal left %s", left)
	}
}

func (l *majorLab) leftovers() string {
	var out []string
	for _, d := range []string{l.fresh.dir, l.old.root() + "/epoch-n"} {
		names, _ := os.ReadDir(d)
		for _, n := range names {
			if strings.Contains(n.Name(), "-major-") || strings.Contains(n.Name(), "-copy-") || strings.Contains(n.Name(), upgradedSuffix) {
				out = append(out, n.Name())
			}
		}
	}
	return strings.Join(out, " ")
}

// change moves the pair to the new version and reports whether it is open.
func (l *majorLab) change(mayGiveUp bool) bool {
	l.epoch++
	copied := l.epoch
	end := l.trouble(l.rnd.Int63())
	for tries := 0; ; tries++ {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		// Its service brings a crashed primary back.
		err := l.old.comesUp(ctx)
		if err == nil {
			_, err = l.takeCopy(ctx, copied)
		}
		cancel()
		if err == nil {
			break
		}
		l.log("copy: %v", err)
		if tries > 60 {
			l.t.Fatalf("copy: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	end()
	end = l.trouble(l.rnd.Int63())
	defer func() { end() }()
	l.epoch++
	e, u := l.epoch, l.major(copied)
	l.log("the change is epoch %d", e)
	var last, at Position
	steps := []struct {
		name string
		f    func(ctx context.Context) error
	}{
		{"fence", func(ctx context.Context) (err error) { return keep(&l.mu, &last)(l.old.member.Fence(ctx, e)) }},
		{"promote the copy", func(ctx context.Context) error {
			l.mu.Lock()
			to := last
			l.mu.Unlock()
			_, err := u.OldCopy().Promote(ctx, e, to, NoFollower)
			return err
		}},
		{"hold the second", func(ctx context.Context) error {
			h, err := l.second.member.Hold(ctx, e)
			if err == nil && (h.Promoted || h.Unchecked) {
				err = fmt.Errorf("held: %+v", h)
			}
			return err
		}},
		{"convert", func(ctx context.Context) error {
			_, err := u.Convert(ctx, e, ConvertOptions{Jobs: 2, Mark: markNew})
			return err
		}},
		{"place", func(ctx context.Context) (err error) { return keep(&l.mu, &at)(u.PlaceNew(ctx, e)) }},
		{"open", func(ctx context.Context) error {
			l.mu.Lock()
			from := at
			l.mu.Unlock()
			_, err := l.fresh.member.Promote(ctx, e, from, NoFollower)
			return err
		}},
	}
	for _, s := range steps {
		began := time.Now()
		for tries := 0; ; tries++ {
			if mayGiveUp && l.rnd.Intn(15) == 0 {
				if !l.giveUp(u) {
					return false
				}
				goto opened
			}
			running := l.reboot(u)
			_, err := order(l.pair, s.name, func(ctx context.Context) (struct{}, error) {
				err := s.f(ctx)
				if err == nil {
					l.log("%s: done", s.name)
				}
				return struct{}{}, err
			})
			running()
			if err == nil {
				break
			}
			if tries > 40 && time.Since(began) > 90*time.Second {
				l.t.Fatalf("%s: %v", s.name, err)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
opened:
	until(l.pair, "discard", noValue(func(ctx context.Context) error { return u.Discard(ctx, l.epoch) }))
	return true
}

// reboot lets the new host fail once in a while, during the next order or right
// after it. Its service starts what is in its place, and nothing starts the
// private servers.
func (l *majorLab) reboot(u *Major) (wait func()) {
	if l.rnd.Intn(6) != 0 {
		return func() {}
	}
	l.stats["reboots"]++
	delay, done := time.Duration(l.rnd.Intn(1500))*time.Millisecond, make(chan struct{})
	go func() {
		defer close(done)
		time.Sleep(delay)
		l.log("the new host fails")
		for _, d := range []string{u.OldCopy().DataDirectory, u.UpgradedDirectory()} {
			content, _ := os.ReadFile(d + "/postmaster.pid")
			first, _, _ := strings.Cut(string(content), "\n")
			if pid, err := strconv.Atoi(first); err == nil && pid > 1 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		if exists(l.fresh.dir + "/data/PG_VERSION") {
			if err := l.fresh.crash(context.Background()); err != nil {
				l.log("crash: %v", err)
			}
		}
	}()
	return func() { <-done }
}

func keep(mu *sync.Mutex, to *Position) func(Position, error) error {
	return func(p Position, err error) error {
		if err == nil {
			mu.Lock()
			*to = p
			mu.Unlock()
		}
		return err
	}
}

// giveUp goes back to the old primary, or reports that the new server is open.
func (l *majorLab) giveUp(u *Major) bool {
	l.stats["given up"]++
	l.epoch++
	e := l.epoch
	held := until(l.pair, "give up", func(ctx context.Context) (Held, error) {
		h, err := u.GiveUp(ctx, e)
		if err == nil && h.Unchecked {
			err = errors.New("the new server's configuration was not checked")
		}
		return h, err
	})
	if held.Promoted {
		l.stats["given up too late"]++
		return true
	}
	end := until(l.pair, "fence to release", func(ctx context.Context) (Position, error) { return l.old.member.Fence(ctx, e) })
	l.epoch++
	after := l.epoch
	slot := slotOf(l.second)
	promo := until(l.pair, "release", func(ctx context.Context) (Promotion, error) { return l.old.member.Promote(ctx, after, end, slot) })
	last := after
	for tries := 0; ; tries++ {
		if l.secondBroken() {
			was := slotOf(l.second)
			last, promo = l.build(l.old, l.second)
			l.broken = false
			now := last
			until(l.pair, "drop the slot "+was, noValue(func(ctx context.Context) error { return l.old.member.DropSlot(ctx, now, was) }))
		}
		// A late order still has the epoch, the slot and the promotion it was given.
		now, up, by := last, l.upstream(l.old, l.second), promo
		_, err := order(l.pair, "the second follows again", noValue(func(ctx context.Context) error {
			return l.second.member.Follow(ctx, now, up, by)
		}))
		if err == nil {
			break
		}
		if tries > 40 {
			l.t.Fatalf("the second follows again: %v, %v", err, l.stats)
		}
	}
	until(l.pair, "drop the copy's slot", noValue(func(ctx context.Context) error { return l.old.member.DropSlot(ctx, last, l.copySlot(u.Copy)) }))
	until(l.pair, "discard", noValue(func(ctx context.Context) error { return u.Discard(ctx, last) }))
	// What was in its place already is a person's to remove.
	if exists(l.fresh.dir + "/data/PG_VERSION") {
		l.stats["given up in its place"]++
		if err := l.fresh.Stop(context.Background()); err != nil {
			l.t.Fatal(err)
		}
		if !exists(l.fresh.dir + "/data/" + signalFile) {
			l.t.Fatal("a server that was given up has no signal")
		}
		if err := os.RemoveAll(l.fresh.dir + "/data"); err != nil {
			l.t.Fatal(err)
		}
	}
	return false
}

// secondBroken: PostgreSQL does not start the second server any more, which is its
// own doing (ADR-0043 §7). It is counted once until the server is built again.
func (l *majorLab) secondBroken() bool {
	if !l.second.unstartable() {
		return false
	}
	if !l.broken {
		l.broken = true
		l.stats["did not start"]++
	}
	return true
}

// only: exactly this server accepts writes, also after a restart of all, and it
// has every confirmed row.
func (l *majorLab) only(primary *node) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	for _, restart := range []bool{false, true} {
		for _, n := range []*node{l.old, l.second, l.fresh} {
			if !exists(n.dir + "/data/PG_VERSION") {
				continue
			}
			// Its service starts it, also one that a step left stopped.
			start := n.Start
			if restart {
				start = n.crash
			}
			if err := start(ctx); err != nil {
				return err
			}
			c, err := n.answers(ctx)
			if err != nil && n == l.second && l.secondBroken() {
				continue // it accepts nothing, and is built again when it is needed
			}
			if err != nil {
				return fmt.Errorf("%s: %w", n.name, err)
			}
			s, err := readState(ctx, c)
			_ = c.Close()
			if err != nil {
				return err
			}
			if s.InRecovery == (n == primary) {
				return fmt.Errorf("%s is in recovery: %t, and %s should be the only primary", n.name, s.InRecovery, primary.name)
			}
		}
	}
	if primary == l.fresh {
		on, err := l.fresh.one(ctx, `SELECT current_setting('data_checksums') AS v`)
		if err != nil || (on == "on") != l.checksums {
			return fmt.Errorf("checksums: %s, and the old cluster: %t %w", on, l.checksums, err)
		}
	}
	return l.has(ctx, primary)
}

func (l *majorLab) has(ctx context.Context, n *node) error {
	want := l.ackedRows()
	c, err := n.answers(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	rows, err := c.Query(ctx, `SELECT id FROM public.w`)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for _, r := range rows.Each() {
		have[r.Text("id")] = true
	}
	for _, id := range want {
		if !have[id] {
			return fmt.Errorf("%s lost the confirmed row %s", n.name, id)
		}
	}
	return nil
}

// Wherever Convert and PlaceNew end, nothing accepts writes, and the repeated
// step finishes with the same content. One change ends at the first point where
// none ended yet, is repeated, ends at the next one, and so on. Each of
// four parts takes its own points; the last one is cancelled after one time after the other instead.
func TestPglabMajorCutShort(t *testing.T) {
	const parts = 4
	for part := range parts + 1 {
		t.Run(fmt.Sprint(part), func(t *testing.T) { majorCutShort(t, part, parts) })
	}
}

func majorCutShort(t *testing.T, part, parts int) {
	l, ctx := labMajor(t)
	u, err := l.promoted(ctx)
	if err != nil {
		t.Fatal(err)
	}
	e := l.epoch
	if err := l.old.member.DropSlot(ctx, e, l.copySlot(u.Copy)); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	seen, attempt := map[string]bool{}, map[string]int{}
	var ended string // where this attempt ended
	here := func(what string) error {
		mu.Lock()
		defer mu.Unlock()
		// An agent that ended does nothing more.
		if ended != "" {
			return errAgentEnded
		}
		p, err := u.readPhase()
		if err != nil {
			return err
		}
		what = p.Step + ": " + what
		attempt[what]++
		what += " " + strconv.Itoa(attempt[what])
		if seen[what] || part == parts {
			return nil
		}
		seen[what] = true
		h := fnv.New32a()
		_, _ = h.Write([]byte(what))
		if int(h.Sum32()%uint32(parts)) != part {
			return nil
		}
		ended = what
		return errAgentEnded
	}
	faults.Store(l.old.root(), func(step fsafe.Step, name string) error { return here(string(step) + " " + name) })
	l.programs.set(func(when, program string) error { return here(when + " " + program) })
	convert := func(ctx context.Context) (Position, error) {
		if _, err := u.Convert(ctx, e, ConvertOptions{Jobs: 2, CountRows: true, Mark: markNew}); err != nil && !errors.Is(err, ErrSuperseded) {
			return Position{}, err
		}
		return u.PlaceNew(ctx, e)
	}
	var at Position
	cuts, done := 0, false
	try := func(ctx context.Context) {
		mu.Lock()
		ended = ""
		clear(attempt)
		mu.Unlock()
		tryCtx, cancel := context.WithCancel(ctx)
		planned := part == parts && cuts < 20
		if planned {
			tryCtx, cancel = context.WithTimeout(ctx, time.Duration(cuts+1)*200*time.Millisecond)
		}
		var err error
		at, err = convert(tryCtx)
		// A query can end by the deadline a moment before the context does.
		cancelled := planned && (tryCtx.Err() != nil || timeUp(err))
		cancel()
		if done = err == nil; done {
			return
		}
		cuts++
		if ctx.Err() != nil {
			t.Fatalf("after %d cuts: out of time: %v", cuts, err)
		}
		if ended == "" && !cancelled {
			t.Fatalf("after %d cuts: %v", cuts, err)
		}
		if exists(l.fresh.dir + "/data/PG_VERSION") {
			if err := l.fresh.Start(ctx); err != nil {
				t.Fatalf("%s: %v", ended, err)
			}
			c, err := l.fresh.answers(ctx)
			if err != nil {
				t.Fatalf("%s: %v", ended, err)
			}
			s, err := readState(ctx, c)
			_ = c.Close()
			if err != nil || !s.InRecovery {
				t.Fatalf("%s: a start opened it: %+v %v", ended, s, err)
			}
		}
	}
	for !done {
		labRound(t, fmt.Sprintf("after %d cuts", cuts), try)
	}
	faults.Delete(l.old.root())
	l.programs.set(nil)
	t.Logf("ended early %d times, %d points", cuts, len(seen))
	if cuts < 5 {
		t.Fatal("too few to prove anything")
	}
	ctx = labContext(t)
	if again, err := u.PlaceNew(ctx, e); err != nil || again != at {
		t.Fatalf("once more: %+v %+v %v", at, again, err)
	}
	if err := l.fresh.exec(ctx, `CREATE TABLE public.refused ()`); err == nil {
		t.Fatal("it accepts writes before it is opened")
	}
	if _, err := l.fresh.member.Promote(ctx, e, at, NoFollower); err != nil {
		t.Fatal(err)
	}
	v, err := l.fresh.one(ctx, `SELECT (SELECT count(*) FROM "Odd name"."Tab le") || ' ' || (SELECT count(*) FROM public.parts) || ' ' ||
		(SELECT count(*) FROM public.marked) || ' ' || current_setting('work_mem') AS v`)
	if err != nil || v != "5000 1000 1 4MB" {
		t.Fatalf("%q %v", v, err)
	}
	// A removal that was cut short is repeated.
	if err := os.Remove(u.OldCopy().DataDirectory + "/PG_VERSION"); err != nil {
		t.Fatal(err)
	}
	if err := u.Discard(ctx, e); err != nil {
		t.Fatal(err)
	}
	if left := l.leftovers(); left != "" {
		t.Fatalf("left over: %s", left)
	}
}

// What the primary has that does not come along is found on it.
func TestPglabMajorObstacles(t *testing.T) {
	l, ctx := labMajor(t)
	connect := func(ctx context.Context, database string) (*pgwire.Conn, error) {
		return pgwire.Connect(ctx, pgwire.Options{SocketDirectory: l.old.dir, Port: l.old.port, User: "postgres", Database: database})
	}
	if o, _, err := l.old.member.Obstacles(ctx, connect); err != nil || len(o) != 0 {
		t.Fatalf("%v %v", o, err)
	}
	if _, _, err := l.second.member.Obstacles(ctx, connect); !errors.Is(err, ErrNotPrimary) {
		t.Fatalf("asked a standby: %v", err)
	}
	for _, sql := range []string{`ALTER SYSTEM SET max_prepared_transactions = 2`, `ALTER SYSTEM SET wal_level = logical`,
		`ALTER SYSTEM SET archive_mode = always`, `ALTER SYSTEM SET archive_command = '/bin/true'`} {
		if err := l.old.exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	if err := l.old.crash(ctx); err != nil {
		t.Fatal(err)
	}
	up, err := l.old.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_ = up.Close()
	space := l.old.dir + "/space"
	if err := errors.Join(os.Mkdir(space, 0o700), os.Chown(space, int(l.old.cred.Uid), int(l.old.cred.Gid))); err != nil {
		t.Fatal(err)
	}
	c, err := connect(ctx, "app_db")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for _, sql := range []string{`CREATE UNLOGGED TABLE public.cache (id int)`,
		`CREATE SUBSCRIPTION sub CONNECTION 'host=nowhere' PUBLICATION p WITH (connect = false)`,
		`CREATE TABLESPACE far LOCATION '` + space + `'`, `SELECT pg_create_logical_replication_slot('changes', 'pgoutput')`,
		`CREATE TABLE public.twice AS SELECT 1 AS id FROM generate_series(1, 2)`,
		`BEGIN`, `CREATE TABLE public.waits (id int)`, `PREPARE TRANSACTION 'half done'`} {
		if err := c.Exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	if err := c.Exec(ctx, `CREATE UNIQUE INDEX CONCURRENTLY broken ON public.twice (id)`); err == nil {
		t.Fatal("the index was built")
	}
	o, more, err := l.old.member.Obstacles(ctx, connect)
	if got := fmt.Sprint(o); err != nil || more || got != "[{archive_always archive_mode} {logical_slot changes} {prepared_transaction half done} "+
		"{subscription sub} {tablespace far} {invalid_index app_db.public.broken} {unlogged_table app_db.public.cache}]" {
		t.Fatalf("%s %v", got, err)
	}
	for i := range obstaclesMax {
		if err := c.Exec(ctx, `CREATE UNLOGGED TABLE public.cache`+strconv.Itoa(i)+` (id int)`); err != nil {
			t.Fatal(err)
		}
	}
	if o, more, err = l.old.member.Obstacles(ctx, connect); err != nil || !more || len(o) != obstaclesMax {
		t.Fatalf("%d, others: %t, %v", len(o), more, err)
	}
}

// What Convert refuses, and that nothing was opened then.
func TestPglabMajorRefuses(t *testing.T) {
	l, ctx := labMajor(t)
	convert := func(u *Major, e int64) error {
		_, err := u.Convert(ctx, e, ConvertOptions{CountRows: true, Mark: markNew})
		return err
	}
	limits, err := l.old.member.Limits(ctx)
	if err != nil {
		t.Fatal(err)
	}
	place := l.fresh.dir + "/data"
	if err := errors.Join(os.Mkdir(place, 0o700), syscall.Mount("none", place, "tmpfs", 0, "")); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(place, syscall.MNT_DETACH) })
	if err := l.major(2).Prepare(ctx, limits); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("a mount point: %v", err)
	}
	if err := errors.Join(syscall.Unmount(place, 0), os.WriteFile(place+"/x", nil, 0o600)); err != nil {
		t.Fatal(err)
	}
	if err := l.major(2).Prepare(ctx, limits); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("a place with data: %v", err)
	}
	if err := errors.Join(os.RemoveAll(place), os.Chown(l.fresh.dir, 0, 0)); err != nil {
		t.Fatal(err)
	}
	if err := l.major(2).Prepare(ctx, limits); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("a parent of root: %v", err)
	}
	if err := os.Chown(l.fresh.dir, int(l.fresh.cred.Uid), int(l.fresh.cred.Gid)); err != nil {
		t.Fatal(err)
	}
	if _, err := l.takeCopy(ctx, 2); err != nil {
		t.Fatal(err)
	}
	l.epoch = 3
	u := l.major(2)
	if err := convert(u, 3); !errors.Is(err, ErrNoCopy) {
		t.Fatalf("a copy that still follows: %v", err)
	}
	source, err := l.old.member.Source(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := u.OldCopy().Promote(ctx, 3, Position{source.SystemIdentifier, source.Timeline, source.LSN}, NoFollower); err != nil {
		t.Fatal(err)
	}
	inside := u.connect
	sql := func(database, sql string) {
		t.Helper()
		c, err := inside(ctx, database)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		if err := c.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	ready := func(u *Major) {
		t.Helper()
		c, err := u.OldCopy().ready(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
	}
	// What ALTER SYSTEM set on the primary is not the copy's.
	if c, err := inside(ctx, "postgres"); err != nil {
		t.Fatal(err)
	} else if rows, err := c.Query(ctx, `SELECT current_setting('work_mem') || current_setting('archive_mode') || current_setting('listen_addresses') AS v`); err != nil || rows.Each()[0].Text("v") != "4MBoff" {
		t.Fatalf("the copy's settings: %v", err)
	} else {
		_ = c.Close()
	}
	// The instance is of the version it is said to be.
	l.fresh.bin = l.old.bin
	if err := convert(u, 3); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("a move to a version nobody tried: %v", err)
	}
	l.fresh.bin = l.newBin
	// The instance's own configuration.
	real := l.fresh.dir + "/postgresql.conf"
	if err := os.WriteFile(real, []byte(l.fresh.conf+"recovery_target_time = '2030-01-01'\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := convert(u, 3); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("a recovery target: %v", err)
	}
	if err := os.WriteFile(real, []byte(l.fresh.conf+"hba_file = '"+l.fresh.dir+"/data/pg_hba.conf'\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := convert(u, 3); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("an access file in the data directory: %v", err)
	}
	for _, bad := range []string{"archive_mode = always", "restore_command = '/bin/false'", "data_directory = '" + l.old.dir + "/data'"} {
		if err := os.WriteFile(real, []byte(l.fresh.conf+bad+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := convert(u, 3); !errors.Is(err, ErrConfiguration) {
			t.Fatalf("%s: %v", bad, err)
		}
	}
	if err := os.WriteFile(real, []byte(l.fresh.conf), 0o644); err != nil {
		t.Fatal(err)
	}
	// After the host failed, the number in postmaster.pid is the old primary's.
	// It is not the copy's server, and it goes on.
	private := u.OldCopy().Server
	if err := private.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(l.old.dir + "/data/postmaster.pid")
	if err != nil {
		t.Fatal(err)
	}
	for _, sign := range []string{"", "-"} {
		if err := os.WriteFile(u.OldCopy().DataDirectory+"/postmaster.pid", []byte(sign+string(content)), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := private.Stop(ctx); err != nil {
			t.Fatal(err)
		}
		if _, err := l.old.one(ctx, `SELECT 'here' AS v`); err != nil {
			t.Fatalf("somebody else's server was stopped: %v", err)
		}
	}
	// One in single-user mode, as initdb starts it, is waited for.
	single := exec.Command(l.old.bin+"/postgres", "--single", "-D", u.OldCopy().DataDirectory, "-c", "config_file="+u.work()+"/old.conf", "postgres")
	single.SysProcAttr, single.Dir = &syscall.SysProcAttr{Credential: l.old.cred}, u.work()
	in, err := single.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := single.Start(); err != nil {
		t.Fatal(err)
	}
	for !exists(u.OldCopy().DataDirectory + "/postmaster.pid") {
		if err := pause(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if err := within(ctx, 500*time.Millisecond, private.Stop); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a server in single-user mode: %v", err)
	}
	if err := errors.Join(in.Close(), single.Wait(), private.Stop(ctx)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(u.OldCopy().DataDirectory+"/postmaster.pid", content, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := private.Start(ctx); err != nil {
		t.Fatalf("it does not start beside an old number: %v", err)
	}
	// Data that is already there.
	if err := os.MkdirAll(l.fresh.dir+"/data/base", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := convert(u, 3); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("an instance with data: %v", err)
	}
	if err := os.RemoveAll(l.fresh.dir + "/data"); err != nil {
		t.Fatal(err)
	}
	// Text sorted by another version of the library.
	if err := u.OldCopy().Server.Start(ctx); err != nil {
		t.Fatal(err)
	}
	ready(u)
	sql("postgres", `UPDATE pg_database SET datcollversion = 'other' WHERE datname = 'app_db'`)
	if err := convert(u, 3); !errors.Is(err, ErrCollation) {
		t.Fatalf("another collation version: %v", err)
	}
	sql("postgres", `UPDATE pg_database SET datcollversion = NULL WHERE datname = 'app_db'`)
	// One of PostgreSQL's own, and one that an index uses. Nobody uses the third.
	sql("app_db", `CREATE TABLE public.names (v text)`)
	sql("app_db", `CREATE INDEX ON public.names (v COLLATE "de-x-icu")`)
	sql("app_db", `UPDATE pg_collation SET collversion = 'other' WHERE collname = 'fr-x-icu'`)
	for _, name := range []string{"unicode", "de-x-icu"} {
		c, err := inside(ctx, "app_db")
		if err != nil {
			t.Fatal(err)
		}
		rows, err := c.Query(ctx, `SELECT collversion AS v FROM pg_collation WHERE collname = $1`, name)
		_ = c.Close()
		if err != nil {
			t.Fatal(err)
		}
		sql("app_db", `UPDATE pg_collation SET collversion = 'other' WHERE collname = '`+name+`'`)
		if err := convert(u, 3); !errors.Is(err, ErrCollation) {
			t.Fatalf("another version of %s: %v", name, err)
		}
		sql("app_db", `UPDATE pg_collation SET collversion = '`+rows.Each()[0].Text("v")+`' WHERE collname = '`+name+`'`)
	}
	// An index whose building failed does not come along, and does not stop it.
	sql("app_db", `CREATE TABLE public.twice AS SELECT 'x'::text AS id FROM generate_series(1, 2)`)
	if c, err := inside(ctx, "app_db"); err != nil {
		t.Fatal(err)
	} else if err := c.Exec(ctx, `CREATE UNIQUE INDEX CONCURRENTLY broken ON public.twice (id COLLATE "sv-x-icu")`); err == nil {
		t.Fatal("the index was built")
	} else {
		_ = c.Close()
	}
	// Something pg_upgrade refuses: its own reason comes along, and the copy can be
	// used again.
	sql("app_db", `CREATE TABLE public.odd (p regproc)`)
	var refused *RefusedError
	if err := convert(u, 3); !errors.As(err, &refused) || !strings.Contains(refused.Reason, "public.odd.p") {
		t.Fatalf("a type that cannot be carried over: %v %+v", err, refused)
	}
	if err := u.OldCopy().Server.Start(ctx); err != nil {
		t.Fatal(err)
	}
	ready(u)
	sql("app_db", `DROP TABLE public.odd`)
	// Something is missing afterwards.
	l.programs.set(func(when, program string) error {
		if when == "before" && program == "vacuumdb" {
			c, err := inside(ctx, "postgres")
			if err != nil {
				return err
			}
			defer c.Close()
			return errors.Join(c.Exec(ctx, `DELETE FROM public.parts WHERE id = 7`), c.Exec(ctx, `DROP SEQUENCE public.never_used`),
				c.Exec(ctx, `SELECT setval('public.set_ahead', 1, false)`))
		}
		return nil
	})
	_, err = u.Convert(ctx, 3, ConvertOptions{CountRows: true})
	l.programs.set(nil)
	var found *FindingError
	if !errors.Is(err, ErrDifferent) || !errors.As(err, &found) || !slices.Equal(found.Names, []string{"postgres: relations of kind S",
		"postgres: rows of public.parts_1", "postgres: sequence public.never_used", "postgres: sequence public.set_ahead"}) {
		t.Fatalf("a missing sequence: %v %q", err, found.Names)
	}
	if _, err := u.PlaceNew(ctx, 3); !errors.Is(err, ErrNoCopy) {
		t.Fatalf("a cluster that differs got its place: %v", err)
	}
	// Another epoch cannot use this copy.
	if err := convert(u, 4); !errors.Is(err, ErrCopySpent) {
		t.Fatalf("a used copy: %v", err)
	}
	if h, err := u.GiveUp(ctx, 5); err != nil || h.Promoted {
		t.Fatalf("%+v %v", h, err)
	}
	if err := convert(u, 3); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("a late order: %v", err)
	}
}

// The new server sorts with another version of the library than the old one, and
// each finds its own version recorded.
func TestPglabMajorSortsDifferently(t *testing.T) {
	l, ctx := labMajor(t)
	for _, sql := range []string{`CREATE TABLE public.names (v text)`, `CREATE INDEX ON public.names (v COLLATE "de-x-icu")`} {
		if err := l.old.exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	u, err := l.promoted(ctx)
	if err != nil {
		t.Fatal(err)
	}
	l.programs.set(func(when, program string) error {
		if when != "before" || program != "vacuumdb" {
			return nil
		}
		c, err := u.connect(ctx, "postgres")
		if err != nil {
			return err
		}
		defer c.Close()
		return c.Exec(ctx, `UPDATE pg_collation SET collprovider = 'c', collcollate = 'C', collctype = 'C', colllocale = NULL, collversion = NULL WHERE collname = 'de-x-icu'`)
	})
	_, err = u.Convert(ctx, l.epoch, ConvertOptions{})
	l.programs.set(nil)
	var found *FindingError
	if !errors.Is(err, ErrCollation) || !errors.As(err, &found) || !slices.Equal(found.Names, []string{"postgres: sorting by pg_catalog.de-x-icu -1"}) {
		t.Fatalf("%v %+v", err, found)
	}
}

// A real configuration that does not start shows in the rehearsal, and one that
// was given up in its place is never opened.
func TestPglabMajorTrialAndGivingUp(t *testing.T) {
	l, ctx := labMajor(t)
	u, err := l.promoted(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := u.Trial(ctx, l.epoch); err == nil {
		t.Fatal("tried before it was converted")
	}
	// A limit of the database does not end the statistics.
	l.programs.set(func(when, program string) error {
		if program != "vacuumdb" {
			return nil
		}
		c, err := u.connect(ctx, "postgres")
		if err != nil {
			return err
		}
		defer c.Close()
		if when == "before" {
			if err := c.Exec(ctx, `ALTER DATABASE postgres SET statement_timeout = '1ms'`); err != nil {
				return err
			}
			// Nor a count.
			under, err := u.connect(ctx, "postgres")
			if err != nil {
				return err
			}
			defer under.Close()
			rows, err := under.Query(ctx, `SELECT current_setting('statement_timeout') || current_setting('lock_timeout') || current_setting('transaction_timeout') AS v`)
			if err == nil && rows.Each()[0].Text("v") != "000" {
				err = errors.New("a private session has a time limit")
			}
			return err
		}
		return c.Exec(ctx, `ALTER DATABASE postgres RESET statement_timeout`)
	})
	r, err := u.Convert(ctx, l.epoch, ConvertOptions{Jobs: 2, CountRows: true, Mark: markNew})
	l.programs.set(nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", r)
	if !slices.Equal(r.ExtensionsBehind, []string{"postgres/pg_stat_statements"}) {
		t.Fatalf("extensions with a newer version: %v", r.ExtensionsBehind)
	}
	real := l.fresh.dir + "/postgresql.conf"
	for bad, why := range map[string]string{"shared_preload_libraries = 'no_such_library'\n": "no_such_library", "max_connections = 5\n": "max_connections",
		"recovery_target_time = '2030-01-01'\n": "", "ssl = on\nssl_cert_file = '/nowhere.crt'\n": "nowhere.crt"} {
		if err := os.WriteFile(real, []byte(l.fresh.conf+bad), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := within(ctx, 10*time.Second, func(ctx context.Context) error { return u.Trial(ctx, l.epoch) }); err == nil {
			t.Fatalf("it passed with %s", bad)
		} else if said := (*RefusedError)(nil); why != "" && (!errors.As(err, &said) || !strings.Contains(said.Reason, why)) {
			t.Fatalf("with %s it does not say why: %v %+v", bad, err, said)
		}
	}
	if err := os.WriteFile(real, []byte(l.fresh.conf), 0o644); err != nil {
		t.Fatal(err)
	}
	mine := l.fresh.member.Connect
	l.fresh.member.Connect = l.old.connect
	if err := u.Trial(ctx, l.epoch); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("another server answered: %v", err)
	}
	l.fresh.member.Connect = mine
	reached := false
	l.programs.set(func(when, program string) error {
		if c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(l.fresh.port)); err == nil {
			reached = true
			_ = c.Close()
		}
		return nil
	})
	if err := u.Trial(ctx, l.epoch); err != nil || reached {
		t.Fatalf("reached over the network: %t, %v", reached, err)
	}
	l.programs.set(nil)
	at, err := u.PlaceNew(ctx, l.epoch)
	if err != nil {
		t.Fatal(err)
	}
	if h, err := u.GiveUp(ctx, l.epoch+1); err != nil || h.Promoted || h.Down {
		t.Fatalf("%+v %v", h, err)
	}
	if _, err := l.fresh.member.Promote(ctx, l.epoch, at, NoFollower); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("a late order opened it: %v", err)
	}
	if _, err := u.PlaceNew(ctx, l.epoch); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("a late order: %v", err)
	}
	if err := l.only(l.old); err != nil {
		t.Fatal(err)
	}
	if err := u.Discard(ctx, l.epoch+1); err != nil {
		t.Fatal(err)
	}
	if v, err := l.fresh.one(ctx, `SELECT count(*)::text AS v FROM "Odd name"."Tab le"`); err != nil || v != "5000" {
		t.Fatalf("the copy's directory took data along: %s %v", v, err)
	}
}

// No program of the change runs an event trigger of a database: here each of
// them ends the session or the statement that would run it.
func TestPglabMajorRunsNoEventTrigger(t *testing.T) {
	l, ctx := labMajor(t)
	for _, sql := range []string{
		`CREATE FUNCTION public.refuse() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'an event trigger ran for %', current_setting('application_name'); END $$`,
		`CREATE EVENT TRIGGER at_login ON login EXECUTE FUNCTION public.refuse()`,
		`CREATE EVENT TRIGGER at_start ON ddl_command_start EXECUTE FUNCTION public.refuse()`,
		`ALTER EVENT TRIGGER at_login ENABLE ALWAYS`, `ALTER EVENT TRIGGER at_start ENABLE ALWAYS`,
	} {
		if err := l.old.exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	// They are live: a program without the setting is refused.
	if out, err := l.old.run(ctx, "vacuumdb", "-h", l.old.dir, "-p", strconv.Itoa(l.old.port), "-U", "postgres", "-d", "postgres", "--analyze-only"); err == nil {
		t.Fatalf("the event trigger did not run: %s", out)
	}
	u, err := l.promoted(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := u.Convert(ctx, l.epoch, ConvertOptions{Jobs: 2, CountRows: true, Mark: markNew}); err != nil {
		t.Fatal(err)
	}
	if err := u.Trial(ctx, l.epoch); err != nil {
		t.Fatal(err)
	}
}
