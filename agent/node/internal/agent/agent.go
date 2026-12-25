// Package agent is the node agent's main loop (architecture.md §3,
// protocol.md §2 to §4): hello, heartbeats, claiming jobs, the verification
// pipeline, journaling before every step, executing a capability, signing
// (nr1) and buffering the completion until the gateway acknowledges it.
// After a restart, jobs that started without completing are reported in
// hello and never resumed.
package agent

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/davdxpx/ExponetDB/agent/node/internal/agentlog"
	"github.com/davdxpx/ExponetDB/agent/node/internal/agentrelease"
	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/clock"
	"github.com/davdxpx/ExponetDB/agent/node/internal/config"
	"github.com/davdxpx/ExponetDB/agent/node/internal/enroll"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
	"github.com/davdxpx/ExponetDB/agent/node/internal/helperproto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/journal"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
	"github.com/davdxpx/ExponetDB/agent/node/internal/protocol"
	"github.com/davdxpx/ExponetDB/agent/node/internal/schema"
	"github.com/davdxpx/ExponetDB/agent/node/internal/state"
	"github.com/davdxpx/ExponetDB/agent/node/internal/transport"
	"github.com/davdxpx/ExponetDB/agent/node/internal/verify"
)

// HelperCaller calls the root helper with a signed job envelope.
type HelperCaller interface {
	// Ready returns once the helper runs; it is asked before a change begins
	// that needs the helper.
	Ready(ctx context.Context) error
	Call(ctx context.Context, op string, envelope canon.Object) (canon.Object, error)
}

// Options configure an agent.
type Options struct {
	Config  *config.Config
	Store   *state.Store
	Version string
	Clock   clock.Clock
	Host    Host
	Schema  *schema.Validator
	Logger  *slog.Logger
	// Capabilities beyond the built-in ones (Phase 5).
	Capabilities []Capability
	// Helper is the root helper; config.update@1 updates its trust first.
	// nil only in tests without a helper.
	Helper HelperCaller
	// Inventory reports the local PostgreSQL instances for hello (Phase 5);
	// nil reports none.
	Inventory func() []protocol.LocalCluster
	// Services reports the state of the mapped PostgreSQL instances for every
	// heartbeat; nil reports none.
	Services func(ctx context.Context) []protocol.HeartbeatRequestCluster
	// ReleaseKeys are the keys a release of the agent is signed with; the
	// update capabilities (ADR-0042) are offered only with them. Empty when
	// this host cannot be updated through ExponetDB.
	ReleaseKeys []agentrelease.Key
	// Test settings; zero values are the protocol's.
	ClaimWait         int
	HeartbeatInterval time.Duration
	ProgressInterval  time.Duration
	StartDeadline     time.Duration
	MendInterval      time.Duration
	// RunLimit overrides every capability's run limit (tests only).
	RunLimit time.Duration
	// StopLimit overrides how long a stop waits for a begun change (tests only).
	StopLimit time.Duration
	// Dial overrides the gateway URL of the state (tests only).
	Dial string
	// Boundary is called at a job's consequential boundaries (end-to-end
	// builds and tests only, for failure injection; nil in a release):
	// "accepted" (journaled, start not yet acknowledged), "effect" (the
	// effect step journaled, the host not yet changed), "executed" (the
	// capability returned, its statement not yet stored), "stored" (the
	// statement stored, not yet journaled), "stated" (the statement
	// journaled, the terminal record not yet written), "closed" (the
	// terminal record written, the statement not yet sent), "acknowledged"
	// (the gateway acknowledged the statement, the delivery not yet
	// journaled) and "delivered" (the delivery journaled, the statement not
	// yet removed). Recovery passes "stored", "stated" and "closed" too.
	Boundary func(capability, point string)
}

// Agent is a running node agent.
type Agent struct {
	o        Options
	version  string
	log      *slog.Logger
	registry *Registry
	journal  *journal.Journal
	nonces   *journal.Nonces
	buffer   *Buffer
	// lastCompaction survives sessions, so a forced reconnect does not
	// compact again (compaction is daily).
	lastCompaction time.Time
	// triedMend is when mend last tried, or saw the failure first (only the
	// session's loop uses it).
	triedMend time.Time
	// renewedAt and renewWait space the renewals (only the session's loop
	// uses them): how long after the last try the next one is allowed.
	renewedAt   time.Time
	renewFailed bool
	renewWait   time.Duration

	mu     sync.Mutex
	st     *state.State
	id     *state.Identity
	client *transport.Client
	skewMs int64
	errs   []string
	// unread is the mounts the last heartbeat could not report.
	unread []string
	renew  bool
	redial bool
	// broken is the journal or nonce cache failing its check (or lost), or
	// a stored statement that no longer matches its journaled digest: every
	// job is refused with journal_corrupt.
	broken error
	// unclassified: the result buffer could not be checked for statements
	// of a release before the export correction; nothing is sent.
	unclassified error
	// acked are statements this process does not send again: the gateway
	// acknowledged them but the delivery could not be journaled (kept; the
	// next mend or start sends the same bytes and the gateway answers duplicate), or
	// they no longer match their journaled digest (never sent).
	acked map[string]bool
	// unsettled: a job's statement or its record could not be stored, so the
	// job waits for mend.
	unsettled bool
	// uncertain are jobs whose accepted record's write failed after it
	// began: the record may be on disk, so the job counts as known and
	// nothing unstored is ever sent for it (correction review, round 4).
	uncertain map[string]bool
}

