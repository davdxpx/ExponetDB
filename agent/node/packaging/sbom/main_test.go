package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func testRelease(t *testing.T) release {
	t.Helper()
	dir := t.TempDir()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{"exponetdb-node-1.2.3-linux-amd64": binary, "unit.service": []byte("abc")} {
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return release{
		version: "1.2.3", commit: strings.Repeat("a", 40), time: time.Unix(1_800_000_000, 0).UTC(), dir: dir,
		binaries: []string{"exponetdb-node-1.2.3-linux-amd64"}, files: []string{"unit.service"},
	}
}

func TestBuildListsFilesAndToolchain(t *testing.T) {
	r := testRelease(t)
	out, err := build(r)
	if err != nil {
		t.Fatal(err)
	}
	var doc document
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatal(err)
	}
	byRef := map[string]component{}
	for _, c := range doc.Components {
		byRef[c.BOMRef] = c
	}
	// The SHA-256 of "abc" (FIPS 180-2).
	if got := byRef["file:unit.service"].Hashes[0].Content; got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Errorf("hash of unit.service: %s", got)
	}
	std := "pkg:golang/stdlib@" + strings.TrimPrefix(runtime.Version(), "go")
	if _, ok := byRef[std]; !ok {
		t.Errorf("no component %s", std)
	}
	for _, d := range doc.Dependencies {
		if _, ok := byRef[d.Ref]; !ok && d.Ref != doc.Metadata.Component.BOMRef {
			t.Errorf("dependency of an unknown component %s", d.Ref)
		}
	}
}

func TestBuildIsDeterministic(t *testing.T) {
	r := testRelease(t)
	first, err := build(r)
	if err != nil {
		t.Fatal(err)
	}
	second, err := build(r)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Error("two documents of one release differ")
	}
}

func TestBuildRefusesAnIncompleteRelease(t *testing.T) {
	r := testRelease(t)
	r.files = append(r.files, "missing")
	if _, err := build(r); err == nil {
		t.Error("a missing file was accepted")
	}
	r = testRelease(t)
	r.binaries = append(r.binaries, "unit.service")
	if _, err := build(r); err == nil {
		t.Error("a file without Go build information was accepted as a binary")
	}
}
