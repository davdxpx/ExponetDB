package agent

import (
	"context"
	"errors"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testgateway"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// changing is a capability with an effect that the test holds at two places:
// before it touches the host, and in the middle of the change.
type changing struct {
	before, during chan struct{} // closed: goes on
	at             chan string
	changed        chan struct{} // closed once the change is complete
}

func newChanging() *changing {
	return &changing{before: make(chan struct{}), during: make(chan struct{}), at: make(chan string, 2), changed: make(chan struct{})}
}

func (*changing) Key() string                     { return countedCap }
func (*changing) EffectStep() string              { return "write" }
func (*changing) Precondition(canon.Object) error { return nil }
func (c *changing) Run(ctx context.Context, _ *verify.Job, run *Run) (canon.Object, error) {
	c.at <- "before"
	<-c.before
	if err := run.BeginEffect(); err != nil {
		return nil, err
	}
	c.at <- "during"
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.during:
	}
	if err := run.Step("write", "succeeded", nil); err != nil {
		return nil, err
	}
	close(c.changed)
	return nil, errors.New("the stand-in reports no result")
}

func (c *changing) reached(t *testing.T, want string) {
	t.Helper()
	select {
	case at := <-c.at:
		if at != want {
			t.Fatalf("reached %q, want %q", at, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("never reached %q", want)
	}
}

// stopping stops the agent in the background and says how long it took.
func stopping(stop func()) <-chan time.Duration {
	took := make(chan time.Duration, 1)
	go func() {
		since := time.Now()
		stop()
		took <- time.Since(since)
	}()
	// The stop has to reach the agent before the test lets the job go on.
	time.Sleep(200 * time.Millisecond)
	return took
}

func ended(t *testing.T, took <-chan time.Duration, within time.Duration) {
	t.Helper()
	select {
	case d := <-took:
		if d > within {
			t.Fatalf("the stop took %v, want at most %v", d, within)
		}
	case <-time.After(within + 10*time.Second):
		t.Fatal("the agent does not stop")
	}
}

func stepsOf(c testgateway.Completion) string {
	out := ""
	for _, s := range c.Request.Steps {
		out += s.Name + ":" + s.State + " "
	}
	return out
}

func TestAStopLetsABegunChangeEndAndReportsIt(t *testing.T) {
	e := enrolled(t)
	c := newChanging()
	_, stop := e.launch(nil, c)
	e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
	c.reached(t, "before")
	close(c.before)
	c.reached(t, "during")
	took := stopping(stop)
	select {
	case <-took:
		t.Fatal("the agent stopped in the middle of the change")
	default:
	}
	close(c.during)
	ended(t, took, 5*time.Second)
	select {
	case <-c.changed:
	default:
		t.Fatal("the change was cut off")
	}
	// Reported before the agent was gone: no other one runs.
	if n := e.gw.Received(job1); n != 1 {
		t.Fatalf("%d reports", n)
	}
	got := e.gw.WaitCompletion(t, job1, time.Second)
	if steps := stepsOf(got); steps != "write:running write:succeeded " || !got.NR1Valid {
		t.Fatalf("steps %q", steps)
	}
}

func TestAStopKeepsAJobFromBeginningItsChange(t *testing.T) {
	e := enrolled(t)
	c := newChanging()
	_, stop := e.launch(nil, c)
	e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
	c.reached(t, "before")
	took := stopping(stop)
	close(c.before)
	ended(t, took, 5*time.Second)
	got := e.gw.WaitCompletion(t, job1, time.Second)
	if got.Request.Outcome != "failed" || len(got.Request.Steps) != 0 || got.Request.OutputExcerpt == nil ||
		*got.Request.OutputExcerpt != "interrupted: the agent stopped: "+errStopped.Error() {
		t.Fatalf("%+v", got.Request)
	}
	select {
	case <-c.changed:
		t.Fatal("the change ran")
	default:
	}
}

// A change that does not end, and a gateway that takes the report and never
// answers: the stop ends in time, and the next agent sends the same statement,
// which says that the change began.
func TestAStopEndsInTimeAndTheReportIsNotLost(t *testing.T) {
	e := enrolled(t)
	c := newChanging()
	o := e.options(nil, c)
	o.StopLimit = 500 * time.Millisecond
	_, stop := e.launchWith(o)
	e.gw.Silence(true)
	e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
	c.reached(t, "before")
	close(c.before)
	c.reached(t, "during")
	ended(t, stopping(stop), o.StopLimit+stopDeliveryLimit+2*time.Second)
	if n := e.gw.Received(job1); n != 0 {
		t.Fatalf("%d reports were answered", n)
	}
	e.gw.Silence(false)
	e.launch(nil)
	got := e.gw.WaitCompletion(t, job1, 10*time.Second)
	if steps := stepsOf(got); got.Request.Outcome != "failed" || steps != "write:running " || !got.NR1Valid ||
		got.Request.OutputExcerpt == nil || !strings.HasPrefix(*got.Request.OutputExcerpt, "interrupted: the agent stopped: ") {
		t.Fatalf("%q: %+v", steps, got.Request)
	}
}

// Stops around the beginning of the change: either it never began, or it
// ended. It is never cut off.
func TestAStopNeverCutsAChangeOff(t *testing.T) {
	seen := map[bool]int{}
	for i := range 20 {
		e := enrolled(t)
		c := newChanging()
		close(c.during)
		_, stop := e.launch(nil, c)
		e.gw.Enqueue(e.job(job1, nonce(byte(i)), "postgres.status", statusArgs()))
		c.reached(t, "before")
		stopped := make(chan struct{})
		go func() { defer close(stopped); stop() }()
		// The first rounds begin the change at once, the last ones long after the stop.
		time.Sleep(time.Duration(i*i) * 50 * time.Microsecond)
		close(c.before)
		<-stopped
		changed := false
		select {
		case <-c.changed:
			changed = true
		default:
		}
		seen[changed]++
		got := e.gw.WaitCompletion(t, job1, 5*time.Second)
		if steps := stepsOf(got); changed && steps != "write:running write:succeeded " || !changed && steps != "" {
			t.Fatalf("changed %v, steps %q", changed, steps)
		}
	}
	if seen[false] == 0 {
		t.Fatalf("no stop came before a change: %v", seen)
	}
}

// The stop comes after the start of the job was acknowledged and before the
// capability runs: the change does not begin, however fast it is.
func TestAStoppedAgentBeginsNoChange(t *testing.T) {
	e := enrolled(t)
	a, stop := e.launch(nil)
	stop()
	for range 200 {
		ctx, cancel := context.WithCancel(context.Background())
		run := a.newRun(ctx, &verify.Job{JobID: job1}, newChanging())
		cancel()
		if err := run.BeginEffect(); !errors.Is(err, errStopped) || run.EffectPassed() || len(run.Steps()) != 0 {
			t.Fatalf("%v, steps %+v", err, run.Steps())
		}
	}
}

func TestAStopFitsIntoTheTimeSystemdGives(t *testing.T) {
	unit, err := os.ReadFile("../../packaging/systemd/exponetdb-node.service")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^TimeoutStopSec=(\d+)s$`).FindSubmatch(unit)
	if m == nil {
		t.Fatal("the unit names no TimeoutStopSec in seconds")
	}
	seconds, _ := strconv.Atoi(string(m[1]))
	if spare := time.Duration(seconds)*time.Second - stopRunLimit - UndoLimit - stopDeliveryLimit; spare < 2*time.Second {
		t.Fatalf("only %v are left before systemd kills the agent", spare)
	}
}

// A job that fails for its own reason while the agent stops says that reason:
// the Control Plane reads it at the beginning of the excerpt.
func TestAStopDoesNotHideWhyAJobWasRefused(t *testing.T) {
	stopped := "interrupted: the agent stopped: "
	for _, c := range []struct {
		err  error
		want string
	}{
		{errors.New("precondition_failed: changed since the plan"), "precondition_failed: changed since the plan"},
		{errors.New("start_refused (not_configured): no storage"), "start_refused (not_configured): no storage"},
		{&helperproto.ErrorBody{Code: helperproto.CodeNotConfigured, Message: "no storage"}, "helper refused (not_configured): no storage"},
		{errors.New("helper unavailable\ni/o timeout"), stopped + "helper unavailable"},
		{context.Canceled, stopped + "context canceled"},
	} {
		e := enrolled(t)
		failing := &failsOnStop{at: make(chan struct{}), err: c.err}
		_, stop := e.launch(nil, failing)
		e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
		<-failing.at
		stop()
		got := e.gw.WaitCompletion(t, job1, 5*time.Second)
		if x := got.Request.OutputExcerpt; x == nil || !strings.HasPrefix(*x, c.want) {
			t.Fatalf("%v: %+v", c.err, got.Request)
		}
	}
}

// failsOnStop fails with err once the agent is asked to stop.
type failsOnStop struct {
	at  chan struct{}
	err error
}

func (*failsOnStop) Key() string                     { return countedCap }
func (*failsOnStop) EffectStep() string              { return "write" }
func (*failsOnStop) Precondition(canon.Object) error { return nil }
func (c *failsOnStop) Run(ctx context.Context, _ *verify.Job, _ *Run) (canon.Object, error) {
	close(c.at)
	<-ctx.Done()
	return nil, c.err
}

// The stop comes while the report is on its way and cuts it off: it is sent
// again before the agent is gone.
func TestAReportCutOffByTheStopIsSentAgain(t *testing.T) {
	e := enrolled(t)
	c := newChanging()
	close(c.before)
	close(c.during)
	_, stop := e.launch(nil, c)
	e.gw.Silence(true)
	e.gw.Enqueue(e.job(job1, nonce(1), "postgres.status", statusArgs()))
	e.gw.WaitSilenced(t, 1)
	e.gw.Silence(false)
	stop()
	if n := e.gw.Received(job1); n != 1 {
		t.Fatalf("%d reports", n)
	}
}