// New loads the state and opens the journal. A journal that fails its check,
// or replay state that is missing after enrollment initialized it, does not
// stop the agent: it keeps reporting, and refuses every job with
// journal_corrupt until a local operator repairs it. Never is a missing
// replay file created here (architecture.md §4).
func New(o Options) (*Agent, error) {
	if o.ClaimWait == 0 {
		o.ClaimWait = 25
	}
	if o.HeartbeatInterval == 0 {
		o.HeartbeatInterval = 15 * time.Second
	}
	if o.ProgressInterval == 0 {
		o.ProgressInterval = 15 * time.Second
	}
	if o.StartDeadline == 0 {
		o.StartDeadline = 60 * time.Second
	}
	if o.MendInterval == 0 {
		o.MendInterval = time.Minute
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	st, err := o.Store.LoadState()
	if err != nil {
		return nil, err
	}
	id, err := o.Store.LoadIdentity()
	if err != nil {
		return nil, err
	}
	a := &Agent{o: o, version: o.Version, log: o.Logger, st: st, id: id,
		buffer: &Buffer{dir: o.Store.Path(state.BufferDir)}, acked: map[string]bool{}}
	// Before recovery and before anything is sent (capabilities.md §6). A
	// buffer that cannot be checked sends nothing in this process.
	if err := a.quarantineUnclassified(); err != nil {
		a.unclassified = err
		a.log.Error("the result buffer cannot be checked for statements of an earlier release; "+
			"no statement is sent until it can (node-runbook.md)", "error", err.Error())
		a.note(err)
	}
	dir := o.Store.Path(state.JournalDir)
	var jerr, nerr error
	a.journal, jerr = journal.Open(dir, o.Clock.Now)
	a.nonces, nerr = journal.OpenNonces(dir, o.Clock.Now)
	switch broken := errors.Join(jerr, nerr); {
	case errors.Is(broken, journal.ErrMissing):
		a.broken = broken
		a.log.Error("replay state missing: the node is enrolled, so its journal or nonce cache was lost; every job is refused "+
			"(exponetdb-node journal init only for a node that never accepted a job, otherwise enroll again; node-runbook.md)",
			"error", broken.Error())
		a.note(broken)
	case broken != nil:
		a.broken = broken
		a.log.Error("journal check failed; every job is refused until a local operator repairs it", "error", broken.Error())
		a.note(broken)
	default:
		a.recover()
	}
	// What an interrupted download of a release left (update.go).
	if err := os.RemoveAll(o.Store.Path(helperproto.PackageDirectory)); err != nil {
		a.note(err)
	}
	// lastCompaction stays zero: the first session compacts, so a journal
	// that was full when the agent stopped frees space without waiting a day.
	a.registry = NewRegistry(o.Config, append(a.builtin(), o.Capabilities...)...)
	if err := a.connect(); err != nil {
		return nil, err
	}
	return a, nil
}

func (a *Agent) boundary(capability, point string) {
	if a.o.Boundary != nil {
		a.o.Boundary(capability, point)
	}
}

func (a *Agent) connect() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	rootDER, _ := nodecrypto.FromB64U(a.st.RootCertificate)
	root, err := x509.ParseCertificate(rootDER)
	if err != nil {
		return fmt.Errorf("agent: stored root: %w", err)
	}
	cert, err := enroll.TLSCertificate(a.id)
	if err != nil {
		return err
	}
	url := a.st.GatewayURL
	if a.o.Dial != "" {
		url = a.o.Dial
	}
	if a.client != nil {
		a.client.Close()
	}
	a.client, err = transport.NewSessionClient(url, a.st.GatewayServerName, root, cert, a.version, a.o.Schema)
	return err
}

func (a *Agent) currentState() *state.State {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.st
}

func (a *Agent) replaceState(next *state.State) error {
	if err := a.o.Store.SaveState(next); err != nil {
		return err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.redial = a.redial || next.GatewayURL != a.st.GatewayURL || next.GatewayServerName != a.st.GatewayServerName
	a.st = next
	return nil
}

// clean makes host-derived text safe to sign and send: control characters
// other than newline and tab become spaces (U+0000 cannot be stored by the
// Control Plane), invalid UTF-8 is replaced, and the text is cut to max
// bytes on a character boundary.
func clean(msg string, max int) string {
	msg = strings.Map(func(r rune) rune {
		if (r < 0x20 && r != '\n' && r != '\t') || r == 0x7f {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(msg, "\uFFFD"))
	if len(msg) > max {
		cut := max
		for cut > 0 && !utf8.RuneStart(msg[cut]) {
			cut--
		}
		msg = msg[:cut]
	}
	return msg
}

func (a *Agent) note(err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.errs = append(a.errs, clean(err.Error(), 512))
	if len(a.errs) > 16 {
		a.errs = a.errs[len(a.errs)-16:]
	}
}

// brokenErr is why every job is refused (journal_corrupt), or nil.
func (a *Agent) brokenErr() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.broken
}

// breakJournal refuses every later job (journal_corrupt): an integrity
// failure found while running, logged and noted.
func (a *Agent) breakJournal(err error) {
	a.mu.Lock()
	if a.broken == nil {
		a.broken = err
	}
	a.mu.Unlock()
	a.log.Error("integrity failure; every job is refused until a local operator repairs it", "error", err.Error())
	a.note(err)
}

// roomToMend is what the state directory must take before the agent accepts
// jobs again after a failed write: a statement (maxCompletion) and the
// records of some jobs.
const roomToMend = 2 * maxCompletion

// leaveUnsettled notes that a job waits because of err: no other job runs
// until mend settled it. A full journal compacts first.
func (a *Agent) leaveUnsettled(err error) {
	a.compactWhenFull(err)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.unsettled = true
}

// compactWhenFull lets a full journal compact at the next turn, at most
// hourly, instead of waiting for the daily compaction.
func (a *Agent) compactWhenFull(err error) {
	if errors.Is(err, journal.ErrFull) && a.now().Sub(a.lastCompaction) > time.Hour {
		a.lastCompaction = time.Time{}
	}
}

// waitsForMend: a statement or its record could not be stored, and no try to
// mend that succeeded since; no job runs meanwhile.
func (a *Agent) waitsForMend() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.unsettled
}

// mend does between two jobs, at most once per MendInterval, what a restart
// would do after a failed write (a full disk): it opens the journal and the
// nonce cache again and settles the jobs that were left open, never running
// one (recover). It waits until the state directory takes writes again. An
// integrity failure is never mended here.
func (a *Agent) mend() {
	if a.brokenErr() != nil {
		return
	}
	switch {
	case a.journal.Err() == nil && a.nonces.Err() == nil && !a.waitsForMend():
		a.triedMend = time.Time{}
		return
	case a.triedMend.IsZero():
		// The first try comes one interval after the failure.
		a.triedMend = time.Now()
		return
	case time.Since(a.triedMend) < a.o.MendInterval:
		return
	}
	a.triedMend = time.Now()
	if err := fsutil.HasRoom(a.o.Store.Path(state.JournalDir), roomToMend); err != nil {
		a.log.Warn("the state directory still refuses writes; jobs wait", "error", err.Error())
		return
	}
	for _, reopen := range []func() error{a.journal.Reopen, a.nonces.Reopen} {
		if err := reopen(); errors.Is(err, journal.ErrCorrupt) {
			a.breakJournal(err)
			return
		} else if err != nil {
			a.note(err)
			a.log.Warn("the journal could not be opened again; tried again later", "error", err.Error())
			return
		}
	}
	a.mu.Lock()
	// The journal says now what became of these jobs; an acknowledged
	// statement is sent once more and answered as a duplicate.
	a.unsettled, a.uncertain, a.acked = false, nil, map[string]bool{}
	a.mu.Unlock()
	a.recover()
	if a.brokenErr() == nil && a.journal.Err() == nil && !a.waitsForMend() {
		a.log.Info("writing works again; jobs are accepted")
	}
}

func (a *Agent) lastErrors() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string{}, a.errs...)
}

