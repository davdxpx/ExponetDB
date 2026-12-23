package helper

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testrelease"
)

// systemdStub is the part of systemd the helper uses for an update.
type systemdStub struct {
	agentupdate.Units
	guards    int
	runActive bool
}

func (s *systemdStub) StartGuard() error        { s.guards++; return nil }
func (s *systemdStub) RunActive() (bool, error) { return s.runActive, nil }

const oldVersion, newVersion = "1.2.3", "1.3.0"

func release(t *testing.T, version string) testrelease.Release {
	t.Helper()
	r, err := testrelease.New(version, agentupdate.Layout, map[string][]byte{"doc/x.md": []byte("text " + version)})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// updatable gives the helper a host with the layout and oldVersion on it.
func updatable(t *testing.T) (*env, *systemdStub) {
	e := newEnv(t)
	units := &systemdStub{}
	u := &agentupdate.Updater{Lib: e.root + "/lib", State: e.root + "/update-state", OwnerUID: os.Geteuid(),
		Arch: runtime.GOARCH, Keys: testrelease.Keys(), Units: units}
	old := release(t, oldVersion)
	version := filepath.Join(u.Lib, "versions", oldVersion)
	for _, dir := range []string{version, u.State, e.packageDir()} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(version, "manifest.json"), old.Manifest, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, link := range []string{"current", "guard"} {
		if err := os.Symlink("versions/"+oldVersion, filepath.Join(u.Lib, link)); err != nil {
			t.Fatal(err)
		}
	}
	e.h.Update, e.h.Version = u, oldVersion
	return e, units
}

func (e *env) packageDir() string { return e.root + "/var/lib/exponetdb-node/update" }

// deliver puts a release where the agent does.
func (e *env) deliver(r testrelease.Release) {
	e.t.Helper()
	files := map[string][]byte{"manifest.json": r.Manifest, "manifest.json.sig": r.Signature}
	for digest, data := range r.Files {
		files[digest] = data
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(e.packageDir(), name), data, 0o600); err != nil {
			e.t.Fatal(err)
		}
	}
}

func startArgs(r testrelease.Release) canon.Object {
	return canon.Object{{Name: "version", Value: canon.String(r.Version)}, {Name: "manifestDigest", Value: canon.String(r.Digest())}}
}

func confirmArgs(id string, r testrelease.Release) canon.Object {
	return canon.Object{{Name: "updateId", Value: canon.String(id)}, {Name: "manifestDigest", Value: canon.String(r.Digest())}}
}

func (e *env) record() *agentupdate.Record {
	e.t.Helper()
	r, err := e.h.Update.Record()
	if err != nil {
		e.t.Fatal(err)
	}
	return r
}

// setRecord is the guard at work.
func (e *env) setRecord(change func(*agentupdate.Record)) {
	e.t.Helper()
	r := e.record()
	change(r)
	data, _ := json.Marshal(r)
	if err := fsutil.WriteAtomic(filepath.Join(e.h.Update.State, "record.json"), data, 0o600); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) status() canon.Object {
	e.t.Helper()
	out := e.mustCall(OpUpdateStatus, e.job("agent.update.status", canon.Object{}))
	// With the agent's own version it is the capability's result.
	whole := append(canon.Object{{Name: "agentVersion", Value: canon.String(oldVersion)}}, out...)
	if err := e.h.Schema.ValidateResult("agent.update.status@1", whole); err != nil {
		e.t.Fatal(err)
	}
	return out
}

