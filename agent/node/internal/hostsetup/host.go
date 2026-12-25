// Package hostsetup connects a database host to ExponetDB in one go: it
// installs the node agent's release, gives the agent its user, its
// configuration and its access to the local PostgreSQL, enrolls the node,
// starts it, and waits until it reached ExponetDB (node-runbook.md §2).
//
// A root-owned record says what was not there before. It is written before
// the first change, so that a setup that broke off can be repeated and a later
// removal takes away nothing the setup did not add.
package hostsetup

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/clock"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helper"
)

// The programs the setup runs besides those of the package and psql.
const (
	systemctl  = "/usr/bin/systemctl"
	journalctl = "/usr/bin/journalctl"
	sysusers   = "/usr/bin/systemd-sysusers"
	tmpfiles   = "/usr/bin/systemd-tmpfiles"
	lsclusters = "/usr/bin/pg_lsclusters"
	getent     = "/usr/bin/getent"
	head       = "/usr/bin/head"
	agentPath  = "/usr/bin/exponetdb-node"
)

// Where the setup and the agent keep their files.
const (
	recordDirectory = "/var/lib/exponetdb-node-setup"
	recordPath      = recordDirectory + "/record.json"
	configDirectory = "/etc/exponetdb-node"
	agentState      = "/var/lib/exponetdb-node"
	engineDirectory = "/var/lib/exponetdb-node-engine"
	postgresConfig  = "/etc/postgresql"

	agentUser    = "exponetdb-node"
	databaseRole = "exponetdb_node"
	identMap     = "exponetdb"
)

// packagedFiles are copied out of the installed version: systemd reads both
// directories itself, so a link into the version is not enough there.
var packagedFiles = map[string]string{
	"/usr/lib/sysusers.d/exponetdb-node.conf":        "sysusers.d/exponetdb-node.conf",
	"/usr/lib/tmpfiles.d/exponetdb-node.conf":        "tmpfiles.d/exponetdb-node.conf",
	"/usr/lib/tmpfiles.d/exponetdb-node-engine.conf": "tmpfiles.d/exponetdb-node-engine.conf",
}

// Command is one program the setup runs, without a shell.
type Command struct {
	Path string
	Args []string
	// UID and GID run it as another user; nil runs it as root.
	User *User
	// DatabaseOptions are the settings psql begins its session with.
	DatabaseOptions string
	// Stdin is given to the program; it may hold the enrollment token.
	Stdin []byte
	// Timeout is one minute when unset.
	Timeout time.Duration
}

// User is an operating system user.
type User struct{ UID, GID int }

// Host is the machine a setup works on; tests replace its parts.
type Host struct {
	// Root is put before every path ("" on a host).
	Root string
	// OwnerUID owns what the setup writes (0 on a host).
	OwnerUID   int
	Clock      clock.Clock
	Run        func(ctx context.Context, c Command) (string, error)
	LookupUser func(name string) (User, error)
	// Reach reports whether the gateway accepts a connection.
	Reach   func(ctx context.Context, gateway string) error
	Updater *agentupdate.Updater
	// Step is called before each step; the seam of the crash tests, nil in a
	// release build.
	Step func(name string)
	// Say tells the person at the terminal what happens.
	Say func(format string, args ...any)
	// ConnectWithin is how long the agent has to reach ExponetDB.
	ConnectWithin time.Duration
}

func (h *Host) path(p string) string { return h.Root + p }

func (h *Host) step(name string) {
	if h.Step != nil {
		h.Step(name)
	}
}

// exists reports whether anything lies at a path, a broken link included.
func (h *Host) exists(p string) (bool, error) {
	_, err := os.Lstat(h.path(p))
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return false, nil
	}
	return err == nil, err
}

// tail keeps the end of a program's error output.
type tail struct{ data []byte }

func (t *tail) Write(p []byte) (int, error) {
	const keep = 2048
	t.data = append(t.data, p...)
	if len(t.data) > keep {
		t.data = append([]byte{}, t.data[len(t.data)-keep:]...)
	}
	return len(p), nil
}

// printable makes a program's words safe for a terminal.
func printable(s string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return ' '
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) || r == '\uFFFD' {
			return -1
		}
		return r
	}, s))
}

// Execute runs a command on a real host: fixed environment, "/" as directory,
// and a process group of its own, so that Ctrl-C at the terminal ends the
// setup between two steps and never half of one.
func Execute(ctx context.Context, c Command) (string, error) {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = time.Minute
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, c.Path, c.Args...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C.UTF-8", "HOME=/", "SYSTEMD_PAGER=", "SYSTEMD_COLORS=0",
		"PGCONNECT_TIMEOUT=10", "PGAPPNAME=exponetdb-node-helper setup"}
	if c.DatabaseOptions != "" {
		cmd.Env = append(cmd.Env, "PGOPTIONS="+c.DatabaseOptions)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if c.User != nil {
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uint32(c.User.UID), Gid: uint32(c.User.GID), Groups: []uint32{}}
	}
	cmd.Stdin = bytes.NewReader(c.Stdin)
	cmd.WaitDelay = 5 * time.Second
	var out bytes.Buffer
	var problem tail
	cmd.Stdout, cmd.Stderr = &out, &problem
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			err = fmt.Errorf("no answer within %s", timeout)
		}
		if words := printable(string(problem.data)); words != "" {
			err = fmt.Errorf("%w: %s", err, words)
		}
		return out.String(), fmt.Errorf("%s: %w", filepath.Base(c.Path), err)
	}
	return out.String(), nil
}

// LookupUser finds a user on a real host.
func LookupUser(name string) (User, error) {
	u, err := user.Lookup(name)
	if err != nil {
		return User{}, err
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	return User{uid, gid}, errors.Join(err1, err2)
}

func isUnknownUser(err error) bool {
	var unknown user.UnknownUserError
	return errors.As(err, &unknown)
}

// ownPaths are the places a host without the agent does not have.
func ownPaths() []string {
	paths := append(agentupdate.Paths(), agentupdate.DefaultLib, agentupdate.DefaultState,
		config.DefaultPath, helper.DefaultTrustPath, helper.LedgerRecordPath(helper.DefaultTrustPath),
		agentState, helper.DefaultStateDirectory, engineDirectory)
	for path := range packagedFiles {
		paths = append(paths, path)
	}
	return paths
}