func (a *Agent) conn() *transport.Client {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.client
}

func (a *Agent) now() time.Time { return a.o.Clock.Now() }

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// Run keeps a session with the gateway until ctx ends, reconnecting with
// exponential backoff and jitter (1 s to 60 s).
func (a *Agent) Run(ctx context.Context) error {
	backoff := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := a.session(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			a.note(err)
			a.log.Warn(agentlog.SessionEnded, "error", err.Error())
		}
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		wait := backoff/2 + time.Duration(rand.Int64N(int64(backoff)))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		backoff = min(backoff*2, time.Minute)
	}
	return nil
}

// firstHeartbeatWait is how long the end of a session waits for its first
// heartbeat.
const firstHeartbeatWait = 5 * time.Second

func (a *Agent) session(ctx context.Context) error {
	if a.takeRedial() {
		if err := a.connect(); err != nil {
			return err
		}
	}
	if err := a.hello(ctx); err != nil {
		return err
	}
	// The setup of a host waits for this line (internal/hostsetup).
	a.log.Info(agentlog.Connected)
	a.deliverBuffered(ctx)
	sctx, stop := context.WithCancel(ctx)
	// The first heartbeat is let through before the session ends: a claim that
	// is refused at once, as for a node that is not bound yet, must not cut it
	// off. A node without a heartbeat reads offline. The wait has a limit of its
	// own: a state directory on a mount that hangs holds the heartbeat for
	// good. The gateway has just answered the claim, so it needs no longer.
	first := make(chan struct{})
	defer func() {
		select {
		case <-first:
		case <-time.After(firstHeartbeatWait):
		case <-ctx.Done():
		}
		stop()
	}()
	go a.heartbeats(sctx, first)
	for sctx.Err() == nil {
		if err := a.maybeRenew(sctx); err != nil {
			return err
		}
		if now := a.now(); now.Sub(a.lastCompaction) > 24*time.Hour || now.Before(a.lastCompaction) {
			a.compact()
			a.lastCompaction = now
		}
		a.mend()
		envelope, err := a.claim(sctx)
		if err != nil {
			return err
		}
		if envelope != nil {
			a.handle(sctx, envelope)
		}
		a.deliverBuffered(sctx)
		if a.takeRedialPeek() {
			return errors.New("agent: the gateway address changed; reconnecting")
		}
	}
	return nil
}

func (a *Agent) takeRedial() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	r := a.redial
	a.redial = false
	return r
}

func (a *Agent) takeRedialPeek() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.redial
}

// compact forgets what lies before the cutoff, which follows the highest
// accepted issuedAt (signed by the worker), never the host clock alone.
func (a *Agent) compact() {
	if a.brokenErr() != nil {
		return
	}
	highest := a.highestIssuedAt()
	if err := a.journal.Compact(a.retention, highest); err != nil {
		a.note(err)
	}
	if err := a.nonces.Compact(highest); err != nil {
		a.note(err)
	}
}

// retention keeps a settled job 90 days when its capability may change the
// host (or is no longer known), ReadRetention when it cannot or the job was
// rejected before acceptance.
func (a *Agent) retention(capability string) time.Duration {
	if capability == "" {
		return journal.ReadRetention
	}
	if c, ok := a.registry.Get(capability); ok && c.EffectStep() == "" {
		return journal.ReadRetention
	}
	return journal.Retention
}

func (a *Agent) highestIssuedAt() time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.st.HighestIssuedAt == "" {
		return time.Time{}
	}
	t, _ := time.Parse(time.RFC3339Nano, a.st.HighestIssuedAt)
	return t
}

func (a *Agent) hello(ctx context.Context) error {
	facts, err := a.o.Host.Facts()
	if err != nil {
		return err
	}
	inFlight := []protocol.HelloRequestJournalInFlightItem{}
	if a.journal != nil {
		for _, j := range a.journal.InFlight() {
			inFlight = append(inFlight, protocol.HelloRequestJournalInFlightItem{JobID: j.JobID, State: "started", LastStep: int64(j.LastStep)})
		}
	}
	clusters := []protocol.LocalCluster{}
	if a.o.Inventory != nil {
		clusters = a.o.Inventory()
	}
	st := a.currentState()
	var resp protocol.HelloResponse
	if err := a.conn().Post(ctx, transport.EndpointHello, "HelloRequest", protocol.HelloRequest{
		NodeID: st.NodeID, AgentVersion: a.version, ProtocolMajors: []int64{1},
		Capabilities: a.registry.Reported(), Clusters: clusters, Host: facts,
		Clock:   protocol.HelloRequestClock{AgentTime: stamp(a.now())},
		Journal: protocol.HelloRequestJournal{InFlight: inFlight},
	}, "HelloResponse", &resp, transport.MaxRequestBytes); err != nil {
		return fmt.Errorf("hello: %w", err)
	}
	if resp.ProtocolMajor != 1 {
		return fmt.Errorf("hello: the gateway chose protocol major %d", resp.ProtocolMajor)
	}
	a.observeServerTime(resp.ServerTime)
	if resp.Instructions.RenewCertificate {
		a.mu.Lock()
		a.renew = true
		a.mu.Unlock()
	}
	return nil
}

