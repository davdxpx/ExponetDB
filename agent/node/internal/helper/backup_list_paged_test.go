package helper

import (
	"fmt"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
)

// holedListing is a repo-ls listing of archive 17-1 with one missing segment before each of the
// holes: segments 1, 3, 5, … over as many logs of 256 as it takes.
func holedListing(holes int) string {
	var l strings.Builder
	l.WriteString("{")
	for n := 0; n <= holes; n++ {
		if n > 0 {
			l.WriteString(",")
		}
		at := 1 + 2*n
		fmt.Fprintf(&l, `"17-1/00000001%08X/00000001%08X%08X-%040x.gz":{"type":"file"}`, at/256, at/256, at%256, n)
	}
	l.WriteString("}")
	return l.String()
}

// manyBackups is pgBackRest's info with n full backups, one a minute.
func manyBackups(n int) string {
	var entries []string
	for i := range n {
		entries = append(entries, fmt.Sprintf(`{"archive":{"start":"000000010000000000000002","stop":"000000010000000000000002"},"database":{"id":1,"repo-key":1},"error":false,`+
			`"info":{"size":23176062,"repository":{"size":3028544}},"label":"2026%04d-%06dF","lsn":{"start":"0/2000028","stop":"0/2000120"},"timestamp":{"start":%d,"stop":%d},"type":"full"}`,
			1000+i/1000, i%1000, 1791162000+60*i, 1791162030+60*i))
	}
	return `[{"archive":[{"database":{"id":1,"repo-key":1},"id":"17-1","max":"0000000100000000000000FF","min":"000000010000000000000001"}],"backup":[` +
		strings.Join(entries, ",") + `],"cipher":"none","db":[{"id":1,"repo-key":1,"system-id":` + sysid + `,"version":"17"}],"name":"main","status":{"code":0,"message":"ok"}}]`
}

// withListing answers every archive listing with the given text.
func (b *benv) withListing(listing func() string) {
	answer := b.run.fn
	b.run.fn = func(c Command) (Output, error) {
		if strings.Contains(strings.Join(c.Args, " "), " repo-ls ") {
			return Output{Stdout: []byte(listing())}, nil
		}
		return answer(c)
	}
}

func pagedArgs(repo canon.Object, backups, gaps int) canon.Object {
	return canon.Object{{Name: "cluster", Value: cluster()}, {Name: "repository", Value: repo},
		{Name: "backupOffset", Value: canon.Number(backups)}, {Name: "gapOffset", Value: canon.Number(gaps)}}
}

func member[T canon.Value](t *testing.T, o canon.Object, name string) T {
	t.Helper()
	v, _ := o.Get(name)
	out, ok := v.(T)
	if !ok {
		t.Fatalf("%s is %T", name, v)
	}
	return out
}

// listPage asks for one page and checks it against the contract and the message limit.
func (b *benv) listPage(repo canon.Object, backups, gaps int) canon.Object {
	b.t.Helper()
	r := b.mustCall(OpBackupList, b.job("backup.list", pagedArgs(repo, backups, gaps)))
	if err := b.h.Schema.ValidateResult(backupListPaged, r); err != nil {
		b.t.Fatal(err)
	}
	if data, err := canon.Canonicalize(r); err != nil || len(data) > helperproto.MaxMessage*3/4 {
		b.t.Fatalf("a page of %d bytes (%v)", len(data), err)
	}
	return r
}

// A list whose WAL archive has more than 64 gaps was reported as cut, although every backup was
// in it: backup.list@1 has one flag for all it leaves out. backup.list@2 leaves nothing out.
func TestManyWalGapsDoNotCutTheBackupList(t *testing.T) {
	const holes = 70
	b := newBackupEnv(t)
	b.withListing(func() string { return holedListing(holes) })
	old := b.mustCall(OpBackupList, b.job("backup.list",
		canon.Object{{Name: "cluster", Value: cluster()}, {Name: "repository", Value: pgbrRepo()}}, major(1)))
	if n, cut := len(member[canon.Array](t, old, "backups")), member[canon.Bool](t, old, "truncated"); n != 5 || cut != true {
		t.Fatalf("backup.list@1: %d backups, truncated %v", n, cut)
	}
	r := b.listPage(pgbrRepo(), 0, 0)
	if got := len(member[canon.Array](t, r, "backups")); got != 5 {
		t.Fatalf("%d of 5 backups", got)
	}
	gaps := member[canon.Array](t, r, "gaps")
	if len(gaps) != holes {
		t.Fatalf("%d of %d gaps", len(gaps), holes)
	}
	first, _ := canon.Canonicalize(gaps[0])
	if string(first) != `{"after":"000000010000000000000003","archiveId":"17-1","before":"000000010000000000000001"}` {
		t.Fatalf("first gap %s", first)
	}
	for name, want := range map[string]int{"backupsTotal": 5, "gapsTotal": holes, "unreadBackups": 0, "unreadArchives": 0} {
		if got, _ := r.Get(name); got != canon.Number(want) {
			t.Fatalf("%s is %v, want %d", name, got, want)
		}
	}
}

