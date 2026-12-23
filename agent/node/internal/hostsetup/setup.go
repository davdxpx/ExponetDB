package hostsetup

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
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
	token    string
	decoded  *nodecrypto.EnrollmentToken
}

// Done reports that this host was set up completely before.
func (p *Plan) Done() bool { return p.Record != nil && p.Record.CompletedAt != "" }

// NeedsToken reports whether SetToken has to be called.
func (p *Plan) NeedsToken() bool { return !p.Enrolled }

// Lock keeps two setups apart until the returned function is called.
func (h *Host) Lock() (func(), error) {
	f, err := os.OpenFile(h.path(lockPath), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, errors.New("another setup of the node agent is running on this server")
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
	if plan.Done() {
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
	if err := h.packaged(plan.Manifest); err != nil {
		return nil, err
	}
	if plan.Record == nil {
		if err := h.isNew(); err != nil {
			return nil, err
		}
	} else if plan.Enrolled, err = h.enrolledAs(plan.Record); err != nil {
		return nil, err
	}
	if err := h.choose(ctx, plan, names); err != nil {
		return nil, err
	}
	if _, err := plan.configuration(); err != nil {
		return nil, err
	}
	return plan, nil
}

// packaged checks that the release fits this host and brings what is copied.
func (h *Host) packaged(m *agentrelease.Manifest) error {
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
	return nil
}

// isNew refuses a host that has an agent, or parts of one, without a record.
func (h *Host) isNew() error {
	var found []string
	for _, p := range ownPaths() {
		if there, err := h.exists(p); err != nil {
			return err
		} else if there {
			found = append(found, p)
		}
	}
	if len(found) == 0 {
		return nil
	}
	slices.Sort(found)
	return fmt.Errorf("this server has a node agent already, or parts of one, that this command did not install; nothing was changed. Found: %s. "+
		"An agent that works is updated, not set up again (node-runbook.md, section 2)", strings.Join(found, ", "))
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
	for _, c := range all {
		var mine *RecordCluster
		if plan.Record != nil {
			mine = plan.Record.cluster(c.LocalName)
		}
		wanted := mine != nil || slices.Contains(names, c.LocalName)
		switch {
		case !wanted && len(names) > 0:
			plan.Skipped = append(plan.Skipped, c.LocalName+" (not named)")
			continue
		case !wanted && !c.Online:
			plan.Skipped = append(plan.Skipped, c.LocalName+" (not running)")
			continue
		case !c.Online:
			return fmt.Errorf("PostgreSQL %s is not running; start it first", c.LocalName)
		}
		if err := h.readFacts(ctx, &c); err != nil {
			return err
		}
		if err := c.fits(mine); err != nil {
			return err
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
	if plan.Record != nil {
		for _, r := range plan.Record.Clusters {
			if !slices.ContainsFunc(plan.Clusters, func(c Cluster) bool { return c.LocalName == r.LocalName }) {
				return fmt.Errorf("PostgreSQL %s, which the interrupted setup had begun with, is gone", r.LocalName)
			}
		}
	}
	if len(plan.Clusters) == 0 {
		return errors.New("no running PostgreSQL cluster was found on this server; pg_lsclusters lists them")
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
		return fmt.Errorf("the token is for another server (%s) than the interrupted setup (%s)", token.ServerID, r.Node.ServerID)
	}
	if err := h.Reach(ctx, token.Gateway); err != nil {
		return fmt.Errorf("this server does not reach ExponetDB at %s: %w; nothing was changed", token.Gateway, err)
	}
	p.token, p.decoded = text, token
	return nil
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
	say("  the user %s, without a login shell", agentUser)
	say("  the agent's programs in %s, with links in /usr/bin, /usr/sbin and /etc/systemd/system", agentupdate.DefaultLib)
	say("  its configuration in %s and its data in %s*", configDirectory, agentState)
	say("  services that start with the server: %s, its root helper, and the update guard", agentUser)
	for i := range p.Clusters {
		c := &p.Clusters[i]
		say("")
		say("In PostgreSQL %s (port %d), without a restart:", c.LocalName, c.Port)
		if c.facts.Role == nil {
			say("  the role %s: a superuser that can sign in only on this server, only as the agent's user, without a password", databaseRole)
		} else {
			say("  the role %s is there already and stays as it is", databaseRole)
		}
		if !c.facts.HbaFirst {
			say("  one rule at the top of %s", c.facts.Hba)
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

// begin writes down what this host lacks, before anything changes.
func (h *Host) begin(p *Plan) (*Record, error) {
	r := p.Record
	if r == nil {
		id, err := newRecordID()
		if err != nil {
			return nil, err
		}
		r = &Record{Schema: RecordSchema, ID: id, StartedAt: h.Clock.Now().UTC().Format(time.RFC3339), UID: -1}
		if _, err := h.LookupUser(agentUser); isUnknownUser(err) {
			r.User = true
		} else if err != nil {
			return nil, err
		}
		there, err := h.exists(configDirectory)
		if err != nil {
			return nil, err
		}
		r.ConfigDirectory = !there
	}
	for i := range p.Clusters {
		c := &p.Clusters[i]
		if r.cluster(c.LocalName) == nil {
			r.Clusters = append(r.Clusters, RecordCluster{LocalName: c.LocalName, HbaFile: c.facts.Hba, IdentFile: c.facts.Ident,
				HbaLine: !c.facts.HbaFirst, IdentLine: !c.facts.IdentMapped, Role: c.facts.Role == nil})
		}
	}
	configuration, err := p.configuration()
	if err != nil {
		return nil, err
	}
	r.Version = p.Manifest.Version
	r.Files = map[string]string{configPath: digest(configuration)}
	for _, f := range p.Manifest.Architectures[h.Updater.Arch].Files {
		for to, from := range packagedFiles {
			if f.Path == from {
				r.Files[to] = f.SHA256
			}
		}
	}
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
	// Units of an interrupted run may be up; a stopped one stays stopped.
	if err := h.Updater.Units.Stop(); err != nil {
		return err
	}
	_, err := h.Updater.Install(h.Root, enable, p.Package)
	return err
}

// files copies what systemd reads itself, makes the user and the directories
// from it, and writes the configuration.
func (h *Host) files(ctx context.Context, p *Plan, r *Record) error {
	installed := filepath.Join(h.Updater.Lib, "versions", p.Manifest.Version)
	for to, from := range packagedFiles {
		data, err := fsutil.ReadLimited(filepath.Join(installed, from), 64*1024)
		if err != nil {
			return err
		}
		if digest(data) != r.Files[to] {
			return fmt.Errorf("%s is not the file the manifest names", from)
		}
		if err := fsutil.WriteAtomic(h.path(to), data, 0o644); err != nil {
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
	for i := range p.Clusters {
		if owner, err := h.LookupUser(p.Clusters[i].Owner); err != nil {
			return err
		} else if owner.UID == u.UID {
			return fmt.Errorf("the user %s owns PostgreSQL %s; the agent must not", agentUser, p.Clusters[i].LocalName)
		}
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
	if err := os.Mkdir(dir, 0o755); err == nil {
		if err := os.Chmod(dir, 0o755); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrExist) {
		return err
	}
	if err := fsutil.CheckParent(h.path(configPath), h.OwnerUID); err != nil {
		return err
	}
	configuration, err := p.configuration()
	if err != nil {
		return err
	}
	return fsutil.WriteAtomic(h.path(configPath), configuration, 0o644)
}

func (h *Host) enroll(ctx context.Context, p *Plan, r *Record) error {
	if p.Enrolled {
		return nil
	}
	u, err := h.LookupUser(agentUser)
	if err != nil {
		return err
	}
	_, err = h.Run(ctx, Command{Path: agentPath, User: &u, Timeout: enrollLimit, Stdin: []byte(p.token + "\n"),
		Args: []string{"enroll", "--config", configPath, "--token-file", "-"}})
	if err != nil {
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
		connected, reason := false, ""
		if look.AgentStart != "" {
			if connected, reason, err = h.agentLog(ctx, look.AgentStart); err != nil {
				return err
			}
		}
		if connected && look.AgentRunning && look.HelperRunning && !look.HelperFailed {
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

// agentLog reads the log of one start of the agent: whether its last word on
// the connection was a good one, and the last reason it gave otherwise.
func (h *Host) agentLog(ctx context.Context, start string) (connected bool, reason string, err error) {
	if _, err := hex.DecodeString(start); err != nil {
		return false, "", errors.New("systemd names the agent's start in a way that cannot be read")
	}
	out, err := h.Run(ctx, Command{Path: journalctl, Args: []string{"-q", "--no-pager", "-o", "cat", "-n", "200", "_SYSTEMD_INVOCATION_ID=" + start}})
	if err != nil {
		return false, "", err
	}
	for _, line := range strings.Split(out, "\n") {
		var entry struct {
			Msg   string `json:"msg"`
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(line), &entry) != nil {
			if words := printable(line); words != "" && !connected {
				reason = words
			}
			continue
		}
		switch entry.Msg {
		case agentlog.Connected:
			connected, reason = true, ""
		case agentlog.SessionEnded:
			connected, reason = false, printable(entry.Error)
		}
	}
	return connected, reason, nil
}

// ServerID is the server's id at ExponetDB.
func (p *Plan) ServerID() string {
	if p.decoded != nil {
		return p.decoded.ServerID
	}
	return p.Record.Node.ServerID
}