// observeServerTime records the skew to the gateway's clock; it is reported,
// never used to judge a job (ADR-0024 §5).
func (a *Agent) observeServerTime(s string) {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		a.mu.Lock()
		a.skewMs = t.Sub(a.now()).Milliseconds()
		a.mu.Unlock()
	}
}

const (
	// renewedRest follows a renewal: a new certificate that is due at once
	// means a wrong clock on one side, and renewing again would not help.
	renewedRest = time.Hour
	// renewRetryFirst and renewRetryMax space the tries after a failure.
	renewRetryFirst = time.Minute
	renewRetryMax   = 10 * time.Minute
)

// renewalRest is renewedRest, or less when the new certificate has little time
// left: one issued by a gateway whose clock was behind must be replaced in time.
func renewalRest(left time.Duration) time.Duration {
	return max(renewRetryFirst, min(renewedRest, left/3))
}

// maybeRenew renews the certificate when it is due or the gateway asks.
// Every renewal is a write and an audit event on the control plane, so a
// host whose clock runs days ahead must not renew at every turn.
func (a *Agent) maybeRenew(ctx context.Context) error {
	a.mu.Lock()
	id, st, asked := a.id, a.st, a.renew
	a.mu.Unlock()
	due, err := enroll.DueForRenewal(id, a.now())
	if err != nil || (!due && !asked) {
		return err
	}
	// The host's monotonic time, never its clock.
	if !a.renewedAt.IsZero() && time.Since(a.renewedAt) < a.renewWait {
		if !a.renewFailed {
			// Asked before the gateway saw the new certificate; it asks again.
			a.mu.Lock()
			a.renew = false
			a.mu.Unlock()
		}
		return nil
	}
	// A failure until everything is done, so no way out of here goes unspaced.
	if a.renewFailed {
		a.renewWait = min(a.renewWait*2, renewRetryMax)
	} else {
		a.renewFailed, a.renewWait = true, renewRetryFirst
	}
	a.renewedAt = time.Now()
	next, err := enroll.Renew(ctx, a.conn(), st, id, a.now(), nil)
	if err != nil {
		a.note(err)
		return nil // retried after renewWait; the node turns degraded on the control plane if it keeps failing
	}
	cert, err := enroll.TLSCertificate(next)
	if err != nil {
		a.note(err)
		return nil
	}
	// Not stored, not used: the gateway accepts the replaced certificate until
	// the new one is presented, so the session and its jobs go on with it.
	if err := a.o.Store.SaveIdentity(next); err != nil {
		a.note(err)
		return nil
	}
	a.renewFailed, a.renewWait = false, renewalRest(cert.Leaf.NotAfter.Sub(a.now()))
	a.mu.Lock()
	a.id, a.renew = next, false
	a.mu.Unlock()
	a.conn().SetCertificate(cert)
	a.log.Info("certificate renewed", "expiresAt", next.CertificateExpiresAt)
	return nil
}

// heartbeats sends one at once, without waiting for any PostgreSQL, the next as
// soon as the instances were looked at, and then one per interval. It closes
// first when the first one was answered or given up.
func (a *Agent) heartbeats(ctx context.Context, first chan<- struct{}) {
	t := time.NewTicker(a.o.HeartbeatInterval)
	defer t.Stop()
	// An ExponetDB older than the fill level of the journal refuses a heartbeat
	// that carries it. The first heartbeat never does, so that nothing delays
	// it, and after a refusal the session goes on without.
	fill := false
	beat := func(wait bool) {
		refused, err := a.heartbeat(ctx, wait, fill)
		if err != nil && ctx.Err() == nil {
			a.note(err)
		}
		fill = fill && !refused
	}
	beat(false)
	fill = true
	close(first)
	for ctx.Err() == nil {
		beat(true)
		select {
		case <-ctx.Done():
		case <-t.C:
		}
	}
}

// noteUnread names a mount whose use is missing in the heartbeat among the
// last errors, once until it is there again.
func (a *Agent) noteUnread(asked []string, got []protocol.HeartbeatRequestHostMount) {
	var unread []string
	for _, m := range asked {
		if !slices.ContainsFunc(got, func(g protocol.HeartbeatRequestHostMount) bool { return g.Path == m }) {
			unread = append(unread, m)
		}
	}
	a.mu.Lock()
	before := a.unread
	a.unread = unread
	a.mu.Unlock()
	for _, m := range unread {
		if !slices.Contains(before, m) {
			a.note(fmt.Errorf("heartbeat: the file system of %s does not answer or cannot be read; its use is not reported", m))
		}
	}
}

