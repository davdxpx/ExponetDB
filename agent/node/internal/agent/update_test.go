package agent

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testgateway"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testrelease"
)

// updateHelper is a stand-in for the root helper: it notes what the agent
// delivered when it was called.
type updateHelper struct {
	dir       string
	mu        sync.Mutex
	ops       []string
	delivered map[string]string
	err       error
	away      bool
}

func (h *updateHelper) Ready(context.Context) error {
	if h.away {
		return errors.New("helper unavailable")
	}
	return nil
}

func (h *updateHelper) Call(_ context.Context, op string, _ canon.Object) (canon.Object, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.ops = append(h.ops, op)
	switch op {
	case helperproto.OpUpdateStart:
		h.delivered = map[string]string{}
		entries, _ := os.ReadDir(h.dir)
		for _, e := range entries {
			data, _ := os.ReadFile(filepath.Join(h.dir, e.Name()))
			h.delivered[e.Name()] = string(data)
		}
		return canon.Object{{Name: "updateId", Value: canon.String(job1)},
			{Name: "fromVersion", Value: canon.String("1.0.0")}, {Name: "toVersion", Value: canon.String("1.1.0")}}, h.err
	case helperproto.OpUpdateConfirm:
		return canon.Object{{Name: "updateId", Value: canon.String(job1)}, {Name: "version", Value: canon.String("1.0.0")}}, h.err
	case helperproto.OpUpdateStatus:
		return canon.Object{{Name: "helperVersion", Value: canon.String("1.0.0")}, {Name: "update", Value: canon.Null{}}}, h.err
	}
	return nil, errors.New("not an operation of this test: " + op)
}

func (h *updateHelper) called() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.ops...)
}

// updatable is an agent that offers the update, and a release with one file
// of three pieces.
func updatable(t *testing.T) (*env, *updateHelper, testrelease.Release) {
	e := enrolled(t)
	e.releaseKeys = testrelease.Keys()
	h := &updateHelper{dir: e.store.Path(helperproto.PackageDirectory)}
	e.helper = h
	r, err := testrelease.New("1.1.0", agentupdate.Layout, map[string][]byte{
		"doc/large.md": []byte(strings.Repeat("large file ", 100_000)), "doc/empty.md": {}})
	if err != nil {
		t.Fatal(err)
	}
	return e, h, r
}

// serve answers like the gateway does (packages/nodes gateway.ts).
func serve(r testrelease.Release) func(protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
	return func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
		data, ok := r.Files[strings.TrimPrefix(req.Digest, "sha256:")]
		switch req.Part {
		case "manifest":
			data, ok = r.Manifest, req.Digest == r.Digest()
		case "signature":
			data, ok = r.Signature, req.Digest == r.Digest()
		}
		if !ok || req.Offset > int64(len(data)) {
			return nil, 0, &testgateway.Refused{Status: 404, Code: "NOT_FOUND"}
		}
		end := min(req.Offset+pieceBytes, int64(len(data)))
		return data[req.Offset:end], int64(len(data)), nil
	}
}

func orderOf(r testrelease.Release) canon.Object {
	return canon.Object{{Name: "version", Value: canon.String(r.Version)}, {Name: "manifestDigest", Value: canon.String(r.Digest())}}
}

func (e *env) mustBeGone(h *updateHelper) {
	e.t.Helper()
	if _, err := os.Lstat(h.dir); !errors.Is(err, os.ErrNotExist) {
		e.t.Fatalf("the downloaded release is still there: %v", err)
	}
}

