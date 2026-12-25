package hostsetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
	"github.com/davdxpx/ExponetDB/agent/node/internal/pgwire"
)

// minMajor is the oldest PostgreSQL the agent works with (node-runbook.md).
const minMajor = 16

// maxFile bounds pg_hba.conf, pg_ident.conf and postgresql.conf.
const maxFile = 4 << 20

// The lines a setup puts at the top of the two access files. The first line
// tells a reader, and a later removal, where the others come from. The role is
// a superuser without a password: a rule further down that lets everybody in
// over the network must never reach it, so the setup's own rule turns it away.
const (
	hbaLines = "# ExponetDB node agent: this and the next two lines were added by exponetdb-node-helper setup\n" +
		"local all,replication " + databaseRole + " peer map=" + identMap + "\n" +
		"host all,replication " + databaseRole + " all reject\n"
	identLines = "# ExponetDB node agent: this and the next line were added by exponetdb-node-helper setup\n" +
		identMap + " " + agentUser + " " + databaseRole + "\n"
)

// Cluster is a local PostgreSQL cluster of the Debian layout.
type Cluster struct {
	LocalName string
	Major     int
	Port      int
	Online    bool
	Owner     string
	Data      string
	// Unfit says why the agent cannot look after it, as far as its name and
	// version tell; empty when they are fine.
	Unfit string
	// facts is what the running server says.
	facts facts
	// hbaMarked and identMarked: the lines of a setup are in the files.
	hbaMarked, identMarked bool
	// unproven is why the system schema was not found to be a superuser's alone:
	// nothing else is asked before it is.
	unproven error
}

// facts are read from the server itself, never guessed from file names.
type facts struct {
	Hba      string `json:"hba"`
	Ident    string `json:"ident"`
	Config   string `json:"config"`
	Data     string `json:"data"`
	Sockets  string `json:"sockets"`
	Cert     string `json:"cert"`
	Key      string `json:"key"`
	Recovery bool   `json:"recovery"`
	Role     *struct {
		Super   bool   `json:"super"`
		Login   bool   `json:"login"`
		Comment string `json:"comment"`
	} `json:"role"`
	// HbaErrors and IdentErrors name lines of the files PostgreSQL refuses.
	HbaErrors   []string `json:"hbaErrors"`
	IdentErrors []string `json:"identErrors"`
	// ConfigErrors keep PostgreSQL from loading its files again.
	ConfigErrors []string `json:"configErrors"`
	// Foreign are files with rules or mappings for the agent's role that no
	// setup wrote; an access file can include others.
	Foreign []string `json:"foreign"`
	// HbaFirst: the agent's two rules are the first ones. IdentMapped: its user is
	// mapped. Both are read from the files as they are on the disk.
	HbaFirst    bool `json:"hbaFirst"`
	IdentMapped bool `json:"identMapped"`
	// HostRules counts rules that let the agent's role in over the network;
	// OtherMappings are other users in the agent's map.
	HostRules     int `json:"hostRules"`
	OtherMappings int `json:"otherMappings"`
	// Standbys: a copy of this server gets its roles, but not its files.
	Standbys bool `json:"standbys"`
}