// heartbeat sends one; without wait it says "unknown" of every instance whose
// look is not over at once. With fill it says how full the journal is; when
// ExponetDB refuses that and takes the same heartbeat without, refused is true.
func (a *Agent) heartbeat(ctx context.Context, wait, fill bool) (refused bool, err error) {
	st := a.currentState()
	clusters := []protocol.HeartbeatRequestCluster{}
	if a.o.Services != nil {
		look, stop := context.WithCancel(ctx)
		if !wait {
			stop()
		}
		clusters = a.o.Services(look)
		stop()
	}
	mounts := []string{"/", a.o.Config.StateDirectory}
	for _, in := range a.o.Config.Instances {
		mounts = append(mounts, in.DataDirectory)
	}
	host, err := a.o.Host.Metrics(mounts)
	if err != nil {
		return false, err
	}
	a.noteUnread(mounts, host.Mounts)
	inFlight := []string{}
	if a.journal != nil {
		for _, j := range a.journal.InFlight() {
			inFlight = append(inFlight, j.JobID)
		}
	}
	a.mu.Lock()
	skew, expires := a.skewMs, a.id.CertificateExpiresAt
	a.mu.Unlock()
	req := protocol.HeartbeatRequest{
		NodeID: st.NodeID, SentAt: stamp(a.now()), Host: host, Clusters: clusters,
		NodeCertificateExpiresAt: expires, ClockSkewMs: skew, InFlightJobs: inFlight,
		Agent: protocol.HeartbeatRequestAgent{QueueSize: 0, BufferedResults: int64(a.buffer.Len()), LastErrors: a.lastErrors()},
	}
	if fill && a.brokenErr() == nil && a.journal.Err() == nil {
		used, limit := a.journal.Fill()
		req.Agent.Journal = &protocol.HeartbeatRequestAgentJournal{UsedBytes: used, LimitBytes: limit}
	}
	var resp protocol.HeartbeatResponse
	post := func() error {
		return a.conn().Post(ctx, transport.EndpointHeartbeat, "HeartbeatRequest", req,
			"HeartbeatResponse", &resp, transport.MaxHeartbeatBytes)
	}
	err = post()
	var refusal *transport.ProtocolError
	if req.Agent.Journal != nil && errors.As(err, &refusal) && refusal.Code == "VALIDATION_FAILED" {
		req.Agent.Journal = nil
		err = post()
		refused = err == nil
	}
	if err != nil {
		return false, err
	}
	a.observeServerTime(resp.ServerTime)
	if resp.Instructions.RenewCertificate {
		a.mu.Lock()
		a.renew = true
		a.mu.Unlock()
	}
	return refused, nil
}

// claim long-polls for one job and returns its envelope as received.
func (a *Agent) claim(ctx context.Context) (canon.Object, error) {
	st := a.currentState()
	data, err := a.conn().PostRaw(ctx, transport.EndpointClaim, "ClaimRequest",
		protocol.ClaimRequest{NodeID: st.NodeID, WaitSeconds: int64(a.o.ClaimWait)}, "", transport.MaxRequestBytes)
	if err != nil {
		return nil, fmt.Errorf("claim: %w", err)
	}
	v, _ := canon.Parse(data)
	o, ok := v.(canon.Object)
	if !ok || len(o) != 1 {
		return nil, errors.New("claim: the response is not {job}")
	}
	job, present := o.Get("job")
	if !present {
		return nil, errors.New("claim: the response is not {job}")
	}
	switch j := job.(type) {
	case canon.Null:
		return nil, nil
	case canon.Object:
		return j, nil
	}
	return nil, errors.New("claim: job is neither null nor an object")
}

// trustedState are the verifier's inputs from the current state.
func (a *Agent) verifier() *verify.Verifier {
	highest := a.highestIssuedAt()
	a.mu.Lock()
	st, id := a.st, a.id
	a.mu.Unlock()
	broken := a.brokenErr()
	var j verify.Journal = brokenStore{broken}
	var n verify.Nonces = brokenStore{broken}
	if broken == nil {
		j, n = knownJobs{a}, a.nonces
	}
	return &verify.Verifier{
		InstallationID: st.InstallationID, NodeID: st.NodeID, Trusted: st.Trusted(),
		Clock: a.o.Clock, HighestIssuedAt: highest, Journal: j, Nonces: n,
		Capabilities: a.registry, Schema: a.o.Schema,
		Sealed:               sealedFields(a.o.Schema),
		NodeEncryptionSecret: state.Seed(id.NodeEncryptionSecret),
		Precondition: func(key string, args canon.Object) error {
			c, _ := a.registry.Get(key)
			return c.Precondition(args)
		},
	}
}

// brokenStore stands in for a journal or nonce cache that failed its check.
type brokenStore struct{ err error }

func (b brokenStore) Err() error      { return b.err }
func (brokenStore) Known(string) bool { return true }
func (brokenStore) Seen(string) bool  { return true }

// knownJobs is the journal as the verification pipeline reads it: a job is
// known when the journal has a record of it or the buffer holds a statement
// of it (stored before its first record, which a failed write or a crash
// cut off), so a job that has a statement never runs.
type knownJobs struct{ a *Agent }

func (k knownJobs) Err() error              { return k.a.journal.Err() }
func (k knownJobs) Known(jobID string) bool { return k.a.known(jobID) }

func (a *Agent) known(jobID string) bool {
	a.mu.Lock()
	uncertain := a.uncertain[jobID]
	a.mu.Unlock()
	// The journal is nil when it could not be opened (lost or damaged).
	return uncertain || (a.journal != nil && a.journal.Known(jobID)) || a.buffer.Holds(jobID)
}

// sealedFields reads the catalog's sealed fields from the schema document.
func sealedFields(v *schema.Validator) func(string) []verify.SealedField {
	return func(key string) []verify.SealedField {
		var out []verify.SealedField
		for _, f := range v.SealedFields(key) {
			out = append(out, verify.SealedField{Path: f[0], Field: f[1]})
		}
		return out
	}
}

