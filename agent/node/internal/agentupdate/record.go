// Package agentupdate replaces the installed agent and root helper by another
// signed release and goes back by itself when the new one does not prove that
// it works (ADR-0042). It knows the layout on the host, the one record of the
// update in progress, and the guard, which always runs the program of the last
// confirmed version: the version that is switched to never decides whether it
// stays.
package agentupdate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
)

// RecordSchema names the format of the update record.
const RecordSchema = "exponetdb.agent-update/v1"

// States of an update (ADR-0042 §4).
const (
	StatePrepared     = "prepared"
	StateSwitching    = "switching"
	StateWatching     = "watching"
	StateReturning    = "returning"
	StateConfirmed    = "confirmed"
	StateAbandoned    = "abandoned"
	StateReturned     = "returned"
	StateReturnFailed = "return_failed"
)

// Reasons an update ended without the new version.
const (
	ReasonHostRestarted   = "host_restarted"
	ReasonGuardNotStarted = "guard_not_started"
	ReasonGuardRestarted  = "guard_restarted"
	ReasonNotStarted      = "not_started_in_time"
	ReasonRecordLost      = "record_lost"
	ReasonRunActive       = "run_active"
	ReasonSwitchFailed    = "switch_failed"
	ReasonNotConfirmed    = "not_confirmed_in_time"
	ReasonAgentRestarts   = "agent_restarts"
	ReasonHelperFailed    = "helper_failed"
	ReasonWatchRestarts   = "watch_restarted"
	ReasonLinkChanged     = "link_changed"
)

// Record is the only truth about an update. It is changed under the lock.
type Record struct {
	Schema         string `json:"schema"`
	ID             string `json:"id"`
	State          string `json:"state"`
	From           string `json:"from"`
	To             string `json:"to"`
	ManifestSHA256 string `json:"manifestSha256"`
	// Attempt counts the starts of the watch.
	Attempt int `json:"attempt"`
	// Reason says why the new version did not stay; empty otherwise.
	Reason string `json:"reason"`
	// Closed: nothing is left to do for this update.
	Closed bool `json:"closed"`
}

const (
	recordName     = "record.json"
	lockName       = "lock"
	maxRecordBytes = 4096
)

var (
	idRE     = regexp.MustCompile(`^[A-Za-z0-9_]{1,64}$`)
	digestRE = regexp.MustCompile(`^[0-9a-f]{64}$`)
	reasonRE = regexp.MustCompile(`^[a-z_]{0,64}$`)
)

// ErrDamaged: the record or a link cannot be read as what it must be. Nothing
// is guessed: a person resolves it.
var ErrDamaged = errors.New("agent update: the state on this host is damaged")

func (r *Record) check() error {
	closed, known := map[string]bool{
		StatePrepared: false, StateSwitching: false, StateWatching: false, StateReturning: false,
		StateAbandoned: true, StateReturned: true, StateReturnFailed: true, StateConfirmed: r.Closed,
	}[r.State]
	if r.Schema != RecordSchema || !known || closed != r.Closed || !idRE.MatchString(r.ID) ||
		!agentrelease.ValidVersion(r.From) || !agentrelease.ValidVersion(r.To) || r.From == r.To ||
		!digestRE.MatchString(r.ManifestSHA256) || r.Attempt < 0 || !reasonRE.MatchString(r.Reason) {
		return fmt.Errorf("%w: the update record is not a valid one", ErrDamaged)
	}
	return nil
}

// Record reads the record; nil when there never was an update.
func (u *Updater) Record() (*Record, error) {
	data, err := fsutil.ReadLimited(filepath.Join(u.State, recordName), maxRecordBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("agent update: the update record cannot be read: %w", err)
	}
	var r Record
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&r); err != nil {
		return nil, fmt.Errorf("%w: the update record is not valid JSON", ErrDamaged)
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, fmt.Errorf("%w: the update record has more than one value", ErrDamaged)
	}
	if err := r.check(); err != nil {
		return nil, err
	}
	return &r, nil
}

// ErrOpen: an update is in progress and nothing else changes this host.
var ErrOpen = errors.New("agent update: an update of the agent is in progress")

// Idle is nil when no update is in progress. A record that cannot be read is
// not "none".
func (u *Updater) Idle() error {
	r, err := u.Record()
	if err == nil && r != nil && !r.Closed {
		err = ErrOpen
	}
	return err
}

// Repeatable is nil when a setup may install this version again: no update is
// in progress, and none has brought a newer version since.
func (u *Updater) Repeatable(version string) error {
	if err := u.Idle(); err != nil {
		return err
	}
	installed, err := u.linked(linkCurrent)
	if err == nil && installed != "" && agentrelease.Older(version, installed) {
		err = fmt.Errorf("agent update: %s is installed already, a newer version than %s; use the package of %s", installed, version, installed)
	}
	return err
}

// write replaces the record durably; r changes only when that succeeded.
func (u *Updater) write(r *Record, next Record) error {
	next.Schema = RecordSchema
	if err := next.check(); err != nil {
		return err
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	u.event("before-write-" + next.State)
	write := fsutil.WriteAtomic
	if u.writeFile != nil {
		write = u.writeFile
	}
	if err := write(filepath.Join(u.State, recordName), append(data, '\n'), 0o600); err != nil {
		return err
	}
	*r = next
	u.event("write-" + next.State)
	return nil
}
