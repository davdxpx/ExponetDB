// Package procfs reads what Linux shows of other processes.
package procfs

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"time"
)

// ErrNameless: the process lives and shows no command line.
var ErrNameless = errors.New("procfs: the process shows no command line")

// namelessWait is far more than a process needs to get through a start or an end.
const namelessWait = time.Second

// CommandLine reads the arguments of the process at proc (/proc/<pid>), and returns
// none only for one that has ended and nobody took notice of yet. Linux also shows
// none for a moment while a program starts, and that is no end.
func CommandLine(proc string) ([]byte, error) {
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
			return nil, ErrNameless
		}
	}
}
