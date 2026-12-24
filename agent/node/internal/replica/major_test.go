package replica

import (
	"context"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

func TestInventoryDifferences(t *testing.T) {
	a := inventory{"roles": "3 x", "app: encoding": "UTF8 c", "app: relations of kind r": "2", "app: rows of public.a": "10", "app: rows of public.b": "0",
		"app: sequence public.s": "7"}
	if d := a.differences(a); len(d) != 0 {
		t.Fatalf("%v", d)
	}
	b := inventory{"roles": "3 x", "app: encoding": "UTF8 c", "app: relations of kind r": "2", "app: rows of public.a": "9", "app: rows of public.b": "0",
		"app: functions": "1"}
	if d := a.differences(b); !slices.Equal(d, []string{"app: functions", "app: rows of public.a", "app: sequence public.s"}) {
		t.Fatalf("%v", d)
	}
	many := inventory{}
	for _, c := range "abcdefghijklm" {
		many[string(c)] = "1"
	}
	if d := many.differences(nil); len(d) != 11 || d[10] != "and 3 more" {
		t.Fatalf("%v", d)
	}
	if n, tables, rows := a.totals(); n != 1 || tables != 2 || rows != 10 {
		t.Fatalf("%d %d %d", n, tables, rows)
	}
	if _, _, rows := (inventory{"app: encoding": "UTF8 c"}).totals(); rows != -1 {
		t.Fatalf("nobody counted, and it says %d", rows)
	}
}

func TestResorted(t *testing.T) {
	a := inventory{"app: sorting by x": "1", "app: sorting by y": "1", "app: sorting by gone": "1", "app: functions": "2"}
	b := inventory{"app: sorting by x": "1", "app: sorting by y": "2", "app: functions": "2"}
	if d := resorted(a, b); !slices.Equal(d, []string{"app: sorting by y"}) {
		t.Fatalf("%v", d)
	}
	if len(a) != 1 || len(b) != 1 {
		t.Fatalf("the versions are still there: %v %v", a, b)
	}
	// A database can be called anything.
	odd := inDatabase("a: " + sortingKey + "b")
	if d := resorted(inventory{odd + "functions": "2"}, inventory{}); len(d) != 0 || isSorting(odd+"functions") || !isSorting(odd+sortingKey+"x") {
		t.Fatalf("the name %q decides: %v", odd, d)
	}
	if inDatabase("a:") == inDatabase("a%3A") || inDatabase("app") != "app: " {
		t.Fatal("two databases have one name")
	}
}

func fakeMajor(t *testing.T) *Major {
	dir := t.TempDir()
	return &Major{New: &Member{DataDirectory: dir + "/data", EpochFile: dir + "/epoch", ConnectionFile: dir + "/upstream.conf"},
		Copy: 2, Superuser: "postgres", OldBin: "/old/bin", NewBin: "/new/bin"}
}

func TestMajorValid(t *testing.T) {
	ok := func() *Major {
		return &Major{New: &Member{DataDirectory: "/srv/18/data"}, Copy: 2, Superuser: "postgres", OldBin: "/old/bin", NewBin: "/new/bin"}
	}
	if err := ok().valid(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(u *Major){
		"no epoch":           func(u *Major) { u.Copy = 0 },
		"a quoted superuser": func(u *Major) { u.Superuser = "a'b" },
		"a quoted directory": func(u *Major) { u.New.DataDirectory = "/srv/a'b" },
		"a line break":       func(u *Major) { u.OldBin = "/old\n/bin" },
		"a relative path":    func(u *Major) { u.NewBin = "new/bin" },
		"a way up":           func(u *Major) { u.NewBin = "/new/../bin" },
		"no room for a socket": func(u *Major) {
			u.New.DataDirectory = "/srv/" + strings.Repeat("a", 90)
		},
	} {
		u := ok()
		change(u)
		if err := u.valid(); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

// Nothing but the fixed list is loaded, and no value is guessed.
func TestPrivateConfiguration(t *testing.T) {
	u := fakeMajor(t)
	limits := Limits{"max_connections": 30, "max_locks_per_transaction": 64, "max_prepared_transactions": 0, "max_wal_senders": 5, "max_worker_processes": 8}
	conf, err := u.privateConfiguration(limits, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"listen_addresses = ''\n", "archive_mode = off\n", "shared_preload_libraries = ''\n", "max_connections = 30\n", "unix_socket_permissions = 0700\n"} {
		if !strings.Contains(string(conf), want) {
			t.Errorf("without %q", want)
		}
	}
	delete(limits, "max_wal_senders")
	if _, err := u.privateConfiguration(limits, nil, ""); err == nil {
		t.Error("a missing value was accepted")
	}
}

// pg_upgrade and its programs run no event trigger: neither in the new server
// nor in the old one, where it knows the setting.
func TestUpgradeRunsNoEventTrigger(t *testing.T) {
	u := fakeMajor(t)
	for version, want := range map[string]bool{"160010": false, "170006": true, "": false} {
		old := ""
		for _, a := range u.upgradeArguments(facts{version: version}, 1) {
			if strings.HasPrefix(a, "--old-options=") {
				old = a
			}
		}
		if !strings.Contains(old, "/old.conf") || strings.Contains(old, " -c event_triggers=off") != want {
			t.Errorf("%q: %s", version, old)
		}
	}
	limits := Limits{"max_connections": 30, "max_locks_per_transaction": 64, "max_prepared_transactions": 0, "max_wal_senders": 5, "max_worker_processes": 8}
	conf, err := u.privateConfiguration(limits, nil, eventTriggersOff)
	if err != nil || !strings.HasSuffix(string(conf), "\nevent_triggers = off\n") {
		t.Fatalf("%v\n%s", err, conf)
	}
}

// Once a change was given up, whatever still arrives for it does nothing. No
// server is asked: there is none.
func TestGiveUpBeforeAnythingIsThere(t *testing.T) {
	u, ctx := fakeMajor(t), context.Background()
	if h, err := u.GiveUp(ctx, 5); err != nil || h != (Held{}) {
		t.Fatalf("%+v %v", h, err)
	}
	if _, err := u.Convert(ctx, 4, ConvertOptions{}); !errors.Is(err, ErrSuperseded) {
		t.Errorf("a late Convert: %v", err)
	}
	if _, err := u.PlaceNew(ctx, 4); !errors.Is(err, ErrSuperseded) {
		t.Errorf("a late PlaceNew: %v", err)
	}
	if _, err := u.PlaceNew(ctx, 5); !errors.Is(err, ErrSuperseded) {
		t.Errorf("PlaceNew in the epoch that gave up: %v", err)
	}
	if err := u.Trial(ctx, 4); !errors.Is(err, ErrSuperseded) {
		t.Errorf("a late Trial: %v", err)
	}
	if err := u.Discard(ctx, 4); !errors.Is(err, ErrSuperseded) {
		t.Errorf("a late Discard: %v", err)
	}
	if err := u.Discard(ctx, 5); err != nil {
		t.Error(err)
	}
}

// The opening was asked for, and now there is no directory, or an empty one: its
// volume may not be mounted. That is no answer, and the record stays.
func TestGiveUpDoesNotTrustAMissingDirectory(t *testing.T) {
	for _, asked := range []action{actionPromote, actionHoldAsked} {
		for _, empty := range []bool{false, true} {
			u := fakeMajor(t)
			u.New.Server = noServer{}
			u.New.Connect = func(context.Context) (*pgwire.Conn, error) { return nil, errors.New("nobody answers") }
			if empty {
				if err := os.Mkdir(u.New.DataDirectory, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if err := u.New.enter(3, asked); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			if h, err := u.GiveUp(ctx, 4); err == nil && !h.Promoted {
				t.Errorf("%s, empty %t: it says that nothing was opened", asked, empty)
			}
			cancel()
			if rec, err := u.New.readEpoch(); err != nil || rec.Action == actionHold {
				t.Errorf("%s, empty %t: the record was lost: %+v %v", asked, empty, rec, err)
			}
		}
	}
}

// The step was about to move the cluster, or did: which of both shows where it is.
func TestGiveUpAroundTheMove(t *testing.T) {
	u, ctx := fakeMajor(t), context.Background()
	if err := u.New.enterOn(3, actionUpgraded, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := u.GiveUp(ctx, 4); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("it is nowhere: %v", err)
	}
	// Also when an earlier GiveUp ended after its record.
	other := fakeMajor(t)
	if err := errors.Join(other.writePhase(phase{Epoch: 3, Step: "settled"}), other.New.enter(4, actionHold)); err != nil {
		t.Fatal(err)
	}
	if _, err := other.GiveUp(ctx, 4); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("it is nowhere, asked again: %v", err)
	}
	if err := os.Mkdir(u.UpgradedDirectory(), 0o700); err != nil {
		t.Fatal(err)
	}
	if h, err := u.GiveUp(ctx, 4); err != nil || h != (Held{}) {
		t.Fatalf("%+v %v", h, err)
	}
}

// Somebody else's server in the place is not this change's: the old primary can
// be released, and the server is not asked.
func TestGiveUpBesideAForeignServer(t *testing.T) {
	u, ctx := fakeMajor(t), context.Background()
	if err := errors.Join(os.Mkdir(u.New.DataDirectory, 0o700), os.WriteFile(u.New.DataDirectory+"/PG_VERSION", []byte("18\n"), 0o600)); err != nil {
		t.Fatal(err)
	}
	for _, left := range []string{"", "1"} { // also the remains of an earlier change
		if left != "" {
			if err := os.WriteFile(u.New.DataDirectory+"/"+placedFile, []byte(left), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if h, err := u.GiveUp(ctx, 5); err != nil || h != (Held{}) {
			t.Fatalf("%+v %v", h, err)
		}
	}
}

type noServer struct{}

func (noServer) Start(context.Context) error { return errDown }
func (noServer) Stop(context.Context) error  { return nil }
func (noServer) Setting(context.Context, string) (string, error) {
	return "", nil
}

// What cannot be read is no answer.
func TestDamagedPhaseIsRefused(t *testing.T) {
	u := fakeMajor(t)
	if p, err := u.readPhase(); err != nil || p.Step != "" {
		t.Fatalf("%+v %v", p, err)
	}
	if err := u.writePhase(phase{Epoch: 3, Step: "linked", Before: inventory{"roles": "1"}}); err != nil {
		t.Fatal(err)
	}
	if p, err := u.readPhase(); err != nil || p.Step != "linked" || p.Before["roles"] != "1" {
		t.Fatalf("%+v %v", p, err)
	}
	for _, damaged := range []string{"", "{", `{"schema":"other"}`, `{"schema":"exponetdb.major-phase/v1","epoch":3,"step":"other"}`,
		`{"schema":"exponetdb.major-phase/v1","step":"settled"}`} {
		if err := os.WriteFile(u.New.EpochFile+"-major-2", []byte(damaged), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := u.readPhase(); err == nil {
			t.Errorf("%q was accepted", damaged)
		}
	}
}

// orders are the steps of a copy that can still be on their way when it is removed.
func orders(u *Major, epoch int64) map[string]func(context.Context) error {
	old, up := u.OldCopy(), Upstream{Host: "127.0.0.1", Port: 5432, User: "exponetdb_replica", ApplicationName: "exponetdb_x", Slot: "exponetdb_x", SSLMode: "disable"}
	return map[string]func(context.Context) error{
		"Place":         func(ctx context.Context) error { return u.PlaceCopy(ctx, Source{}, up) },
		"DiscardCopies": func(ctx context.Context) error { return old.DiscardCopies(ctx, epoch) },
		"Follow":        func(ctx context.Context) error { return old.Follow(ctx, epoch, up, Promotion{Timeline: 1}) },
		"Hold":          func(ctx context.Context) error { _, err := old.Hold(ctx, epoch); return err },
		"DropSlot":      func(ctx context.Context) error { return old.DropSlot(ctx, epoch, up.Slot) },
		"Promote": func(ctx context.Context) error {
			_, err := old.Promote(ctx, epoch, Position{Timeline: 1}, NoFollower)
			return err
		},
	}
}

func files(t *testing.T, u *Major) []string {
	entries, err := os.ReadDir(filepath.Dir(u.New.EpochFile))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		if e.Name() != "epoch.lock" && e.Name() != "epoch"+copiesSuffix {
			out = append(out, e.Name())
		}
	}
	return out
}

// An order can arrive after its copy was removed. It does nothing and leaves
// nothing: nobody would remove it again.
func TestLateOrdersForARemovedCopy(t *testing.T) {
	for name := range orders(fakeMajor(t), 3) {
		u, ctx := fakeMajor(t), context.Background()
		if err := os.Mkdir(u.work(), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := u.OldCopy().enter(3, actionPromote); err != nil {
			t.Fatal(err)
		}
		if err := u.Discard(ctx, 3); err != nil {
			t.Fatal(err)
		}
		// A late base backup makes the directory again, and is no step that could be refused.
		if err := os.Mkdir(u.work(), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := orders(u, 3)[name](ctx); !errors.Is(err, ErrNoCopy) {
			t.Errorf("a late %s: %v", name, err)
		}
		if err := os.Remove(u.work()); err != nil {
			t.Fatal(err)
		}
		if left := files(t, u); len(left) != 0 {
			t.Errorf("a late %s left %v", name, left)
		}
	}
}

// The order was already waiting for the copy when the copy was removed.
func TestAnOrderThatWaitedForARemovedCopy(t *testing.T) {
	for name := range orders(fakeMajor(t), 3) {
		u := fakeMajor(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := os.Mkdir(u.work(), 0o700); err != nil {
			t.Fatal(err)
		}
		unlock, err := u.OldCopy().lock(ctx)
		if err != nil {
			t.Fatal(err)
		}
		ended := make(chan error, 1)
		go func() { ended <- orders(u, 3)[name](ctx) }()
		time.Sleep(3 * pollEvery)
		if err := errors.Join(u.New.close(copiesSuffix, u.Copy), os.Remove(u.work())); err != nil {
			t.Fatal(err)
		}
		unlock()
		if err := <-ended; !errors.Is(err, ErrNoCopy) {
			t.Errorf("%s: %v", name, err)
		}
		if left := files(t, u); len(left) != 0 {
			t.Errorf("%s left %v", name, left)
		}
	}
}

// The directories go first. A removal that ended there is repeated, and takes the records.
func TestDiscardGoesOnAfterTheDirectories(t *testing.T) {
	u, ctx := fakeMajor(t), context.Background()
	old := u.OldCopy()
	for _, f := range []string{old.EpochFile, old.EpochFile + slotsSuffix, old.lockPath(), u.New.EpochFile + "-major-2"} {
		if err := os.WriteFile(f, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := u.Discard(ctx, 3); err != nil {
			t.Fatal(err)
		}
		if left := files(t, u); len(left) != 0 {
			t.Fatalf("left %v", left)
		}
	}
}

// Nothing says so but Discard itself when the new instance has not begun yet.
func TestALatePrepareForARemovedCopy(t *testing.T) {
	u, ctx := fakeMajor(t), context.Background()
	limits := Limits{"max_connections": 30, "max_locks_per_transaction": 64, "max_prepared_transactions": 0, "max_wal_senders": 5, "max_worker_processes": 8}
	if err := u.Discard(ctx, 3); err != nil {
		t.Fatal(err)
	}
	for copied, late := range map[int64]bool{1: true, 2: true, 3: false} {
		again := *u
		again.Copy = copied
		if err := again.Prepare(ctx, limits); errors.Is(err, ErrSuperseded) != late {
			t.Errorf("copy %d: %v", copied, err)
		}
		if there, err := isThere(again.work()); err != nil || late && there {
			t.Errorf("copy %d: it is there again: %v", copied, err)
		}
	}
}

// Orders and removals of one copy meet at random: one at a time, and nothing stays.
func TestOneStepAtATimeWhileACopyIsRemoved(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	u := fakeMajor(t)
	for copied := range 20 {
		u.Copy = int64(copied) + 1
		if err := os.MkdirAll(u.work(), 0o700); err != nil {
			t.Fatal(err)
		}
		var inside atomic.Int32
		var all sync.WaitGroup
		for i := range 12 {
			all.Go(func() {
				time.Sleep(time.Duration(rand.Intn(5)) * time.Millisecond)
				if i%4 == 0 {
					if err := u.Discard(ctx, 30); err != nil {
						t.Errorf("Discard: %v", err)
					}
					return
				}
				unlock, err := u.OldCopy().lock(ctx)
				if errors.Is(err, ErrNoCopy) {
					return
				}
				if err != nil {
					t.Error(err)
					return
				}
				if inside.Add(1) != 1 {
					t.Error("two steps at once")
				}
				time.Sleep(time.Millisecond)
				inside.Add(-1)
				unlock()
			})
		}
		all.Wait()
		if left := files(t, u); len(left) != 0 {
			t.Fatalf("left %v", left)
		}
	}
}

// Whoever waited for a lock file that was removed takes the one that is there now.
func TestTheLockIsTheFileAtThePath(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	m := fakeMajor(t).New
	first, err := m.lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	waited := make(chan func(), 1)
	go func() {
		unlock, err := m.lock(ctx)
		if err != nil {
			t.Error(err)
			unlock = func() {}
		}
		waited <- unlock
	}()
	time.Sleep(3 * pollEvery)
	if err := os.Remove(m.lockPath()); err != nil {
		t.Fatal(err)
	}
	second, err := m.lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	first()
	select {
	case <-waited:
		t.Fatal("two hold the lock")
	case <-time.After(5 * pollEvery):
	}
	second()
	(<-waited)()
}
