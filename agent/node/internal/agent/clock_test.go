package agent

import (
	"os"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/enroll"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// The clock of the host is two days ahead: the certificate counts as due, and
// so does every new one. Each renewal is a write and an audit event on the
// control plane, so the agent renews once and goes on working.
func TestAClockDaysAheadRenewsOnceNotAtEveryTurn(t *testing.T) {
	e := enrolled(t)
	clk := &movingClock{t: e.clk.T.Add(49 * time.Hour)}
	a, stop := e.startWith(clk)
	defer stop()
	waitFor(t, "a renewal", func() bool { return e.gw.Renewals() > 0 })
	beats := e.gw.Heartbeats()
	time.Sleep(3500 * time.Millisecond) // more than three turns
	if n := e.gw.Renewals(); n != 1 {
		t.Fatalf("%d renewals", n)
	}
	if e.gw.Heartbeats() <= beats {
		t.Fatal("the agent does not report any more")
	}
	// A job is refused while the clock is wrong, and runs once it is right.
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job1, 5*time.Second); *c.Request.RejectionReason != verify.Expired {
		t.Fatalf("%+v", c.Request)
	}
	clk.Set(e.clk.T)
	e.gw.Enqueue(e.job(job2, nonce(2), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job2, 5*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
	a.mu.Lock()
	id := a.id
	a.mu.Unlock()
	if due, err := enroll.DueForRenewal(id, clk.Now()); due || err != nil {
		t.Fatalf("due %v, %v", due, err)
	}
}

// Four days ahead even the new certificate counts as expired: the agent keeps
// the old one, tries again at growing intervals and recovers with the clock.
func TestARenewalThatFailsIsNotRepeatedAtEveryTurn(t *testing.T) {
	e := enrolled(t)
	clk := &movingClock{t: e.clk.T.Add(4 * 24 * time.Hour)}
	a, stop := e.startWith(clk)
	defer stop()
	before := a.id.CertificateExpiresAt
	waitFor(t, "a renewal", func() bool { return e.gw.Renewals() > 0 })
	time.Sleep(3500 * time.Millisecond)
	if n := e.gw.Renewals(); n != 1 {
		t.Fatalf("%d renewals", n)
	}
	a.mu.Lock()
	kept := a.id.CertificateExpiresAt
	a.mu.Unlock()
	if kept != before {
		t.Fatal("a certificate the agent refuses was taken over")
	}
	clk.Set(e.clk.T)
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job1, 5*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
}

// A certificate that cannot be stored is not used: the agent goes on with the
// old one, does its jobs, and does not ask for another at every turn.
func TestARenewalThatCannotBeStoredIsSpacedToo(t *testing.T) {
	e := enrolled(t)
	clk := &movingClock{t: e.clk.T}
	identity := e.store.Path(state.IdentityDir)
	aside := identity + ".aside"
	a, stop := e.startWith(clk)
	defer stop()
	waitFor(t, "the first heartbeat", func() bool { return e.gw.Heartbeats() > 0 })
	if err := os.Rename(identity, aside); err != nil {
		t.Fatal(err)
	}
	clk.Set(e.clk.T.Add(49 * time.Hour))
	waitFor(t, "a renewal", func() bool { return e.gw.Renewals() > 0 })
	clk.Set(e.clk.T)
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job1, 5*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
	clk.Set(e.clk.T.Add(49 * time.Hour))
	time.Sleep(3 * time.Second)
	if n, h := e.gw.Renewals(), len(e.gw.Hellos()); n != 1 || h != 1 {
		t.Fatalf("%d renewals, %d hellos", n, h)
	}
	a.mu.Lock()
	kept := a.id.TLSSeed
	a.mu.Unlock()
	if err := os.Rename(aside, identity); err != nil {
		t.Fatal(err)
	}
	if stored, err := e.store.LoadIdentity(); err != nil || stored.TLSSeed != kept {
		t.Fatalf("the agent uses a certificate it did not store: %v", err)
	}
}

func TestTheRestAfterARenewalFitsTheCertificate(t *testing.T) {
	for left, want := range map[time.Duration]time.Duration{
		72 * time.Hour: time.Hour, 23 * time.Hour: time.Hour, 30 * time.Minute: 10 * time.Minute, time.Minute: time.Minute,
	} {
		if got := renewalRest(left); got != want {
			t.Errorf("%v left: rest %v, want %v", left, got, want)
		}
	}
}

// With real certificates: seen by a clock that is far ahead the gateway's
// certificate has expired, by one that is behind it is not valid yet. The
// agent does not talk to such a gateway, stays alive, and comes back by
// itself once the clock is right.
func TestAClockThatBreaksTheConnectionHealsByItself(t *testing.T) {
	for _, c := range []struct {
		name   string
		issued time.Duration
	}{
		{"far ahead", -91 * 24 * time.Hour},
		{"behind", 24 * time.Hour},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := enrolled(t)
			e.start()
			waitFor(t, "the first heartbeat", func() bool { return e.gw.Heartbeats() > 0 })
			e.gw.Present(e.clk.T.Add(c.issued))
			time.Sleep(300 * time.Millisecond)
			beats, hellos := e.gw.Heartbeats(), len(e.gw.Hellos())
			e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
			time.Sleep(3 * time.Second)
			if e.gw.Heartbeats() != beats || len(e.gw.Hellos()) != hellos || len(e.gw.Starts()) != 0 {
				t.Fatal("the agent talked to a gateway whose certificate is not valid now")
			}
			e.gw.Present(e.clk.T)
			if c := e.gw.WaitCompletion(t, job1, 20*time.Second); c.Request.Outcome != "succeeded" {
				t.Fatalf("%+v", c.Request)
			}
		})
	}
}
