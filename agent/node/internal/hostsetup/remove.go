package hostsetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helper"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgfiles"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

// The other programs a removal runs.
const (
	userdel  = "/usr/sbin/userdel"
	usermod  = "/usr/sbin/usermod"
	groupdel = "/usr/sbin/groupdel"

	agentUnit = "/etc/systemd/system/exponetdb-node.service"
)

// ownDirectories belong to the agent alone: a setup refuses a host that has
// one of them already. The version directory comes last, in Remove.
var ownDirectories = []string{agentState, engineDirectory, helper.DefaultStateDirectory, agentupdate.DefaultState, "/run/exponetdb-node"}

// guardUnits run besides the agent and its helper.
var guardUnits = []string{"exponetdb-node-update-guard.service", "exponetdb-node-update-settle.service"}

// Removal is what taking the agent off this host would do.
type Removal struct {
	// Record is the setup's; nil when the agent was installed by hand.
	Record *Record
	// NodeID is the node at ExponetDB; "" when nothing here knows it.
	NodeID string
	// Kept says what stays, and why.
	Kept []string
	// Unfinished are jobs whose end ExponetDB does not know.
	Unfinished []string

	does []string
	// unasked are stopped clusters whose settings could not be read.
	unasked []string
	// loses are clusters whose role is dropped.
	loses []*Cluster
}

// RemovalOptions are what a person decided beforehand.
type RemovalOptions struct {
	// GiveUpJobs removes the agent although ExponetDB will never learn how
	// some jobs ended.
	GiveUpJobs bool
}

// LookRemoval says what a removal would do and refuses one that would break
// something. Nothing changes.
func (h *Host) LookRemoval(ctx context.Context, o RemovalOptions) (*Removal, error) {
	p := &Removal{}
	var err error
	if p.Record, err = h.LoadRecord(); err != nil {
		return nil, err
	}
	if p.Record == nil {
		found, err := h.found()
		if err != nil {
			return nil, err
		}
		if len(found) == 0 {
			return nil, errors.New("there is no node agent on this server")
		}
		if err := h.checkLayout(); err != nil {
			return nil, err
		}
	} else if p.Record.Removal != nil {
		p.NodeID = p.Record.Removal.NodeID
	}
	if p.NodeID == "" {
		// An unreadable identity keeps nobody from removing the agent.
		if st, err := within(ctx, h.agentIdentity); err == nil {
			p.NodeID = st.NodeID
		}
	}
	p.do("stop the agent, its root helper and the update guard, and let none of them start again")
	if err := h.examine(ctx, p, o); err != nil {
		return nil, err
	}
	if err := h.assessFiles(ctx, p); err != nil {
		return nil, err
	}
	return p, nil
}

// examine refuses what a removal must not begin with, and says what it will
// do in PostgreSQL. Nothing changes.
func (h *Host) examine(ctx context.Context, p *Removal, o RemovalOptions) error {
	if err := h.checkIdle(ctx, p, o); err != nil {
		return err
	}
	if err := h.checkMounts(); err != nil {
		return err
	}
	clusters, err := h.clustersIfAny(ctx)
	if err != nil {
		return err
	}
	for i := range clusters {
		if c := &clusters[i]; c.Online && !(p.Record != nil && p.Record.Removal != nil) {
			if err := h.checkSystemSchema(ctx, c); err != nil {
				return err
			}
		}
	}
	if err := h.checkCallers(ctx, p, clusters); err != nil {
		return err
	}
	for i := range clusters {
		c := &clusters[i]
		if skip, err := h.outOfReach(ctx, p, c); err != nil {
			return err
		} else if skip {
			continue
		}
		a, err := h.assess(ctx, c, p.Record)
		if err != nil {
			return err
		}
		if a.drop {
			p.loses = append(p.loses, c)
		}
		p.does = append(p.does, a.does()...)
		p.Kept = append(p.Kept, a.kept...)
	}
	h.lookElsewhere(p, clusters)
	return nil
}

// within gives a reader of the agent's own files 20 seconds: the agent's user
// could put a pipe in the place of one, and opening it would never end.
func within[T any](ctx context.Context, read func() (T, error)) (T, error) {
	type answer struct {
		value T
		err   error
	}
	got := make(chan answer, 1)
	go func() {
		value, err := read()
		got <- answer{value, err}
	}()
	select {
	case a := <-got:
		return a.value, a.err
	case <-time.After(20 * time.Second):
	case <-ctx.Done():
	}
	var none T
	return none, errors.New("reading does not end")
}

// namesRole reports whether an access file has a line, not a comment, with the
// agent's role.
func namesRole(data []byte) bool {
	for line := range bytes.Lines(data) {
		rule, _, _ := bytes.Cut(line, []byte("#"))
		if bytes.Contains(rule, []byte(databaseRole)) {
			return true
		}
	}
	return false
}

// includesRE finds the ways of an access file to name another one.
var includesRE = regexp.MustCompile(`^\s*include|(^|[\s,"])@`)

func includes(data []byte) bool {
	for line := range bytes.Lines(data) {
		rule, _, _ := bytes.Cut(line, []byte("#"))
		if includesRE.Match(rule) {
			return true
		}
	}
	return false
}

