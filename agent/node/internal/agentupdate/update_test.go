package agentupdate

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

// host is a stand-in for a host: the layout in a temporary directory and
// systemd as a few variables. A "version" is healthy unless a test says so.
type host struct {
	t       *testing.T
	u       *Updater
	events  []string
	crashAt int // the number of the event that cuts the power; 0: none
	key     ed25519.PrivateKey

	agent, helper string // the version that runs; "" stopped
	starts        int
	ran           []string // every version that was started
	guardStarted  bool
	runActive     bool
	stopFails     int
	guardFails    bool
	// loaded is the version whose unit files systemd has read.
	loaded                  string
	startFails, reloadFails int
	// noSocket: the socket does not start, the agent does.
	noSocket bool
	// stuck: the helper of the new version does not stop by itself.
	stuck bool
	// onKill is called when a version on trial is stopped.
	onKill func()
	// restarting versions exit at once, and helperless ones have a failed helper.
	restarting, helperless map[string]bool
	// onWatch is called at each look while something is open.
	onLook func()
}

type powerCut struct{}

func (h *host) Stop() error {
	if h.stopFails > 0 {
		h.stopFails--
		return errors.New("stop")
	}
	if h.stuck && h.helper == newVersion {
		h.agent = ""
		return errors.New("the helper does not stop")
	}
	h.agent, h.helper = "", ""
	return nil
}

func (h *host) Start() error {
	if h.startFails > 0 {
		h.startFails--
		return errors.New("start")
	}
	v, err := h.u.linked(linkCurrent)
	if err != nil {
		return err
	}
	if h.agent == "" {
		h.agent = v
		h.starts++
		h.ran = append(h.ran, v)
	}
	if h.noSocket {
		return errors.New("socket")
	}
	if h.helper == "" {
		h.helper = v
	}
	return nil
}

func (h *host) Reload() error {
	if h.reloadFails > 0 {
		h.reloadFails--
		return errors.New("reload")
	}
	v, err := h.u.linked(linkCurrent)
	h.loaded = v
	return err
}

func (h *host) StopNow() error {
	if h.helper == oldVersion {
		h.t.Error("the proven helper is stopped by force")
	}
	h.stuck = false
	if h.onKill != nil {
		h.onKill()
		h.onKill = nil
	}
	return h.Stop()
}

func (h *host) RunActive() (bool, error) { return h.runActive, nil }
func (h *host) StartGuard() error {
	if h.guardFails {
		return errors.New("guard")
	}
	h.guardStarted = true
	return nil
}

func (h *host) Look() (Look, error) {
	if h.onLook != nil {
		h.onLook()
	}
	if h.agent != "" && h.restarting[h.agent] {
		h.starts++
	}
	return Look{AgentStart: fmt.Sprint(h.starts), AgentRunning: h.agent != "" && !h.restarting[h.agent],
		AgentStarting: h.agent != "" && h.restarting[h.agent],
		AgentActive:   h.agent != "", HelperRunning: h.helper != "", SocketActive: h.helper != "",
		SocketListening: h.helper != "", HelperFailed: h.helper != "" && h.helperless[h.helper]}, nil
}

func (h *host) event(step string) {
	h.events = append(h.events, step)
	if len(h.events) == h.crashAt {
		panic(powerCut{})
	}
}

const (
	oldVersion = "1.0.0"
	newVersion = "1.1.0"
	updateID   = "upd_1"
)

func (h *host) pack(version string, change func(*agentrelease.Manifest)) Package {
	h.t.Helper()
	programs := agentrelease.Programs(version, "amd64")
	content := map[string]string{programs[0]: "agent " + version, programs[1]: "helper " + version,
		"systemd/x.service": "unit " + version, "doc/a/b": "text"}
	m := &agentrelease.Manifest{Version: version, Commit: strings.Repeat("0a", 20), Layout: Layout, ProtocolMajors: []int64{1},
		Formats: map[string]agentrelease.Format{"update-record": {Reads: []int64{1}, Writes: []int64{1}}}}
	a := agentrelease.Archive{Name: agentrelease.ArchiveName(version, "amd64"), Size: 1, SHA256: strings.Repeat("0a", 32)}
	for path, text := range content {
		sum := sha256.Sum256([]byte(text))
		a.Files = append(a.Files, agentrelease.File{Path: path, Size: int64(len(text)), SHA256: hex.EncodeToString(sum[:]),
			Executable: path == programs[0] || path == programs[1]})
	}
	slices.SortFunc(a.Files, func(x, y agentrelease.File) int { return strings.Compare(x.Path, y.Path) })
	m.Architectures = map[string]agentrelease.Archive{"amd64": a}
	if change != nil {
		change(m)
	}
	data, err := m.Encode()
	if err != nil {
		h.t.Fatal(err)
	}
	signature, _ := json.Marshal(map[string]string{"schema": agentrelease.SignatureSchema, "keyId": h.u.Keys[0].ID,
		"signature": nodecrypto.B64U(ed25519.Sign(h.key, agentrelease.SigningInput(data)))})
	return Package{Manifest: data, Signature: signature, Open: func(f agentrelease.File) (io.ReadCloser, error) {
		path := f.Path
		text, ok := content[path]
		if !ok {
			return nil, os.ErrNotExist
		}
		return io.NopCloser(strings.NewReader(text)), nil
	}}
}

