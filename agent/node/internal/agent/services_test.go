package agent

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testdisk"
)

// An instance that stops while the session goes on is in the next heartbeat;
// the list of the hello is as old as the session.
func TestEveryHeartbeatCarriesTheStateOfTheInstances(t *testing.T) {
	e := enrolled(t)
	var state atomic.Value
	state.Store("running")
	a, err := New(Options{
		Config: e.cfg, Store: e.store, Version: "1.0.0", Clock: e.clk, Host: fakeHost{}, Schema: e.v,
		Logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimWait: 1, HeartbeatInterval: 20 * time.Millisecond, Dial: e.gw.URL(),
		Services: func(context.Context) []protocol.HeartbeatRequestCluster {
			return []protocol.HeartbeatRequestCluster{{LocalName: "17/main", ServiceState: state.Load().(string)}}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = a.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })

	for _, want := range []string{"running", "stopped", "running"} {
		state.Store(want)
		deadline := time.Now().Add(10 * time.Second)
		for {
			c := e.gw.LastHeartbeat().Clusters
			if len(c) == 1 && c[0].LocalName == "17/main" && c[0].ServiceState == want {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("no heartbeat says %s: %+v", want, c)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if n := len(e.gw.Hellos()); n != 1 {
		t.Fatalf("%d sessions, want one", n)
	}
}

// A node that is enrolled and not bound yet may not claim, and the refusal ends
// its session. The first heartbeat still arrives: without it the node would be
// bound and read offline until the agent's next session. It does not wait for a
// PostgreSQL that hangs, and says "unknown" of it.
func TestARefusedClaimDoesNotCutTheFirstHeartbeatOff(t *testing.T) {
	e := enrolled(t)
	e.gw.RefuseClaims(true)
	a, err := New(Options{
		Config: e.cfg, Store: e.store, Version: "1.0.0", Clock: e.clk, Host: fakeHost{}, Schema: e.v,
		Logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimWait: 1, HeartbeatInterval: time.Minute, Dial: e.gw.URL(),
		Services: func(ctx context.Context) []protocol.HeartbeatRequestCluster {
			<-ctx.Done()
			return []protocol.HeartbeatRequestCluster{{LocalName: "17/main", ServiceState: "unknown"}}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = a.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })

	waitFor(t, "a second session", func() bool { return len(e.gw.Hellos()) > 1 })
	if n := e.gw.Heartbeats(); n == 0 {
		t.Fatal("the first session ended without a heartbeat")
	}
	if c := e.gw.LastHeartbeat().Clusters; len(c) != 1 || c[0].ServiceState != "unknown" {
		t.Fatalf("%+v", c)
	}
	e.gw.RefuseClaims(false)
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job1, 10*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
}

// hangingHost has a mount that hangs: statfs never returns.
type hangingHost struct {
	fakeHost
	released chan struct{}
}

func (h hangingHost) Metrics([]string) (protocol.HeartbeatRequestHost, error) {
	<-h.released
	return protocol.HeartbeatRequestHost{}, os.ErrClosed
}

// A mount that hangs costs the heartbeats, not the sessions: the agent still
// connects again and does its jobs.
func TestAMountThatHangsDoesNotHoldTheAgent(t *testing.T) {
	e := enrolled(t)
	e.gw.RefuseClaims(true)
	host := hangingHost{released: make(chan struct{})}
	t.Cleanup(func() { close(host.released) })
	a, err := New(Options{
		Config: e.cfg, Store: e.store, Version: "1.0.0", Clock: e.clk, Host: host, Schema: e.v,
		Logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimWait: 1, HeartbeatInterval: time.Minute, Dial: e.gw.URL(),
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = a.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })

	for deadline := time.Now().Add(20 * time.Second); len(e.gw.Hellos()) < 2; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no second session")
		}
	}
	e.gw.RefuseClaims(false)
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	if c := e.gw.WaitCompletion(t, job1, 20*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
}

// Two heartbeats right after each other: the share of the CPU stays the one of
// the last full second, not the noise of a few ticks.
func TestTheCPUShareNeedsASecondOfTicks(t *testing.T) {
	l := &Linux{Root: t.TempDir()}
	if err := os.MkdirAll(filepath.Join(l.Root, "proc"), 0o755); err != nil {
		t.Fatal(err)
	}
	second := 100 * runtime.NumCPU()
	for _, step := range []struct {
		busy, idle int
		want       float64
	}{
		{second, second, 0},
		{second + second/4, second + 3*second/4, 25},
		{second + second/4 + 1, second + 3*second/4, 25}, // one tick later
		{second + second/4 + second, second + 3*second/4, 100},
	} {
		stat := fmt.Sprintf("cpu  %d 0 0 %d 0 0 0 0 0 0\n", step.busy, step.idle)
		if err := os.WriteFile(filepath.Join(l.Root, "proc", "stat"), []byte(stat), 0o600); err != nil {
			t.Fatal(err)
		}
		h, err := l.Metrics(nil)
		if err != nil || h.CPUPercent != step.want {
			t.Fatalf("%+v: %v, %v", step, h.CPUPercent, err)
		}
	}
}

// A mount that hangs costs its own numbers and nothing else: the heartbeats go
// on with the other mounts and name it once among the last errors.
func TestTheHeartbeatGoesOnWithoutAMountThatHangs(t *testing.T) {
	hangs, _ := testdisk.Hanging(t)
	e := enrolled(t)
	e.cfg.Instances = []config.Instance{{LocalName: "17/main", DataDirectory: hangs}}
	a, err := New(Options{
		Config: e.cfg, Store: e.store, Version: "1.0.0", Clock: e.clk, Host: &Linux{}, Schema: e.v,
		Logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimWait: 1, HeartbeatInterval: 20 * time.Millisecond, Dial: e.gw.URL(),
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = a.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })

	for deadline := time.Now().Add(20 * time.Second); e.gw.Heartbeats() < 3; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d heartbeats", e.gw.Heartbeats())
		}
	}
	beat := e.gw.LastHeartbeat()
	if len(beat.Host.Mounts) != 2 || beat.Host.Mounts[0].Path != "/" {
		t.Fatalf("%+v", beat.Host.Mounts)
	}
	named := 0
	for _, line := range beat.Agent.LastErrors {
		if strings.Contains(line, hangs) {
			named++
		}
	}
	if named != 1 {
		t.Fatalf("%q", beat.Agent.LastErrors)
	}
}

func TestAnUnreadMountIsNamedWhenThatBegins(t *testing.T) {
	a := &Agent{}
	read := func(paths ...string) (out []protocol.HeartbeatRequestHostMount) {
		for _, p := range paths {
			out = append(out, protocol.HeartbeatRequestHostMount{Path: p})
		}
		return out
	}
	asked := []string{"/", "/data"}
	for i, step := range []struct {
		got   []protocol.HeartbeatRequestHostMount
		named int
	}{
		{read("/", "/data"), 0},
		{read("/"), 1},
		{read("/"), 1},
		{read("/", "/data"), 1},
		{read("/"), 2},
	} {
		a.noteUnread(asked, step.got)
		if errs := a.lastErrors(); len(errs) != step.named {
			t.Fatalf("step %d: %q", i, errs)
		}
	}
}
