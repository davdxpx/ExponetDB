package hostsetup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentlog"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentupdate"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helper"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
)

const (
	second      = time.Second
	lockPath    = "/run/exponetdb-node-setup.lock"
	configPath  = config.DefaultPath
	statePath   = agentState + "/state.json"
	enrollLimit = 3 * time.Minute
)

func pause(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

func (h *Host) ownerGID() int {
	if h.OwnerUID == 0 {
		return 0
	}
	return os.Getgid()
}

// Plan is what a setup would do. Nothing on the host changed yet.
type Plan struct {
	Package  agentupdate.Package
	Manifest *agentrelease.Manifest
	Signed   bool
	Clusters []Cluster
	// Skipped names clusters that stay as they are, with the reason.
	Skipped []string
	Notes   []string
	// Record is the interrupted or complete setup of this host; nil on a new one.
	Record *Record
	// Enrolled: the node has its identity, a token is not needed again.
	Enrolled bool
	// UserThere: the agent's user exists and was not made by a setup.
	UserThere bool
	// keepConfig: a person edited the configuration of the interrupted setup.
	keepConfig bool
	token      string
	decoded    *nodecrypto.EnrollmentToken
}

// Done reports that this host was set up completely before.
func (p *Plan) Done() bool { return p.Record != nil && p.Record.CompletedAt != "" }

// NeedsToken reports whether SetToken has to be called.
func (p *Plan) NeedsToken() bool { return !p.Enrolled }

// Lock keeps two setups or removals apart until the returned function is called.
func (h *Host) Lock() (func(), error) {
	f, err := os.OpenFile(h.path(lockPath), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, errors.New("another setup or removal of the node agent is running on this server")
	}
	return func() { _ = f.Close() }, nil
}

// Look checks the host and the package and says what a setup would do. names
// are the clusters to look after; without any it is every running one.
func (h *Host) Look(ctx context.Context, p agentupdate.Package, names []string) (*Plan, error) {
	plan := &Plan{Package: p}
	var err error
	if plan.Record, err = h.LoadRecord(); err != nil {
		return nil, err
	}
	if plan.Record != nil && plan.Record.Removal != nil {
		return nil, errors.New("a removal of the agent from this server was interrupted; finish it first, with `remove` in place of `setup`")
	}
	if plan.Done() {
		for _, name := range names {
			if plan.Record.cluster(name) == nil {
				return nil, fmt.Errorf("this server was set up already, without PostgreSQL %s; nothing was changed. A cluster is added by hand (node-runbook.md, section 2.2, steps 2 and 3)", name)
			}
		}
		return plan, nil
	}
	if there, err := h.exists("/run/systemd/system"); err != nil {
		return nil, err
	} else if !there {
		return nil, errors.New("this server does not run systemd, which the agent needs")
	}
	if ok, err := h.Clock.Synchronized(); err != nil {
		return nil, fmt.Errorf("the clock: %w", err)
	} else if !ok {
		return nil, errors.New("the clock of this server is not synchronized, and the agent would refuse every job; switch time synchronization on (`timedatectl set-ntp true`) and look at `timedatectl`")
	}
	if len(h.Updater.Keys) > 0 {
		plan.Manifest, err = agentrelease.Verify(p.Manifest, p.Signature, h.Updater.Keys)
		plan.Signed = true
	} else {
		plan.Manifest, err = agentrelease.Parse(p.Manifest)
	}
	if err != nil {
		return nil, fmt.Errorf("the package: %w", err)
	}
	if err := h.packaged(plan.Manifest, p); err != nil {
		return nil, err
	}
	if plan.Record == nil {
		if err := h.isNew(); err != nil {
			return nil, err
		}
	} else if err := h.Updater.Repeatable(plan.Manifest.Version); err != nil {
		return nil, err
	} else if plan.Enrolled, err = h.enrolledAs(plan.Record); err != nil {
		return nil, err
	}
	if there, err := h.exists(configDirectory); err != nil {
		return nil, err
	} else if there {
		if err := fsutil.CheckParent(h.path(configPath), h.OwnerUID); err != nil {
			return nil, fmt.Errorf("%w; only root may be able to write there", err)
		}
	}
	u, err := h.agentUser(ctx, plan.Record)
	if err != nil {
		return nil, err
	}
	if err := u.fits(); err != nil {
		return nil, err
	}
	plan.UserThere = u.there && !u.ours
	if err := h.choose(ctx, plan, names); err != nil {
		return nil, err
	}
	configuration, err := plan.configuration()
	if err != nil {
		return nil, err
	}
	if plan.Record != nil {
		return plan, h.unchangedSince(plan, configuration)
	}
	return plan, nil
}

// osUser is the agent's user as it is on this host.
type osUser struct {
	User
	there bool
	// ours: a setup made it.
	ours  bool
	shell string
}

func (h *Host) agentUser(ctx context.Context, r *Record) (osUser, error) {
	u, err := h.LookupUser(agentUser)
	if isUnknownUser(err) {
		return osUser{}, nil
	} else if err != nil {
		return osUser{}, err
	}
	entry, err := h.Run(ctx, Command{Path: getent, Args: []string{"passwd", agentUser}})
	if err != nil {
		return osUser{}, err
	}
	fields := strings.Split(strings.TrimSpace(entry), ":")
	if len(fields) != 7 {
		return osUser{}, fmt.Errorf("the entry of the user %s cannot be read", agentUser)
	}
	// The setup's own has the recorded id, unless that is not recorded yet, and
	// still looks as it was made (packaging/sysusers.d). In doubt it is theirs.
	ours := r != nil && r.User && (r.UID == -1 || r.UID == u.UID) && u.UID != 0 &&
		fields[4] == "ExponetDB node agent" && fields[5] == agentState
	return osUser{User: u, there: true, ours: ours, shell: fields[6]}, nil
}

// groupThere reports whether a group of the user's name exists. getent ends
// with 2 when it does not; anything else is no answer.
func (h *Host) groupThere(ctx context.Context) (bool, error) {
	_, err := h.Run(ctx, Command{Path: getent, Args: []string{"group", agentUser}})
	var exit interface{ ExitCode() int }
	if errors.As(err, &exit) && exit.ExitCode() == 2 {
		return false, nil
	}
	return err == nil, err
}

// fits refuses a user a person can sign in as: it will be a superuser of the
// databases.
func (u osUser) fits() error {
	if !u.there {
		return nil
	}
	if u.UID == 0 {
		return fmt.Errorf("the user %s is root", agentUser)
	}
	if name := path.Base(u.shell); name != "nologin" && name != "false" {
		return fmt.Errorf("the user %s exists already and has a login shell, but the agent's user becomes a superuser of the databases; "+
			"take the shell away (`usermod --shell /usr/sbin/nologin %s`) or remove the user", agentUser, agentUser)
	}
	return nil
}

// written reads a file a setup writes; ours reports that nobody changed it
// since. A file that is not there is ours to write.
func (h *Host) written(r *Record, file string) (data []byte, ours bool, err error) {
	if there, err := h.exists(file); err != nil || !there {
		return nil, true, err
	}
	data, _, err = h.readFile(file)
	return data, err == nil && slices.Contains(r.Files[file], digest(data)), err
}

// unchangedSince keeps what a person changed since the interrupted setup: a
// configuration that still works stays, anything else is refused.
func (h *Host) unchangedSince(plan *Plan, configuration []byte) error {
	for file := range packagedFiles {
		if _, ours, err := h.written(plan.Record, file); err != nil {
			return err
		} else if !ours {
			return fmt.Errorf("%s is not as the interrupted setup left it; move it away first", file)
		}
	}
	data, ours, err := h.written(plan.Record, configPath)
	if err != nil || ours || string(data) == string(configuration) {
		return err
	}
	c, err := config.Parse(data)
	if err != nil {
		return fmt.Errorf("%s was changed since the interrupted setup and is not valid: %w; repair it or move it away", configPath, err)
	}
	for i := range plan.Clusters {
		if !slices.ContainsFunc(c.Instances, func(in config.Instance) bool { return in.LocalName == plan.Clusters[i].LocalName }) {
			return fmt.Errorf("%s was changed since the interrupted setup and lacks PostgreSQL %s; add it or move the file away", configPath, plan.Clusters[i].LocalName)
		}
	}
	if c.StateDirectory != agentState || c.AgentUser != agentUser {
		return fmt.Errorf("%s was changed since the interrupted setup and names another state directory or user; move it away", configPath)
	}
	plan.keepConfig = true
	return nil
}

// packaged checks that the release fits this host and brings what is copied.
func (h *Host) packaged(m *agentrelease.Manifest, p agentupdate.Package) error {
	a, ok := m.Architectures[h.Updater.Arch]
	if !ok {
		return fmt.Errorf("the package has nothing for this server's architecture (%s)", h.Updater.Arch)
	}
	if m.Layout != agentupdate.Layout {
		return fmt.Errorf("the package has layout %d, this program installs layout %d; use the package's own program", m.Layout, agentupdate.Layout)
	}
	for _, name := range packagedFiles {
		if !slices.ContainsFunc(a.Files, func(f agentrelease.File) bool { return f.Path == name }) {
			return fmt.Errorf("the package lacks %s", name)
		}
	}
	// The installation checks its own copies again; this look only keeps a
	// damaged package from leaving traces.
	for _, f := range a.Files {
		if err := checkFile(f, p.Open); err != nil {
			return fmt.Errorf("the package: %s: %w; download it again", f.Path, err)
		}
	}
	return nil
}

func checkFile(f agentrelease.File, open func(agentrelease.File) (io.ReadCloser, error)) error {
	in, err := open(f)
	if err != nil {
		return err
	}
	defer in.Close()
	sum := sha256.New()
	n, err := io.Copy(sum, io.LimitReader(in, f.Size+1))
	if err != nil {
		return err
	}
	if n != f.Size || hex.EncodeToString(sum.Sum(nil)) != f.SHA256 {
		return errors.New("it is not the file the manifest names")
	}
	return nil
}

// isNew refuses a host that has an agent, or parts of one, without a record.
func (h *Host) isNew() error {
	found, err := h.found()
	if err != nil || len(found) == 0 {
		return err
	}
	return fmt.Errorf("this server has a node agent already, or parts of one, that this command did not install; nothing was changed. Found: %s. "+
		"An agent that works is updated, not set up again (node-runbook.md, section 2). `remove` in place of `setup` takes one off", strings.Join(found, ", "))
}

// found lists what of an agent lies on this host.
func (h *Host) found() ([]string, error) {
	var found []string
	for _, p := range ownPaths() {
		if there, err := h.exists(p); err != nil {
			return nil, err
		} else if there {
			found = append(found, p)
		}
	}
	slices.Sort(found)
	return found, nil
}

// enrolledAs reports whether the node has its identity, and refuses another's.
func (h *Host) enrolledAs(r *Record) (bool, error) {
	if there, err := h.exists(statePath); err != nil || !there {
		return false, err
	}
	st, err := h.agentIdentity()
	if err != nil {
		return false, err
	}
	if st.InstallationID != r.Node.InstallationID || st.ServerID != r.Node.ServerID {
		return false, errors.New("this server is enrolled for another ExponetDB installation or server than the interrupted setup named")
	}
	return true, nil
}

func (h *Host) agentIdentity() (*state.State, error) {
	info, err := os.Lstat(h.path(agentState))
	if err != nil {
		return nil, err
	}
	sys, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil, errors.New("no ownership information")
	}
	store, err := state.OpenExisting(h.path(agentState), int(sys.Uid))
	if err != nil {
		return nil, err
	}
	return store.LoadState()
}