// The pages of a list longer than one hold every backup and every gap once, under one digest.
func TestALongBackupListIsReadPageByPage(t *testing.T) {
	const backups, holes = 1234, 4567
	b := newBackupEnv(t)
	b.info = manyBackups(backups)
	b.withListing(func() string { return holedListing(holes) })
	labels, ends, digests := map[string]bool{}, map[string]bool{}, map[string]bool{}
	pages := 0
	for bo, g := 0, 0; bo < backups || g < holes; pages++ {
		if pages > 10 {
			t.Fatal("the pages do not end")
		}
		r := b.listPage(pgbrRepo(), bo, g)
		digests[string(member[canon.String](t, r, "catalogDigest"))] = true
		page := member[canon.Array](t, r, "backups")
		for _, e := range page {
			labels[string(member[canon.String](t, e.(canon.Object), "label"))] = true
		}
		bo += len(page)
		found := member[canon.Array](t, r, "gaps")
		for _, e := range found {
			ends[string(member[canon.String](t, e.(canon.Object), "after"))] = true
		}
		g += len(found)
	}
	if pages != 3 || len(labels) != backups || len(ends) != holes || len(digests) != 1 {
		t.Fatalf("%d pages, %d backups, %d gaps, %d digests", pages, len(labels), len(ends), len(digests))
	}
	// The engine's own list is not cut at the default 1 MiB either.
	if info := b.run.find(SystemdRun, "info"); len(info) == 0 || info[0].MaxOutput != listingMaxOutput {
		t.Fatalf("info: %v", info)
	}
	// An offset past the end is an empty page, not an error.
	if r := b.listPage(pgbrRepo(), backups+10, holes+10); len(member[canon.Array](t, r, "backups")) != 0 || len(member[canon.Array](t, r, "gaps")) != 0 {
		t.Fatal("entries past the end")
	}
}

// The digest names the state the pages belong to: it changes with a backup, a gap or an archive
// that can no longer be listed, and not with the next segment that is archived.
func TestTheListDigestFollowsTheRepository(t *testing.T) {
	b := newBackupEnv(t)
	listing := continuousListing("17-1", 1, 6)
	b.withListing(func() string { return listing })
	digest := func() string {
		return string(member[canon.String](t, b.listPage(pgbrRepo(), 0, 0), "catalogDigest"))
	}
	first := digest()
	b.info = strings.Replace(b.info, `"max":"000000010000000000000006"`, `"max":"000000010000000000000007"`, 1)
	listing = continuousListing("17-1", 1, 7)
	if digest() != first {
		t.Fatal("the next archived segment changed the digest")
	}
	listing = holedListing(3)
	holed := digest()
	listing = "not json"
	unlisted := b.listPage(pgbrRepo(), 0, 0)
	if archive := member[canon.Array](t, unlisted, "archive"); member[canon.Bool](t, archive[0].(canon.Object), "listed") {
		t.Fatal("an archive that could not be listed is reported as listed")
	}
	listing = continuousListing("17-1", 1, 7)
	b.info = strings.Replace(b.info, `"label":"20261005-010000F",`, `"label":"20261005-010001F",`, 1)
	seen := map[string]bool{first: true, holed: true, string(member[canon.String](t, unlisted, "catalogDigest")): true, digest(): true}
	if len(seen) != 4 {
		t.Fatalf("%d digests of 4 states", len(seen))
	}
}

// What the agent cannot read is counted, and the rest is still there.
func TestUnreadableEntriesAreCounted(t *testing.T) {
	b := newBackupEnv(t)
	b.info = strings.Replace(b.info, `"type":"diff"`, `"type":"snapshot"`, 1)
	r := b.listPage(pgbrRepo(), 0, 0)
	if unread, _ := r.Get("unreadBackups"); unread != canon.Number(1) || len(member[canon.Array](t, r, "backups")) != 4 {
		t.Fatalf("unread %v", unread)
	}
	s, err := parsePgbrInfo([]byte(b.info), "main")
	if err != nil {
		t.Fatal(err)
	}
	for len(s.Archive) < listMaxArchives+3 {
		a := s.Archive[0]
		a.ID = fmt.Sprintf("17-%d", len(s.Archive)+1)
		s.Archive = append(s.Archive, a)
	}
	c := pgbrCatalog(s, "2.60.0", nil)
	last := member[canon.String](t, c.archive[len(c.archive)-1].(canon.Object), "id")
	if c.unreadArchives != 3 || len(c.archive) != listMaxArchives || last != "17-67" {
		t.Fatalf("%d archives, %d unread, newest %s", len(c.archive), c.unreadArchives, last)
	}
}

func TestResticListIsPagedToo(t *testing.T) {
	b := newBackupEnv(t)
	dir := b.root + "/etc/exponetdb-node/repositories/" + repoID
	writeFile(t, dir+"/repository", "s3:https://objects.example.test/bucket/prefix\n", 0o600)
	writeFile(t, dir+"/password", resticPass, 0o600)
	writeFile(t, dir+"/env", "", 0o600)
	r := b.listPage(resticRepo(), 0, 0)
	if total, _ := r.Get("backupsTotal"); total != canon.Number(1) || len(member[canon.Array](t, r, "backups")) != 1 {
		t.Fatalf("restic: %v", r)
	}
}
