package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/clock"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helper"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperclient"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

func testDeps(out, errs *bytes.Buffer, agentUID int) deps {
	return deps{
		stdout: out, stderr: errs, ownerUID: os.Geteuid(),
		clock:  &clock.Fixed{T: time.Date(2026, 10, 7, 12, 0, 0, 0, time.UTC), Synced: true},
		runner: helper.ExecRunner{},
		lookupUser: func(name string) (int, int, error) {
			if name != "exponetdb" {
				return 0, 0, errors.New("unknown user")
			}
			return agentUID, os.Getegid(), nil
		},
		listen:  helper.Listen,
		compact: func(l *journal.Ledger) error { return l.Compact(helper.LedgerRetention) },
		updater: func() (*agentupdate.Updater, error) { return &agentupdate.Updater{State: "/nonexistent"}, nil },
	}
}

func writeConfig(t *testing.T, dir, agentUser string) string {
	t.Helper()
	cfg, _ := json.Marshal(config.Config{Schema: config.Schema, StateDirectory: filepath.Join(dir, "agent"),
		HelperSocket: filepath.Join(dir, "helper.sock"), AgentUser: agentUser,
		DisabledCapabilities: []string{}, Instances: []config.Instance{}})
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, cfg, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestVersionAndUsage(t *testing.T) {
	var out, errs bytes.Buffer
	d := testDeps(&out, &errs, os.Geteuid()+1)
	if code := run(context.Background(), []string{"version"}, d); code != 0 || strings.TrimSpace(out.String()) != version+" commit "+commit {
		t.Fatalf("version %d %q", code, out.String())
	}
	if code := run(context.Background(), []string{"shell"}, d); code != 2 {
		t.Fatalf("unknown command %d", code)
	}
}

// TestEngineRunRefusesRootAndNoRun: engine-run never runs as root, and
// names a run only by its id (everything else comes from the run record).
func TestEngineRunRefusesRootAndNoRun(t *testing.T) {
	var out, errs bytes.Buffer
	d := testDeps(&out, &errs, os.Geteuid()+1)
	if code := run(context.Background(), []string{"engine-run", "--run", "../../etc/passwd"}, d); code != 2 {
		t.Fatalf("a path as run id: %d", code)
	}
	if os.Geteuid() == 0 && !strings.Contains(errs.String(), "never runs as root") {
		t.Fatalf("as root: %q", errs.String())
	}
	errs.Reset()
	if code := run(context.Background(), []string{"engine-run", "--run", "run_01M60000000000000000000002", "--config", "/x"}, d); code == 0 {
		t.Fatal("engine-run ran outside its unit")
	}
}

func TestTrustFromAgentState(t *testing.T) {
	dir := t.TempDir()
	agentState := filepath.Join(dir, "agent")
	if err := os.Mkdir(agentState, 0o700); err != nil {
		t.Fatal(err)
	}
	store, err := state.Open(agentState, os.Geteuid())
	if err != nil {
		t.Fatal(err)
	}
	root := []byte("a root certificate")
	sum := sha256.Sum256(root)
	key := nodecrypto.B64U(bytes.Repeat([]byte{7}, 32))
	if err := store.SaveState(&state.State{
		Schema: state.StateSchema, InstallationID: "ins_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z", ServerID: "srv_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z",
		NodeID: "nod_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z", GatewayURL: "https://gateway.exdb.internal:8443",
		GatewayServerName: "gateway.exdb.internal", RootCertificate: nodecrypto.B64U(root),
		RootFingerprint: "sha256:" + hex.EncodeToString(sum[:]),
		JobKeys:         []state.JobKey{{KeyID: "jobkey_2026_10", PublicKey: key}}, EnrolledAt: "2026-10-07T12:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}
	var out, errs bytes.Buffer
	d := testDeps(&out, &errs, os.Geteuid()+1)
	trustPath := filepath.Join(dir, "helper-trust.json")
	if code := run(context.Background(), []string{"trust", "--trust", trustPath}, d); code != 2 {
		t.Fatalf("trust without --agent-state: %d", code)
	}
	// A key the operator did not expect: nothing is written.
	if code := run(context.Background(), []string{"trust", "--agent-state", agentState, "--trust", trustPath,
		"--expect-key", "sha256:" + strings.Repeat("0", 64)}, d); code != 1 {
		t.Fatalf("trust with an unexpected key: %d", code)
	}
	if _, err := os.Stat(trustPath); err == nil {
		t.Fatal("a trust was written for an unexpected key")
	}
	pub, _ := nodecrypto.FromB64UOf(key, 32)
	fp := nodecrypto.KeyFingerprint(pub)
	if code := run(context.Background(), []string{"trust", "--agent-state", agentState, "--trust", trustPath,
		"--expect-key", fp}, d); code != 0 {
		t.Fatalf("trust: %d %s", code, errs.String())
	}
	if !strings.Contains(out.String(), fp) {
		t.Fatalf("the fingerprint is not shown: %q", out.String())
	}
	out.Reset()
	if code := run(context.Background(), []string{"trust", "--show", "--trust", trustPath}, d); code != 0 ||
		!strings.Contains(out.String(), "jobkey_2026_10 "+fp) {
		t.Fatalf("show: %d %q", code, out.String())
	}
	// Root never creates anything in the agent's state.
	entries, _ := os.ReadDir(agentState)
	for _, e := range entries {
		if info, _ := e.Info(); info != nil && info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
			t.Fatalf("%s has another owner", e.Name())
		}
	}
	trust, err := helper.LoadTrust(trustPath, os.Geteuid())
	if err != nil || trust.NodeID != "nod_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z" || len(trust.JobKeys) != 1 || trust.JobKeys[0].PublicKey != key {
		t.Fatalf("trust %+v %v", trust, err)
	}
	if info, _ := os.Stat(trustPath); info.Mode().Perm() != 0o644 {
		t.Fatalf("trust mode %v", info.Mode())
	}
}

func TestServe(t *testing.T) {
	dir := t.TempDir()
	var out, errs bytes.Buffer
	stateDir := filepath.Join(dir, "helper-state")
	args := func(cfg string) []string {
		return []string{"serve", "--config", cfg, "--trust", filepath.Join(dir, "trust.json"), "--state-dir", stateDir}
	}
	if code := run(context.Background(), args(writeConfig(t, dir, "")), testDeps(&out, &errs, os.Geteuid()+1)); code != 1 ||
		!strings.Contains(errs.String(), "agentUser") {
		t.Fatalf("serve without an agent user: %d %q", code, errs.String())
	}
	errs.Reset()
	cfg := writeConfig(t, dir, "exponetdb")
	if code := run(context.Background(), args(cfg), testDeps(&out, &errs, 0)); code != 1 || !strings.Contains(errs.String(), "root") {
		t.Fatalf("serve with a root agent: %d %q", code, errs.String())
	}
	errs.Reset()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int)
	go func() { done <- run(ctx, args(cfg), testDeps(&out, &errs, os.Geteuid()+1)) }()
	socket := filepath.Join(dir, "helper.sock")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if c, err := net.Dial("unix", socket); err == nil {
			_ = c.Close()
			break
		}
		if time.Now().After(deadline) {
			cancel()
			t.Fatalf("the helper did not listen: %s", errs.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	// This test's uid is not the agent's: no answer.
	c := &helperclient.Client{Socket: socket}
	callCtx, callCancel := context.WithTimeout(context.Background(), 5*time.Second)
	_, err := c.Call(callCtx, helperproto.OpServiceStatus, canon.Object{})
	callCancel()
	if !errors.Is(err, helperclient.ErrUnavailable) {
		t.Fatalf("another uid was answered: %v", err)
	}
	cancel()
	if code := <-done; code != 0 {
		t.Fatalf("serve exit %d: %s", code, errs.String())
	}
	for _, d := range []string{stateDir, filepath.Join(stateDir, "staging")} {
		if info, err := os.Stat(d); err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("%s: %v %v", d, info, err)
		}
	}
	if _, err := os.Stat(filepath.Join(stateDir, "effects.log")); err != nil {
		t.Fatal(err)
	}
}

// serveOnce starts serve, waits for its socket, stops it and returns what it
// logged.
func serveOnce(t *testing.T, args []string, change ...func(*deps)) string {
	t.Helper()
	var out, errs bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int)
	d := testDeps(&out, &errs, os.Geteuid()+1)
	for _, c := range change {
		c(&d)
	}
	go func() { done <- run(ctx, args, d) }()
	socket := filepath.Join(filepath.Dir(args[2]), "helper.sock")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if c, err := net.Dial("unix", socket); err == nil {
			_ = c.Close()
			break
		}
		if time.Now().After(deadline) {
			cancel()
			<-done
			t.Fatalf("the helper did not listen: %s", errs.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	if code := <-done; code != 0 {
		t.Fatalf("serve exit %d: %s", code, errs.String())
	}
	return errs.String()
}

// Review finding F7 (replay state): a helper whose effect ledger was lost
// after it was initialized never recreates it; it keeps serving reads and
// refuses every effect (the helper package tests the refusal).
func TestServeNeverRecreatesALostLedger(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "helper-state")
	args := []string{"serve", "--config", writeConfig(t, dir, "exponetdb"), "--trust", filepath.Join(dir, "trust.json"), "--state-dir", stateDir}
	serveOnce(t, args)
	effects := filepath.Join(stateDir, "effects.log")
	if _, err := os.Stat(effects); err != nil {
		t.Fatalf("the first start did not initialize the ledger: %v", err)
	}
	if err := os.Remove(effects); err != nil {
		t.Fatal(err)
	}
	logged := serveOnce(t, args)
	if _, err := os.Stat(effects); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a lost ledger was recreated: %v", err)
	}
	if !strings.Contains(logged, "lost") {
		t.Fatalf("the lost ledger was not logged: %q", logged)
	}

	// `ledger init` is the operator's explicit act for a helper that never
	// performed an effect; it never replaces a ledger.
	var out, errs bytes.Buffer
	d := testDeps(&out, &errs, os.Geteuid()+1)
	initArgs := []string{"ledger", "init", "--state-dir", stateDir, "--trust", args[4]}
	if code := run(context.Background(), initArgs, d); code != 0 || !strings.Contains(out.String(), "initialized") {
		t.Fatalf("ledger init: %d %q %q", code, out.String(), errs.String())
	}
	if info, err := os.Stat(effects); err != nil || info.Size() != 0 {
		t.Fatalf("after ledger init: %v %v", info, err)
	}
	errs.Reset()
	if code := run(context.Background(), initArgs, d); code != 1 || !strings.Contains(errs.String(), "nothing was changed") {
		t.Fatalf("ledger init over a ledger: %d %q", code, errs.String())
	}
	if logged := serveOnce(t, args); strings.Contains(logged, "lost") {
		t.Fatalf("an initialized ledger reported lost: %q", logged)
	}
	errs.Reset()
	if code := run(context.Background(), []string{"ledger"}, d); code != 2 || !strings.Contains(errs.String(), "NEVER PERFORMED AN") {
		t.Fatalf("help: %d %q", code, errs.String())
	}
}

// A ledger that cannot be compacted at the start (a full disk) is said, and
// the helper serves.
func TestServeWithoutCompaction(t *testing.T) {
	dir := t.TempDir()
	args := []string{"serve", "--config", writeConfig(t, dir, "exponetdb"), "--trust", filepath.Join(dir, "trust.json"),
		"--state-dir", filepath.Join(dir, "helper-state")}
	logged := serveOnce(t, args, func(d *deps) {
		d.compact = func(*journal.Ledger) error { return syscall.ENOSPC }
	})
	if !strings.Contains(logged, "could not be compacted: no space left") {
		t.Fatalf("the failed compaction was not logged: %q", logged)
	}
}

// TestServeSettlesTheTLSInstallationFirst: at its start the helper settles
// an interrupted TLS installation before it serves; a record it cannot trust
// is said on standard error for the operator and left as it is, and the
// helper still serves (it refuses every change meanwhile).
func TestServeSettlesTheTLSInstallationFirst(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "helper-state")
	if err := os.Mkdir(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	record := filepath.Join(stateDir, "tls-install.json")
	const damaged = "{\"state\":\"prepared\"\n"
	if err := os.WriteFile(record, []byte(damaged), 0o600); err != nil {
		t.Fatal(err)
	}
	log := serveOnce(t, []string{"serve", "--config", writeConfig(t, dir, "exponetdb"), "--trust", filepath.Join(dir, "trust.json"),
		"--state-dir", stateDir})
	if !strings.Contains(log, record) || !strings.Contains(log, "every change is refused") {
		t.Fatalf("the operator was not told: %q", log)
	}
	if data, err := os.ReadFile(record); err != nil || string(data) != damaged {
		t.Fatalf("the record was changed: %q %v", data, err)
	}
}

// The copies of ended drills are looked for at the start and again, also
// after a time that failed (ADR-0044).
func TestCopiesAreLookedForAgain(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var said []string
	n := 0
	keepSwept(ctx, func(context.Context) (int, error) {
		switch n++; n {
		case 1:
			return 0, errors.New("busy")
		case 2:
			return 1, nil
		}
		cancel()
		return 0, nil
	}, func(format string, args ...any) { said = append(said, fmt.Sprintf(format, args...)) }, time.Millisecond)
	if n != 3 || len(said) != 2 || !strings.Contains(said[1], "1 copies") {
		t.Fatalf("%d %q", n, said)
	}
}
