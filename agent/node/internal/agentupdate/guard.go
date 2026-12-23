package agentupdate

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Settle runs at every boot before the agent, the helper and its socket. It
// puts link and record right after a power loss and never starts a unit: the
// boot does. What it cannot read it leaves as it is, and what it could not
// finish stays open for the guard.
func (u *Updater) Settle() error {
	_, err := u.locked(func(r *Record) error {
		if r == nil || r.Closed {
			return nil
		}
		switch r.State {
		case StatePrepared, StateSwitching:
			if err := u.point(r.From); err != nil {
				return err
			}
			return u.end(r, StateAbandoned, ReasonHostRestarted)
		case StateReturning:
			// The guard starts the old version, looks at it and closes.
			return u.point(r.From)
		case StateConfirmed:
			return u.finish(r)
		}
		return nil // watching: the guard watches again or returns
	})
	return err
}

// point points current at a version and makes systemd read its unit files,
// also when the link was right already: an earlier try may have ended between
// the two, and systemd does not notice older files by itself.
func (u *Updater) point(version string) error {
	if err := u.link(linkCurrent, version); err != nil {
		return err
	}
	return u.reload()
}

func (u *Updater) reload() error {
	if err := u.Units.Reload(); err != nil {
		return err
	}
	u.event("reloaded")
	return nil
}

// end closes the record.
func (u *Updater) end(r *Record, state, reason string) error {
	next := *r
	next.State, next.Reason, next.Closed = state, reason, true
	return u.write(r, next)
}

// finish makes the confirmed version the guard's own and closes the record.
// The previous version stays on the host for the way back by hand.
func (u *Updater) finish(r *Record) error {
	if err := u.link(linkGuard, r.To); err != nil {
		return err
	}
	if err := u.reload(); err != nil {
		return err
	}
	if err := u.end(r, StateConfirmed, ""); err != nil {
		return err
	}
	if err := u.removeVersions(r.To, r.From); err != nil {
		u.logf("old versions could not be removed: %v", err)
	}
	return nil
}

// locked reads the record under the lock, lets fn change it, and returns it.
func (u *Updater) locked(fn func(*Record) error) (*Record, error) {
	unlock, err := u.lockWithin(u.Timings.Lock)
	if err != nil {
		return nil, err
	}
	defer unlock()
	r, err := u.Record()
	if err != nil {
		return nil, err
	}
	return r, fn(r)
}

// Guard carries an open update to its end: it switches, watches and returns.
// An error leaves the record open; the guard's unit starts it again.
func (u *Updater) Guard(ctx context.Context) error {
	r, err := u.Record()
	if err != nil {
		return err
	}
	if r == nil || r.Closed {
		return u.settled()
	}
	switch r.State {
	case StatePrepared:
		return u.change(ctx)
	case StateSwitching:
		return u.back(ctx, r, ReasonGuardRestarted)
	case StateWatching:
		return u.rewatch(ctx)
	case StateReturning:
		return u.back(ctx, r, r.Reason)
	}
	return u.close(ctx)
}

// settled fails when nothing is open and yet another version than the
// confirmed one is installed: a record was lost, or a hand installation was
// interrupted. A person has to install a version again.
func (u *Updater) settled() error {
	current, err := u.linked(linkCurrent)
	if err != nil {
		return err
	}
	guard, err := u.linked(linkGuard)
	if err == nil && current != guard {
		err = fmt.Errorf("%w: version %s is installed, %s is the confirmed one, and no update is open", ErrDamaged, current, guard)
	}
	return err
}

// close carries a confirmed update to its end, with the agent running: the
// guard may have ended while the units were stopped.
func (u *Updater) close(ctx context.Context) error {
	if _, err := u.runsAgain(ctx); err != nil {
		return err
	}
	_, err := u.locked(func(r *Record) error {
		if r == nil || r.Closed || r.State != StateConfirmed {
			return nil
		}
		return u.finish(r)
	})
	return err
}