// unrelated reports whether nothing points to the agent in a cluster that does
// not let its owner in: no line in its access files, no other files they
// name, and it cannot be one of the setup that has another name now.
func (h *Host) unrelated(ctx context.Context, p *Removal, c *Cluster) bool {
	if p.Record != nil && p.Record.cluster(c.LocalName) != nil {
		return false
	}
	if p.Record != nil {
		now, err := h.clusters(ctx)
		if err != nil {
			return false
		}
		for _, r := range p.Record.Clusters {
			if !slices.ContainsFunc(now, func(c Cluster) bool { return c.LocalName == r.LocalName }) {
				return false
			}
		}
	}
	files, err := h.fileSettings(ctx, c, "hba_file", "ident_file")
	if err != nil {
		return false
	}
	for _, file := range files {
		if data, _, err := h.readFile(strings.TrimSpace(file)); err != nil || namesRole(data) || includes(data) {
			return false
		}
	}
	return true
}

// outOfReach reports a cluster that cannot be asked. One that is stopped and
// has the agent's rules is refused: its role would stay behind unnoticed. The
// name does not matter, a cluster may have been renamed since the setup.
func (h *Host) outOfReach(ctx context.Context, p *Removal, c *Cluster) (bool, error) {
	if c.Online && c.Unfit == "" {
		if _, err := h.asOwner(ctx, c, "SELECT 1"); err == nil || !h.unrelated(ctx, p, c) {
			return false, nil
		}
		p.keep("%s as it is: it does not let its owner %s sign in without a password, so only its files could be read. "+
			"Its settings and its two access files do not name the agent; whether it has the role %s is not known", c.name(), c.Owner, databaseRole)
		return true, nil
	}
	recorded := p.Record != nil && p.Record.cluster(c.LocalName) != nil
	var unread error
	for _, name := range []string{"pg_hba.conf", "pg_ident.conf"} {
		data, _, err := h.readFile(postgresConfig + "/" + c.LocalName + "/" + name)
		if err != nil {
			unread = err
		}
		recorded = recorded || namesRole(data)
	}
	switch {
	case recorded && !c.Online:
		return false, fmt.Errorf("%s is not running, and it has the agent's rules and perhaps its role; start it first (or remove it with pg_dropcluster when it is not needed)", c.name())
	case recorded:
		p.keep("in %s: the role %s and its rules, because %s; take out the lines that name the role, reload, then DROP ROLE %s;", c.name(), databaseRole, c.Unfit, databaseRole)
	case unread != nil:
		p.keep("in %s: whatever the agent has there, because its access rules could not be read", c.name())
	}
	return true, nil
}

// lookElsewhere names the access files of the setup that no cluster uses any
// more, and the clusters that are gone.
func (h *Host) lookElsewhere(p *Removal, clusters []Cluster) {
	if p.Record == nil {
		return
	}
	for _, r := range p.Record.Clusters {
		i := slices.IndexFunc(clusters, func(c Cluster) bool { return c.LocalName == r.LocalName })
		if i < 0 {
			p.keep("nothing of PostgreSQL %s, which the setup knew: it was renamed or dropped since", r.LocalName)
			continue
		}
		for _, file := range []string{r.HbaFile, r.IdentFile} {
			if f := clusters[i].facts; file == f.Hba || file == f.Ident {
				continue
			}
			if data, _, err := h.readFile(file); err == nil && namesRole(data) {
				p.keep("lines in %s that name %s; %s does not use this file any more", file, databaseRole, clusters[i].name())
			}
		}
	}
}

func (p *Removal) do(format string, args ...any) {
	p.does = append(p.does, fmt.Sprintf(format, args...))
}
func (p *Removal) keep(format string, args ...any) {
	p.Kept = append(p.Kept, fmt.Sprintf(format, args...))
}

// Describe says in plain words what Remove will change.
func (p *Removal) Describe() []string {
	out := []string{"Take the ExponetDB node agent off this server:"}
	for _, d := range p.does {
		out = append(out, "  "+d)
	}
	// Said before the first change: a run that dies late takes them along.
	if p.NodeID != "" {
		out = append(out, "", "Its node at ExponetDB: "+p.NodeID)
	} else if p.Record != nil {
		out = append(out, "", "Its server at ExponetDB: "+p.Record.Node.ServerID)
	}
	if len(p.Unfinished) > 0 {
		out = append(out, "", "Given up: ExponetDB will not learn how these jobs ended: "+strings.Join(p.Unfinished, ", "))
	}
	return append(append(out, ""), p.DescribeKept()...)
}

// DescribeKept lists what stays.
func (p *Removal) DescribeKept() []string {
	out := []string{"This stays:",
		"  your databases, your backups, and what ExponetDB made inside databases (its other roles, the schema exponetdb)",
		"  what the agent wrote to the system's log"}
	for _, k := range append(slices.Clone(p.unasked), p.Kept...) {
		out = append(out, "  "+k)
	}
	return out
}

// checkLayout refuses an agent whose files were copied to their places: this
// program cannot tell them from somebody else's.
func (h *Host) checkLayout() error {
	if _, err := os.Lstat(h.Updater.Lib); errors.Is(err, os.ErrNotExist) {
		if there, err := h.exists(agentPath); err != nil {
			return err
		} else if there {
			return errors.New("the agent on this server was installed file by file, by a release before this command existed; " +
				"take it off by hand (node-runbook.md, section 2.4)")
		}
	}
	return nil
}

