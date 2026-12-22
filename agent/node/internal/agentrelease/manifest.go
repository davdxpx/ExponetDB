// Package agentrelease checks a release of the node agent before anything of
// it is used (ADR-0042 §2, §6): the signature of its manifest, the manifest
// itself, the archive against it, and whether the installed version may be
// replaced by it. It never writes, unpacks or runs anything.
package agentrelease

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"strings"

	"github.com/davdxpx/ExponetDB/agent/node/internal/canon"
)

// Schema is the manifest's schema and the prefix of what its signature covers.
const Schema = "exponetdb.agent-release/v1"

// Limits of a manifest and of what it may announce.
const (
	MaxManifestBytes = 64 * 1024
	maxFiles         = 64
	maxFormats       = 64
	maxVersions      = 16
	maxFileBytes     = 256 << 20
)

// ErrManifest: the manifest is not a valid one.
var ErrManifest = errors.New("agent release: invalid manifest")

// Format is what a version does with one persistent file format: the format
// versions it can read, and those it writes (none for a file it only reads).
type Format struct {
	Reads  []int64
	Writes []int64
}

// File is a file of an archive, relative to the archive's one directory.
type File struct {
	Path       string
	Size       int64
	SHA256     string // hex
	Executable bool
}

// Archive is the package for one architecture.
type Archive struct {
	Name   string
	Size   int64
	SHA256 string // hex
	Files  []File
}

// Manifest describes one release.
type Manifest struct {
	Version        string
	Commit         string
	Layout         int64
	ProtocolMajors []int64
	Formats        map[string]Format
	Architectures  map[string]Archive
}