// choose finds the clusters and checks each one.
func (h *Host) choose(ctx context.Context, plan *Plan, names []string) error {
	all, err := h.clusters(ctx)
	if err != nil {
		return err
	}
	for _, name := range names {
		if !slices.ContainsFunc(all, func(c Cluster) bool { return c.LocalName == name }) {
			return fmt.Errorf("there is no PostgreSQL cluster %s here; pg_lsclusters lists them", name)
		}
	}
	recorded := func(c Cluster) bool { return plan.Record != nil && plan.Record.cluster(c.LocalName) != nil }
	goOn := slices.ContainsFunc(all, recorded)
	if plan.Record != nil {
		for _, r := range plan.Record.Clusters {
			if !slices.ContainsFunc(all, func(c Cluster) bool { return c.LocalName == r.LocalName }) {
				plan.Notes = append(plan.Notes, "PostgreSQL "+r.LocalName+", which the interrupted setup had begun with, is gone and is left out.")
			}
		}
	}
	agent, err := h.LookupUser(agentUser)
	if err != nil && !isUnknownUser(err) {
		return err
	}
	agentThere := err == nil
	for _, c := range all {
		var mine *RecordCluster
		if recorded(c) {
			mine = plan.Record.cluster(c.LocalName)
		}
		wanted := mine != nil || slices.Contains(names, c.LocalName)
		skip := ""
		switch {
		case wanted && c.Unfit != "":
			return fmt.Errorf("PostgreSQL %s: %s", c.LocalName, c.Unfit)
		case wanted && !c.Online:
			return fmt.Errorf("PostgreSQL %s is not running; start it first", c.LocalName)
		case wanted:
		case c.Unfit != "":
			skip = c.Unfit
		case len(names) > 0:
			skip = "not named"
		case goOn:
			skip = "not part of the interrupted setup; --cluster " + c.LocalName + " adds it"
		case !c.Online:
			skip = "not running"
		}
		if skip != "" {
			plan.Skipped = append(plan.Skipped, c.LocalName+" ("+skip+")")
			continue
		}
		if owner, err := h.LookupUser(c.Owner); err != nil {
			return fmt.Errorf("PostgreSQL %s: %w", c.LocalName, err)
		} else if agentThere && owner.UID == agent.UID {
			return fmt.Errorf("the user %s owns PostgreSQL %s; the agent must not", agentUser, c.LocalName)
		}
		refuse := func(err error) error {
			if mine != nil || len(names) > 0 || len(all) < 2 {
				return err
			}
			return fmt.Errorf("%w. To leave this cluster out, name the others with --cluster", err)
		}
		if mine == nil {
			if err := h.checkSystemSchema(ctx, &c); err != nil {
				return refuse(err)
			}
		}
		if err := h.readFacts(ctx, &c); err != nil {
			return refuse(err)
		}
		if err := c.fits(mine); err != nil {
			return refuse(err)
		}
		// A link in the place of one of them would only be found halfway.
		for file, look := range map[string]struct {
			lines  string
			marked *bool
		}{c.facts.Hba: {hbaLines, &c.hbaMarked}, c.facts.Ident: {identLines, &c.identMarked}} {
			data, _, err := h.readFile(file)
			if err != nil {
				return refuse(fmt.Errorf("PostgreSQL %s: %s has to be a plain file of at most %d MiB: %w", c.LocalName, file, maxFile>>20, err))
			}
			_, *look.marked = without(data, look.lines)
		}
		if (c.facts.Role == nil || c.leftRole()) && c.facts.Standbys {
			plan.Notes = append(plan.Notes, c.name()+" has standbys, and the role arrives there, too, without these rules. "+
				"Put this at the top of pg_hba.conf on each of them and reload it, before you go on: host all,replication "+databaseRole+" all reject")
		}
		if c.instance().TLSCertificateFile == "" {
			plan.Notes = append(plan.Notes, c.name()+" uses a certificate outside its own directory, so ExponetDB will not renew it. "+
				"To change that later, name two files of its own in "+configPath+".")
		}
		if data, _, err := h.readFile(c.facts.Config); err != nil {
			return fmt.Errorf("%s: %w", c.name(), err)
		} else if !includeRE.Match(data) {
			plan.Notes = append(plan.Notes, c.name()+" does not read the directory conf.d, so ExponetDB cannot change its settings. "+
				"To allow it, add the line include_dir = 'conf.d' to "+c.facts.Config+".")
		}
		plan.Clusters = append(plan.Clusters, c)
	}
	if len(plan.Clusters) == 0 {
		why := ""
		if len(plan.Skipped) > 0 {
			why = " (" + strings.Join(plan.Skipped, ", ") + ")"
		}
		return fmt.Errorf("no running PostgreSQL cluster that the agent can look after was found on this server%s; pg_lsclusters lists them", why)
	}
	return nil
}