// checkIdle refuses while something is open that only the agent can finish.
func (h *Host) checkIdle(ctx context.Context, p *Removal, o RemovalOptions) error {
	if active, err := h.Updater.Units.RunActive(); err != nil {
		return err
	} else if active {
		return errors.New("a backup or restore is running; wait for its end (`systemctl list-units 'exponetdb-run-*'` shows it)")
	}
	if r, err := h.Updater.Record(); err != nil && !o.GiveUpJobs {
		return fmt.Errorf("the record of the last update of the agent cannot be read (%w); --give-up-jobs removes the agent all the same", err)
	} else if err == nil && r != nil && !r.Closed {
		return errors.New("an update of the agent is in progress; wait for its end (journalctl -u exponetdb-node-update-guard)")
	}
	if there, err := h.exists(helper.DefaultStateDirectory + "/" + helper.PairRecordName); err != nil {
		return err
	} else if there {
		return errors.New("the installation of a TLS certificate was interrupted; finish it first (node-runbook.md, section 7)")
	}
	kept, err := filepath.Glob(h.path(engineDirectory + "/scratch/*/*"))
	if err != nil {
		return err
	}
	if len(kept) > 0 {
		return fmt.Errorf("%s holds the copy of a database that a restore made; discard it first (`exponetdb restore discard`), or delete it yourself when nobody needs it",
			strings.TrimPrefix(filepath.Dir(kept[0]), h.Root))
	}
	look, err := h.Updater.Units.Look()
	if err != nil {
		return err
	}
	if p.Record != nil && p.Record.Removal != nil && !look.AgentActive {
		// Looked at when the agent was stopped, and without its unit it did
		// not run again. With it, a restart of the host brought it back.
		if there, err := h.exists(agentUnit); err != nil || !there {
			return err
		}
	}
	if !look.AgentActive {
		if busy, err := h.enrolling(); err != nil {
			return err
		} else if busy {
			return errors.New("an enrollment of this server is still running; wait until it ended (`pgrep -a exponetdb-node`)")
		}
	}
	if there, err := h.exists(agentState + "/" + state.JournalDir); err != nil || !there {
		return err
	}
	j, err := within(ctx, func() (*journal.Journal, error) {
		return journal.OpenReadOnly(h.path(agentState+"/"+state.JournalDir), h.Clock.Now)
	})
	if err != nil {
		if !o.GiveUpJobs {
			return fmt.Errorf("the agent's list of jobs cannot be read (%w), so nobody knows whether one is open; --give-up-jobs removes the agent all the same", err)
		}
		p.Unfinished = []string{"unknown, the agent's list of jobs cannot be read"}
		return nil
	}
	defer j.Close()
	p.Unfinished = nil
	for _, job := range j.Unsettled() {
		p.Unfinished = append(p.Unfinished, job.JobID)
	}
	if len(p.Unfinished) > 0 && !o.GiveUpJobs {
		return fmt.Errorf("ExponetDB does not know yet how these jobs ended: %s. Let the agent run until it reported them, usually less than a minute. "+
			"When it cannot reach ExponetDB any more, --give-up-jobs removes it all the same", strings.Join(p.Unfinished, ", "))
	}
	return nil
}

// checkMounts refuses a file system mounted into what would be deleted.
func (h *Host) checkMounts() error {
	data, err := os.ReadFile(h.path("/proc/self/mountinfo"))
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		// Spaces and the like are written as octal escapes; no directory of
		// the agent has one.
		for _, dir := range append([]string{agentupdate.DefaultLib, recordDirectory}, ownDirectories...) {
			if f[4] == dir || strings.HasPrefix(f[4], dir+"/") {
				return fmt.Errorf("a file system is mounted at %s, inside what would be deleted; unmount it first", printable(f[4]))
			}
		}
	}
	return nil
}

// clustersIfAny lists the clusters; a host without PostgreSQL has none.
func (h *Host) clustersIfAny(ctx context.Context) ([]Cluster, error) {
	if there, err := h.exists(lsclusters); err != nil || !there {
		return nil, err
	}
	return h.clusters(ctx)
}

// callersQuery finds settings, in use or waiting in a file, that name a file
// of the agent.
const callersQuery = `SELECT pg_catalog.json_agg(DISTINCT name) FROM (
  SELECT name FROM pg_catalog.pg_settings WHERE setting ~ 'exponetdb-node' AND name <> 'application_name'
  UNION ALL SELECT name FROM pg_catalog.pg_file_settings WHERE setting ~ 'exponetdb-node') s`

