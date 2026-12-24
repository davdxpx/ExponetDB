package fsutil

import (
	"math"
	"testing"
)

func TestRoom(t *testing.T) {
	if err := Room(t.TempDir(), 1); err != nil {
		t.Fatal(err)
	}
	if err := Room(t.TempDir(), math.MaxInt64); err == nil {
		t.Fatal("a disk with room for everything")
	}
	if err := Room(t.TempDir()+"/absent", 1); err == nil {
		t.Fatal("a directory that is not there")
	}
}
