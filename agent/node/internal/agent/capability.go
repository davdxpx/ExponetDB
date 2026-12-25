package agent

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// ErrCanceled is returned by a capability that stopped on a cancel request
// before its effect step; the job completes canceled.
var ErrCanceled = errors.New("canceled before the effect point")

// errStopped refuses an effect once the agent is asked to stop.
var errStopped = errors.New("the agent stopped before the effect point")

// Capability is one typed, versioned operation of the catalog. It receives
// arguments that already passed the verification pipeline.
type Capability interface {
	// Key is name@major.
	Key() string
	// EffectStep is the step at which the host first changes (contracts
	// effectStep); "" for reads and plans.
	EffectStep() string
	// Precondition checks local facts before the job is accepted
	// (protocol.md §4.2 step 7); nil accepts.
	Precondition(args canon.Object) error
	// Run executes the job and returns its result (which must match the
	// capability's result schema).
	Run(ctx context.Context, job *verify.Job, run *Run) (canon.Object, error)
}

// Registry holds the capabilities this agent implements, filtered by the
// operator's configuration.
type Registry struct {
	caps   map[string]Capability
	config *config.Config
}

// NewRegistry registers capabilities.
func NewRegistry(cfg *config.Config, caps ...Capability) *Registry {
	r := &Registry{caps: map[string]Capability{}, config: cfg}
	for _, c := range caps {
		r.caps[c.Key()] = c
	}
	return r
}

// Supported reports whether the agent implements name@major.
func (r *Registry) Supported(key string) bool { _, ok := r.caps[key]; return ok }

// Enabled reports whether the operator left name@major on.
func (r *Registry) Enabled(key string) bool { return !r.config.Disabled(key) }

// Get returns a registered capability.
func (r *Registry) Get(key string) (Capability, bool) { c, ok := r.caps[key]; return c, ok }

// Reported lists the supported and enabled capabilities for hello.
func (r *Registry) Reported() []protocol.Capability {
	keys := make([]string, 0, len(r.caps))
	for k := range r.caps {
		if r.Enabled(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	out := make([]protocol.Capability, 0, len(keys))
	for _, k := range keys {
		name, major := splitKey(k)
		out = append(out, protocol.Capability{Name: name, Major: int64(major)})
	}
	return out
}

func splitKey(key string) (string, int) {
	for i := len(key) - 1; i >= 0; i-- {
		if key[i] == '@' {
			n := 0
			for _, c := range key[i+1:] {
				n = n*10 + int(c-'0')
			}
			return key[:i], n
		}
	}
	return key, 0
}

// Run is a job's execution context: steps, cancellation, effect point, and
// the opening of the job's sealed values.
type Run struct {
	// Open opens a sealed value of the job (field name from the catalog);
	// the caller zeroes the plaintext when done.
	Open func(field string, value canon.Value) ([]byte, bool)
	// Continues: an earlier job of the same operation began to change the host.
	Continues bool

	mu       sync.Mutex
	effect   string
	passed   bool
	begun    bool
	canceled bool
	halted   bool
	// stopping says that the agent is asked to stop (nil: never).
	stopping func() bool
	steps    []protocol.JobStep
	now      func() time.Time
	onStep   func(index int, name, state string) error
	// onEffect is called once the effect step is journaled (failure
	// injection in end-to-end builds; nil otherwise).
	onEffect func()
}

func (r *Run) stamp() string { return r.now().UTC().Format(time.RFC3339Nano) }

// Step records a finished step: journaled first, then visible to progress
// reports. A step named like the capability's effect step marks the effect
// point as passed even if the capability did not call BeginEffect, so a later
// cancel can never be reported as canceled.
func (r *Run) Step(name, state string, message *string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	index := len(r.steps)
	if r.effect != "" && name == r.effect {
		r.passed = true
	}
	if r.onStep != nil {
		if err := r.onStep(index, name, state); err != nil {
			return err
		}
	}
	r.steps = append(r.steps, protocol.JobStep{Index: int64(index), Name: name, State: state, At: r.stamp(), Message: message})
	return nil
}

// EffectPassed reports whether the effect point was passed (BeginEffect, or a
// step named like the effect step).
func (r *Run) EffectPassed() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.passed
}

// BeginEffect is called right before the capability changes the host. After
// it a cancel request no longer stops the job (ADR-0024 §5); before it, a
// cancel request returns ErrCanceled. It journals a step named after the
// effect step with state running first (control-plane.md §9.4), so a failed
// statement tells the Control Plane that the host may have changed; when that
// step cannot be journaled the effect does not begin.
func (r *Run) BeginEffect() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.canceled {
		return ErrCanceled
	}
	if r.halted || r.stopping != nil && r.stopping() {
		return errStopped
	}
	if r.effect != "" && !r.begun {
		index := len(r.steps)
		if r.onStep != nil {
			if err := r.onStep(index, r.effect, "running"); err != nil {
				return err
			}
		}
		r.steps = append(r.steps, protocol.JobStep{Index: int64(index), Name: r.effect, State: "running", At: r.stamp()})
		r.begun = true
		if r.onEffect != nil {
			r.onEffect()
		}
	}
	r.passed = true
	return nil
}

// Cancel records a cancel request; it takes effect only before BeginEffect.
func (r *Run) Cancel() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.passed {
		r.canceled = true
	}
}

// halt keeps the job from changing the host, because the agent stops. It
// reports false when the effect already began: that job has to end.
func (r *Run) halt() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.halted = !r.passed
	return r.halted
}

// Canceled reports a pending cancel request (before the effect point).
func (r *Run) Canceled() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.canceled && !r.passed
}

// Steps returns the steps so far.
func (r *Run) Steps() []protocol.JobStep {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]protocol.JobStep{}, r.steps...)
}

// NewRun is a run outside the agent's job loop (capability tests): steps are
// recorded but not journaled; onStep, if given, stands in for the journal.
func NewRun(effect string, now func() time.Time, open func(field string, value canon.Value) ([]byte, bool), onStep ...func(index int, name, state string) error) *Run {
	r := &Run{effect: effect, now: now, Open: open}
	if len(onStep) > 0 {
		r.onStep = onStep[0]
	}
	return r
}
