package helper

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os/user"
	"regexp"
	"strconv"
	"time"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsafe"
)

// Clusters whose primary lives on another host (ADR-0044 §1): the operator
// lists them in one root-owned file and says what this host may do for each.
// The helper alone reads it, again for every job, so nothing the Control
// Plane sends can change it, and the agent's own configuration keeps its form.

// ForeignClustersFile is the operator's list; without it nothing is allowed.
const ForeignClustersFile = "/etc/exponetdb-node/foreign-clusters.json"

var (
	localNameRE = regexp.MustCompile(`^[0-9]{2}/[a-z0-9_-]{1,63}$`)
	userNameRE  = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
)

const foreignSchema = "exponetdb.node-foreign-clusters/v1"

// The uses this helper knows. An entry with another use is a newer release's
// and is passed over; every other fault refuses the whole file.
const (
	useDrill   = "drill"
	useStandby = "standby"
)

// foreignCluster is one entry: one cluster, one use.
type foreignCluster struct {
	LocalName        string `json:"localName"`
	SystemIdentifier string `json:"systemIdentifier"`
	Use              string `json:"use"`
	// EngineUser runs a drill's restore (use drill).
	EngineUser string `json:"engineUser,omitempty"`
	// Instance is this host's own instance that replicates the cluster (use
	// standby). It is looked up only by a job that uses the entry.
	Instance string `json:"instance,omitempty"`
}

func parseForeignClusters(data []byte) ([]foreignCluster, error) {
	var file struct {
		Schema   string            `json:"schema"`
		Clusters []json.RawMessage `json:"clusters"`
	}
	if err := decodeStrict(data, &file); err != nil {
		return nil, err
	}
	if file.Schema != foreignSchema {
		return nil, errors.New("helper: another schema")
	}
	var out []foreignCluster
	seen := map[[2]string]bool{}
	for _, raw := range file.Clusters {
		var kind struct {
			Use *string `json:"use"`
		}
		if err := json.Unmarshal(raw, &kind); err != nil || kind.Use == nil {
			return nil, errors.New("helper: an entry without a use")
		}
		if *kind.Use != useDrill && *kind.Use != useStandby {
			continue
		}
		var c foreignCluster
		if err := decodeStrict(raw, &c); err != nil {
			return nil, err
		}
		if !localNameRE.MatchString(c.LocalName) || !digitsRE.MatchString(c.SystemIdentifier) {
			return nil, errors.New("helper: an entry names no cluster")
		}
		drill := c.Use == useDrill
		if drill != userNameRE.MatchString(c.EngineUser) || drill != (c.Instance == "") ||
			(!drill && (c.EngineUser != "" || !localNameRE.MatchString(c.Instance))) {
			return nil, errors.New("helper: an entry's members do not fit its use")
		}
		key := [2]string{c.SystemIdentifier, c.Use}
		if seen[key] {
			return nil, errors.New("helper: two entries for one cluster and use")
		}
		seen[key] = true
		out = append(out, c)
	}
	return out, nil
}

// drillRefused begins every refusal the operator of this host has to act on.
// The Control Plane recognizes it (`drill_host_refused`) and the helper's
// journal has the rest: the text names no secret and no content.
const drillRefused = "no drill of a cluster of another host: "

func refuseDrill(format string, a ...any) *Refusal {
	return refuse(CodePreconditionFailed, drillRefused+format, a...)
}

// asDrillRefusal gives a check that every job shares (its texts are fixed) the
// beginning of a drill's refusal.
func asDrillRefusal(r *Refusal) *Refusal {
	if r == nil || r.Code != CodePreconditionFailed {
		return r
	}
	return refuseDrill("%s", r.Message)
}

// foreignEntry finds the operator's entry for the cluster and use.
func (h *Helper) foreignEntry(ref clusterRef, use string) (*foreignCluster, *Refusal) {
	data, r := h.trustedFile(h.paths().ForeignClusters, true)
	if r != nil {
		return nil, refuseDrill("cluster %s is not on this host, and foreign-clusters.json does not allow a %s of it: %s", ref.LocalName, use, r.Message)
	}
	list, err := parseForeignClusters(data)
	if err != nil {
		return nil, refuseDrill("foreign-clusters.json is not valid; it allows nothing until it is corrected")
	}
	for i := range list {
		if c := &list[i]; c.Use == use && c.SystemIdentifier == ref.SystemIdentifier && c.LocalName == ref.LocalName {
			return c, nil
		}
	}
	return nil, refuseDrill("cluster %s is not on this host, and foreign-clusters.json has no entry for a %s of it", ref.LocalName, use)
}