// checkCallers refuses while PostgreSQL would call a program or read a file
// that is about to go: an archive_command that fails keeps every WAL file
// until the disk is full.
func (h *Host) checkCallers(ctx context.Context, p *Removal, clusters []Cluster) error {
	p.unasked = nil
	for i := range clusters {
		c := &clusters[i]
		var names []string
		if c.Online {
			out, err := h.asOwner(ctx, c, callersQuery)
			if err == nil && out != "" {
				err = json.Unmarshal([]byte(out), &names)
			}
			if err != nil && h.unrelated(ctx, p, c) {
				if waiting, failed := h.waitingCallers(ctx, c); failed == nil {
					names, err = waiting, nil
				}
			}
			if err != nil {
				return fmt.Errorf("%s cannot be asked whether it uses files of the agent; let its owner %s sign in over the local socket "+
					"(a rule `local all %s peer` at the top of its pg_hba.conf, then reload it): %w", c.name(), c.Owner, c.Owner, err)
			}
		} else {
			var err error
			if names, err = h.waitingCallers(ctx, c); err != nil {
				p.unasked = append(p.unasked, fmt.Sprintf("PostgreSQL %s is not running and could not be asked whether its settings name a file below %s; look before you start it", c.LocalName, agentupdate.DefaultLib))
			}
		}
		if len(names) > 0 {
			return fmt.Errorf("%s still uses a file of the agent, in its setting %s. Change that first and reload PostgreSQL: "+
				"without the file it could not archive or restore any more", c.name(), strings.Join(names, ", "))
		}
	}
	return nil
}

// waitingCallers names the settings in a cluster's files that call the agent.
func (h *Host) waitingCallers(ctx context.Context, c *Cluster) ([]string, error) {
	asked := []string{"archive_command", "archive_cleanup_command", "recovery_end_command", "restore_command", "ssl_passphrase_command"}
	values, err := h.fileSettings(ctx, c, asked...)
	if err != nil {
		return nil, err
	}
	var names []string
	for i, value := range values {
		if strings.Contains(value, "exponetdb-node") {
			names = append(names, asked[i])
		}
	}
	return names, nil
}

// fileSettings asks the server's program for the settings a start would use.
func (h *Host) fileSettings(ctx context.Context, c *Cluster, names ...string) ([]string, error) {
	owner, err := h.LookupUser(c.Owner)
	if err != nil {
		return nil, err
	}
	if owner.UID == 0 {
		return nil, errors.New("PostgreSQL belongs to root")
	}
	var values []string
	for _, name := range names {
		out, err := h.Run(ctx, Command{Path: c.program("postgres"), User: &owner, Args: []string{"-D", postgresConfig + "/" + c.LocalName, "-C", name}})
		if err != nil {
			return nil, err
		}
		values = append(values, out)
	}
	return values, nil
}

// assessment is what a removal does to one running cluster.
type assessment struct {
	c *Cluster
	// drop the role, or only take its sign-in away because something needs it.
	drop, lock bool
	// hba and ident: the setup's lines are there and can go.
	hba, ident bool
	// recorded: the setup knew this cluster.
	recorded bool
	kept     []string
}

type roleUse struct {
	Comment   string   `json:"comment"`
	Login     bool     `json:"login"`
	Databases []string `json:"databases"`
	Uses      int      `json:"uses"`
	Members   int      `json:"members"`
}

// pg_shdepend holds everything that keeps a role from being dropped: what it
// owns and where it has rights, in every database.
const roleUseQuery = `SELECT pg_catalog.json_build_object(
  'comment', coalesce(pg_catalog.shobj_description(r.oid, 'pg_authid'), ''), 'login', r.rolcanlogin,
  'uses', (SELECT count(*) FROM pg_catalog.pg_shdepend WHERE refclassid = 'pg_catalog.pg_authid'::regclass AND refobjid = r.oid),
  'databases', (SELECT coalesce(pg_catalog.json_agg(DISTINCT d.datname), '[]') FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_database d ON d.oid = s.dbid
                WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND s.refobjid = r.oid),
  'members', (SELECT count(*) FROM pg_catalog.pg_auth_members WHERE r.oid IN (roleid, member, grantor)))
  FROM pg_catalog.pg_roles r WHERE r.rolname = 'exponetdb_node'`

