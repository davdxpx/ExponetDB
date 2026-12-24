// Package journal is the agent's durable memory of jobs (architecture.md §4,
// protocol.md §4.4, ADR-0024 §4): an append-only, hash-chained job journal and
// a separate nonce cache. Every record is synced to disk before the agent acts
// on it. A file that fails its chain check makes every later job fail with
// journal_corrupt until a local operator repairs it; nothing runs on a guess.
package journal

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
)

// ErrCorrupt: a journal or nonce cache failed its integrity check, or a write
// to it failed; every job is refused (journal_corrupt).
var ErrCorrupt = errors.New("journal_corrupt")

// ErrFull: the file reached its size limit; nothing was written and the file
// is intact. New jobs are refused until compaction frees space (the budget is
// in architecture.md §4).
var ErrFull = errors.New("journal_full")

// ErrUncertain marks a record whose write or sync failed after it began:
// the record may be on disk, and the next open replays it if it is whole.
// A caller states nothing about the job then (correction review, round 3).
var ErrUncertain = errors.New("journal: the record may have reached the disk")

// ErrMissing: a replay file that must exist does not. Replay files are
// created once, durably, by their initialization (enrollment, `exponetdb-node
// journal init`, the helper's first start or `exponetdb-node-helper ledger
// init`), never on open: after that, a missing file is lost replay state,
// refused like a corrupt one (errors.Is(err, ErrCorrupt) holds too) until a
// local operator acts (architecture.md §4).
var ErrMissing = errors.New("replay file missing")

// ErrExists: an initialization found the file already there; nothing was
// changed.
var ErrExists = errors.New("replay file already exists")

// syncDir makes a new directory entry durable; a variable only so that tests
// can observe it.
var syncDir = fsutil.SyncDir

// syncRecord and replaceFile are variables only so that tests can make them
// fail as a disk does.
var (
	syncRecord  = (*os.File).Sync
	replaceFile = fsutil.WriteAtomicFrom
)

// createFile creates an empty replay file durably: exclusively (never over an
// existing one, never through a symbolic link), synced, and its directory
// synced, so that a crash right after initialization cannot leave an
// initialized node without the file.
func createFile(path string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("%w: %s", ErrExists, path)
		}
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// How openChain treats the file.
type openMode int

const (
	// existing: open for writing; a missing file is ErrMissing.
	existing openMode = iota
	// readOnly: never creates, cuts or writes the file (the status command).
	readOnly
	// orCreate: create the file durably first if it is missing (OpenLedger
	// only, for callers without an initialization rule of their own).
	orCreate
)

const (
	maxRecordBytes = 64 * 1024
	genesis        = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
	kindCheckpoint = "checkpoint"
)

// maxFileBytes bounds each file (architecture.md §4: about 1.6 KB per simple
// job, so about 41,000 jobs within the 90-day retention); a variable only so
// that tests can reach it, and atomic because an agent that runs reads it with
// every heartbeat.
var maxFileBytes = func() *atomic.Int64 {
	var n atomic.Int64
	n.Store(64 * 1024 * 1024)
	return &n
}()

// LimitForTest sets the limit of each file until restore is called. Tests only;
// an agent may run meanwhile.
func LimitForTest(n int64) (restore func()) {
	old := maxFileBytes.Swap(n)
	return func() { maxFileBytes.Store(old) }
}

// chain is one append-only file of canonical JSON lines. Each record carries
// seq (1, 2, ...), prev (the previous record's hash; the genesis value or a
// checkpoint for the first) and hash (sha256 over the record's JCS without
// hash).
type chain struct {
	mu       sync.Mutex
	path     string
	f        *os.File
	seq      int64
	last     string
	size     int64
	broken   error
	readOnly bool
	// repairable: broken is a write that failed (Reopen), never damage found
	// in the file. unsynced: a sync of the file failed, so what the kernel
	// shows of it may not be on the disk.
	repairable, unsynced bool
	// ends are the records the file must still hold when it is opened again:
	// the last acknowledged one, or that of a rewrite whose rename may have
	// happened. met tells that a replay came past one of them.
	ends []chainEnd
	met  bool
}

// chainEnd names a record by its sequence number and hash.
type chainEnd struct {
	seq  int64
	hash string
}