// holdsCluster reports whether an instance the operator mapped on this host
// is the cluster (its system identifier in pg_control). One that cannot be
// read leaves the question open, which is an error.
func (h *Helper) holdsCluster(systemIdentifier string) (bool, error) {
	open := false
	for _, in := range h.Config.Instances {
		id, err := h.systemIdentifier(in.DataDirectory)
		if err != nil {
			open = true
		} else if id == systemIdentifier {
			return true, nil
		}
	}
	if open {
		return false, errors.New("helper: the control file of a mapped instance cannot be read")
	}
	return false, nil
}

// restoreSource says whose rules a restore follows: nil for a cluster of this
// host (its instance, as before), else the operator's entry for a drill.
func (h *Helper) restoreSource(args restoreArgs) (*foreignCluster, *Refusal) {
	held, err := h.holdsCluster(args.Cluster.SystemIdentifier)
	if held || args.Purpose != "drill" {
		return nil, nil
	}
	if err != nil {
		if _, mapped := h.Config.Instance(args.Cluster.LocalName); mapped {
			return nil, nil // refused below, as for every job of this instance
		}
		return nil, refuse(CodeFailed, "the control file of a cluster on this host cannot be read, so it is unknown whether it holds cluster %s", args.Cluster.LocalName)
	}
	return h.foreignEntry(args.Cluster, useDrill)
}

// drillUser is the system user of an entry: never root and never the agent.
func (h *Helper) drillUser(c *foreignCluster) (engineUser, *Refusal) {
	lookup := h.lookupName
	if lookup == nil {
		lookup = func(name string) (int, int, error) {
			u, err := user.Lookup(name)
			if err != nil {
				return 0, 0, err
			}
			uid, err := strconv.Atoi(u.Uid)
			if err != nil {
				return 0, 0, err
			}
			gid, err := strconv.Atoi(u.Gid)
			return uid, gid, err
		}
	}
	uid, gid, err := lookup(c.EngineUser)
	if err != nil {
		return engineUser{}, refuseDrill("the engineUser of foreign-clusters.json does not exist on this host")
	}
	if agent, _, err := lookup(h.Config.AgentUser); uid <= 0 || gid <= 0 || c.EngineUser == h.Config.AgentUser || (err == nil && agent == uid) {
		return engineUser{}, refuseDrill("the engineUser of foreign-clusters.json is root or the agent's user")
	}
	return engineUser{Name: c.EngineUser, UID: uid, GID: gid}, nil
}

// drillRun is clusterRun for a drill by entry: there is no instance, the
// PostgreSQL major is the chosen backup's.
func (h *Helper) drillRun(ctx context.Context, c *foreignCluster, args restoreArgs) (startPlan, *pgbrStanza, *Refusal) {
	if args.Repository.Engine != "pgbackrest" {
		return startPlan{}, nil, refuseDrill("the node restores from pgBackRest repositories only")
	}
	u, r := h.drillUser(c)
	if r != nil {
		return startPlan{}, nil, r
	}
	repo, r := h.resolveRepository(args.Repository, u.UID)
	if r != nil {
		return startPlan{}, nil, asDrillRefusal(r)
	}
	if r := h.privateConfiguration(repo, u.GID); r != nil {
		return startPlan{}, nil, r
	}
	if r := h.checkBinary(PgBackRest); r != nil {
		return startPlan{}, nil, asDrillRefusal(r)
	}
	s, r := h.pgbrInfo(ctx, repo, u)
	if r != nil {
		return startPlan{}, nil, r
	}
	return startPlan{sysid: args.Cluster.SystemIdentifier, repo: repo, repositoryID: args.Repository.RepositoryID,
		engine: args.Repository.Engine, user: u, foreign: true}, s, nil
}