var (
	commitRE   = regexp.MustCompile(`^[0-9a-f]{40}$`)
	digestRE   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	pathRE     = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]*(/[A-Za-z0-9_][A-Za-z0-9._-]*)*$`)
	formatIDRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)
)

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrManifest, fmt.Sprintf(format, args...))
}

// ArchiveName is the file name of the package for one architecture.
func ArchiveName(version, arch string) string {
	return "exponetdb-node-" + version + "-linux-" + arch + ".tar.gz"
}

// Programs are the paths of the agent and the root helper in an archive.
func Programs(version, arch string) [2]string {
	suffix := "-" + version + "-linux-" + arch
	return [2]string{"exponetdb-node" + suffix, "exponetdb-node-helper" + suffix}
}

// Encode returns the manifest's canonical JSON (RFC 8785), the exact bytes of
// the manifest file, after checking that Parse accepts them.
func (m *Manifest) Encode() ([]byte, error) {
	formats := canon.Object{}
	for id, f := range m.Formats {
		formats = append(formats, canon.Member{Name: id, Value: canon.Object{
			{Name: "reads", Value: integers(f.Reads)},
			{Name: "writes", Value: integers(f.Writes)},
		}})
	}
	archs := canon.Object{}
	for arch, a := range m.Architectures {
		files := canon.Array{}
		for _, f := range a.Files {
			files = append(files, canon.Object{
				{Name: "executable", Value: canon.Bool(f.Executable)},
				{Name: "path", Value: canon.String(f.Path)},
				{Name: "sha256", Value: canon.String(f.SHA256)},
				{Name: "size", Value: canon.Number(f.Size)},
			})
		}
		archs = append(archs, canon.Member{Name: arch, Value: canon.Object{
			{Name: "files", Value: files},
			{Name: "name", Value: canon.String(a.Name)},
			{Name: "sha256", Value: canon.String(a.SHA256)},
			{Name: "size", Value: canon.Number(a.Size)},
		}})
	}
	data, err := canon.Canonicalize(canon.Object{
		{Name: "architectures", Value: archs},
		{Name: "commit", Value: canon.String(m.Commit)},
		{Name: "formats", Value: formats},
		{Name: "layout", Value: canon.Number(m.Layout)},
		{Name: "protocolMajors", Value: integers(m.ProtocolMajors)},
		{Name: "schema", Value: canon.String(Schema)},
		{Name: "version", Value: canon.String(m.Version)},
	})
	if err != nil {
		return nil, err
	}
	if _, err := Parse(data); err != nil {
		return nil, err
	}
	return data, nil
}

func integers(list []int64) canon.Array {
	out := canon.Array{}
	for _, n := range list {
		out = append(out, canon.Number(n))
	}
	return out
}

// Parse reads a manifest strictly: canonical JSON, exactly the known members,
// every value in its range. It says nothing about who wrote it (Verify).
func Parse(data []byte) (*Manifest, error) {
	if len(data) > MaxManifestBytes {
		return nil, invalid("larger than %d bytes", MaxManifestBytes)
	}
	value, err := canon.Parse(data)
	if err != nil {
		return nil, invalid("%v", err)
	}
	if again, err := canon.Canonicalize(value); err != nil || !bytes.Equal(again, data) {
		return nil, invalid("not canonical JSON")
	}
	top, err := members(value, "the manifest", "architectures", "commit", "formats", "layout",
		"protocolMajors", "schema", "version")
	if err != nil {
		return nil, err
	}
	if s, _ := top["schema"].(canon.String); s != Schema {
		return nil, invalid("the schema is not %s", Schema)
	}
	m := &Manifest{Formats: map[string]Format{}, Architectures: map[string]Archive{}}
	version, _ := top["version"].(canon.String)
	m.Version = string(version)
	if _, ok := parseVersion(m.Version); !ok {
		return nil, invalid("the version is not a semantic version without build metadata")
	}
	commit, _ := top["commit"].(canon.String)
	m.Commit = string(commit)
	if !commitRE.MatchString(m.Commit) {
		return nil, invalid("the commit is not a full commit id")
	}
	var ok bool
	if m.Layout, ok = integer(top["layout"], 1, math.MaxInt32); !ok {
		return nil, invalid("the layout is not a positive integer")
	}
	if m.ProtocolMajors, ok = versions(top["protocolMajors"]); !ok || len(m.ProtocolMajors) == 0 {
		return nil, invalid("the protocol majors are not ascending positive integers")
	}
	formats, isObject := top["formats"].(canon.Object)
	if !isObject || len(formats) == 0 || len(formats) > maxFormats {
		return nil, invalid("the formats are not an object of 1 to %d members", maxFormats)
	}
	for _, member := range formats {
		f, err := parseFormat(member)
		if err != nil {
			return nil, err
		}
		m.Formats[member.Name] = f
	}
	archs, isObject := top["architectures"].(canon.Object)
	if !isObject || len(archs) == 0 {
		return nil, invalid("there is no architecture")
	}
	for _, member := range archs {
		if member.Name != "amd64" && member.Name != "arm64" {
			return nil, invalid("unknown architecture")
		}
		a, err := parseArchive(member, m.Version)
		if err != nil {
			return nil, err
		}
		m.Architectures[member.Name] = a
	}
	return m, nil
}

func parseFormat(member canon.Member) (Format, error) {
	if !formatIDRE.MatchString(member.Name) {
		return Format{}, invalid("a format has no valid id")
	}
	o, err := members(member.Value, "format "+member.Name, "reads", "writes")
	if err != nil {
		return Format{}, err
	}
	reads, readsOK := versions(o["reads"])
	writes, writesOK := versions(o["writes"])
	if !readsOK || !writesOK || len(reads) == 0 {
		return Format{}, invalid("format %s does not name its versions", member.Name)
	}
	if !contains(reads, writes) {
		return Format{}, invalid("format %s is written in a version it does not read", member.Name)
	}
	return Format{Reads: reads, Writes: writes}, nil
}

func parseArchive(member canon.Member, version string) (Archive, error) {
	arch := member.Name
	o, err := members(member.Value, "architecture "+arch, "files", "name", "sha256", "size")
	if err != nil {
		return Archive{}, err
	}
	name, _ := o["name"].(canon.String)
	if string(name) != ArchiveName(version, arch) {
		return Archive{}, invalid("the archive for %s is not %s", arch, ArchiveName(version, arch))
	}
	a := Archive{Name: string(name)}
	if a.SHA256, a.Size, err = content(o, a.Name); err != nil {
		return Archive{}, err
	}
	list, isArray := o["files"].(canon.Array)
	if !isArray || len(list) == 0 || len(list) > maxFiles {
		return Archive{}, invalid("the archive for %s does not list 1 to %d files", arch, maxFiles)
	}
	programs := Programs(version, arch)
	found, last, seen := 0, "", map[string]bool{}
	for _, v := range list {
		fo, err := members(v, "a file for "+arch, "executable", "path", "sha256", "size")
		if err != nil {
			return Archive{}, err
		}
		path, _ := fo["path"].(canon.String)
		f := File{Path: string(path)}
		if len(f.Path) > 200 || !pathRE.MatchString(f.Path) {
			return Archive{}, invalid("a file for %s has no plain relative path", arch)
		}
		if f.Path <= last {
			return Archive{}, invalid("the files for %s are not sorted, or one is listed twice", arch)
		}
		for i, c := range f.Path {
			if c == '/' && seen[f.Path[:i]] {
				return Archive{}, invalid("a file for %s is also a directory", arch)
			}
		}
		last, seen[f.Path] = f.Path, true
		if f.SHA256, f.Size, err = content(fo, f.Path); err != nil {
			return Archive{}, err
		}
		executable, isBool := fo["executable"].(canon.Bool)
		f.Executable = bool(executable)
		isProgram := f.Path == programs[0] || f.Path == programs[1]
		if !isBool || f.Executable != isProgram {
			return Archive{}, invalid("exactly the two programs are executable, not %s", f.Path)
		}
		if isProgram {
			found++
		}
		a.Files = append(a.Files, f)
	}
	if found != len(programs) {
		return Archive{}, invalid("the archive for %s lacks a program", arch)
	}
	return a, nil
}

func content(o map[string]canon.Value, what string) (digest string, size int64, err error) {
	d, _ := o["sha256"].(canon.String)
	size, ok := integer(o["size"], 0, maxFileBytes)
	if !ok || !digestRE.MatchString(string(d)) {
		return "", 0, invalid("%s has no valid size and SHA-256", what)
	}
	return string(d), size, nil
}

// members returns the members of an object that has exactly these names.
func members(v canon.Value, what string, names ...string) (map[string]canon.Value, error) {
	o, isObject := v.(canon.Object)
	if !isObject || len(o) != len(names) {
		return nil, invalid("%s does not have exactly the members %s", what, strings.Join(names, ", "))
	}
	out := make(map[string]canon.Value, len(names))
	for _, name := range names {
		value, ok := o.Get(name)
		if !ok {
			return nil, invalid("%s does not have exactly the members %s", what, strings.Join(names, ", "))
		}
		out[name] = value
	}
	return out, nil
}

func integer(v canon.Value, low, high int64) (int64, bool) {
	n, isNumber := v.(canon.Number)
	f := float64(n)
	if !isNumber || f != math.Trunc(f) || f < float64(low) || f > float64(high) {
		return 0, false
	}
	return int64(f), true
}

// versions reads a list of strictly ascending positive integers.
func versions(v canon.Value) ([]int64, bool) {
	list, isArray := v.(canon.Array)
	if !isArray || len(list) > maxVersions {
		return nil, false
	}
	out := make([]int64, 0, len(list))
	for _, item := range list {
		n, ok := integer(item, 1, math.MaxInt32)
		if !ok || (len(out) > 0 && n <= out[len(out)-1]) {
			return nil, false
		}
		out = append(out, n)
	}
	return out, true
}

// VerifyArchive reads r to its end and compares it with the archive the
// manifest names; nothing of an archive is unpacked before this.
func (a Archive) VerifyArchive(r io.Reader) error {
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(r, a.Size+1))
	if err != nil {
		return err
	}
	if n != a.Size || hex.EncodeToString(h.Sum(nil)) != a.SHA256 {
		return fmt.Errorf("agent release: %s is not the archive the manifest names", a.Name)
	}
	return nil
}
