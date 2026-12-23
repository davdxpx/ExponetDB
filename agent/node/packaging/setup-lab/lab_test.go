// Package setuplab holds the two programs of the setup lab (run.sh): one packs
// a release from this tree, the other is a stand-in for ExponetDB's gateway.
// They are tests because the fake gateway is for tests only; without the
// lab's environment they do nothing.
package setuplab

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testgateway"
)

// TestPack writes the manifest of the unpacked release SETUP_LAB_PACK, as a
// download would leave it: beside the directory.
func TestPack(t *testing.T) {
	dir := os.Getenv("SETUP_LAB_PACK")
	if dir == "" {
		t.Skip("only the setup lab packs")
	}
	const arch = "amd64"
	version := os.Getenv("SETUP_LAB_VERSION")
	a := agentrelease.Archive{Name: agentrelease.ArchiveName(version, arch), Size: 1, SHA256: strings.Repeat("0", 64)}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		name, err := filepath.Rel(dir, path)
		sum := sha256.Sum256(data)
		a.Files = append(a.Files, agentrelease.File{Path: name, Size: int64(len(data)), SHA256: hex.EncodeToString(sum[:]),
			Executable: slices.Contains([]string{agentrelease.Programs(version, arch)[0], agentrelease.Programs(version, arch)[1]}, name)})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.SortFunc(a.Files, func(x, y agentrelease.File) int { return strings.Compare(x.Path, y.Path) })
	m := agentrelease.Manifest{Version: version, Commit: strings.Repeat("0", 40), Layout: agentupdate.Layout, ProtocolMajors: []int64{1},
		Formats:       map[string]agentrelease.Format{"update-record": {Reads: []int64{1}, Writes: []int64{1}}},
		Architectures: map[string]agentrelease.Archive{arch: a}}
	data, err := m.Encode()
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(filepath.Dir(dir), "exponetdb-node-"+version+".manifest.json")
	if err := os.WriteFile(name, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestGateway answers like ExponetDB until the lab ends, and writes a token to
// SETUP_LAB_TOKEN.
func TestGateway(t *testing.T) {
	file := os.Getenv("SETUP_LAB_TOKEN")
	if file == "" {
		t.Skip("only the setup lab runs a gateway")
	}
	g := testgateway.New(t, time.Now())
	token, reason := nodecrypto.DecodeToken(g.Token(time.Now().Add(time.Hour)))
	if token == nil {
		t.Fatal(reason)
	}
	token.Gateway = g.URL()
	text, err := nodecrypto.EncodeToken(token)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file+".new", []byte(text+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(file+".new", file); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Hour)
}