func recordHash(withoutHash canon.Object) (string, error) {
	b, err := canon.Canonicalize(withoutHash)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func without(o canon.Object, name string) canon.Object {
	out := make(canon.Object, 0, len(o))
	for _, m := range o {
		if m.Name != name {
			out = append(out, m)
		}
	}
	return out
}

func member(o canon.Object, name string) string {
	v, _ := o.Get(name)
	s, _ := v.(canon.String)
	return string(s)
}

// openChain opens path and replays it through visit. A missing file is
// ErrMissing: it is never created here, unless mode is orCreate. A final line
// without its newline is a write the crash interrupted before it was synced
// (nothing was acknowledged for it); it is cut off. Any other damage is
// ErrCorrupt. A read-only chain (the status command, next to a running agent)
// never creates, cuts or writes the file: it reads what is complete.
func openChain(path string, visit func(canon.Object) error, mode openMode) (*chain, error) {
	return openChainPast(path, visit, mode, nil)
}

// openChainPast is openChain for a file that must hold one of ends (nil: no
// such condition).
func openChainPast(path string, visit func(canon.Object) error, mode openMode, ends []chainEnd) (*chain, error) {
	if mode == orCreate {
		if err := createFile(path); err != nil && !errors.Is(err, ErrExists) {
			return nil, err
		}
	}
	flags := os.O_RDWR
	if mode == readOnly {
		flags = os.O_RDONLY
	}
	f, err := os.OpenFile(path, flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("%w: %w: %s (lost, or never initialized)", ErrCorrupt, ErrMissing, path)
		}
		return nil, err
	}
	c := &chain{path: path, f: f, last: genesis, readOnly: mode == readOnly, ends: ends}
	c.pass()
	if c.readOnly {
		c.broken = errors.New("journal: opened read-only")
	}
	if err := c.replay(visit); err != nil {
		_ = f.Close()
		return nil, err
	}
	if len(ends) > 0 && !c.met {
		_ = f.Close()
		return nil, fmt.Errorf("%w: %s no longer holds its last acknowledged record", ErrCorrupt, path)
	}
	c.ends = nil
	return c, nil
}

// pass notes that the replay stands at one of the ends.
func (c *chain) pass() {
	for _, e := range c.ends {
		if e.seq == c.seq && e.hash == c.last {
			c.met = true
		}
	}
}

// eachLine calls visit for each complete line of the first size bytes of f,
// one at a time (a journal of 64 MiB is never in memory as a whole), and
// returns the length of the complete lines. A line is valid only during the
// call; one that is too long is cut, but still longer than maxRecordBytes.
func eachLine(f io.ReaderAt, size int64, visit func(line []byte) error) (int64, error) {
	r := bufio.NewReaderSize(io.NewSectionReader(f, 0, size), maxRecordBytes+2)
	var whole int64
	for {
		line, err := r.ReadSlice('\n')
		n := int64(len(line))
		if errors.Is(err, bufio.ErrBufferFull) {
			// The rest up to the newline, if there is one: without it, this is
			// a torn final write of any length.
			for errors.Is(err, bufio.ErrBufferFull) {
				var rest []byte
				rest, err = r.ReadSlice('\n')
				n += int64(len(rest))
			}
			line = make([]byte, maxRecordBytes+2)
		}
		if errors.Is(err, io.EOF) {
			return whole, nil
		}
		if err != nil {
			return whole, err
		}
		if err := visit(line[:len(line)-1]); err != nil {
			return whole, err
		}
		whole += n
	}
}

