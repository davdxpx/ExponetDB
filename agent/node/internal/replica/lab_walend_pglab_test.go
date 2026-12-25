//go:build pglab

package replica

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

// How far the data of a stopped standby goes, against PostgreSQL's own answer: a
// server that starts on a copy of the directory, reaches nobody, and replays what
// lies there. Three servers: a primary, the standby that takes over from it now
// and then, and the one that is looked at. That one is stopped in every state the
// lab can bring it into. Then its copies are damaged: the reader may refuse them,
// or name the same end, or name one that the received position proves wrong.

type endLab struct {
	t       *testing.T
	rnd     *rand.Rand
	root    string
	segment uint64
	nodes   [3]*node // the primary, the next one, and the one that is looked at
	life    context.Context
	stats   map[string]int
	steps   []string
}

func (l *endLab) say(f string, a ...any) { l.steps = append(l.steps, fmt.Sprintf(f, a...)) }

func (l *endLab) must(err error) {
	l.t.Helper()
	if err != nil {
		l.t.Fatal(err)
	}
}

func (l *endLab) sql(n *node, sql string) string {
	l.t.Helper()
	v, err := n.one(l.life, sql)
	l.must(err)
	return v
}

// follow points a standby at a primary; it takes effect with the next start.
func (l *endLab) follow(standby, primary *node) {
	l.t.Helper()
	l.must(os.WriteFile(standby.dir+"/upstream.conf", fmt.Appendf(nil,
		"primary_conninfo = 'host=127.0.0.1 port=%d user=exponetdb_replica sslmode=disable application_name=%s'\n", primary.link.port(), standby.name), 0o644))
}

func newEndLab(t *testing.T, major string, segment uint64, seed int64) *endLab {
	p := newPairOf(t, "/usr/lib/postgresql/"+major+"/bin", seed, "--wal-segsize="+strconv.FormatUint(segment>>20, 10))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	t.Cleanup(cancel)
	a, b := p.nodes[0], p.nodes[1]
	l := &endLab{t: t, rnd: rand.New(rand.NewSource(seed)), root: a.root(), segment: segment, life: ctx, stats: map[string]int{}}
	c := &node{name: "c", bin: a.bin, dir: l.root + "/c", port: freePort(t), cred: a.cred}
	c.link = newLink(t, c.port)
	l.must(os.Mkdir(c.dir, 0o755))
	l.must(os.Chown(c.dir, int(c.cred.Uid), int(c.cred.Gid)))
	l.nodes = [3]*node{a, b, c}
	t.Cleanup(func() {
		_ = c.stop(context.Background(), "immediate")
		if t.Failed() {
			t.Logf("the last steps:\n%s", strings.Join(l.steps[max(0, len(l.steps)-40):], "\n"))
		}
	})
	// No slots: whoever is behind reads from what the primary keeps.
	more := fmt.Sprintf("wal_keep_size = %dMB\nmin_wal_size = %dMB\nmax_wal_size = %dMB\nprimary_slot_name = ''\n", max(128, 8*segment>>20), 2*segment>>20, 8*segment>>20)
	for _, n := range l.nodes {
		n.conf = fmt.Sprintf(labConf, n.dir, n.port, "60s") + more
	}
	l.must(os.WriteFile(c.dir+"/hba.conf", []byte("local all all trust\nhost replication exponetdb_replica 127.0.0.1/32 trust\n"), 0o644))
	l.follow(b, a)
	l.follow(c, a)
	for _, n := range []*node{b, a} {
		l.must(n.Stop(ctx))
		l.must(os.WriteFile(n.dir+"/data/postgresql.conf", []byte(n.conf), 0o644))
		l.must(n.comesUp(ctx))
	}
	l.must(a.drop(ctx))
	l.build(c, a)
	return l
}