// assess decides about the role and the lines of a setup. The rules stay as
// long as somebody could sign in as the role: it has no password, and the rule
// that turns it away over the network is what protects it.
func (h *Host) assess(ctx context.Context, c *Cluster, r *Record) (*assessment, error) {
	if err := h.readFacts(ctx, c); err != nil {
		return nil, err
	}
	a := &assessment{c: c}
	keep := func(format string, args ...any) {
		a.kept = append(a.kept, "in "+c.name()+": "+fmt.Sprintf(format, args...))
	}
	// The access files first: who has a rule of their own uses the role.
	type accessFile struct {
		name, lines string
		goes        *bool
		foreign     bool
		whole       bool
	}
	files := []*accessFile{{name: c.facts.Hba, lines: hbaLines, goes: &a.hba}, {name: c.facts.Ident, lines: identLines, goes: &a.ident}}
	foreign := ""
	for _, f := range files {
		if !below(f.name, postgresConfig) {
			keep("%s as it is: it is not below %s", f.name, postgresConfig)
			continue
		}
		data, _, err := h.readFile(f.name)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", c.name(), err)
		}
		var rest []byte
		rest, f.whole = without(data, f.lines)
		if f.foreign = namesRole(rest); f.foreign {
			foreign = f.name
		}
		if f.name == c.facts.Hba && bytes.Contains(rest, []byte(pgfiles.BeginMarker)) {
			keep("the rules that ExponetDB manages in %s, between its two marks", f.name)
		}
	}
	for _, name := range c.facts.Foreign {
		if !slices.ContainsFunc(files, func(f *accessFile) bool { return f.foreign && f.name == name }) {
			foreign = name
			keep("lines in %s that name %s; look at them yourself", printable(name), databaseRole)
		}
	}
	out, err := h.asOwner(ctx, c, roleUseQuery)
	if err != nil {
		return nil, err
	}
	locked := true
	if out != "" {
		var use roleUse
		if err := json.Unmarshal([]byte(out), &use); err != nil {
			return nil, err
		}
		const byHand = "When nothing needs it any more: DROP ROLE " + databaseRole + ";"
		switch {
		case c.facts.Recovery:
			// Also one that cannot sign in: its primary can change that any time.
			locked = false
			keep("the role %s; this is a standby and has it from its primary", databaseRole)
		case r == nil || use.Comment != roleComment(r.ID):
			locked = !use.Login
			keep("the role %s, which the setup on record did not make. %s", databaseRole, byHand)
		case foreign != "":
			locked = !use.Login
			keep("the role %s, because %s has rules for it that the setup did not write. %s", databaseRole, printable(foreign), byHand)
		case c.facts.Standbys:
			locked = !use.Login
			keep("the role %s, because standbys get their roles from here, and an agent on one of them needs it. %s", databaseRole, byHand)
		case use.Uses > 0 || use.Members > 0:
			a.lock = use.Login
			where := ""
			if len(use.Databases) > 0 {
				where = fmt.Sprintf(" In each of the databases %s run: REASSIGN OWNED BY %s TO <another superuser>; DROP OWNED BY %s;",
					printable(strings.Join(use.Databases, ", ")), databaseRole, databaseRole)
			}
			keep("the role %s, without its right to sign in, because objects belong to it or it has rights or members.%s %s", databaseRole, where, byHand)
		default:
			a.drop = true
		}
	}
	for _, f := range files {
		*f.goes = f.whole && locked
		if f.whole && !locked {
			keep("the lines of the setup in %s, because the role can still sign in", f.name)
		}
		if f.foreign {
			keep("lines in %s that name %s and are not as the setup wrote them; look at them yourself", f.name, databaseRole)
		}
	}
	a.recorded = r != nil && r.cluster(c.LocalName) != nil
	if (a.drop || a.lock || a.hba || a.ident || a.recorded) && len(c.facts.ConfigErrors) > 0 {
		return nil, fmt.Errorf("the settings of %s have an error, so it would not load them again; repair it first: %s", c.name(), printable(c.facts.ConfigErrors[0]))
	}
	made, err := h.madeSettings(c)
	if err != nil {
		return nil, err
	}
	if len(made) > 0 {
		keep("settings that ExponetDB wrote, because PostgreSQL works with them: %s", strings.Join(made, ", "))
	}
	return a, nil
}

// madeSettings names the files ExponetDB wrote into a cluster's configuration.
func (h *Host) madeSettings(c *Cluster) ([]string, error) {
	var out []string
	for _, pattern := range []string{"/*exponetdb*", "/conf.d/*exponetdb*"} {
		found, err := filepath.Glob(h.path(path.Dir(c.facts.Config) + pattern))
		if err != nil {
			return nil, err
		}
		for _, f := range found {
			out = append(out, printable(strings.TrimPrefix(f, h.Root)))
		}
	}
	return out, nil
}

// reloads: also when nothing is left to take out, because an interrupted run
// may have ended right before it.
func (a *assessment) reloads() bool { return a.hba || a.ident || a.recorded }

func (a *assessment) does() []string {
	var out []string
	say := func(format string, args ...any) {
		out = append(out, "in "+a.c.name()+", without a restart: "+fmt.Sprintf(format, args...))
	}
	if a.drop {
		say("drop the role %s", databaseRole)
	}
	if a.lock {
		say("take the right to sign in from the role %s", databaseRole)
	}
	if a.hba {
		say("take the setup's lines out of %s", a.c.facts.Hba)
	}
	if a.ident {
		say("take the setup's line out of %s", a.c.facts.Ident)
	}
	if a.reloads() {
		say("load its settings again; changes already waiting in its files take effect then, too")
	}
	return out
}

