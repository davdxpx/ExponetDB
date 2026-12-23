package replica

import (
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

// runAs starts a sleeping program in directory at, with a server's name
// and arguments.
func runAs(t *testing.T, at string, argv ...string) int {
	t.Helper()
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("no sleep")
	}
	cmd := exec.Command("/bin/sh", "-c", "read line", "x")
	if len(argv) == 0 {
		cmd = exec.Command(sleep, "60")
	} else {
		// The shell keeps the arguments it does not know after its own.
		cmd.Args = append([]string{argv[0], "-c", "read line", "x"}, argv[1:]...)
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = in.Close() })
	}
	cmd.Dir = at
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return cmd.Process.Pid
}

func TestServerProcess(t *testing.T) {
	top := t.TempDir()
	for _, d := range []string{"ours", "other"} {
		if err := os.Mkdir(top+"/"+d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	parent, err := fsafe.OpenDir(top)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	lock := func(dir string, pid int) {
		t.Helper()
		if err := os.WriteFile(top+"/"+dir+"/"+pidFile, []byte(strconv.Itoa(pid)+"\n/x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	check := func(what string, wantPid int, wantOurs bool, wantErr error) {
		t.Helper()
		pid, ours, err := serverProcess(parent, "ours")
		if pid != wantPid || ours != wantOurs || !errors.Is(err, wantErr) {
			t.Errorf("%s: %d %t %v", what, pid, ours, err)
		}
	}
	check("no lock", 0, false, nil)
	lock("ours", 1<<22+7)
	check("a number nobody has", 0, false, nil)

	here, elsewhere := runAs(t, top+"/ours"), runAs(t, top+"/other")
	lock("ours", here)
	check("its server", here, true, nil)
	lock("ours", -here)
	check("its server in single-user mode", -here, true, nil)
	lock("ours", elsewhere)
	check("a server of another directory", elsewhere, false, nil)

	// Without the right to trace, the command line decides.
	see := statDirectoryOf
	statDirectoryOf = func(string) (os.FileInfo, error) { return nil, os.ErrPermission }
	defer func() { statDirectoryOf = see }()
	check("any program", elsewhere, false, errRenamed)
	mine := runAs(t, top, "/bin/postgres", "-D", top+"/ours")
	lock("ours", mine)
	check("a server that names it", mine, true, nil)
	other := runAs(t, top, "/bin/postgres", "-D", top+"/other")
	lock("ours", other)
	check("a server that names another", other, false, errUnclear)
	if runs, err := serverRunsIn(parent, "ours"); err != nil || !runs {
		t.Errorf("unclear is no no: %t %v", runs, err)
	}
	lock("other", other)
	check("the server of another", other, false, nil)
	silent := runAs(t, top, "/bin/postgres", "--boot")
	lock("ours", -silent)
	check("one that names none", -silent, false, errUnclear)
	child := runAs(t, top, "postgres: 17/main: walwriter ")
	lock("ours", child)
	check("a child of a server", child, false, nil)
	ended := exec.Command("/bin/sh", "-c", "exit 0")
	ended.Dir = top + "/ours"
	if err := ended.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ended.Wait() }()
	lock("ours", ended.Process.Pid)
	for range 200 {
		if stat, _ := os.ReadFile("/proc/" + strconv.Itoa(ended.Process.Pid) + "/stat"); strings.Contains(string(stat), ") Z ") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	check("one that ended", 0, false, nil)
	statDirectoryOf = see
	check("one that ended, seen by who may trace", 0, false, nil)
	if os.Geteuid() == 0 {
		if err := os.Chown(top+"/ours", 65534, 65534); err != nil {
			t.Fatal(err)
		}
		lock("ours", mine)
		check("another user's process", mine, false, nil)
	}
}

// For a moment while a program starts, Linux shows no command line. A server that
// is starting must never be taken for one that has ended.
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
		argv, err := commandLine("/proc/" + strconv.Itoa(cmd.Process.Pid))
		_ = in.Close()
		_ = cmd.Wait()
		if err != nil || !strings.Contains(string(argv), "read line") {
			t.Fatalf("start %d: %q %v", i, argv, err)
		}
	}
}

// A thread of the kernel lives and never shows any.
func TestAProcessWithoutACommandLineIsUnclear(t *testing.T) {
	if name, _ := os.ReadFile("/proc/2/comm"); strings.TrimSpace(string(name)) != "kthreadd" {
		t.Skip("no thread of the kernel to be seen")
	}
	if argv, err := commandLine("/proc/2"); !errors.Is(err, errUnclear) {
		t.Errorf("%q %v", argv, err)
	}
}