// build makes c a new copy of the primary and starts it.
func (l *endLab) build(c, a *node) {
	l.t.Helper()
	l.must(os.RemoveAll(c.dir + "/data"))
	if out, err := c.run(l.life, "pg_basebackup", "-D", c.dir+"/data", "-R", "-X", "stream", "-c", "fast", "-h", "127.0.0.1", "-p", strconv.Itoa(a.port), "-U", "exponetdb_replica"); err != nil {
		l.t.Fatalf("%v: %s", err, out)
	}
	l.must(os.WriteFile(c.dir+"/data/postgresql.auto.conf", nil, 0o600))
	l.must(os.WriteFile(c.dir+"/data/postgresql.conf", []byte(c.conf), 0o644))
	// Before it was started once, the copy is none that ran to its end.
	if _, err := l.read(c.dir + "/data"); !errors.Is(err, ErrEndUnknown) {
		l.t.Fatalf("a copy that no server ran on has an end: %v", err)
	}
	l.must(c.comesUp(l.life))
}

// drop removes every slot.
func (n *node) drop(ctx context.Context) error {
	for {
		_, err := n.one(ctx, `SELECT count(pg_catalog.pg_drop_replication_slot(slot_name))::text AS v FROM pg_catalog.pg_replication_slots`)
		if err == nil || pause(ctx) != nil {
			return err
		}
	}
}

func (l *endLab) read(data string) (DataEnd, error) {
	dir, err := fsafe.OpenDir(data)
	if err != nil {
		return DataEnd{}, err
	}
	defer dir.Close()
	return endOfData(l.life, dir)
}

// copyOf copies a stopped server's directory.
func (l *endLab) copyOf(data, name string) string {
	l.t.Helper()
	to := l.root + "/" + name
	l.must(os.RemoveAll(to))
	if out, err := exec.Command("cp", "-a", "--reflink=auto", data, to).CombinedOutput(); err != nil {
		l.t.Fatalf("%v: %s", err, out)
	}
	return to
}

// truth starts a server on a copy and reports what it replayed. unstartable: the
// server gives up over files that a crash left; nobody can say what it would have,
// or, when it need not come up, it waits for WAL that this copy has not.
func (l *endLab) truth(data string, mustCome bool) (at State, startable bool) {
	l.t.Helper()
	c := l.nodes[2]
	n := &node{name: "truth", bin: c.bin, dir: l.root + "/truth", port: freePort(l.t), cred: c.cred}
	l.must(os.RemoveAll(n.dir))
	l.must(os.Mkdir(n.dir, 0o755))
	l.must(os.Chown(n.dir, int(n.cred.Uid), int(n.cred.Gid)))
	l.must(os.WriteFile(n.dir+"/hba.conf", []byte("local all all trust\n"), 0o644))
	l.must(os.Rename(data, n.dir+"/data"))
	l.must(os.WriteFile(n.dir+"/data/postgresql.conf", fmt.Appendf(nil, labConf, n.dir, n.port, "60s"), 0o644))
	l.must(n.Start(l.life))
	defer func() { _ = n.stop(context.Background(), "immediate") }()
	ctx, cancel := context.WithCancel(l.life)
	if !mustCome {
		ctx, cancel = context.WithTimeout(l.life, 10*time.Second)
	}
	defer cancel()
	conn, err := n.answers(ctx)
	if err != nil {
		if n.unstartable() || !mustCome {
			return State{}, false
		}
		log, _ := os.ReadFile(n.dir + "/server.log")
		l.t.Fatalf("%v\n%s", err, log)
	}
	defer conn.Close()
	end, err := endOfHistory(l.life, conn)
	l.must(err)
	s, err := nameTimeline(l.life, conn)
	l.must(err)
	s.LSN = end.LSN
	return s, true
}

// replayed is what PostgreSQL can replay of a directory. A server opens a segment
// only in the file of the newest timeline that has one, also when that file holds
// less than the older one, and then waits for its upstream. The rest is there all
// the same, so it is also asked without those files, and the furthest answer counts.
func (l *endLab) replayed(data string) (State, bool) {
	l.t.Helper()
	files, err := filepath.Glob(data + "/pg_wal/????????????????????????")
	l.must(err)
	slices.Sort(files)
	raw, err := os.ReadFile(data + "/global/pg_control")
	l.must(err)
	ctl, err := parseControl(raw)
	l.must(err)
	// What lies before the replayed position decides nothing.
	first := fmt.Sprintf("%08X%08X", ctl.minimum>>32, ctl.minimum%(1<<32)/l.segment)
	timelines := map[string]int{}
	for _, f := range files {
		if segment := filepath.Base(f)[8:]; segment >= first {
			timelines[segment]++
		}
	}
	var newer []string
	for _, f := range slices.Backward(files) {
		if segment := filepath.Base(f)[8:]; timelines[segment] > 1 {
			timelines[segment]--
			newer = append(newer, filepath.Base(f))
		}
	}
	var best State
	found := false
	for n := range len(newer) + 1 {
		c := l.copyOf(data, "copy")
		for _, f := range newer[:n] {
			l.must(os.Remove(c + "/pg_wal/" + f))
		}
		at, ok := l.truth(c, len(newer) == 0)
		if ok && (!found || at.LSN > best.LSN || at.LSN == best.LSN && at.Timeline > best.Timeline) {
			if found {
				l.stats["an older timeline has more"]++
			}
			best, found = at, true
		}
	}
	return best, found
}

