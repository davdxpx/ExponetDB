package replica

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

func TestLSN(t *testing.T) {
	for in, want := range map[string]LSN{"0/0": 0, "0/3000148": 0x3000148, "1/0": 1 << 32, "FFFFFFFF/FFFFFFFF": 1<<64 - 1} {
		got, err := ParseLSN(in)
		if err != nil || got != want || got.String() != in {
			t.Errorf("%s: %d %s %v", in, got, got, err)
		}
	}
	for _, in := range []string{"", "0", "0/", "/0", "0/100000000", "x/1", "0/1/2", "-1/0"} {
		if _, err := ParseLSN(in); err == nil {
			t.Errorf("%q was accepted", in)
		}
	}
}

func TestParseHistory(t *testing.T) {
	h, err := parseHistory("1\t0/3000148\tno recovery target specified\n\n2\t0/50000A0\tno recovery target specified\n")
	if err != nil || len(h) != 2 || h[0] != (Switch{1, 0x3000148}) || h[1] != (Switch{2, 0x50000A0}) {
		t.Fatalf("%v %v", h, err)
	}
	for _, bad := range []string{"x\t0/1\n", "1\n", "2\t0/1\n1\t0/2\n"} {
		if _, err := parseHistory(bad); err == nil {
			t.Fatalf("a damaged history was accepted: %q", bad)
		}
	}
}

// A member never goes back an epoch, and within one it has one part.
func TestEpochAdmits(t *testing.T) {
	all := []action{actionFence, actionFenced, actionPromote, actionRepromote, actionHold, actionHoldAsked, actionFollow, actionPlace, actionConvert, actionUpgraded}
	allowed := map[string]bool{
		"fence>fence": true, "fence>follow": true, "fence>fenced": true, "fenced>fenced": true, "fenced>follow": true, "promote>promote": true,
		"promote>repromote": true, "repromote>promote": true, "repromote>repromote": true,
		"hold>hold": true, "hold>follow": true, "hold-asked>hold-asked": true, "hold-asked>hold": true, "follow>follow": true,
		"place>place": true, "place>follow": true,
		"convert>convert": true, "convert>upgraded": true, "upgraded>upgraded": true, "upgraded>promote": true,
	}
	for _, last := range all {
		r := epochRecord{Epoch: 5, Action: last}
		for _, next := range all {
			if r.admits(4, next) {
				t.Errorf("%s in 5 admits %s in 4", last, next)
			}
			if !r.admits(6, next) {
				t.Errorf("%s in 5 refuses %s in 6", last, next)
			}
			if key := string(last) + ">" + string(next); r.admits(5, next) != allowed[key] {
				t.Errorf("%s in one epoch: %v", key, !allowed[key])
			}
		}
	}
	if (epochRecord{}).admits(0, actionFence) {
		t.Error("epoch 0 was admitted")
	}
}

func tempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestEpochFile(t *testing.T) {
	m := &Member{EpochFile: filepath.Join(tempDir(t), "epoch")}
	// The timeline is kept by the steps that do not know one.
	for _, s := range []struct{ epoch, timeline, want int64 }{{1, 0, 0}, {2, 5, 5}, {2, 6, 6}, {2, 4, 4}, {3, 0, 4}} {
		if err := m.enterOn(s.epoch, actionPromote, s.timeline); err != nil {
			t.Fatal(err)
		}
		r, err := m.readEpoch()
		if err != nil || r != (epochRecord{s.epoch, actionPromote, s.want}) {
			t.Fatalf("%+v %v", r, err)
		}
	}
	if err := m.enter(2, actionFence); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("an earlier epoch: %v", err)
	}
	for _, damaged := range []string{"", "exponetdb.replica-epoch/v1 3 promote 1", "exponetdb.replica-epoch/v1 03 promote 1\n", "exponetdb.replica-epoch/v1 3 promote -1\n",
		"exponetdb.replica-epoch/v1 3 promote\n", "exponetdb.replica-epoch/v1 3 promote 01\n",
		"exponetdb.replica-epoch/v1 3 other 1\n", "exponetdb.replica-epoch/v2 3 promote 1\n"} {
		if err := os.WriteFile(m.EpochFile, []byte(damaged), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := m.enter(9, actionFence); err == nil {
			t.Errorf("a damaged epoch file %q was accepted", damaged)
		}
	}
}

type countingServer struct{ stops, starts int }

func (s *countingServer) Stop(context.Context) error  { s.stops++; return nil }
func (s *countingServer) Start(context.Context) error { s.starts++; return nil }
func (s *countingServer) Setting(context.Context, string) (string, error) {
	return "", nil
}

// A step of an earlier switchover changes nothing, not even the signal file.
func TestSupersededStepsTouchNothing(t *testing.T) {
	dir := tempDir(t)
	srv := &countingServer{}
	m := &Member{DataDirectory: dir, ConnectionFile: dir + "/upstream.conf", EpochFile: dir + "/epoch", Server: srv,
		Connect: func(context.Context) (*pgwire.Conn, error) {
			t.Error("a superseded step connected")
			return nil, errors.New("no")
		}}
	if err := m.enter(7, actionHold); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	_, fence := m.Fence(ctx, 6)
	_, promote := m.Promote(ctx, 7, Position{}, SlotPrefix+"a")
	_, hold := m.Hold(ctx, 6)
	follow := m.Follow(ctx, 6, Upstream{}, Promotion{})
	slot := m.EnsureSlot(ctx, 6, SlotPrefix+"a")
	for name, err := range map[string]error{"fence": fence, "promote": promote, "hold": hold, "follow": follow, "slot": slot} {
		if !errors.Is(err, ErrSuperseded) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := os.Stat(dir + "/" + signalFile); !os.IsNotExist(err) || srv.stops+srv.starts != 0 {
		t.Errorf("a superseded step acted: %v, %+v", err, srv)
	}
}

func TestUpstreamRender(t *testing.T) {
	ok := Upstream{Host: "db-2.example.net", Port: 5432, User: "exponetdb_replica", ApplicationName: "exponetdb_b", Slot: "exponetdb_b",
		SSLMode: "verify-full", SSLRootCert: "/etc/x/ca.crt", PassFile: "/var/lib/x/pass"}
	b, err := ok.render()
	if err != nil {
		t.Fatal(err)
	}
	want := "primary_conninfo = 'host=db-2.example.net port=5432 user=exponetdb_replica application_name=exponetdb_b " +
		"sslmode=verify-full connect_timeout=10 sslrootcert=/etc/x/ca.crt passfile=/var/lib/x/pass'\n" +
		"primary_slot_name = 'exponetdb_b'\n"
	if !strings.Contains(string(b), want) {
		t.Fatalf("rendered:\n%s", b)
	}
	for name, change := range map[string]func(*Upstream){
		"quote in host":      func(u *Upstream) { u.Host = "a'b" },
		"space in host":      func(u *Upstream) { u.Host = "a sslmode=disable" },
		"newline in path":    func(u *Upstream) { u.PassFile = "/a\nrestore_command" },
		"port":               func(u *Upstream) { u.Port = 0 },
		"foreign slot":       func(u *Upstream) { u.Slot = "other" },
		"weak sslmode":       func(u *Upstream) { u.SSLMode = "require" },
		"no root for verify": func(u *Upstream) { u.SSLRootCert = "" },
		"role":               func(u *Upstream) { u.User = "a b" },
	} {
		u := ok
		change(&u)
		if _, err := u.render(); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}
