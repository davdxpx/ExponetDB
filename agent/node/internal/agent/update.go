package agent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
	"github.com/davdxpx/ExponetDB/agent/node/internal/transport"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// The update of the agent itself (ADR-0042). The agent only fetches the
// release and passes the signed job on; the root helper decides, and the
// guard of the installed version switches after this job was answered.

const (
	// pieceBytes is the size of a piece (contracts packagePieceBytes).
	pieceBytes = 512 * 1024
	// downloadLimit leaves the helper the rest of the job's run limit.
	downloadLimit = 10 * time.Minute
)

type updateStart struct{ a *Agent }

func (updateStart) Key() string        { return "agent.update.start@1" }
func (updateStart) EffectStep() string { return "prepare" }

func (updateStart) Precondition(args canon.Object) error {
	if !agentrelease.ValidVersion(string(asString(member(args, "version")))) {
		return errors.New("the version is not one of a release")
	}
	return nil
}

func (u updateStart) Run(ctx context.Context, job *verify.Job, run *Run) (canon.Object, error) {
	out, err := u.start(ctx, job, run)
	if err != nil {
		// ExponetDB shows only that the host did not begin; the cause is read here.
		u.a.log.Warn("agent update not begun", "jobId", job.JobID, "error", err.Error())
	}
	return out, err
}

func (u updateStart) start(ctx context.Context, job *verify.Job, run *Run) (canon.Object, error) {
	dir := u.a.o.Store.Path(helperproto.PackageDirectory)
	defer func() { _ = os.RemoveAll(dir) }()
	if err := u.download(ctx, job, run, dir); err != nil {
		return nil, err
	}
	if err := run.Step("download", "succeeded", nil); err != nil {
		return nil, err
	}
	return u.a.helperEffect(ctx, helperproto.OpUpdateStart, u.EffectStep(), job, run)
}

// helperEffect lets the helper do a job's one change.
func (a *Agent) helperEffect(ctx context.Context, op, effect string, job *verify.Job, run *Run) (canon.Object, error) {
	if a.o.Helper == nil {
		return nil, errors.New("no helper")
	}
	if err := a.o.Helper.Ready(ctx); err != nil {
		return nil, err
	}
	if err := run.BeginEffect(); err != nil {
		return nil, err
	}
	out, err := a.o.Helper.Call(ctx, op, job.Envelope)
	if err != nil {
		return nil, err
	}
	return out, run.Step(effect, "succeeded", nil)
}

// download puts the release the job names into dir. Its checks only save a
// pointless call: the helper repeats every one on its own copy.
func (u updateStart) download(ctx context.Context, job *verify.Job, run *Run, dir string) error {
	ctx, cancel := context.WithTimeout(ctx, downloadLimit)
	defer cancel()
	if err := os.RemoveAll(dir); err != nil { // an interrupted download
		return err
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		return err
	}
	digest := string(asString(member(job.Args, "manifestDigest")))
	f := fetch{a: u.a, job: job, run: run, dir: dir}
	manifest, err := f.small(ctx, "manifest", digest, helperproto.PackageManifest, agentrelease.MaxManifestBytes)
	if err != nil {
		return err
	}
	if sum := sha256.Sum256(manifest); "sha256:"+hex.EncodeToString(sum[:]) != digest {
		return errors.New("agent update: this is not the manifest the update was ordered with")
	}
	signature, err := f.small(ctx, "signature", digest, helperproto.PackageSignature, agentrelease.MaxSignatureBytes)
	if err != nil {
		return err
	}
	m, err := agentrelease.Verify(manifest, signature, u.a.o.ReleaseKeys)
	if err != nil {
		return err
	}
	if m.Version != string(asString(member(job.Args, "version"))) {
		return errors.New("agent update: the release has another version than the ordered one")
	}
	files := m.Architectures[runtime.GOARCH].Files
	if len(files) == 0 {
		return errors.New("agent update: no package for this architecture")
	}
	var total int64
	for _, file := range files {
		total += file.Size
	}
	// PostgreSQL may live on the same disk.
	if err := fsutil.Room(dir, 2*total+agentupdate.DiskReserve); err != nil {
		return fmt.Errorf("agent update: no room for the download: %w", err)
	}
	done := map[string]bool{}
	for _, file := range files {
		if done[file.SHA256] {
			continue
		}
		done[file.SHA256] = true
		h := sha256.New()
		size, err := f.part(ctx, "file", "sha256:"+file.SHA256, file.SHA256, file.Size, h)
		if err != nil {
			return err
		}
		if size != file.Size || hex.EncodeToString(h.Sum(nil)) != file.SHA256 {
			return fmt.Errorf("agent update: %s is not the file the manifest names", file.Path)
		}
	}
	return nil
}