// configuration is the operator configuration this setup writes.
func (p *Plan) configuration() ([]byte, error) {
	c := config.Config{Schema: config.Schema, StateDirectory: agentState, HelperSocket: "/run/exponetdb-node/helper.sock",
		AgentUser: agentUser, DisabledCapabilities: []string{}}
	for i := range p.Clusters {
		c.Instances = append(c.Instances, p.Clusters[i].instance())
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return nil, err
	}
	data = append(data, '\n')
	_, err = config.Parse(data)
	return data, err
}

// SetToken takes the enrollment token. It is checked here and kept only in
// this process until the agent redeems it.
func (h *Host) SetToken(ctx context.Context, p *Plan, text string) error {
	text = strings.TrimSpace(text)
	token, _ := nodecrypto.DecodeToken(text)
	if token == nil {
		return errors.New("this is no complete enrollment token; copy the whole line that starts with exdbt1")
	}
	if at, err := time.Parse(time.RFC3339Nano, token.ExpiresAt); err != nil || !h.Clock.Now().Before(at) {
		return errors.New("the token has expired; create a new one: exponetdb node enrollment create " + token.ServerID + " --token-file <new file>")
	}
	if r := p.Record; r != nil && (token.InstallationID != r.Node.InstallationID || token.ServerID != r.Node.ServerID) {
		if err := h.notEnrolled(r); err != nil {
			return err
		}
		p.Notes = append(p.Notes, fmt.Sprintf("The interrupted setup was for the server %s; this token is for %s.", r.Node.ServerID, token.ServerID))
	}
	if err := h.Reach(ctx, token.Gateway); err != nil {
		return fmt.Errorf("this server does not reach ExponetDB at %s: %w; nothing was changed", token.Gateway, err)
	}
	p.token, p.decoded = text, token
	return nil
}

