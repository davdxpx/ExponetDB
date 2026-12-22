//go:build pglab

package replica

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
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

// crashInPromotion makes everything a crash inside the promotion leaves: the
// step begun, the signal gone, a segment of the next timeline, with or without
// its history. The server then runs as a primary and confirms a write.
func crashInPromotion(t *testing.T, ctx context.Context, n *node, end Position, history bool) {
	t.Helper()
	for {
		s, err := n.member.Inspect(ctx)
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
		if err := os.WriteFile(data+"pg_wal/"+name, content, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(data+"pg_wal/"+name, int(n.cred.Uid), int(n.cred.Gid)); err != nil {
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
	c, err := n.member.ready(ctx)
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
	name := a.dir + "/data/pg_wal/00000002.history"
	if err := os.WriteFile(name, []byte("1\t"+end.LSN.String()+"\tno recovery target specified\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(name, int(a.cred.Uid), int(a.cred.Gid)); err != nil {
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
	for _, asked := range []bool{false, true} {
		t.Run(fmt.Sprintf("promotion_asked_%v", asked), func(t *testing.T) {
			p, a, b, ctx := labPair(t)
			if _, err := a.member.Fence(ctx, 2); err != nil {
				t.Fatal(err)
			}
			if asked {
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
			if err := os.WriteFile(name, append(conf, "nonsense\n"...), 0o644); err != nil {
				t.Fatal(err)
			}
			held, err := b.member.Hold(ctx, 3)
			if err != nil || !held.Down || held.Promoted {
				t.Fatalf("held: %+v %v", held, err)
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

// A standby that has to be built again takes its place in the pair.
func TestPglabRebuiltStandbyFollows(t *testing.T) {
	p, a, b, ctx := labPair(t)
	end, err := a.member.Fence(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	promo, err := b.member.Promote(ctx, 2, end, slotOf(a))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.rebuild(ctx, b); err != nil {
		t.Fatal(err)
	}
	if err := a.member.Follow(ctx, 2, p.upstream(b, a), promo); err != nil {
		t.Fatal(err)
	}
	if err := p.check(b, a); err != nil {
		t.Fatal(err)
	}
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
	c, err := a.connect(ctx)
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
	if err := a.Start(ctx); err != nil {
		t.Fatal(err)
	}
	c, err := a.member.ready(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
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
	st, err := a.member.Inspect(ctx)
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