// foreignStart is the start of a drill by entry: what is measured and read
// here was looked at when the drill was prepared, and may have changed.
func (h *Helper) foreignStart(ctx context.Context, c *foreignCluster, args restoreArgs) (startPlan, *Refusal) {
	if left, err := h.sweepForeign(ctx, ""); err != nil || left > 0 {
		return startPlan{}, refuseDrill(copyLeft)
	}
	p, s, r := h.drillRun(ctx, c, args)
	if r != nil {
		return startPlan{}, r
	}
	if r := stanzaRefusal(s); r != nil {
		return startPlan{}, r
	}
	if id := s.systemID(); id == "" || id != args.Cluster.SystemIdentifier {
		return startPlan{}, refuseDrill("the stanza does not belong to cluster %s (system identifier)", args.Cluster.LocalName)
	}
	chosen, _ := chooseBackup(s, args.Target)
	if chosen == nil {
		return startPlan{}, refuseDrill("the repository has no backup for this restore")
	}
	major, ok := drillMajor(s, chosen, args.Cluster.SystemIdentifier)
	if !ok {
		return startPlan{}, refuseDrill("the chosen backup is not of cluster %s, or of a PostgreSQL major this node restores", args.Cluster.LocalName)
	}
	p.major = major
	available, err := freeSpace(h.scratchSpacePath())
	if err != nil {
		return startPlan{}, refuse(CodeFailed, "the free space of the scratch directory's filesystem cannot be read")
	}
	if !foreignFits(chosen, available) {
		return startPlan{}, refuseDrill("a drill of a cluster of another host needs twice the backup's size free here, or the size is unknown")
	}
	return p, nil
}

// privateConfiguration: on a host that does not hold the cluster, its
// repository's keys are readable by root and the engine user's group at most.
func (h *Helper) privateConfiguration(repo *repository, group int) *Refusal {
	files := []string{repo.pgbrConfig}
	if repo.pgbrInclude != "" {
		dir, err := fsafe.OpenDir(h.path(repo.pgbrInclude))
		if err != nil {
			return refuseDrill("the host's pgBackRest conf.d cannot be opened safely")
		}
		list, err := dir.Files()
		dir.Close()
		if err != nil {
			return refuseDrill("the host's pgBackRest conf.d cannot be listed")
		}
		for _, f := range list {
			files = append(files, repo.pgbrInclude+"/"+f.Name)
		}
	}
	for _, f := range files {
		dirPath, name, err := fsafe.Split(f)
		if err != nil {
			return refuseDrill("the host's pgBackRest configuration cannot be read safely")
		}
		dir, err := fsafe.OpenDir(h.path(dirPath))
		if err != nil {
			return refuseDrill("the host's pgBackRest configuration cannot be read safely")
		}
		info, err := dir.Lstat(name)
		dir.Close()
		if err != nil || info.Kind != fsafe.KindFile || info.Mode&0o007 != 0 ||
			(info.Mode&0o070 != 0 && info.GID != 0 && info.GID != group) {
			return refuseDrill("other users of this host can read its pgBackRest configuration; make it readable by root and the engine user's group only (chmod 0640)")
		}
	}
	return nil
}

// drillMajor is the major of the backup a drill by entry starts from; the
// backup must be of the job's cluster also where the stanza outlived an upgrade.
func drillMajor(s *pgbrStanza, b *pgbrBackup, systemIdentifier string) (int, bool) {
	if b == nil {
		return 0, false
	}
	for _, db := range s.DB {
		if db.ID == b.Database.ID && db.SystemID.String() == systemIdentifier {
			n, ok := s.major(db.ID).(canon.Number)
			return int(n), ok && n >= 16 && n <= 18
		}
	}
	return 0, false
}

// foreignFits: twice the backup's size is free, since nobody watches this
// host's disk for a cluster it does not hold. An unknown size does not fit.
func foreignFits(b *pgbrBackup, available int64) bool {
	return b != nil && b.Info.Size != nil && *b.Info.Size >= 0 && *b.Info.Size <= available/2
}

// ----- no copy stays -----

// foreignMark lies beside the record of a drill by entry, written before its
// scratch directory exists: whatever ends the run, the helper finds the copy
// by it. It is a file of its own because an older helper reads the record
// strictly.
const foreignMark = "foreign.json"