// notEnrolled lets a wrong token be corrected as long as nothing came of it:
// an enrollment that outlived its setup neither runs nor finished.
func (h *Host) notEnrolled(r *Record) error {
	if busy, err := h.enrolling(); err != nil {
		return err
	} else if busy {
		return fmt.Errorf("the interrupted setup is still enrolling this server as %s; wait until that ended (`pgrep -a exponetdb-node`)", r.Node.ServerID)
	}
	if there, err := h.exists(statePath); err != nil {
		return err
	} else if there {
		return fmt.Errorf("the interrupted setup has enrolled this server as %s meanwhile; run the same command again to go on with that", r.Node.ServerID)
	}
	return nil
}

// enrolling reports whether an agent holds its state directory.
func (h *Host) enrolling() (bool, error) {
	f, err := os.OpenFile(h.path(agentState+"/lock"), os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	defer f.Close()
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return true, nil
	}
	return false, err
}

// Describe says in plain words what Apply will change.
func (p *Plan) Describe() []string {
	var out []string
	say := func(format string, args ...any) { out = append(out, fmt.Sprintf(format, args...)) }
	switch {
	case p.decoded != nil:
		say("Connect this server to ExponetDB at %s, as %s.", p.decoded.Gateway, p.decoded.ServerID)
	case p.Record != nil:
		say("Finish the setup that was interrupted: ExponetDB at %s, as %s.", p.Record.Node.Gateway, p.Record.Node.ServerID)
	default:
		say("Connect this server to the ExponetDB the enrollment token names.")
	}
	if p.Signed {
		say("Package: node agent %s, signature checked.", p.Manifest.Version)
	} else {
		say("Package: node agent %s. Its files are compared with its own list; it has no signature this program can check.", p.Manifest.Version)
	}
	say("")
	say("On the system:")
	if p.UserThere {
		say("  the user %s is there already and stays as it is", agentUser)
	} else {
		say("  the user %s, without a login shell", agentUser)
	}
	say("  the agent's programs in %s, with links in /usr/bin, /usr/sbin and /etc/systemd/system", agentupdate.DefaultLib)
	if p.keepConfig {
		say("  %s was changed by hand since the interruption and stays as it is", configPath)
	}
	say("  its configuration in %s and its data in %s*", configDirectory, agentState)
	say("  services that start with the server: %s, its root helper, and the update guard", agentUser)
	for i := range p.Clusters {
		c := &p.Clusters[i]
		say("")
		say("In PostgreSQL %s (port %d), without a restart:", c.LocalName, c.Port)
		if c.facts.Role == nil {
			say("  the role %s: a superuser that can sign in only on this server, only as the agent's user, without a password", databaseRole)
		} else if c.leftRole() {
			say("  the role %s, which a removal left without its right to sign in, gets it back", databaseRole)
		} else {
			say("  the role %s is there already and stays as it is", databaseRole)
		}
		if !c.facts.HbaFirst {
			say("  two rules at the top of %s: the role may sign in locally, and never over the network", c.facts.Hba)
		}
		if !c.facts.IdentMapped {
			say("  one line at the top of %s", c.facts.Ident)
		}
		say("  a reload of its settings; changes already waiting in its files take effect then, too")
	}
	if len(p.Skipped) > 0 {
		say("")
		say("Not touched: PostgreSQL %s.", strings.Join(p.Skipped, ", "))
	}
	if len(p.Notes) > 0 {
		say("")
		for _, n := range p.Notes {
			say("Note: %s", n)
		}
	}
	return out
}