func newHost(t *testing.T) *host {
	t.Helper()
	dir := t.TempDir()
	h := &host{t: t, key: ed25519.NewKeyFromSeed(make([]byte, 32)), restarting: map[string]bool{}, helperless: map[string]bool{}}
	public := h.key.Public().(ed25519.PublicKey)
	h.u = &Updater{Lib: filepath.Join(dir, "lib"), State: filepath.Join(dir, "state"), OwnerUID: os.Getuid(), Arch: "amd64",
		Keys: []agentrelease.Key{{ID: nodecrypto.KeyFingerprint(public), PublicKey: public}}, Units: h, Event: h.event,
		Timings: Timings{Poll: time.Millisecond, Deadline: 60 * time.Millisecond, Settle: 3 * time.Millisecond, Back: 60 * time.Millisecond,
			Lock: 20 * time.Millisecond}}
	if _, err := h.u.Install(filepath.Join(dir, "root"), true, h.pack(oldVersion, nil)); err != nil {
		t.Fatal(err)
	}
	if err := h.Start(); err != nil {
		t.Fatal(err)
	}
	h.events, h.ran = nil, nil
	return h
}

// order names the release p, as the job of an update does.
func order(id string, p Package) Order {
	var m struct{ Version string }
	_ = json.Unmarshal(p.Manifest, &m)
	return Order{ID: id, Version: m.Version, ManifestSHA256: ManifestDigest(p.Manifest)}
}

func (h *host) prepare() error {
	p := h.pack(newVersion, nil)
	_, err := h.u.Prepare(order(updateID, p), p)
	return err
}

func (h *host) confirm() error {
	return h.u.Confirm(updateID, ManifestDigest(h.pack(newVersion, nil).Manifest), h.helper)
}

// confirmWhenWatched is a Control Plane that finds the new version healthy.
func (h *host) confirmWhenWatched() {
	h.onLook = func() {
		if r, _ := h.u.Record(); r != nil && r.State == StateWatching && h.agent == newVersion {
			if err := h.confirm(); err != nil {
				h.t.Errorf("confirm: %v", err)
			}
		}
	}
}

func (h *host) expect(state, reason, version string) {
	h.t.Helper()
	r, err := h.u.Record()
	if err != nil {
		h.t.Fatal(err)
	}
	current, err1 := h.u.linked(linkCurrent)
	guard, err2 := h.u.linked(linkGuard)
	if err1 != nil || err2 != nil {
		h.t.Fatal(err1, err2)
	}
	if r == nil || r.State != state || r.Reason != reason || !r.Closed || current != version || guard != version || h.agent != version || h.loaded != version {
		h.t.Fatalf("record %+v, current %s, guard %s, agent %s, units %s; want %s (%s) with %s", r, current, guard, h.agent, h.loaded, state, reason, version)
	}
}

func TestUpdateIsConfirmed(t *testing.T) {
	h := newHost(t)
	h.confirmWhenWatched()
	if err := h.prepare(); err != nil || !h.guardStarted {
		t.Fatal(err)
	}
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.expect(StateConfirmed, "", newVersion)
	// ADR-0042 §4: each sync before the step that relies on it.
	want := []string{"copied", "staged", "before-write-prepared", "write-prepared", "before-write-switching", "write-switching",
		"stopped", "before-link-current", "link-current", "sync-current", "reloaded", "before-write-watching", "write-watching", "started",
		"before-write-confirmed", "write-confirmed", "before-link-guard", "link-guard", "sync-guard", "reloaded",
		"before-write-confirmed", "write-confirmed"}
	if !slices.Equal(h.events, want) {
		t.Fatalf("steps %v", h.events)
	}
	for path, mode := range map[string]os.FileMode{agentProgram: 0o755, "systemd/x.service": 0o644, manifestFile: 0o644, signatureFile: 0o644} {
		info, err := os.Stat(filepath.Join(h.u.versionDir(newVersion), path))
		if err != nil || info.Mode().Perm() != mode {
			t.Errorf("%s: %v %v", path, info, err)
		}
	}
	// A repeated confirmation changes nothing; the next update removes the
	// version before the previous one.
	if err := h.confirm(); err != nil {
		t.Fatal(err)
	}
	p := h.pack("1.2.0", nil)
	if _, err := h.u.Prepare(order("upd_2", p), p); err != nil {
		t.Fatal(err)
	}
	h.onLook = func() { _ = h.u.Confirm("upd_2", ManifestDigest(p.Manifest), h.helper) }
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(filepath.Join(h.u.Lib, versionsDir))
	if len(entries) != 2 || entries[0].Name() != newVersion || entries[1].Name() != "1.2.0" {
		t.Fatalf("%v", entries)
	}
}

