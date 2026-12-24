package agentupdate

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
)

// fixedLinks are the paths outside the layout that lead into it: path, moving
// link, file in the version's directory. They never change with an update.
var fixedLinks = [][3]string{
	{"/usr/bin/exponetdb-node", linkCurrent, agentProgram},
	{"/usr/sbin/exponetdb-node-helper", linkCurrent, helperProgram},
	{"/usr/share/doc/exponetdb-node/node-runbook.md", linkCurrent, "doc/node-runbook.md"},
	{unitDir + unitAgent, linkCurrent, "systemd/" + unitAgent},
	{unitDir + unitHelper, linkCurrent, "systemd/" + unitHelper},
	{unitDir + unitSocket, linkCurrent, "systemd/" + unitSocket},
	{unitDir + unitGuard, linkGuard, "systemd/" + unitGuard},
	{unitDir + unitSettle, linkGuard, "systemd/" + unitSettle},
}

const unitDir = "/etc/systemd/system/"

// enableLinks start the units at boot. They point to the fixed links:
// `systemctl enable` would write a path into one version.
var (
	guardEnableLinks = [][2]string{
		{unitDir + "multi-user.target.wants/" + unitGuard, unitDir + unitGuard},
		{unitDir + "multi-user.target.wants/" + unitSettle, unitDir + unitSettle},
	}
	agentEnableLinks = [][2]string{
		{unitDir + "multi-user.target.wants/" + unitAgent, unitDir + unitAgent},
		{unitDir + "sockets.target.wants/" + unitSocket, unitDir + unitSocket},
	}
)

// Install brings a release into the layout by hand: the first one, one with
// another layout, or a way back. root is "" on a host. With enable the agent
// and the helper's socket start at boot; without it they keep the setting
// they have. The agent and the helper must be stopped; nothing is started.
//
// The caller vouches for the package; its signature is checked when this
// program knows release keys.
func (u *Updater) Install(root string, enable bool, p Package) (*agentrelease.Manifest, error) {
	var m *agentrelease.Manifest
	var err error
	if len(u.Keys) > 0 {
		m, err = agentrelease.Verify(p.Manifest, p.Signature, u.Keys)
	} else {
		m, err = agentrelease.Parse(p.Manifest)
	}
	if err != nil {
		return nil, err
	}
	if m.Layout != Layout {
		return nil, fmt.Errorf("agent update: the release has layout %d, this program installs layout %d; use the release's own program", m.Layout, Layout)
	}
	look, err := u.Units.Look()
	if err != nil {
		return nil, err
	}
	if look.active() {
		return nil, errors.New("agent update: stop exponetdb-node.service, exponetdb-node-helper.socket and exponetdb-node-helper.service first")
	}
	for _, dir := range []string{u.Lib, filepath.Join(u.Lib, versionsDir), u.State} {
		if err := ensureDir(dir); err != nil {
			return nil, err
		}
		if err := u.checkDir(dir); err != nil {
			return nil, err
		}
		// The agent and the engine runs are not root and run programs in here.
		if err := os.Chmod(dir, 0o755); err != nil {
			return nil, err
		}
	}
	unlock, err := u.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	if r, err := u.Record(); err != nil {
		return nil, err
	} else if r != nil && !r.Closed {
		return nil, errors.New("agent update: an update is in progress")
	}
	if active, err := u.Units.RunActive(); err != nil {
		return nil, err
	} else if active {
		return nil, errors.New("agent update: a backup or restore run is active")
	}
	before, err := u.linked(linkCurrent)
	if err != nil {
		return nil, err
	}
	// Also when the version is linked already: an interrupted installation is
	// repeated, and damaged files are replaced. Nothing runs from it now.
	if !u.intact(m, p.Manifest) {
		if err := u.stage(m, p); err != nil {
			return nil, err
		}
	}
	for _, name := range []string{linkGuard, linkCurrent} {
		if err := u.link(name, m.Version); err != nil {
			return nil, err
		}
	}
	links := make([][2]string, 0, len(fixedLinks))
	for _, l := range fixedLinks {
		links = append(links, [2]string{l[0], filepath.Join(DefaultLib, l[1], l[2])})
	}
	links = append(links, guardEnableLinks...)
	for _, l := range agentEnableLinks {
		if _, err := os.Lstat(root + l[0]); enable || err == nil {
			links = append(links, l)
		}
	}
	for _, l := range links {
		if err := ensureDir(filepath.Dir(root + l[0])); err != nil {
			return nil, err
		}
		if err := replaceLink(root+l[0], l[1]); err != nil {
			return nil, err
		}
		if err := fsutil.SyncDir(filepath.Dir(root + l[0])); err != nil {
			return nil, err
		}
	}
	if err := u.Units.Reload(); err != nil {
		return nil, err
	}
	if before == "" {
		before = m.Version
	}
	if err := u.removeVersions(m.Version, before); err != nil {
		u.logf("old versions could not be removed: %v", err)
	}
	return m, nil
}