// begin opens the record before anything changes.
func (h *Host) begin(p *Plan) (*Record, error) {
	r := p.Record
	if r != nil && p.decoded != nil && r.Node.ServerID != p.decoded.ServerID {
		// Again: the person was asked in between.
		if err := h.notEnrolled(r); err != nil {
			return nil, err
		}
	}
	if r == nil {
		id, err := newRecordID()
		if err != nil {
			return nil, err
		}
		r = &Record{Schema: RecordSchema, ID: id, StartedAt: h.Clock.Now().UTC().Format(time.RFC3339), UID: -1, Files: map[string][]string{}}
	}
	// The plan has every recorded cluster that still exists.
	var clusters []RecordCluster
	for i := range p.Clusters {
		c := &p.Clusters[i]
		mine := RecordCluster{LocalName: c.LocalName, HbaFile: c.facts.Hba, IdentFile: c.facts.Ident}
		if known := r.cluster(c.LocalName); known != nil {
			mine = *known
		}
		// A cluster that was renamed since brings along what it was given.
		mine.HbaLine = mine.HbaLine || c.hbaMarked
		mine.IdentLine = mine.IdentLine || c.identMarked
		mine.Role = mine.Role || c.facts.Role != nil && c.facts.Role.Comment == roleComment(r.ID)
		clusters = append(clusters, mine)
	}
	if p.UserThere {
		// Not the one an interrupted run made, if it made one.
		r.User, r.UID = false, -1
	}
	r.Clusters = clusters
	r.Version = p.Manifest.Version
	if p.decoded != nil {
		r.Node = RecordNode{InstallationID: p.decoded.InstallationID, ServerID: p.decoded.ServerID, Gateway: p.decoded.Gateway}
		for _, k := range p.decoded.JobKeys {
			r.Node.JobKeys = append(r.Node.JobKeys, k.Fingerprint)
		}
	}
	return r, h.saveRecord(r)
}

