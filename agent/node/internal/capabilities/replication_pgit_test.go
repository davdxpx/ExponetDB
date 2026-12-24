//go:build pgit

package capabilities

import (
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
)

// asPostgres runs a program of the instance's PostgreSQL as its owner.
func asPostgres(t *testing.T, in config.Instance, name string, args ...string) error {
	t.Helper()
	owner, err := user.Lookup("postgres")
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := strconv.Atoi(owner.Uid)
	gid, _ := strconv.Atoi(owner.Gid)
	major, _, _ := strings.Cut(in.LocalName, "/")
	cmd := exec.Command(filepath.Join("/usr/lib/postgresql", major, "bin", name), args...)
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
	// Not a pipe: the postmaster would keep it open.
	out, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Run(); err != nil {
		text, _ := os.ReadFile(out.Name())
		return fmt.Errorf("%s: %w: %s", name, err, text)
	}
	return nil
}

func sub(o canon.Object, name string) canon.Object { v, _ := member(o, name).(canon.Object); return v }

func isNull(o canon.Object, name string) bool { _, ok := member(o, name).(canon.Null); return ok }

// number is -1 for null, so that an unknown value never passes for 0.
func number(o canon.Object, name string) int64 {
	n, ok := member(o, name).(canon.Number)
	if !ok {
		return -1
	}
	return int64(n)
}

func named(a canon.Array, key, name string) canon.Object {
	for _, v := range a {
		if o, ok := v.(canon.Object); ok && text(o, key) == name {
			return o
		}
	}
	return nil
}

