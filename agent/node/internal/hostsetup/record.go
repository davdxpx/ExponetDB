package hostsetup

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
	"github.com/davdxpx/ExponetDB/agent/node/internal/fsutil"
	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

// RecordSchema is the version of the record. A reader refuses a member it does
// not know: a removal that overlooked one would leave something behind.
//
// Only a person's commands write and read this file, never the agent, the
// helper's service or an update, so it is no format of ADR-0042 §6.
const RecordSchema = "exponetdb.node-setup/v1"

// Record says what a setup added to the host. Each entry is written right
// before its change, when the thing was found missing: the record may name
// something that was not added after all, never hide something that was. So
// a removal has to look at the thing itself, too.
type Record struct {
	Schema string `json:"schema"`
	// ID marks what has room for a mark (the database role's comment).
	ID        string `json:"id"`
	Version   string `json:"version"`
	StartedAt string `json:"startedAt"`
	// CompletedAt is empty until the agent reached ExponetDB.
	CompletedAt string `json:"completedAt"`
	// User: the operating system user was not there. UID is known once it is.
	User bool `json:"user"`
	UID  int  `json:"uid"`
	// GroupThere: a group of the user's name was there before the user.
	GroupThere bool `json:"groupThere,omitempty"`
	// ConfigDirectory: /etc/exponetdb-node was not there.
	ConfigDirectory bool `json:"configDirectory"`
	// Files maps every copied or written file to the SHA-256 of each content
	// the setup gave it; a file with another content was changed since.
	Files    map[string][]string `json:"files"`
	Clusters []RecordCluster     `json:"clusters"`
	// Node is what the token names; nothing of it is secret.
	Node RecordNode `json:"node"`
	// Removal is set once the agent is stopped for good and no job of it is
	// open: from then on only the removal goes on.
	Removal *RecordRemoval `json:"removal,omitempty"`
}

// RecordRemoval is what a removal has to know when it is repeated.
type RecordRemoval struct {
	StartedAt string `json:"startedAt"`
	// NodeID is the node at ExponetDB, whose last trace here the removal
	// deletes.
	NodeID string `json:"nodeId"`
}

// RecordCluster is what a setup added to one PostgreSQL cluster.
type RecordCluster struct {
	LocalName string `json:"localName"`
	HbaFile   string `json:"hbaFile"`
	IdentFile string `json:"identFile"`
	// HbaLine, IdentLine and Role: it was not there, and the setup added it.
	HbaLine   bool `json:"hbaLine"`
	IdentLine bool `json:"identLine"`
	Role      bool `json:"role"`
}

// RecordNode is the public part of the enrollment token.
type RecordNode struct {
	InstallationID string   `json:"installationId"`
	ServerID       string   `json:"serverId"`
	Gateway        string   `json:"gateway"`
	JobKeys        []string `json:"jobKeys"`
}

var recordIDRE = regexp.MustCompile(`^[0-9a-f]{32}$`)

func newRecordID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (r *Record) check() error {
	if r.Schema != RecordSchema || !recordIDRE.MatchString(r.ID) || len(r.Clusters) == 0 ||
		!nodecrypto.IsID("ins", r.Node.InstallationID) || !nodecrypto.IsID("srv", r.Node.ServerID) || len(r.Node.JobKeys) == 0 {
		return errors.New("a member is missing or invalid")
	}
	for path := range r.Files {
		if _, known := packagedFiles[path]; !known && path != configPath {
			return fmt.Errorf("%q is no file of a setup", path)
		}
	}
	for _, c := range r.Clusters {
		for _, path := range []string{c.HbaFile, c.IdentFile} {
			if !below(path, postgresConfig) {
				return fmt.Errorf("%q is no file of a PostgreSQL cluster", path)
			}
		}
	}
	return nil
}

func (r *Record) cluster(localName string) *RecordCluster {
	for i := range r.Clusters {
		if r.Clusters[i].LocalName == localName {
			return &r.Clusters[i]
		}
	}
	return nil
}

// checkRecordDirectory refuses a directory somebody else than root can write.
func (h *Host) checkRecordDirectory() error {
	return fsutil.CheckOwnedPrivate(h.path(recordDirectory), fsutil.Owner{UID: h.OwnerUID})
}

// LoadRecord reads the record; nil when this host has none.
func (h *Host) LoadRecord() (*Record, error) {
	if there, err := h.exists(recordPath); err != nil || !there {
		return nil, err
	}
	fail := func(err error) (*Record, error) {
		return nil, fmt.Errorf("the record of the setup, %s, cannot be trusted: %w", recordPath, err)
	}
	if err := h.checkRecordDirectory(); err != nil {
		return fail(err)
	}
	if err := fsutil.CheckOwnedPrivate(h.path(recordPath), fsutil.Owner{UID: h.OwnerUID}); err != nil {
		return fail(err)
	}
	data, err := fsutil.ReadLimited(h.path(recordPath), 256*1024)
	if err != nil {
		return fail(err)
	}
	// Also refuses duplicate members.
	if _, err := canon.Parse(data); err != nil {
		return fail(err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var r Record
	if err := dec.Decode(&r); err != nil {
		return fail(err)
	}
	if err := r.check(); err != nil {
		return fail(err)
	}
	return &r, nil
}

// saveRecord writes the record durably.
func (h *Host) saveRecord(r *Record) error {
	if err := r.check(); err != nil {
		return fmt.Errorf("the record of the setup: %w", err)
	}
	dir := h.path(recordDirectory)
	if err := os.Mkdir(dir, 0o700); err == nil {
		if err := fsutil.SyncDir(filepath.Dir(dir)); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrExist) {
		return err
	}
	if err := h.checkRecordDirectory(); err != nil {
		return err
	}
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return fsutil.WriteAtomic(h.path(recordPath), append(data, '\n'), 0o600)
}