func TestUpdateIsDownloadedAndHandedToTheHelper(t *testing.T) {
	e, h, r := updatable(t)
	if err := os.MkdirAll(filepath.Join(h.dir, "left"), 0o700); err != nil { // of an agent that was killed
		t.Fatal(err)
	}
	answer, busy := serve(r), 2
	e.gw.ServePackage(func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
		if req.Offset > 0 && busy > 0 { // a gateway that restarts in between
			busy--
			return nil, 0, &testgateway.Refused{Status: 503, Code: "NODE_OFFLINE", Retryable: true}
		}
		return answer(req)
	})
	e.start()
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.update.start", orderOf(r)))
	c := e.gw.WaitCompletion(t, job1, 15*time.Second)
	if c.Request.Outcome != "succeeded" || !c.NR1Valid || busy != 0 {
		t.Fatalf("%+v, %d failures left", c.Request, busy)
	}
	var steps []string
	for _, s := range c.Request.Steps {
		steps = append(steps, s.Name+" "+s.State)
	}
	if got := strings.Join(steps, ", "); got != "download succeeded, prepare running, prepare succeeded" {
		t.Fatal(got)
	}
	want := map[string]string{helperproto.PackageManifest: string(r.Manifest), helperproto.PackageSignature: string(r.Signature)}
	for digest, data := range r.Files {
		want[digest] = string(data)
	}
	if len(h.delivered) != len(want) {
		t.Fatalf("%d files delivered, want %d", len(h.delivered), len(want))
	}
	for name, data := range want {
		if h.delivered[name] != data {
			t.Fatalf("%s was not delivered as it is", name)
		}
	}
	e.mustBeGone(h)

	e.gw.Enqueue(e.job(job2, nonce(2), "agent.update.status", noArgs()))
	if c := e.gw.WaitCompletion(t, job2, 5*time.Second); c.Request.Outcome != "succeeded" ||
		!strings.Contains(string(c.Request.Result), `"agentVersion":"1.0.0"`) {
		t.Fatalf("%+v %s", c.Request, c.Request.Result)
	}
	e.gw.Enqueue(e.job(job3, nonce(3), "agent.update.confirm", canon.Object{
		{Name: "updateId", Value: canon.String(job1)}, {Name: "manifestDigest", Value: canon.String(r.Digest())}}))
	if c := e.gw.WaitCompletion(t, job3, 5*time.Second); c.Request.Outcome != "succeeded" {
		t.Fatalf("%+v", c.Request)
	}
}

func TestUpdateThatIsNotTheOrderedReleaseNeverReachesTheHelper(t *testing.T) {
	other, err := testrelease.New("1.2.0", agentupdate.Layout, nil)
	if err != nil {
		t.Fatal(err)
	}
	type answer = func(protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused)
	for name, change := range map[string]func(testrelease.Release, answer) (canon.Object, answer){
		"nothing offered": func(r testrelease.Release, _ answer) (canon.Object, answer) { return orderOf(r), nil },
		"another manifest": func(r testrelease.Release, a answer) (canon.Object, answer) {
			return orderOf(r), func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
				if req.Part == "manifest" {
					return other.Manifest, int64(len(other.Manifest)), nil
				}
				return a(req)
			}
		},
		"another signature": func(r testrelease.Release, a answer) (canon.Object, answer) {
			return orderOf(r), func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
				if req.Part == "signature" {
					return other.Signature, int64(len(other.Signature)), nil
				}
				return a(req)
			}
		},
		"another version": func(r testrelease.Release, a answer) (canon.Object, answer) {
			r.Version = "1.1.1"
			return orderOf(r), a
		},
		"a changed file": func(r testrelease.Release, a answer) (canon.Object, answer) {
			return orderOf(r), func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
				data, size, refused := a(req)
				if req.Part == "file" && len(data) > 0 {
					data = append([]byte{data[0] ^ 1}, data[1:]...)
				}
				return data, size, refused
			}
		},
		"a file larger than named": func(r testrelease.Release, a answer) (canon.Object, answer) {
			return orderOf(r), func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
				data, size, refused := a(req)
				if req.Part == "file" {
					size += pieceBytes
				}
				return data, size, refused
			}
		},
		"a short piece": func(r testrelease.Release, a answer) (canon.Object, answer) {
			return orderOf(r), func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
				data, size, refused := a(req)
				return data[:len(data)/2], size, refused
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			e, h, r := updatable(t)
			args, a := change(r, serve(r))
			e.gw.ServePackage(a)
			e.start()
			e.gw.Enqueue(e.job(job1, nonce(1), "agent.update.start", args))
			if c := e.gw.WaitCompletion(t, job1, 10*time.Second); c.Request.Outcome != "failed" {
				t.Fatalf("%+v", c.Request)
			}
			if ops := h.called(); len(ops) != 0 {
				t.Fatalf("the helper was called: %v", ops)
			}
			e.mustBeGone(h)
		})
	}
}