func TestReturn(t *testing.T) {
	for _, c := range []struct {
		name, reason string
		break_       func(*host)
	}{
		{"never confirmed", ReasonNotConfirmed, func(*host) {}},
		{"the agent exits again and again", ReasonAgentRestarts, func(h *host) { h.restarting[newVersion] = true }},
		{"the helper fails", ReasonHelperFailed, func(h *host) { h.helperless[newVersion] = true }},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newHost(t)
			c.break_(h)
			if err := h.prepare(); err != nil {
				t.Fatal(err)
			}
			if err := h.u.Guard(context.Background()); err != nil {
				t.Fatal(err)
			}
			h.expect(StateReturned, c.reason, oldVersion)
			// Too late: the return is final.
			if err := h.u.Confirm(updateID, ManifestDigest(h.pack(newVersion, nil).Manifest), newVersion); err == nil {
				t.Fatal("confirmed after the return")
			}
			// The next try copies the version again.
			if err := h.prepare(); err != nil {
				t.Fatal(err)
			}
		})
	}
	t.Run("the old version does not come back either", func(t *testing.T) {
		h := newHost(t)
		h.restarting[newVersion], h.restarting[oldVersion] = true, true
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateReturnFailed, ReasonAgentRestarts, oldVersion)
	})
	t.Run("a unit does not stop at first", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.onLook = func() { h.stopFails, h.onLook = 3, nil }
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateReturned, ReasonNotConfirmed, oldVersion)
	})
	t.Run("the new helper does not stop", func(t *testing.T) {
		h := newHost(t)
		h.stuck = true
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateReturned, ReasonNotConfirmed, oldVersion)
	})
}

func TestNothingIsSwitched(t *testing.T) {
	t.Run("a run became active", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.runActive = true
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonRunActive, oldVersion)
		if err := h.prepare(); err == nil || len(h.ran) != 0 {
			t.Fatalf("%v, started %v", err, h.ran)
		}
	})
	t.Run("the units do not stop", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.stopFails = 1
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonSwitchFailed, oldVersion)
	})
	t.Run("systemd does not read its units", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.reloadFails = 1 << 30
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonSwitchFailed, oldVersion)
		if len(h.ran) != 0 {
			t.Fatal("the agent was stopped")
		}
	})
	t.Run("the update could not start for a long time", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		past := time.Now().Add(-time.Hour)
		if err := os.Chtimes(filepath.Join(h.u.State, recordName), past, past); err != nil {
			t.Fatal(err)
		}
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonNotStarted, oldVersion)
	})
	t.Run("the guard does not start", func(t *testing.T) {
		h := newHost(t)
		h.guardFails = true
		if err := h.prepare(); err == nil {
			t.Fatal("no error")
		}
		h.expect(StateAbandoned, ReasonGuardNotStarted, oldVersion)
	})
	t.Run("refused packages leave nothing", func(t *testing.T) {
		h := newHost(t)
		good := h.pack(newVersion, nil)
		digest := ManifestDigest(good.Manifest)
		unsigned := good
		unsigned.Signature = h.pack("1.3.0", nil).Signature
		other := good
		other.Open = func(agentrelease.File) (io.ReadCloser, error) {
			return io.NopCloser(strings.NewReader("something else")), nil
		}
		older := h.pack("0.9.0", nil)
		layout := h.pack(newVersion, func(m *agentrelease.Manifest) { m.Layout = Layout + 1 })
		for name, c := range map[string]struct {
			p      Package
			digest string
		}{
			"other manifest": {h.pack("1.3.0", nil), digest}, "signature": {unsigned, digest}, "content": {other, digest},
			"older": {older, ManifestDigest(older.Manifest)}, "layout": {layout, ManifestDigest(layout.Manifest)},
		} {
			began := false
			o := order(updateID, c.p)
			o.ManifestSHA256, o.Begin = c.digest, func() error { began = true; return nil }
			if _, err := h.u.Prepare(o, c.p); err == nil {
				t.Errorf("%s was accepted", name)
			}
			if began != (name == "content") {
				t.Errorf("%s: begin was called: %v", name, began)
			}
		}
		wrong := order(updateID, good)
		wrong.Version = "1.3.0"
		if _, err := h.u.Prepare(wrong, good); err == nil {
			t.Error("the release of another version was accepted")
		}
		refused, stop := order(updateID, good), errors.New("stop")
		refused.Begin = func() error { return stop }
		if _, err := h.u.Prepare(refused, good); !errors.Is(err, stop) {
			t.Error(err)
		}
		if r, err := h.u.Record(); r != nil || err != nil {
			t.Fatalf("%+v %v", r, err)
		}
		if entries, _ := os.ReadDir(filepath.Join(h.u.Lib, versionsDir)); len(entries) != 1 {
			t.Fatalf("%v", entries)
		}
	})
	t.Run("a second update while one is open", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		if err := h.prepare(); err == nil {
			t.Fatal("accepted")
		}
	})
}