// takeOut removes the agent's access to one cluster.
func (h *Host) takeOut(ctx context.Context, c *Cluster, r *Record) (*assessment, error) {
	a, err := h.assess(ctx, c, r)
	if err != nil {
		return nil, err
	}
	if a.drop {
		// The agent is stopped: whoever is signed in now is somebody else.
		h.step("role-" + c.LocalName)
		if err := h.nobodyIn(ctx, c); err != nil {
			return nil, err
		}
		if _, err := h.asOwner(ctx, c, "DROP ROLE "+databaseRole); err != nil {
			return nil, fmt.Errorf("%s: the role %s could not be dropped: %w", c.name(), databaseRole, err)
		}
	}
	if a.lock {
		h.step("role-" + c.LocalName)
		if _, err := h.asOwner(ctx, c, "ALTER ROLE "+databaseRole+" NOLOGIN"); err != nil {
			return nil, err
		}
	}
	if !a.reloads() {
		return a, nil
	}
	var undo []func() error
	back := func(cause error) error {
		for _, u := range undo {
			if err := u(); err != nil {
				cause = fmt.Errorf("%w; and the way back failed: %v", cause, err)
			}
		}
		return cause
	}
	for _, f := range []struct {
		goes              bool
		step, file, lines string
	}{{a.hba, "hba-", c.facts.Hba, hbaLines}, {a.ident, "ident-", c.facts.Ident, identLines}} {
		if !f.goes {
			continue
		}
		h.step(f.step + c.LocalName)
		u, err := h.removeLines(f.file, f.lines)
		if err != nil {
			return nil, back(err)
		}
		undo = append(undo, u)
	}
	hadErrors := len(c.facts.HbaErrors)+len(c.facts.IdentErrors) > 0
	if err := h.readFacts(ctx, c); err != nil {
		return nil, back(err)
	}
	if broken := append(c.facts.HbaErrors, c.facts.IdentErrors...); len(broken) == 0 {
		// PostgreSQL will use both files.
	} else if !hadErrors {
		return nil, back(fmt.Errorf("%s: %s", c.name(), printable(broken[0])))
	} else {
		a.kept = append(a.kept, "in "+c.name()+": the access rules in use, until you repair the error in its files: "+printable(broken[0]))
	}
	h.step("reload-" + c.LocalName)
	return a, h.reload(ctx, c)
}

// nobodyIn waits until the agent's sessions are gone and refuses others.
func (h *Host) nobodyIn(ctx context.Context, c *Cluster) error {
	for try := 0; ; try++ {
		out, err := h.asOwner(ctx, c, "SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE usename = '"+databaseRole+"'")
		if err != nil {
			return err
		}
		if out == "0" {
			return nil
		}
		if try == 10 {
			return fmt.Errorf("%s: somebody is still signed in as %s although the agent is stopped; pg_stat_activity shows who", c.name(), databaseRole)
		}
		if err := pause(ctx, second); err != nil {
			return errors.New("interrupted")
		}
	}
}

// removeLines takes every block of lines out of an access file, unless
// somebody changes it in this moment. undo puts them back.
func (h *Host) removeLines(file, lines string) (undo func() error, err error) {
	dir, err := fsafe.OpenDir(h.path(path.Dir(file)))
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	name := path.Base(file)
	before, st, err := dir.ReadFile(name, maxFile)
	if err != nil {
		return nil, err
	}
	owner := fsafe.Owner{UID: st.UID, GID: st.GID, Mode: st.Mode}
	if err := dir.RemoveTemporaries(name); err != nil {
		return nil, err
	}
	after, _ := without(before, lines)
	if err := dir.InstallOver(name, before, after, owner); err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
	}
	return func() error {
		dir, err := fsafe.OpenDir(h.path(path.Dir(file)))
		if err != nil {
			return err
		}
		defer dir.Close()
		return dir.InstallOver(name, after, before, owner)
	}, nil
}

// packagedUnchanged reports whether a copied file is as this setup or the
// installed version has it.
func (h *Host) packagedUnchanged(r *Record, file string) (bool, error) {
	if r != nil {
		if _, ours, err := h.written(r, file); err != nil || ours {
			return ours, err
		}
	}
	data, _, err := h.readFile(file)
	if err != nil {
		return false, err
	}
	installed, err := os.ReadFile(filepath.Join(h.Updater.Lib, "current", packagedFiles[file]))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil && bytes.Equal(data, installed), err
}

// files that go besides the directories and links; the reasons for the others
// are kept.
func (h *Host) filesToRemove(p *Removal) ([]string, error) {
	var out []string
	for file := range packagedFiles {
		if there, err := h.exists(file); err != nil {
			return nil, err
		} else if !there {
			continue
		}
		if ours, err := h.packagedUnchanged(p.Record, file); err != nil {
			return nil, err
		} else if ours {
			out = append(out, file)
		} else {
			p.keep("%s, which is not as the package brought it", file)
		}
	}
	if there, err := h.exists(configPath); err != nil {
		return nil, err
	} else if there {
		ours := false
		if p.Record != nil {
			if _, ours, err = h.written(p.Record, configPath); err != nil {
				return nil, err
			}
		}
		if ours {
			out = append(out, configPath)
		} else {
			p.keep("%s, which a person wrote or changed", configPath)
		}
	}
	for _, file := range []string{helper.DefaultTrustPath, helper.LedgerRecordPath(helper.DefaultTrustPath)} {
		if there, err := h.exists(file); err != nil {
			return nil, err
		} else if there {
			out = append(out, file)
		}
	}
	slices.Sort(out)
	return out, nil
}