func (l *endLab) ask(n *node) LastPositions {
	l.t.Helper()
	c, err := n.answers(l.life)
	l.must(err)
	defer c.Close()
	a, err := lastPositions(l.life, c)
	l.must(err)
	return a
}

func (l *endLab) write() {
	l.t.Helper()
	p := l.nodes[0]
	for range 1 + l.rnd.Intn(4) {
		switch l.rnd.Intn(7) {
		case 0, 1:
			l.sql(p, fmt.Sprintf(`WITH i AS (INSERT INTO public.w SELECT pg_catalog.md5(pg_catalog.random()::text || g), 'x' FROM pg_catalog.generate_series(1, %d) g RETURNING 1) SELECT count(*)::text AS v FROM i`, 1+l.rnd.Intn(300)))
		case 2:
			l.sql(p, `WITH i AS (INSERT INTO public.w VALUES (pg_catalog.md5(pg_catalog.random()::text), 'same') RETURNING 1) SELECT count(*)::text AS v FROM i`)
		case 3:
			// One record over many pages, and over segments when they are small.
			l.sql(p, fmt.Sprintf(`SELECT pg_catalog.pg_logical_emit_message(false, 'lab', pg_catalog.repeat('x', %d))::text AS v`, 1+l.rnd.Intn(5<<20/2)))
		case 4:
			l.sql(p, `SELECT pg_catalog.pg_switch_wal()::text AS v`)
			l.stats["segments ended"]++
		case 5:
			// Up to a few bytes around the end of a page.
			l.sql(p, `SELECT pg_catalog.pg_logical_emit_message(false, 'lab', pg_catalog.repeat('y', (8192 - (pg_catalog.pg_current_wal_insert_lsn() - '0/0')::bigint % 8192 - 56 + `+strconv.Itoa(8*l.rnd.Intn(12)-48)+` + 8192)::int % 8192))::text AS v`)
		case 6:
			c, err := l.nodes[l.rnd.Intn(3)].answers(l.life)
			l.must(err)
			l.must(c.Exec(l.life, `CHECKPOINT`))
			_ = c.Close()
			l.stats["checkpoints"]++
		}
	}
}

func (l *endLab) reached(n *node, what string, sql string) {
	l.t.Helper()
	ctx, cancel := context.WithTimeout(l.life, time.Minute)
	defer cancel()
	for {
		if v, err := n.one(ctx, sql); err == nil && v == "t" {
			return
		}
		if pause(ctx) != nil {
			l.t.Fatalf("%s: %s", n.name, what)
		}
	}
}

// takeOver: the next one becomes the primary, and the old one follows it.
func (l *endLab) takeOver() {
	l.t.Helper()
	a, b, c := l.nodes[0], l.nodes[1], l.nodes[2]
	l.reached(b, "does not catch up", `SELECT (count(*) = 1)::text::"char"::text AS v FROM pg_catalog.pg_stat_wal_receiver WHERE status = 'streaming'`)
	l.must(a.Stop(l.life))
	l.sql(b, `SELECT pg_catalog.pg_promote()::text AS v`)
	l.follow(a, b)
	l.follow(c, b)
	l.must(a.put(signalFile, nil))
	l.must(a.comesUp(l.life))
	l.nodes[0], l.nodes[1] = b, a
	l.stats["takeovers"]++
}

