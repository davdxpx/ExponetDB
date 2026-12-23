package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/davdxpx/ExponetDB/agent/node/internal/hostsetup"
)

const removeHelp = `sudo exponetdb-node-helper remove [options]

Takes the node agent off this server: its programs, its units, its user, its
data and its access to PostgreSQL, as far as the setup made them. Your databases
and backups stay, and PostgreSQL is not restarted.

It shows what goes and what stays, and asks before the first change. When it
breaks off, run the same command again. When the installed program is gone
already, run the one of an unpacked release.

`

// removeCommand takes the agent off this host (node-runbook.md §2.3).
func removeCommand(ctx context.Context, args []string, stdin *os.File, d deps) int {
	// A lost terminal ends it between two steps, like Ctrl-C.
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGHUP)
	defer stop()
	fs := flag.NewFlagSet("remove", flag.ContinueOnError)
	fs.SetOutput(d.stderr)
	fs.Usage = func() { fmt.Fprint(d.stderr, removeHelp); fs.PrintDefaults() }
	check := fs.Bool("check", false, "only show what would go and what would stay")
	yes := fs.Bool("yes", false, "do not ask before the first change")
	giveUp := fs.Bool("give-up-jobs", false, "remove the agent although ExponetDB does not know yet how some jobs ended")
	if err := fs.Parse(args); errors.Is(err, flag.ErrHelp) {
		return 0
	} else if err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(d.stderr, "remove: takes options only")
		return 2
	}
	if err := remove(ctx, *check, *yes, hostsetup.RemovalOptions{GiveUpJobs: *giveUp}, stdin, d); err != nil {
		fmt.Fprintln(d.stderr, "\nNot finished:", err)
		return 1
	}
	return 0
}

func remove(ctx context.Context, check, yes bool, o hostsetup.RemovalOptions, stdin *os.File, d deps) error {
	if os.Geteuid() != d.ownerUID {
		return errors.New("run this command as root (sudo)")
	}
	if !check && !yes && !isTerminal(stdin) {
		return errors.New("without a terminal nobody can be asked: give --yes")
	}
	host, err := setupHost(d, "remove")
	if err != nil {
		return err
	}
	unlock, err := host.Lock()
	if err != nil {
		return err
	}
	defer unlock()
	plan, err := host.LookRemoval(ctx, o)
	if err != nil {
		return fmt.Errorf("%w\nNothing was changed", err)
	}
	for _, line := range plan.Describe() {
		fmt.Fprintln(d.stdout, line)
	}
	fmt.Fprintln(d.stdout)
	if check {
		fmt.Fprintln(d.stdout, "Nothing was changed.")
		return nil
	}
	if !yes {
		answer, err := (&prompt{file: stdin, out: d.stdout}).ask(ctx, "Type yes to make these changes: ", false)
		if err != nil {
			return err
		}
		if answer != "yes" {
			return errors.New("you did not say yes; nothing was changed")
		}
	}
	if err := host.Remove(ctx, plan, o); err != nil {
		return fmt.Errorf("%w\n\nRun the same command again to go on", err)
	}
	fmt.Fprintln(d.stdout, "\nDone. The node agent is off this server.")
	for _, line := range plan.DescribeKept() {
		fmt.Fprintln(d.stdout, line)
	}
	if plan.NodeID == "" {
		server := "<server>"
		if plan.Record != nil {
			server = plan.Record.Node.ServerID
		}
		fmt.Fprintf(d.stdout, `
Nothing here says whether this server was enrolled. On your computer:
  exponetdb node enrollment status %s
If it lists a node that is not decommissioned, this server cannot be set up
again before you run:
  exponetdb node decommission <node> --apply
`, server)
		return nil
	}
	fmt.Fprintf(d.stdout, `
ExponetDB still lists the node. Next, on your computer:
  exponetdb node decommission %s --apply
Until then it reads as offline, and this server cannot be set up again.
`, plan.NodeID)
	return nil
}
