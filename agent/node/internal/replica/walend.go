package replica

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// How far the data of a stopped standby goes, read from its files. The control
// file only names a position that was certainly replayed, and after a crash or
// with replay paused more WAL lies behind it. So the reader starts at that
// position and follows the WAL, record by record, as the server's next start
// would, also onto a newer timeline. In one case it reads further than a start
// without an upstream: the server opens only the newest timeline's file of a
// segment, and when that one arrived in part, it waits, although the older
// timeline's file has more. That WAL is data of this server too.
//
// It names an end only when everything it can see says that this is one. A
// damaged record, a missing file or WAL of two histories looks like an end as
// well; WAL behind it gives that away, and the answer is then ErrEndUnknown.
// Some losses cannot be seen in the files: the last record, the last page, or the
// last segment as a whole. What the server had received and replayed before it was
// stopped shows those (DataEnd.Covers).

// ErrEndUnknown: the files do not say how far the data goes.
var ErrEndUnknown = errors.New("replica: how far the data goes cannot be told")

var errTooLong = unknownEnd("the WAL is too long to be read in time")

func unknownEnd(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrEndUnknown, fmt.Sprintf(format, a...))
}

// DataEnd is the end of the last complete record that lies in a data directory.
type DataEnd struct {
	SystemIdentifier string
	// Timeline is that of the record.
	Timeline int64
	LSN      LSN
	// Incomplete: of the record that would begin at LSN, not everything is there.
	// It would end here at the earliest. A server that received a position between
	// the two received a part of it and no record more. One that received this
	// position or a later one had WAL that is gone.
	Incomplete LSN
}

const (
	walPage         = 8192
	walRecordHeader = 24
	// walRecordMax is PostgreSQL's own limit (XLogRecordMaxSize).
	walRecordMax = 1020 << 20

	// Flags of a WAL page: it begins with the rest of a record, it has the long
	// header of a segment, and the rest of the record before it will never come.
	pageContinues  = 0x0001
	pageLong       = 0x0002
	pageOverwrites = 0x0008
	pageFlags      = 0x000F

	// More than any real server has. The files are not to be trusted, and what is
	// read of them has to stay small.
	mostTimelines    = 1000
	mostHistoryBytes = 8 << 20
)

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

// LastPositions is how far a running standby came. Received is 0 when it received
// nothing since its start. It can lie before Replayed: the first stream after a
// start, and the first on another timeline, begin again with the segment. A server
// asks for a stream only when it has replayed what it had, so the later of the two
// is how far it came.
type LastPositions struct{ Received, Replayed LSN }

// Covers says whether the data goes as far as the server had come before it was
// stopped. If not, WAL that it had is gone. A received position inside the record
// that would come next is a part of that record: no server replays a part, so
// nothing is missing.
//
// A server that received nothing since its start may not have replayed all it has,
// when replay is paused or delayed. Its positions do not say how much that was, so
// they prove nothing, not even when the data ends where it had replayed to.
func (e DataEnd) Covers(p LastPositions) bool {
	return p.Received != 0 && p.Replayed <= e.LSN && (p.Received <= e.LSN || p.Received < e.Incomplete)
}

// DataEnd reads how far the data of this standby goes. The server has to be
// stopped: ErrEndUnknown for one that runs, also for one that was started while
// its files were read.
func (m *Member) DataEnd(ctx context.Context) (DataEnd, error) {
	path, name, err := fsafe.Split(m.DataDirectory)
	if err != nil {
		return DataEnd{}, err
	}
	parent, err := fsafe.OpenDir(path)
	if err != nil {
		return DataEnd{}, err
	}
	defer parent.Close()
	stopped := func() error {
		runs, err := serverRunsIn(parent, name)
		if err == nil && runs {
			err = unknownEnd("a server runs on it")
		}
		return err
	}
	if err := stopped(); err != nil {
		return DataEnd{}, err
	}
	data, err := parent.OpenDir(name)
	if err != nil {
		return DataEnd{}, err
	}
	defer data.Close()
	before, err := readControlFile(data)
	if err != nil {
		return DataEnd{}, err
	}
	end, err := endOfData(ctx, data)
	if err != nil {
		return DataEnd{}, err
	}
	if err := stopped(); err != nil {
		return DataEnd{}, err
	}
	if after, err := readControlFile(data); err != nil {
		return DataEnd{}, err
	} else if !bytes.Equal(before, after) {
		return DataEnd{}, unknownEnd("a server ran on it while it was read")
	}
	return end, nil
}