const factsQuery = `SELECT pg_catalog.json_build_object(
  'hba', pg_catalog.current_setting('hba_file'::pg_catalog.text),
  'ident', pg_catalog.current_setting('ident_file'::pg_catalog.text),
  'config', pg_catalog.current_setting('config_file'::pg_catalog.text),
  'data', pg_catalog.current_setting('data_directory'::pg_catalog.text),
  'sockets', pg_catalog.current_setting('unix_socket_directories'::pg_catalog.text),
  'cert', pg_catalog.current_setting('ssl_cert_file'::pg_catalog.text),
  'key', pg_catalog.current_setting('ssl_key_file'::pg_catalog.text),
  'recovery', pg_catalog.pg_is_in_recovery(),
  'role', (SELECT pg_catalog.json_build_object('super', rolsuper, 'login', rolcanlogin,
             'comment', coalesce(pg_catalog.shobj_description(oid, 'pg_authid'), ''))
           FROM pg_catalog.pg_roles WHERE rolname = 'exponetdb_node'),
  'hbaErrors', (SELECT coalesce(pg_catalog.json_agg(file_name || ':' || line_number || ': ' || error), '[]')
                FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL),
  'identErrors', (SELECT coalesce(pg_catalog.json_agg(file_name || ':' || line_number || ': ' || error), '[]')
                  FROM pg_catalog.pg_ident_file_mappings WHERE error IS NOT NULL),
  'configErrors', (SELECT coalesce(pg_catalog.json_agg(sourcefile || ':' || sourceline || ': ' || error), '[]')
                   FROM pg_catalog.pg_file_settings WHERE error <> 'setting could not be applied'),
  'foreign', (SELECT coalesce(pg_catalog.json_agg(DISTINCT file_name), '[]') FROM (
      SELECT file_name FROM pg_catalog.pg_hba_file_rules
      WHERE pg_catalog.array_to_string(user_name, ',') LIKE '%exponetdb\_node%'
        AND NOT (file_name = pg_catalog.current_setting('hba_file'::pg_catalog.text) AND database = '{all,replication}' AND user_name = '{exponetdb_node}'
          AND (type = 'local' AND auth_method = 'peer' AND options = '{map=exponetdb}'
            OR type = 'host' AND address = 'all' AND auth_method = 'reject'))
      UNION ALL SELECT file_name FROM pg_catalog.pg_ident_file_mappings
      WHERE pg_username LIKE '%exponetdb\_node%'
        AND NOT (file_name = pg_catalog.current_setting('ident_file'::pg_catalog.text) AND map_name = 'exponetdb'
          AND sys_name = 'exponetdb-node' AND pg_username = 'exponetdb_node')) f),
  'hbaFirst', (SELECT count(*) = 2 FROM pg_catalog.pg_hba_file_rules
               WHERE database = '{all,replication}' AND user_name = '{exponetdb_node}'
                 AND (rule_number = 1 AND type = 'local' AND auth_method = 'peer' AND options = '{map=exponetdb}'
                   OR rule_number = 2 AND type = 'host' AND address = 'all' AND auth_method = 'reject')),
  'identMapped', EXISTS (SELECT FROM pg_catalog.pg_ident_file_mappings
                 WHERE map_name = 'exponetdb' AND sys_name = 'exponetdb-node' AND pg_username = 'exponetdb_node'),
  'standbys', EXISTS (SELECT FROM pg_catalog.pg_stat_replication)
           OR EXISTS (SELECT FROM pg_catalog.pg_replication_slots WHERE slot_type = 'physical'),
  'hostRules', (SELECT count(*) FROM pg_catalog.pg_hba_file_rules
                WHERE type LIKE 'host%' AND auth_method <> 'reject' AND 'exponetdb_node' = ANY (user_name)),
  'otherMappings', (SELECT count(*) FROM pg_catalog.pg_ident_file_mappings
                    WHERE map_name = 'exponetdb' AND (sys_name <> 'exponetdb-node' OR pg_username <> 'exponetdb_node'))
)`

var clusterNameRE = regexp.MustCompile(`^[a-z0-9_-]{1,63}$`)

// clusters lists what pg_lsclusters knows.
func (h *Host) clusters(ctx context.Context) ([]Cluster, error) {
	if there, err := h.exists(lsclusters); err != nil {
		return nil, err
	} else if !there {
		return nil, errors.New("no PostgreSQL in the packaging of Debian or Ubuntu was found on this server (pg_lsclusters is missing)")
	}
	out, err := h.Run(ctx, Command{Path: lsclusters, Args: []string{"--no-header"}})
	if err != nil {
		return nil, err
	}
	var list []Cluster
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		f := strings.Fields(line)
		if len(f) == 0 {
			continue
		}
		if len(f) < 6 {
			return nil, fmt.Errorf("pg_lsclusters printed a line that cannot be read: %s", printable(line))
		}
		c := Cluster{LocalName: printable(f[0] + "/" + f[1]), Owner: f[4], Data: f[5],
			Online: f[3] == "online" || strings.HasPrefix(f[3], "online,")}
		var err1, err2 error
		// Before version 10 the major version had two parts.
		major, _, _ := strings.Cut(f[0], ".")
		c.Major, err1 = strconv.Atoi(major)
		c.Port, err2 = strconv.Atoi(f[2])
		switch {
		case err1 != nil || err2 != nil || !clusterNameRE.MatchString(f[1]):
			c.Unfit = "the agent does not support its name or port"
		case c.Major < minMajor:
			c.Unfit = fmt.Sprintf("version %s is too old, ExponetDB needs %d or later", f[0], minMajor)
		}
		list = append(list, c)
	}
	return list, nil
}