// A primary and a real standby beside it: following, paused, cut off and
// promoted. What is not known is null at every step.
func TestReplicationInspect(t *testing.T) {
	const slot, unused = "exponetdb_it_standby", "exponetdb_it_unused"
	eachMajor(t, func(t *testing.T, h *harness) {
		args := obj("cluster", h.cluster())
		alone := h.must("replication.inspect@1", args)
		if text(alone, "role") != "primary" || !isNull(alone, "standby") || number(alone, "timeline") != 1 ||
			number(sub(alone, "settings"), "maxConnections") < 1 || !isNull(sub(alone, "settings"), "maxSlotWalKeepBytes") {
			t.Fatalf("%s", mustJSON(alone))
		}

		h.sql(`SELECT pg_catalog.pg_create_physical_replication_slot($1, true)`, slot)
		h.sql(`SELECT pg_catalog.pg_create_physical_replication_slot($1)`, unused)
		dir, err := os.MkdirTemp("/var/tmp", "exdb-standby-")
		if err != nil {
			t.Fatal(err)
		}
		data := filepath.Join(dir, "data")
		t.Cleanup(func() {
			_ = asPostgres(t, h.in, "pg_ctl", "stop", "-w", "-m", "immediate", "-D", data)
			_ = os.RemoveAll(dir)
			for _, s := range []string{slot, unused} {
				h.eventually("the slot is free", func() bool {
					return h.sql(`SELECT count(*) FROM pg_catalog.pg_replication_slots WHERE slot_name = $1 AND active`, s)[0] == "0"
				})
				h.sql(`SELECT pg_catalog.pg_drop_replication_slot($1)`, s)
			}
			h.sql(`DROP TABLE IF EXISTS public.exdb_it_replication`)
		})
		info, err := os.Stat(h.in.DataDirectory)
		if err != nil {
			t.Fatal(err)
		}
		owner := info.Sys().(*syscall.Stat_t)
		if err := os.Chown(dir, int(owner.Uid), int(owner.Gid)); err != nil {
			t.Fatal(err)
		}
		if err := asPostgres(t, h.in, "pg_basebackup", "-h", h.in.SocketDirectory, "-p", strconv.Itoa(h.in.Port),
			"-D", data, "-R", "-S", slot, "-X", "stream", "-c", "fast"); err != nil {
			t.Fatal(err)
		}
		in := h.in
		in.Port, in.DataDirectory = h.in.Port+100, data
		if err := asPostgres(t, in, "pg_ctl", "start", "-w", "-s", "-D", data, "-l", filepath.Join(dir, "log"), "-o",
			fmt.Sprintf("-c config_file=%s -c data_directory=%s -c port=%d -c external_pid_file=%s", in.ConfigFile, data, in.Port, filepath.Join(dir, "pid"))); err != nil {
			t.Fatal(err)
		}
		s := newHarness(t, in)

		// Following: all of what the primary wrote is replayed.
		h.sql(`CREATE TABLE public.exdb_it_replication (n int)`)
		var member canon.Object
		s.eventually("the standby follows", func() bool {
			member = s.must("replication.inspect@1", args)
			st := sub(member, "standby")
			return text(sub(st, "receiver"), "status") == "streaming" && number(st, "lagBytes") == 0 &&
				s.sql(`SELECT pg_catalog.to_regclass('public.exdb_it_replication') IS NOT NULL`)[0] == "t"
		})
		st := sub(member, "standby")
		if text(member, "role") != "standby" || number(member, "timeline") != 1 || !boolOf(st, "upstreamConfigured") ||
			text(sub(st, "receiver"), "slot") != slot || number(st, "lagMilliseconds") < 0 || isNull(st, "lastReplayedCommitAt") {
			t.Fatalf("%s", mustJSON(member))
		}
		if got := mustJSON(member); strings.Contains(got, h.in.SocketDirectory) || strings.Contains(got, "application") {
			t.Fatalf("the result names the connection: %s", got)
		}
		h.eventually("the primary knows that it follows", func() bool {
			p := h.must("replication.inspect@1", args)
			f := named(list(p, "followers"), "slot", slot)
			return text(f, "state") == "streaming" && number(f, "lagBytes") == 0 && number(p, "followersTotal") >= 1
		})

		// Paused: behind on both sides, and older with every reading.
		s.sql(`SELECT pg_catalog.pg_wal_replay_pause()`)
		h.sql(`INSERT INTO public.exdb_it_replication SELECT generate_series(1, 1000)`)
		var first int64
		s.eventually("the standby is behind", func() bool {
			st = sub(s.must("replication.inspect@1", args), "standby")
			first = number(st, "lagMilliseconds")
			return boolOf(st, "replayPaused") && number(st, "lagBytes") > 0 && first >= 0
		})
		time.Sleep(20 * time.Millisecond)
		if again := number(sub(s.must("replication.inspect@1", args), "standby"), "lagMilliseconds"); again <= first {
			t.Fatalf("a paused standby's lag went from %d to %d ms", first, again)
		}
		h.eventually("the primary sees it behind", func() bool {
			return number(named(list(h.must("replication.inspect@1", args), "followers"), "slot", slot), "lagBytes") > 0
		})

		// Cut off: the lag is unknown, not 0 and not the last one.
		s.sql(`SELECT pg_catalog.pg_wal_replay_resume()`)
		s.sql(`ALTER SYSTEM SET primary_conninfo = ''`)
		s.sql(`SELECT pg_catalog.pg_reload_conf()`)
		s.eventually("nothing is received", func() bool {
			st = sub(s.must("replication.inspect@1", args), "standby")
			return isNull(st, "receiver")
		})
		if !isNull(st, "lagBytes") || !isNull(st, "lagMilliseconds") || boolOf(st, "upstreamConfigured") {
			t.Fatalf("%s", mustJSON(st))
		}
		h.eventually("the slot waits", func() bool {
			slots := list(h.must("replication.inspect@1", args), "slots")
			mine, idle := named(slots, "name", slot), named(slots, "name", unused)
			if number(idle, "retainedBytes") != -1 {
				t.Fatalf("a slot that reserves nothing: %s", mustJSON(idle))
			}
			return !boolOf(mine, "active") && boolOf(mine, "physical") && number(mine, "retainedBytes") >= 0
		})

		// Promoted: a primary on the next timeline.
		if s.sql(`SELECT pg_catalog.pg_promote()`)[0] != "t" {
			t.Fatal("not promoted")
		}
		promoted := s.must("replication.inspect@1", args)
		if text(promoted, "role") != "primary" || number(promoted, "timeline") != 2 || !isNull(promoted, "standby") {
			t.Fatalf("%s", mustJSON(promoted))
		}
	})
}

func (h *harness) eventually(what string, ok func() bool) {
	h.t.Helper()
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if ok() {
			return
		}
	}
	h.t.Fatalf("%s: not within 30 s", what)
}