func pause(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// change switches to the new version (ADR-0042 §4, steps 2 and 3).
func (u *Updater) change(ctx context.Context) error {
	if err := pause(ctx, u.Timings.Grace); err != nil {
		return err
	}
	r, err := u.locked(func(r *Record) error {
		if r == nil || r.State != StatePrepared {
			return nil
		}
		// Nobody waits any longer for an update that could not start in time.
		if info, err := os.Stat(filepath.Join(u.State, recordName)); err != nil {
			return err
		} else if time.Since(info.ModTime()) > startWithin {
			return u.end(r, StateAbandoned, ReasonNotStarted)
		}
		if active, err := u.Units.RunActive(); err != nil {
			return err
		} else if active {
			return u.end(r, StateAbandoned, ReasonRunActive)
		}
		// The link of the way back lies ready before anything is stopped, so
		// that the return needs no room on the disk.
		if err := u.readyReturn(r.From); err != nil {
			u.logf("the way back cannot be prepared: %v", err)
			return u.end(r, StateAbandoned, ReasonSwitchFailed)
		}
		// systemd refuses to read its units when /run is nearly full: better
		// known before the agent is stopped.
		if err := u.Units.Reload(); err != nil {
			u.logf("systemd does not read its units: %v", err)
			return u.end(r, StateAbandoned, ReasonSwitchFailed)
		}
		next := *r
		next.State = StateSwitching
		return u.write(r, next)
	})
	if err != nil || r == nil || r.State != StateSwitching {
		return err
	}
	// Without the lock: stopping the helper waits for its request in flight,
	// which may wait for the lock.
	if err := u.replace(r); err != nil {
		u.logf("the switch to %s failed: %v", r.To, err)
		return u.back(ctx, r, ReasonSwitchFailed)
	}
	return u.watch(ctx, r)
}

// replace stops the units and points current at the new version. The link is
// durable before the record says watching.
func (u *Updater) replace(r *Record) error {
	if err := u.Units.Stop(); err != nil {
		return err
	}
	u.event("stopped")
	_, err := u.locked(func(now *Record) error {
		if now == nil || now.ID != r.ID || now.State != StateSwitching {
			return fmt.Errorf("%w: the record changed during the switch", ErrDamaged)
		}
		if err := u.point(now.To); err != nil {
			return err
		}
		next := *now
		next.State, next.Attempt = StateWatching, 1
		return u.write(now, next)
	})
	return err
}

// rewatch goes on after the guard or the host started again in the watch.
func (u *Updater) rewatch(ctx context.Context) error {
	seen, err := u.Record()
	if err != nil {
		return err
	}
	reason := ""
	r, err := u.locked(func(r *Record) error {
		if r == nil || r.State != StateWatching {
			return nil
		}
		next := *r
		next.Attempt++
		if now, err := u.linked(linkCurrent); err != nil {
			return err
		} else if now != r.To {
			reason = ReasonLinkChanged
		} else if next.Attempt >= maxWatches {
			reason = ReasonWatchRestarts
		}
		if reason != "" {
			next.State, next.Reason = StateReturning, reason
		}
		return u.write(r, next)
	})
	switch {
	case err != nil:
		// A full disk, a damaged directory, or a version on trial that keeps the lock, must not
		// give an unconfirmed version one watch after the other.
		u.logf("the watch cannot be recorded: %v", err)
		if reason == "" {
			reason = ReasonWatchRestarts
		}
		return u.back(ctx, seen, reason)
	case r == nil || r.Closed:
		return nil
	case r.State == StateConfirmed:
		return u.close(ctx)
	case reason != "":
		return u.back(ctx, r, reason)
	}
	return u.watch(ctx, r)
}

// watch starts the new version and waits for the confirmation; without one it
// returns. held is the record as this guard knows it: when the file is lost,
// nobody can confirm the new version any more, and the guard still knows the
// way back.
func (u *Updater) watch(ctx context.Context, held *Record) error {
	until := time.Now().Add(u.Timings.Deadline) // monotonic
	watched := *held                            // written before the watch
	watched.State, held = StateWatching, &watched
	// Also after a restart of the guard: the earlier one may have ended before
	// it started them. A failure is judged by the watch like any other.
	before, err := u.Units.Look()
	if err != nil {
		u.logf("the units cannot be read: %v", err)
	}
	if err := u.Units.Start(); err != nil {
		u.logf("the units did not start: %v", err)
	}
	u.event("started")
	starts, last := 0, before.AgentStart
	for {
		look, err := u.Units.Look()
		reason := ""
		switch {
		case err != nil:
			u.logf("the units cannot be read: %v", err)
		case look.HelperFailed:
			reason = ReasonHelperFailed
		case look.AgentStart != last:
			last = look.AgentStart
			if starts++; starts > maxAgentStarts {
				reason = ReasonAgentRestarts
			}
		}
		if reason == "" && !time.Now().Before(until) {
			reason = ReasonNotConfirmed
		}
		r, err := u.Record()
		switch {
		case errors.Is(err, ErrDamaged) || err == nil && (r == nil || r.ID != held.ID || r.Closed):
			u.logf("the update record was lost or changed during the watch: %v", err)
			return u.back(ctx, held, ReasonRecordLost)
		case err != nil:
			u.logf("the update record cannot be read: %v", err)
			r = held
		}
		if reason != "" {
			// Confirmation and return are decided under one lock: the first
			// wins. Without the lock or the record the return goes on: once
			// the units are stopped nobody else has the lock, and back looks
			// for a confirmation again.
			now, err := u.locked(func(now *Record) error {
				if now == nil || now.State != StateWatching {
					return nil
				}
				next := *now
				next.State, next.Reason = StateReturning, reason
				return u.write(now, next)
			})
			if err != nil {
				u.logf("the return cannot be recorded: %v", err)
			} else if now != nil {
				r = now
			}
		}
		if r.State == StateConfirmed {
			return u.close(ctx)
		}
		if reason != "" {
			return u.back(ctx, held, reason)
		}
		if err := pause(ctx, u.Timings.Poll); err != nil {
			return err
		}
	}
}

// back brings the old version back: after a watch without a confirmation, and
// after a switch that did not get as far as the watch. What fails is tried
// again in here: a new start of the guard would stop the agent once more. The
// record is closed only when the old version runs, or when systemd at least
// keeps trying to start it.
func (u *Updater) back(ctx context.Context, r *Record, reason string) error {
	u.logf("returning from %s to %s: %s", r.To, r.From, reason)
	end := StateReturned
	if r.State == StateSwitching {
		end = StateAbandoned
	}
	confirmed, settled := false, false
	begin := time.Now()
	err := u.retry(ctx, "the old version cannot be put back", func() error {
		current, err := u.linked(linkCurrent)
		if err != nil {
			return err
		}
		// Only a version on trial is killed when it does not stop.
		stop := u.Units.Stop
		if current == r.To {
			stop = u.Units.StopNow
		}
		if err := stop(); err != nil && current != r.From {
			return err
		} else if err != nil {
			u.logf("the units of %s do not stop: %v", r.From, err) // they are the right ones
		}
		u.event("stopped-return")
		read := false
		_, err = u.locked(func(now *Record) error {
			if now == nil || now.ID != r.ID {
				return fmt.Errorf("%w: the update record changed during the return", ErrDamaged)
			}
			read = true
			if now.State == StateConfirmed {
				// The return could not be recorded, and the confirmation came first.
				confirmed = true
				return nil
			}
			settled = now.Closed // by the settle unit, started by hand
			// Under the lock: from here on Confirm finds the other link.
			return u.link(linkCurrent, now.From)
		})
		if !read && (errors.Is(err, ErrDamaged) || time.Since(begin) >= u.Timings.Back) {
			// The record is lost or stays unreadable. Its content is known
			// here, and the units are stopped: nobody confirms anything now.
			u.logf("going back without the record: %v", err)
			var now string
			if now, err = u.linked(linkCurrent); err != nil {
				return err
			} else if now != r.From && now != r.To {
				return fmt.Errorf("%w: another version was installed during the return", ErrDamaged)
			}
			err = u.link(linkCurrent, r.From)
		}
		if err != nil && !errors.Is(err, ErrDamaged) && current == r.From {
			u.logf("the link names %s but is not synced yet: %v", r.From, err)
			return nil // synced before the record is closed
		}
		return err
	})
	if err != nil {
		return err
	}
	if confirmed {
		return u.close(ctx)
	}
	reloaded := u.reload()
	if reloaded != nil {
		// The old program with the unit files systemd still knows is better
		// than no agent.
		u.logf("systemd does not read its units: %v", reloaded)
	}
	ok, err := u.runsAgain(ctx)
	if err != nil {
		return err
	}
	if reloaded != nil {
		if err := u.retry(ctx, "systemd does not read its units", u.reload); err != nil {
			return err
		}
		if err := u.Units.Stop(); err != nil {
			u.logf("the units of %s do not stop: %v", r.From, err)
		}
		if ok, err = u.runsAgain(ctx); err != nil {
			return err
		}
	}
	if settled {
		return nil
	}
	if !ok {
		end = StateReturnFailed
	}
	// A damaged record is not replaced: the old version runs, and the log says
	// what a person has to resolve.
	for {
		over := false
		_, err := u.locked(func(now *Record) error {
			if over = now == nil || now.ID != r.ID; over {
				return nil
			}
			if err := u.link(linkCurrent, now.From); err != nil {
				return err
			}
			return u.end(now, end, reason)
		})
		if over {
			// A person removed the record, and may have installed another
			// version or ordered another update since: a new start of the
			// guard looks at what is there now.
			return errors.New("agent update: the record of this update is gone")
		}
		if err == nil {
			return nil
		}
		u.logf("the end of the update cannot be recorded: %v", err)
		if err := pause(ctx, u.Timings.Settle); err != nil {
			return err
		}
	}
}

// retry calls fn until it succeeds, the state turns out to be damaged or the
// guard is stopped.
func (u *Updater) retry(ctx context.Context, what string, fn func() error) error {
	for {
		err := fn()
		if err == nil || errors.Is(err, ErrDamaged) {
			return err
		}
		u.logf(what+": %v", err)
		if err := pause(ctx, u.Timings.Settle); err != nil {
			return err
		}
	}
}

// runsAgain starts the old version and waits until one start of the agent
// lasts and the helper's socket listens. false: it does not get there, but
// systemd keeps starting the agent.
func (u *Updater) runsAgain(ctx context.Context) (bool, error) {
	begin := time.Now()
	since, last, tried := begin, "", time.Time{}
	for {
		look, err := u.Units.Look()
		healthy := err == nil && look.AgentRunning && look.SocketListening && !look.HelperFailed
		switch {
		case !healthy || look.AgentStart != last:
			since, last = time.Now(), look.AgentStart
		case time.Since(since) >= u.Timings.Settle:
			return true, nil
		}
		if time.Since(begin) >= u.Timings.Back && err == nil && (look.AgentRunning || look.AgentStarting) {
			return false, nil
		}
		// Until then, and longer when systemd gave up on the agent.
		if !healthy && !look.AgentStarting && time.Since(tried) >= u.Timings.Settle {
			if err := u.Units.Start(); err != nil {
				u.logf("the units did not start: %v", err)
			}
			tried = time.Now()
		}
		if err := pause(ctx, u.Timings.Poll); err != nil {
			return false, err
		}
	}
}
