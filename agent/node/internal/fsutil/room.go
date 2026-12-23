package fsutil

import (
	"fmt"

	"github.com/davdxpx/ExponetDB/agent/node/internal/diskuse"
)

// Room refuses when the file system of dir has less than need bytes free for
// an ordinary user, or does not answer.
func Room(dir string, need int64) error {
	st, ok := diskuse.Of([]string{dir})[dir]
	if !ok {
		return fmt.Errorf("the file system of %s does not answer or cannot be read", dir)
	}
	if free := st.Bavail * uint64(st.Bsize); free < uint64(need) {
		return fmt.Errorf("%d MiB free, %d MiB needed", free>>20, need>>20)
	}
	return nil
}
