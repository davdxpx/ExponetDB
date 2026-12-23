package diskuse

import (
	"errors"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/testdisk"
)

func TestAMountThatHangsIsLeftOutAndAskedOnce(t *testing.T) {
	var asked atomic.Int32
	answer := make(chan struct{})
	a := &asks{statfs: func(path string, st *syscall.Statfs_t) error {
		switch path {
		case "/hangs":
			asked.Add(1)
			<-answer
		case "/gone":
			return errors.New("gone")
		}
		st.Blocks = 7
		return nil
	}}
	for range 3 {
		got := a.of([]string{"/hangs", "/", "/gone", "/"}, 100*time.Millisecond)
		if len(got) != 1 || got["/"].Blocks != 7 {
			t.Fatalf("%+v", got)
		}
	}
	if n := asked.Load(); n != 1 {
		t.Fatalf("asked %d times", n)
	}
	close(answer)
	for deadline := time.Now().Add(5 * time.Second); ; {
		if got := a.of([]string{"/hangs"}, time.Second); got["/hangs"].Blocks == 7 && asked.Load() > 1 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the mount answers again and is still left out")
		}
	}
}

// The kernel's own answer, or none, from a real mount that hangs.
func TestARealMountThatHangs(t *testing.T) {
	hangs, release := testdisk.Hanging(t)
	disk := testdisk.New(t, "1m")
	started := time.Now()
	got := Of([]string{hangs, disk.Path})
	if took := time.Since(started); took < wait || took > wait+time.Second {
		t.Fatalf("%v", took)
	}
	if _, answered := got[hangs]; answered || len(got) != 1 {
		t.Fatalf("%+v", got)
	}
	release()
	kernel.mu.Lock()
	open := kernel.underWay[hangs]
	kernel.mu.Unlock()
	if open != nil {
		select {
		case <-open.answered:
		case <-time.After(5 * time.Second):
			t.Fatal("the question outlives the mount")
		}
	}
}
