package replica

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

// The reader against WAL made here, for the states that a server rarely leaves.
// That real servers agree with it is the lab's to prove (TestPglabDataEnd).

const (
	testSegment = 1 << 20
	testSystem  = 7_000_000_000_000_000_001
)

// walMaker writes records the way PostgreSQL does.
type walMaker struct {
	files    map[string][]byte
	timeline uint32
	at, last uint64
	// Pages that begin before the fork are of the timeline before.
	fork uint64
	was  uint32
}

func newWal() *walMaker {
	return &walMaker{files: map[string][]byte{}, timeline: 1, at: 3 * testSegment}
}

func (w *walMaker) name(timeline uint32, at uint64) string {
	n := at / testSegment
	return fmt.Sprintf("%08X%08X%08X", timeline, n/4096, n%4096)
}

func (w *walMaker) page(at uint64, flags uint16, rest uint32) uint64 {
	f := w.files[w.name(w.timeline, at)]
	if f == nil {
		f = make([]byte, testSegment)
		w.files[w.name(w.timeline, at)] = f
	}
	p := f[at%testSegment:]
	clear(p[:walPage])
	size := uint64(24)
	if at%testSegment == 0 {
		flags |= pageLong
		size = 40
		binary.NativeEndian.PutUint64(p[24:], testSystem)
		binary.NativeEndian.PutUint32(p[32:], testSegment)
		binary.NativeEndian.PutUint32(p[36:], walPage)
	}
	timeline := w.timeline
	if at < w.fork {
		timeline = w.was
	}
	binary.NativeEndian.PutUint16(p, 0xD118)
	binary.NativeEndian.PutUint16(p[2:], flags)
	binary.NativeEndian.PutUint32(p[4:], timeline)
	binary.NativeEndian.PutUint64(p[8:], at)
	binary.NativeEndian.PutUint32(p[16:], rest)
	return at + size
}

// add writes a record with that many bytes of content and returns where it was asked to begin.
func (w *walMaker) add(content int, info, resource byte) uint64 {
	asked := w.at
	if w.at%walPage == 0 {
		w.at = w.page(w.at, 0, 0)
	}
	rec := make([]byte, walRecordHeader+content)
	for i := range content {
		rec[walRecordHeader+i] = byte(i*7 + int(w.at))
	}
	binary.NativeEndian.PutUint32(rec, uint32(len(rec)))
	binary.NativeEndian.PutUint64(rec[8:], w.last)
	rec[16], rec[17] = info, resource
	sum := crc32.Update(crc32.Checksum(rec[walRecordHeader:], castagnoli), castagnoli, rec[:20])
	binary.NativeEndian.PutUint32(rec[20:], sum)
	w.last = w.at
	for done := 0; done < len(rec); {
		if w.at%walPage == 0 {
			w.at = w.page(w.at, pageContinues, uint32(len(rec)-done))
		}
		n := min(len(rec)-done, int(walPage-w.at%walPage))
		copy(w.files[w.name(w.timeline, w.at)][w.at%testSegment:], rec[done:done+n])
		w.at, done = w.at+uint64(n), done+n
	}
	w.at = (w.at + 7) &^ 7
	return asked
}

func (w *walMaker) endSegment() {
	w.add(0, 0x40, 0)
	w.at = (w.at + testSegment - 1) / testSegment * testSegment
}

// promote goes on, on the next timeline, from where the WAL is.
func (w *walMaker) promote() {
	old := w.files[w.name(w.timeline, w.at)]
	w.fork, w.was = w.at, w.timeline
	w.files[fmt.Sprintf("%08X.history", w.timeline+1)] = fmt.Appendf(slices.Clone(w.files[fmt.Sprintf("%08X.history", w.timeline)]),
		"%d\t%s\tno recovery target specified\n", w.timeline, LSN(w.at))
	w.timeline++
	if old != nil {
		f := make([]byte, testSegment)
		copy(f, old[:w.at%testSegment])
		w.files[w.name(w.timeline, w.at)] = f
	}
}

func (w *walMaker) zero(timeline uint32, from, to uint64) {
	for ; from < to; from++ {
		w.files[w.name(timeline, from)][from%testSegment] = 0
	}
}

func testControl(minimum uint64, timeline uint32, checkpoint uint64) []byte {
	c := make([]byte, 8192)
	u32 := func(at int, v uint32) { binary.NativeEndian.PutUint32(c[at:], v) }
	u64 := func(at int, v uint64) { binary.NativeEndian.PutUint64(c[at:], v) }
	u64(0, testSystem)
	u32(8, 1800)
	u32(16, 2)
	u64(32, checkpoint)
	u32(48, timeline)
	u64(136, minimum)
	u32(144, timeline)
	u32(224, walPage)
	u32(228, testSegment)
	u32(292, crc32.Checksum(c[:292], castagnoli))
	return c
}