// handle judges one delivered envelope. The node signs at most one statement
// per job id (protocol.md §4.2): the completion of a job it executed, or the
// rejection of a signed envelope it journaled as rejected or abandoned. That
// statement is stored once and never replaced; a re-delivery of a job the
// journal knows gets the stored statement again, if it is still pending, and
// nothing new. A delivery the node cannot attribute to the worker (its
// signature fails) or cannot record (journal_corrupt) gets a delivery
// rejection: signed, sent once, never stored, and by the protocol's rule no
// evidence about the job.
func (a *Agent) handle(ctx context.Context, envelope canon.Object) {
	d := a.verifier().Verify(envelope)
	argsHash, _ := envelope.Get("argsHash")
	hash, _ := argsHash.(canon.String)
	if d.JobID == "" {
		a.note(errors.New("dropped a job envelope without a readable job id"))
		return
	}
	broken := a.brokenErr()
	switch {
	case d.Signed && a.known(d.JobID):
		// A job the journal holds or may hold, or whose statement is in the
		// buffer, is answered by its stored statement only, also while the
		// journal is broken: an unstored rejection would be a second
		// statement (correction review, round 4).
		a.log.Warn("job delivered again", "jobId", d.JobID)
		a.note(fmt.Errorf("job %s delivered again; nothing new is signed", d.JobID))
		if a.buffer.Has(d.JobID) {
			a.deliver(ctx, d.JobID)
		}
	case !d.Signed, d.Reason == verify.JournalCorrupt, broken != nil:
		reason := d.Reason
		if reason == "" || (d.Signed && broken != nil) {
			reason = verify.JournalCorrupt
		}
		a.log.Warn("delivery rejected", "jobId", d.JobID, "reason", reason)
		a.note(fmt.Errorf("delivery of %s rejected: %s", d.JobID, reason))
		a.deliveryRejection(ctx, d.JobID, string(hash), reason)
	case a.known(d.JobID):
		a.log.Warn("job delivered again", "jobId", d.JobID, "state", a.journal.State(d.JobID))
		a.note(fmt.Errorf("job %s delivered again; nothing new is signed", d.JobID))
		if a.buffer.Has(d.JobID) {
			a.deliver(ctx, d.JobID)
		}
	case d.Reason != "":
		// The rejection is the job's one statement: stored, journaled
		// (stated), and only then the rejected record.
		a.log.Warn("job rejected", "jobId", d.JobID, "reason", d.Reason)
		data, _, err := a.build(d.JobID, string(hash), "rejected", d.Reason, nil, nil, nil)
		if err != nil {
			a.note(fmt.Errorf("rejection of %s: %v", d.JobID, err))
			a.deliveryRejection(ctx, d.JobID, string(hash), verify.JournalCorrupt)
			return
		}
		switch a.commit("", d.JobID, data, "rejected", func() error { return a.journal.Reject(d.JobID, d.Reason) }) {
		case closed:
			a.deliver(ctx, d.JobID)
		case notStored:
			// Nothing about the job is recorded: this delivery is answered,
			// never the job.
			a.deliveryRejection(ctx, d.JobID, string(hash), verify.JournalCorrupt)
		}
	default:
		a.execute(ctx, d.Job)
	}
}

// unstarted ends an accepted job that will never run: its one statement
// (rejected with reason) is stored and journaled, then the abandoned record.
// When that cannot be done the job stays open (never executed) and the next
// start settles it. The job is journaled, so nothing unstored is ever sent
// for it: that would be a second statement once mend or the next start gives the
// job its stored one (correction review, round 2).
func (a *Agent) unstarted(ctx context.Context, job *verify.Job, reason string) {
	data, _, err := a.build(job.JobID, job.ArgsHash, "rejected", reason, nil, nil, nil)
	if err != nil {
		a.log.Error("could not sign a job statement; the job stays open", "jobId", job.JobID, "error", err.Error())
		a.note(fmt.Errorf("rejection of %s: %v", job.JobID, err))
		return
	}
	if a.commit(job.Capability, job.JobID, data, "rejected", func() error { return a.journal.Abandon(job.JobID) }) == closed {
		a.report(ctx, job.JobID)
	}
}