// psql runs one statement as an operating system user over the local socket.
// Its session has the settings of the agent's own (pgwire), whatever the server
// or a database is set to.
func (h *Host) psql(ctx context.Context, c *Cluster, as User, role, sql string) (string, error) {
	sockets := c.socketDirectory()
	if sockets == "" {
		sockets = h.runningSocket(ctx, c, as)
	}
	out, err := h.Run(ctx, Command{
		Path: c.program("psql"), User: &as,
		DatabaseOptions: pgwire.SessionOptions(c.Major) + " -c statement_timeout=30s -c lock_timeout=5s -c lc_messages=C",
		Args: []string{"-X", "-q", "-A", "-t", "-w", "-v", "ON_ERROR_STOP=1", "-h", sockets, "-p", strconv.Itoa(c.Port),
			"-U", role, "-d", "postgres", "-c", sql},
	})
	return strings.TrimSpace(out), err
}

// runningSocket finds the socket directory of a server that was not asked yet:
// the fifth line of its postmaster.pid, read as its owner.
func (h *Host) runningSocket(ctx context.Context, c *Cluster, owner User) string {
	if lines, err := h.postmaster(ctx, c, owner); err == nil && len(lines) > 4 && path.IsAbs(strings.TrimSpace(lines[4])) {
		return strings.TrimSpace(lines[4])
	}
	return "/var/run/postgresql"
}

// postmaster reads the first lines of postmaster.pid: the process id is the
// first one.
func (h *Host) postmaster(ctx context.Context, c *Cluster, owner User) ([]string, error) {
	out, err := h.Run(ctx, Command{Path: head, User: &owner, Args: []string{"-n", "5", "--", c.Data + "/postmaster.pid"}})
	return strings.Split(out, "\n"), err
}

func (c *Cluster) socketDirectory() string {
	first, _, _ := strings.Cut(c.facts.Sockets, ",")
	return strings.TrimSpace(first)
}

// asOwner runs a statement as the cluster's owner, its first superuser.
func (h *Host) asOwner(ctx context.Context, c *Cluster, sql string) (string, error) {
	if c.unproven != nil {
		if err := h.checkSystemSchema(ctx, c); err != nil {
			return "", err
		} else if c.unproven != nil {
			return "", c.unproven
		}
	}
	return h.askOwner(ctx, c, sql)
}

func (h *Host) askOwner(ctx context.Context, c *Cluster, sql string) (string, error) {
	owner, err := h.LookupUser(c.Owner)
	if err != nil {
		return "", err
	}
	if owner.UID == 0 {
		return "", errors.New("PostgreSQL belongs to root")
	}
	return h.psql(ctx, c, owner, c.Owner, sql)
}

// checkSystemSchema refuses a cluster whose database postgres has a system
// schema that is not a superuser's alone. It is asked before the setup or the
// removal begins, not again for one that was interrupted. A cluster that does not
// let its owner in is left to those who ask it next (asOwner).
func (h *Host) checkSystemSchema(ctx context.Context, c *Cluster) error {
	answer, err := h.askOwner(ctx, c, pgwire.SystemSchemaSQL)
	if err != nil && strings.Contains(err.Error(), "is not unique") {
		answer, err = "shared", nil // pgwire.NotUnique, in the words of psql
	}
	if err != nil {
		if _, out := h.askOwner(ctx, c, "SELECT 1"); out != nil {
			c.unproven = out
			return nil
		}
		c.unproven = fmt.Errorf("PostgreSQL %s: %w: %w", c.LocalName, pgwire.ErrSystemSchemaUnread, err)
		return c.unproven
	}
	if err := pgwire.SystemSchema("postgres", answer); err != nil {
		c.unproven = fmt.Errorf("PostgreSQL %s: %w", c.LocalName, err)
		return c.unproven
	}
	c.unproven = nil
	return nil
}

func (h *Host) readFacts(ctx context.Context, c *Cluster) error {
	out, err := h.asOwner(ctx, c, factsQuery)
	if err != nil {
		return fmt.Errorf("PostgreSQL %s does not let its owner %s read its settings: %w", c.LocalName, c.Owner, err)
	}
	var f facts
	if err := json.Unmarshal([]byte(out), &f); err != nil {
		return fmt.Errorf("PostgreSQL %s: its settings cannot be read: %w", c.LocalName, err)
	}
	c.facts = f
	return nil
}