func lastPositions(ctx context.Context, c *pgwire.Conn) (LastPositions, error) {
	rows, err := c.Query(ctx, `SELECT COALESCE(pg_catalog.pg_last_wal_receive_lsn(), '0/0')::text AS received,
		pg_catalog.pg_last_wal_replay_lsn()::text AS replayed, pg_catalog.pg_is_in_recovery() AS recovery`)
	if err != nil {
		return LastPositions{}, err
	}
	r := rows.Each()[0]
	if !r.Bool("recovery") || r.Null("replayed") {
		return LastPositions{}, ErrWritable
	}
	received, err := ParseLSN(r.Text("received"))
	if err != nil {
		return LastPositions{}, err
	}
	replayed, err := ParseLSN(r.Text("replayed"))
	return LastPositions{Received: received, Replayed: replayed}, err
}

// ----- the control file -----

// controlLayout is what differs between the major versions. A control file of
// another version is not read: guessed offsets name positions that mean nothing.
type controlLayout struct {
	pageMagic uint16
	crcAt     int
}

var controlLayouts = map[uint32]controlLayout{
	1300: {pageMagic: 0xD113, crcAt: 288}, // PostgreSQL 16
	1700: {pageMagic: 0xD116, crcAt: 288}, // PostgreSQL 17
	1800: {pageMagic: 0xD118, crcAt: 292}, // PostgreSQL 18
}

type controlData struct {
	controlLayout
	systemIdentifier uint64
	// standby: the server was in recovery, or shut down in it.
	standby    bool
	checkpoint uint64
	// minimum is the end of a record that was certainly replayed, 0 for none.
	minimum         uint64
	minimumTimeline uint32
	// copying: a base backup that was not replayed to its own end.
	copying bool
	segment uint64
}

func parseControl(raw []byte) (controlData, error) {
	bad := unknownEnd("the control file is not one of a known version, or damaged")
	if len(raw) < 296 {
		return controlData{}, bad
	}
	u32 := func(at int) uint32 { return binary.NativeEndian.Uint32(raw[at:]) }
	u64 := func(at int) uint64 { return binary.NativeEndian.Uint64(raw[at:]) }
	l, ok := controlLayouts[u32(8)]
	if !ok || crc32.Checksum(raw[:l.crcAt], castagnoli) != u32(l.crcAt) {
		return controlData{}, bad
	}
	const shutDownInRecovery, inArchiveRecovery = 2, 5
	c := controlData{
		controlLayout: l, systemIdentifier: u64(0), standby: u32(16) == shutDownInRecovery || u32(16) == inArchiveRecovery,
		checkpoint: u64(32), minimum: u64(136), minimumTimeline: u32(144),
		copying: u64(152) != 0 || raw[168] != 0, segment: uint64(u32(228)),
	}
	if u32(224) != walPage || c.segment < 1<<20 || c.segment > 1<<30 || c.segment&(c.segment-1) != 0 {
		return controlData{}, bad
	}
	return c, nil
}

// ----- the files -----

// walTimeline is one of the server's history, oldest first. It begins where the
// one before it ended; the newest ends nowhere.
type walTimeline struct {
	id         uint32
	begin, end uint64
}

const noEnd = ^uint64(0)

type walReader struct {
	controlData
	ctx       context.Context
	dir       *fsafe.Dir
	timelines []walTimeline
	// segments are the segment files that are there.
	segments map[walFile]bool
	open     walFile
	file     *os.File
	at       walPlace
	page     []byte
}

type walFile struct {
	timeline uint32
	number   uint64
}

type walPlace struct {
	walFile
	page uint64
}

var (
	segmentRE = regexp.MustCompile(`^[0-9A-F]{24}$`)
	historyRE = regexp.MustCompile(`^[0-9A-F]{8}[.]history$`)
)

func hex32(s string) uint32 {
	n, _ := strconv.ParseUint(s, 16, 32)
	return uint32(n)
}

