//go:build pglab

package replica

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// Making a standby from a copy of the primary: what is refused, and what is left
// when the step ends in the middle.

// faults ends a step at a point of its writes, for one pair of servers each.
var faults sync.Map // the pair's directory -> func(fsafe.Step, string) error

func init() {
	fsafe.FaultHook = func(step fsafe.Step, dir, name string) error {
		var err error
		faults.Range(func(root, f any) bool {
			if strings.HasPrefix(dir+"/", root.(string)+"/") {
				err = f.(func(fsafe.Step, string) error)(step, name)
				return false
			}
			return true
		})
		return err
	}
}

func (n *node) root() string { return filepath.Dir(n.dir) }

// discard asks the primary again and removes what the standby replaced.
func discard(ctx context.Context, primary, standby *node, e int64) error {
	now, err := primary.member.Source(ctx)
	if err != nil {
		return err
	}
	return standby.member.DiscardReplaced(ctx, e, now)
}

// notDiscarded discards for two seconds while something is missing on the standby. The
// time can end before the wait that names the reason; the directory old stays in
// any case.
func notDiscarded(ctx context.Context, primary, standby *node, e int64, old string) error {
	err := within(ctx, 2*time.Second, func(ctx context.Context) error { return discard(ctx, primary, standby, e) })
	if !errors.Is(err, ErrNotReplaceable) && !timeUp(err) {
		return fmt.Errorf("not refused: %v", err)
	}
	if !exists(old + "/PG_VERSION") {
		return fmt.Errorf("the replaced directory is gone: %w", err)
	}
	return nil
}

func exists(path string) bool { _, err := os.Lstat(path); return err == nil }

// Wherever Place ends, no start brings up a second primary, the replaced
// directory is still there, and the repeated step finishes.
func TestPglabPlaceCutShort(t *testing.T) {
	const parts = 4
	for part := range parts {
		t.Run(fmt.Sprint(part), func(t *testing.T) { placeCutShort(t, part, parts) })
	}
}

