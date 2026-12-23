package journal

import (
	"errors"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
)

// Ledger is the root helper's record of the effects it performed
// (architecture.md §2, Phase 4): one hash-chained, synced line per effect,
// so a job id that had an effect is never given another one. Each record
// keeps the job's signed issuedAt and expiresAt: the helper's clock must not
// fall behind the highest issuedAt (the agent's rollback rule), and a record
// is dropped only long after its job expired, when the helper refuses that
// job by its window anyway.
type Ledger struct {
	mu      sync.Mutex
	chain   *chain
	effects map[string]*effects
	highest time.Time
	now     func() time.Time
}

type effects struct {
	ops       []string
	expiresAt time.Time
	records   []canon.Object
}

const kindEffect = "effect"

// Effect is one effect about to happen.
type Effect struct {
	JobID     string
	Op        string
	IssuedAt  time.Time
	ExpiresAt time.Time
}

// InitLedger creates the empty ledger file name in dir durably; ErrExists if
// it is there.
func InitLedger(dir, name string) error {
	return createFile(filepath.Join(dir, name))
}

// OpenExistingLedger opens the ledger file name in dir; a missing ledger is
// ErrMissing. The helper opens its ledger this way, by its initialization
// rule (helper.OpenLedger): a lost ledger is never recreated.
func OpenExistingLedger(dir, name string, now func() time.Time) (*Ledger, error) {
	return openLedger(dir, name, now, existing)
}

// OpenLedger opens the ledger file name in dir and creates it, durably, if it
// is missing. It is for callers without an initialization rule of their own
// (tests); the helper never opens its ledger this way.
func OpenLedger(dir, name string, now func() time.Time) (*Ledger, error) {
	return openLedger(dir, name, now, orCreate)
}

func openLedger(dir, name string, now func() time.Time, mode openMode) (*Ledger, error) {
	l := &Ledger{effects: map[string]*effects{}, now: now}
	c, err := openChain(filepath.Join(dir, name), l.replay, mode)
	if err != nil {
		return nil, err
	}
	l.chain = c
	return l, nil
}

// BrokenLedger is a ledger that refuses every effect with err (a lost
// ledger): the helper keeps serving reads and never performs an effect.
func BrokenLedger(dir, name string, err error, now func() time.Time) *Ledger {
	return &Ledger{effects: map[string]*effects{}, now: now, chain: &chain{path: filepath.Join(dir, name), broken: err}}
}

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func (l *Ledger) replay(r canon.Object) error {
	kind := member(r, "kind")
	id, op := member(r, "jobId"), member(r, "op")
	issued, err1 := time.Parse(time.RFC3339Nano, member(r, "issuedAt"))
	expires, err2 := time.Parse(time.RFC3339Nano, member(r, "expiresAt"))
	if kind != kindEffect || id == "" || op == "" || err1 != nil || err2 != nil {
		return errors.New("not an effect record")
	}
	l.add(id, op, issued, expires, r)
	return nil
}

func (l *Ledger) add(id, op string, issued, expires time.Time, r canon.Object) {
	e := l.effects[id]
	if e == nil {
		e = &effects{}
		l.effects[id] = e
	}
	e.ops = append(e.ops, op)
	e.records = append(e.records, r)
	if expires.After(e.expiresAt) {
		e.expiresAt = expires
	}
	if issued.After(l.highest) {
		l.highest = issued
	}
}

// Ops lists the effects recorded for a job, in order.
func (l *Ledger) Ops(jobID string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e := l.effects[jobID]; e != nil {
		return append([]string{}, e.ops...)
	}
	return nil
}

// LastAt is when the latest effect of an operation was recorded (zero if
// none is in the ledger).
func (l *Ledger) LastAt(op string) time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	var last time.Time
	for _, e := range l.effects {
		for _, r := range e.records {
			if member(r, "op") != op {
				continue
			}
			if at, err := time.Parse(time.RFC3339Nano, member(r, "at")); err == nil && at.After(last) {
				last = at
			}
		}
	}
	return last
}

// HighestIssuedAt is the latest issuedAt of a job that had an effect.
func (l *Ledger) HighestIssuedAt() time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.highest
}

// Record writes an effect durably before it happens; a failed write leaves
// the effect undone (the caller refuses it).
func (l *Ledger) Record(e Effect) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	r, err := l.chain.append(canon.Object{
		{Name: "kind", Value: canon.String(kindEffect)},
		{Name: "jobId", Value: canon.String(e.JobID)},
		{Name: "op", Value: canon.String(e.Op)},
		{Name: "issuedAt", Value: canon.String(stamp(e.IssuedAt))},
		{Name: "expiresAt", Value: canon.String(stamp(e.ExpiresAt))},
		{Name: "at", Value: canon.String(stamp(l.now()))},
	})
	if err != nil {
		return err
	}
	l.add(e.JobID, e.Op, e.IssuedAt, e.ExpiresAt, r)
	return nil
}

// Compact drops the effects of jobs that expired before the cutoff
// min(now, highest issuedAt) - retention: signed time bounds it, so a clock
// set forward cannot drop a record whose job is still valid.
func (l *Ledger) Compact(retention time.Duration) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	cutoff := Cutoff(l.now(), l.highest, retention)
	type indexed struct {
		seq    float64
		record canon.Object
	}
	var ordered []indexed
	dropped := false
	for _, e := range l.effects {
		if e.expiresAt.Before(cutoff) {
			dropped = true
			continue
		}
		for _, r := range e.records {
			v, _ := r.Get("seq")
			n, _ := v.(canon.Number)
			ordered = append(ordered, indexed{seq: float64(n), record: r})
		}
	}
	if !dropped {
		return nil
	}
	sort.Slice(ordered, func(a, b int) bool { return ordered[a].seq < ordered[b].seq })
	keep := make([]canon.Object, 0, len(ordered))
	for _, o := range ordered {
		keep = append(keep, o.record)
	}
	if err := l.chain.rewrite(keep, stamp(l.now())); err != nil {
		return err
	}
	highest, kept := l.highest, l.effects
	l.effects, l.highest = map[string]*effects{}, time.Time{}
	c, err := openChain(l.chain.path, l.replay, existing)
	if err != nil {
		// Fail closed: the ledger stays broken, every effect is refused, and
		// what was known stays known (Phase 4 review).
		l.effects, l.highest = kept, highest
		return l.chain.failedReadBack(err)
	}
	_ = l.chain.close()
	l.chain = c
	// The rollback rule keeps the highest issuedAt even when its record is gone.
	if highest.After(l.highest) {
		l.highest = highest
	}
	return nil
}

// Err reports a broken ledger.
func (l *Ledger) Err() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.chain.err()
}

// Reopen takes the ledger back into use after a failed write (see
// Journal.Reopen). The effect whose record failed did not happen; if its
// record reached the disk all the same, the job counts as having had it.
func (l *Ledger) Reopen() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.chain.err() == nil {
		return nil
	}
	fresh := &Ledger{effects: map[string]*effects{}, now: l.now}
	c, err := l.chain.reopen(fresh.replay)
	if err != nil {
		return err
	}
	l.chain, l.effects = c, fresh.effects
	if fresh.highest.After(l.highest) {
		l.highest = fresh.highest
	}
	return nil
}

// Close closes the ledger file.
func (l *Ledger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.chain.close()
}
