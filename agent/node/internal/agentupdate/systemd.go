package agentupdate

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// The units of the layout.
const (
	unitAgent  = "exponetdb-node.service"
	unitHelper = "exponetdb-node-helper.service"
	unitSocket = "exponetdb-node-helper.socket"
	unitGuard  = "exponetdb-node-update-guard.service"
	unitSettle = "exponetdb-node-update-settle.service"
	unitRuns   = "exponetdb-run-*.service"
)

// How long one call may take. The helper's stop waits up to 11 minutes for its
// request in flight; nothing else waits for a unit.
const (
	stopTimeout   = 13 * time.Minute
	reloadTimeout = 2 * time.Minute
	callTimeout   = 20 * time.Second
	// trialStop is the time a version on trial has to stop before it is killed.
	trialStop = 30 * time.Second
)

// Systemd is Units on a real host. Run executes systemctl; nil runs it.
type Systemd struct {
	Run func(args ...string) (string, error)
}

func systemctl(args ...string) (string, error) {
	timeout := callTimeout
	switch args[0] {
	case "stop":
		timeout = stopTimeout
	case "daemon-reload":
		timeout = reloadTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", args...)
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C", "SYSTEMD_PAGER=", "SYSTEMD_COLORS=0"}
	cmd.Dir = "/"
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("systemctl %s: %w", args[0], err)
	}
	return string(out), nil
}

func (s Systemd) run(args ...string) (string, error) {
	if s.Run != nil {
		return s.Run(args...)
	}
	return systemctl(args...)
}

// Stop implements Units. The state of the units decides, not the exit status:
// systemctl also fails for a stopped unit whose file it cannot load.
func (s Systemd) Stop() error {
	_, stopped := s.run("stop", unitAgent, unitSocket, unitHelper)
	look, err := s.Look()
	if err != nil {
		return errors.Join(stopped, err)
	}
	if look.active() {
		return errors.Join(errors.New("agent update: a unit did not stop"), stopped)
	}
	return nil
}

// StopNow implements Units.
func (s Systemd) StopNow() error {
	_, _ = s.run("stop", "--no-block", unitAgent, unitSocket, unitHelper)
	for until := time.Now().Add(trialStop); time.Now().Before(until); time.Sleep(200 * time.Millisecond) {
		if look, err := s.Look(); err == nil && !look.active() {
			break
		}
	}
	// Nothing is left to kill when they ended by themselves. The socket is
	// stopped, so nothing starts the helper again.
	_, _ = s.run("kill", "--signal=KILL", unitAgent, unitHelper)
	return s.Stop()
}

// Start implements Units.
func (s Systemd) Start() error {
	// Fails for a unit that is not loaded, which has no counter either.
	_, _ = s.run("reset-failed", unitAgent, unitSocket, unitHelper)
	_, socket := s.run("start", "--no-block", unitSocket)
	_, agent := s.run("start", "--no-block", unitAgent)
	return errors.Join(socket, agent)
}

// Reload implements Units.
func (s Systemd) Reload() error {
	_, err := s.run("daemon-reload")
	return err
}

// StartGuard implements Units.
func (s Systemd) StartGuard() error {
	_, err := s.run("start", "--no-block", unitGuard)
	return err
}

// RunActive implements Units.
func (s Systemd) RunActive() (bool, error) {
	out, err := s.run("list-units", "--plain", "--no-legend", "--full",
		"--state=active,activating,deactivating,reloading", unitRuns)
	return strings.TrimSpace(out) != "", err
}

// Look implements Units.
func (s Systemd) Look() (Look, error) {
	units := map[string]map[string]string{}
	for _, unit := range []string{unitAgent, unitSocket, unitHelper} {
		out, err := s.run("show", "--property=LoadState,ActiveState,SubState,InvocationID", unit)
		if err != nil {
			return Look{}, err
		}
		values := map[string]string{}
		for _, line := range strings.Split(out, "\n") {
			if name, value, ok := strings.Cut(line, "="); ok {
				values[name] = value
			}
		}
		if values["ActiveState"] == "" {
			return Look{}, errors.New("systemctl show returned no state")
		}
		units[unit] = values
	}
	up := func(unit string) bool {
		s := units[unit]["ActiveState"]
		return s != "inactive" && s != "failed"
	}
	return Look{
		AgentStart:      units[unitAgent]["InvocationID"],
		AgentRunning:    units[unitAgent]["SubState"] == "running",
		AgentStarting:   units[unitAgent]["ActiveState"] == "activating",
		AgentActive:     up(unitAgent),
		HelperRunning:   up(unitHelper),
		SocketActive:    up(unitSocket),
		SocketListening: units[unitSocket]["ActiveState"] == "active",
		HelperFailed: units[unitSocket]["ActiveState"] == "failed" || units[unitHelper]["ActiveState"] == "failed" ||
			units[unitSocket]["LoadState"] != "loaded" || units[unitHelper]["LoadState"] != "loaded",
	}, nil
}