func (w *walMaker) directory(t testing.TB, control []byte) string {
	t.Helper()
	d := t.TempDir()
	for _, sub := range []string{"/global", "/pg_wal"} {
		if err := os.Mkdir(d+sub, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(d+"/global/pg_control", control, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, content := range w.files {
		if err := os.WriteFile(d+"/pg_wal/"+name, content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return d
}

func readEnd(t testing.TB, d string) (DataEnd, error) {
	t.Helper()
	dir, err := fsafe.OpenDir(d)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	return endOfData(context.Background(), dir)
}

func TestDataEnd(t *testing.T) {
	// Every case has some records, says from where the server had replayed, and
	// where the end is; 0 for one that cannot be told.
	type want struct {
		end      uint64
		timeline int64
		until    uint64
	}
	for name, build := range map[string]func(w *walMaker) (minimum uint64, _ want){
		"nothing behind what was replayed": func(w *walMaker) (uint64, want) {
			return w.at, want{end: w.at, timeline: 1}
		},
		"more behind it": func(w *walMaker) (uint64, want) {
			from := w.at
			for i := range 400 {
				w.add(i*13%3000, 0, 10)
			}
			return from, want{end: w.at, timeline: 1}
		},
		"a record over three segments": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(2*testSegment+500, 0, 10)
			w.add(5, 0, 10)
			return from, want{end: w.at, timeline: 1}
		},
		"half of that record": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(2*testSegment+500, 0, 10)
			cut := (from/testSegment+1)*testSegment + 5*walPage + 100
			w.zero(1, cut, (cut/testSegment+1)*testSegment)
			delete(w.files, w.name(1, cut+testSegment))
			return from, want{end: from, timeline: 1, until: cut - cut%walPage + walPage + 24}
		},
		"the middle of that record is gone": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(2*testSegment+500, 0, 10)
			delete(w.files, w.name(1, from+testSegment))
			return from, want{}
		},
		"a page of it is empty": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(testSegment, 0, 10)
			at := from - from%walPage + 9*walPage
			w.zero(1, at, at+walPage)
			return from, want{}
		},
		"the end of a segment": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(50, 0, 10)
			w.endSegment()
			return from, want{end: w.at, timeline: 1, until: w.at + 24}
		},
		"behind the end of a segment": func(w *walMaker) (uint64, want) {
			from := w.at
			w.endSegment()
			w.add(50, 0, 10)
			return from, want{end: w.at, timeline: 1}
		},
		"replayed to the end of a segment": func(w *walMaker) (uint64, want) {
			w.endSegment()
			return w.at, want{end: w.at, timeline: 1}
		},
		"an old record behind the end": func(w *walMaker) (uint64, want) {
			// The segment was used before: the same offsets hold records that are intact.
			from := w.at
			f := slices.Clone(w.files[w.name(1, w.at)])
			w.add(100, 0, 10)
			copy(f[from%testSegment:], w.files[w.name(1, from)][from%testSegment:])
			binary.NativeEndian.PutUint64(f[from%testSegment+8:], from-2*testSegment)
			sumAt := f[from%testSegment:]
			binary.NativeEndian.PutUint32(sumAt[20:], crc32.Update(crc32.Checksum(sumAt[24:124], castagnoli), castagnoli, sumAt[:20]))
			w.files[w.name(1, from)] = f
			return from, want{end: from, timeline: 1}
		},
		"an old page behind the end": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			next := w.at - w.at%walPage + walPage
			w.page(next, 0, 0)
			binary.NativeEndian.PutUint64(w.files[w.name(1, next)][next%testSegment+8:], next-3*testSegment)
			return from, want{end: w.at, timeline: 1}
		},
		"a file prepared for later": func(w *walMaker) (uint64, want) {
			f := slices.Clone(w.files[w.name(1, w.at)])
			w.files[w.name(1, w.at+5*testSegment)] = f
			return w.at, want{end: w.at, timeline: 1}
		},
		"a wrong byte, and more behind it": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			at := w.add(100, 0, 10)
			w.add(3*walPage, 0, 10)
			w.files[w.name(1, at)][at%testSegment+60] ^= 1
			return from, want{}
		},
		"a wrong length, and more behind it in the page": func(w *walMaker) (uint64, want) {
			from := w.at
			for range 40 {
				w.add(100, 0, 10)
			}
			w.files[w.name(1, from)][from%testSegment+1] ^= 0x20
			return from, want{}
		},
		"a wrong byte, and more behind it in the page": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			w.add(100, 0, 10)
			w.files[w.name(1, from)][from%testSegment+60] ^= 1
			return from, want{}
		},
		"a wrong byte in a long record, and more in its last page": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(3*walPage, 0, 10)
			w.add(100, 0, 10)
			w.files[w.name(1, from)][from%testSegment+60] ^= 1
			return from, want{}
		},
		"an old length behind the end": func(w *walMaker) (uint64, want) {
			// It would reach far, but names another record before it.
			from := w.at
			f := w.files[w.name(1, from)][from%testSegment:]
			binary.NativeEndian.PutUint32(f, 50000)
			binary.NativeEndian.PutUint64(f[8:], from-2*testSegment)
			return from, want{end: from, timeline: 1, until: from + 24}
		},
		"behind a record longer than a segment, which is gone": func(w *walMaker) (uint64, want) {
			long := w.at
			w.add(testSegment+500, 0, 10)
			from := w.at
			w.add(100, 0, 10)
			delete(w.files, w.name(1, long))
			return from, want{}
		},
		"behind a record longer than a segment": func(w *walMaker) (uint64, want) {
			w.add(testSegment+500, 0, 10)
			from := w.at
			w.add(100, 0, 10)
			return from, want{end: w.at, timeline: 1}
		},
		"a part behind a record longer than a segment": func(w *walMaker) (uint64, want) {
			w.add(testSegment+500, 0, 10)
			from := w.at
			w.add(2*walPage, 0, 10)
			cut := from - from%walPage + walPage
			w.zero(1, cut, cut+3*walPage)
			return from, want{end: from, timeline: 1, until: cut + 24}
		},
		"an old record behind one that crossed into the page": func(w *walMaker) (uint64, want) {
			w.add(walPage, 0, 10)
			from := w.at
			w.add(100, 0, 10)
			f := w.files[w.name(1, from)][from%testSegment:]
			binary.NativeEndian.PutUint64(f[8:], from-2*testSegment)
			binary.NativeEndian.PutUint32(f[20:], crc32.Update(crc32.Checksum(f[24:124], castagnoli), castagnoli, f[:20]))
			return from, want{end: from, timeline: 1, until: from + 24}
		},
		"an old record behind one longer than segments, which it points into": func(w *walMaker) (uint64, want) {
			w.add(3*testSegment, 0, 10)
			from := w.at
			w.add(100, 0, 10)
			f := w.files[w.name(1, from)][from%testSegment:]
			binary.NativeEndian.PutUint64(f[8:], from-2*testSegment-104)
			binary.NativeEndian.PutUint32(f[20:], crc32.Update(crc32.Checksum(f[24:124], castagnoli), castagnoli, f[:20]))
			return from, want{end: from, timeline: 1, until: from + 24}
		},
		"replayed to where no record ends": func(w *walMaker) (uint64, want) {
			return w.at - w.at%walPage + walPage - 2, want{}
		},
		"replayed to the header of a page": func(w *walMaker) (uint64, want) {
			return w.at - w.at%walPage + 16, want{}
		},
		"a history that ends where no record does": func(w *walMaker) (uint64, want) {
			w.files["00000002.history"] = fmt.Appendf(nil, "1\t%s\tx\n", LSN(w.at-w.at%walPage+walPage-2))
			return w.at, want{}
		},
		"a wrong byte in the last record": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			at := w.add(100, 0, 10)
			w.files[w.name(1, at)][at%testSegment+60] ^= 1
			// Whoever received all of it (up to at+124) knows that this is not the end.
			return from, want{end: at, timeline: 1, until: at + 124}
		},
		"the file that was replayed is gone": func(w *walMaker) (uint64, want) {
			delete(w.files, w.name(1, w.at))
			return w.at, want{}
		},
		"a file further on": func(w *walMaker) (uint64, want) {
			from := w.at
			w.endSegment()
			gap := w.at
			w.endSegment()
			w.add(9, 0, 10)
			delete(w.files, w.name(1, gap))
			return from, want{}
		},
		"a newer timeline": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			w.promote()
			w.add(3*walPage, 0, 10)
			return from, want{end: w.at, timeline: 2}
		},
		"two newer timelines, in later segments": func(w *walMaker) (uint64, want) {
			from := w.at
			w.endSegment()
			w.add(100, 0, 10)
			w.promote()
			w.endSegment()
			w.add(100, 0, 10)
			w.promote()
			w.add(100, 0, 10)
			return from, want{end: w.at, timeline: 3}
		},
		"nothing on the newer timeline yet": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			w.promote()
			delete(w.files, w.name(2, w.at))
			return from, want{end: w.at, timeline: 1}
		},
		"the file of the newer timeline has less": func(w *walMaker) (uint64, want) {
			// The stream begins again with the segment and broke off early.
			from := w.at
			w.add(9*walPage, 0, 10)
			w.promote()
			w.zero(2, from-from%walPage+2*walPage, from-from%testSegment+testSegment)
			return from, want{end: w.at, timeline: 1}
		},
		"the newer timeline left before what was replayed": func(w *walMaker) (uint64, want) {
			fork := w.at
			w.add(100, 0, 10)
			from := w.at
			w.files["00000002.history"] = fmt.Appendf(nil, "1\t%s\tx\n", LSN(fork))
			return from, want{}
		},
		"the older timeline goes on behind the fork": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			fork := w.at
			w.add(100, 0, 10)
			w.files["00000002.history"] = fmt.Appendf(nil, "1\t%s\tx\n", LSN(fork))
			return from, want{}
		},
		"two timelines of two histories": func(w *walMaker) (uint64, want) {
			from := w.at
			w.files["00000002.history"] = fmt.Appendf(nil, "1\t%s\tx\n", LSN(w.at))
			w.files["00000003.history"] = fmt.Appendf(nil, "1\t%s\tx\n", LSN(w.at+800))
			return from, want{}
		},
		"WAL of a timeline without a history": func(w *walMaker) (uint64, want) {
			w.files[w.name(2, w.at)] = slices.Clone(w.files[w.name(1, w.at)])
			f := w.files[w.name(2, w.at)]
			next := w.at - w.at%testSegment + 9*walPage
			binary.NativeEndian.PutUint64(f[next%testSegment+8:], next)
			return w.at, want{}
		},
		"WAL of a timeline without a history, in the same page": func(w *walMaker) (uint64, want) {
			from := w.at
			w.promote()
			w.add(100, 0, 10)
			delete(w.files, "00000002.history")
			return from, want{}
		},
		"a history that is no history": func(w *walMaker) (uint64, want) {
			w.files["00000002.history"] = []byte("x")
			return w.at, want{}
		},
		"a record that never ended and was replaced": func(w *walMaker) (uint64, want) {
			from := w.at
			w.add(100, 0, 10)
			last := w.last
			w.add(5*walPage, 0, 10)
			// The primary crashed inside of it. After its start it goes on with this page.
			w.at = from - from%walPage + 3*walPage
			w.zero(1, w.at, w.at-w.at%testSegment+testSegment)
			w.last = last
			w.at = w.page(w.at, pageOverwrites, 0)
			w.add(16, 0xD0, 0)
			w.add(100, 0, 10)
			return from, want{end: w.at, timeline: 1}
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWal()
			w.add(200, 0, 10)
			checkpoint := w.last
			w.add(300, 0, 10)
			minimum, want := build(w)
			got, err := readEnd(t, w.directory(t, testControl(minimum, 1, checkpoint)))
			if want.end == 0 {
				if !errors.Is(err, ErrEndUnknown) {
					t.Fatalf("%+v %v", got, err)
				}
				return
			}
			if err != nil || uint64(got.LSN) != want.end || got.Timeline != want.timeline || got.Incomplete < got.LSN+walRecordHeader {
				t.Fatalf("%+v %v, want %s on %d", got, err, LSN(want.end), want.timeline)
			}
			if want.until != 0 && uint64(got.Incomplete) != want.until {
				t.Fatalf("incomplete until %s, want %s", got.Incomplete, LSN(want.until))
			}
		})
	}
}

