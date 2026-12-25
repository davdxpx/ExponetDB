package agent

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// tally is a capability with an effect that counts the runs of each job.
type tally struct {
	mu   sync.Mutex
	runs map[string]int
}

func (*tally) Key() string                     { return countedCap }
func (*tally) EffectStep() string              { return "effect" }
func (*tally) Precondition(canon.Object) error { return nil }
func (c *tally) Run(_ context.Context, job *verify.Job, run *Run) (canon.Object, error) {
	if err := run.BeginEffect(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.runs[job.JobID]++
	c.mu.Unlock()
	return nil, errors.New("the stand-in reports no result")
}

func (c *tally) of(jobID string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.runs[jobID]
}

// The boundaries of a job at which the agent dies (statement_test.go); at the
// first two the effect has not run yet.
var deaths = []string{"accepted", "effect", "executed", "stored", "stated", "closed", "acknowledged", "delivered"}

func openFiles(t *testing.T) int {
	t.Helper()
	fds, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	return len(fds)
}

// leftOpen is the job the journal of a dead agent has without a statement, if
// any: the agent runs one job at a time. From "stored" on the statement exists,
// and the next agent sends it as it is.
func leftOpen(t *testing.T, e *env) string {
	t.Helper()
	j, err := journal.OpenReadOnly(e.store.Path(state.JournalDir), func() time.Time { return e.clk.T })
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	id := ""
	for _, p := range j.Unsettled() {
		if p.Digest == "" && !p.Terminal() {
			if id != "" {
				t.Fatalf("two open jobs: %s and %s", id, p.JobID)
			}
			id = p.JobID
		}
	}
	return id
}

// Many jobs, one after the other through the whole agent, while deliveries
// fail, acknowledgments get lost, envelopes come twice and the agent dies
// and starts again, at random: every job has exactly one statement, every
// effect happens once (or never, when the agent died before it), nothing
// stays behind in the buffer, and one agent does not gather goroutines or
// open files. EXDB_AGENT_LOAD_JOBS is the number of jobs (default 300),
// EXDB_AGENT_LOAD_SEED repeats a run's random choices.
func TestManyJobsUnderFaults(t *testing.T) {
	number := func(name string, preset int64) int64 {
		text := os.Getenv(name)
		if text == "" {
			return preset
		}
		n, err := strconv.ParseInt(text, 10, 64)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return n
	}
	total := int(number("EXDB_AGENT_LOAD_JOBS", 300))
	seed := number("EXDB_AGENT_LOAD_SEED", time.Now().UnixNano())
	t.Logf("%d jobs, EXDB_AGENT_LOAD_SEED=%d", total, seed)
	rnd := rand.New(rand.NewSource(seed))

	e := enrolled(t)
	effects := &tally{runs: map[string]int{}}
	const round = 25
	var ids []string
	envelopes := map[string]canon.Object{}
	var goroutines, files, deathsSeen, twice int
	// died names the job an agent left without a statement, and where it died.
	died := map[string]string{}
	var stop func()
	var dying <-chan string
	// start runs the next agent; mortal: it dies at one boundary of one of
	// the next jobs.
	start := func(mortal bool) {
		var boundary func(string, string)
		if mortal {
			point, after := deaths[rnd.Intn(len(deaths))], int32(rnd.Intn(round/2))
			hit := make(chan string, 1)
			var passed atomic.Int32
			boundary = func(_, p string) {
				if p == point && passed.Add(1) == after+1 {
					hit <- point
					runtime.Goexit()
				}
			}
			dying = hit
		}
		_, stop = e.launch(boundary, effects)
		goroutines, files = 0, 0
	}
	start(false)
	for len(ids) < total {
		// The second round always has a death; the last third belongs to one agent.
		if len(ids) == round || len(ids) < total*2/3 && rnd.Intn(3) == 0 {
			stop()
			start(true)
		}
		var batch []string
		for range round {
			n := len(ids)
			id := fmt.Sprintf("job_01JB2Z6G8M4Q7R9T1V%08d", n)
			unique := make([]byte, 16)
			rnd.Read(unique)
			name, args := "postgres.status", statusArgs()
			if n%5 == 4 {
				name, args = "agent.diagnostics", noArgs()
			}
			envelopes[id] = e.job(id, nodecrypto.B64U(unique), name, args)
			e.gw.Enqueue(envelopes[id])
			ids, batch = append(ids, id), append(batch, id)
			if rnd.Intn(6) == 0 {
				e.gw.Enqueue(envelopes[ids[rnd.Intn(len(ids))]])
				twice++
			}
		}
		e.gw.FailCompletions(rnd.Intn(3))
		e.gw.LoseAcks(rnd.Intn(3))
		answered := func() bool {
			return !slices.ContainsFunc(batch, func(id string) bool { return e.gw.Received(id) == 0 })
		}
		if dying != nil {
			select {
			case point := <-dying:
				deathsSeen++
				stop()
				if id := leftOpen(t, e); id != "" && point != "stored" {
					died[id] = point
				}
			case <-time.After(2 * time.Minute):
				t.Fatal("no death in this round")
			}
			dying = nil
			start(false)
			// The Control Plane offers a job without an answer again.
			for _, id := range batch {
				if e.gw.Received(id) == 0 {
					e.gw.Enqueue(envelopes[id])
				}
			}
		}
		// Each job syncs its files about ten times: a slow disk needs longer.
		for until := time.Now().Add(2 * time.Minute); !answered() && time.Now().Before(until); {
			time.Sleep(5 * time.Millisecond)
		}
		waitFor(t, "every job of the round", answered)
		waitBuffer(t, e)
		runtime.GC()
		if g, f := runtime.NumGoroutine(), openFiles(t); goroutines == 0 {
			goroutines, files = g, f
		} else if g > goroutines+10 || f > files+10 {
			t.Fatalf("after %d jobs %d goroutines (first round of this agent %d), %d open files (%d)", len(ids), g, goroutines, f, files)
		}
	}

	stop()
	j, err := journal.OpenReadOnly(e.store.Path(state.JournalDir), func() time.Time { return e.clk.T })
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	if open := j.Unsettled(); len(open) != 0 {
		t.Fatalf("not settled: %+v", open)
	}
	outcomes, never := map[string]int{}, 0
	for _, id := range ids {
		c := oneStatement(t, e, id)
		outcomes[c.Outcome]++
		if !e.gw.WaitCompletion(t, id, time.Second).NR1Valid {
			t.Fatalf("the signature of %s", id)
		}
		// Only the job at which an agent died may end otherwise than usual, and
		// only as far as its boundary explains: refused after a death at
		// "accepted", without its effect after one before it.
		position, _ := j.Position(id)
		counted, point := position.Capability == countedCap, died[id]
		usual := "succeeded"
		if counted {
			usual = "failed"
		}
		if c.Outcome != usual && (point == "" || c.Outcome == "rejected" && point != "accepted") {
			t.Fatalf("%s (%s, death at %q) ended %s", id, position.Capability, point, c.Outcome)
		}
		switch n := effects.of(id); {
		case !counted && n == 0 || counted && n == 1 && c.Outcome != "rejected":
		case counted && n == 0 && (point == "accepted" || point == "effect"):
			never++
		default:
			t.Fatalf("%s (death at %q) ran %d times and ended %s", id, point, n, c.Outcome)
		}
		if p, ok := j.Position(id); !ok || p.Settled != journal.KindDelivered {
			t.Fatalf("%s is not settled in the journal: %+v", id, p)
		}
	}
	if deathsSeen == 0 {
		t.Fatal("no agent died")
	}
	info, err := os.Stat(filepath.Join(e.store.Path(state.JournalDir), "journal.log"))
	if err != nil {
		t.Fatal(err)
	}
	if each := info.Size() / int64(len(ids)); each > 4096 {
		t.Fatalf("%d bytes of journal for each job", each)
	}
	t.Logf("%d deaths, %d effects never ran, %d envelopes twice, outcomes %v, %d KiB of journal", deathsSeen, never, twice, outcomes, info.Size()/1024)
}