// endOfData reads where the data in the directory of a stopped standby ends. The
// caller makes sure that no server runs on it.
func endOfData(ctx context.Context, data *fsafe.Dir) (DataEnd, error) {
	raw, err := readControlFile(data)
	if err != nil {
		return DataEnd{}, err
	}
	c, err := parseControl(raw)
	if err != nil {
		return DataEnd{}, err
	}
	if info, err := data.Lstat(labelFile); err != nil {
		return DataEnd{}, err
	} else if info.Kind != fsafe.KindNone || c.copying {
		return DataEnd{}, unknownEnd("the copy was not replayed to its own end")
	}
	if !c.standby || c.minimum == 0 {
		return DataEnd{}, unknownEnd("the server was no standby when it ended")
	}
	if info, err := data.Lstat("pg_wal"); err != nil {
		return DataEnd{}, err
	} else if info.Kind != fsafe.KindDir {
		return DataEnd{}, unknownEnd("pg_wal is not a directory")
	}
	dir, err := data.OpenDir("pg_wal")
	if err != nil {
		return DataEnd{}, err
	}
	defer dir.Close()
	r := &walReader{controlData: c, ctx: ctx, dir: dir, segments: map[walFile]bool{}, page: make([]byte, walPage)}
	defer r.close()
	if err := r.list(); err != nil {
		return DataEnd{}, err
	}
	end, at, err := r.walk()
	if err != nil {
		return DataEnd{}, err
	}
	if err := r.nothingBehind(at); err != nil {
		return DataEnd{}, err
	}
	return end, nil
}

// list reads which files there are, and from the histories the one that the next
// start would follow: the newest timeline that goes on from the one the server
// was on.
func (r *walReader) list() error {
	names, err := r.dir.Names()
	if err != nil {
		return err
	}
	if !r.possible(r.minimum) {
		return unknownEnd("the server had replayed to %s, where no record ends", LSN(r.minimum))
	}
	histories := map[uint32][]Switch{}
	newest := r.minimumTimeline
	read := 0
	for _, name := range names {
		if r.ctx.Err() != nil {
			return errTooLong
		}
		switch {
		case segmentRE.MatchString(name):
			per := uint64(1<<32) / r.segment
			low := uint64(hex32(name[16:]))
			if low >= per {
				return unknownEnd("a WAL file is not of this segment size")
			}
			r.segments[walFile{hex32(name[:8]), uint64(hex32(name[8:16]))*per + low}] = true
		case historyRE.MatchString(name):
			content, _, err := r.dir.ReadFile(name, 1<<20)
			if err != nil {
				return err
			}
			if read += len(content); read > mostHistoryBytes {
				return unknownEnd("the histories are longer than any server's")
			}
			h, err := parseHistory(string(content))
			id := hex32(name[:8])
			if err != nil || len(h) == 0 || len(h) >= mostTimelines || h[len(h)-1].Timeline >= int64(id) {
				return unknownEnd("the history of timeline %d cannot be read", id)
			}
			histories[id] = h
			newest = max(newest, id)
		}
	}
	h, ok := histories[newest]
	if !ok && newest != 1 {
		return unknownEnd("the history of timeline %d is not there", newest)
	}
	begin := uint64(0)
	for _, s := range h {
		if uint64(s.LSN) < begin || !r.possible(uint64(s.LSN)) {
			return unknownEnd("the history of timeline %d cannot be read", newest)
		}
		r.timelines = append(r.timelines, walTimeline{uint32(s.Timeline), begin, uint64(s.LSN)})
		begin = uint64(s.LSN)
	}
	r.timelines = append(r.timelines, walTimeline{newest, begin, noEnd})
	// Two timelines that both go on from the server's own, and neither from the
	// other: which one it would follow is not for this reader to guess.
	for id, h := range histories {
		i := r.index(id)
		if i < 0 {
			if id > r.minimumTimeline {
				return unknownEnd("timelines %d and %d are of two histories", id, newest)
			}
			continue
		}
		for j, s := range h {
			if j >= i || r.timelines[j].id != uint32(s.Timeline) || r.timelines[j].end != uint64(s.LSN) {
				return unknownEnd("the histories of timelines %d and %d disagree", id, newest)
			}
		}
	}
	own := r.index(r.minimumTimeline)
	if own < 0 || r.timelines[own].begin > r.minimum || r.timelines[own].end < r.minimum {
		return unknownEnd("the server was on timeline %d at %s, and timeline %d does not go on from there", r.minimumTimeline, LSN(r.minimum), newest)
	}
	return nil
}

// possible says whether a record can end at a position: they are aligned, and none
// ends inside the header of a page.
func (r *walReader) possible(at uint64) bool {
	return at%8 == 0 && (at%walPage == 0 || at%walPage >= r.headerAt(at-at%walPage))
}

func (r *walReader) index(timeline uint32) int {
	return slices.IndexFunc(r.timelines, func(t walTimeline) bool { return t.id == timeline })
}

