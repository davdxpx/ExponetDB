//go:build pglab

package replica

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// Steps that end in the middle, and servers that are not what a step expects.

func labPair(t *testing.T) (p *pair, a, b *node, ctx context.Context) {
	t.Parallel()
	majors := labMajors(t)
	p = newPair(t, "/usr/lib/postgresql/"+majors[len(majors)-1]+"/bin", 0)
	return p, p.nodes[0], p.nodes[1], labContext(t)
}

func within(ctx context.Context, d time.Duration, f func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, d)
	defer cancel()
	return f(ctx)
}

// timeUp reports whether a step ended because its time ran out: in a wait, in a
// dial or in a query, each of which names the deadline in its own way.
func timeUp(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded)
}

// crashInPromotion makes everything a crash inside the promotion leaves: the
// step begun, the signal gone, a segment of the next timeline, with or without
// its history. The server then runs as a primary and confirms a write.
func crashInPromotion(t *testing.T, ctx context.Context, n *node, end Position, history bool) {
	t.Helper()
	for {
		s, err := n.state(ctx)
		if err == nil && s.LSN >= end.LSN {
			break
		}
		if err := pause(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if err := n.member.enter(2, actionPromote); err != nil {
		t.Fatal(err)
	}
	if err := n.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	data := n.dir + "/data/"
	if err := os.Remove(data + signalFile); err != nil {
		t.Fatal(err)
	}
	put := func(name string, content []byte) {
		t.Helper()
		if err := n.put("pg_wal/"+name, content); err != nil {
			t.Fatal(err)
		}
	}
	segment := fmt.Sprintf("%08X%08X", uint64(end.LSN)>>32, uint32(end.LSN)>>24)
	old, err := os.ReadFile(data + "pg_wal/00000001" + segment)
	if err != nil {
		t.Fatal(err)
	}
	put("00000002"+segment, old)
	if history {
		put("00000002.history", []byte("1\t"+end.LSN.String()+"\tno recovery target specified\n"))
	}
	if err := n.Start(ctx); err != nil {
		t.Fatal(err)
	}
	c, err := n.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.Exec(ctx, `INSERT INTO public.w VALUES ('between', 'b')`); err != nil {
		t.Fatalf("the lab did not make a primary: %v", err)
	}
}

// The server goes down inside its promotion and nobody starts it again: the
// repeated promotion does, also after Hold found it promoted.
func TestPglabDownAfterACrashInThePromotion(t *testing.T) {
	for _, held := range []bool{false, true} {
		t.Run(fmt.Sprintf("held_%v", held), func(t *testing.T) {
			p, a, b, ctx := labPair(t)
			end, err := a.member.Fence(ctx, 2)
			if err != nil {
				t.Fatal(err)
			}
			crashInPromotion(t, ctx, b, end, true)
			p.acked = []string{"between"}
			e := int64(2)
			if held {
				if h, err := b.member.Hold(ctx, 3); err != nil || !h.Promoted {
					t.Fatalf("held: %+v %v", h, err)
				}
				e = 4
			}
			b.down.Lock()
			err = b.stop(ctx, "immediate")
			b.down.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			promo, err := b.member.Promote(ctx, e, end, slotOf(a))
			if err != nil {
				t.Fatal(err)
			}
			if err := a.member.Follow(ctx, e, p.upstream(b, a), promo); err != nil {
				t.Fatal(err)
			}
			if err := p.check(b, a); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// The first attempt to follow broke off with the history of a timeline that
// never began. Once the history after it has arrived, a repeated attempt gets
// through.
func TestPglabFollowsPastATimelineThatNeverBegan(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	crashInPromotion(t, ctx, b, end, true)
	p.acked = []string{"between"}
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.put("pg_wal/00000002.history", []byte("1\t"+end.LSN.String()+"\tno recovery target specified\n")); err != nil {
		t.Fatal(err)
	}
	for {
		log, err := os.ReadFile(a.dir + "/server.log")
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(log), "new target timeline is 2") {
			break
		}
		if err := pause(ctx); err != nil {
			t.Fatal("the lab's server does not look for the timeline that never began")
		}
	}
	follow := func(ctx context.Context) error { return a.member.Follow(ctx, 2, p.upstream(b, a), promo) }
	if err := within(ctx, 4*time.Second, follow); err == nil {
		t.Fatal("the lab's server was not stuck")
	}
	// While it asks for that timeline PostgreSQL already names it as received.
	asks := "TIMELINE 2"
	b.link.trap.Store(&asks)
	for {
		s, err := a.state(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if s.Timeline != 1 {
			t.Fatalf("on timeline %d, which never began", s.Timeline)
		}
		if v, err := a.one(ctx, `SELECT count(*)::text AS v FROM pg_stat_wal_receiver WHERE received_tli = 2`); err != nil {
			t.Fatal(err)
		} else if v == "1" && b.link.stalled.Load() {
			break
		}
		if pause(ctx) != nil {
			t.Fatal("the lab's server does not ask for the timeline that never began")
		}
	}
	if s, err := a.state(ctx); err != nil || s.Timeline != 1 {
		t.Fatalf("%+v %v", s, err)
	}
	b.link.trap.Store(nil)
	b.link.set(false, false)
	if err := follow(ctx); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// An order with the end of an earlier switchover must not promote a standby that
// was told to follow since: its primary writes. PostgreSQL itself may not know:
// after a crash the control file names the old timeline while WAL of the new one
// still waits, and an attempt to follow may have brought nothing at all.
func TestPglabOldEndDoesNotPromote(t *testing.T) {
	for _, name := range []string{"follows", "crashed", "down", "follow_broke_off"} {
		t.Run(name, func(t *testing.T) {
			p, a, b, ctx := labPair(t)
			old, err := a.member.Fence(ctx, 2)
			if err != nil {
				t.Fatal(err)
			}
			if r, err := a.member.readEpoch(); err != nil || r != (epochRecord{2, actionFenced, old.Timeline}) {
				t.Fatalf("%+v %v", r, err)
			}
			promo, err := b.member.Promote(ctx, 2, old, slotOf(a))
			if err != nil {
				t.Fatal(err)
			}
			b.link.set(name == "follow_broke_off", false)
			d := time.Minute
			if name == "follow_broke_off" {
				d = 2 * time.Second
			}
			err = within(ctx, d, func(ctx context.Context) error { return a.member.Follow(ctx, 2, p.upstream(b, a), promo) })
			if (err == nil) != (name != "follow_broke_off") {
				t.Fatal(err)
			}
			switch name {
			case "crashed":
				b.link.set(true, false)
				err = a.crash(ctx)
			case "down":
				err = a.Stop(ctx)
			default:
				err = nil
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := a.member.Promote(ctx, 3, old, slotOf(b)); !errors.Is(err, ErrOtherHistory) {
				t.Fatalf("not refused: %v", err)
			}
			if name == "down" {
				if a.running() {
					t.Fatal("a refused order started the server")
				}
				return
			}
			conn, err := a.answers(ctx)
			if err != nil {
				t.Fatal(err)
			}
			_ = conn.Close()
			if s, err := a.state(ctx); err != nil || !s.InRecovery {
				t.Fatalf("a second primary: %+v %v", s, err)
			}
		})
	}
}

// A switchover was given up, the old primary goes on, and the order to follow is
// lost. The held standby must not go to the new timeline by itself: nothing
// would have recorded it, and an order with the old end would promote it.
func TestPglabHeldStandbyWaitsForFollow(t *testing.T) {
	p, a, b, ctx := labPair(t)
	if h, err := b.member.Hold(ctx, 3); err != nil || h.Promoted {
		t.Fatalf("%+v %v", h, err)
	}
	old, err := a.member.Fence(ctx, 3)
	if err != nil {
		t.Fatal(err)
	}
	promo, err := a.member.Promote(ctx, 4, old, slotOf(b))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('after', 'a')`); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second) // a connected standby would be there long since
	if s, err := b.state(ctx); err != nil || !s.InRecovery || s.LSN > old.LSN || s.Timeline != old.Timeline {
		t.Fatalf("the held standby went on by itself: %+v %v", s, err)
	}
	if err := b.member.Follow(ctx, 4, p.upstream(a, b), promo); err != nil {
		t.Fatal(err)
	}
	if err := b.crash(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Promote(ctx, 5, old, slotOf(a)); !errors.Is(err, ErrOtherHistory) {
		t.Fatalf("an old end was accepted: %v", err)
	}
	if err := p.check(a, b); err != nil {
		t.Fatal(err)
	}
}

// A server that was told to follow a timeline it never got to, and was then made
// a primary by hand: the end of its next fence is what counts.
func TestPglabFenceSettlesTheTimeline(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Promote(ctx, 2, end, slotOf(a)); err != nil {
		t.Fatal(err)
	}
	if end, err = b.member.Fence(ctx, 3); err != nil {
		t.Fatal(err)
	}
	promo, err := b.member.Promote(ctx, 4, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	b.link.set(true, false)
	if err := within(ctx, 2*time.Second, func(ctx context.Context) error { return a.member.Follow(ctx, 4, p.upstream(b, a), promo) }); err == nil {
		t.Fatal("follows over a link that is cut")
	}
	if err := b.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.exec(ctx, `SELECT pg_promote()`); err != nil {
		t.Fatal(err)
	}
	if end, err = a.member.Fence(ctx, 5); err != nil {
		t.Fatal(err)
	}
	if end.Timeline >= promo.Timeline {
		t.Fatalf("the lab's server is not on an earlier timeline: %+v %+v", end, promo)
	}
	if _, err := a.member.Promote(ctx, 6, end, slotOf(b)); err != nil {
		t.Fatal(err)
	}
}

// PostgreSQL calls a connection streaming before the primary has answered. That
// is not following.
func TestPglabFollowNeedsAnAnswer(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	follow := func(ctx context.Context) error { return a.member.Follow(ctx, 2, p.upstream(b, a), promo) }
	if err := follow(ctx); err != nil {
		t.Fatal(err)
	}
	asks := "START_REPLICATION"
	b.link.trap.Store(&asks)
	if err := within(ctx, 4*time.Second, follow); err == nil {
		t.Fatal("follows over a connection that has not answered")
	}
	if !b.link.stalled.Load() {
		t.Fatal("the lab's server did not ask")
	}
	b.link.trap.Store(nil)
	b.link.set(false, false)
	if err := follow(ctx); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// A standby that does not start any more can still be held, and the old primary
// goes on.
func TestPglabHoldsAStandbyThatDoesNotStart(t *testing.T) {
	for _, c := range []struct {
		name, line       string
		asked, unchecked bool
	}{
		{"library_missing", "shared_preload_libraries = 'missing'\n", false, false},
		{"library_missing_promotion_asked", "shared_preload_libraries = 'missing'\n", true, false},
		{"files_unreadable", "nonsense\n", false, true},
		{"files_unreadable_promotion_asked", "nonsense\n", true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			p, a, b, ctx := labPair(t)
			if _, err := a.member.Fence(ctx, 2); err != nil {
				t.Fatal(err)
			}
			if c.asked {
				if err := b.member.enter(2, actionPromote); err != nil {
					t.Fatal(err)
				}
			}
			if err := b.Stop(ctx); err != nil {
				t.Fatal(err)
			}
			name := b.dir + "/data/postgresql.conf"
			conf, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(name, append(append([]byte{}, conf...), c.line...), 0o644); err != nil {
				t.Fatal(err)
			}
			held, err := b.member.Hold(ctx, 3)
			if err != nil || !held.Down || held.Unchecked != c.unchecked || held.Promoted || b.running() {
				t.Fatalf("held: %+v %v", held, err)
			}
			if c.unchecked {
				// Not enough to release the old primary: first the files, then again.
				if err := os.WriteFile(name, conf, 0o644); err != nil {
					t.Fatal(err)
				}
				if held, err = b.member.Hold(ctx, 3); err != nil || held.Down || held.Unchecked || held.Promoted {
					t.Fatalf("held after the correction: %+v %v", held, err)
				}
			}
			end, err := a.member.Fence(ctx, 3)
			if err != nil {
				t.Fatal(err)
			}
			promo, err := a.member.Promote(ctx, 4, end, slotOf(b))
			if err != nil {
				t.Fatal(err)
			}
			if err := a.exec(ctx, `INSERT INTO public.w VALUES ('later', 'a')`); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(name, conf, 0o644); err != nil {
				t.Fatal(err)
			}
			if _, err := b.member.Promote(ctx, 2, end, slotOf(a)); !errors.Is(err, ErrSuperseded) {
				t.Fatalf("the late promotion said %v", err)
			}
			if err := b.member.Follow(ctx, 4, p.upstream(a, b), promo); err != nil {
				t.Fatal(err)
			}
			if err := p.check(a, b); err != nil {
				t.Fatal(err)
			}
		})
	}
	// Without the signal it may have been promoted: no answer.
	t.Run("without_the_signal", func(t *testing.T) {
		_, _, b, ctx := labPair(t)
		if err := b.member.enter(2, actionPromote); err != nil {
			t.Fatal(err)
		}
		if err := b.Stop(ctx); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(b.dir + "/data/" + signalFile); err != nil {
			t.Fatal(err)
		}
		name := b.dir + "/data/postgresql.conf"
		conf, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, append(conf, "nonsense\n"...), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := within(ctx, heldWait+3*time.Second, func(ctx context.Context) error {
			h, err := b.member.Hold(ctx, 3)
			if err == nil {
				t.Errorf("held: %+v", h)
			}
			return err
		}); err == nil {
			t.FailNow()
		}
		// It comes up after the short wait: Hold waits on, and says promoted.
		time.AfterFunc(heldWait+2*time.Second, func() {
			_ = os.WriteFile(name, conf, 0o644)
			_ = b.Start(ctx)
		})
		if h, err := b.member.Hold(ctx, 3); err != nil || !h.Promoted {
			t.Fatalf("held: %+v %v", h, err)
		}
	})
}

// The second promotion takes a server that accepted writes back into recovery.
// When the agent ends there, Hold still knows that there is no way back.
func TestPglabCutShortInTheSecondPromotion(t *testing.T) {
	for _, at := range []string{"stop", "start"} {
		t.Run(at, func(t *testing.T) {
			p, a, b, ctx := labPair(t)
			end, err := a.member.Fence(ctx, 2)
			if err != nil {
				t.Fatal(err)
			}
			crashInPromotion(t, ctx, b, end, true)
			p.acked = []string{"between"}
			b.agent().dies = at
			if at == "start" {
				b.agent().skip = 1 // the one that makes sure the server runs
			}
			if _, err := b.member.Promote(ctx, 2, end, slotOf(a)); !errors.Is(err, errAgentEnded) {
				t.Fatalf("the promotion said %v", err)
			}
			if signal, err := b.member.hasSignal(); err != nil || signal != (at == "start") {
				t.Fatalf("the promotion ended elsewhere: signal %v, %v", signal, err)
			}
			held, err := b.member.Hold(ctx, 3)
			if err != nil || !held.Promoted {
				t.Fatalf("a server that accepted writes was held: %+v %v", held, err)
			}
			// Cut short once more, in a later epoch: it is still known.
			b.agent().dies = "start"
			if _, err := b.member.Promote(ctx, 4, end, slotOf(a)); !errors.Is(err, errAgentEnded) {
				t.Fatalf("the promotion said %v", err)
			}
			if held, err := b.member.Hold(ctx, 5); err != nil || !held.Promoted {
				t.Fatalf("a server that accepted writes was held: %+v %v", held, err)
			}
			promo, err := b.member.Promote(ctx, 6, end, slotOf(a))
			if err != nil {
				t.Fatal(err)
			}
			if err := a.member.Follow(ctx, 6, p.upstream(b, a), promo); err != nil {
				t.Fatal(err)
			}
			if err := p.check(b, a); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// A standby with a recovery target ends its recovery by itself. It is never
// reported as held, and never started.
func TestPglabHoldRefusesARecoveryTarget(t *testing.T) {
	const target = "recovery_target_name = 'ahead'\nrecovery_target_action = 'promote'\n"
	auto := func(t *testing.T, n *node, text string) {
		t.Helper()
		if err := os.WriteFile(n.dir+"/data/postgresql.auto.conf", []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	restart := func(t *testing.T, ctx context.Context, n *node) {
		t.Helper()
		for _, f := range []func(context.Context) error{n.Stop, n.Start} {
			if err := f(ctx); err != nil {
				t.Fatal(err)
			}
		}
		c, err := n.answers(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
	}
	refused := func(t *testing.T, held Held, err error) {
		t.Helper()
		if !errors.Is(err, ErrConfiguration) || !strings.Contains(err.Error(), "recovery_target_name") {
			t.Fatalf("held: %+v %v", held, err)
		}
	}
	// The file is clean again, but the server still runs with the target.
	t.Run("loaded", func(t *testing.T) {
		_, a, b, ctx := labPair(t)
		auto(t, b, target)
		restart(t, ctx, b)
		auto(t, b, "")
		if held, err := b.member.Hold(ctx, 2); err != nil || !held.InRecovery {
			t.Fatalf("held: %+v %v", held, err)
		}
		if err := within(ctx, 2*time.Second, func(ctx context.Context) error { return reachTarget(ctx, a, b) }); err == nil {
			t.Fatal("a held standby promoted itself")
		}
	})
	// An option the service manager adds is not in the files, and what reads the
	// settings missed it: the server that runs is asked too.
	t.Run("missed_by_the_first_look", func(t *testing.T) {
		_, _, b, ctx := labPair(t)
		auto(t, b, target)
		m := *b.member
		m.Server = noSettings{b}
		held, err := m.Hold(ctx, 2)
		refused(t, held, err)
	})
	// The next start would read it.
	t.Run("in_the_files", func(t *testing.T) {
		_, _, b, ctx := labPair(t)
		auto(t, b, target)
		held, err := b.member.Hold(ctx, 2)
		refused(t, held, err)
		auto(t, b, "")
		if held, err := b.member.Hold(ctx, 2); err != nil || held.Promoted || held.Down {
			t.Fatalf("held after the correction: %+v %v", held, err)
		}
	})
	t.Run("stopped", func(t *testing.T) {
		p, a, b, ctx := labPair(t)
		if err := b.Stop(ctx); err != nil {
			t.Fatal(err)
		}
		auto(t, b, target)
		if err := a.exec(ctx, `SELECT pg_create_restore_point('ahead')`); err != nil {
			t.Fatal(err)
		}
		held, err := b.member.Hold(ctx, 2)
		refused(t, held, err)
		s, err := a.state(ctx)
		if err != nil {
			t.Fatal(err)
		}
		promo := Promotion{Timeline: s.Timeline, LSN: s.LSN}
		if err := b.member.Follow(ctx, 2, p.upstream(a, b), promo); !errors.Is(err, ErrConfiguration) {
			t.Fatalf("following said %v", err)
		}
		if b.running() {
			t.Fatal("the standby was started")
		}
		auto(t, b, "")
		if held, err := b.member.Hold(ctx, 2); err != nil || held.Promoted || held.Down {
			t.Fatalf("held after the correction: %+v %v", held, err)
		}
		if err := b.member.Follow(ctx, 2, p.upstream(a, b), promo); err != nil {
			t.Fatal(err)
		}
	})
	// It reaches its target while it is being stopped.
	t.Run("promoted_until_it_stopped", func(t *testing.T) {
		_, a, b, ctx := labPair(t)
		auto(t, b, target)
		restart(t, ctx, b)
		auto(t, b, "")
		m := *b.member
		m.Connect = func(context.Context) (*pgwire.Conn, error) { return nil, errors.New("no answer") }
		m.Server = beforeStop{Server: b, f: func() error { return reachTarget(ctx, a, b) }}
		if held, err := m.Hold(ctx, 2); !errors.Is(err, ErrPromotedItself) || b.running() {
			t.Fatalf("held: %+v %v", held, err)
		}
	})
	// Held, then promoted by somebody and stopped. No step asked for that
	// promotion, and the old primary still writes.
	t.Run("not_started_after_it_promoted_itself", func(t *testing.T) {
		_, a, b, ctx := labPair(t)
		if _, err := b.member.Hold(ctx, 2); err != nil {
			t.Fatal(err)
		}
		if err := b.exec(ctx, `SELECT pg_promote(true)`); err != nil {
			t.Fatal(err)
		}
		if err := b.Stop(ctx); err != nil {
			t.Fatal(err)
		}
		for i, f := range []func(context.Context) error{
			func(ctx context.Context) error { _, err := b.member.Hold(ctx, 2); return err },
			func(ctx context.Context) error { _, err := b.member.Hold(ctx, 3); return err },
			func(ctx context.Context) error { _, err := b.member.Promote(ctx, 4, Position{}, slotOf(a)); return err },
		} {
			if err := within(ctx, time.Second, f); err == nil || b.running() {
				t.Fatalf("step %d: %v, running %v", i, err, b.running())
			}
		}
	})
	// PostgreSQL stops reading at such a line, and says nothing about the files
	// after it. The standby stays off until the files are corrected.
	for name, line := range map[string]string{"bad_line": "nonsense\n", "missing_file": "include 'missing.conf'\n"} {
		t.Run("hidden_by_a_"+name, func(t *testing.T) {
			_, _, b, ctx := labPair(t)
			file := b.dir + "/data/postgresql.conf"
			conf, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			auto(t, b, target)
			if err := os.WriteFile(file, append(append([]byte{}, conf...), line...), 0o644); err != nil {
				t.Fatal(err)
			}
			if held, err := b.member.Hold(ctx, 2); err != nil || !held.Unchecked || !held.Down || held.Promoted || b.running() {
				t.Fatalf("held: %+v %v", held, err)
			}
			if err := os.WriteFile(file, conf, 0o644); err != nil {
				t.Fatal(err)
			}
			held, err := b.member.Hold(ctx, 2)
			refused(t, held, err)
			auto(t, b, "")
			if held, err := b.member.Hold(ctx, 2); err != nil || held != (Held{State: held.State}) || !held.InRecovery {
				t.Fatalf("held after the correction: %+v %v", held, err)
			}
		})
	}
}

// noSettings is a server whose settings are not seen before its start.
type noSettings struct{ Server }

func (noSettings) Setting(context.Context, string) (string, error) { return "", nil }

// A server that lost its signal is not started again by any later step, also not
// one that crashed.
func TestPglabStartsNoServerThatLostItsSignal(t *testing.T) {
	lose := func(t *testing.T, n *node) {
		t.Helper()
		if err := os.Remove(n.dir + "/data/" + signalFile); err != nil {
			t.Fatal(err)
		}
	}
	setup := func(t *testing.T) (p *pair, a, b *node, ctx context.Context, promo Promotion) {
		p, a, b, ctx = labPair(t)
		end, err := a.member.Fence(ctx, 2)
		if err != nil {
			t.Fatal(err)
		}
		if promo, err = b.member.Promote(ctx, 2, end, slotOf(a)); err != nil {
			t.Fatal(err)
		}
		return p, a, b, ctx, promo
	}
	t.Run("follow", func(t *testing.T) {
		p, a, b, ctx, promo := setup(t)
		lose(t, a)
		if err := within(ctx, 2*time.Second, func(ctx context.Context) error { return a.member.Follow(ctx, 2, p.upstream(b, a), promo) }); err == nil {
			t.Fatal("a server without the signal follows")
		}
		if s, err := a.member.Inspect(ctx); err == nil && !s.InRecovery {
			t.Fatal("two servers accept writes")
		}
	})
	t.Run("follow_loses_it_in_the_stop", func(t *testing.T) {
		p, a, b, ctx, promo := setup(t)
		// Follow restarts a server that stays on its own timeline.
		if err := a.member.writeConnection(noUpstream("current")); err != nil {
			t.Fatal(err)
		}
		for _, f := range []func(context.Context) error{a.Stop, a.Start} {
			if err := f(ctx); err != nil {
				t.Fatal(err)
			}
		}
		m := *a.member
		m.Server = beforeStop{Server: a, f: func() error { return os.Remove(a.dir + "/data/" + signalFile) }}
		if err := m.Follow(ctx, 2, p.upstream(b, a), promo); !errors.Is(err, ErrPromotedItself) || a.running() {
			t.Fatalf("following said %v, running %v", err, a.running())
		}
	})
	t.Run("fence", func(t *testing.T) {
		_, a, _, ctx, _ := setup(t)
		if err := a.exec(ctx, `SELECT pg_promote(true)`); err != nil {
			t.Fatal(err)
		}
		if err := a.stop(ctx, "immediate"); err != nil {
			t.Fatal(err)
		}
		for _, epoch := range []int64{2, 3} {
			if _, err := a.member.Fence(ctx, epoch); !errors.Is(err, ErrPromotedItself) || a.running() {
				t.Fatalf("the fence said %v, running %v", err, a.running())
			}
		}
	})
}

// reachTarget lets the standby b end its recovery at the target 'ahead'.
func reachTarget(ctx context.Context, a, b *node) error {
	if err := a.exec(ctx, `SELECT pg_create_restore_point('ahead')`); err != nil {
		return err
	}
	for {
		if s, err := b.member.Inspect(ctx); err == nil && !s.InRecovery {
			return nil
		}
		if err := pause(ctx); err != nil {
			return err
		}
	}
}

// A standby somebody promoted by hand after the fence: the switchover goes
// forward, the record says so, and the old primary has its slot.
func TestPglabTakesOverAPromotionByHand(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.exec(ctx, `SELECT pg_promote(true)`); err != nil {
		t.Fatal(err)
	}
	if held, err := b.member.Hold(ctx, 3); err != nil || !held.Promoted {
		t.Fatalf("held: %+v %v", held, err)
	}
	promo, err := b.member.Promote(ctx, 4, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Fence(ctx, 3); !errors.Is(err, ErrSuperseded) {
		t.Fatalf("a late fence said %v", err)
	}
	if err := a.member.Follow(ctx, 4, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// beforeStop lets something happen just before the server is stopped.
type beforeStop struct {
	Server
	f func() error
}

func (s beforeStop) Stop(ctx context.Context) error {
	if err := s.f(); err != nil {
		return err
	}
	return s.Server.Stop(ctx)
}

// holdCutShort ends a Hold of m, whose server is n, once it knows the server's
// state: right then, or while the session it asks hangs.
func holdCutShort(ctx context.Context, m Member, n *node, hangs bool) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	sessions, calls, connect := make(chan int, 1), 0, m.Connect
	m.Connect = func(ctx context.Context) (*pgwire.Conn, error) {
		calls++
		c, err := connect(ctx)
		// The first is only the look whether to stop the server.
		if err != nil || calls == 1 {
			return c, err
		}
		rows, err := c.Query(ctx, `SELECT pg_backend_pid() AS pid`)
		if err != nil {
			_ = c.Close()
			return nil, err
		}
		sessions <- int(rows.Each()[0].Int("pid"))
		return c, nil
	}
	held := make(chan error, 1)
	go func() {
		_, err := m.Hold(ctx, 3)
		held <- err
	}()
	var pid int
	select {
	case pid = <-sessions:
	case err := <-held:
		return fmt.Errorf("Hold ended before it asked: %w", err)
	}
	if err := askedTwice(ctx, n, pid); err != nil {
		return err
	}
	if hangs {
		if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
			return err
		}
		defer func() { _ = syscall.Kill(pid, syscall.SIGCONT) }()
		// Hold asks again within pollEvery, and waits.
		time.Sleep(5 * pollEvery)
	}
	cancel()
	return <-held
}

// askedTwice waits until a session was asked for the state a second time: the
// one who asks has the first answer then.
func askedTwice(ctx context.Context, n *node, pid int) error {
	first := ""
	for {
		at, err := n.one(ctx, `SELECT COALESCE((SELECT query_start::text FROM pg_stat_activity
			WHERE pid = `+strconv.Itoa(pid)+` AND query LIKE '%pg_control_recovery%'), '') AS v`)
		if err != nil {
			return err
		}
		if first == "" {
			first = at
		} else if at != "" && at != first {
			return nil
		}
		if err := pause(ctx); err != nil {
			return err
		}
	}
}

// PostgreSQL removes the signal before a promoted server leaves recovery. In
// between it is not held.
func TestPglabHoldWaitsForAPromotionOnItsWay(t *testing.T) {
	_, _, b, ctx := labPair(t)
	if err := b.member.enter(2, actionPromote); err != nil {
		t.Fatal(err)
	}
	// A directory without the signal beside a server that still is in recovery:
	// the real moment between the two is too short to be met.
	m := *b.member
	m.DataDirectory = t.TempDir()
	// The time ends in the wait between two questions, or in a question: the
	// session that answered once does not answer again.
	for _, hangs := range []bool{false, true} {
		if err := holdCutShort(ctx, m, b, hangs); err == nil || !strings.Contains(err.Error(), "can become a primary") {
			t.Fatalf("a standby without the signal, hangs %v: %v", hangs, err)
		}
	}
	done := make(chan error, 1)
	go func() {
		time.Sleep(500 * time.Millisecond)
		done <- b.exec(ctx, `SELECT pg_promote(true)`)
	}()
	held, err := m.Hold(ctx, 3)
	if err != nil || !held.Promoted {
		t.Fatalf("held: %+v %v", held, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// Every step that stops a server finishes when it is repeated, wherever it
// ended the first time.
func TestPglabRepeatsAfterStopAndStart(t *testing.T) {
	for _, at := range []string{"stop", "start"} {
		t.Run(at, func(t *testing.T) {
			p, a, b, ctx := labPair(t)
			a.agent().dies = at
			if _, err := a.member.Fence(ctx, 2); !errors.Is(err, errAgentEnded) {
				t.Fatalf("the fence said %v", err)
			}
			end, err := a.member.Fence(ctx, 2)
			if err != nil {
				t.Fatal(err)
			}
			// Follow restarts a server that stays on its own timeline.
			if err := a.member.writeConnection(noUpstream("current")); err != nil {
				t.Fatal(err)
			}
			for _, f := range []func(context.Context) error{a.Stop, a.Start} {
				if err := f(ctx); err != nil {
					t.Fatal(err)
				}
			}
			promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
			if err != nil {
				t.Fatal(err)
			}
			a.agent().dies = at
			if at == "start" {
				a.agent().skip = 1 // the one that makes sure the server runs
			}
			if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); !errors.Is(err, errAgentEnded) {
				t.Fatalf("following said %v", err)
			}
			if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); err != nil {
				t.Fatal(err)
			}
			// Hold restarts a standby whose promotion was asked for.
			if err := a.member.enter(3, actionPromote); err != nil {
				t.Fatal(err)
			}
			a.agent().dies = at
			if h, err := a.member.Hold(ctx, 4); !errors.Is(err, errAgentEnded) && !h.Down {
				t.Fatalf("hold said %+v %v", h, err)
			}
			if held, err := a.member.Hold(ctx, 4); err != nil || held.Promoted || held.Down {
				t.Fatalf("held: %+v %v", held, err)
			}
			if err := a.member.Follow(ctx, 4, p.upstream(b, a), promo); err != nil {
				t.Fatal(err)
			}
			if err := p.check(b, a); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// A stopped server without the signal may be a primary: no step but its own
// promotion starts it.
func TestPglabNeverStartsAPrimary(t *testing.T) {
	p, a, _, ctx := labPair(t)
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	for what, f := range map[string]func(context.Context) error{
		"follow": func(ctx context.Context) error {
			return a.member.Follow(ctx, 2, p.upstream(p.nodes[1], a), Promotion{Timeline: 2, Ancestors: []Switch{{Timeline: 1}}})
		},
		"fence":   func(ctx context.Context) error { _, err := a.member.Fence(ctx, 2); return err },
		"promote": func(ctx context.Context) error { _, err := a.member.Promote(ctx, 2, Position{}, slotOf(a)); return err },
		"hold":    func(ctx context.Context) error { _, err := a.member.Hold(ctx, 2); return err },
	} {
		if err := within(ctx, time.Second, f); err == nil || a.running() {
			t.Fatalf("%s: %v, running %v", what, err, a.running())
		}
	}
	// Nor when the order is repeated, or another follows a refused hold.
	for i, f := range []func(context.Context) error{
		func(ctx context.Context) error { _, err := a.member.Hold(ctx, 3); return err },
		func(ctx context.Context) error { _, err := a.member.Hold(ctx, 3); return err },
		func(ctx context.Context) error { _, err := a.member.Promote(ctx, 4, Position{}, slotOf(a)); return err },
	} {
		if err := within(ctx, time.Second, f); err == nil || a.running() {
			t.Fatalf("step %d: %v, running %v", i, err, a.running())
		}
	}
}

// The server does not come back in time: an error, not a panic.
func TestPglabServerDoesNotComeBack(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	crashInPromotion(t, ctx, b, end, false)
	server := b.member.Server
	b.member.Server = deaf{b}
	if err := within(ctx, 3*time.Second, func(ctx context.Context) error {
		_, err := b.member.Promote(ctx, 2, end, slotOf(a))
		return err
	}); err == nil {
		t.Fatalf("the promotion said %v", err)
	}
	b.member.Server = server
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.writeConnection(noUpstream("current")); err != nil {
		t.Fatal(err)
	}
	for _, f := range []func(context.Context) error{a.Stop, a.Start} {
		if err := f(ctx); err != nil {
			t.Fatal(err)
		}
	}
	server, a.member.Server = a.member.Server, deaf{a}
	if err := within(ctx, 3*time.Second, func(ctx context.Context) error {
		return a.member.Follow(ctx, 2, p.upstream(b, a), promo)
	}); err == nil {
		t.Fatal("a server that is down follows")
	}
	a.member.Server = server
	if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
}

// deaf starts nothing and says it did.
type deaf struct{ *node }

func (deaf) Start(context.Context) error { return nil }

// The host crashes while the primary is being stopped, with a transaction of
// many subtransactions open: a standby without a primary would wait for its
// end for ever. The fence lets the server recover as a primary first.
func TestPglabFenceAcrossAnUncleanStop(t *testing.T) {
	p, a, b, ctx := labPair(t)
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('confirmed', 'a')`); err != nil {
		t.Fatal(err)
	}
	p.acked = []string{"confirmed"}
	c, err := a.answers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for _, sql := range []string{`BEGIN`, `DO $$ BEGIN FOR i IN 1..100 LOOP
		BEGIN INSERT INTO public.w VALUES ('s' || i, 'a'); EXCEPTION WHEN unique_violation THEN NULL; END; END LOOP; END $$`} {
		if err := c.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.exec(ctx, `CHECKPOINT`); err != nil {
		t.Fatal(err)
	}
	server := a.member.Server
	a.member.Server = &unclean{node: a}
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	a.member.Server = server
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

// unclean ends the server without a shutdown, once.
type unclean struct {
	*node
	done bool
}

func (u *unclean) Stop(ctx context.Context) error {
	if u.done {
		return u.node.Stop(ctx)
	}
	u.done = true
	u.down.Lock()
	defer u.down.Unlock()
	return u.stop(ctx, "immediate")
}

// A primary whose own promotion is unfinished is not fenced, and goes on.
func TestPglabFenceAfterACrashInThePromotion(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	crashInPromotion(t, ctx, b, end, true)
	if _, err := b.member.Fence(ctx, 3); !errors.Is(err, ErrUnfinished) {
		t.Fatalf("the fence said %v", err)
	}
	if err := b.exec(ctx, `INSERT INTO public.w VALUES ('after', 'b')`); err != nil {
		t.Fatal(err)
	}
	p.acked = []string{"between", "after"}
	promo, err := b.member.Promote(ctx, 4, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.Follow(ctx, 4, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Fence(ctx, 5); err != nil {
		t.Fatalf("after the second promotion: %v", err)
	}
}

// Follow proves the connection of today, also when it is asked again.
func TestPglabRepeatedFollow(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	follow := func(ctx context.Context) error { return a.member.Follow(ctx, 2, p.upstream(b, a), promo) }
	for range 2 {
		if err := follow(ctx); err != nil {
			t.Fatal(err)
		}
	}
	// The link is silent, and nobody has noticed yet.
	b.link.set(false, true)
	if v, err := a.one(ctx, `SELECT status AS v FROM pg_stat_wal_receiver`); err != nil || v != "streaming" {
		t.Fatalf("the lab's connection is %q, %v", v, err)
	}
	if err := within(ctx, 3*time.Second, follow); err == nil {
		t.Fatal("a silent connection was reported as following")
	}
	b.link.set(true, false)
	b.link.set(false, false)
	if err := follow(ctx); err != nil {
		t.Fatal(err)
	}
	// The WAL it needs is gone.
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if err := b.exec(ctx, `SELECT pg_drop_replication_slot('`+slotOf(a)+`')`); err != nil {
		t.Fatal(err)
	}
	for range 4 {
		for _, sql := range []string{`INSERT INTO public.w SELECT gen_random_uuid(), 'b' FROM generate_series(1, 1000)`, `SELECT pg_switch_wal()`, `CHECKPOINT`} {
			if err := b.exec(ctx, sql); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := b.member.EnsureSlot(ctx, 2, slotOf(a)); err != nil {
		t.Fatal(err)
	}
	for i := range 5 {
		if err := within(ctx, 3*time.Second, follow); err == nil {
			t.Fatalf("attempt %d: a standby without its WAL was reported as following", i)
		}
	}
}

// A server that does not read ExponetDB's file, or was started with another
// connection, is refused while it is still the primary.
func TestPglabConnectionFileNotRead(t *testing.T) {
	_, a, _, ctx := labPair(t)
	name := a.dir + "/data/postgresql.conf"
	content, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	without := strings.Replace(string(content), "include_if_exists", "#include_if_exists", 1)
	if without == string(content) {
		t.Fatal("the lab's configuration has no include line")
	}
	if err := os.WriteFile(name, []byte(without), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := a.member.Fence(ctx, 2); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("the fence said %v", err)
	}
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('1', 'a')`); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, content, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if out, err := a.run(ctx, "pg_ctl", "start", "-w", "-s", "-D", a.dir+"/data", "-l", a.dir+"/server.log", "-o", "-c primary_slot_name=other"); err != nil {
		t.Fatal(err, out)
	}
	if _, err := a.member.Fence(ctx, 2); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("the fence said %v", err)
	}
	if err := a.exec(ctx, `INSERT INTO public.w VALUES ('2', 'a')`); err != nil {
		t.Fatal(err)
	}
}

// A fence that was cut short is repeated against today's configuration.
func TestPglabRepeatedFenceChecksAgain(t *testing.T) {
	_, a, _, ctx := labPair(t)
	auto := func(content string) {
		t.Helper()
		if err := os.WriteFile(a.dir+"/data/postgresql.auto.conf", []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	a.agent().dies = "stop"
	if _, err := a.member.Fence(ctx, 2); !errors.Is(err, errAgentEnded) {
		t.Fatalf("the fence said %v", err)
	}
	if err := a.comesUp(ctx); err != nil {
		t.Fatal(err)
	}
	auto("recovery_target_xid = '900'\n")
	if _, err := a.member.Fence(ctx, 2); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("the fence of a running primary said %v", err)
	}
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if end, err := a.member.Fence(ctx, 2); !errors.Is(err, ErrConfiguration) {
		t.Fatalf("the fence of a stopped primary said %+v %v", end, err)
	}
}

// Following is cut short after the server took over the new timeline, and the
// server crashes: its control file still names the timeline it came from.
func TestPglabFollowsAfterACrashOnTheNewTimeline(t *testing.T) {
	p, a, b, ctx := labPair(t)
	// b was released and is the primary on timeline 3. a is on timeline 1: it
	// never followed timeline 2, and follows all the same.
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.member.Promote(ctx, 2, end, slotOf(a)); err != nil {
		t.Fatal(err)
	}
	if end, err = b.member.Fence(ctx, 3); err != nil {
		t.Fatal(err)
	}
	promo, err := b.member.Promote(ctx, 4, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.member.Follow(ctx, 4, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := a.member.writeConnection(noUpstream("latest")); err != nil {
		t.Fatal(err)
	}
	if err := a.crash(ctx); err != nil {
		t.Fatal(err)
	}
	s, err := a.member.standing(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	st, err := a.state(ctx)
	if err != nil || st.Timeline != 1 {
		t.Fatalf("the lab's standby names its timeline: %+v %v", st, err)
	}
	if err := a.member.Follow(ctx, 4, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
}

// The lab waits for a server that is starting, and for nothing else: what a server
// refuses is seen at once.
func TestPglabWaitsOnlyForAStart(t *testing.T) {
	_, a, _, ctx := labPair(t)
	hba := a.dir + "/hba.conf"
	content, err := os.ReadFile(hba)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(os.WriteFile(hba, []byte("local all all reject\n"), 0o644), a.Stop(ctx)); err != nil {
		t.Fatal(err)
	}
	started := make(chan error, 1)
	time.AfterFunc(time.Second, func() { started <- a.Start(ctx) })
	refused := func() {
		t.Helper()
		var said *pgwire.Error
		if err := a.exec(ctx, `SELECT 1`); !errors.As(err, &said) || said.Code != "28000" {
			t.Fatalf("a server that refuses everybody: %v", err)
		}
	}
	refused()
	if err := <-started; err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	refused()
	if took := time.Since(began); took > answerWait/3 {
		t.Fatalf("the refusal took %s", took)
	}
	if err := errors.Join(os.WriteFile(hba, content, 0o644), a.Stop(ctx), a.comesUp(ctx)); err != nil {
		t.Fatal(err)
	}
	if v, err := a.one(ctx, `SELECT 'here' AS v`); err != nil || v != "here" {
		t.Fatalf("%q %v", v, err)
	}
}
