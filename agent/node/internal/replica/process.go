package replica

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

const pidFile = "postmaster.pid"

// errUnclear: a process has the number in postmaster.pid, and whether it is the
// directory's server cannot be seen. Nothing is stopped or removed then.
var errUnclear = errors.New("replica: whether a server runs on the directory cannot be seen")

// errRenamed: it is not called postgres, which a server can be too.
var errRenamed = fmt.Errorf("%w: it is another program", errUnclear)

// serverRunsIn reports whether a PostgreSQL server has the directory at name as
// its data directory, under whatever name it was started, or may have.
func serverRunsIn(parent *fsafe.Dir, name string) (bool, error) {
	_, ours, err := serverProcess(parent, name)
	if errors.Is(err, errUnclear) {
		return true, nil
	}
	return ours, err
}

// statDirectoryOf is a test seam: it needs the right to trace the process.
var statDirectoryOf = func(proc string) (os.FileInfo, error) { return os.Stat(proc + "/cwd") }

// serverProcess reads which living process postmaster.pid names, 0 for none, and
// whether that is a server of this directory: after the host failed, the number
// can be anybody's. It is negative for a server in single-user mode.
func serverProcess(parent *fsafe.Dir, name string) (pid int, ours bool, err error) {
	dir, err := parent.OpenDir(name)
	if err != nil {
		return 0, false, err
	}
	defer dir.Close()
	if pid, err = lockedBy(dir); err != nil || pid == 0 {
		return 0, false, err
	}
	owner, err := dir.Owner()
	if err != nil {
		return 0, false, err
	}
	proc := "/proc/" + strconv.Itoa(max(pid, -pid))
	info, err := os.Stat(proc)
	if gone, err := goneOrHidden(pid, err); gone || err != nil {
		return 0, false, err
	}
	// PostgreSQL serves only a directory of its own user.
	if st, ok := info.Sys().(*syscall.Stat_t); ok && int(st.Uid) != owner.UID {
		return pid, false, nil
	}
	here, err := os.Stat(parent.Path() + "/" + name)
	if err != nil {
		return 0, false, err
	}
	at, err := statDirectoryOf(proc)
	if err == nil {
		return pid, os.SameFile(at, here), nil
	}
	// The host shows the process, and it has no directory any more: it has ended
	// and nobody took notice yet.
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
		return 0, false, nil
	}
	if !errors.Is(err, os.ErrPermission) {
		return 0, false, fmt.Errorf("%w: %w", errUnclear, err)
	}
	argv, err := commandLine(proc)
	if gone, err := goneOrHidden(pid, err); gone || err != nil {
		return 0, false, err
	}
	if len(argv) == 0 {
		return 0, false, nil // the same
	}
	ours, err = namesDirectory(strings.Split(string(argv), "\x00"), here, pid)
	return pid, ours, err
}

// namelessWait is far more than a process needs to get through a start or an end.
const namelessWait = time.Second

// commandLine reads the arguments of a process, and returns none only for one that
// has ended and nobody took notice of yet. Linux also shows none for a moment while
// a program starts, and that is no end.
func commandLine(proc string) ([]byte, error) {
	for until := time.Now().Add(namelessWait); ; time.Sleep(time.Millisecond) {
		argv, err := os.ReadFile(proc + "/cmdline")
		if err != nil || len(argv) != 0 {
			return argv, err
		}
		stat, err := os.ReadFile(proc + "/stat")
		if err != nil {
			return nil, err
		}
		// The state follows the program's name, which can hold anything.
		after := string(stat[bytes.LastIndexByte(stat, ')')+1:])
		if strings.HasPrefix(after, " Z") || strings.HasPrefix(after, " X") {
			return nil, nil
		}
		if time.Now().After(until) {
			return nil, fmt.Errorf("%w: it shows no command line", errUnclear)
		}
	}
}

// goneOrHidden tells a process that ended from one that the host does not show.
func goneOrHidden(pid int, err error) (gone bool, _ error) {
	if err == nil {
		return false, nil
	}
	if (errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH)) && errors.Is(syscall.Kill(max(pid, -pid), 0), syscall.ESRCH) {
		return true, nil
	}
	return false, fmt.Errorf("%w: %w", errUnclear, err)
}

// namesDirectory decides by the command line. A server that names another
// directory is that one's only when the lock there has the same number.
func namesDirectory(args []string, here os.FileInfo, pid int) (bool, error) {
	// A child of a server calls itself "postgres: …", and never holds the lock.
	if strings.HasPrefix(args[0], "postgres: ") {
		return false, nil
	}
	if name := filepath.Base(args[0]); name != "postgres" && name != "postmaster" {
		return false, errRenamed
	}
	for i, a := range args {
		if a != "-D" || i+1 == len(args) {
			continue
		}
		other, err := os.Stat(args[i+1])
		if err != nil {
			continue
		}
		if os.SameFile(other, here) {
			return true, nil
		}
		if dir, err := fsafe.OpenDir(filepath.Clean(args[i+1])); err == nil {
			holder, err := lockedBy(dir)
			_ = dir.Close()
			if err == nil && holder == pid {
				return false, nil
			}
		}
	}
	return false, errUnclear
}

// lockedBy is the number in the directory's postmaster.pid, 0 for none.
func lockedBy(dir *fsafe.Dir) (int, error) {
	content, _, err := dir.ReadFile(pidFile, 1<<12)
	if errors.Is(err, fsafe.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	line, _, _ := strings.Cut(string(content), "\n")
	pid, err := strconv.Atoi(strings.TrimSpace(line))
	if err != nil {
		return 0, nil
	}
	return pid, nil
}