func TestConfirmOnlyTheWatchedUpdate(t *testing.T) {
	h := newHost(t)
	digest := ManifestDigest(h.pack(newVersion, nil).Manifest)
	if err := h.u.Confirm(updateID, digest, newVersion); err == nil {
		t.Fatal("without an update")
	}
	if err := h.prepare(); err != nil {
		t.Fatal(err)
	}
	if err := h.u.Confirm(updateID, digest, newVersion); err == nil {
		t.Fatal("before the switch")
	}
	h.onLook = func() {
		for name, c := range map[string][3]string{"id": {"upd_2", digest, newVersion},
			"digest": {updateID, strings.Repeat("0", 64), newVersion}, "the old version": {updateID, digest, oldVersion}} {
			if err := h.u.Confirm(c[0], c[1], c[2]); err == nil {
				t.Errorf("another %s was confirmed", name)
			}
		}
	}
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.expect(StateReturned, ReasonNotConfirmed, oldVersion)
}

// reboot is what a host does after a power cut: the settle unit, then the
// enabled units, then the guard.
func (h *host) reboot() {
	h.t.Helper()
	h.crashAt, h.events, h.stopFails = 0, nil, 0
	h.agent, h.helper = "", ""
	h.loaded, _ = h.u.linked(linkCurrent) // systemd reads the units at the boot
	if err := h.u.Settle(); err != nil {
		h.t.Fatalf("settle: %v", err)
	}
	if err := h.Start(); err != nil {
		h.t.Fatal(err)
	}
	if err := h.u.Guard(context.Background()); err != nil {
		h.t.Fatalf("guard after the restart: %v", err)
	}
}

// untilPowerCut runs an update; it reports whether the power was cut.
func (h *host) untilPowerCut(guard bool) (cut bool) {
	h.t.Helper()
	defer func() {
		if p := recover(); p != nil {
			if _, ok := p.(powerCut); !ok {
				panic(p)
			}
			cut = true
		}
	}()
	if err := h.prepare(); err != nil {
		h.t.Fatal(err)
	}
	if guard {
		if err := h.u.Guard(context.Background()); err != nil {
			h.t.Fatal(err)
		}
	}
	return false
}

// The power is cut at every step of an update that is confirmed and of one
// that returns. (Every completed write counts as durable here; the order of
// the syncs is checked in TestUpdateIsConfirmed.)
func TestPowerCutAtEveryStep(t *testing.T) {
	for _, healthy := range []bool{true, false} {
		for step := 1; ; step++ {
			h := newHost(t)
			if healthy {
				h.confirmWhenWatched()
			} else {
				h.restarting[newVersion] = true
			}
			h.crashAt = step
			if !h.untilPowerCut(true) {
				if step < 15 {
					t.Fatalf("only %d steps", step-1)
				}
				break
			}
			at := h.events[len(h.events)-1]
			startedBefore := slices.Contains(h.ran, newVersion)
			if at == "copied" {
				continue // the next update removes what the copy left
			}
			h.reboot()
			r, err := h.u.Record()
			if err != nil {
				t.Fatal(err)
			}
			if r == nil {
				if at != "staged" && at != "before-write-prepared" {
					t.Fatalf("no record after %s", at)
				}
				continue
			}
			guard, _ := h.u.linked(linkGuard)
			current, _ := h.u.linked(linkCurrent)
			if !r.Closed || guard != current || h.agent != current || h.loaded != current {
				t.Fatalf("after %s: %+v, current %s, guard %s, agent %s, units %s", at, r, current, guard, h.agent, h.loaded)
			}
			if (r.State == StateConfirmed) != (current == newVersion) {
				t.Fatalf("after %s: %s with %s", at, r.State, current)
			}
			if r.State == StateAbandoned && (startedBefore || slices.Contains(h.ran, newVersion)) {
				t.Fatalf("after %s: abandoned, but the new version ran", at)
			}
			if !healthy && current != oldVersion {
				t.Fatalf("after %s: a version nobody confirmed stays", at)
			}
		}
	}
}