func (c *chain) replay(visit func(canon.Object) error) error {
	info, err := c.f.Stat()
	if err != nil {
		return err
	}
	if limit := maxFileBytes.Load(); info.Size() > limit {
		return fmt.Errorf("%w: %s is larger than %d bytes", ErrCorrupt, c.path, limit)
	}
	size, err := eachLine(c.f, info.Size(), func(line []byte) error {
		record, err := c.check(line)
		if err != nil {
			return fmt.Errorf("%w: %s record %d: %v", ErrCorrupt, c.path, c.seq+1, err)
		}
		if member(record, "kind") != kindCheckpoint {
			if err := visit(record); err != nil {
				return fmt.Errorf("%w: %s record %d: %v", ErrCorrupt, c.path, c.seq, err)
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if size < info.Size() && !c.readOnly {
		// A torn final write: cut it off durably before appending anything
		// (a reader only ignores it).
		if err := c.f.Truncate(size); err != nil {
			return err
		}
		if err := syncRecord(c.f); err != nil {
			return err
		}
	}
	c.size = size
	if _, err := c.f.Seek(0, io.SeekEnd); err != nil {
		return err
	}
	return nil
}

// check validates one line against the chain and advances it.
func (c *chain) check(line []byte) (canon.Object, error) {
	if len(line) > maxRecordBytes {
		return nil, errors.New("record too large")
	}
	v, err := canon.Parse(line)
	if err != nil {
		return nil, err
	}
	record, ok := v.(canon.Object)
	if !ok {
		return nil, errors.New("not an object")
	}
	canonical, err := canon.Canonicalize(record)
	if err != nil || !bytes.Equal(canonical, line) {
		return nil, errors.New("not canonical")
	}
	want, err := recordHash(without(record, "hash"))
	if err != nil || member(record, "hash") != want {
		return nil, errors.New("hash mismatch")
	}
	seqValue, _ := record.Get("seq")
	seq, isNumber := seqValue.(canon.Number)
	if !isNumber || int64(seq) != c.seq+1 || float64(int64(seq)) != float64(seq) {
		return nil, errors.New("sequence gap")
	}
	prev := member(record, "prev")
	if c.seq == 0 && member(record, "kind") == kindCheckpoint {
		// A compacted file starts with a checkpoint that names the hash of
		// the last record it dropped.
		if len(prev) != len(genesis) {
			return nil, errors.New("invalid checkpoint")
		}
	} else if prev != c.last {
		return nil, errors.New("chain broken")
	}
	c.seq = int64(seq)
	c.last = member(record, "hash")
	c.pass()
	return record, nil
}

// append writes one record durably and returns it as written. Once a write
// fails its state on disk is unknown: the chain is broken until the file is
// opened again, by a new process or by reopen.
func (c *chain) append(fields canon.Object) (canon.Object, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.broken != nil {
		return nil, c.broken
	}
	record := append(canon.Object{
		{Name: "seq", Value: canon.Number(c.seq + 1)},
		{Name: "prev", Value: canon.String(c.last)},
	}, fields...)
	hash, err := recordHash(record)
	if err != nil {
		return nil, err
	}
	record = append(record, canon.Member{Name: "hash", Value: canon.String(hash)})
	line, err := canon.Canonicalize(record)
	if err != nil {
		return nil, err
	}
	if len(line) > maxRecordBytes {
		return nil, errors.New("journal: record too large")
	}
	if c.size+int64(len(line))+1 > maxFileBytes.Load() {
		return nil, ErrFull
	}
	if _, err := c.f.Write(append(line, '\n')); err != nil {
		c.broken, c.repairable = fmt.Errorf("%w: write: %v", ErrCorrupt, err), true
		return nil, fmt.Errorf("%w (%w)", c.broken, ErrUncertain)
	}
	if err := syncRecord(c.f); err != nil {
		c.broken, c.repairable, c.unsynced = fmt.Errorf("%w: sync: %v", ErrCorrupt, err), true, true
		return nil, fmt.Errorf("%w (%w)", c.broken, ErrUncertain)
	}
	c.seq++
	c.last = hash
	c.size += int64(len(line)) + 1
	return record, nil
}

// rewrite replaces the file with a checkpoint followed by the records keep
// accepts, re-chained, atomically and durably: the new content goes to a
// temporary file in the same directory and is synced, rename(2) replaces the
// file in one step, and the directory is synced (fsutil.WriteAtomicFrom). The
// path is never unlinked first, so a crash leaves the old or the new file
// under its name, never none (which would read as lost replay state); a
// temporary file a crash leaves behind is ignored. When the replacement fails
// before the rename (no room for the new file), the old file is untouched and
// stays in use. The records go from file to file one at a time; each is
// checked against the chain again, so damage since the last open is found
// here and never chained anew.
func (c *chain) rewrite(keep func(canon.Object) bool, at string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.broken != nil {
		return c.broken
	}
	next := &rechained{from: c, keep: keep, at: at}
	err := replaceFile(c.path, next.copyTo, 0o600)
	seq, last, size := next.seq, next.last, next.size
	if err != nil {
		switch {
		case errors.Is(err, ErrFull):
			// Too little was dropped: the checkpoint would push the file past
			// its limit, and the next open would refuse it as corrupt. The
			// file stays as it is.
			return ErrFull
		case errors.Is(err, ErrCorrupt):
			c.broken = err
			return c.broken
		case c.inPlace():
			return fmt.Errorf("journal: compaction: %w", err)
		}
		// The new file is under the name, its directory entry perhaps not on
		// the disk.
		c.broken, c.repairable, c.unsynced = fmt.Errorf("%w: compaction: %v", ErrCorrupt, err), true, true
		c.ends = []chainEnd{{seq, last}}
		return c.broken
	}
	f, err := os.OpenFile(c.path, os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err == nil {
		if _, err = f.Seek(0, io.SeekEnd); err != nil {
			_ = f.Close()
		}
	}
	if err != nil {
		// The new file is whole and durable; only this process cannot use it.
		c.broken, c.repairable = fmt.Errorf("%w: reopen: %v", ErrCorrupt, err), true
		c.ends = []chainEnd{{seq, last}}
		return c.broken
	}
	_ = c.f.Close()
	c.f, c.seq, c.last, c.size = f, seq, last, size
	return nil
}

// rechained writes a chain's kept records behind a checkpoint, as a chain of
// their own; seq, last and size are those of the new file afterwards.
type rechained struct {
	from *chain
	keep func(canon.Object) bool
	at   string
	w    *bufio.Writer
	seq  int64
	last string
	size int64
}

func (r *rechained) copyTo(w io.Writer) error {
	c := r.from
	r.w, r.seq, r.last, r.size = bufio.NewWriterSize(w, 256*1024), 0, c.last, 0
	if err := r.add(canon.Object{
		{Name: "kind", Value: canon.String(kindCheckpoint)},
		{Name: "at", Value: canon.String(r.at)},
		{Name: "droppedThrough", Value: canon.String(strconv.FormatInt(c.seq, 10))},
	}); err != nil {
		return err
	}
	old := &chain{last: genesis}
	size, err := eachLine(c.f, c.size, func(line []byte) error {
		record, err := old.check(line)
		if err != nil {
			return fmt.Errorf("%w: %s record %d: %v", ErrCorrupt, c.path, old.seq+1, err)
		}
		if member(record, "kind") == kindCheckpoint || !r.keep(record) {
			return nil
		}
		return r.add(without(without(without(record, "hash"), "prev"), "seq"))
	})
	if err != nil {
		return err
	}
	if size != c.size || old.seq != c.seq || old.last != c.last {
		return fmt.Errorf("%w: %s no longer holds its last acknowledged record", ErrCorrupt, c.path)
	}
	return r.w.Flush()
}

func (r *rechained) add(fields canon.Object) error {
	r.seq++
	record := append(canon.Object{
		{Name: "seq", Value: canon.Number(r.seq)},
		{Name: "prev", Value: canon.String(r.last)},
	}, fields...)
	hash, err := recordHash(record)
	if err != nil {
		return err
	}
	line, err := canon.Canonicalize(append(record, canon.Member{Name: "hash", Value: canon.String(hash)}))
	if err != nil {
		return err
	}
	r.last = hash
	if r.size += int64(len(line)) + 1; r.size > maxFileBytes.Load() {
		return ErrFull
	}
	_, err = r.w.Write(append(line, '\n'))
	return err
}

// full reports whether the file has no room for one more large record.
func (c *chain) full() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.broken == nil && c.size > maxFileBytes.Load()-maxRecordBytes
}

// inPlace reports whether the open file is still the one under the path.
func (c *chain) inPlace() bool {
	open, err := c.f.Stat()
	if err != nil {
		return false
	}
	named, err := os.Lstat(c.path)
	return err == nil && os.SameFile(open, named)
}

// failedReadBack breaks the chain because its file, just rewritten, could not
// be read back: damage stays, any other error may pass (Reopen).
func (c *chain) failedReadBack(err error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.broken = fmt.Errorf("%w: reopen after compaction: %v", ErrCorrupt, err)
	c.repairable = !errors.Is(err, ErrCorrupt)
	return c.broken
}

func (c *chain) close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.f.Close()
}

func (c *chain) err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.broken
}

// ErrNotRepairable: the file itself is damaged or lost; only a local
// operator repairs it.
var ErrNotRepairable = errors.New("journal: not a failed write")

// reopen opens the file of a chain again that a failed write broke, as a new
// process would: it replays the file through visit, cuts off a torn final
// record and returns a chain that takes records. The file must still hold
// every record that was acknowledged. After a failed sync the file is written
// anew first, because the kernel may show content that never reached the disk
// and report the next sync as successful. An error that is ErrCorrupt is
// damage; any other means the disk still refuses, and the caller may try
// again later. c stays as it is unless the new chain is returned.
func (c *chain) reopen(visit func(canon.Object) error) (*chain, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.repairable || c.f == nil {
		return nil, fmt.Errorf("%w: %w", ErrNotRepairable, c.broken)
	}
	if c.unsynced {
		if err := copyAnew(c.path); err != nil {
			return nil, err
		}
		c.unsynced = false
	}
	next, err := openChainPast(c.path, visit, existing, append([]chainEnd{{c.seq, c.last}}, c.ends...))
	if err != nil {
		// Perhaps the sync after a torn record was cut off.
		c.unsynced = true
		return nil, err
	}
	_ = c.f.Close()
	return next, nil
}

// copyAnew replaces the file by a synced copy of itself, atomically.
func copyAnew(path string) error {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("%w: %w: %s", ErrCorrupt, ErrMissing, path)
		}
		return err
	}
	defer func() { _ = f.Close() }()
	return replaceFile(path, func(w io.Writer) error {
		_, err := io.Copy(w, f)
		return err
	}, 0o600)
}
