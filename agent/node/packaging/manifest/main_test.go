package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
)

func write(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func release(t *testing.T) (archives, unpacked string) {
	t.Helper()
	archives, unpacked = t.TempDir(), t.TempDir()
	for _, arch := range []string{"amd64", "arm64"} {
		write(t, filepath.Join(archives, agentrelease.ArchiveName("1.2.3", arch)), "archive "+arch, 0o644)
		dir := filepath.Join(unpacked, "exponetdb-node-1.2.3-linux-"+arch)
		for _, p := range agentrelease.Programs("1.2.3", arch) {
			write(t, filepath.Join(dir, p), p, 0o755)
		}
		write(t, filepath.Join(dir, "systemd", "exponetdb-node.service"), "[Unit]", 0o644)
	}
	return archives, unpacked
}

const commit = "0123456789abcdef0123456789abcdef01234567"

func TestBuild(t *testing.T) {
	archives, unpacked := release(t)
	data, err := build("1.2.3", commit, archives, unpacked)
	if err != nil {
		t.Fatal(err)
	}
	m, err := agentrelease.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(m.Architectures["arm64"].Files); got != 3 {
		t.Fatalf("%d files", got)
	}
	// A release can always be followed by one with the same formats.
	next := *m
	next.Version = "1.2.4"
	if err := agentrelease.CheckReplace(m, &next, "amd64"); err != nil {
		t.Fatal(err)
	}
}

func TestBuildRefusesWhatIsNotAFile(t *testing.T) {
	archives, unpacked := release(t)
	if err := os.Symlink("/etc/passwd", filepath.Join(unpacked, "exponetdb-node-1.2.3-linux-amd64", "link")); err != nil {
		t.Fatal(err)
	}
	if _, err := build("1.2.3", commit, archives, unpacked); err == nil {
		t.Fatal("a symbolic link was accepted")
	}
}

// Pins the table: a changed schema of a file fails here, and whoever changes the
// number reads the rule at formats first. It cannot notice a new file, nor a
// change of the files without a schema (job-journal version 1, nonce-cache,
// result-buffer, effect-ledger), whose numbers are written by hand.
func TestFormats(t *testing.T) {
	table, err := formats()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][2]int64{ // highest version read, version written (0: none)
		"job-journal": {2, 2}, "nonce-cache": {1, 1}, "result-buffer": {1, 1}, "effect-ledger": {1, 1},
		"node-state": {1, 1}, "node-identity": {1, 1}, "helper-trust": {1, 1}, "effect-ledger-record": {1, 1},
		"helper-digest-key": {1, 1}, "node-config": {1, 0}, "tls-install": {1, 1}, "update-record": {1, 1}, "engine-run": {1, 1}, "engine-outcome": {1, 1},
	}
	if len(table) != len(want) {
		t.Fatalf("%d formats, want %d", len(table), len(want))
	}
	for id, w := range want {
		f := table[id]
		var writes int64
		if len(f.Writes) == 1 {
			writes = f.Writes[0]
		}
		if len(f.Reads) == 0 || f.Reads[len(f.Reads)-1] != w[0] || len(f.Writes) > 1 || writes != w[1] {
			t.Errorf("%s: %+v, want %v", id, f, w)
		}
	}
	if _, err := schemaVersion("exponetdb.node-state"); err == nil {
		t.Error("a schema without a version was accepted")
	}
}