// assessFiles says what happens to the files and the user.
func (h *Host) assessFiles(ctx context.Context, p *Removal) error {
	files, err := h.filesToRemove(p)
	if err != nil {
		return err
	}
	p.do("delete its programs in %s and the links to them", agentupdate.DefaultLib)
	p.do("delete its data: %s", strings.Join(append(slices.Clone(ownDirectories[:4]), recordDirectory), ", "))
	if len(files) > 0 {
		p.do("delete %s", strings.Join(files, ", "))
	}
	for _, l := range agentupdate.Links() {
		if goes, err := h.linkGoes(l); err != nil {
			return err
		} else if !goes {
			p.keep("%s, which is not the package's link", l[0])
		}
	}
	for _, unit := range append([]string{"exponetdb-node.service", "exponetdb-node-helper.service", "exponetdb-node-helper.socket"}, guardUnits...) {
		dir := "/etc/systemd/system/" + unit + ".d"
		if there, err := h.exists(dir); err != nil {
			return err
		} else if there {
			p.keep("%s, your own addition to a unit of the agent", dir)
		}
	}
	entries, err := os.ReadDir(h.path(configDirectory))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, e := range entries {
		file := configDirectory + "/" + e.Name()
		if file != configPath && !slices.Contains(files, file) {
			p.keep("%s, which the setup did not make (settings of backup repositories lie here: you need them to restore without ExponetDB)", printable(file))
		}
	}
	u, err := h.agentUser(ctx, p.Record)
	if err != nil {
		return err
	}
	if u.ours && p.Record.GroupThere {
		p.do("delete the user %s", agentUser)
	} else if u.ours {
		p.do("delete the user and the group %s", agentUser)
	} else if u.there {
		p.keep("the user %s, which the setup on record did not make; `userdel %s` deletes it", agentUser, agentUser)
	}
	if p.Record != nil && p.Record.GroupThere {
		p.keep("the group %s, which was there before the setup", agentUser)
	}
	return nil
}

// linkGoes reports whether a link is the package's or not there at all.
func (h *Host) linkGoes(l [2]string) (bool, error) {
	target, err := os.Readlink(h.path(l[0]))
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return true, nil
	}
	if errors.Is(err, syscall.EINVAL) {
		return false, nil
	}
	return err == nil && target == l[1], err
}

// Remove takes the agent off. It can be repeated after any interruption: the
// record goes when everything it names is gone, the programs go last.
func (h *Host) Remove(ctx context.Context, p *Removal, o RemovalOptions) error {
	p.Kept = nil
	steps := []struct {
		name, say string
		do        func() error
	}{
		{"stop", "Stopping the agent", func() error { return h.stop(ctx, p, o) }},
		{"units", "Taking its units out of systemd", func() error { return h.removeUnits(ctx) }},
		{"postgres", "Taking its access to PostgreSQL away", func() error { return h.takeOutAll(ctx, p) }},
		{"files", "Deleting its data, its user and its configuration", func() error { return h.removeFiles(ctx, p) }},
		{"programs", "Deleting its programs", h.removePrograms},
	}
	for i, s := range steps {
		if ctx.Err() != nil {
			return errors.New("interrupted")
		}
		h.Say("[%d/%d] %s", i+1, len(steps), s.say)
		h.step(s.name)
		if err := s.do(); err != nil {
			return err
		}
	}
	return nil
}

// stop ends the agent for good. The person was asked in between and a job may
// have begun: everything is looked at again, before and after, and a refusal
// leaves the agent running.
func (h *Host) stop(ctx context.Context, p *Removal, o RemovalOptions) (err error) {
	var now *Removal
	look := func() error {
		now = &Removal{Record: p.Record}
		err := h.examine(ctx, now, o)
		p.Unfinished, p.unasked = now.Unfinished, now.unasked
		return err
	}
	if err := look(); err != nil {
		return err
	}
	before, err := h.Updater.Units.Look()
	if err != nil {
		return err
	}
	defer func() {
		if err != nil && before.AgentActive {
			err = errors.Join(err, h.Updater.Units.Start())
		}
	}()
	if err := h.Updater.Units.Stop(); err != nil {
		return err
	}
	h.step("stopped")
	if err := look(); err != nil {
		return err
	}
	if err := h.nobodyRuns(ctx, p.Record); err != nil {
		return err
	}
	for _, c := range now.loses {
		if err := h.nobodyIn(ctx, c); err != nil {
			return err
		}
	}
	// Units an earlier run took out are not loaded any more.
	for _, unit := range guardUnits {
		if there, err := h.exists("/etc/systemd/system/" + unit); err != nil {
			return err
		} else if !there {
			continue
		}
		if _, err := h.Run(ctx, Command{Path: systemctl, Args: []string{"stop", unit}}); err != nil {
			return err
		}
	}
	h.step("record")
	r := p.Record
	if r == nil || r.Removal != nil {
		return nil
	}
	r.Removal = &RecordRemoval{StartedAt: h.Clock.Now().UTC().Format(time.RFC3339), NodeID: p.NodeID}
	return h.saveRecord(r)
}

// nobodyRuns refuses while a process of the agent's user is left: the user
// could not be deleted.
func (h *Host) nobodyRuns(ctx context.Context, r *Record) error {
	u, err := h.agentUser(ctx, r)
	if err != nil || !u.ours {
		return err
	}
	entries, err := os.ReadDir(h.path("/proc"))
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.Name()[0] < '0' || e.Name()[0] > '9' {
			continue
		}
		info, err := os.Lstat(h.path("/proc/" + e.Name()))
		if err != nil {
			continue // it ended
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok && int(st.Uid) == u.UID {
			return fmt.Errorf("the process %s still runs as the user %s; end it first", e.Name(), agentUser)
		}
	}
	return nil
}

