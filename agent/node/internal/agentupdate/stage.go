package agentupdate

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
)

// Package is a release as it was delivered. Nothing in it is trusted before
// its manifest is verified.
type Package struct {
	Manifest  []byte
	Signature []byte
	// Open opens a file the manifest names.
	Open func(f agentrelease.File) (io.ReadCloser, error)
}

// Order is what an update was ordered with.
type Order struct {
	ID string
	// Version and ManifestSHA256 (hex) name the one release it is for.
	Version, ManifestSHA256 string
	// Begin, when set, is called once every check held and before anything
	// on the host changes; its error ends the update there.
	Begin func() error
}

// ManifestDigest is the digest an update is bound to.
func ManifestDigest(manifest []byte) string {
	sum := sha256.Sum256(manifest)
	return hex.EncodeToString(sum[:])
}

// DiskReserve is what stays free on the disk beside a new version: the host's
// database may live on the same one.
const DiskReserve = 256 << 20

// Prepare checks a signed release, copies it next to the installed version and
// opens the record: afterwards the guard switches. The caller holds nothing.
func (u *Updater) Prepare(o Order, p Package) (*Record, error) {
	unlock, err := u.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	if err := u.Idle(); err != nil {
		return nil, err
	}
	installed, err := u.Installed()
	if err != nil {
		return nil, err
	}
	if guard, err := u.linked(linkGuard); err != nil {
		return nil, err
	} else if guard != installed.Version {
		return nil, fmt.Errorf("%w: the installed version is not the confirmed one", ErrDamaged)
	}
	if ManifestDigest(p.Manifest) != o.ManifestSHA256 {
		return nil, errors.New("agent update: this is not the manifest the update was ordered with")
	}
	next, err := agentrelease.Verify(p.Manifest, p.Signature, u.Keys)
	if err != nil {
		return nil, err
	}
	if next.Version != o.Version {
		return nil, errors.New("agent update: the release has another version than the ordered one")
	}
	if err := agentrelease.CheckReplace(installed, next, u.Arch); err != nil {
		return nil, err
	}
	if active, err := u.Units.RunActive(); err != nil {
		return nil, err
	} else if active {
		return nil, errors.New("agent update: a backup or restore run is active")
	}
	if err := u.unused(next.Version); err != nil {
		return nil, err
	}
	var size int64
	for _, f := range next.Architectures[u.Arch].Files {
		size += f.Size
	}
	if err := fsutil.Room(u.Lib, size+DiskReserve); err != nil {
		return nil, fmt.Errorf("agent update: no room for the new version: %w", err)
	}
	if o.Begin != nil {
		if err := o.Begin(); err != nil {
			return nil, err
		}
	}
	if err := u.stage(next, p); err != nil {
		return nil, err
	}
	var r Record
	prepared := Record{ID: o.ID, State: StatePrepared, From: installed.Version, To: next.Version, ManifestSHA256: o.ManifestSHA256}
	if err := u.write(&r, prepared); err != nil {
		if now, _ := u.Record(); now != nil && now.ID == o.ID && !now.Closed {
			// It is there although its write was not completed.
			err = errors.Join(err, u.end(now, StateAbandoned, ReasonGuardNotStarted))
		}
		return nil, err
	}
	if err := u.Units.StartGuard(); err != nil {
		return nil, errors.Join(fmt.Errorf("agent update: the guard did not start: %w", err),
			u.end(&r, StateAbandoned, ReasonGuardNotStarted))
	}
	return &r, nil
}

