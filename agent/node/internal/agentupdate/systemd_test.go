package agentupdate

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

// systemctlOf answers `show` with the given states of agent, socket and
// helper; every other command fails, as `stop` does for a unit it cannot load.
func systemctlOf(states ...string) (Systemd, *[]string) {
	calls := &[]string{}
	return Systemd{Run: func(args ...string) (string, error) {
		*calls = append(*calls, args[0])
		if args[0] != "show" {
			return "", errors.New("exit status 5")
		}
		state := states[slices.Index([]string{unitAgent, unitSocket, unitHelper}, args[len(args)-1])]
		load, state, _ := strings.Cut(state, "/")
		active, sub, _ := strings.Cut(state, "/")
		return "LoadState=" + load + "\nActiveState=" + active + "\nSubState=" + sub + "\nInvocationID=a\n", nil
	}}, calls
}

func TestStopIsJudgedByTheUnits(t *testing.T) {
	for _, stopped := range []string{"loaded/inactive/dead", "loaded/failed/failed", "bad-setting/inactive/dead", "not-found/inactive/dead"} {
		s, calls := systemctlOf(stopped, stopped, stopped)
		if err := errors.Join(s.Stop(), s.StopNow()); err != nil {
			t.Errorf("%s: %v", stopped, err)
		}
		if !slices.Contains(*calls, "kill") {
			t.Errorf("%v", *calls)
		}
	}
	for _, up := range []string{"loaded/active/running", "loaded/activating/auto-restart", "loaded/deactivating/stop-sigterm"} {
		for i := range 3 {
			states := []string{"loaded/inactive/dead", "loaded/inactive/dead", "loaded/inactive/dead"}
			states[i] = up
			s, _ := systemctlOf(states...)
			if s.Stop() == nil {
				t.Errorf("%v counts as stopped", states)
			}
		}
	}
}

func TestLook(t *testing.T) {
	s, _ := systemctlOf("loaded/active/running", "loaded/active/listening", "loaded/inactive/dead")
	if look, err := s.Look(); err != nil || look != (Look{AgentStart: "a", AgentRunning: true, AgentActive: true, SocketActive: true, SocketListening: true}) {
		t.Errorf("%+v %v", look, err)
	}
	s, _ = systemctlOf("loaded/activating/auto-restart", "loaded/inactive/dead", "bad-setting/inactive/dead")
	if look, err := s.Look(); err != nil || look != (Look{AgentStart: "a", AgentStarting: true, AgentActive: true, HelperFailed: true}) {
		t.Errorf("%+v %v", look, err)
	}
}