func TestGuardStartsAgain(t *testing.T) {
	// The guard's process ends at every step; the units keep running.
	for step := 5; step <= 14; step++ {
		h := newHost(t)
		h.confirmWhenWatched()
		h.crashAt = step
		if !h.untilPowerCut(true) {
			t.Fatal("no end")
		}
		at := h.events[len(h.events)-1]
		h.crashAt, h.events = 0, nil
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatalf("after %s: %v", at, err)
		}
		switch at {
		case "before-write-switching", "write-watching", "started":
			h.expect(StateConfirmed, "", newVersion)
		default:
			h.expect(StateAbandoned, ReasonGuardRestarted, oldVersion)
		}
	}
}

func TestTheThirdWatchReturns(t *testing.T) {
	h := newHost(t)
	h.crashAt = 14 // started
	h.untilPowerCut(true)
	h.crashAt = 0
	h.u.Timings.Deadline = time.Hour
	for watch := 2; watch <= 3; watch++ {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		err := h.u.Guard(ctx)
		cancel()
		if (watch == 2) != errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("watch %d: %v", watch, err)
		}
	}
	h.expect(StateReturned, ReasonWatchRestarts, oldVersion)
}

func TestALostRecord(t *testing.T) {
	h := newHost(t)
	if err := h.prepare(); err != nil {
		t.Fatal(err)
	}
	h.at("started", func() { _ = os.Remove(filepath.Join(h.u.State, recordName)) })
	if err := h.u.Guard(context.Background()); err == nil {
		t.Fatal("the lost record was not reported")
	}
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	if current, _ := h.u.linked(linkCurrent); current != oldVersion || h.agent != oldVersion || h.loaded != oldVersion {
		t.Fatalf("%s, %s runs", current, h.agent)
	}
	// Lost while no guard watched: it is reported again and again.
	if err := h.u.link(linkCurrent, newVersion); err != nil {
		t.Fatal(err)
	}
	if err := h.u.Guard(context.Background()); !errors.Is(err, ErrDamaged) {
		t.Fatal(err)
	}
}

// A person resolves a damaged record while the guard still tries to close it.
func TestAPersonResolvesTheDamagedRecord(t *testing.T) {
	for _, next := range []string{"install", "update"} {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		record := filepath.Join(h.u.State, recordName)
		h.at("started", func() { _ = os.WriteFile(record, nil, 0o600) })
		p, done := h.pack("1.2.0", nil), false
		h.u.Log = func(format string, _ ...any) {
			if done || !strings.HasPrefix(format, "the end of the update cannot be recorded") {
				return
			}
			done = true
			_ = os.Remove(record)
			var err error
			if next == "install" {
				_ = h.Stop()
				_, err = h.u.Install(filepath.Join(filepath.Dir(h.u.Lib), "root"), false, p)
			} else {
				_, err = h.u.Prepare(order("upd_2", p), p)
			}
			if err != nil {
				t.Error(err)
			}
		}
		if err := h.u.Guard(context.Background()); err == nil || !done {
			t.Fatalf("%v, %t", err, done)
		}
		h.onLook = func() {
			if h.agent == "1.2.0" {
				_ = h.u.Confirm("upd_2", ManifestDigest(p.Manifest), h.helper)
			}
		}
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		if current, _ := h.u.linked(linkCurrent); current != "1.2.0" || h.loaded != "1.2.0" {
			t.Fatalf("%s: %s, units %s", next, current, h.loaded)
		}
	}
}

func TestDamagedStateIsNotGuessed(t *testing.T) {
	for name, damage := range map[string]func(h *host) error{
		"record": func(h *host) error {
			return os.WriteFile(filepath.Join(h.u.State, recordName), []byte("{"), 0o600)
		},
		"record of a newer format": func(h *host) error {
			data, _ := os.ReadFile(filepath.Join(h.u.State, recordName))
			return os.WriteFile(filepath.Join(h.u.State, recordName), []byte(strings.Replace(string(data), "/v1", "/v2", 1)), 0o600)
		},
		"link": func(h *host) error {
			_ = os.Remove(filepath.Join(h.u.Lib, linkCurrent))
			return os.Symlink("/etc", filepath.Join(h.u.Lib, linkCurrent))
		},
		"version gone": func(h *host) error {
			_ = os.Remove(filepath.Join(h.u.Lib, linkCurrent))
			_ = os.Symlink("versions/"+newVersion, filepath.Join(h.u.Lib, linkCurrent))
			return os.RemoveAll(h.u.versionDir(oldVersion))
		},
	} {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		if err := damage(h); err != nil {
			t.Fatal(err)
		}
		before, _ := os.Readlink(filepath.Join(h.u.Lib, linkCurrent))
		if err := h.u.Settle(); !errors.Is(err, ErrDamaged) {
			t.Errorf("%s: %v", name, err)
		}
		if after, _ := os.Readlink(filepath.Join(h.u.Lib, linkCurrent)); after != before {
			t.Errorf("%s: the link was changed", name)
		}
	}
}