func (a *Agent) execute(ctx context.Context, job *verify.Job) {
	if a.waitsForMend() {
		// A job that ran now could perhaps not state its outcome.
		a.deliveryRejection(ctx, job.JobID, job.ArgsHash, verify.JournalCorrupt)
		return
	}
	if err := a.journal.Accept(journal.Accepted{
		JobID: job.JobID, OperationID: job.OperationID, Capability: job.Capability, ArgsHash: job.ArgsHash,
		Nonce: job.Nonce, IssuedAt: stamp(job.IssuedAt), ExpiresAt: stamp(job.ExpiresAt),
	}); err != nil {
		a.note(err)
		if errors.Is(err, journal.ErrUncertain) {
			// The accepted record may be on disk: mend or the next start may know the
			// job and give it its one statement, so nothing is sent now, nor
			// for a re-delivery (correction review, rounds 3 and 4). It never
			// ran.
			a.log.Error("job not journaled for certain; nothing is stated now", "jobId", job.JobID, "error", err.Error())
			a.mu.Lock()
			if a.uncertain == nil {
				a.uncertain = map[string]bool{}
			}
			a.uncertain[job.JobID] = true
			a.unsettled = true
			a.mu.Unlock()
			return
		}
		// Not journaled (a full or already broken journal): this delivery is
		// answered, never the job.
		a.compactWhenFull(err)
		a.deliveryRejection(ctx, job.JobID, job.ArgsHash, verify.JournalCorrupt)
		return
	}
	if err := a.nonces.Record(job.Nonce, job.JobID); err != nil {
		a.note(fmt.Errorf("recording job %s: %v", job.JobID, err))
		a.unstarted(ctx, job, verify.JournalCorrupt)
		return
	}
	if err := a.raiseIssuedAt(job.IssuedAt); err != nil {
		a.note(fmt.Errorf("recording job %s: %v", job.JobID, err))
		a.unstarted(ctx, job, verify.JournalCorrupt)
		return
	}
	a.boundary(job.Capability, "accepted")
	if err := a.start(ctx, job); err != nil {
		// Never acknowledged: never executed. A re-delivery is a replay.
		a.note(err)
		a.unstarted(ctx, job, verify.StartUnacknowledged)
		return
	}
	if err := a.journal.Start(job.JobID); err != nil {
		// The journal cannot record the start, so nothing runs. The job is
		// journaled as accepted: its one statement (a rejection) is stored
		// before anything is sent, and mend or the next start settles it from those
		// bytes, never signing a second one (correction review of F7).
		a.note(err)
		a.unstarted(ctx, job, verify.JournalCorrupt)
		return
	}
	c, _ := a.registry.Get(job.Capability)
	run := a.newRun(ctx, job, c)
	run.Continues = a.journal.Began(job.OperationID)
	a.mu.Lock()
	installationID, secret := a.st.InstallationID, state.Seed(a.id.NodeEncryptionSecret)
	a.mu.Unlock()
	run.Open = func(field string, value canon.Value) ([]byte, bool) {
		return verify.OpenSealed(secret, installationID, job, field, value)
	}
	// A stop of the agent does not cut off a change it began on the host.
	wctx, release := a.untilFinished(ctx, job, run)
	defer release()
	pctx, stopProgress := context.WithCancel(wctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.progress(pctx, job, run)
	}()
	// The capability runs at most its run limit (contracts runSeconds): the
	// Control Plane counts on a job being over by then.
	limit, _ := a.o.Schema.Limits(job.Capability)
	if a.o.RunLimit > 0 {
		limit = a.o.RunLimit
	}
	if limit <= 0 {
		limit = defaultRunLimit
	}
	rctx, stopRun := context.WithTimeout(wctx, limit)
	result, err := c.Run(rctx, job, run)
	overran := errors.Is(rctx.Err(), context.DeadlineExceeded)
	cutOff := wctx.Err() != nil
	stopRun()
	stopProgress()
	<-done
	a.boundary(job.Capability, "executed")

	outcome, excerpt := "succeeded", (*string)(nil)
	switch {
	case errors.Is(err, ErrCanceled) && !run.EffectPassed():
		outcome = "canceled"
	case err != nil:
		outcome = "failed"
		msg := err.Error()
		if errors.Is(err, ErrCanceled) {
			msg = "stopped on a cancel request after the effect point: " + msg
		}
		if overran {
			// excerptCause (packages/nodes) recognizes this beginning; so with the schema text below.
			msg = "stopped at the job's run limit: " + msg
		} else if errors.Is(err, errStopped) || cutOff && !refused(err) {
			msg = "interrupted: the agent stopped: " + msg
		}
		msg = clean(msg, 32*1024)
		excerpt = &msg
	case a.o.Schema.ValidateResult(job.Capability, result) != nil:
		outcome = "failed"
		msg := "the capability produced a result outside its schema"
		excerpt, result = &msg, nil
	}
	if outcome != "succeeded" {
		result = nil
	}
	// The statement is stored and journaled (stated) before the completion
	// is: a crash or a failed write in between leaves a started job with its
	// statement, which mend or the next start completes from exactly that statement
	// and delivers (never interrupted, never signed again). Until then the
	// job stays in flight.
	data, stated, err := a.build(job.JobID, job.ArgsHash, outcome, "", result, run.Steps(), excerpt)
	if err != nil {
		a.log.Error("could not sign a job statement; the job stays open", "jobId", job.JobID, "error", err.Error())
		a.note(fmt.Errorf("statement of %s: %v", job.JobID, err))
		return
	}
	if a.commit(job.Capability, job.JobID, data, stated, func() error { return a.journal.Complete(job.JobID, stated) }) == closed {
		if ctx.Err() != nil {
			a.log.Info("the running job ended while the agent stops", "jobId", job.JobID, "outcome", stated)
		}
		a.report(ctx, job.JobID)
	}
}

// newRun is the execution context of a job that the agent runs until ctx ends.
func (a *Agent) newRun(ctx context.Context, job *verify.Job, c Capability) *Run {
	return &Run{effect: c.EffectStep(), now: a.now, onStep: func(index int, name, state string) error {
		return a.journal.Step(job.JobID, index, name, state)
	}, onEffect: func() { a.boundary(job.Capability, "effect") }, stopping: func() bool { return ctx.Err() != nil }}
}

// refused reports a failure with a reason of its own, which a stop of the
// agent at the same time did not cause. The Control Plane reads these reasons
// at the beginning of an excerpt (packages/nodes).
func refused(err error) bool {
	var refusal *helperproto.ErrorBody
	return errors.As(err, &refusal) || strings.HasPrefix(err.Error(), "precondition_failed") ||
		strings.HasPrefix(err.Error(), "start_refused (")
}

// report delivers the stored statement of the job that just ended. When the
// agent stops, before that or during it, the statement gets one short try of
// its own, so that nobody waits for the next start, which sends it otherwise.
func (a *Agent) report(ctx context.Context, jobID string) {
	if ctx.Err() == nil {
		a.deliver(ctx, jobID)
		if ctx.Err() == nil || !a.buffer.Has(jobID) {
			return
		}
	}
	last, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopDeliveryLimit)
	defer cancel()
	a.deliver(last, jobID)
}

// How long a stop of the agent waits for a job that began to change the host,
// for one that is cut off then and has to take its change back (UndoLimit),
// and for its report. Together they stay below TimeoutStopSec of the agent's
// unit (30 s), after which systemd kills the agent.
const (
	stopRunLimit      = 20 * time.Second
	UndoLimit         = 3 * time.Second
	stopDeliveryLimit = 5 * time.Second
)

// untilFinished is the context a job runs in. When ctx ends, because the agent
// is asked to stop, a job that has not touched the host ends at once and will
// not touch it. One that began its effect gets stopRunLimit to end: cut off
// halfway, a new setting would stand in the file without being in effect.
func (a *Agent) untilFinished(ctx context.Context, job *verify.Job, run *Run) (context.Context, func()) {
	limit := a.o.StopLimit
	if limit <= 0 {
		limit = stopRunLimit
	}
	wctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	stop := context.AfterFunc(ctx, func() {
		if run.halt() {
			cancel()
			return
		}
		a.log.Info("the agent stops once its running job ends", "jobId", job.JobID, "atMost", limit.String())
		select {
		case <-wctx.Done():
		case <-time.After(limit):
			cancel()
		}
	})
	return wctx, func() { stop(); cancel() }
}