// on is the timeline that a position belongs to, when k is the newest one.
func (r *walReader) on(k int, at uint64) int {
	for k > 0 && r.timelines[k].begin > at {
		k--
	}
	return k
}

func (r *walReader) close() {
	if r.file != nil {
		_ = r.file.Close()
		r.file = nil
	}
}

// load brings the page at an address into r.page; false: there is none.
func (r *walReader) load(f walFile, address uint64) (bool, error) {
	place := walPlace{f, address}
	if r.at == place && r.file != nil {
		return true, nil
	}
	if !r.segments[f] {
		return false, nil
	}
	if err := r.ctx.Err(); err != nil {
		return false, errTooLong
	}
	if r.file == nil || r.open != f {
		r.close()
		per := uint64(1<<32) / r.segment
		file, err := r.dir.OpenFile(fmt.Sprintf("%08X%08X%08X", f.timeline, f.number/per, f.number%per))
		if err != nil {
			return false, err
		}
		r.file, r.open = file, f
	}
	r.at = walPlace{}
	if _, err := r.file.ReadAt(r.page, int64(address%r.segment)); errors.Is(err, io.EOF) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	r.at = place
	return true, nil
}

// find loads the page at an address from the newest timeline up to k that has
// the segment, as PostgreSQL does. It reports false for one that does not belong
// there: a segment is used again under a new name, and what it held stays in it
// until it is written over.
func (r *walReader) find(k int, address uint64) (bool, error) {
	number := address / r.segment
	last := (number+1)*r.segment - 1
	for i := r.on(k, last); i >= 0 && r.timelines[i].end > number*r.segment; i-- {
		f := walFile{r.timelines[i].id, number}
		if !r.segments[f] {
			continue
		}
		there, err := r.load(f, address)
		if err != nil || !there {
			return false, err
		}
		p := r.page
		flags := binary.NativeEndian.Uint16(p[2:])
		if binary.NativeEndian.Uint16(p) != r.pageMagic || flags&^pageFlags != 0 || r.address() != address ||
			binary.NativeEndian.Uint32(p[4:]) != r.timelines[r.on(k, address)].id || (flags&pageLong != 0) != (address%r.segment == 0) {
			return false, nil
		}
		return flags&pageLong == 0 || binary.NativeEndian.Uint64(p[24:]) == r.systemIdentifier &&
			uint64(binary.NativeEndian.Uint32(p[32:])) == r.segment && binary.NativeEndian.Uint32(p[36:]) == walPage, nil
	}
	return false, nil
}

// address is the one the loaded page says it has.
func (r *walReader) address() uint64 { return binary.NativeEndian.Uint64(r.page[8:]) }

func (r *walReader) headerAt(page uint64) uint64 {
	if page%r.segment == 0 {
		return 40
	}
	return 24
}

// ----- the records -----

type walRecord struct {
	complete bool
	// next is where the next record is looked for. start is where this one lies,
	// behind the header of its page.
	next, start uint64
	// headed is where the header of the record ends, when it is there, and previous
	// where that says the record before it lies.
	headed, previous uint64
	// Of a record that is not complete: the last page that has a part of it (the
	// one before it for none), and where it would end at the earliest.
	last, until uint64
	// overwritten: the server ended inside the record, and a later start went on
	// at this page instead. 0 for not.
	overwritten uint64
}

