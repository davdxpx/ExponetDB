package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
)

// hostUpdater works on this host with the release keys built into this
// program.
func hostUpdater() (*agentupdate.Updater, error) {
	keys, err := agentrelease.Keys()
	if err != nil {
		return nil, err
	}
	return &agentupdate.Updater{
		Lib: agentupdate.DefaultLib, State: agentupdate.DefaultState, OwnerUID: 0, Arch: runtime.GOARCH,
		Keys: keys, Units: agentupdate.Systemd{}, Timings: agentupdate.DefaultTimings,
	}, nil
}

func (d deps) update() (*agentupdate.Updater, error) {
	u, err := d.updater()
	if err != nil {
		return nil, err
	}
	u.Log = func(format string, args ...any) { fmt.Fprintf(d.stderr, format+"\n", args...) }
	return u, nil
}

// updateCommand runs one of the two update units.
func updateCommand(ctx context.Context, command string, d deps) int {
	u, err := d.update()
	if err == nil {
		if command == "update-settle" {
			err = u.Settle()
		} else {
			err = u.Guard(ctx)
		}
	}
	if err != nil {
		fmt.Fprintf(d.stderr, "%s: %v\n", command, err)
		return 1
	}
	return 0
}

// packageFrom reads a release from its unpacked archive and the manifest next
// to it.
func packageFrom(dir, manifest, signature string) (agentupdate.Package, error) {
	data, err := fsutil.ReadLimited(manifest, agentrelease.MaxManifestBytes)
	if err != nil {
		return agentupdate.Package{}, err
	}
	p := agentupdate.Package{Manifest: data, Open: func(f agentrelease.File) (io.ReadCloser, error) {
		return os.Open(filepath.Join(dir, f.Path))
	}}
	if signature != "" {
		p.Signature, err = fsutil.ReadLimited(signature, agentrelease.MaxSignatureBytes)
	}
	return p, err
}

// installCommand installs a release by hand (node-runbook.md).
func installCommand(dir, manifest, signature string, enable bool, d deps) int {
	if dir == "" || manifest == "" {
		fmt.Fprintln(d.stderr, "install: --from and --manifest are required")
		return 2
	}
	u, err := d.update()
	if err != nil {
		fmt.Fprintln(d.stderr, "install:", err)
		return 1
	}
	p, err := packageFrom(dir, manifest, signature)
	if err != nil {
		fmt.Fprintln(d.stderr, "install:", err)
		return 1
	}
	m, err := u.Install("", enable, p)
	if err != nil {
		fmt.Fprintln(d.stderr, "install:", err)
		return 1
	}
	fmt.Fprintf(d.stdout, "version %s is installed; start exponetdb-node-helper.socket and exponetdb-node.service\n", m.Version)
	return 0
}