// Apply sets the host up. It can be repeated after any interruption.
func (h *Host) Apply(ctx context.Context, p *Plan) error {
	if p.NeedsToken() && p.decoded == nil {
		return errors.New("an enrollment token is needed")
	}
	h.step("record")
	r, err := h.begin(p)
	if err != nil {
		return err
	}
	steps := []struct {
		name, say string
		do        func() error
	}{
		{"install", "Installing the agent's programs", func() error { return h.install(p, false) }},
		{"files", "Creating its user and directories", func() error { return h.files(ctx, p, r) }},
		{"postgres", "Giving it access to PostgreSQL", func() error {
			for i := range p.Clusters {
				if err := h.letIn(ctx, &p.Clusters[i], r); err != nil {
					return err
				}
			}
			return nil
		}},
		{"enroll", "Enrolling this server at ExponetDB", func() error { return h.enroll(ctx, p, r) }},
		{"trust", "Giving the root helper the keys the token named", func() error { return h.trust(r) }},
		{"enable", "Letting both start with the server", func() error { return h.install(p, true) }},
		{"start", "Starting them and waiting for ExponetDB", func() error { return h.start(ctx) }},
	}
	for i, s := range steps {
		if err := ctx.Err(); err != nil {
			return errors.New("interrupted")
		}
		h.Say("[%d/%d] %s", i+1, len(steps), s.say)
		h.step(s.name)
		if err := s.do(); err != nil {
			return err
		}
	}
	h.step("complete")
	r.CompletedAt = h.Clock.Now().UTC().Format(time.RFC3339)
	return h.saveRecord(r)
}

func (h *Host) install(p *Plan, enable bool) error {
	// Asked again before anything stops: a person may have taken a while to
	// say yes, and the agent of an interrupted run can be updated meanwhile.
	if err := h.Updater.Repeatable(p.Manifest.Version); err != nil {
		return err
	}
	// Units of an interrupted run may be up; a stopped one stays stopped.
	if err := h.Updater.Units.Stop(); err != nil {
		return err
	}
	_, err := h.Updater.Install(h.Root, enable, p.Package)
	return err
}

// place writes one file of the setup. What it is about to write is recorded
// first; a file somebody else changed or made is left alone.
func (h *Host) place(r *Record, file string, data []byte) error {
	now, ours, err := h.written(r, file)
	if err != nil {
		return err
	}
	if !ours {
		if string(now) == string(data) {
			return nil
		}
		return fmt.Errorf("%s was written by somebody else; move it away", file)
	}
	if d := digest(data); !slices.Contains(r.Files[file], d) {
		r.Files[file] = append(r.Files[file], d)
		if err := h.saveRecord(r); err != nil {
			return err
		}
	}
	return fsutil.WriteAtomic(h.path(file), data, 0o644)
}

