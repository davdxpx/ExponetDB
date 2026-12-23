package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helper"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperclient"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

// The lab as the Control Plane and as the agent: it signs a job with a job key
// the host trusts, and hands it to the root helper over the real socket. Run
// it as the agent's user.

const (
	installation   = "ins_01JB2Z6G8M4Q7R9T1V3W5X7Y01"
	node           = "nod_01JB2Z6G8M4Q7R9T1V3W5X7Y02"
	operation      = "op_01JB2Z6G8M4Q7R9T1V3W5X7Y03"
	jobKey         = "jobkey_lab"
	stateDirectory = "/var/lib/exponetdb-node"
	socket         = "/run/exponetdb-node/helper.sock"
	crockford      = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
)

var jobSeed = []byte("the update lab's job key; no use")

// writeHost writes the configuration and the helper's trust of an enrolled
// host into dir.
func writeHost(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	cfg, err := json.Marshal(config.Config{Schema: config.Schema, StateDirectory: stateDirectory, HelperSocket: socket,
		AgentUser: "exponetdb-node", DisabledCapabilities: []string{}, Instances: []config.Instance{}})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), cfg, 0o644); err != nil {
		return err
	}
	public := ed25519.NewKeyFromSeed(jobSeed).Public().(ed25519.PublicKey)
	return helper.SaveTrust(filepath.Join(dir, "helper-trust.json"), &helper.Trust{
		Schema: helper.TrustSchema, InstallationID: installation, NodeID: node,
		JobKeys: []state.JobKey{{KeyID: jobKey, PublicKey: nodecrypto.B64U(public)}}})
}

// deliver puts the release in dir where the agent downloads one to.
func deliver(dir string) error {
	manifest, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return err
	}
	signature, err := os.ReadFile(filepath.Join(dir, "manifest.json.sig"))
	if err != nil {
		return err
	}
	m, err := agentrelease.Parse(manifest)
	if err != nil {
		return err
	}
	to := filepath.Join(stateDirectory, helperproto.PackageDirectory)
	if err := os.RemoveAll(to); err != nil {
		return err
	}
	if err := os.Mkdir(to, 0o700); err != nil {
		return err
	}
	files := map[string][]byte{helperproto.PackageManifest: manifest, helperproto.PackageSignature: signature}
	for _, f := range m.Architectures[runtime.GOARCH].Files {
		if files[f.SHA256], err = os.ReadFile(filepath.Join(dir, f.Path)); err != nil {
			return err
		}
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(to, name), data, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// job lets the helper do name (start, status or confirm) with the release in
// dir and prints its answer; updateID names the update to confirm.
func job(name, dir, updateID string) error {
	args := canon.Object{}
	op := helperproto.OpUpdateStatus
	if name != "status" {
		manifest, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
		if err != nil {
			return err
		}
		m, err := agentrelease.Parse(manifest)
		if err != nil {
			return err
		}
		digest := canon.Member{Name: "manifestDigest", Value: canon.String("sha256:" + agentupdate.ManifestDigest(manifest))}
		if name == "start" {
			op, args = helperproto.OpUpdateStart, canon.Object{{Name: "version", Value: canon.String(m.Version)}, digest}
		} else {
			op, args = helperproto.OpUpdateConfirm, canon.Object{{Name: "updateId", Value: canon.String(updateID)}, digest}
		}
	}
	b, err := canon.Canonicalize(args)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(b)
	random := make([]byte, 42)
	if _, err := rand.Read(random); err != nil {
		return err
	}
	id := bytes.Clone(random[16:])
	for i := range id {
		id[i] = crockford[id[i]%32]
	}
	now := time.Now().UTC()
	envelope, err := nodecrypto.SignJobEnvelope(canon.Object{
		{Name: "jobId", Value: canon.String("job_0" + string(id[1:]))},
		{Name: "operationId", Value: canon.String(operation)},
		{Name: "nodeId", Value: canon.String(node)},
		{Name: "capability", Value: canon.Object{{Name: "name", Value: canon.String("agent.update." + name)}, {Name: "major", Value: canon.Number(1)}}},
		{Name: "args", Value: args},
		{Name: "argsHash", Value: canon.String("sha256:" + hex.EncodeToString(sum[:]))},
		{Name: "notBefore", Value: canon.String(now.Add(-time.Second).Format(time.RFC3339))},
		{Name: "expiresAt", Value: canon.String(now.Add(5 * time.Minute).Format(time.RFC3339))},
		{Name: "nonce", Value: canon.String(nodecrypto.B64U(random[:16]))},
		{Name: "issuedAt", Value: canon.String(now.Add(-time.Second).Format(time.RFC3339))},
		{Name: "attempt", Value: canon.Number(1)},
	}, jobKey, jobSeed)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	out, err := (&helperclient.Client{Socket: socket}).Call(ctx, op, envelope)
	if err != nil {
		return err
	}
	b, err = canon.Canonicalize(out)
	if err == nil {
		fmt.Println(string(b))
	}
	return err
}