func TestUpdateIsCanceledWhileItDownloads(t *testing.T) {
	e, h, r := updatable(t)
	answer := serve(r)
	e.gw.ServePackage(func(req protocol.JobPackageRequest) ([]byte, int64, *testgateway.Refused) {
		if req.Part == "file" {
			return nil, 0, &testgateway.Refused{Status: 503, Code: "NODE_OFFLINE", Retryable: true}
		}
		return answer(req)
	})
	e.gw.Cancel(job1)
	e.start()
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.update.start", orderOf(r)))
	if c := e.gw.WaitCompletion(t, job1, 15*time.Second); c.Request.Outcome != "canceled" {
		t.Fatalf("%+v", c.Request)
	}
	if ops := h.called(); len(ops) != 0 {
		t.Fatalf("the helper was called: %v", ops)
	}
	e.mustBeGone(h)
}

func TestUpdateRefusedByTheHelperFails(t *testing.T) {
	e, h, r := updatable(t)
	h.err = errors.New("refused")
	e.gw.ServePackage(serve(r))
	e.start()
	e.gw.Enqueue(e.job(job1, nonce(1), "agent.update.start", orderOf(r)))
	if c := e.gw.WaitCompletion(t, job1, 10*time.Second); c.Request.Outcome != "failed" {
		t.Fatalf("%+v", c.Request)
	}
	e.mustBeGone(h)
}

// Without a running helper no change begins that needs it.
func TestNoUpdateBeginsWithoutTheHelper(t *testing.T) {
	e, h, r := updatable(t)
	h.away = true
	e.gw.ServePackage(serve(r))
	e.start()
	for i, c := range []struct {
		id, name string
		args     canon.Object
	}{
		{job1, "agent.update.start", orderOf(r)},
		{job3, "agent.update.confirm", canon.Object{
			{Name: "updateId", Value: canon.String(job1)}, {Name: "manifestDigest", Value: canon.String(r.Digest())}}},
		{job5, "config.update", canon.Object{{Name: "gateway", Value: canon.Null{}}, {Name: "addJobKeys", Value: canon.Array{}},
			{Name: "retireJobKeys", Value: canon.Array{}}}},
	} {
		e.gw.Enqueue(e.job(c.id, nonce(byte(i+1)), c.name, c.args))
		got := e.gw.WaitCompletion(t, c.id, 10*time.Second)
		if steps := stepsOf(got); got.Request.Outcome != "failed" || strings.Contains(steps, "running") {
			t.Fatalf("%s: %q %+v", c.name, steps, got.Request)
		}
		if x := got.Request.OutputExcerpt; x == nil || *x != "helper unavailable" {
			t.Fatalf("%s: %+v", c.name, got.Request)
		}
	}
	if ops := h.called(); len(ops) != 0 {
		t.Fatalf("the helper was called: %v", ops)
	}
}

func TestUpdateIsOfferedOnlyWithReleaseKeys(t *testing.T) {
	for _, with := range []bool{false, true} {
		e, h, _ := updatable(t)
		if !with {
			e.releaseKeys = nil
		}
		if err := os.MkdirAll(h.dir, 0o700); err != nil {
			t.Fatal(err)
		}
		e.start()
		deadline := time.Now().Add(5 * time.Second)
		for len(e.gw.Hellos()) == 0 {
			if time.Now().After(deadline) {
				t.Fatal("no hello")
			}
			time.Sleep(10 * time.Millisecond)
		}
		offered := 0
		for _, c := range e.gw.Hellos()[0].Capabilities {
			if strings.HasPrefix(c.Name, "agent.update.") {
				offered++
			}
		}
		if want := map[bool]int{false: 0, true: 3}[with]; offered != want {
			t.Fatalf("%d update capabilities offered, want %d", offered, want)
		}
		e.mustBeGone(h) // a start always clears what an earlier one left
	}
}