// defaultRunLimit applies to a capability the schema gives no limit (never
// one of the catalog's).
const defaultRunLimit = 5 * time.Minute

func (a *Agent) raiseIssuedAt(issued time.Time) error {
	a.mu.Lock()
	st := *a.st
	a.mu.Unlock()
	if st.HighestIssuedAt != "" {
		if cur, err := time.Parse(time.RFC3339Nano, st.HighestIssuedAt); err == nil && !issued.After(cur) {
			return nil
		}
	}
	st.HighestIssuedAt = stamp(issued)
	return a.replaceState(&st)
}

// start acknowledges the start within the start deadline and the job's expiry.
func (a *Agent) start(ctx context.Context, job *verify.Job) error {
	deadline := a.now().Add(a.o.StartDeadline)
	if job.ExpiresAt.Before(deadline) {
		deadline = job.ExpiresAt
	}
	st := a.currentState()
	wait := 500 * time.Millisecond
	for {
		var resp protocol.JobStartResponse
		err := a.conn().Post(ctx, transport.JobEndpoint(job.JobID, "start"), "JobStartRequest",
			protocol.JobStartRequest{JobID: job.JobID, NodeID: st.NodeID, StartedAt: stamp(a.now())},
			"JobStartResponse", &resp, transport.MaxRequestBytes)
		if err == nil {
			return nil
		}
		var pe *transport.ProtocolError
		if errors.As(err, &pe) && !pe.Retryable {
			return fmt.Errorf("start %s refused: %w", job.JobID, err)
		}
		if !a.now().Add(wait).Before(deadline) {
			return fmt.Errorf("start %s not acknowledged: %w", job.JobID, err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		wait = min(wait*2, 10*time.Second)
	}
}

func (a *Agent) progress(ctx context.Context, job *verify.Job, run *Run) {
	t := time.NewTicker(a.o.ProgressInterval)
	defer t.Stop()
	st := a.currentState()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		var resp protocol.JobProgressResponse
		err := a.conn().Post(ctx, transport.JobEndpoint(job.JobID, "progress"), "JobProgressRequest",
			protocol.JobProgressRequest{JobID: job.JobID, NodeID: st.NodeID, SentAt: stamp(a.now()), Steps: lastSteps(run.Steps(), 64)},
			"JobProgressResponse", &resp, transport.MaxRequestBytes)
		if err != nil {
			if ctx.Err() == nil {
				a.note(err)
			}
			continue
		}
		if resp.CancelRequested {
			run.Cancel()
		}
	}
}

func lastSteps(steps []protocol.JobStep, n int) []protocol.JobStep {
	if len(steps) > n {
		return steps[len(steps)-n:]
	}
	return steps
}

// maxSteps is the contract's limit on a completion's steps; a longer run keeps
// its last steps (the journal holds all of them).
const maxSteps = 256

// build signs a completion (nr1) and returns it with the outcome it states.
// A completion that cannot be built as asked (a result that does not
// canonicalize) is built without result and excerpt instead, as failed,
// keeping its steps: the job still gets its statement, and the statement
// still says whether the effect point was passed.
func (a *Agent) build(jobID, argsHash, outcome, reason string, result canon.Object, steps []protocol.JobStep, excerpt *string) ([]byte, string, error) {
	data, err := a.sign(jobID, argsHash, outcome, reason, result, steps, excerpt)
	if err == nil || outcome == "rejected" {
		return data, outcome, err
	}
	a.note(fmt.Errorf("completion of %s: %v", jobID, err))
	msg := "the agent could not build this job's completion"
	data, err = a.sign(jobID, argsHash, "failed", "", nil, steps, &msg)
	return data, "failed", err
}

func (a *Agent) sign(jobID, argsHash, outcome, reason string, result canon.Object, steps []protocol.JobStep, excerpt *string) ([]byte, error) {
	st := a.currentState()
	a.mu.Lock()
	nskSeed := state.Seed(a.id.NodeSigningSeed)
	a.mu.Unlock()
	req := protocol.JobCompleteRequest{
		JobID: jobID, NodeID: st.NodeID, FinishedAt: stamp(a.now()), Outcome: outcome,
		Steps: lastSteps(steps, maxSteps), OutputExcerpt: excerpt, Result: json.RawMessage("null"),
	}
	if req.Steps == nil {
		req.Steps = []protocol.JobStep{}
	}
	if reason != "" {
		req.RejectionReason = &reason
	}
	if result != nil {
		raw, err := canon.Canonicalize(result)
		if err != nil {
			return nil, err
		}
		req.Result = raw
	}
	data, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	v, err := canon.Parse(data)
	if err != nil {
		return nil, err
	}
	signature, err := nodecrypto.SignResult(nskSeed, nodecrypto.ResultContext{
		InstallationID: st.InstallationID, NodeID: st.NodeID, JobID: jobID, ArgsHash: argsHash,
	}, nodecrypto.UnsignedCompletion(v.(canon.Object)))
	if err != nil {
		return nil, err
	}
	req.NodeSignature = protocol.JobCompleteRequestNodeSignature{Alg: "Ed25519", Value: signature}
	return json.Marshal(req)
}

// deliveryRejection answers a delivery once: signed, never stored, so it
// cannot replace a job's statement or fill the disk.
func (a *Agent) deliveryRejection(ctx context.Context, jobID, argsHash, reason string) {
	data, err := a.sign(jobID, argsHash, "rejected", reason, nil, nil, nil)
	if err != nil {
		a.note(err)
		return
	}
	var req protocol.JobCompleteRequest
	if err := json.Unmarshal(data, &req); err != nil {
		a.note(err)
		return
	}
	var resp protocol.JobCompleteResponse
	if err := a.conn().Post(ctx, transport.JobEndpoint(jobID, "complete"), "JobCompleteRequest", req,
		"JobCompleteResponse", &resp, transport.MaxRequestBytes); err != nil {
		a.note(fmt.Errorf("delivery rejection for %s: %v", jobID, err))
	}
}