func TestUpdateFromTheOrderToTheConfirmation(t *testing.T) {
	e, units := updatable(t)
	if v, _ := e.status().Get("update"); v != (canon.Null{}) {
		t.Fatalf("%v before the first update", v)
	}
	r := release(t, newVersion)
	e.deliver(r)
	job := e.job("agent.update.start", startArgs(r))
	started := e.mustCall(OpUpdateStart, job)
	if err := e.h.Schema.ValidateResult("agent.update.start@1", started); err != nil {
		t.Fatal(err)
	}
	id := str(started, "updateId")
	if units.guards != 1 || str(started, "fromVersion") != oldVersion || str(started, "toVersion") != newVersion {
		t.Fatalf("%v, %d guards", started, units.guards)
	}
	if rec := e.record(); rec.ID != id || "sha256:"+rec.ManifestSHA256 != r.Digest() || rec.State != agentupdate.StatePrepared {
		t.Fatalf("%+v", rec)
	}
	for digest, data := range r.Files {
		if !strings.HasPrefix(string(data), "helper") {
			continue
		}
		got, err := os.ReadFile(filepath.Join(e.h.Update.Lib, "versions", newVersion, "exponetdb-node-helper"))
		if err != nil || string(got) != string(data) {
			t.Fatalf("%s: %q %v", digest, got, err)
		}
	}
	e.mustRefuse(OpUpdateStart, job, CodePreconditionFailed) // the same job, while it is open

	// While it is open nothing else changes the host; reads go on.
	e.mustRefuse(OpServiceRestart, e.job("postgres.restart", restartArgs()), CodePreconditionFailed)
	e.mustRefuse(OpUpdateStart, e.job("agent.update.start", startArgs(r)), CodePreconditionFailed)
	if units.guards != 4 {
		t.Fatalf("%d guard starts: a refusal makes sure that the guard runs", units.guards)
	}
	e.mustCall(OpTrustInspect, e.job("agent.diagnostics", canon.Object{}))
	units.guards = 1
	if err := e.h.ResumeUpdate(); err != nil || units.guards != 2 {
		t.Fatalf("%v, %d guards", err, units.guards)
	}

	// Only the helper of the new version confirms, only this update, only
	// while it is watched.
	confirm := func() []byte { return e.job("agent.update.confirm", confirmArgs(id, r)) }
	e.mustRefuse(OpUpdateConfirm, confirm(), CodePreconditionFailed)
	e.h.Version = newVersion
	e.mustRefuse(OpUpdateConfirm, confirm(), CodeFailed)
	e.setRecord(func(rec *agentupdate.Record) { rec.State = agentupdate.StateWatching })
	if err := os.Remove(filepath.Join(e.h.Update.Lib, "current")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/"+newVersion, filepath.Join(e.h.Update.Lib, "current")); err != nil {
		t.Fatal(err)
	}
	other := release(t, "1.4.0")
	e.mustRefuse(OpUpdateConfirm, e.job("agent.update.confirm", confirmArgs(id, other)), CodePreconditionFailed)
	e.mustRefuse(OpUpdateConfirm, e.job("agent.update.confirm", confirmArgs("job_01JB2Z6G8M4Q7R9T1V3W5X7Y99", r)), CodePreconditionFailed)
	for range 2 { // again as a new job: nothing changes
		out := e.mustCall(OpUpdateConfirm, confirm())
		if err := e.h.Schema.ValidateResult("agent.update.confirm@1", out); err != nil || str(out, "version") != newVersion {
			t.Fatalf("%v %v", out, err)
		}
		if rec := e.record(); rec.State != agentupdate.StateConfirmed {
			t.Fatalf("%+v", rec)
		}
	}

	e.setRecord(func(rec *agentupdate.Record) { rec.Closed = true })
	if err := e.h.ResumeUpdate(); err != nil || units.guards != 2 {
		t.Fatalf("a closed update started the guard: %v", err)
	}
	last, _ := e.status().Get("update")
	if o := last.(canon.Object); str(o, "state") != "confirmed" || str(o, "updateId") != id {
		t.Fatalf("%v", o)
	}
}

// Every change waits for the end of an update, also one that is added later.
func TestNoOtherEffectWhileAnUpdateIsOpen(t *testing.T) {
	e, _ := updatable(t)
	r := release(t, newVersion)
	e.deliver(r)
	e.mustCall(OpUpdateStart, e.job("agent.update.start", startArgs(r)))
	checked := 0
	for op, o := range operations {
		if !o.effect || op == OpUpdateConfirm {
			continue
		}
		data, err := os.ReadFile("../../../../tooling/fixtures/node-capabilities/" + o.capability + ".args.json")
		if err != nil {
			t.Fatal(err)
		}
		args, err := canon.Parse(data)
		if err != nil {
			t.Fatal(err)
		}
		name, version, _ := strings.Cut(o.capability, "@")
		n, err := strconv.Atoi(version)
		if err != nil {
			t.Fatal(err)
		}
		_, refused := e.call(op, e.job(name, args.(canon.Object), major(n)))
		if refused == nil || !strings.Contains(refused.Message, "an update of the agent is in progress") {
			t.Errorf("%s during an update: %v", op, refused)
		}
		checked++
	}
	if checked < 15 {
		t.Fatalf("%d operations checked", checked)
	}
}

func TestStatusOfAReturnedUpdate(t *testing.T) {
	e, _ := updatable(t)
	r := release(t, newVersion)
	e.deliver(r)
	e.mustCall(OpUpdateStart, e.job("agent.update.start", startArgs(r)))
	e.setRecord(func(rec *agentupdate.Record) {
		rec.State, rec.Reason, rec.Closed = agentupdate.StateReturned, agentupdate.ReasonAgentRestarts, true
	})
	last, _ := e.status().Get("update")
	if o := last.(canon.Object); str(o, "state") != "returned" || str(o, "reason") != "agent_restarts" {
		t.Fatalf("%v", o)
	}
}