func (l *endLab) round(i int) {
	t, c := l.t, l.nodes[2]
	l.say("round %d", i)
	paused := l.rnd.Intn(3) == 0
	if paused {
		conn, err := c.answers(l.life)
		l.must(err)
		l.must(conn.Exec(l.life, `SELECT pg_catalog.pg_wal_replay_pause()`))
		_ = conn.Close()
		l.stats["replay paused"]++
	}
	l.write()
	if l.rnd.Intn(4) == 0 {
		l.say("a takeover")
		l.takeOver()
		c = l.nodes[2]
		conn, err := c.answers(l.life)
		l.must(err)
		l.must(conn.Exec(l.life, `SELECT pg_catalog.pg_reload_conf()`))
		_ = conn.Close()
		l.write()
	}
	if l.rnd.Intn(3) != 0 {
		time.Sleep(time.Duration(l.rnd.Intn(400)) * time.Millisecond)
	}
	primary := l.nodes[0]
	// The link ends at any moment of the next writes, or the server under them.
	quiet := l.rnd.Intn(2) == 0
	written := make(chan error, 1)
	go func() {
		_, err := primary.one(l.life, `SELECT pg_catalog.pg_logical_emit_message(false, 'lab', pg_catalog.repeat('z', 3000000))::text AS v`)
		written <- err
	}()
	time.Sleep(time.Duration(l.rnd.Intn(60)) * time.Millisecond)
	if quiet {
		primary.link.set(true, false)
		l.reached(c, "still receives", `SELECT (count(*) = 0)::text::"char"::text AS v FROM pg_catalog.pg_stat_wal_receiver`)
	}
	said := l.ask(c)
	if end, err := (&Member{DataDirectory: c.dir + "/data"}).DataEnd(l.life); !errors.Is(err, ErrEndUnknown) {
		t.Fatalf("round %d: a running server ends at %+v, %v", i, end, err)
	}
	mode := []string{"fast", "immediate"}[l.rnd.Intn(2)]
	l.must(func() error { c.down.Lock(); defer c.down.Unlock(); return c.stop(l.life, mode) }())
	l.must(<-written)
	l.stats["stopped "+mode]++
	l.say("%s stop, paused %v, quiet %v, received %s replayed %s", mode, paused, quiet, said.Received, said.Replayed)

	data := c.dir + "/data"
	end, err := (&Member{DataDirectory: data}).DataEnd(l.life)
	if err != nil {
		t.Fatalf("round %d: %v", i, err)
	}
	truth, ok := l.replayed(data)
	if !ok {
		l.stats["PostgreSQL does not start"]++
	} else if truth.LSN != end.LSN || truth.Timeline != end.Timeline || truth.SystemIdentifier != end.SystemIdentifier {
		t.Fatalf("round %d: read %+v, and the server replays to %d %s", i, end, truth.Timeline, truth.LSN)
	}
	if said.Received == 0 {
		l.stats["nothing received"]++
	} else if !end.Covers(said) {
		t.Fatalf("round %d: %+v is called wrong after %+v", i, end, said)
	}
	switch at := uint64(end.LSN); {
	case at%l.segment == 0:
		l.stats["ends with a segment"]++
	case at%walPage == 0:
		l.stats["ends with a page"]++
	}
	if end.Incomplete > end.LSN+walRecordHeader {
		l.stats["part of a record"]++
	}
	if said.Received > end.LSN {
		l.stats["received a part of a record"]++
	}
	if ok && quiet && max(said.Received, said.Replayed) >= end.LSN {
		for range 6 {
			l.damage(i, data, end, said)
		}
	}
	primary.link.set(false, false)
	if err := c.comesUp(l.life); err != nil && c.unstartable() {
		l.stats["the standby is built again"]++
		l.build(c, primary)
	} else {
		l.must(err)
	}
	if l.rnd.Intn(4) != 0 {
		l.reached(c, "does not receive", `SELECT (count(*) = 1)::text::"char"::text AS v FROM pg_catalog.pg_stat_wal_receiver WHERE status = 'streaming'`)
	}
}

// lengthOfLast says whether a byte belongs to the length of the record at begin,
// and that record is the last one in the good directory.
func (l *endLab) lengthOfLast(data string, begin, end, at uint64) bool {
	l.t.Helper()
	dir, err := fsafe.OpenDir(data)
	l.must(err)
	defer dir.Close()
	raw, err := readControlFile(dir)
	l.must(err)
	ctl, err := parseControl(raw)
	l.must(err)
	wal, err := dir.OpenDir("pg_wal")
	l.must(err)
	defer wal.Close()
	r := &walReader{controlData: ctl, ctx: l.life, dir: wal, segments: map[walFile]bool{}, page: make([]byte, walPage)}
	defer r.close()
	l.must(r.list())
	for k := range r.timelines {
		rec, err := r.record(k, begin)
		l.must(err)
		if rec.complete && rec.next == end && at >= rec.start && at < rec.start+4 {
			return true
		}
	}
	return false
}