// full makes every write of the record fail, as on a full disk; links and
// renames still work.
func (h *host) full(on bool) {
	h.u.writeFile = nil
	if on {
		h.u.writeFile = func(string, []byte, os.FileMode) error { return syscall.ENOSPC }
	}
}

// at calls fn once at a step.
func (h *host) at(step string, fn func()) {
	done := false
	h.u.Event = func(now string) {
		if now == step && !done {
			done = true
			fn()
		}
		h.event(now)
	}
}

// Without room for the record the host still goes back, and the return is
// recorded once there is room again.
func TestReturnOnAFullDisk(t *testing.T) {
	h := newHost(t)
	h.restarting[newVersion] = true
	if err := h.prepare(); err != nil {
		t.Fatal(err)
	}
	h.at("before-write-returning", func() { h.full(true) })
	failures := 0
	h.u.Log = func(format string, _ ...any) {
		if strings.HasPrefix(format, "the end of the update cannot be recorded") {
			if failures++; failures == 3 {
				if h.agent != oldVersion {
					t.Errorf("%s runs", h.agent)
				}
				h.full(false)
			}
		}
	}
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	if failures != 3 {
		t.Fatalf("%d failed writes", failures)
	}
	h.expect(StateReturned, ReasonAgentRestarts, oldVersion)
}

// A confirmation that was recorded before the return stands.
func TestConfirmedBeforeAnUnrecordedReturn(t *testing.T) {
	h := newHost(t)
	if err := h.prepare(); err != nil {
		t.Fatal(err)
	}
	h.at("before-write-returning", func() { h.full(true) })
	event := h.u.Event
	h.u.Event = func(step string) {
		if step == "stopped-return" {
			h.full(false)
			if err := h.u.Confirm(updateID, ManifestDigest(h.pack(newVersion, nil).Manifest), newVersion); err != nil {
				t.Errorf("confirm: %v", err)
			}
		}
		event(step)
	}
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.expect(StateConfirmed, "", newVersion)
}

// Nothing closes the record while the agent is down, whatever fails and
// however often the guard ends.
func TestTheAgentComesBack(t *testing.T) {
	t.Run("the guard ends twice in the switch", func(t *testing.T) {
		for second := 1; ; second++ {
			h := newHost(t)
			h.crashAt = 7 // stopped
			h.untilPowerCut(true)
			if h.agent != "" {
				t.Fatal("not at the stop")
			}
			h.crashAt = 7 + second
			if !h.cut(func() error { return h.u.Guard(context.Background()) }) {
				if second < 5 {
					t.Fatalf("only %d steps", second)
				}
				return
			}
			h.crashAt = 0
			if err := h.u.Guard(context.Background()); err != nil {
				t.Fatal(err)
			}
			h.expect(StateAbandoned, ReasonGuardRestarted, oldVersion)
		}
	})
	for name, c := range map[string]struct {
		step string
		fail func(*host)
	}{
		"the start fails in the return":        {"stopped-return", func(h *host) { h.startFails = 3 }},
		"the start fails after the switch":     {"write-watching", func(h *host) { h.startFails = 1 }},
		"the reload fails in the return":       {"stopped-return", func(h *host) { h.reloadFails = 1 }},
		"the reload fails in the switch":       {"stopped", func(h *host) { h.reloadFails = 2 }},
		"reload and start fail in the switch":  {"stopped", func(h *host) { h.reloadFails, h.startFails = 1, 4 }},
		"the way back is not there any longer": {"stopped-return", func(h *host) { _ = os.Remove(filepath.Join(h.u.Lib, linkReturn)) }},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHost(t)
			if err := h.prepare(); err != nil {
				t.Fatal(err)
			}
			h.at(c.step, func() { c.fail(h) })
			for range 4 {
				if h.u.Guard(context.Background()) == nil {
					break
				}
			}
			r, _ := h.u.Record()
			if r.State == StateAbandoned {
				h.expect(StateAbandoned, r.Reason, oldVersion)
			} else {
				h.expect(StateReturned, ReasonNotConfirmed, oldVersion)
			}
		})
	}
	t.Run("the reload fails for good after the switch", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.at("stopped", func() { h.reloadFails = 1 << 30 })
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := h.u.Guard(ctx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		if r, _ := h.u.Record(); r.Closed || h.agent != oldVersion || h.starts != 2 {
			t.Fatalf("%+v, %s runs after %d starts", r, h.agent, h.starts)
		}
		h.reloadFails = 0
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonGuardRestarted, oldVersion)
	})
	t.Run("the settle unit runs during the switch", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.at("stopped", func() {
			if err := h.u.Settle(); err != nil {
				t.Error(err)
			}
		})
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonHostRestarted, oldVersion)
	})
	t.Run("confirmed while the units are stopped", func(t *testing.T) {
		h := newHost(t)
		h.confirmWhenWatched()
		h.crashAt = 16 // write-confirmed
		h.untilPowerCut(true)
		h.crashAt, h.agent, h.helper = 0, "", ""
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateConfirmed, "", newVersion)
	})
	for what, damage := range map[string]func(path string) error{
		"emptied":                         func(path string) error { return os.WriteFile(path, nil, 0o600) },
		"too large":                       func(path string) error { return os.WriteFile(path, make([]byte, 1<<16), 0o600) },
		"not a file":                      func(path string) error { return errors.Join(os.Remove(path), os.Mkdir(path, 0o755)) },
		"in a directory others can write": func(path string) error { return os.Chmod(filepath.Dir(path), 0o777) },
	} {
		for _, step := range []string{"stopped", "started", "stopped-return"} {
			t.Run("the record is "+what+" at "+step, func(t *testing.T) {
				h := newHost(t)
				if err := h.prepare(); err != nil {
					t.Fatal(err)
				}
				h.at(step, func() {
					if err := damage(filepath.Join(h.u.State, recordName)); err != nil {
						t.Error(err)
					}
				})
				ctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
				defer cancel()
				if err := h.u.Guard(ctx); !errors.Is(err, context.DeadlineExceeded) {
					t.Fatal(err)
				}
				current, _ := h.u.linked(linkCurrent)
				if h.agent != oldVersion || h.loaded != oldVersion || current != oldVersion || h.starts > 3 {
					t.Fatalf("%s runs after %d starts, link %s, units %s", h.agent, h.starts, current, h.loaded)
				}
			})
		}
	}
	t.Run("the old version is gone", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.at("stopped-return", func() { _ = os.RemoveAll(h.u.versionDir(oldVersion)) })
		for range 3 {
			if err := h.u.Guard(context.Background()); !errors.Is(err, ErrDamaged) {
				t.Fatal(err)
			}
		}
		if h.agent != "" || len(h.ran) != 1 {
			t.Fatalf("the rejected version was started again: %v", h.ran)
		}
	})
	t.Run("the old units do not stop", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.stopFails = 1 << 30
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonSwitchFailed, oldVersion)
	})
	t.Run("without the socket", func(t *testing.T) {
		h := newHost(t)
		if err := h.prepare(); err != nil {
			t.Fatal(err)
		}
		h.at("stopped-return", func() { h.noSocket = true })
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateReturnFailed, ReasonNotConfirmed, oldVersion)
	})
}

