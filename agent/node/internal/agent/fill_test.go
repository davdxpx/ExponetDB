package agent

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
)

func beating(t *testing.T, e *env) *Agent {
	t.Helper()
	a, err := New(Options{
		Config: e.cfg, Store: e.store, Version: "1.0.0", Clock: e.clk, Host: fakeHost{}, Schema: e.v,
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
	return a
}

func TestHeartbeatsSayHowFullTheJournalIs(t *testing.T) {
	t.Cleanup(journal.LimitForTest(1 << 20))
	e := enrolled(t)
	a := beating(t, e)
	// The compaction of the first session is over once a job ran.
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.diagnostics", noArgs()))
	e.gw.WaitCompletion(t, job1, 10*time.Second)
	waitFor(t, "a fill level", func() bool { return e.gw.LastHeartbeat().Agent.Journal != nil })
	before := e.gw.LastHeartbeat().Agent.Journal
	if before.LimitBytes != 1<<20 {
		t.Fatalf("%+v", before)
	}
	e.gw.Enqueue(e.job(job2, nonce(2), "agent.diagnostics", noArgs()))
	e.gw.WaitCompletion(t, job2, 10*time.Second)
	waitFor(t, "a fuller journal", func() bool {
		now := e.gw.LastHeartbeat().Agent.Journal
		return now != nil && now.UsedBytes > before.UsedBytes
	})
	a.breakJournal(journal.ErrCorrupt)
	waitFor(t, "no fill level of an unusable journal", func() bool { return e.gw.LastHeartbeat().Agent.Journal == nil })
}

// An ExponetDB older than the fill level refuses the whole heartbeat. The node
// must not read offline because of it: the agent sends the same one without,
// asks no more in this session and notes no error.
func TestAnOlderExponetDBGetsHeartbeatsWithoutTheFillLevel(t *testing.T) {
	e := enrolled(t)
	e.gw.NoJournalFill = true
	beating(t, e)
	waitFor(t, "heartbeats after the refusal", func() bool { return e.gw.Heartbeats() > 5 })
	if n := e.gw.RefusedFill(); n != 1 {
		t.Fatalf("%d refused heartbeats, want 1 in a session", n)
	}
	last := e.gw.LastHeartbeat().Agent
	if last.Journal != nil || strings.Contains(strings.Join(last.LastErrors, " "), "VALIDATION_FAILED") {
		t.Fatalf("%+v", last)
	}
}
