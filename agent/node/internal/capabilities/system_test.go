package capabilities

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/testdisk"
)

// The jobs that list the mounts end, with the ones that answer.
func TestTheMountsOfAJobLeaveOutOneThatHangs(t *testing.T) {
	hangs, _ := testdisk.Hanging(t)
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "proc", "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(hangs, filepath.Join(root, "data")); err != nil {
		t.Fatal(err)
	}
	table := "/dev/a / ext4 rw 0 0\n/dev/b /data xfs rw 0 0\n/dev/c /proc ext4 rw 0 0\n"
	if err := os.WriteFile(filepath.Join(root, "proc", "self", "mounts"), []byte(table), 0o600); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	got, err := (&Env{Root: root}).mounts()
	if err != nil || time.Since(started) > 5*time.Second {
		t.Fatalf("%v after %v", err, time.Since(started))
	}
	var paths []string
	for _, m := range got {
		p, _ := m.(canon.Object).Get("path")
		paths = append(paths, fmt.Sprint(p))
	}
	if fmt.Sprint(paths) != "[/ /proc]" {
		t.Fatalf("%v", paths)
	}
}