// files copies what systemd reads itself, makes the user and the directories
// from it, and writes the configuration.
func (h *Host) files(ctx context.Context, p *Plan, r *Record) error {
	// Any run of systemd-sysusers makes the user once its file is there.
	if _, err := h.LookupUser(agentUser); isUnknownUser(err) {
		if !r.User {
			var err error
			if r.GroupThere, err = h.groupThere(ctx); err != nil {
				return err
			}
		}
		r.User, r.UID = true, -1
		if err := h.saveRecord(r); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	installed := filepath.Join(h.Updater.Lib, "versions", p.Manifest.Version)
	for to, from := range packagedFiles {
		data, err := fsutil.ReadLimited(filepath.Join(installed, from), 64*1024)
		if err != nil {
			return err
		}
		if err := h.place(r, to, data); err != nil {
			return err
		}
	}
	h.step("user")
	if _, err := h.Run(ctx, Command{Path: sysusers, Args: []string{"/usr/lib/sysusers.d/exponetdb-node.conf"}}); err != nil {
		return err
	}
	u, err := h.LookupUser(agentUser)
	if err != nil {
		return err
	}
	if u.UID == 0 {
		return fmt.Errorf("the user %s is root", agentUser)
	}
	r.UID = u.UID
	if err := h.saveRecord(r); err != nil {
		return err
	}
	if _, err := h.Run(ctx, Command{Path: tmpfiles, Args: []string{"--create",
		"/usr/lib/tmpfiles.d/exponetdb-node.conf", "/usr/lib/tmpfiles.d/exponetdb-node-engine.conf"}}); err != nil {
		return err
	}
	h.step("configuration")
	dir := h.path(configDirectory)
	if there, err := h.exists(configDirectory); err != nil {
		return err
	} else if !there {
		r.ConfigDirectory = true
		if err := h.saveRecord(r); err != nil {
			return err
		}
		if err := os.Mkdir(dir, 0o755); err != nil {
			return err
		}
	}
	if err := fsutil.CheckParent(h.path(configPath), h.OwnerUID); err != nil {
		return err
	}
	if r.ConfigDirectory {
		// Whatever the umask was; an interrupted run may have stopped before.
		if err := os.Chmod(dir, 0o755); err != nil {
			return err
		}
	}
	if p.keepConfig {
		return nil
	}
	configuration, err := p.configuration()
	if err != nil {
		return err
	}
	return h.place(r, configPath, configuration)
}

func (h *Host) enroll(ctx context.Context, p *Plan, r *Record) error {
	if p.Enrolled {
		return nil
	}
	u, err := h.LookupUser(agentUser)
	if err != nil {
		return err
	}
	// An enrollment outlives a setup that was killed, and may finish by itself.
	for until := time.Now().Add(enrollLimit); ; {
		if there, err := h.enrolledAs(r); err != nil {
			return err
		} else if there {
			return nil
		}
		_, err = h.Run(ctx, Command{Path: agentPath, User: &u, Timeout: enrollLimit, Stdin: []byte(p.token + "\n"),
			Args: []string{"enroll", "--config", configPath, "--token-file", "-"}})
		if err == nil || !strings.Contains(err.Error(), state.ErrLocked.Error()) {
			break
		}
		if time.Now().After(until) {
			return errors.New("the enrollment of the interrupted setup still runs; wait until it ended (`pgrep -a exponetdb-node`) and run this command again")
		}
		if err := pause(ctx, second); err != nil {
			return errors.New("interrupted")
		}
	}
	if there, lookErr := h.enrolledAs(r); err != nil && lookErr == nil && there {
		return nil
	} else if err != nil {
		return fmt.Errorf("%w\nExponetDB may count this token as used now. On your computer, look at `exponetdb node enrollment status %s`: "+
			"if it lists a node, retire it (`exponetdb node decommission <node> --apply`). "+
			"Then create a new token (`exponetdb node enrollment create %s --token-file <new file>`) and run this command again with it",
			err, r.Node.ServerID, r.Node.ServerID)
	}
	h.step("enrolled")
	if there, err := h.enrolledAs(r); err != nil {
		return err
	} else if !there {
		return errors.New("the agent reported success, but has no identity")
	}
	return nil
}

// trust gives the root helper its own copy of the job keys. The agent's word
// for them is not enough: they have to be the ones the person's token named.
func (h *Host) trust(r *Record) error {
	t, err := helper.TrustFromAgentState(h.path(agentState))
	if err != nil {
		return err
	}
	if t.InstallationID != r.Node.InstallationID || len(t.JobKeys) != len(r.Node.JobKeys) {
		return errors.New("the agent's job keys are not the ones of the token")
	}
	for _, k := range t.JobKeys {
		pub, _ := nodecrypto.FromB64UOf(k.PublicKey, 32)
		fingerprint := nodecrypto.KeyFingerprint(pub)
		if !slices.ContainsFunc(r.Node.JobKeys, func(want string) bool { return nodecrypto.SameFingerprint(fingerprint, want) }) {
			return errors.New("the agent's job keys are not the ones of the token")
		}
	}
	return helper.SaveTrust(h.path(helper.DefaultTrustPath), t)
}

// start starts both units and waits until the agent had an answer.
func (h *Host) start(ctx context.Context) error {
	if err := h.Updater.Units.Start(); err != nil {
		return err
	}
	// The helper starts with the first request otherwise; a broken one shows now.
	if _, err := h.Run(ctx, Command{Path: systemctl, Args: []string{"start", "exponetdb-node-helper.service"}}); err != nil {
		return err
	}
	return h.Connected(ctx)
}

// Connected waits until the running agent said that it reached ExponetDB.
func (h *Host) Connected(ctx context.Context) error {
	until := time.Now().Add(h.ConnectWithin)
	for {
		look, err := h.Updater.Units.Look()
		if err != nil {
			return err
		}
		var log agentWords
		if look.AgentStart != "" {
			if log, err = h.agentLog(ctx, look.AgentStart); err != nil {
				return err
			}
		}
		reason := log.reason
		if log.connected && look.AgentRunning && look.HelperRunning && !look.HelperFailed {
			return nil
		}
		if time.Now().After(until) {
			switch {
			case !look.AgentRunning:
				reason = "the agent does not stay up; journalctl -u exponetdb-node says why. " + reason
			case look.HelperFailed || !look.HelperRunning:
				reason = "the root helper does not stay up; journalctl -u exponetdb-node-helper says why"
			case reason == "":
				reason = "no answer; journalctl -u exponetdb-node says more"
			}
			return fmt.Errorf("the agent did not reach ExponetDB within %s: %s", h.ConnectWithin, strings.TrimSpace(reason))
		}
		if err := pause(ctx, second); err != nil {
			return errors.New("interrupted")
		}
	}
}

// Standing looks at a host that was set up before. The helper runs only while
// it has work, so its socket counts. known is false when the log does not say
// any more whether the agent reached ExponetDB.
func (h *Host) Standing(ctx context.Context) (known bool, err error) {
	look, err := h.Updater.Units.Look()
	if err != nil {
		return false, err
	}
	switch {
	case !look.AgentRunning:
		return false, errors.New("the agent does not run; journalctl -u exponetdb-node says why, `systemctl start exponetdb-node` starts it")
	case look.HelperFailed || !look.SocketListening:
		return false, errors.New("the root helper cannot be reached; journalctl -u exponetdb-node-helper says why, " +
			"`systemctl restart exponetdb-node-helper.socket` opens its socket again")
	}
	log, err := h.agentLog(ctx, look.AgentStart)
	if err != nil {
		return false, err
	}
	if log.ended {
		return false, fmt.Errorf("the agent runs, but has no connection to ExponetDB: %s", log.reason)
	}
	return log.connected, nil
}

// agentWords is what the log of one start of the agent says: its last word on
// the connection, and the last reason for having none.
type agentWords struct {
	connected, ended bool
	reason           string
}

func (h *Host) agentLog(ctx context.Context, start string) (agentWords, error) {
	var words agentWords
	if _, err := hex.DecodeString(start); err != nil || start == "" {
		return words, errors.New("systemd names the agent's start in a way that cannot be read")
	}
	out, err := h.Run(ctx, Command{Path: journalctl, Args: []string{"-q", "--no-pager", "-o", "cat", "-n", "2000", "_SYSTEMD_INVOCATION_ID=" + start}})
	if err != nil {
		return words, err
	}
	for _, line := range strings.Split(out, "\n") {
		var entry struct {
			Msg   string `json:"msg"`
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(line), &entry) != nil {
			if text := printable(line); text != "" && !words.connected {
				words.reason = text
			}
			continue
		}
		switch entry.Msg {
		case agentlog.Connected:
			words = agentWords{connected: true}
		case agentlog.SessionEnded:
			words = agentWords{ended: true, reason: printable(entry.Error)}
		}
	}
	return words, nil
}

// ServerID is the server's id at ExponetDB.
func (p *Plan) ServerID() string {
	if p.decoded != nil {
		return p.decoded.ServerID
	}
	return p.Record.Node.ServerID
}