// record reads the one at a position, with k as the newest timeline.
func (r *walReader) record(k int, begin uint64) (walRecord, error) {
	at := begin
	out := walRecord{last: begin - 1 - (begin-1)%walPage, until: begin + walRecordHeader}
	if !r.possible(begin) {
		return out, nil
	}
	page := begin - begin%walPage
	ok, err := r.find(k, page)
	if err != nil || !ok {
		return out, err
	}
	out.last = page
	if at == page {
		// A record that begins with the page: nothing older may go on in it.
		if binary.NativeEndian.Uint16(r.page[2:])&pageContinues != 0 {
			return out, nil
		}
		at += r.headerAt(page)
	}
	out.start = at
	length := uint64(binary.NativeEndian.Uint32(r.page[at%walPage:]))
	if length < walRecordHeader || length > walRecordMax {
		return out, nil
	}
	var header [walRecordHeader]byte
	sum := uint32(0)
	for done := uint64(0); ; {
		n := min(length-done, walPage-at%walPage)
		part := r.page[at%walPage : at%walPage+n]
		if done < walRecordHeader {
			h := copy(header[done:], part)
			part = part[h:]
			if done+uint64(h) == walRecordHeader {
				out.headed, out.previous = at+uint64(h), binary.NativeEndian.Uint64(header[8:])
			}
		}
		sum = crc32.Update(sum, castagnoli, part)
		done, at = done+n, at+n
		if done == length {
			break
		}
		ok, err := r.find(k, at)
		if err != nil {
			return out, err
		}
		if ok {
			flags := binary.NativeEndian.Uint16(r.page[2:])
			if flags&pageOverwrites != 0 {
				out.overwritten = at
				return out, nil
			}
			ok = flags&pageContinues != 0 && uint64(binary.NativeEndian.Uint32(r.page[16:])) == length-done
		}
		if !ok {
			// The header of the page may have arrived in part.
			out.until = max(out.until, at+r.headerAt(at))
			return out, nil
		}
		out.last = at
		at += r.headerAt(at)
	}
	out.until = at
	if crc32.Update(sum, castagnoli, header[:20]) != binary.NativeEndian.Uint32(header[20:]) {
		return out, nil
	}
	out.complete = true
	out.next = (at + 7) &^ 7
	// The rest of the segment stays empty behind the record that ends it.
	const resourceXLOG, segmentSwitch = 0, 0x40
	if header[17] == resourceXLOG && header[16]&0xF0 == segmentSwitch {
		out.next = (at + r.segment - 1) / r.segment * r.segment
	}
	return out, nil
}

// written says whether a complete record was written for this place, and is none
// that an earlier use of the segment left there. Those are intact too, but the one
// before a left one lies at least a segment back.
func (r *walReader) written(rec walRecord) bool {
	return rec.previous < rec.start && rec.start-rec.previous < r.segment
}

// follows says whether the header of a record names the one before it that was read
// last. Before the first record nothing was read (last is 0).
func (r *walReader) follows(k int, begin uint64, rec walRecord, last uint64) (bool, error) {
	if last != 0 {
		return rec.previous == last, nil
	}
	if r.written(rec) || rec.previous >= begin {
		return rec.previous < begin, nil
	}
	page := begin - begin%walPage
	if begin == page {
		// What begins a page came with it.
		return true, nil
	}
	// Left there, or the first behind a record that is longer than a segment. That
	// one ends here then, and the pages lead back to where it begins.
	rest := uint64(0)
	for ; page > rec.previous; page -= walPage {
		ok, err := r.find(k, page)
		if err != nil {
			return false, err
		}
		if !ok {
			return false, unknownEnd("the WAL before %s, which was replayed, is not there", LSN(begin))
		}
		here := uint64(binary.NativeEndian.Uint32(r.page[16:]))
		room := walPage - r.headerAt(page)
		if rest == 0 && (page+r.headerAt(page)+here+7)&^7 != begin || rest != 0 && here != rest+room ||
			binary.NativeEndian.Uint16(r.page[2:])&pageContinues == 0 {
			return false, nil
		}
		rest = here
	}
	// And there a record of just this length begins. A left one names a place too, at
	// times one inside the long record.
	if ok, err := r.find(k, page); err != nil || !ok {
		if err == nil {
			err = unknownEnd("the WAL before %s, which was replayed, is not there", LSN(begin))
		}
		return false, err
	}
	at := rec.previous % walPage
	return at >= r.headerAt(page) && at%8 == 0 && uint64(binary.NativeEndian.Uint32(r.page[at:])) == walPage-at+rest, nil
}

