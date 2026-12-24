package agentupdate

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
)

// Layout is the number of the layout this program works with (ADR-0042 §1).
// 1 was every file copied to its place. A release that needs another link,
// user, directory or form of an operator file without a version (the backup
// repository files) raises it.
const Layout = 2

// Where the layout lies on a host.
const (
	DefaultLib   = "/usr/lib/exponetdb-node"
	DefaultState = "/var/lib/exponetdb-node-update"
)

// The two moving links: current is what the agent and the helper run, guard
// the last confirmed version, which the guard's units run.
const (
	linkCurrent = "current"
	linkGuard   = "guard"
	// linkReturn names the version to return to; the return renames it onto
	// current, which needs no room on the disk.
	linkReturn  = "return"
	versionsDir = "versions"
	stagePrefix = ".staging-"
	oldLink     = ".link-"
)

// Names in a version's directory that differ from the archive's.
const (
	agentProgram  = "exponetdb-node"
	helperProgram = "exponetdb-node-helper"
	manifestFile  = "manifest.json"
	signatureFile = "manifest.json.sig"
)

func (u *Updater) versionDir(version string) string {
	return filepath.Join(u.Lib, versionsDir, version)
}

// installedPath is where a file of the archive lies in a version's directory:
// the programs without version and architecture in their names, so that fixed
// links reach them.
func installedPath(version, arch, path string) string {
	switch path {
	case agentrelease.Programs(version, arch)[0]:
		return agentProgram
	case agentrelease.Programs(version, arch)[1]:
		return helperProgram
	}
	return path
}

// linked returns the version a moving link names; "" when the link is missing.
func (u *Updater) linked(name string) (string, error) {
	target, err := os.Readlink(filepath.Join(u.Lib, name))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if errors.Is(err, syscall.EINVAL) {
		return "", fmt.Errorf("%w: %s is not a link", ErrDamaged, name)
	}
	if err != nil {
		return "", err
	}
	version, ok := strings.CutPrefix(target, versionsDir+"/")
	if !ok || !agentrelease.ValidVersion(version) {
		return "", fmt.Errorf("%w: the link %s names no version", ErrDamaged, name)
	}
	return version, nil
}

// readyReturn lays the link of the way back ready, durably.
func (u *Updater) readyReturn(version string) error {
	if err := replaceLink(filepath.Join(u.Lib, linkReturn), versionsDir+"/"+version); err != nil {
		return err
	}
	return fsutil.SyncDir(u.Lib)
}

// link points a moving link at a version, durably, also when it is right
// already: the rename may not be durable yet.
func (u *Updater) link(name, version string) error {
	now, err := u.linked(name)
	if err != nil {
		return err
	}
	if now != version {
		if _, err := os.Stat(filepath.Join(u.versionDir(version), helperProgram)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		} else if err != nil {
			return fmt.Errorf("%w: version %s is not on this host", ErrDamaged, version)
		}
		u.event("before-link-" + name)
		path := filepath.Join(u.Lib, name)
		if ready, err := u.linked(linkReturn); err == nil && ready == version && name == linkCurrent {
			err = os.Rename(filepath.Join(u.Lib, linkReturn), path)
			if err != nil {
				return err
			}
		} else if err := replaceLink(path, versionsDir+"/"+version); err != nil {
			return err
		}
		u.event("link-" + name)
	}
	if err := fsutil.SyncDir(u.Lib); err != nil {
		return err
	}
	u.event("sync-" + name)
	return nil
}

// replaceLink makes path a symbolic link to target by an atomic rename. It
// does not sync the directory.
func replaceLink(path, target string) error {
	suffix, err := randomName()
	if err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(path), oldLink+suffix)
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// ensureDir makes a directory and its missing parents, durably and with mode
// 0755 whatever the umask is.
func ensureDir(path string) error {
	if _, err := os.Stat(path); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := ensureDir(filepath.Dir(path)); err != nil {
		return err
	}
	if err := makeDir(path); err != nil {
		return err
	}
	return fsutil.SyncDir(filepath.Dir(path))
}

func randomName() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// checkDir refuses a directory that somebody else than its owner may change.
func (u *Updater) checkDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || int(st.Uid) != u.OwnerUID || info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%w: %s must be a directory only uid %d can change", ErrDamaged, path, u.OwnerUID)
	}
	return nil
}

// Offered reports whether this host can be updated through ExponetDB: it has
// the layout and the program trusts a release key.
func (u *Updater) Offered() bool {
	current, err := u.linked(linkCurrent)
	return len(u.Keys) > 0 && err == nil && current != ""
}

// Installed returns the manifest of the version current names.
func (u *Updater) Installed() (*agentrelease.Manifest, error) {
	version, err := u.linked(linkCurrent)
	if err != nil {
		return nil, err
	}
	if version == "" {
		return nil, errors.New("agent update: this host has no layout for updates; install the release by hand once")
	}
	return u.manifestOf(version)
}

func (u *Updater) manifestOf(version string) (*agentrelease.Manifest, error) {
	data, err := fsutil.ReadLimited(filepath.Join(u.versionDir(version), manifestFile), agentrelease.MaxManifestBytes)
	if err != nil {
		return nil, fmt.Errorf("agent update: the manifest of %s: %w", version, err)
	}
	m, err := agentrelease.Parse(data)
	if err != nil || m.Version != version {
		return nil, fmt.Errorf("%w: the manifest of %s is not its own", ErrDamaged, version)
	}
	return m, nil
}

// removeVersions removes every version except the named ones, what an
// interrupted copy left, and temporary links.
func (u *Updater) removeVersions(keep ...string) error {
	dir := filepath.Join(u.Lib, versionsDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	kept := map[string]bool{}
	for _, v := range keep {
		kept[v] = true
	}
	for _, e := range entries {
		if !kept[e.Name()] {
			if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
				return err
			}
		}
	}
	return u.removeLeftLinks()
}

func (u *Updater) removeLeftLinks() error {
	entries, err := os.ReadDir(u.Lib)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), oldLink) || e.Name() == linkReturn {
			if err := os.Remove(filepath.Join(u.Lib, e.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}