func below(file, dir string) bool {
	return path.IsAbs(file) && path.Clean(file) == file && strings.HasPrefix(file, dir+"/")
}

// fits says why a cluster cannot be looked after by the agent.
func (c *Cluster) fits(r *RecordCluster) error {
	f := c.facts
	refuse := func(format string, args ...any) error {
		return fmt.Errorf("PostgreSQL %s: "+format, append([]any{c.LocalName}, args...)...)
	}
	switch {
	case !below(f.Hba, postgresConfig) || !below(f.Ident, postgresConfig) || !below(f.Config, postgresConfig):
		return refuse("its configuration files are not below %s, and the agent may write nowhere else", postgresConfig)
	case !path.IsAbs(c.socketDirectory()):
		return refuse("it has no local socket (unix_socket_directories), the only way the agent signs in")
	case len(f.ConfigErrors) > 0:
		return refuse("its settings have an error, repair it first: %s", printable(f.ConfigErrors[0]))
	case len(f.HbaErrors) > 0:
		return refuse("pg_hba.conf has an error already, repair it first: %s", printable(f.HbaErrors[0]))
	case len(f.IdentErrors) > 0:
		return refuse("pg_ident.conf has an error already, repair it first: %s", printable(f.IdentErrors[0]))
	case f.HostRules > 0:
		return refuse("pg_hba.conf lets the role %s in over the network; it is a superuser and may only sign in locally, remove that rule first", databaseRole)
	case f.OtherMappings > 0:
		return refuse("pg_ident.conf uses the map %q for other users already, and they would become superusers; rename that map first", identMap)
	case f.Role != nil && !(f.Role.Super && f.Role.Login) && !c.leftRole():
		return refuse("the role %s exists, but is no superuser that may sign in; it is not the agent's", databaseRole)
	case f.Role == nil && f.Recovery:
		return refuse("it is a standby and cannot be given the role %s; set up its primary first, the role arrives here by itself", databaseRole)
	case r != nil && (r.HbaFile != f.Hba || r.IdentFile != f.Ident):
		return refuse("its access files are no longer those of the interrupted setup")
	}
	return nil
}

// leftRole: a removal took the role's right to sign in, because something
// belonged to it. A new setup gives it back.
func (c *Cluster) leftRole() bool {
	r := c.facts.Role
	return r != nil && r.Super && !r.Login && strings.HasPrefix(r.Comment, roleComment("")) && !c.facts.Recovery
}

// instance is the cluster in the operator configuration.
func (c *Cluster) instance() config.Instance {
	f := c.facts
	major, name, _ := strings.Cut(c.LocalName, "/")
	in := config.Instance{
		LocalName: c.LocalName, Unit: "postgresql@" + major + "-" + name + ".service", Port: c.Port,
		SocketDirectory: c.socketDirectory(), DataDirectory: f.Data, ConfigFile: f.Config, HbaFile: f.Hba,
		ManagedInclude: path.Dir(f.Config) + "/conf.d/90-exponetdb.conf",
	}
	// Only files of this cluster alone: a rotation replaces them.
	if own := path.Dir(f.Config); below(f.Cert, own) && below(f.Key, own) {
		in.TLSCertificateFile, in.TLSKeyFile = f.Cert, f.Key
	}
	return in
}

var includeRE = regexp.MustCompile(`(?m)^[ \t]*include_dir[ \t]*=?[ \t]*'conf\.d'`)

// readFile reads a file of PostgreSQL without following a link.
func (h *Host) readFile(file string) ([]byte, fsafe.Stat, error) {
	dir, err := fsafe.OpenDir(h.path(path.Dir(file)))
	if err != nil {
		return nil, fsafe.Stat{}, err
	}
	defer dir.Close()
	return dir.ReadFile(path.Base(file), maxFile)
}

// without takes every block of lines out of an access file, and reports
// whether there was one. A block counts only from the start of a line.
func without(data []byte, lines string) (rest []byte, found bool) {
	block := []byte(lines)
	for len(data) > 0 {
		if bytes.HasPrefix(data, block) {
			data, found = data[len(block):], true
			continue
		}
		end := bytes.IndexByte(data, '\n') + 1
		if end == 0 {
			end = len(data)
		}
		rest, data = append(rest, data[:end]...), data[end:]
	}
	return rest, found
}