func TestDataEndRefusesOtherServers(t *testing.T) {
	w := newWal()
	w.add(200, 0, 10)
	good := testControl(w.at, 1, w.last)
	change := func(f func(c []byte)) []byte {
		c := slices.Clone(good)
		f(c)
		binary.NativeEndian.PutUint32(c[292:], crc32.Checksum(c[:292], castagnoli))
		return c
	}
	if _, err := readEnd(t, w.directory(t, good)); err != nil {
		t.Fatal(err)
	}
	for name, control := range map[string][]byte{
		"a primary":                 change(func(c []byte) { c[16] = 1 }),
		"in production":             change(func(c []byte) { c[16] = 6 }),
		"nothing was replayed":      change(func(c []byte) { clear(c[136:144]) }),
		"a copy before its end":     change(func(c []byte) { c[152] = 1 }),
		"another version":           change(func(c []byte) { c[8]++ }),
		"a segment size of nothing": change(func(c []byte) { clear(c[228:232]) }),
		"a checkpoint further on":   change(func(c []byte) { binary.NativeEndian.PutUint64(c[32:], w.at) }),
		"a wrong byte":              func() []byte { c := slices.Clone(good); c[40]++; return c }(),
		"too short":                 good[:200],
	} {
		if end, err := readEnd(t, w.directory(t, control)); !errors.Is(err, ErrEndUnknown) {
			t.Errorf("%s: %+v %v", name, end, err)
		}
	}
	// Another cluster's WAL is seen where a segment begins.
	other := newWal()
	other.add(200, 0, 10)
	control := testControl(3*testSegment, 1, 3*testSegment-8)
	control[0]++
	binary.NativeEndian.PutUint32(control[292:], crc32.Checksum(control[:292], castagnoli))
	if end, err := readEnd(t, other.directory(t, control)); !errors.Is(err, ErrEndUnknown) {
		t.Errorf("another cluster's WAL: %+v %v", end, err)
	}
	label := w.directory(t, good)
	if err := os.WriteFile(label+"/"+labelFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readEnd(t, label); !errors.Is(err, ErrEndUnknown) {
		t.Error("a fresh base backup has an end")
	}
	many := newWal()
	many.add(200, 0, 10)
	for i := range 20 {
		many.files[fmt.Sprintf("%08X.history", 2+i)] = append(fmt.Appendf(nil, "1\t%s\tx\n", LSN(many.at)), bytes.Repeat([]byte("#\n"), 250_000)...)
	}
	if _, err := readEnd(t, many.directory(t, good)); !errors.Is(err, ErrEndUnknown) || !strings.Contains(err.Error(), "longer than any") {
		t.Errorf("more histories than a server has: %v", err)
	}
	late := w.directory(t, good)
	dir, err := fsafe.OpenDir(late)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := endOfData(ctx, dir); !errors.Is(err, ErrEndUnknown) {
		t.Errorf("out of time: %v", err)
	}
}

// FuzzDataEnd: whatever lies in the files, the reader ends, and it names no end
// before the position that was replayed.
func FuzzDataEnd(f *testing.F) {
	f.Add(uint32(700), []byte{0, 0, 0, 0}, []byte("1\t0/300400\tx\n"))
	f.Add(uint32(8192), []byte{8, 0, 0, 0, 255, 255, 255, 127}, []byte(""))
	f.Add(uint32(9), []byte{0, 0}, []byte("1\t0/301FFE\tx\n"))
	f.Add(uint32(24*8), []byte("\x18\x00\x00\x00"), []byte("2\t0/1\n"))
	f.Fuzz(func(t *testing.T, at uint32, change, history []byte) {
		w := newWal()
		w.add(200, 0, 10)
		checkpoint, minimum := w.last, w.at
		w.add(20000, 0, 10)
		w.add(10, 0, 10)
		w.promote()
		w.add(9000, 0, 10)
		for i, b := range change {
			w.files[w.name(1+at%2, 3*testSegment)][(int(at)+i)%testSegment] ^= b
		}
		if len(history) > 0 {
			w.files["00000003.history"] = history
		}
		end, err := readEnd(t, w.directory(t, testControl(minimum, 1, checkpoint)))
		if err != nil && !errors.Is(err, ErrEndUnknown) {
			t.Fatal(err)
		}
		if err == nil && (uint64(end.LSN) < minimum || end.LSN > LSN(w.at) || end.Incomplete < end.LSN+walRecordHeader) {
			t.Fatalf("%+v", end)
		}
	})
}

func TestDataEndCovers(t *testing.T) {
	end := DataEnd{LSN: 1000, Incomplete: 1200}
	for name, c := range map[string]struct {
		last LastPositions
		want bool
	}{
		"both before":                      {LastPositions{900, 800}, true},
		"both there":                       {LastPositions{1000, 1000}, true},
		"nothing received since the start": {LastPositions{0, 1000}, false},
		"nothing received, more is there":  {LastPositions{0, 800}, false},
		"a part of the next record":        {LastPositions{1100, 1000}, true},
		"all of the next record":           {LastPositions{1200, 1000}, false},
		"far behind it":                    {LastPositions{5000, 1000}, false},
		"replayed more":                    {LastPositions{900, 1008}, false},
	} {
		if end.Covers(c.last) != c.want {
			t.Errorf("%s: %v", name, !c.want)
		}
	}
}
