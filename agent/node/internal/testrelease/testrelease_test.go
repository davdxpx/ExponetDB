package testrelease

import (
	"os/exec"
	"strings"
	"testing"
)

// TestNoReleaseBuildHoldsTestPackages: the key of this package is known to
// everybody, and neither it nor another stand-in may reach a released program.
func TestNoReleaseBuildHoldsTestPackages(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", "../../cmd/...").Output()
	if err != nil {
		t.Fatal(err)
	}
	deps := string(out)
	if !strings.Contains(deps, "/internal/agentrelease\n") {
		t.Fatal("the list does not name what the programs are built from")
	}
	for _, dep := range strings.Fields(deps) {
		name := dep[strings.LastIndex(dep, "/")+1:]
		if strings.Contains(dep, "/agent/node/internal/") && (strings.HasPrefix(name, "test") || strings.HasSuffix(name, "test")) {
			t.Errorf("a released program is built from %s", dep)
		}
	}
}
