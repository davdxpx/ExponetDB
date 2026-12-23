package journal

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
)

// writeJobs fills a journal file with settled jobs up to about size bytes, as
// the journal writes them but without a sync per record.
func writeJobs(t *testing.T, path string, size int64, at time.Time) (jobs int) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	w := bufio.NewWriter(f)
	last, seq, written := genesis, 0, int64(0)
	add := func(id, kind string, fields ...canon.Member) {
		seq++
		record := append(canon.Object{
			{Name: "seq", Value: canon.Number(seq)},
			{Name: "prev", Value: canon.String(last)},
			{Name: "kind", Value: canon.String(kind)},
			{Name: "jobId", Value: canon.String(id)},
			{Name: "at", Value: canon.String(at.Format(time.RFC3339Nano))},
		}, fields...)
		hash, err := recordHash(record)
		if err != nil {
			t.Fatal(err)
		}
		line, err := canon.Canonicalize(append(record, canon.Member{Name: "hash", Value: canon.String(hash)}))
		if err != nil {
			t.Fatal(err)
		}
		n, _ := w.Write(append(line, '\n'))
		written += int64(n)
		last = hash
	}
	text := func(name, value string) canon.Member { return canon.Member{Name: name, Value: canon.String(value)} }
	for ; written < size-4096; jobs++ {
		id := fmt.Sprintf("job_01JB2Z6G8M4Q7R9T1V%08d", jobs)
		a := accepted(id, fmt.Sprintf("nonce%017d", jobs))
		add(id, KindAccepted, text("operationId", a.OperationID), text("capability", a.Capability), text("argsHash", a.ArgsHash),
			text("nonce", a.Nonce), text("issuedAt", a.IssuedAt), text("expiresAt", a.ExpiresAt))
		add(id, KindStarted)
		add(id, KindStep, canon.Member{Name: "index", Value: canon.Number(0)}, text("name", "reload"), text("state", "succeeded"))
		add(id, KindStated, text("digest", testDigest), text("outcome", "succeeded"))
		add(id, KindCompleted, text("outcome", "succeeded"))
		add(id, KindDelivered)
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return jobs
}

// A large journal is opened and compacted without being in memory as a whole:
// the agent may use 512 MiB (packaging/systemd), and a journal is at most 64.
// EXDB_JOURNAL_MIB sets another size than the 8 MiB of the usual run.
func TestALargeJournalNeedsLittleMemory(t *testing.T) {
	mib := 8
	if v := os.Getenv("EXDB_JOURNAL_MIB"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			t.Fatal(err)
		}
		mib = n
	}
	size := int64(mib) << 20
	dir, c := t.TempDir(), newClock()
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	jobs := writeJobs(t, filepath.Join(dir, journalFile), size, c.t)
	runtime.GC()
	stop, done := make(chan struct{}), make(chan uint64)
	go func() {
		var peak uint64
		for {
			var m runtime.MemStats
			runtime.ReadMemStats(&m)
			peak = max(peak, m.HeapAlloc)
			select {
			case <-stop:
				done <- peak
				return
			case <-time.After(2 * time.Millisecond):
			}
		}
	}()
	started := time.Now()
	j := mustOpen(t, dir, c)
	opened := time.Since(started)
	// Nothing is old enough: every job is kept, the most expensive case.
	if err := j.Compact(every(Retention), c.t); err != nil {
		t.Fatal(err)
	}
	took := time.Since(started) - opened
	close(stop)
	peak := <-done
	t.Logf("%d MiB, %d jobs: peak %d MiB, open %v, compaction %v", mib, jobs, peak>>20, opened, took)
	if n := j.Stats().Jobs; n != jobs {
		t.Fatalf("%d of %d jobs after the compaction", n, jobs)
	}
	if limit := uint64(size) * 3; peak > limit {
		t.Fatalf("peak %d MiB for a journal of %d MiB", peak>>20, mib)
	}
}