func (l *endLab) damage(i int, data string, end DataEnd, said LastPositions) {
	t := l.t
	raw, err := os.ReadFile(data + "/global/pg_control")
	l.must(err)
	ctl, err := parseControl(raw)
	l.must(err)
	broken := l.copyOf(data, "broken")
	files, _ := filepath.Glob(broken + "/pg_wal/????????????????????????")
	// The files with WAL that counts: from the replayed position to the end.
	var hit []string
	per := uint64(1<<32) / l.segment
	number := func(f string) uint64 {
		f = filepath.Base(f)
		return uint64(hex32(f[8:16]))*per + uint64(hex32(f[16:]))
	}
	for _, f := range files {
		if n := number(f); n >= ctl.minimum/l.segment && n <= (uint64(end.LSN)-1)/l.segment {
			hit = append(hit, f)
		}
	}
	if len(hit) == 0 {
		return
	}
	f := hit[l.rnd.Intn(len(hit))]
	from, to := max(number(f)*l.segment, ctl.minimum), min((number(f)+1)*l.segment, uint64(end.LSN))
	if from >= to {
		return
	}
	at := from + uint64(l.rnd.Int63n(int64(to-from)))
	if l.rnd.Intn(3) == 0 {
		at = max(from, to-1-uint64(l.rnd.Int63n(200)))
	}
	how := []string{"a file is gone", "a page is empty", "a byte is wrong", "a file is cut short"}[l.rnd.Intn(4)]
	switch how {
	case "a file is gone":
		l.must(os.Remove(f))
	case "a file is cut short":
		l.must(os.Truncate(f, int64(at%l.segment)))
	default:
		h, err := os.OpenFile(f, os.O_RDWR, 0)
		l.must(err)
		if how == "a page is empty" {
			_, err = h.WriteAt(make([]byte, walPage), int64(at%l.segment/walPage*walPage))
		} else {
			b := []byte{0}
			_, err = h.ReadAt(b, int64(at%l.segment))
			l.must(err)
			b[0] ^= 1 << l.rnd.Intn(8)
			_, err = h.WriteAt(b, int64(at%l.segment))
		}
		l.must(err)
		l.must(h.Close())
	}
	got, err := l.read(broken)
	switch {
	case errors.Is(err, ErrEndUnknown):
		l.stats[how+": refused"]++
	case err != nil:
		t.Fatalf("round %d, %s at %s: %v", i, how, LSN(at), err)
	case got.LSN == end.LSN && got.Timeline == end.Timeline:
		l.stats[how+": the same end"]++
	case !got.Covers(said):
		l.stats[how+": shown by what was received"]++
	case how == "a byte is wrong" && l.lengthOfLast(data, uint64(got.LSN), uint64(end.LSN), at):
		// The length of the last record itself: it looks like one that arrived in part.
		l.stats["the last length is wrong: not seen"]++
	default:
		t.Fatalf("round %d, %s at %s in %s: read %+v and not %+v, after %+v", i, how, LSN(at), filepath.Base(f), got, end, said)
	}
}

func TestPglabDataEnd(t *testing.T) {
	rounds := int(labInt("EXDB_REPLICA_ROUNDS", 24))
	seed := labInt("EXDB_REPLICA_SEED", time.Now().UnixNano())
	for i, major := range labMajors(t) {
		for j, segment := range []uint64{1 << 20, 16 << 20} {
			t.Run(fmt.Sprintf("pg%s_%dMB", major, segment>>20), func(t *testing.T) {
				t.Parallel()
				s := seed + int64(10*i+j)
				l := newEndLab(t, major, segment, s)
				t.Logf("EXDB_REPLICA_SEED=%d", seed)
				for r := range rounds {
					l.round(r)
				}
				t.Logf("%d rounds: %v", rounds, l.stats)
			})
		}
	}
}