// addLines puts the agent's lines at the top of an access file: the first
// matching rule decides, and a file that only grows at its start can be
// brought back byte for byte. The content before is kept next to the record.
// undo puts it back, unless somebody else changed the file since.
func (h *Host) addLines(file, lines, copyName string) (undo func() error, err error) {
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
	kept, err := fsafe.OpenDir(h.path(recordDirectory))
	if err != nil {
		return nil, err
	}
	defer kept.Close()
	// The copy is the file without a setup's lines; a second block never
	// replaces it.
	if _, there := without(before, lines); !there {
		if err := kept.Install(copyName, before, fsafe.Owner{UID: h.OwnerUID, GID: h.ownerGID(), Mode: 0o600}); err != nil {
			return nil, err
		}
	}
	owner := fsafe.Owner{UID: st.UID, GID: st.GID, Mode: st.Mode}
	if err := dir.RemoveTemporaries(name); err != nil {
		return nil, err
	}
	after := append([]byte(lines), before...)
	if err := dir.InstallOver(name, before, after, owner); err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
	}
	return func() error {
		dir, err := fsafe.OpenDir(h.path(path.Dir(file)))
		if err != nil {
			return err
		}
		defer dir.Close()
		if err := dir.InstallOver(name, after, before, owner); err != nil {
			return fmt.Errorf("%s: %w; remove the lines at its top that this setup added yourself", file, err)
		}
		return nil
	}, nil
}

// roleComment marks the role as this setup's, in the transaction that creates
// it: nothing else can tell later whether it is still the same role.
func roleComment(id string) string { return "ExponetDB node agent, created by setup " + id }

