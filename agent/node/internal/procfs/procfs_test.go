package procfs

import (
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
)

// For a moment while a program starts, Linux shows no command line. A server that
// is starting must never be taken for one that has ended.
// Whose words it shows is not asked: before it runs its program, a child shares the
// memory of its parent and shows the parent's.
func TestAStartingProcessHasNotEnded(t *testing.T) {
	for i := range 300 {
		cmd := exec.Command("/bin/sh", "-c", "read line")
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		argv, err := CommandLine("/proc/" + strconv.Itoa(cmd.Process.Pid))
		_ = in.Close()
		_ = cmd.Wait()
		if err != nil || len(argv) == 0 {
			t.Fatalf("start %d: %q %v", i, argv, err)
		}
	}
}

// A thread of the kernel lives and never shows any.
func TestAProcessWithoutACommandLineIsUnclear(t *testing.T) {
	if name, _ := os.ReadFile("/proc/2/comm"); strings.TrimSpace(string(name)) != "kthreadd" {
		t.Skip("no thread of the kernel to be seen")
	}
	if argv, err := CommandLine("/proc/2"); !errors.Is(err, ErrNameless) {
		t.Errorf("%q %v", argv, err)
	}
}
