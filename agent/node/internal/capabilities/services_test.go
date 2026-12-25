package capabilities

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// listen puts a server on an instance's socket that reads the startup message
// and answers with `reply`; with nil it takes the connection and stays silent.
func listen(t *testing.T, reply []byte) string {
	t.Helper()
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { _ = c.Close() })
			var n [4]byte
			if _, err := io.ReadFull(c, n[:]); err != nil {
				return
			}
			_, _ = io.CopyN(io.Discard, c, int64(binary.BigEndian.Uint32(n[:])-4))
			if reply != nil {
				_, _ = c.Write(reply)
			}
		}
	}()
	return dir
}

// A server that hangs gets one connection, however many heartbeats pass, and
// its state is reported again as soon as it answers.
func TestAHangingInstanceIsAskedOnce(t *testing.T) {
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	taken := make(chan net.Conn, 16)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			taken <- c
		}
	}()
	env := &Env{Config: &config.Config{Instances: []config.Instance{
		{LocalName: "17/main", Port: 5432, SocketDirectory: dir}}}}
	look := Services(env)
	// Asked without waiting, as for the first heartbeat of a session.
	over, stop := context.WithCancel(context.Background())
	stop()
	asked := time.Now()
	if got := look(over); got[0].ServiceState != "unknown" || time.Since(asked) > time.Second {
		t.Fatalf("%+v after %v", got, time.Since(asked))
	}
	for range 5 {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		got := look(ctx)
		cancel()
		if got[0].ServiceState != "unknown" {
			t.Fatalf("%+v", got)
		}
	}
	first := <-taken
	if n := len(taken); n != 0 {
		t.Fatalf("%d more connections to a server that hangs", n)
	}
	// It comes back: the waiting look ends, and the next one asks anew.
	_, _ = first.Write(refusal("53300"))
	_ = first.Close()
	go func() {
		for c := range taken {
			_, _ = c.Write(refusal("53300"))
			_ = c.Close()
		}
	}()
	for deadline := time.Now().Add(10 * time.Second); ; {
		if look(context.Background())[0].ServiceState == "running" {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the server answers again and is still unknown")
		}
	}
}

// Also one that lets the agent in and then answers nothing: the look has no
// limit of its own that would end it.
func TestAnInstanceThatHangsAfterTheSignInIsAskedOnce(t *testing.T) {
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	var taken atomic.Int32
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			taken.Add(1)
			t.Cleanup(func() { _ = c.Close() })
			_, _ = c.Write([]byte("R\x00\x00\x00\x08\x00\x00\x00\x00Z\x00\x00\x00\x05I"))
		}
	}()
	t.Cleanup(func() { _ = l.Close() })
	look := Services(&Env{Config: &config.Config{Instances: []config.Instance{
		{LocalName: "17/main", Port: 5432, SocketDirectory: dir}}}})
	for end := time.Now().Add(pgwire.SystemSchemaLimit + time.Second); time.Now().Before(end); {
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		if got := look(ctx); got[0].ServiceState != "unknown" {
			t.Errorf("%+v", got)
		}
		cancel()
	}
	if n := taken.Load(); n != 1 {
		t.Errorf("%d connections to a server that hangs", n)
	}
}

// The hello of every attempt to reconnect looks as well, for example while the
// gateway is away.
func TestTheHelloAsksAHangingInstanceOnce(t *testing.T) {
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL.5432"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	taken := make(chan net.Conn, 16)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			taken <- c
		}
	}()
	hello := Inventory(&Env{Config: &config.Config{Instances: []config.Instance{
		{LocalName: "17/main", Port: 5432, SocketDirectory: dir}}}})
	for range 2 {
		if got := hello(); len(got) != 0 {
			t.Fatalf("an instance that does not answer is in the hello: %+v", got)
		}
	}
	_ = (<-taken).Close()
	if n := len(taken); n != 0 {
		t.Fatalf("%d more connections to a server that hangs", n)
	}
}

func wire(kind byte, body string) []byte {
	return append(binary.BigEndian.AppendUint32([]byte{kind}, uint32(len(body)+4)), body...)
}

func refusal(code string) []byte {
	return wire('E', "SFATAL\x00VFATAL\x00C"+code+"\x00Mtext of the server\x00\x00")
}

func TestServicesReportsEveryMappedInstance(t *testing.T) {
	// What a killed server leaves behind: its socket file, and nobody behind it.
	crashed := t.TempDir()
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(crashed, ".s.PGSQL.5432"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	l.SetUnlinkOnClose(false)
	_ = l.Close()

	want := map[string]string{}
	var instances []config.Instance
	for _, c := range []struct{ name, state, dir string }{
		{"17/stopped", "stopped", t.TempDir()},
		{"17/crashed", "stopped", crashed},
		{"17/starting", "unknown", listen(t, refusal("57P03"))},
		{"17/killed", "unknown", listen(t, refusal("57P02"))},
		{"17/full", "running", listen(t, refusal("53300"))},
		{"17/password", "running", listen(t, wire('R', "\x00\x00\x00\x03"))},
		{"17/hangs", "unknown", listen(t, nil)},
		{"17/hangs-too", "unknown", listen(t, nil)},
	} {
		want[c.name] = c.state
		instances = append(instances, config.Instance{LocalName: c.name, Port: 5432, SocketDirectory: c.dir})
	}
	start := time.Now()
	got := Services(&Env{Config: &config.Config{Instances: instances}})(context.Background())
	if took := time.Since(start); took >= 2*lookLimit {
		t.Fatalf("two hanging instances delayed the heartbeat by %s", took)
	}
	if len(got) != len(instances) {
		t.Fatalf("%d of %d instances reported", len(got), len(instances))
	}
	for _, c := range got {
		if c.ServiceState != want[c.LocalName] {
			t.Errorf("%s: %s, want %s", c.LocalName, c.ServiceState, want[c.LocalName])
		}
		if c.WALDirectoryBytes != 0 || c.PendingRestart || c.ServerCertificateExpiresAt != nil {
			t.Errorf("%s: numbers nobody read: %+v", c.LocalName, c)
		}
	}
}

func TestServicesWithoutInstancesIsAnEmptyList(t *testing.T) {
	if got := Services(&Env{Config: &config.Config{}})(context.Background()); got == nil || len(got) != 0 {
		t.Fatalf("%v", got)
	}
}