// fetch reads parts of a release through the job's own session.
type fetch struct {
	a   *Agent
	job *verify.Job
	run *Run
	dir string
}

func (f fetch) small(ctx context.Context, part, digest, name string, max int64) ([]byte, error) {
	if _, err := f.part(ctx, part, digest, name, max, nil); err != nil {
		return nil, err
	}
	return os.ReadFile(filepath.Join(f.dir, name))
}

// part writes one part of at most max bytes into the directory.
func (f fetch) part(ctx context.Context, part, digest, name string, max int64, h hash.Hash) (int64, error) {
	out, err := os.OpenFile(filepath.Join(f.dir, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return 0, err
	}
	defer out.Close()
	w := io.Writer(out)
	if h != nil {
		w = io.MultiWriter(out, h)
	}
	var offset int64
	for {
		data, size, err := f.piece(ctx, part, digest, offset)
		if err != nil {
			return 0, err
		}
		if size > max {
			return 0, fmt.Errorf("agent update: a %s of %d bytes, at most %d are allowed", part, size, max)
		}
		if int64(len(data)) != min(pieceBytes, size-offset) {
			return 0, fmt.Errorf("agent update: the gateway sent an incomplete %s", part)
		}
		if _, err := w.Write(data); err != nil {
			return 0, err
		}
		offset += int64(len(data))
		if offset == size {
			return size, out.Close()
		}
	}
}

// piece asks for one piece, again while the gateway cannot be reached.
func (f fetch) piece(ctx context.Context, part, digest string, offset int64) ([]byte, int64, error) {
	wait := 500 * time.Millisecond
	for {
		if f.run.Canceled() {
			return nil, 0, ErrCanceled
		}
		var resp protocol.JobPackageResponse
		err := f.a.conn().Post(ctx, transport.JobEndpoint(f.job.JobID, "package"), "JobPackageRequest",
			protocol.JobPackageRequest{JobID: f.job.JobID, NodeID: f.job.NodeID, Part: part, Digest: digest, Offset: offset},
			"JobPackageResponse", &resp, transport.MaxRequestBytes)
		if err == nil {
			data, ok := nodecrypto.FromB64U(resp.Data)
			if !ok {
				return nil, 0, errors.New("agent update: the gateway sent no valid piece")
			}
			return data, resp.Size, nil
		}
		var pe *transport.ProtocolError
		if errors.As(err, &pe) && !pe.Retryable || errors.Is(err, transport.ErrRequestInvalid) {
			return nil, 0, fmt.Errorf("agent update: the %s was refused: %w", part, err)
		}
		select {
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.Canceled) {
				return nil, 0, errors.New("agent update: the agent stopped during the download")
			}
			return nil, 0, fmt.Errorf("agent update: the release could not be downloaded in time: %w", err)
		case <-time.After(wait):
		}
		wait = min(wait*2, 10*time.Second)
	}
}

type updateStatus struct{ a *Agent }

func (updateStatus) Key() string                     { return "agent.update.status@1" }
func (updateStatus) EffectStep() string              { return "" }
func (updateStatus) Precondition(canon.Object) error { return nil }

// Run returns the helper's statement with the agent's own version: only both
// together say which version runs on the host.
func (u updateStatus) Run(ctx context.Context, job *verify.Job, run *Run) (canon.Object, error) {
	if u.a.o.Helper == nil {
		return nil, errors.New("no helper")
	}
	out, err := u.a.o.Helper.Call(ctx, helperproto.OpUpdateStatus, job.Envelope)
	if err != nil {
		return nil, err
	}
	result := append(canon.Object{{Name: "agentVersion", Value: canon.String(u.a.version)}}, out...)
	return result, run.Step("collect", "succeeded", nil)
}

type updateConfirm struct{ a *Agent }

func (updateConfirm) Key() string                     { return "agent.update.confirm@1" }
func (updateConfirm) EffectStep() string              { return "confirm" }
func (updateConfirm) Precondition(canon.Object) error { return nil }

func (u updateConfirm) Run(ctx context.Context, job *verify.Job, run *Run) (canon.Object, error) {
	return u.a.helperEffect(ctx, helperproto.OpUpdateConfirm, u.EffectStep(), job, run)
}