func (h *Host) takeOutAll(ctx context.Context, p *Removal) error {
	clusters, err := h.clustersIfAny(ctx)
	if err != nil {
		return err
	}
	for i := range clusters {
		c := &clusters[i]
		if skip, err := h.outOfReach(ctx, p, c); err != nil {
			return err
		} else if skip {
			continue
		}
		a, err := h.takeOut(ctx, c, p.Record)
		if err != nil {
			return err
		}
		p.Kept = append(p.Kept, a.kept...)
	}
	h.lookElsewhere(p, clusters)
	return nil
}

// remove deletes one file or link durably; one that is gone is fine.
func (h *Host) remove(file string) error {
	dir, err := fsafe.OpenDir(h.path(path.Dir(file)))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	defer dir.Close()
	if err := dir.Remove(path.Base(file)); err != nil && !errors.Is(err, fsafe.ErrNotExist) {
		return err
	}
	return nil
}

func (h *Host) removeLinks(goes func(path string) bool) error {
	for _, l := range slices.Backward(agentupdate.Links()) {
		if !goes(l[0]) {
			continue
		}
		if ours, err := h.linkGoes(l); err != nil {
			return err
		} else if !ours {
			continue
		}
		if err := h.remove(l[0]); err != nil {
			return err
		}
	}
	return nil
}

func isUnitLink(path string) bool { return strings.HasPrefix(path, "/etc/systemd/system/") }

func (h *Host) removeUnits(ctx context.Context) error {
	if err := h.removeLinks(isUnitLink); err != nil {
		return err
	}
	// `systemctl disable` drops an empty one, too; a new server lacks it.
	if err := h.removeIfEmpty("/etc/systemd/system/sockets.target.wants"); err != nil {
		return err
	}
	if err := h.Updater.Units.Reload(); err != nil {
		return err
	}
	// A unit that failed stays listed otherwise.
	_, _ = h.Run(ctx, Command{Path: systemctl, Args: append([]string{"reset-failed", "exponetdb-node.service",
		"exponetdb-node-helper.service", "exponetdb-node-helper.socket"}, guardUnits...)})
	return nil
}

func (h *Host) removeFiles(ctx context.Context, p *Removal) error {
	if err := h.assessFiles(ctx, p); err != nil {
		return err
	}
	u, err := h.agentUser(ctx, p.Record)
	if err != nil {
		return err
	}
	files, err := h.filesToRemove(&Removal{Record: p.Record})
	if err != nil {
		return err
	}
	for _, file := range files {
		if err := h.remove(file); err != nil {
			return err
		}
	}
	h.step("data")
	if err := h.checkMounts(); err != nil {
		return err
	}
	// In one move: half a list of jobs would look like a damaged one.
	jobs := h.path(agentState + "/" + state.JournalDir)
	if err := os.Rename(jobs, jobs+".removed"); err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTEMPTY) && !errors.Is(err, syscall.EEXIST) {
		return err
	}
	for _, dir := range ownDirectories {
		// Follows no link, also below: the agent owned some of it.
		if err := os.RemoveAll(h.path(dir)); err != nil {
			return err
		}
	}
	h.step("user")
	if u.ours {
		if p.Record.GroupThere {
			// userdel deletes the user's own group, unless it is another one.
			if _, err := h.Run(ctx, Command{Path: usermod, Args: []string{"--gid", "nogroup", agentUser}}); err != nil {
				return err
			}
		}
		if _, err := h.Run(ctx, Command{Path: userdel, Args: []string{agentUser}}); err != nil {
			return err
		}
	}
	if p.Record != nil && p.Record.User && !p.Record.GroupThere {
		if err := h.removeGroup(ctx, p); err != nil {
			return err
		}
	}
	if r := p.Record; r != nil && r.ConfigDirectory {
		if err := h.removeIfEmpty(configDirectory); err != nil {
			return err
		}
	}
	h.step("record-gone")
	return os.RemoveAll(h.path(recordDirectory))
}

// removeGroup deletes the group when userdel left it. One that has members, or
// is the group of somebody else, stays.
func (h *Host) removeGroup(ctx context.Context, p *Removal) error {
	if _, err := h.LookupUser(agentUser); !isUnknownUser(err) {
		return err
	}
	entry, err := h.Run(ctx, Command{Path: getent, Args: []string{"group", agentUser}})
	if err != nil {
		return nil // there is none
	}
	if fields := strings.Split(strings.TrimSpace(entry), ":"); len(fields) == 4 && fields[3] == "" {
		if _, err := h.Run(ctx, Command{Path: groupdel, Args: []string{agentUser}}); err == nil {
			return nil
		}
	}
	p.keep("the group %s, because somebody belongs to it", agentUser)
	return nil
}

func (h *Host) removeIfEmpty(dir string) error {
	err := syscall.Rmdir(h.path(dir))
	if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTEMPTY) || errors.Is(err, syscall.EEXIST) {
		return nil
	}
	return err
}

// removePrograms comes last: until then the command can be repeated.
func (h *Host) removePrograms() error {
	if err := h.checkMounts(); err != nil {
		return err
	}
	if err := h.removeLinks(func(path string) bool { return !isUnitLink(path) }); err != nil {
		return err
	}
	if err := h.removeIfEmpty("/usr/share/doc/exponetdb-node"); err != nil {
		return err
	}
	h.step("versions")
	return os.RemoveAll(h.Updater.Lib)
}