// letIn gives the agent its access to a cluster and proves that it works.
func (h *Host) letIn(ctx context.Context, c *Cluster, r *Record) error {
	mine := r.cluster(c.LocalName)
	if err := h.readFacts(ctx, c); err != nil {
		return err
	}
	if err := c.fits(mine); err != nil {
		return err
	}
	prefix := strings.ReplaceAll(c.LocalName, "/", "-") + "-"
	// mark notes in the record what is added next.
	mark := func(added *bool) error {
		if *added {
			return nil
		}
		*added = true
		return h.saveRecord(r)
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
	if !c.facts.IdentMapped {
		if err := mark(&mine.IdentLine); err != nil {
			return err
		}
		h.step("ident-" + c.LocalName)
		u, err := h.addLines(c.facts.Ident, identLines, prefix+"pg_ident.conf")
		if err != nil {
			return err
		}
		undo = append(undo, u)
	}
	if !c.facts.HbaFirst {
		if err := mark(&mine.HbaLine); err != nil {
			return back(err)
		}
		h.step("hba-" + c.LocalName)
		u, err := h.addLines(c.facts.Hba, hbaLines, prefix+"pg_hba.conf")
		if err != nil {
			return back(err)
		}
		undo = append(undo, u)
	}
	// PostgreSQL reads both files for these views, before it uses them.
	if err := h.readFacts(ctx, c); err != nil {
		return back(err)
	}
	if err := c.fits(mine); err != nil {
		return back(err)
	}
	if !c.facts.HbaFirst || !c.facts.IdentMapped {
		return back(fmt.Errorf("PostgreSQL %s does not see the agent's lines at the top of its access files", c.LocalName))
	}
	// The role comes last: before the rules are in use, a rule further down
	// could let anybody in as it.
	h.step("reload-" + c.LocalName)
	if err := h.reload(ctx, c); err != nil {
		return err
	}
	if c.facts.Role == nil || c.leftRole() {
		if err := h.oldRulesGone(ctx, c); err != nil {
			return err
		}
		if err := mark(&mine.Role); err != nil {
			return err
		}
		h.step("role-" + c.LocalName)
		// One statement string is one transaction.
		verb := "CREATE"
		if c.facts.Role != nil {
			verb = "ALTER"
		}
		sql := verb + " ROLE " + databaseRole + " SUPERUSER LOGIN; COMMENT ON ROLE " + databaseRole + " IS '" + roleComment(r.ID) + "'"
		if _, err := h.asOwner(ctx, c, sql); err != nil {
			return fmt.Errorf("PostgreSQL %s: the role %s could not be created: %w", c.LocalName, databaseRole, err)
		}
	}
	return h.signIn(ctx, c)
}

// reload makes PostgreSQL use its files and waits until it does. A reload is
// only a signal. The server's first process handles it as one step, settings
// and access files, and every new connection starts as its copy: once one
// knows a later load time, all that follow have the new access rules. The
// caller checked both files for errors, which would keep the old rules.
func (h *Host) reload(ctx context.Context, c *Cluster) error {
	const loaded = "SELECT pg_catalog.pg_conf_load_time()"
	before, err := h.asOwner(ctx, c, loaded)
	if err != nil {
		return err
	}
	if _, err := h.asOwner(ctx, c, "SELECT pg_catalog.pg_reload_conf()"); err != nil {
		return err
	}
	for try := 0; ; try++ {
		now, err := h.asOwner(ctx, c, loaded)
		if err == nil && now != before {
			return nil
		}
		if try == 10 {
			return errors.Join(fmt.Errorf("%s did not load its settings again; the end of its log says why (an error in postgresql.conf does this)", c.name()), err)
		}
		if err := pause(ctx, second); err != nil {
			return err
		}
	}
}

// oldRulesGone waits, after a reload, for connections that were opened before
// it and have not signed in yet: they still go by the old rules. Whoever is
// not done after authentication_timeout is thrown out by PostgreSQL, so that
// is the longest wait, also when the processes cannot be told apart.
func (h *Host) oldRulesGone(ctx context.Context, c *Cluster) error {
	owner, err := h.LookupUser(c.Owner)
	if err != nil {
		return err
	}
	limit, err := h.asOwner(ctx, c, "SELECT setting FROM pg_catalog.pg_settings WHERE name = 'authentication_timeout'")
	if err != nil {
		return err
	}
	seconds, err := strconv.Atoi(limit)
	if err != nil {
		return fmt.Errorf("%s: its authentication_timeout cannot be read: %w", c.name(), err)
	}
	until := time.Now().Add(time.Duration(seconds+5) * time.Second)
	waiting, err := h.children(ctx, c, owner)
	if err != nil {
		return err
	}
	for said := false; time.Now().Before(until); {
		// Version 18 lists a process before it signed in, too.
		out, err := h.asOwner(ctx, c, "SELECT pid FROM pg_catalog.pg_stat_activity WHERE state IS DISTINCT FROM 'starting'")
		if err != nil {
			return err
		}
		known := strings.Fields(out)
		waiting = slices.DeleteFunc(waiting, func(pid string) bool {
			there, err := h.exists("/proc/" + pid)
			return err == nil && !there || slices.Contains(known, pid)
		})
		if len(waiting) == 0 {
			return nil
		}
		if !said {
			said = true
			h.Say("      waiting up to %d seconds until every connection knows the new rules", seconds+5)
		}
		if err := pause(ctx, second); err != nil {
			return errors.New("interrupted")
		}
	}
	return nil
}

// children lists the processes of a running server.
func (h *Host) children(ctx context.Context, c *Cluster, owner User) ([]string, error) {
	lines, err := h.postmaster(ctx, c, owner)
	if err != nil {
		return nil, err
	}
	parent := strings.TrimSpace(lines[0])
	entries, err := os.ReadDir(h.path("/proc"))
	if err != nil {
		return nil, err
	}
	var pids []string
	for _, e := range entries {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		// "pid (name) state parent ...", and a name may hold anything.
		stat, err := os.ReadFile(h.path("/proc/" + e.Name() + "/stat"))
		if err != nil {
			continue // it ended
		}
		if f := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:])); len(f) > 1 && f[1] == parent {
			pids = append(pids, e.Name())
		}
	}
	if len(pids) == 0 {
		return nil, fmt.Errorf("%s: its processes cannot be found", c.name())
	}
	return pids, nil
}

// program is one of the cluster's own version.
func (c *Cluster) program(name string) string {
	version, _, _ := strings.Cut(c.LocalName, "/")
	return "/usr/lib/postgresql/" + version + "/bin/" + name
}

func (c *Cluster) name() string { return "PostgreSQL " + c.LocalName }

// signIn proves that the agent's user reaches the cluster as its role.
func (h *Host) signIn(ctx context.Context, c *Cluster) error {
	agent, err := h.LookupUser(agentUser)
	if err != nil {
		return err
	}
	for try := 0; ; try++ {
		out, err := h.psql(ctx, c, agent, databaseRole, "SELECT pg_catalog.current_setting('is_superuser'::pg_catalog.text)")
		if err == nil && out == "on" {
			return nil
		}
		if try == 10 {
			return fmt.Errorf("%s does not let the agent in: %w", c.name(), errors.Join(err, errors.New("see the end of its log")))
		}
		if err := pause(ctx, second); err != nil {
			return err
		}
	}
}
