package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/davdxpx/ExponetDB/agent/node/internal/hostsetup"
)

const setupHelp = `sudo ./exponetdb-node-helper-<version>-linux-<arch> setup [options]

Connects a new database server to ExponetDB: installs the node agent from the
unpacked release this program lies in, gives it a user, a configuration and
access to the local PostgreSQL, enrolls the server, starts the agent and waits
until it reached ExponetDB.

It asks for the enrollment token, shows every change, and asks before the first
one. Your databases are not changed and not restarted. When it breaks off, run
the same command again: it goes on where it was.

`

// setupCommand sets this host up (node-runbook.md §2).
func setupCommand(ctx context.Context, args []string, stdin *os.File, d deps) int {
	// A lost terminal ends the setup between two steps, like Ctrl-C.
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGHUP)
	defer stop()
	fs := flag.NewFlagSet("setup", flag.ContinueOnError)
	fs.SetOutput(d.stderr)
	fs.Usage = func() { fmt.Fprint(d.stderr, setupHelp); fs.PrintDefaults() }
	check := fs.Bool("check", false, "only show what would change; needs no token")
	yes := fs.Bool("yes", false, "do not ask before the first change")
	tokenFile := fs.String("token-file", "", "file with the enrollment token, or - for standard input; without it you are asked")
	from := fs.String("from", "", "the unpacked release (default: the directory of this program)")
	manifest := fs.String("manifest", "", "the release's manifest (default: next to that directory)")
	signature := fs.String("signature", "", "the manifest's signature (default: the manifest's name with .sig, if it is there)")
	var clusters multiFlag
	fs.Var(&clusters, "cluster", "a PostgreSQL cluster to look after, such as 17/main (repeatable; default: every running one)")
	if err := fs.Parse(args); errors.Is(err, flag.ErrHelp) {
		return 0
	} else if err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(d.stderr, "setup: takes options only; the token goes into a file or the prompt, never onto the command line")
		return 2
	}
	if err := setup(ctx, setupOptions{check: *check, yes: *yes, tokenFile: *tokenFile, from: *from, manifest: *manifest,
		signature: *signature, clusters: clusters}, stdin, d); err != nil {
		fmt.Fprintln(d.stderr, "\nNot finished:", err)
		return 1
	}
	return 0
}

type setupOptions struct {
	check, yes                           bool
	tokenFile, from, manifest, signature string
	clusters                             []string
}

func setup(ctx context.Context, o setupOptions, stdin *os.File, d deps) error {
	if os.Geteuid() != d.ownerUID {
		return errors.New("run this command as root (sudo)")
	}
	interactive := isTerminal(stdin)
	if !interactive && !o.check && (!o.yes || o.tokenFile == "") {
		return errors.New("without a terminal nobody can be asked: give --token-file and --yes")
	}
	if o.from == "" {
		self, err := os.Executable()
		if err != nil {
			return err
		}
		o.from = filepath.Dir(self)
	}
	if o.manifest == "" {
		o.manifest = filepath.Join(filepath.Dir(filepath.Clean(o.from)), "exponetdb-node-"+version+".manifest.json")
	}
	if o.signature == "" {
		if _, err := os.Lstat(o.manifest + ".sig"); err == nil {
			o.signature = o.manifest + ".sig"
		}
	}
	host, err := setupHost(d, "setup")
	if err != nil {
		return err
	}
	unlock, err := host.Lock()
	if err != nil {
		return err
	}
	defer unlock()
	p, err := packageFrom(o.from, o.manifest, o.signature)
	if errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w; run this program from the unpacked release, with the manifest beside its directory", err)
	} else if err != nil {
		return err
	}
	plan, err := host.Look(ctx, p, o.clusters)
	if err != nil {
		return err
	}
	if plan.Done() {
		fmt.Fprintf(d.stdout, "This server was set up on %s, as %s.\n", plan.Record.CompletedAt, plan.Record.Node.ServerID)
		known, err := host.Standing(ctx)
		if err != nil {
			return err
		}
		if known {
			fmt.Fprintln(d.stdout, "The agent runs and reached ExponetDB. Nothing to do.")
		} else {
			fmt.Fprintf(d.stdout, "The agent runs. Its log does not say whether it reached ExponetDB; on your computer, "+
				"`exponetdb node enrollment status %s` does. Nothing to do here.\n", plan.Record.Node.ServerID)
		}
		return nil
	}
	in := &prompt{file: stdin, out: d.stdout}
	if plan.NeedsToken() && !(o.check && o.tokenFile == "") {
		token, err := readSetupToken(ctx, o.tokenFile, in)
		if err != nil {
			return err
		}
		if err := host.SetToken(ctx, plan, token); err != nil {
			return err
		}
	}
	fmt.Fprintln(d.stdout)
	for _, line := range plan.Describe() {
		fmt.Fprintln(d.stdout, line)
	}
	fmt.Fprintln(d.stdout)
	if o.check {
		fmt.Fprintln(d.stdout, "Nothing was changed.")
		return nil
	}
	if !o.yes {
		answer, err := in.ask(ctx, "Type yes to make these changes: ", false)
		if err != nil {
			return err
		}
		if answer != "yes" {
			return errors.New("you did not say yes; nothing was changed")
		}
	}
	if err := host.Apply(ctx, plan); err != nil {
		return fmt.Errorf("%w\n\nWhat is there already does no harm. Run the same command again to go on", err)
	}
	fmt.Fprintf(d.stdout, `
Done. The node agent runs and reached ExponetDB.

Next, on your computer:
  exponetdb node enrollment status %s --wait
It ends with "active". Delete the token file, if you made one.
Remove the downloaded package when you like: the installed one is a copy.
`, plan.ServerID())
	return nil
}

