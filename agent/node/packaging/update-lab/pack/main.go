// Command pack writes a release of the update lab (run.sh): the unit files of
// this tree, a stand-in agent, the end-to-end build of the root helper, and a
// manifest signed with a key everybody knows. Such a release is good for
// nothing but the lab: no release build trusts the key.
//
//	pack -version V -agent ok|crash|FILE -helper FILE|broken [-broken-unit NAME] -out DIR
//	pack -settings SECONDS        print the lab's settings with the public key
//	pack -host DIR                write the configuration of an enrolled host
//	pack -deliver DIR             put a release where the agent downloads it to
//	pack -job start|status|confirm [-release DIR] [-update ID]
package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

const arch = "amd64"

var key = ed25519.NewKeyFromSeed([]byte("the update lab's key; worthless."))

func main() {
	version := flag.String("version", "", "version")
	agent := flag.String("agent", "ok", "ok, crash or an agent binary")
	helper := flag.String("helper", "broken", "helper binary, or broken")
	unit := flag.String("broken-unit", "", "name of a unit file without its essential line")
	out := flag.String("out", "", "directory")
	settings := flag.Int("settings", 0, "print the settings with this deadline")
	host := flag.String("host", "", "write an enrolled host's configuration here")
	delivery := flag.String("deliver", "", "deliver the release in this directory")
	jobName := flag.String("job", "", "start, status or confirm")
	release := flag.String("release", "", "the release a job names")
	update := flag.String("update", "", "the update a job confirms")
	flag.Parse()
	public := key.Public().(ed25519.PublicKey)
	if *settings > 0 {
		fmt.Printf(`{"PublicKey":%q,"DeadlineSeconds":%d}`, nodecrypto.B64U(public), *settings)
		return
	}
	var err error
	switch {
	case *host != "":
		err = writeHost(*host)
	case *delivery != "":
		err = deliver(*delivery)
	case *jobName != "":
		err = job(*jobName, *release, *update)
	default:
		err = pack(*version, *agent, *helper, *unit, *out, public)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "pack:", err)
		os.Exit(1)
	}
}

func pack(version, agent, helper, unit, out string, public ed25519.PublicKey) error {
	programs := agentrelease.Programs(version, arch)
	content := map[string][]byte{
		programs[0]:           []byte("#!/bin/sh\nLAB_VERSION=" + version + " exec sleep infinity\n"),
		programs[1]:           []byte("#!/bin/sh\nexit 3\n"),
		"doc/node-runbook.md": []byte("lab\n"),
	}
	switch agent {
	case "ok":
	case "crash":
		content[programs[0]] = []byte("#!/bin/sh\nexit 3\n")
	default:
		data, err := os.ReadFile(agent)
		if err != nil {
			return err
		}
		content[programs[0]] = data
	}
	if helper != "broken" {
		data, err := os.ReadFile(helper)
		if err != nil {
			return err
		}
		content[programs[1]] = data
	}
	units, err := filepath.Glob("packaging/systemd/*")
	if err != nil {
		return err
	}
	for _, path := range units {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if filepath.Base(path) == unit { // systemd cannot load it
			data = []byte(strings.NewReplacer("ExecStart=", "#", "ListenStream=", "#").Replace(string(data)))
		}
		data = []byte(strings.Replace(string(data), "Description=", "Description="+version+" ", 1))
		content["systemd/"+filepath.Base(path)] = append(data, []byte("# "+version+"\n")...)
	}
	a := agentrelease.Archive{Name: agentrelease.ArchiveName(version, arch), Size: 1, SHA256: strings.Repeat("0", 64)}
	for path, data := range content {
		sum := sha256.Sum256(data)
		program := path == programs[0] || path == programs[1]
		a.Files = append(a.Files, agentrelease.File{Path: path, Size: int64(len(data)), SHA256: hex.EncodeToString(sum[:]), Executable: program})
		if err := os.MkdirAll(filepath.Dir(filepath.Join(out, path)), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(out, path), data, 0o644); err != nil {
			return err
		}
	}
	slices.SortFunc(a.Files, func(x, y agentrelease.File) int { return strings.Compare(x.Path, y.Path) })
	m := agentrelease.Manifest{Version: version, Commit: strings.Repeat("0", 40), Layout: agentupdate.Layout, ProtocolMajors: []int64{1},
		Formats:       map[string]agentrelease.Format{"update-record": {Reads: []int64{1}, Writes: []int64{1}}},
		Architectures: map[string]agentrelease.Archive{arch: a}}
	manifest, err := m.Encode()
	if err != nil {
		return err
	}
	signature, err := json.Marshal(map[string]string{"schema": agentrelease.SignatureSchema, "keyId": nodecrypto.KeyFingerprint(public),
		"signature": nodecrypto.B64U(ed25519.Sign(key, agentrelease.SigningInput(manifest)))})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(out, "manifest.json"), manifest, 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(out, "manifest.json.sig"), signature, 0o644)
}