// placeCutShort takes every parts-th point, on a pair of its own.
func placeCutShort(t *testing.T, part, parts int) {
	p, a, b, _ := labPair(t)
	e := int64(2)
	// Where the step can end: at every write, and around the stop and the start.
	var points []string
	run := func(ctx context.Context, cut int) {
		was := slotOf(b)
		source, err := p.copy(ctx, a, b, e)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(b.dir+"/data/marker", nil, 0o600); err != nil {
			t.Fatal(err)
		}
		n, at := 0, "nowhere"
		faults.Store(b.root(), func(step fsafe.Step, name string) error {
			n++
			if cut == 0 {
				points = append(points, fmt.Sprintf("%s %s", step, name))
			}
			if n == cut {
				return errAgentEnded
			}
			return nil
		})
		err = b.member.Place(ctx, e, source, p.upstream(a, b))
		faults.Delete(b.root())
		if cut == 0 {
			if err != nil {
				t.Fatal(err)
			}
		} else {
			at = points[cut-1]
			if !errors.Is(err, errAgentEnded) {
				t.Fatalf("%s: %v", at, err)
			}
			old := b.dir + "/data" + replacedSuffix + fmt.Sprint(e)
			if !exists(b.dir+"/data/marker") && !exists(old+"/marker") {
				t.Fatalf("%s: the old directory is gone", at)
			}
			// Whoever starts the server now gets a standby, the old one or the new.
			if err := b.Start(ctx); err != nil {
				t.Fatalf("%s: the server does not start: %v", at, err)
			}
			c, err := b.answers(ctx)
			if err != nil {
				t.Fatalf("%s: %v", at, err)
			}
			if s, err := readState(ctx, c); err != nil || !s.InRecovery {
				t.Fatalf("%s: a start brought up a primary: %+v %v", at, s, err)
			}
			_ = c.Close()
			// An order to copy that comes twice may leave a part of a copy.
			if again := b.member.CopyDirectory(e); !exists(again) {
				if err := os.Mkdir(again, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if err := b.member.Place(ctx, e, source, p.upstream(a, b)); err != nil {
				t.Fatalf("%s: repeated: %v", at, err)
			}
		}
		// Once more: the answer was lost.
		if err := b.member.Place(ctx, e, source, p.upstream(a, b)); err != nil {
			t.Fatalf("%s: again: %v", at, err)
		}
		if exists(b.dir + "/data/marker") {
			t.Fatalf("%s: the copy did not get its place", at)
		}
		if err := b.member.Follow(ctx, e, p.upstream(a, b), source.Promotion); err != nil {
			t.Fatalf("%s: %v", at, err)
		}
		if err := b.member.Place(ctx, e, source, p.upstream(a, b)); !errors.Is(err, ErrSuperseded) {
			t.Fatalf("%s: a late order: %v", at, err)
		}
		if err := errors.Join(discard(ctx, a, b, e), a.member.DropSlot(ctx, e, was)); err != nil {
			t.Fatal(err)
		}
		e++
	}
	labRound(t, "not cut", func(ctx context.Context) { run(ctx, 0) })
	if len(points) < 25 {
		t.Fatalf("only %d points: %v", len(points), points)
	}
	for cut := part + 1; cut <= len(points); cut += parts {
		labRound(t, points[cut-1], func(ctx context.Context) { run(ctx, cut) })
	}
	if part > 1 {
		return
	}
	dies := []string{"stop", "start"}[part]
	labRound(t, "after the "+dies, func(ctx context.Context) {
		was := slotOf(b)
		source, err := p.copy(ctx, a, b, e)
		if err != nil {
			t.Fatal(err)
		}
		b.agent().dies = dies
		if err := b.member.Place(ctx, e, source, p.upstream(a, b)); !errors.Is(err, errAgentEnded) {
			t.Fatalf("after the %s: %v", dies, err)
		}
		if err := b.member.Place(ctx, e, source, p.upstream(a, b)); err != nil {
			t.Fatalf("after the %s, repeated: %v", dies, err)
		}
		if err := b.member.Follow(ctx, e, p.upstream(a, b), source.Promotion); err != nil {
			t.Fatal(err)
		}
		if err := a.member.DropSlot(ctx, e, was); err != nil {
			t.Fatal(err)
		}
		e++
	})
	if err := p.check(a, b); err != nil {
		t.Fatal(err)
	}
	t.Logf("%d points: %s", len(points), strings.Join(points, ", "))
}

// Place takes only a complete, unused copy of the primary, and never the place of
// anything but a standby of the same cluster. A refusal changes nothing.
func TestPglabPlaceRefuses(t *testing.T) {
	p, a, b, ctx := labPair(t)
	const e = 5
	source, err := p.copy(ctx, a, b, e)
	if err != nil {
		t.Fatal(err)
	}
	data, fresh := b.dir+"/data", b.member.CopyDirectory(e)
	aside := func(path string) func() {
		if err := os.Rename(path, path+".aside"); err != nil {
			t.Fatal(err)
		}
		return func() {
			if err := os.Rename(path+".aside", path); err != nil {
				t.Fatal(err)
			}
		}
	}
	refused := func(what string, want error, s Source) {
		t.Helper()
		before, err := b.member.readEpoch()
		if err != nil {
			t.Fatal(err)
		}
		if err := b.member.Place(ctx, e, s, p.upstream(a, b)); !errors.Is(err, want) {
			t.Fatalf("%s: %v", what, err)
		}
		if after, err := b.member.readEpoch(); err != nil || after != before {
			t.Fatalf("%s: the record changed: %+v %v", what, after, err)
		}
		if exists(data + replacedSuffix + "5") {
			t.Fatalf("%s: something was moved", what)
		}
		if !b.running() {
			t.Fatalf("%s: the server was stopped", what)
		}
	}
	for file, what := range map[string]string{manifestFile: "a copy that broke off", labelFile: "a copy a server ran on"} {
		back := aside(fresh + "/" + file)
		refused(what, ErrNoCopy, source)
		back()
	}
	back := aside(fresh)
	refused("no copy", ErrNoCopy, source)
	back()

	other := source
	other.SystemIdentifier = "1"
	refused("a copy of another cluster", ErrOtherHistory, other)

	automatic := fresh + "/" + automaticFile
	content, err := os.ReadFile(automatic)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"recovery_target_time = 'x'", "Primary_Conninfo='host=x'"} {
		if err := os.WriteFile(automatic, append(append([]byte{}, content...), line+"\n"...), 0o600); err != nil {
			t.Fatal(err)
		}
		refused("a copy with "+line, ErrConfiguration, source)
	}
	if err := os.WriteFile(automatic, content, 0o600); err != nil {
		t.Fatal(err)
	}

	back = aside(data + "/" + signalFile)
	refused("a data directory without the signal", ErrWritable, source)
	back()

	// Another cluster in its place, also one that is a standby.
	foreign := b.dir + "/foreign"
	if out, err := b.run(ctx, "initdb", "-D", foreign, "-U", "postgres", "--auth=trust", "--no-sync"); err != nil {
		t.Fatal(out)
	}
	if err := os.WriteFile(foreign+"/"+signalFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	m := *b.member
	m.DataDirectory = foreign
	if err := os.Rename(fresh, m.CopyDirectory(e)); err != nil {
		t.Fatal(err)
	}
	if err := m.Place(ctx, e, source, p.upstream(a, b)); !errors.Is(err, ErrOtherHistory) {
		t.Fatalf("another cluster's directory: %v", err)
	}
	// Nothing in its place, but the copy is not the source's.
	m.DataDirectory = b.dir + "/none"
	if err := os.Rename(foreign+copySuffix+"5", m.CopyDirectory(e)); err != nil {
		t.Fatal(err)
	}
	if err := m.Place(ctx, e, other, p.upstream(a, b)); !errors.Is(err, ErrOtherHistory) {
		t.Fatalf("another cluster's copy: %v", err)
	}
	m.DataDirectory = b.dir + "/file"
	if err := os.WriteFile(m.DataDirectory, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(b.dir+"/none"+copySuffix+"5", m.CopyDirectory(e)); err != nil {
		t.Fatal(err)
	}
	if err := m.Place(ctx, e, source, p.upstream(a, b)); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("a file: %v", err)
	}
	if err := os.Rename(m.CopyDirectory(e), fresh); err != nil {
		t.Fatal(err)
	}
	if !exists(foreign+"/PG_VERSION") || !exists(b.dir+"/file") {
		t.Fatal("something foreign was moved")
	}

	if err := os.Mkdir(data+replacedSuffix+"5", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Place(ctx, e, source, p.upstream(a, b)); !errors.Is(err, ErrNotReplaceable) || !b.running() {
		t.Fatalf("an earlier one beside it: %v", err)
	}
	if err := os.Remove(data + replacedSuffix + "5"); err != nil {
		t.Fatal(err)
	}

	record := func(r epochRecord) func() {
		was, err := b.member.readEpoch()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(b.member.EpochFile, r.bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		return func() {
			if err := os.WriteFile(b.member.EpochFile, was.bytes(), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, c := range []struct {
		what string
		r    epochRecord
		want error
	}{
		{"a later epoch", epochRecord{6, actionFollow, 1}, ErrSuperseded},
		{"an earlier timeline", epochRecord{4, actionFollow, 2}, ErrOtherHistory},
		{"a fenced primary nobody replaced", epochRecord{4, actionFenced, 1}, ErrOtherHistory},
		{"a server promoted a second time", epochRecord{4, actionRepromote, 1}, ErrWritable},
		{"a promotion that was asked for", epochRecord{4, actionPromote, 1}, ErrUnfinished},
		{"a hold that has not settled it", epochRecord{4, actionHoldAsked, 1}, ErrUnfinished},
	} {
		back := record(c.r)
		refused(c.what, c.want, source)
		back()
	}

	// A file named like the signal does not make a primary a standby.
	if err := b.exec(ctx, `SELECT pg_promote(true)`); err != nil {
		t.Fatal(err)
	}
	if err := b.member.writeSignal(); err != nil {
		t.Fatal(err)
	}
	refused("a primary beside a signal", ErrWritable, source)
	connect := b.member.Connect
	b.member.Connect = func(context.Context) (*pgwire.Conn, error) { return nil, errors.New("too many clients") }
	refused("the same without an answer", ErrWritable, source)
	b.member.Connect = connect
}

// A mount point cannot be exchanged by a rename: said before the server stops.
func TestPglabPlaceOnAMountPoint(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	m := *b.member
	for i, mount := range [][]string{{"-t", "tmpfs", "-o", "size=1m", "tmpfs"}, {"--bind", b.dir + "/data"}} {
		was := m.CopyDirectory(2)
		m.DataDirectory = fmt.Sprintf("%s/mounted%d", b.dir, i)
		if err := os.Mkdir(m.DataDirectory, 0o700); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("mount", append(mount, m.DataDirectory)...).CombinedOutput(); err != nil {
			t.Skipf("no mount here: %s", out)
		}
		at := m.DataDirectory
		t.Cleanup(func() { _ = syscall.Unmount(at, syscall.MNT_DETACH) })
		if err := os.Rename(was, m.CopyDirectory(2)); err != nil {
			t.Fatal(err)
		}
		if err := m.Place(ctx, 2, source, p.upstream(a, b)); !errors.Is(err, ErrNotReplaceable) || !b.running() {
			t.Fatalf("a mount point (%v): %v", mount, err)
		}
	}
	// Mounted below it.
	inside := b.dir + "/data/pg_stat"
	if out, err := exec.Command("mount", "--bind", b.dir, inside).CombinedOutput(); err != nil {
		t.Fatalf("%s", out)
	}
	if err := os.Rename(m.CopyDirectory(2), b.member.CopyDirectory(2)); err != nil {
		t.Fatal(err)
	}
	err = b.member.Place(ctx, 2, source, p.upstream(a, b))
	_ = syscall.Unmount(inside, syscall.MNT_DETACH)
	if !errors.Is(err, ErrNotReplaceable) || !b.running() {
		t.Fatalf("a mount below it: %v", err)
	}
}

// Somebody starts the old standby between the stop and the exchange. It is found
// out, and the repeated step finishes with the new one.
func TestPglabPlaceWhileSomebodyStarts(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	started := false
	faults.Store(b.root(), func(step fsafe.Step, name string) error {
		if step == fsafe.BeforeRename && name == "data" && !started {
			started = true
			if err := b.comesUp(ctx); err != nil {
				return err
			}
		}
		return nil
	})
	defer faults.Delete(b.root())
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); !errors.Is(err, ErrNotReplaceable) || !started {
		t.Fatalf("placed under a running server: %v", err)
	}
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Follow(ctx, 2, p.upstream(a, b), source.Promotion); err != nil {
		t.Fatal(err)
	}
	// The one that was moved aside is started under its new name.
	old := b.dir + "/data" + replacedSuffix + "2"
	if err := os.WriteFile(old+"/postmaster.pid", fmt.Appendf(nil, "%d\n", os.Getpid()), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := discard(ctx, a, b, 2); err != nil || exists(old) {
		t.Fatalf("a process id of somebody else kept it: %v", err)
	}
}

// Another server than the one on the placed copy answers: not taken for it.
func TestPglabPlaceProvesWhichServerAnswers(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	m := *b.member
	m.Connect = a.connect
	if err := m.startPlaced(ctx, 2, noUpstream("latest")); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("another server was taken for the new one: %v", err)
	}
	// It asked the other server, so its own can still be starting.
	c, err := b.member.start(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); err != nil {
		t.Fatal(err)
	}
}

// A copy taken beside a transaction with many subtransactions accepts
// connections only once it got the WAL of that transaction's end.
func TestPglabPlaceOfACopyThatNeedsMore(t *testing.T) {
	p, a, b, ctx := labPair(t)
	c, err := a.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.Exec(ctx, `BEGIN`); err != nil {
		t.Fatal(err)
	}
	for i := range 80 {
		if err := errors.Join(c.Exec(ctx, fmt.Sprintf(`SAVEPOINT s%d`, i)), c.Exec(ctx, fmt.Sprintf(`INSERT INTO public.w VALUES ('sub-%d', 'a')`, i))); err != nil {
			t.Fatal(err)
		}
	}
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := within(ctx, 3*time.Second, func(ctx context.Context) error {
		return b.member.Place(ctx, 2, source, p.upstream(a, b))
	}); !errors.Is(err, errDown) {
		t.Fatalf("the copy opened before the transaction ended: %v", err)
	}
	if err := c.Exec(ctx, `COMMIT`); err != nil {
		t.Fatal(err)
	}
	if err := within(ctx, 30*time.Second, func(ctx context.Context) error {
		return b.member.Place(ctx, 2, source, p.upstream(a, b))
	}); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Follow(ctx, 2, p.upstream(a, b), source.Promotion); err != nil {
		t.Fatal(err)
	}
}

// Such a copy that was held in between has no connection any more. Follow gives
// it one before it waits.
func TestPglabFollowOpensACopyThatNeedsMore(t *testing.T) {
	p, a, b, ctx := labPair(t)
	c, err := a.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.Exec(ctx, `BEGIN`); err != nil {
		t.Fatal(err)
	}
	for i := range 80 {
		if err := errors.Join(c.Exec(ctx, fmt.Sprintf(`SAVEPOINT s%d`, i)), c.Exec(ctx, fmt.Sprintf(`INSERT INTO public.w VALUES ('sub-%d', 'a')`, i))); err != nil {
			t.Fatal(err)
		}
	}
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	place := func(ctx context.Context) error { return b.member.Place(ctx, 2, source, p.upstream(a, b)) }
	if err := within(ctx, 2*time.Second, place); !errors.Is(err, errDown) {
		t.Fatal(err)
	}
	if held, err := b.member.Hold(ctx, 3); err != nil || !held.Down {
		t.Fatalf("held: %+v %v", held, err)
	}
	if err := c.Exec(ctx, `COMMIT`); err != nil {
		t.Fatal(err)
	}
	if err := within(ctx, 30*time.Second, func(ctx context.Context) error {
		return b.member.Follow(ctx, 4, p.upstream(a, b), source.Promotion)
	}); err != nil {
		t.Fatal(err)
	}
}

// The same, and the agent ends just before it stops the server that does not open:
// the repeated step still makes it read the connection.
func TestPglabFollowCutBeforeTheStop(t *testing.T) {
	_, _, b, ctx := labPair(t)
	if _, err := b.member.Hold(ctx, 3); err != nil {
		t.Fatal(err)
	}
	m := *b.member
	m.Connect = func(context.Context) (*pgwire.Conn, error) { return nil, errors.New("not yet") }
	m.Server = beforeStop{b.member.Server, func() error { return errAgentEnded }}
	if err := m.openWith(ctx, 4, noUpstream("current"), 1); !errors.Is(err, errAgentEnded) {
		t.Fatal(err)
	}
	stopped := false
	m.Server = beforeStop{b.member.Server, func() error { stopped = true; return nil }}
	if err := m.openWith(ctx, 4, noUpstream("current"), 1); err != nil || !stopped {
		t.Fatalf("the server goes on with what it read before: %v", err)
	}
	// What a fence or a promotion wrote down stays.
	for _, last := range []action{actionFence, actionFenced, actionPromote, actionRepromote, actionHoldAsked} {
		was := epochRecord{3, last, 1}
		if err := os.WriteFile(b.member.EpochFile, was.bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := m.openWith(ctx, 4, noUpstream("latest"), 1); err != nil {
			t.Fatal(err)
		}
		if now, err := b.member.readEpoch(); err != nil || now != was {
			t.Fatalf("%s became %+v: %v", last, now, err)
		}
	}
}

// Both servers were promoted by hand, and both call their timeline 2.
func TestPglabTwoTimelinesOfOneNumber(t *testing.T) {
	p, a, b, ctx := labPair(t)
	if err := errors.Join(b.exec(ctx, `SELECT pg_promote(true)`), a.exec(ctx, `INSERT INTO public.w VALUES ('only-a', 'a')`)); err != nil {
		t.Fatal(err)
	}
	// It is ahead, so that the position alone does not tell the two apart.
	if err := a.exec(ctx, `SELECT pg_switch_wal()`); err != nil {
		t.Fatal(err)
	}
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	promo, err := a.member.Promote(ctx, 3, end, slotOf(b))
	if err != nil {
		t.Fatal(err)
	}
	if other, err := b.member.Fence(ctx, 3); err != nil || other.Timeline != promo.Timeline {
		t.Fatalf("not the case: %+v %+v %v", other, promo, err)
	}
	if err := b.member.Follow(ctx, 4, p.upstream(a, b), promo); !errors.Is(err, ErrOtherHistory) {
		t.Fatalf("it follows another timeline of the same number: %v", err)
	}
	// Also when the primary has gone on to the next one since.
	if end, err = a.member.Fence(ctx, 5); err != nil {
		t.Fatal(err)
	}
	if promo, err = a.member.Promote(ctx, 6, end, slotOf(b)); err != nil {
		t.Fatal(err)
	}
	if s, err := b.state(ctx); err != nil || len(promo.Ancestors) != 2 || s.LSN > promo.Ancestors[1].LSN {
		t.Fatalf("not the case: %+v %+v %v", s, promo, err)
	}
	if err := b.member.Follow(ctx, 6, p.upstream(a, b), promo); !errors.Is(err, ErrOtherHistory) {
		t.Fatalf("it follows from another timeline of the same number: %v", err)
	}
}

// A copy that never started is replaced by the next one, whatever step came in
// between. And Follow does not take the old server for the new one.
func TestPglabPlaceAfterACopyThatNeverStarted(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	faults.Store(b.root(), func(step fsafe.Step, name string) error {
		if step == fsafe.BeforeRename && name == "data" {
			return errAgentEnded
		}
		return nil
	})
	err = b.member.Place(ctx, 2, source, p.upstream(a, b))
	faults.Delete(b.root())
	if !errors.Is(err, errAgentEnded) || !b.running() {
		t.Fatalf("the old standby does not go on: %v", err)
	}
	if err := b.member.Follow(ctx, 2, p.upstream(a, b), source.Promotion); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("the old server followed as the new one: %v", err)
	}
	b.agent().dies, b.agent().skip = "stop", 0
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); !errors.Is(err, errAgentEnded) {
		t.Fatal(err)
	}
	conf := b.dir + "/data" + replacedSuffix + "2/postgresql.conf"
	if err := os.WriteFile(conf, []byte(b.conf+"\nno_such_setting = 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := within(ctx, 5*time.Second, func(ctx context.Context) error { return b.member.Place(ctx, 2, source, p.upstream(a, b)) }); err == nil {
		t.Fatal("it started")
	}
	if held, err := b.member.Hold(ctx, 3); err != nil || !held.Down {
		t.Fatalf("held: %+v %v", held, err)
	}
	if source, err = p.copy(ctx, a, b, 4); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Place(ctx, 4, source, p.upstream(a, b)); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Follow(ctx, 4, p.upstream(a, b), source.Promotion); err != nil {
		t.Fatal(err)
	}
}

// A backlog: the new standby streams and is far behind. What it heard of the
// primary is no proof, the primary's own answer is.
func TestPglabKeepsTheReplacedDuringABacklog(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(b.member.Place(ctx, 2, source, p.upstream(a, b)), b.member.Follow(ctx, 2, p.upstream(a, b), source.Promotion)); err != nil {
		t.Fatal(err)
	}
	old := b.dir + "/data" + replacedSuffix + "2"
	if err := b.exec(ctx, `SELECT pg_wal_replay_pause()`); err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('late', 'a')`); err != nil {
		t.Fatal(err)
	}
	if err := notDiscarded(ctx, a, b, 2, old); err != nil {
		t.Fatalf("removed before everything was replayed: %v", err)
	}
	now, err := a.member.Source(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.exec(ctx, `SELECT pg_wal_replay_resume()`); err != nil {
		t.Fatal(err)
	}
	// The removal ends in the middle, and goes on.
	faults.Store(b.root(), func(step fsafe.Step, name string) error {
		if step == fsafe.AfterDirSync && strings.Contains(name, removedSuffix) {
			return errAgentEnded
		}
		return nil
	})
	err = b.member.DiscardReplaced(ctx, 2, now)
	faults.Delete(b.root())
	gone := b.dir + "/data" + removedSuffix + "2"
	if !errors.Is(err, errAgentEnded) || exists(old) || !exists(gone) {
		t.Fatalf("cut short: %v", err)
	}
	if err := b.member.DiscardReplaced(ctx, 2, now); err != nil || exists(gone) {
		t.Fatalf("not removed: %v", err)
	}
}

// The replaced directory can hold the only copy of a row the primary confirmed.
// It stays until the new standby has everything.
func TestPglabKeepsTheReplacedUntilItFollows(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('after-the-copy', 'a')`); err != nil {
		t.Fatal(err)
	}
	a.link.set(true, false)
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); err != nil {
		t.Fatal(err)
	}
	old := b.dir + "/data" + replacedSuffix + "2"
	kept := func(what string) {
		t.Helper()
		if err := notDiscarded(ctx, a, b, 2, old); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}
	kept("placed")
	if err := within(ctx, 2*time.Second, func(ctx context.Context) error {
		return b.member.Follow(ctx, 2, p.upstream(a, b), source.Promotion)
	}); err == nil {
		t.Fatal("it follows over a cut link")
	}
	kept("a follow that failed")
	if _, err := b.member.Hold(ctx, 3); err != nil {
		t.Fatal(err)
	}
	kept("held")
	a.link.set(false, false)
	if err := b.member.Follow(ctx, 4, p.upstream(a, b), source.Promotion); err != nil {
		t.Fatal(err)
	}
	if err := discard(ctx, a, b, 2); err != nil || exists(old) {
		t.Fatalf("not removed: %v", err)
	}
}

// A promotion that somebody asked for is carried out between the check and the
// stop: the server is a primary then, and stays where it is.
func TestPglabPlaceFindsAPromotionOnItsWay(t *testing.T) {
	p, a, b, ctx := labPair(t)
	source, err := p.copy(ctx, a, b, 2)
	if err != nil {
		t.Fatal(err)
	}
	m := *b.member
	m.Server = beforeStop{b.member.Server, func() error {
		return b.exec(ctx, `SELECT pg_promote(true)`)
	}}
	if err := m.Place(ctx, 2, source, p.upstream(a, b)); !errors.Is(err, ErrWritable) {
		t.Fatalf("placed over a primary: %v", err)
	}
	if !exists(b.dir+"/data/PG_VERSION") || exists(b.dir+"/data/"+signalFile) || !exists(b.dir+"/data"+replacedSuffix+"2/"+signalFile) {
		t.Fatal("the primary's directory was moved")
	}
}

// An old primary that wrote on after the takeover cannot follow. Built again, it
// can; what only it had stays on the disk until a step of its own removes it.
func TestPglabRebuildsADivergedPrimary(t *testing.T) {
	p, a, b, ctx := labPair(t)
	if err := b.exec(ctx, `SELECT pg_promote(true)`); err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('only-a', 'a')`); err != nil {
		t.Fatal(err)
	}
	source, err := p.copy(ctx, b, a, 3)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.Place(ctx, 3, source, p.upstream(b, a)); !errors.Is(err, ErrWritable) {
		t.Fatalf("a primary was replaced: %v", err)
	}
	if _, err := a.member.Fence(ctx, 2); err != nil {
		t.Fatal(err)
	}
	if err := a.member.Follow(ctx, 2, p.upstream(b, a), source.Promotion); !errors.Is(err, ErrDiverged) {
		t.Fatalf("it followed: %v", err)
	}
	if err := a.member.Place(ctx, 3, source, p.upstream(b, a)); err != nil {
		t.Fatal(err)
	}
	if err := discard(ctx, b, a, 3); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("removed before the new one follows: %v", err)
	}
	if err := a.member.Follow(ctx, 3, p.upstream(b, a), source.Promotion); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
	old := a.dir + "/data" + replacedSuffix + "3"
	if out, err := a.run(ctx, "pg_controldata", old); err != nil {
		t.Fatalf("the replaced directory: %v %s", err, out)
	}
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if err := discard(ctx, b, a, 3); err == nil || !exists(old) {
		t.Fatalf("removed while the new one is down: %v", err)
	}
	if err := a.comesUp(ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := discard(ctx, b, a, 3); err != nil || exists(old) {
			t.Fatalf("not removed: %v", err)
		}
	}
	if !exists(a.dir + "/data/PG_VERSION") {
		t.Fatal("the data directory is gone")
	}
}

// What a copy may be made of, and what goes when a copy or a standby is given up.
func TestPglabSourceAndLeftovers(t *testing.T) {
	p, a, b, ctx := labPair(t)
	if _, err := b.member.Source(ctx); !errors.Is(err, ErrNotPrimary) {
		t.Fatalf("a copy of a standby: %v", err)
	}
	space := a.root() + "/space"
	if err := os.Mkdir(space, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(space, int(a.cred.Uid), int(a.cred.Gid)); err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `CREATE TABLESPACE elsewhere LOCATION '`+space+`'`); err != nil {
		t.Fatal(err)
	}
	if _, err := a.member.Source(ctx); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("a primary with a tablespace: %v", err)
	}
	if err := a.exec(ctx, `DROP TABLESPACE elsewhere`); err != nil {
		t.Fatal(err)
	}
	later := a.dir + "/data/pg_wal/00000009.history"
	if err := os.WriteFile(later, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := a.member.Source(ctx); !errors.Is(err, ErrUnfinished) {
		t.Fatalf("a primary with an unfinished promotion: %v", err)
	}
	if err := os.Remove(later); err != nil {
		t.Fatal(err)
	}

	// Copies up to the epoch go, everything else beside them stays.
	gone := []string{copySuffix + "3", copySuffix + "4"}
	stay := []string{copySuffix + "5", copySuffix + "04", copySuffix + "x", replacedSuffix + "3", "2" + copySuffix + "3"}
	for _, s := range append(append([]string{}, gone...), stay...) {
		if err := os.MkdirAll(b.dir+"/data"+s+"/sub", 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.member.DiscardCopies(ctx, 1); !errors.Is(err, ErrSuperseded) || !exists(b.dir+"/data"+gone[0]) {
		t.Fatalf("an old order removed a copy: %v", err)
	}
	if err := b.member.DiscardCopies(ctx, 4); err != nil {
		t.Fatal(err)
	}
	for _, s := range gone {
		if exists(b.dir + "/data" + s) {
			t.Fatalf("%s is still there", s)
		}
	}
	for _, s := range stay {
		if !exists(b.dir + "/data" + s) {
			t.Fatalf("%s was removed", s)
		}
	}
	if err := p.check(a, b); err != nil {
		t.Fatal(err)
	}

	if err := a.exec(ctx, `ALTER SYSTEM SET recovery_target_name = 'x'`); err != nil {
		t.Fatal(err)
	}
	if _, err := a.member.Source(ctx); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("a primary whose copy would have a recovery target: %v", err)
	}
	if err := a.exec(ctx, `ALTER SYSTEM RESET recovery_target_name`); err != nil {
		t.Fatal(err)
	}

	// The standby is given up: its slot goes, another one stays.
	if err := a.member.EnsureSlot(ctx, 5, SlotPrefix+"c"); err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `SELECT pg_create_physical_replication_slot('somebody_else')`); err != nil {
		t.Fatal(err)
	}
	if err := b.member.DropSlot(ctx, 5, slotOf(b)); !errors.Is(err, ErrNotPrimary) {
		t.Fatalf("on the standby: %v", err)
	}
	if err := a.member.DropSlot(ctx, 5, "somebody_else"); err == nil {
		t.Fatal("a slot of somebody else was accepted")
	}
	if err := b.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := a.member.DropSlot(ctx, 5, slotOf(b)); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.member.EnsureSlot(ctx, 5, slotOf(b)); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("an order that was late made the slot again: %v", err)
	}
	slots, err := a.one(ctx, `SELECT string_agg(slot_name, ' ' ORDER BY slot_name) AS v FROM pg_replication_slots`)
	if err != nil || slots != SlotPrefix+"c somebody_else" {
		t.Fatalf("slots: %s %v", slots, err)
	}
	if err := a.member.enter(9, actionPromote); err != nil {
		t.Fatal(err)
	}
	if err := a.member.DropSlot(ctx, 8, SlotPrefix+"c"); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("a late order: %v", err)
	}
}

// A copy that is cut off is not taken, whatever it left, and the next one is.
func TestPglabCopyBreaksOff(t *testing.T) {
	p, a, b, ctx := labPair(t)
	if err := a.exec(ctx, `CREATE TABLE public.big AS SELECT g, repeat(md5(g::text), 20) AS t FROM generate_series(1, 200000) g`); err != nil {
		t.Fatal(err)
	}
	go func() {
		for !exists(b.member.CopyDirectory(2) + "/base") {
			if pause(ctx) != nil {
				return
			}
		}
		a.link.set(true, false)
	}()
	was := slotOf(b)
	source, err := p.copy(ctx, a, b, 2)
	if err == nil {
		t.Fatal("the copy did not break off")
	}
	a.link.set(false, false)
	if source, err = a.member.Source(ctx); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); !errors.Is(err, ErrNoCopy) {
		t.Fatalf("a part of a copy was placed: %v", err)
	}
	if source, err = p.copy(ctx, a, b, 2); err != nil {
		t.Fatal(err)
	}
	if err := b.member.Place(ctx, 2, source, p.upstream(a, b)); err != nil {
		t.Fatal(err)
	}
	if err := within(ctx, 30*time.Second, func(ctx context.Context) error {
		return b.member.Follow(ctx, 2, p.upstream(a, b), source.Promotion)
	}); err != nil {
		t.Fatal(err)
	}
	if err := a.member.DropSlot(ctx, 2, was); err != nil {
		t.Fatal(err)
	}
	if err := p.check(a, b); err != nil {
		t.Fatal(err)
	}
}

// A Promote that arrives once more after the old primary's slot was dropped does
// not bring the slot back.
func TestPglabALatePromoteMakesNoSlot(t *testing.T) {
	_, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	slot := slotOf(a)
	for range 2 {
		if _, err := b.member.Promote(ctx, 2, end, slot); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.member.DropSlot(ctx, 3, slot); err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Promote(ctx, 2, end, slot); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("a late order: %v", err)
	}
	if n, err := b.one(ctx, `SELECT count(*)::text AS v FROM pg_replication_slots WHERE slot_name = '`+slot+`'`); err != nil || n != "0" {
		t.Fatalf("slots: %s %v", n, err)
	}
	if _, err := b.member.Promote(ctx, 4, end, slot); err != nil {
		t.Fatalf("a new order: %v", err)
	}
}
