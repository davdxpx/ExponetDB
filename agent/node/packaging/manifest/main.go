// Command manifest writes the manifest of one node agent release
// (ADR-0042 §2): the archives and every file in them with size and SHA-256,
// and what an update depends on: the host layout, the protocol majors and the
// formats of the files that outlive a process. The output depends only on its
// inputs, so two builds of one commit give the same bytes, and one signature
// fits both.
//
// Build tool of packaging/build.sh; never shipped, never run on a host.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helper"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/kdigest"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

// layout is the host layout this release is installed in. 1: every file is
// copied to its place (node-runbook.md). A release that needs another link,
// user, directory or form of an operator file without a version (the backup
// repository files) raises it.
const layout = 1

// protocolMajors are the protocol majors the agent offers in hello.
var protocolMajors = []int64{1}

// formats names the format of every file that outlives a process. Several of
// them are read strictly, so one added member is already a new version. A new
// version takes two releases: the first only reads it, the second writes it.
// A file without a schema of its own has its version here.
func formats() (map[string]agentrelease.Format, error) {
	out := map[string]agentrelease.Format{
		// Agent (/var/lib/exponetdb-node).
		"job-journal":   {Reads: []int64{1, journal.Format}, Writes: []int64{journal.Format}},
		"nonce-cache":   {Reads: []int64{1}, Writes: []int64{1}},
		"result-buffer": {Reads: []int64{1}, Writes: []int64{1}},
		// Root helper (/var/lib/exponetdb-node-helper).
		"effect-ledger": {Reads: []int64{1}, Writes: []int64{1}},
	}
	for id, schema := range map[string]string{
		"node-state":           state.StateSchema,
		"node-identity":        state.IdentitySchema,
		"helper-trust":         helper.TrustSchema,
		"effect-ledger-record": helper.LedgerRecordSchema,
		"helper-digest-key":    kdigest.HelperKeySchema,
		"tls-install":          helper.PairRecordSchema,
		// The record and the outcome of a run; its progress, result and
		// cancel files belong to the record's version.
		"engine-run":     helper.RecordSchema,
		"engine-outcome": helper.OutcomeSchema,
	} {
		n, err := schemaVersion(schema)
		if err != nil {
			return nil, err
		}
		out[id] = agentrelease.Format{Reads: []int64{n}, Writes: []int64{n}}
	}
	// The operator's file: read by both programs, written by neither.
	n, err := schemaVersion(config.Schema)
	if err != nil {
		return nil, err
	}
	out["node-config"] = agentrelease.Format{Reads: []int64{n}, Writes: []int64{}}
	return out, nil
}

var schemaRE = regexp.MustCompile(`/v([1-9][0-9]*)$`)

func schemaVersion(schema string) (int64, error) {
	m := schemaRE.FindStringSubmatch(schema)
	if m == nil {
		return 0, fmt.Errorf("the schema %s has no version", schema)
	}
	return strconv.ParseInt(m[1], 10, 32)
}

func main() {
	version := flag.String("version", "", "release version")
	commit := flag.String("commit", "", "commit the release is built from")
	archives := flag.String("archives", "", "directory of the archives")
	unpacked := flag.String("unpacked", "", "directory that holds the content of each archive")
	flag.Parse()
	data, err := build(*version, *commit, *archives, *unpacked)
	if err == nil {
		_, err = os.Stdout.Write(data)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "manifest:", err)
		os.Exit(1)
	}
}

func build(version, commit, archives, unpacked string) ([]byte, error) {
	table, err := formats()
	if err != nil {
		return nil, err
	}
	m := agentrelease.Manifest{Version: version, Commit: commit, Layout: layout,
		ProtocolMajors: protocolMajors, Formats: table, Architectures: map[string]agentrelease.Archive{}}
	for _, arch := range []string{"amd64", "arm64"} {
		a := agentrelease.Archive{Name: agentrelease.ArchiveName(version, arch)}
		if a.SHA256, a.Size, err = digest(filepath.Join(archives, a.Name)); err != nil {
			return nil, err
		}
		dir := filepath.Join(unpacked, "exponetdb-node-"+version+"-linux-"+arch)
		if a.Files, err = files(dir); err != nil {
			return nil, err
		}
		m.Architectures[arch] = a
	}
	return m.Encode()
}

func files(dir string) ([]agentrelease.File, error) {
	var out []agentrelease.File
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if !d.Type().IsRegular() {
			return errors.New(path + " is not a regular file")
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		f := agentrelease.File{Path: filepath.ToSlash(rel), Executable: info.Mode()&0o111 != 0}
		f.SHA256, f.Size, err = digest(path)
		out = append(out, f)
		return err
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, err
}

func digest(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, err
}