// Whatever the agent's user puts into its directory, the helper copies only
// what the release key signed.
func TestUpdateTrustsNothingOfTheAgents(t *testing.T) {
	r := release(t, newVersion)
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, r.Manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	digest := ""
	for d, data := range r.Files {
		if strings.HasPrefix(string(data), "helper") {
			digest = d
		}
	}
	replace := func(path string, with func(string) error) func(*env) error {
		return func(e *env) error {
			full := filepath.Join(e.packageDir(), path)
			if err := os.RemoveAll(full); err != nil {
				return err
			}
			return with(full)
		}
	}
	link := func(path string) error { return os.Symlink(outside, path) }
	write := func(data []byte) func(string) error {
		return func(path string) error { return os.WriteFile(path, data, 0o600) }
	}
	newer := release(t, "1.4.0")
	for name, c := range map[string]struct {
		spoil func(*env) error
		code  string
	}{
		"nothing delivered":      {func(e *env) error { return os.RemoveAll(e.packageDir()) }, CodePreconditionFailed},
		"the directory a link":   {replace("", func(p string) error { return os.Symlink(filepath.Dir(outside), p) }), CodePreconditionFailed},
		"the manifest a link":    {replace("manifest.json", link), CodePreconditionFailed},
		"another manifest":       {replace("manifest.json", write(newer.Manifest)), CodePreconditionFailed},
		"a huge manifest":        {replace("manifest.json", write(make([]byte, agentrelease.MaxManifestBytes+1))), CodePreconditionFailed},
		"a manifest that waits":  {replace("manifest.json", func(p string) error { return syscall.Mkfifo(p, 0o600) }), CodePreconditionFailed},
		"no signature":           {replace("manifest.json.sig", func(string) error { return nil }), CodePreconditionFailed},
		"another signature":      {replace("manifest.json.sig", write(newer.Signature)), CodePreconditionFailed},
		"a file missing":         {replace(digest, func(string) error { return nil }), CodeFailed},
		"a file a link":          {replace(digest, link), CodeFailed},
		"a file that waits":      {replace(digest, func(p string) error { return syscall.Mkfifo(p, 0o600) }), CodeFailed},
		"a file a directory":     {replace(digest, func(p string) error { return os.Mkdir(p, 0o700) }), CodeFailed},
		"a file with more in it": {replace(digest, write(append([]byte("helper "+newVersion), 'x'))), CodeFailed},
		"a file changed":         {replace(digest, write([]byte("HELPER "+newVersion))), CodeFailed},
	} {
		t.Run(name, func(t *testing.T) {
			e, units := updatable(t)
			e.deliver(r)
			if err := c.spoil(e); err != nil {
				t.Fatal(err)
			}
			job := e.job("agent.update.start", startArgs(r))
			e.mustRefuse(OpUpdateStart, job, c.code)
			entries, err := os.ReadDir(filepath.Join(e.h.Update.Lib, "versions"))
			if e.record() != nil || units.guards != 0 || err != nil || len(entries) != 1 {
				t.Fatalf("%+v, %d guards, %v %v", e.record(), units.guards, entries, err)
			}
			// A job refused before its effect can be sent again.
			if err := os.RemoveAll(e.packageDir()); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(e.packageDir(), 0o700); err != nil {
				t.Fatal(err)
			}
			e.deliver(r)
			if c.code == CodeFailed {
				e.mustRefuse(OpUpdateStart, job, CodeReplayed)
			} else {
				e.mustCall(OpUpdateStart, job)
			}
		})
	}
}

func TestUpdateIsRefused(t *testing.T) {
	r := release(t, newVersion)
	start := func(e *env, r testrelease.Release) []byte { return e.job("agent.update.start", startArgs(r)) }
	t.Run("on a host without the layout or without a key", func(t *testing.T) {
		e := newEnv(t)
		e.mustRefuse(OpUpdateStart, start(e, r), CodeUnsupported)
		e, _ = updatable(t)
		e.h.Update.Keys = nil
		e.deliver(r)
		e.mustRefuse(OpUpdateStart, start(e, r), CodeUnsupported)
		e.mustRefuse(OpUpdateStatus, e.job("agent.update.status", canon.Object{}), CodeUnsupported)
	})
	t.Run("backwards, and for another version than the job names", func(t *testing.T) {
		e, _ := updatable(t)
		older := release(t, "1.2.2")
		e.deliver(older)
		e.mustRefuse(OpUpdateStart, start(e, older), CodePreconditionFailed)
		e.deliver(r)
		named := r
		named.Version = "1.4.0"
		e.mustRefuse(OpUpdateStart, start(e, named), CodePreconditionFailed)
	})
	t.Run("beside a backup or restore", func(t *testing.T) {
		e, units := updatable(t)
		units.runActive = true
		e.deliver(r)
		e.mustRefuse(OpUpdateStart, start(e, r), CodePreconditionFailed)
	})
	t.Run("and every change with it while the record cannot be read", func(t *testing.T) {
		e, units := updatable(t)
		if err := os.WriteFile(filepath.Join(e.h.Update.State, "record.json"), []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}
		e.deliver(r)
		e.mustRefuse(OpUpdateStart, start(e, r), CodePreconditionFailed)
		e.mustRefuse(OpServiceRestart, e.job("postgres.restart", restartArgs()), CodePreconditionFailed)
		e.mustRefuse(OpUpdateStatus, e.job("agent.update.status", canon.Object{}), CodeFailed)
		if err := e.h.ResumeUpdate(); err == nil || units.guards != 0 {
			t.Fatalf("%v, %d guards", err, units.guards)
		}
	})
}
