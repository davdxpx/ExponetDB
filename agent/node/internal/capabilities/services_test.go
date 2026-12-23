package capabilities

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"path/filepath"
	"testing"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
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
	if took := time.Since(start); took >= 2*serviceLimit {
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
