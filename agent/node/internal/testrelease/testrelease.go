// Package testrelease builds small signed releases of the node agent for the
// tests of its update (ADR-0042). Its key is known to everybody and trusted by
// no release build.
package testrelease

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"runtime"
	"slices"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

var key = ed25519.NewKeyFromSeed([]byte("a test release key; good for none"[:32]))

// Keys are what a program under test trusts.
func Keys() []agentrelease.Key {
	public := key.Public().(ed25519.PublicKey)
	return []agentrelease.Key{{ID: nodecrypto.KeyFingerprint(public), PublicKey: public}}
}

// Release is a signed release for this architecture.
type Release struct {
	Version   string
	Manifest  []byte
	Signature []byte
	// Files by their SHA-256 in hex.
	Files map[string][]byte
}

// Digest is the manifest's digest as a job names it.
func (r Release) Digest() string {
	sum := sha256.Sum256(r.Manifest)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// New builds a release whose files have the given content beside the programs.
func New(version string, layout int64, more map[string][]byte) (Release, error) {
	arch := runtime.GOARCH
	programs := agentrelease.Programs(version, arch)
	content := map[string][]byte{programs[0]: []byte("agent " + version), programs[1]: []byte("helper " + version)}
	for path, data := range more {
		content[path] = data
	}
	r := Release{Version: version, Files: map[string][]byte{}}
	a := agentrelease.Archive{Name: agentrelease.ArchiveName(version, arch), Size: 1, SHA256: strings.Repeat("0a", 32)}
	for path, data := range content {
		sum := sha256.Sum256(data)
		digest := hex.EncodeToString(sum[:])
		r.Files[digest] = data
		a.Files = append(a.Files, agentrelease.File{Path: path, Size: int64(len(data)), SHA256: digest,
			Executable: path == programs[0] || path == programs[1]})
	}
	slices.SortFunc(a.Files, func(x, y agentrelease.File) int { return strings.Compare(x.Path, y.Path) })
	m := agentrelease.Manifest{Version: version, Commit: strings.Repeat("0a", 20), Layout: layout, ProtocolMajors: []int64{1},
		Formats:       map[string]agentrelease.Format{"update-record": {Reads: []int64{1}, Writes: []int64{1}}},
		Architectures: map[string]agentrelease.Archive{arch: a}}
	var err error
	if r.Manifest, err = m.Encode(); err != nil {
		return r, err
	}
	r.Signature, err = json.Marshal(map[string]string{"schema": agentrelease.SignatureSchema, "keyId": Keys()[0].ID,
		"signature": nodecrypto.B64U(ed25519.Sign(key, agentrelease.SigningInput(r.Manifest)))})
	return r, err
}
