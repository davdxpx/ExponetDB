package helper

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/helperclient"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
)

// listening is the socket as systemd holds it while no helper runs: callers
// connect and wait. serve starts the helper on it; stop ends it, once what it
// took is done.
func listening(t *testing.T, e *env) (path string, serve func() (stop func())) {
	t.Helper()
	path = filepath.Join(t.TempDir(), "helper.sock")
	l, err := Listen(path, os.Getegid(), os.Geteuid())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	return path, func() func() {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); _ = (&Server{Helper: e.h, AgentUID: os.Geteuid()}).Serve(ctx, l) }()
		stop := func() { cancel(); <-done }
		t.Cleanup(stop)
		return stop
	}
}

func ask(t *testing.T, path string, req []byte) net.Conn {
	t.Helper()
	c, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if err := helperproto.WriteFrame(c, req); err != nil {
		t.Fatal(err)
	}
	return c
}

// A request that waited on the socket until the helper started, and its agent
// did not.
func TestARequestOutlivesNoAgent(t *testing.T) {
	e := newEnv(t)
	path, serve := listening(t, e)
	req, _ := json.Marshal(Request{V: Version, Op: OpServiceRestart, Job: e.job("postgres.restart", restartArgs())})
	_ = ask(t, path, req).Close()
	stop := serve()
	// Connections are taken in turn: once this one was, the request was too.
	if err := (&helperclient.Client{Socket: path}).Ready(context.Background()); err != nil {
		t.Fatal(err)
	}
	stop()
	if len(e.runner.calls) != 0 {
		t.Fatalf("a restart nobody waits for: %v", e.runner.calls)
	}
}

// An agent that goes away in the middle of a change does not stop it halfway.
func TestAChangeEndsWithoutItsAgent(t *testing.T) {
	e := newEnv(t)
	path, serve := listening(t, e)
	req, _ := json.Marshal(Request{V: Version, Op: OpServiceRestart, Job: e.job("postgres.restart", restartArgs())})
	c := ask(t, path, req)
	performed := make(chan struct{})
	e.h.Boundary = func(_, point string) {
		switch point {
		case "admitted":
			_ = c.Close()
		case "performed":
			close(performed)
		}
	}
	serve()
	select {
	case <-performed:
	case <-time.After(10 * time.Second):
		t.Fatal("the change did not end")
	}
}

func TestReadyWaitsUntilTheHelperRuns(t *testing.T) {
	e := newEnv(t)
	path, serve := listening(t, e)
	client := &helperclient.Client{Socket: path}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := client.Ready(ctx); err == nil {
		t.Fatal("ready without a helper")
	}
	serve()
	if err := client.Ready(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := (&helperclient.Client{Socket: path + ".missing"}).Ready(context.Background()); err == nil {
		t.Fatal("ready without a socket")
	}
}
