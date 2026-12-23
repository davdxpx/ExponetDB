package replica

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

const (
	// privatePort only names the socket: no private server listens on a network.
	privatePort = 50432
	// socketPathMax is what the kernel takes for the path of a socket.
	socketPathMax = 107
)

// room is a working directory for private servers: their configuration, their
// log and the directory of their socket, which admits only the servers' user.
type room struct {
	directory string
	superuser string
	programs  Programs
}

func (r room) socket() string { return r.directory + "/run" }

func (r room) valid() error {
	if len(r.socket())+len("/.s.PGSQL.50432") > socketPathMax {
		return fmt.Errorf("%w: the path of the data directory is too long for a socket beside it", ErrConfiguration)
	}
	return nil
}

func (r room) connect(ctx context.Context, database string) (*pgwire.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, askWait)
	defer cancel()
	c, err := pgwire.Connect(ctx, pgwire.Options{SocketDirectory: r.socket(), Port: privatePort, User: r.superuser, Database: database})
	if err != nil {
		return nil, err
	}
	if err := setQuiet(ctx, c); err != nil {
		_ = c.Close()
		return nil, err
	}
	return c, nil
}

// make creates the directory for the user of the servers, who owns the directory
// above it.
func (r room) make() error {
	parentPath, _, err := fsafe.Split(r.directory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	o, err := parent.Owner()
	if err != nil {
		return err
	}
	if o.UID == 0 {
		return fmt.Errorf("%w: the directory above the data directory belongs to root, not to the user of the server", ErrConfiguration)
	}
	o.Mode = 0o700
	for _, d := range []string{r.directory, r.socket()} {
		if err := makeDirectory(d, o); err != nil {
			return err
		}
	}
	// The directory of the socket admits nobody but the servers' user and root.
	return r.install("hba.conf", []byte("local all all trust\nlocal replication all reject\n"))
}

func (r room) install(name string, content []byte) error {
	dir, err := fsafe.OpenDir(r.directory)
	if err != nil {
		return err
	}
	defer dir.Close()
	o, err := dir.Owner()
	if err != nil {
		return err
	}
	o.Mode = 0o600
	return dir.Install(name, content, o)
}

func makeDirectory(directory string, o fsafe.Owner) error {
	parentPath, name, err := fsafe.Split(directory)
	if err != nil {
		return err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	err = parent.Mkdir(name, o)
	if !errors.Is(err, fsafe.ErrExist) {
		return err
	}
	dir, err := parent.OpenDir(name)
	if err != nil {
		return err
	}
	defer dir.Close()
	if is, err := dir.Owner(); err != nil || is == o {
		return err
	}
	names, err := dir.Names()
	if err != nil {
		return err
	}
	if len(names) != 0 {
		return fmt.Errorf("%w: a working directory of the new version belongs to somebody else", ErrConfiguration)
	}
	// A cut left it between its creation and its owner.
	if err := parent.RemoveDir(name); err != nil {
		return err
	}
	return parent.Mkdir(name, o)
}

// configuration: no network, no archive, no jobs of anybody. A promoted
// copy with the primary's configuration would write into the primary's archive
// and run its scheduled jobs a second time.
func (r room) configuration(limits Limits, libraries []string, more string) ([]byte, error) {
	var b strings.Builder
	b.WriteString("# Written by the ExponetDB node for a server that nobody else reaches.\n" +
		"listen_addresses = ''\nport = " + strconv.Itoa(privatePort) + "\n" +
		"unix_socket_directories = '" + r.socket() + "'\nunix_socket_permissions = 0700\n" +
		"hba_file = '" + r.directory + "/hba.conf'\n" +
		"archive_mode = off\nmax_logical_replication_workers = 0\nwal_level = replica\nhot_standby = on\n" +
		"logging_collector = off\nshared_preload_libraries = '" + strings.Join(libraries, ",") + "'\n")
	for _, name := range limitNames {
		n, ok := limits[name]
		if !ok || n < 0 {
			return nil, fmt.Errorf("replica: the value of %s is not known", name)
		}
		b.WriteString(name + " = " + strconv.FormatInt(n, 10) + "\n")
	}
	b.WriteString(more)
	return []byte(b.String()), nil
}

// privateServer is a server that no service starts and no client reaches. It is
// started with a configuration file of its own, whatever its directory holds.
type privateServer struct {
	room            room
	bin, data, conf string
	// more are settings of its command line, which wins over every file. Their
	// values go through a shell.
	more []string
}

func (s *privateServer) settings() []string {
	args := []string{"-c", "config_file=" + s.conf}
	for _, m := range s.more {
		args = append(args, "-c", m)
	}
	return args
}

// running does not ask pg_ctl: that one takes any living process with the number
// in postmaster.pid for the server, and would stop it.
func (s *privateServer) running(ctx context.Context) (bool, error) {
	if ok, err := isThere(s.data); err != nil || !ok {
		return false, err
	}
	parentPath, name, err := fsafe.Split(s.data)
	if err != nil {
		return false, err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if err != nil {
		return false, err
	}
	defer parent.Close()
	for {
		pid, ours, err := serverProcess(parent, name)
		// pg_ctl starts it as postgres, so another program is not this server.
		if err != nil && !errors.Is(err, errRenamed) {
			return false, err
		}
		if ours && pid < 0 {
			// initdb was ended and the process it had started is not gone yet.
			// Nothing can stop it but itself.
			if err := pause(ctx); err != nil {
				return false, err
			}
			continue
		}
		if pid != 0 && !ours {
			// PostgreSQL would not start beside it.
			data, err := parent.OpenDir(name)
			if err != nil {
				return false, err
			}
			defer data.Close()
			if err := data.Remove(pidFile); err != nil && !errors.Is(err, fsafe.ErrNotExist) {
				return false, err
			}
		}
		return ours, nil
	}
}

func (s *privateServer) Start(ctx context.Context) error {
	if on, err := s.running(ctx); err != nil || on {
		return err
	}
	work, err := fsafe.OpenDir(s.room.directory)
	if err != nil {
		return err
	}
	defer work.Close()
	// What it says from here on is about this start.
	if err := work.Remove(serverLog); err != nil && !errors.Is(err, fsafe.ErrNotExist) {
		return err
	}
	// It waits, and ends at once when the server does.
	_, _, err = s.room.programs.Run(ctx, s.room.directory, s.bin+"/pg_ctl", "start", "-w", "-t", "3600", "-s", "-D", s.data, "-l", s.room.directory+"/"+serverLog, "-o", strings.Join(s.settings(), " "))
	if err == nil || ctx.Err() != nil {
		return errors.Join(err, ctx.Err())
	}
	said, _, readErr := work.ReadFile(serverLog, 16<<20)
	return errors.Join(err, readErr, &RefusedError{Program: "postgres", Reason: tail(string(said))})
}

func (s *privateServer) Stop(ctx context.Context) error {
	if on, err := s.running(ctx); err != nil || !on {
		return err
	}
	_, _, stopErr := s.room.programs.Run(ctx, s.room.directory, s.bin+"/pg_ctl", "stop", "-w", "-t", "600", "-s", "-m", "fast", "-D", s.data)
	if on, err := s.running(ctx); err != nil {
		return err
	} else if on {
		return fmt.Errorf("replica: the private server does not stop: %w", errors.Join(stopErr, errDown))
	}
	return nil
}

func (s *privateServer) Setting(ctx context.Context, name string) (string, error) {
	out, _, err := s.room.programs.Run(ctx, s.room.directory, s.bin+"/postgres", append([]string{"-C", name, "-D", s.data}, s.settings()...)...)
	return strings.TrimSuffix(out, "\n"), err
}

func isThere(directory string) (bool, error) {
	parentPath, name, err := fsafe.Split(directory)
	if err != nil {
		return false, err
	}
	parent, err := fsafe.OpenDir(parentPath)
	if errors.Is(err, fsafe.ErrNotExist) || errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer parent.Close()
	info, err := parent.Lstat(name)
	return err == nil && info.Kind == fsafe.KindDir, err
}
