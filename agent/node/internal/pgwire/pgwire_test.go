package pgwire

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeServer answers one startup with the given authentication request.
func fakeServer(t *testing.T, auth uint32, extra []byte) Options {
	t.Helper()
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		var n [4]byte
		if _, err := io.ReadFull(c, n[:]); err != nil {
			return
		}
		_, _ = io.CopyN(io.Discard, c, int64(binary.BigEndian.Uint32(n[:])-4))
		body := binary.BigEndian.AppendUint32(nil, auth)
		_, _ = c.Write(message('R', append(body, extra...)))
		time.Sleep(100 * time.Millisecond)
	}()
	return Options{SocketDirectory: dir, Port: 5432, User: "exponetdb_node", Database: "postgres"}
}

func TestPasswordAuthenticationIsRefused(t *testing.T) {
	for _, auth := range []uint32{3, 5, 10} { // cleartext, MD5, SASL
		o := fakeServer(t, auth, []byte{0, 0, 0, 0})
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, err := Connect(ctx, o)
		cancel()
		if !errors.Is(err, ErrAuthentication) {
			t.Fatalf("auth %d: %v", auth, err)
		}
	}
}

// The context can end while the server's key is being read. Nothing runs yet, so
// nothing is cancelled: a second connection would be the order to do that.
func TestTheContextEndsDuringTheStartup(t *testing.T) {
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	more := make(chan bool, 1)
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		// Once it wrote, the client waits for the answer.
		_, _ = c.Read(make([]byte, 1))
		_, _ = c.Write(message('K', make([]byte, 8)))
		cancel()
		_ = l.(*net.UnixListener).SetDeadline(time.Now().Add(300 * time.Millisecond))
		second, err := l.Accept()
		if err == nil {
			_ = second.Close()
		}
		more <- err == nil
	}()
	if _, err := Connect(ctx, Options{SocketDirectory: dir, Port: 5432, User: "u", Database: "d"}); err == nil {
		t.Fatal("connected although the context ended")
	}
	if <-more {
		t.Fatal("a statement was cancelled that nobody started")
	}
}

func TestOversizedMessageIsRefused(t *testing.T) {
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = c.Write([]byte{'R', 0x7f, 0xff, 0xff, 0xff})
		time.Sleep(100 * time.Millisecond)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := Connect(ctx, Options{SocketDirectory: dir, Port: 5432, User: "u", Database: "d"}); err == nil {
		t.Fatal("an oversized message was accepted")
	}
}

func TestDataRowBounds(t *testing.T) {
	if _, err := dataRow([]byte{0, 1, 0, 0, 0, 9, 'a'}); err == nil {
		t.Fatal("a value beyond the row was accepted")
	}
	vals, err := dataRow([]byte{0, 2, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 1, 'x'})
	if err != nil || vals[0] != nil || vals[1] == nil || *vals[1] != "x" {
		t.Fatalf("%v %v", vals, err)
	}
	if _, err := encodeArg("a\x00b"); err == nil {
		t.Fatal("a NUL argument was accepted")
	}
}

// versionedServer refuses the first startup when it names event_triggers, as
// a server without the setting does, and answers the next one with version.
func versionedServer(t *testing.T, code, version string) (Options, chan string) {
	t.Helper()
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	seen := make(chan string, 4)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			var n [4]byte
			if _, err := io.ReadFull(c, n[:]); err != nil {
				_ = c.Close()
				continue
			}
			startup := make([]byte, binary.BigEndian.Uint32(n[:])-4)
			_, _ = io.ReadFull(c, startup)
			seen <- string(startup)
			if strings.Contains(string(startup), "event_triggers=off") {
				_, _ = c.Write(message('E', []byte("SFATAL\x00VFATAL\x00C"+code+"\x00\x00")))
			} else {
				_, _ = c.Write(message('R', []byte{0, 0, 0, 0}))
				_, _ = c.Write(message('S', []byte("server_version\x00"+version+"\x00")))
				_, _ = c.Write(message('Z', []byte("I")))
			}
			go func() {
				time.Sleep(200 * time.Millisecond)
				_ = c.Close()
			}()
		}
	}()
	return Options{SocketDirectory: dir, Port: 5432, User: "exponetdb_node", Database: "postgres"}, seen
}

// A program gets the setting unless the server is too old for it or the role
// may not change it; a server that does not answer changes nothing.
func TestProgramOptions(t *testing.T) {
	const held = "-c event_triggers=off " + ProgramSettings
	for _, c := range []struct {
		code  string
		major int
		want  string
	}{{"42501", 17, ProgramSettings}, {"53300", 17, held}, {"53300", 16, ProgramSettings}} {
		o, _ := versionedServer(t, c.code, "17.6")
		if got := ProgramOptions(t.Context(), o, c.major); got != c.want {
			t.Errorf("%s %d: %q", c.code, c.major, got)
		}
	}
	if got := ProgramOptions(t.Context(), Options{SocketDirectory: t.TempDir(), Port: 5432}, 18); got != held {
		t.Errorf("without a server: %q", got)
	}
}

// Only a server older than PostgreSQL 17 gets a session that does not keep
// event triggers off; any other refusal of the setting ends the connection.
func TestASessionWithoutTheEventTriggerSettingNeedsAnOlderServer(t *testing.T) {
	for _, c := range []struct {
		code, version string
		attempts      int
		ok            bool
	}{
		{"42704", "16.10 (Debian 16.10-1.pgdg13+1)", 2, true},
		{"42704", "17.6", 2, false},
		{"42704", "18beta1", 2, false},
		{"42704", "", 2, false},
		{"42501", "17.6", 1, false},
		{"53300", "16.10", 1, false},
	} {
		o, seen := versionedServer(t, c.code, c.version)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		conn, err := Connect(ctx, o)
		cancel()
		if (err == nil) != c.ok || (conn != nil) != c.ok {
			t.Errorf("%s %q: %v", c.code, c.version, err)
		}
		if conn != nil {
			_ = conn.Close()
			// The answer is kept for this server: the next session asks once.
			again, err := Connect(t.Context(), o)
			if err != nil {
				t.Fatal(err)
			}
			_ = again.Close()
			c.attempts++
		}
		if len(seen) != c.attempts {
			t.Errorf("%s %q: %d attempts", c.code, c.version, len(seen))
		}
		for range len(seen) {
			if s := <-seen; !strings.Contains(s, "-c role=none") || !strings.Contains(s, "-c local_preload_libraries=") {
				t.Errorf("startup without the settings of every session: %q", s)
			}
		}
	}
}

func TestSessionOptionsNameOnlyWhatTheVersionKnows(t *testing.T) {
	for major, want := range map[int][2]bool{13: {false, false}, 14: {true, false}, 16: {true, false}, 17: {true, true}, 18: {true, true}} {
		got := SessionOptions(major)
		if !strings.HasPrefix(got, "-c search_path=pg_catalog -c ") || !strings.Contains(got, " -c role=none ") {
			t.Errorf("%d: %s", major, got)
		}
		if strings.Contains(got, "idle_session_timeout=0") != want[0] || strings.Contains(got, "event_triggers=off") != want[1] {
			t.Errorf("%d: %s", major, got)
		}
	}
}