// stage copies a verified release into its own directory below versions/,
// checking every file on the copy. The directory appears under its name only
// when it is complete and durable.
func (u *Updater) stage(m *agentrelease.Manifest, p Package) error {
	a, ok := m.Architectures[u.Arch]
	if !ok {
		return errors.New("agent update: no package for this architecture")
	}
	versions := filepath.Join(u.Lib, versionsDir)
	for _, dir := range []string{u.Lib, versions} {
		if err := u.checkDir(dir); err != nil {
			return err
		}
	}
	entries, err := os.ReadDir(versions)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), stagePrefix) { // an interrupted copy
			if err := os.RemoveAll(filepath.Join(versions, e.Name())); err != nil {
				return err
			}
		}
	}
	suffix, err := randomName()
	if err != nil {
		return err
	}
	tmp := filepath.Join(versions, stagePrefix+suffix)
	done := false
	defer func() {
		if !done {
			_ = os.RemoveAll(tmp)
		}
	}()
	dirs := []string{tmp}
	if err := makeDir(tmp); err != nil {
		return err
	}
	made := map[string]bool{".": true}
	for _, f := range a.Files {
		path := installedPath(m.Version, u.Arch, f.Path)
		parts := strings.Split(filepath.Dir(path), "/")
		for i := range parts {
			dir := filepath.Join(parts[:i+1]...)
			if made[dir] {
				continue
			}
			if err := makeDir(filepath.Join(tmp, dir)); err != nil {
				return err
			}
			made[dir] = true
			dirs = append(dirs, filepath.Join(tmp, dir))
		}
		if err := copyFile(filepath.Join(tmp, path), f, p.Open); err != nil {
			return err
		}
	}
	files := map[string][]byte{manifestFile: p.Manifest}
	if len(p.Signature) > 0 {
		files[signatureFile] = p.Signature
	}
	for name, data := range files {
		if err := fsutil.WriteOnce(filepath.Join(tmp, name), data, 0o644); err != nil {
			return err
		}
	}
	u.event("copied")
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := fsutil.SyncDir(dirs[i]); err != nil {
			return err
		}
	}
	// A copy that is there already is replaced instead of trusted.
	if err := os.RemoveAll(u.versionDir(m.Version)); err != nil {
		return err
	}
	if err := os.Rename(tmp, u.versionDir(m.Version)); err != nil {
		return err
	}
	done = true
	if err := fsutil.SyncDir(versions); err != nil {
		return err
	}
	u.event("staged")
	return nil
}

// intact reports whether a version lies on the host exactly as its release
// describes it.
func (u *Updater) intact(m *agentrelease.Manifest, manifest []byte) bool {
	dir := u.versionDir(m.Version)
	data, err := fsutil.ReadLimited(filepath.Join(dir, manifestFile), agentrelease.MaxManifestBytes)
	if err != nil || string(data) != string(manifest) {
		return false
	}
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(stat.Uid) != u.OwnerUID || d.IsDir() && info.Mode().Perm() != 0o755 {
			return ErrDamaged
		}
		return nil
	})
	if err != nil {
		return false
	}
	for _, f := range m.Architectures[u.Arch].Files {
		in, err := os.Open(filepath.Join(dir, installedPath(m.Version, u.Arch, f.Path)))
		if err != nil {
			return false
		}
		h := sha256.New()
		n, err := io.Copy(h, io.LimitReader(in, f.Size+1))
		info, err2 := in.Stat()
		_ = in.Close()
		if err != nil || err2 != nil || n != f.Size || hex.EncodeToString(h.Sum(nil)) != f.SHA256 ||
			info.Mode().Perm() != fileMode(f) {
			return false
		}
	}
	return true
}

func fileMode(f agentrelease.File) os.FileMode {
	if f.Executable {
		return 0o755
	}
	return 0o644
}

// unused refuses to touch a version a link names.
func (u *Updater) unused(version string) error {
	for _, name := range []string{linkCurrent, linkGuard} {
		now, err := u.linked(name)
		if err != nil {
			return err
		}
		if now == version {
			return fmt.Errorf("agent update: version %s is in use", version)
		}
	}
	return nil
}

// makeDir creates a directory with mode 0755 whatever the umask is.
func makeDir(path string) error {
	if err := os.Mkdir(path, 0o755); err != nil {
		return err
	}
	return os.Chmod(path, 0o755)
}

// copyFile copies exactly the file the manifest names, synced, or fails.
func copyFile(to string, f agentrelease.File, open func(agentrelease.File) (io.ReadCloser, error)) error {
	in, err := open(f)
	if err != nil {
		return fmt.Errorf("agent update: %s: %w", f.Path, err)
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(in, f.Size+1))
	if err != nil {
		return fmt.Errorf("agent update: %s: %w", f.Path, err)
	}
	if n != f.Size || hex.EncodeToString(h.Sum(nil)) != f.SHA256 {
		return fmt.Errorf("agent update: %s is not the file the manifest names", f.Path)
	}
	if err := out.Chmod(fileMode(f)); err != nil {
		return err
	}
	return out.Sync()
}
