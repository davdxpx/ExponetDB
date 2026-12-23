package helper

import (
	"context"
	"errors"
	"io"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// The update of the agent itself (ADR-0042). A job names a version and the
// digest of its signed manifest; the release comes from the agent's own
// directory, and nothing in it is trusted before the signature and, on the
// root-owned copy, every digest was checked.

const digestPrefix = "sha256:"

// updateIdle refuses a change of the host while an update is in progress, and
// while nobody can tell whether one is.
func (h *Helper) updateIdle() *Refusal {
	if h.Update == nil {
		return nil
	}
	err := h.Update.Idle()
	switch {
	case err == nil:
		return nil
	case errors.Is(err, agentupdate.ErrOpen):
		// Only the guard ends it. A running one is not disturbed; one that a
		// person or a full disk stopped would leave this refusal for ever.
		_ = h.Update.Units.StartGuard()
		return refuse(CodePreconditionFailed, "an update of the agent is in progress")
	}
	return refuse(CodePreconditionFailed, "the record of the agent's last update cannot be read; a person has to resolve it (node-runbook.md, section 12)")
}

func (h *Helper) updater() (*agentupdate.Updater, *Refusal) {
	if h.Update == nil || !h.Update.Offered() {
		return nil, refuse(CodeUnsupported, "this host cannot be updated through ExponetDB: install the release by hand once")
	}
	return h.Update, nil
}

// updateFailed words an error of the update: its texts name versions, states
// and this program's own paths, never content of an unverified file.
func updateFailed(code string, err error) *Refusal {
	var refusal *Refusal
	if errors.As(err, &refusal) {
		return refusal
	}
	text := []rune(err.Error())
	if len(text) > 500 {
		text = text[:500]
	}
	return refuse(code, "%s", string(text))
}

// deliveredPackage opens the release the agent downloaded: regular files only,
// no link followed, names that are fixed or a digest of the verified manifest.
func (h *Helper) deliveredPackage() (agentupdate.Package, *fsafe.Dir, *Refusal) {
	dir, err := fsafe.OpenDir(h.path(h.Config.StateDirectory) + "/" + helperproto.PackageDirectory)
	if err != nil {
		return agentupdate.Package{}, nil, refuse(CodePreconditionFailed, "the agent delivered no release")
	}
	p := agentupdate.Package{Open: func(f agentrelease.File) (io.ReadCloser, error) { return dir.OpenFile(f.SHA256) }}
	p.Manifest, _, err = dir.ReadFile(helperproto.PackageManifest, agentrelease.MaxManifestBytes)
	if err == nil {
		p.Signature, _, err = dir.ReadFile(helperproto.PackageSignature, agentrelease.MaxSignatureBytes)
	}
	if err != nil {
		_ = dir.Close()
		return agentupdate.Package{}, nil, refuse(CodePreconditionFailed, "the delivered manifest or its signature cannot be read")
	}
	return p, dir, nil
}

func updateStart(_ context.Context, h *Helper, job *verify.Job) (canon.Object, *Refusal) {
	var args struct {
		Version        string `json:"version"`
		ManifestDigest string `json:"manifestDigest"`
	}
	if r := decodeArgs(job, &args); r != nil {
		return nil, r
	}
	u, r := h.updater()
	if r != nil {
		return nil, r
	}
	p, dir, r := h.deliveredPackage()
	if r != nil {
		return nil, r
	}
	defer dir.Close()
	code := CodePreconditionFailed
	record, err := u.Prepare(agentupdate.Order{
		ID: job.JobID, Version: args.Version, ManifestSHA256: strings.TrimPrefix(args.ManifestDigest, digestPrefix),
		Begin: func() error {
			if r := h.admitEffect(OpUpdateStart, job); r != nil {
				return r
			}
			code = CodeFailed
			return nil
		},
	}, p)
	if err != nil {
		return nil, updateFailed(code, err)
	}
	return canon.Object{
		{Name: "updateId", Value: canon.String(record.ID)},
		{Name: "fromVersion", Value: canon.String(record.From)},
		{Name: "toVersion", Value: canon.String(record.To)},
	}, nil
}

// updateStatus answers with this helper's own version and the last update.
func updateStatus(_ context.Context, h *Helper, _ *verify.Job) (canon.Object, *Refusal) {
	u, r := h.updater()
	if r != nil {
		return nil, r
	}
	record, err := u.Record()
	if err != nil {
		return nil, updateFailed(CodeFailed, err)
	}
	last := canon.Value(canon.Null{})
	if record != nil {
		reason := canon.Value(canon.Null{})
		if record.Reason != "" {
			reason = canon.String(record.Reason)
		}
		last = canon.Object{
			{Name: "updateId", Value: canon.String(record.ID)},
			{Name: "state", Value: canon.String(record.State)},
			{Name: "fromVersion", Value: canon.String(record.From)},
			{Name: "toVersion", Value: canon.String(record.To)},
			{Name: "manifestDigest", Value: canon.String(digestPrefix + record.ManifestSHA256)},
			{Name: "reason", Value: reason},
			{Name: "closed", Value: canon.Bool(record.Closed)},
		}
	}
	return canon.Object{{Name: "helperVersion", Value: canon.String(h.Version)}, {Name: "update", Value: last}}, nil
}

// updateConfirm records that ExponetDB ran jobs through this version. Only
// the helper of the version on trial can: its own version is compared.
func updateConfirm(_ context.Context, h *Helper, job *verify.Job) (canon.Object, *Refusal) {
	var args struct {
		UpdateID       string `json:"updateId"`
		ManifestDigest string `json:"manifestDigest"`
	}
	if r := decodeArgs(job, &args); r != nil {
		return nil, r
	}
	u, r := h.updater()
	if r != nil {
		return nil, r
	}
	digest := strings.TrimPrefix(args.ManifestDigest, digestPrefix)
	record, err := u.Record()
	if err != nil {
		return nil, updateFailed(CodeFailed, err)
	}
	if record == nil || record.ID != args.UpdateID || record.ManifestSHA256 != digest || record.To != h.Version {
		return nil, refuse(CodePreconditionFailed, "this is not the update being watched")
	}
	if r := h.admitEffect(OpUpdateConfirm, job); r != nil {
		return nil, r
	}
	if err := u.Confirm(args.UpdateID, digest, h.Version); err != nil {
		return nil, updateFailed(CodeFailed, err)
	}
	return canon.Object{
		{Name: "updateId", Value: canon.String(args.UpdateID)},
		{Name: "version", Value: canon.String(h.Version)},
	}, nil
}

// ResumeUpdate starts the guard when the record of an update is open: the
// guard, not the helper, decides what becomes of it (ADR-0042 §4).
func (h *Helper) ResumeUpdate() error {
	if h.Update == nil {
		return nil
	}
	if err := h.Update.Idle(); !errors.Is(err, agentupdate.ErrOpen) {
		return err
	}
	return h.Update.Units.StartGuard()
}
