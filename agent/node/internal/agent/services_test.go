package agent

import (
	"context"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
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
