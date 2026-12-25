package agent

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// telling notes what a job is told and, where its change would run, what the
// journal on the disk says of its operation.
type telling struct {
	e      *env
	begins bool
	mu     *sync.Mutex
	told   map[string]bool
	onDisk map[string]bool
}

func (telling) Key() string                     { return countedCap }
func (telling) EffectStep() string              { return "effect" }
func (telling) Precondition(canon.Object) error { return nil }
func (c telling) Run(_ context.Context, job *verify.Job, run *Run) (canon.Object, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.told[job.JobID] = run.Continues
	if c.begins {
		if err := run.BeginEffect(); err != nil {
			return nil, err
		}
		j, err := journal.OpenReadOnly(c.e.store.Path(state.JournalDir), time.Now)
		if err != nil {
			return nil, err
		}
		defer j.Close()
		c.onDisk[job.JobID] = j.Began(job.OperationID)
	}
	return nil, errors.New("the stand-in reports no result")
}

// jobOf is a job of another operation.
func (e *env) jobOf(operationID, id, n string) canon.Object {
	e.t.Helper()
	envelope := e.job(id, n, "postgres.status", statusArgs())
	for i := range envelope {
		if envelope[i].Name == "operationId" {
			envelope[i].Value = canon.String(operationID)
		}
	}
	signed, err := nodecrypto.SignJobEnvelope(envelope, e.gw.Key.ID, e.gw.Key.Seed)
	if err != nil {
		e.t.Fatal(err)
	}
	return signed
}

// An operation that began to change the host is known as such to its later
// jobs, also after a restart of the agent; one that did not begin is not.
func TestAnOperationThatBeganIsKnownAfterARestart(t *testing.T) {
	const begun, idle = "op_01JB2Z6G8M4Q7R9T1V3W5X7Y0A", "op_01JB2Z6G8M4Q7R9T1V3W5X7Y0B"
	e := enrolled(t)
	c := telling{e: e, mu: &sync.Mutex{}, told: map[string]bool{}, onDisk: map[string]bool{}}
	reads, changes := c, c
	changes.begins = true
	run := func(envelope canon.Object, id string) {
		t.Helper()
		e.gw.Enqueue(envelope)
		if got := e.gw.WaitCompletion(t, id, 5*time.Second); got.Request.Outcome != "failed" {
			t.Fatalf("%+v", got.Request)
		}
	}
	_, stop := e.launch(nil, reads)
	run(e.jobOf(idle, job1, nonce(1)), job1)
	stop()
	_, stop = e.launch(nil, changes)
	run(e.jobOf(begun, job2, nonce(2)), job2)
	stop()
	_, stop = e.launch(nil, reads)
	run(e.jobOf(begun, job3, nonce(3)), job3)
	run(e.jobOf(idle, job4, nonce(4)), job4)
	stop()
	want := map[string]bool{job1: false, job2: false, job3: true, job4: false}
	for id, w := range want {
		if got, ran := c.told[id]; !ran || got != w {
			t.Errorf("%s: %v, ran %v", id, got, ran)
		}
	}
	if !c.onDisk[job2] {
		t.Error("the change ran before the journal had its beginning")
	}

	// A journal that cannot be read says nothing of an operation: its jobs are
	// refused for that reason.
	if err := os.WriteFile(filepath.Join(e.store.Path(state.JournalDir), "journal.log"), []byte("broken\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	e.launch(nil, reads)
	e.gw.Enqueue(e.jobOf(begun, job5, nonce(5)))
	got := e.gw.WaitCompletion(t, job5, 5*time.Second).Request
	if _, ran := c.told[job5]; ran || got.RejectionReason == nil || *got.RejectionReason != verify.JournalCorrupt {
		t.Errorf("ran %v: %+v", ran, got)
	}
}