var foreignMarkContent = []byte(`{"schema":"exponetdb.node-foreign-run/v1"}` + "\n")

func marked(runDir *fsafe.Dir, rootUID int) (bool, error) {
	info, err := runDir.Lstat(foreignMark)
	if err != nil {
		return false, err
	}
	return info.Kind == fsafe.KindFile && info.UID == rootUID, nil
}

// SweepEvery is how often the helper looks for copies that were left.
const SweepEvery = time.Hour

// sweepStep is how long one pass may hold the helper: a request waits at most
// QueueWait. A large copy takes several passes, each goes on where the last
// one stopped.
var sweepStep = 5 * time.Second

const maxSweeps = 12

// copyLeft: no drill by entry starts beside a copy that should be gone.
const copyLeft = "a copy of an earlier drill is still on this host and could not be removed yet; the helper tries again every hour"

// SweepForeign removes the copies of drills by entry whose run is over: the
// run empties its directory itself, this takes the directory away and
// whatever a kill or a power loss left. It reports how many are still there.
func (h *Helper) SweepForeign(ctx context.Context) (int, error) {
	for n := 1; ; n++ {
		if !h.lock(ctx) {
			return 0, errors.New("helper: busy")
		}
		began := time.Now()
		left, err := h.sweepForeign(ctx, "")
		h.mu.Unlock()
		if err != nil || left == 0 || n == maxSweeps || time.Since(began) < sweepStep {
			return left, err
		}
		select {
		case <-ctx.Done():
			return left, nil
		case <-time.After(sweepStep / 10):
		}
	}
}

// sweepForeign is one pass, for one run or for all ("").
func (h *Helper) sweepForeign(ctx context.Context, only string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, sweepStep)
	defer cancel()
	unread := errors.New("helper: the engine directory cannot be read")
	scratch, r := h.engineDir("scratch", false)
	if r != nil {
		return 0, unread
	}
	if scratch == nil {
		return 0, nil
	}
	defer scratch.Close()
	runs, r := h.engineDir("runs", false)
	if r != nil {
		return 0, unread
	}
	if runs == nil {
		return 0, nil
	}
	defer runs.Close()
	names := []string{only}
	if only == "" {
		var err error
		if names, err = scratch.Names(); err != nil {
			return 0, unread
		}
	}
	left := 0
	if only == "" && len(names) > 0 {
		// Another one comes first each time, so a copy that takes a whole pass holds up none for good.
		h.sweeps++
		first := h.sweeps % len(names)
		names = append(names[first:len(names):len(names)], names[:first]...)
	}
	for _, name := range names {
		if !runIDRE.MatchString(name) {
			continue
		}
		if removed, ours := h.sweepRun(ctx, runs, scratch, name); ours && !removed {
			left++
		}
	}
	return left, nil
}

// sweepRun removes one marked copy. ours: the run is a drill by entry that is
// over and has a scratch directory, or it cannot be read whether it is one.
func (h *Helper) sweepRun(ctx context.Context, runs, scratch *fsafe.Dir, runID string) (removed, ours bool) {
	info, err := scratch.Lstat(runID)
	if err != nil {
		return false, true
	}
	if info.Kind != fsafe.KindDir {
		return false, false
	}
	runDir, err := runs.OpenDir(runID)
	if err != nil {
		return false, !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, fsafe.ErrNotExist)
	}
	defer runDir.Close()
	if mark, err := marked(runDir, h.rootUID()); err != nil || !mark {
		return false, err != nil
	}
	path := scratch.Path() + "/" + runID
	// A start that systemd-run did not confirm counts as active until it is settled.
	if busy, r := h.activeRuns(ctx, runs, "", "", path); r != nil {
		return false, true
	} else if busy {
		return false, false
	}
	states, err := h.sup().states(ctx, []string{UnitName(runID)})
	if err != nil {
		return false, true
	}
	if states[UnitName(runID)].Active {
		return false, false
	}
	if _, r := h.stopScratch(ctx, scratch, runID, path, info); r != nil {
		return false, true
	}
	_, err = scratch.RemoveAll(ctx, runID)
	return err == nil, true
}