// walk reads from the replayed position on and returns where the WAL ends, and
// where it looked for the next record.
func (r *walReader) walk() (DataEnd, uint64, error) {
	at, last := r.minimum, uint64(0)
	end := at
	timeline := r.minimumTimeline
	newest := len(r.timelines) - 1
	if at%walPage != 0 {
		there := false
		for k := newest; k >= r.on(newest, at-1) && !there; k-- {
			var err error
			if there, err = r.find(k, at-at%walPage); err != nil {
				return DataEnd{}, 0, err
			}
		}
		if !there {
			return DataEnd{}, 0, unknownEnd("the WAL at %s, up to where the server had replayed, is not there", LSN(at))
		}
	}
	for {
		if r.ctx.Err() != nil {
			return DataEnd{}, 0, errTooLong
		}
		var until, next uint64
		// The file of a newer timeline begins with a copy of what the older one had in
		// the segment. When it did not arrive completely, the older one has more.
		for k := newest; k >= r.on(newest, at) && next == 0; k-- {
			rec, err := r.record(k, at)
			if err != nil {
				return DataEnd{}, 0, err
			}
			if rec.complete {
				ok, err := r.follows(k, at, rec, last)
				if err != nil {
					return DataEnd{}, 0, err
				}
				if ok {
					next, end = rec.next, rec.next
					if at < r.timelines[r.on(newest, at)].end && next > r.timelines[r.on(newest, at)].end {
						return DataEnd{}, 0, unknownEnd("a record at %s goes past the end of its timeline", LSN(at))
					}
					last, timeline = rec.start, r.timelines[r.on(newest, at)].id
				}
				rec.until = rec.headed
			} else if rec.overwritten != 0 {
				next = rec.overwritten
			} else if rec.headed != 0 {
				ok, err := r.follows(k, at, rec, last)
				if err != nil {
					return DataEnd{}, 0, err
				}
				if !ok {
					// Not the header of the record that comes here, so its length says nothing.
					rec.until = rec.headed
				}
			}
			until = max(until, rec.until)
		}
		if next == 0 {
			if end <= r.checkpoint {
				return DataEnd{}, 0, unknownEnd("the WAL ends at %s, before the last checkpoint", LSN(end))
			}
			return DataEnd{SystemIdentifier: strconv.FormatUint(r.systemIdentifier, 10), Timeline: int64(timeline), LSN: LSN(end), Incomplete: LSN(until)}, at, nil
		}
		at = next
	}
}

// nothingBehind looks for WAL behind the end: on every timeline of the history
// behind the place where it ended, or the end when that comes first, and on any
// other timeline from the replayed position on.
func (r *walReader) nothingBehind(end uint64) error {
	files := make([]walFile, 0, len(r.segments))
	for f := range r.segments {
		files = append(files, f)
	}
	slices.SortFunc(files, func(a, b walFile) int {
		return strings.Compare(fmt.Sprintf("%08X%016X", a.timeline, a.number), fmt.Sprintf("%08X%016X", b.timeline, b.number))
	})
	for k := range r.timelines {
		if r.ctx.Err() != nil {
			return errTooLong
		}
		stop := min(r.timelines[k].end, end)
		rec, err := r.record(k, stop)
		if err != nil {
			return err
		}
		// A record that is not complete, or damaged, may have intact ones behind it in
		// its last page. When its length is wrong, they lie in its first one.
		first := stop - stop%walPage
		if rec.complete || rec.overwritten != 0 {
			rec.last = first
		}
		if err := r.nothingIn(k, first, stop, rec.start); err != nil {
			return err
		}
		if rec.last > first {
			if err := r.nothingIn(k, rec.last, stop, rec.start); err != nil {
				return err
			}
		}
		for _, f := range files {
			if f.timeline == r.timelines[k].id {
				if err := r.nothingFrom(f, rec.last+walPage); err != nil {
					return err
				}
			}
		}
	}
	for _, f := range files {
		if r.index(f.timeline) < 0 {
			if err := r.nothingFrom(f, r.minimum); err != nil {
				return err
			}
		}
	}
	return nil
}

// nothingIn refuses an intact record in a page that was written for this place,
// from an address on. damaged is where the record lies that ended the reading.
func (r *walReader) nothingIn(k int, page, from, damaged uint64) error {
	if ok, err := r.find(k, page); err != nil || !ok {
		return err
	}
	held := slices.Clone(r.page)
	for at := max(from, page+r.headerAt(page)); at < page+walPage; at += 8 {
		if length := binary.NativeEndian.Uint32(held[at-page:]); length < walRecordHeader || length > walRecordMax {
			continue
		}
		rec, err := r.record(k, at)
		if err != nil {
			return err
		}
		if rec.complete && (r.written(rec) || rec.previous == damaged) {
			return unknownEnd("timeline %d goes on at %s, behind its end or a damaged place", r.timelines[k].id, LSN(at))
		}
	}
	return nil
}

// nothingFrom refuses a page of the file that lies at the place it was written for,
// from the page of an address on.
func (r *walReader) nothingFrom(f walFile, from uint64) error {
	if r.ctx.Err() != nil {
		return errTooLong
	}
	for page := max(f.number*r.segment, from-from%walPage); page < (f.number+1)*r.segment; page += walPage {
		there, err := r.load(f, page)
		if err != nil {
			return err
		}
		if there && r.address() == page {
			return unknownEnd("more WAL lies at %s, behind a gap or a damaged place", LSN(page))
		}
	}
	return nil
}
