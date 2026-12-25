//go:build e2e

package main

import (
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

// Test seam of the end-to-end test of capability operations
// (apps/server/test/agent-capabilities.host.test.ts), compiled only with
// -tags e2e: the host clock counts as synchronized, as in the agent's e2e
// build (CI and container clocks often are not, and the helper would rightly
// refuse every job). The clock is still the real one; only its
// synchronization flag is assumed. Such a build announces itself: its
// version carries the prerelease identifier "e2e", and it says so on
// standard error.
func init() {
	if strings.Contains(version, "-") {
		version += ".e2e"
	} else {
		version += "-e2e"
	}
	e2eCommands = labCommand
	e2eSeams = func(d *deps) {
		fmt.Fprintln(d.stderr, "exponetdb-node-helper: built with end-to-end test seams; never a release build")
		if os.Getenv("EXPONETDB_NODE_E2E_CLOCK") == "synchronized" {
			d.clock = assumedSynchronized{}
		}
		if path := os.Getenv("EXPONETDB_NODE_HELPER_E2E_UPDATE"); path != "" {
			d.updater = func() (*agentupdate.Updater, error) { return labUpdater(path) }
		}
		if path := os.Getenv("EXPONETDB_NODE_HELPER_E2E_FAULTS"); path != "" {
			d.boundary = func(op, point string) { fault(path, op, point) }
		}
	}
}

// fault injects one failure at an effect point of the helper (Helper.Boundary)
// for the host scenarios (apps/server/test/host/): the file names
// "<op> <point> crash" or "<op> <point> hold". A crash removes the file (so
// it happens once) and kills the process with SIGKILL, as a host failure
// would; a hold waits while the file says so, then goes on. More lines are
// further failures: a crash removes its line, and the next one is due.
func fault(path, op, point string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	due, next, _ := strings.Cut(string(data), "\n")
	f := strings.Fields(due)
	if len(f) != 3 || f[0] != op || f[1] != point {
		return
	}
	switch f[2] {
	case "crash":
		taken := os.Remove(path)
		if taken == nil && strings.TrimSpace(next) != "" {
			taken = os.WriteFile(path, []byte(next), 0o600)
		}
		if taken == nil {
			_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
			select {}
		}
	case "hold":
		for {
			if now, err := os.ReadFile(path); err != nil || string(now) != string(data) {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
}

type assumedSynchronized struct{}

func (assumedSynchronized) Now() time.Time              { return time.Now() }
func (assumedSynchronized) Synchronized() (bool, error) { return true, nil }

// labUpdater is the updater of the update lab (packaging/update-lab): this
// host's, with the lab's release key and short times from the named file, and
// a hold at one step, so that the lab can cut the power there. The lab orders
// and confirms an update with two commands no release build has.
func labUpdater(path string) (*agentupdate.Updater, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var lab struct {
		PublicKey       string
		DeadlineSeconds int
	}
	if err := json.Unmarshal(data, &lab); err != nil {
		return nil, err
	}
	key, ok := nodecrypto.FromB64UOf(lab.PublicKey, ed25519.PublicKeySize)
	if !ok {
		return nil, fmt.Errorf("%s names no key", path)
	}
	u, err := hostUpdater()
	if err != nil {
		return nil, err
	}
	u.Keys = []agentrelease.Key{{ID: nodecrypto.KeyFingerprint(key), PublicKey: key}}
	u.Timings = agentupdate.Timings{Grace: time.Second, Poll: 200 * time.Millisecond,
		Deadline: time.Duration(lab.DeadlineSeconds) * time.Second, Settle: 2 * time.Second, Back: 10 * time.Second,
		Lock: 3 * time.Second}
	// /run is empty after a restart, and with it the hold is gone.
	const hold, held = "/run/update-lab-hold", "/run/update-lab-held"
	seen := map[string]int{}
	u.Event = func(step string) {
		seen[step]++
		if want, err := os.ReadFile(hold); err == nil && string(want) == fmt.Sprintf("%s %d", step, seen[step]) {
			_ = os.WriteFile(held, want, 0o600)
			for {
				time.Sleep(time.Second)
			}
		}
	}
	return u, nil
}

// labCommand: `lab-prepare DIR` orders the update to the release in DIR
// (archive, manifest.json, manifest.json.sig), `lab-confirm DIR` confirms it.
func labCommand(args []string, d deps) (int, bool) {
	if len(args) != 2 || !strings.HasPrefix(args[0], "lab-") {
		return 0, false
	}
	u, err := d.update()
	if err == nil {
		var p agentupdate.Package
		p, err = packageFrom(args[1], filepath.Join(args[1], "manifest.json"), filepath.Join(args[1], "manifest.json.sig"))
		digest := agentupdate.ManifestDigest(p.Manifest)
		switch {
		case err != nil:
		case args[0] == "lab-prepare":
			var m *agentrelease.Manifest
			if m, err = agentrelease.Parse(p.Manifest); err == nil {
				_, err = u.Prepare(agentupdate.Order{ID: "lab", Version: m.Version, ManifestSHA256: digest}, p)
			}
		default:
			err = u.Confirm("lab", digest, version)
		}
	}
	if err != nil {
		fmt.Fprintln(d.stderr, args[0]+":", err)
		return 1, true
	}
	return 0, true
}