// setupHost is this machine.
func setupHost(d deps, operation string) (*hostsetup.Host, error) {
	u, err := d.update()
	if err != nil {
		return nil, err
	}
	h := &hostsetup.Host{
		OwnerUID: d.ownerUID, Clock: d.clock, Run: hostsetup.Execute, LookupUser: hostsetup.LookupUser,
		Reach: reach, Updater: u, ConnectWithin: 90 * time.Second,
		Say: func(format string, args ...any) { fmt.Fprintf(d.stdout, format+"\n", args...) },
	}
	if d.boundary != nil {
		h.Step = func(name string) { d.boundary(operation, name) }
	}
	return h, nil
}

// reach opens a connection to the gateway and closes it again: the enrollment
// itself checks who answers.
func reach(ctx context.Context, gateway string) error {
	u, err := url.Parse(gateway)
	if err != nil {
		return err
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	dialer := net.Dialer{Timeout: 10 * time.Second}
	c, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(u.Hostname(), port))
	if err != nil {
		return err
	}
	return c.Close()
}

func readSetupToken(ctx context.Context, path string, in *prompt) (string, error) {
	switch {
	case path == "", path == "-" && isTerminal(in.file):
		return in.ask(ctx, "Paste the enrollment token (it is not shown) and press Enter: ", true)
	case path == "-":
		return in.line()
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return (&prompt{file: f}).line()
}

// prompt asks the person at the terminal.
type prompt struct {
	file   *os.File
	out    io.Writer
	reader *bufio.Reader
}

func (p *prompt) line() (string, error) {
	if p.reader == nil {
		p.reader = bufio.NewReader(io.LimitReader(p.file, 64*1024))
	}
	line, err := p.reader.ReadString('\n')
	if err != nil && !(errors.Is(err, io.EOF) && line != "") {
		return "", fmt.Errorf("no answer: %w", err)
	}
	return strings.TrimSpace(line), nil
}

// ask reads one line; a hidden one is not echoed. An interruption gives the
// terminal back as it was.
func (p *prompt) ask(ctx context.Context, question string, hidden bool) (string, error) {
	fmt.Fprint(p.out, question)
	if hidden {
		show, err := hideInput(p.file)
		if err != nil {
			return "", fmt.Errorf("the terminal cannot hide the token (%w); use --token-file", err)
		}
		defer func() { show(); fmt.Fprintln(p.out) }()
	}
	type answer struct {
		line string
		err  error
	}
	got := make(chan answer, 1)
	go func() {
		line, err := p.line()
		got <- answer{line, err}
	}()
	select {
	case a := <-got:
		return a.line, a.err
	case <-ctx.Done():
		return "", errors.New("interrupted; nothing was changed")
	}
}

func terminal(f *os.File, request uintptr, t *syscall.Termios) error {
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), request, uintptr(unsafe.Pointer(t))); errno != 0 {
		return errno
	}
	return nil
}

func isTerminal(f *os.File) bool {
	var t syscall.Termios
	return terminal(f, syscall.TCGETS, &t) == nil
}

func hideInput(f *os.File) (show func(), err error) {
	var before syscall.Termios
	if err := terminal(f, syscall.TCGETS, &before); err != nil {
		return nil, err
	}
	hidden := before
	hidden.Lflag &^= syscall.ECHO
	if err := terminal(f, syscall.TCSETS, &hidden); err != nil {
		return nil, err
	}
	return func() { _ = terminal(f, syscall.TCSETS, &before) }, nil
}