// cut runs fn until the power cut; it reports whether there was one.
func (h *host) cut(fn func() error) (cut bool) {
	h.t.Helper()
	defer func() {
		if p := recover(); p != nil {
			if _, ok := p.(powerCut); !ok {
				panic(p)
			}
			cut = true
		}
	}()
	if err := fn(); err != nil {
		h.t.Fatal(err)
	}
	return false
}

// The settle unit fails at the boot: the agent starts from the link of the
// new version. The guard stops it before it goes back.
func TestSettleFails(t *testing.T) {
	for step := 6; step <= 12; step++ {
		h := newHost(t)
		h.crashAt = step
		h.untilPowerCut(true)
		h.crashAt, h.agent, h.helper = 0, "", ""
		h.loaded, _ = h.u.linked(linkCurrent)
		if err := h.Start(); err != nil {
			t.Fatal(err)
		}
		if err := h.u.Guard(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.expect(StateAbandoned, ReasonGuardRestarted, oldVersion)
	}
	// The link was moved and the units were not read again.
	h := newHost(t)
	h.crashAt = 9 // link-current
	h.untilPowerCut(true)
	h.crashAt, h.reloadFails, h.loaded = 0, 1, newVersion
	if err := h.u.Settle(); err == nil {
		t.Fatal("no error")
	}
	h.agent = ""
	if err := h.Start(); err != nil {
		t.Fatal(err)
	}
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.expect(StateAbandoned, ReasonGuardRestarted, oldVersion)
}

// The new helper hangs while it holds the lock.
func TestTheNewVersionCannotKeepTheLock(t *testing.T) {
	h := newHost(t)
	if err := h.prepare(); err != nil {
		t.Fatal(err)
	}
	h.at("started", func() {
		unlock, err := h.u.lock()
		if err != nil {
			t.Fatal(err)
		}
		h.onKill = unlock
	})
	if err := h.u.Guard(context.Background()); err != nil {
		t.Fatal(err)
	}
	if h.onKill != nil {
		t.Fatal("the lock was never freed")
	}
	h.expect(StateReturned, ReasonNotConfirmed, oldVersion)
}

func TestInstallByHand(t *testing.T) {
	h := newHost(t)
	root := filepath.Join(filepath.Dir(h.u.Lib), "root")
	for path, want := range map[string]string{
		"/usr/bin/exponetdb-node":                         DefaultLib + "/current/exponetdb-node",
		unitDir + unitGuard:                               DefaultLib + "/guard/systemd/" + unitGuard,
		unitDir + "multi-user.target.wants/" + unitSettle: unitDir + unitSettle,
		unitDir + "sockets.target.wants/" + unitSocket:    unitDir + unitSocket,
	} {
		if got, err := os.Readlink(root + path); err != nil || got != want {
			t.Errorf("%s -> %s, %v", path, got, err)
		}
	}
	p := h.pack(newVersion, nil)
	if _, err := h.u.Install(root, false, p); err == nil {
		t.Fatal("installed while the agent runs")
	}
	_ = h.Stop()
	unsigned := p
	unsigned.Signature = nil
	if _, err := h.u.Install(root, false, unsigned); err == nil {
		t.Fatal("installed without a signature")
	}
	if _, err := h.u.Install(root, false, p); err != nil {
		t.Fatal(err)
	}
	// And back again by hand.
	if _, err := h.u.Install(root, false, h.pack(oldVersion, nil)); err != nil {
		t.Fatal(err)
	}
	if v, _ := h.u.linked(linkCurrent); v != oldVersion {
		t.Fatal(v)
	}
}

// A setup that is repeated neither disturbs an update nor takes one back.
func TestRepeatable(t *testing.T) {
	h := newHost(t)
	for _, v := range []string{oldVersion, newVersion} {
		if err := h.u.Repeatable(v); err != nil {
			t.Fatalf("%s over %s: %v", v, oldVersion, err)
		}
	}
	p := h.pack(newVersion, nil)
	if _, err := h.u.Prepare(order(updateID, p), p); err != nil {
		t.Fatal(err)
	}
	if err := h.u.Repeatable(oldVersion); !errors.Is(err, ErrOpen) {
		t.Fatalf("during an update: %v", err)
	}
	// A record nobody can read stops it too, and the installation by hand;
	// that goes on once the record is moved away (node-runbook.md §12).
	record := filepath.Join(h.u.State, recordName)
	if err := os.WriteFile(record, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = h.Stop()
	root := filepath.Join(filepath.Dir(h.u.Lib), "root")
	if err := h.u.Repeatable(oldVersion); !errors.Is(err, ErrDamaged) {
		t.Fatalf("a damaged record: %v", err)
	}
	if _, err := h.u.Install(root, false, p); !errors.Is(err, ErrDamaged) {
		t.Fatalf("installed over a damaged record: %v", err)
	}
	if err := os.Rename(record, record+".damaged"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.u.Install(root, false, p); err != nil {
		t.Fatal(err)
	}
	if err := h.u.Repeatable(oldVersion); err == nil || !strings.Contains(err.Error(), newVersion) {
		t.Fatalf("%s over %s: %v", oldVersion, newVersion, err)
	}
	if err := h.u.Repeatable(newVersion); err != nil {
		t.Fatal(err)
	}
}

func TestInstallIsRepeated(t *testing.T) {
	h := newHost(t)
	root := filepath.Join(filepath.Dir(h.u.Lib), "root")
	_ = h.Stop()
	p := h.pack(newVersion, nil)
	// It ends at every step and is repeated.
	for step := 1; ; step++ {
		if _, err := h.u.Install(root, false, h.pack(oldVersion, nil)); err != nil {
			t.Fatal(err)
		}
		_ = os.RemoveAll(h.u.versionDir(newVersion))
		h.events, h.crashAt = nil, step
		install := func() error { _, err := h.u.Install(root, false, p); return err }
		done := !h.cut(install)
		h.crashAt = 0
		if !done {
			if err := install(); err != nil {
				t.Fatalf("after %s: %v", h.events[step-1], err)
			}
		}
		current, _ := h.u.linked(linkCurrent)
		guard, _ := h.u.linked(linkGuard)
		if current != newVersion || guard != newVersion || h.loaded != newVersion {
			t.Fatalf("step %d: %s, %s, %s", step, current, guard, h.loaded)
		}
		if done {
			break
		}
	}
	// Damaged files are replaced.
	program := filepath.Join(h.u.versionDir(newVersion), agentProgram)
	if err := os.WriteFile(program, []byte("damaged"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := h.u.Install(root, false, p); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(program); string(data) != "agent "+newVersion {
		t.Fatalf("%q", data)
	}
	// The agent runs as another user from these directories.
	for _, dir := range []string{h.u.Lib, filepath.Join(h.u.Lib, versionsDir), h.u.versionDir(newVersion),
		filepath.Join(h.u.versionDir(newVersion), "systemd")} {
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := h.u.Install(root, false, p); err != nil {
			t.Fatal(err)
		}
		if info, _ := os.Stat(dir); info.Mode().Perm() != 0o755 {
			t.Fatalf("%s: %v", dir, info.Mode())
		}
	}
}
