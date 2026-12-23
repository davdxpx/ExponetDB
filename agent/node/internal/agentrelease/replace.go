package agentrelease

import (
	"fmt"
	"sort"
)

// Reasons why the installed version is not replaced.
const (
	ReasonNotNewer     = "version_not_newer"
	ReasonLayout       = "layout_differs"
	ReasonProtocol     = "no_common_protocol"
	ReasonArchitecture = "architecture_missing"
	ReasonFormat       = "state_format_unreadable"
)

// Refusal says why a valid release does not replace the installed one.
type Refusal struct {
	Reason string
	Detail string
}

func (r *Refusal) Error() string { return "agent release refused: " + r.Reason + ": " + r.Detail }

// CheckReplace decides whether next may replace installed on this
// architecture, and installed may come back after next has run: only forward,
// the same layout, a common protocol major, and every persistent file one of
// them writes is readable by the other (ADR-0042 §6). A format the other does
// not name counts as unreadable: a new file takes two releases, the first
// only reads it. A file the installed version reads but does not write is the
// operator's: next must read every version of it that installed reads.
func CheckReplace(installed, next *Manifest, arch string) error {
	from, okFrom := parseVersion(installed.Version)
	to, okTo := parseVersion(next.Version)
	if !okFrom || !okTo || to.compare(from) <= 0 {
		return &Refusal{ReasonNotNewer, fmt.Sprintf("%s does not come after the installed %s", next.Version, installed.Version)}
	}
	if next.Layout != installed.Layout {
		return &Refusal{ReasonLayout, fmt.Sprintf("layout %d, installed is %d; this release is installed by hand", next.Layout, installed.Layout)}
	}
	if _, ok := next.Architectures[arch]; !ok {
		return &Refusal{ReasonArchitecture, "no package for linux-" + arch}
	}
	if !overlap(installed.ProtocolMajors, next.ProtocolMajors) {
		return &Refusal{ReasonProtocol, "both versions must speak one protocol major"}
	}
	if err := readable(next, installed); err != nil {
		return err
	}
	if err := readable(installed, next); err != nil {
		return err
	}
	for _, id := range formatIDs(installed) {
		f := installed.Formats[id]
		if len(f.Writes) == 0 && !contains(next.Formats[id].Reads, f.Reads) {
			return &Refusal{ReasonFormat, fmt.Sprintf("%s does not read every %s that %s reads", next.Version, id, installed.Version)}
		}
	}
	return nil
}

// Older reports whether version a comes before b; a text that is no version
// does not.
func Older(a, b string) bool {
	from, okFrom := parseVersion(a)
	to, okTo := parseVersion(b)
	return okFrom && okTo && from.compare(to) < 0
}

func formatIDs(m *Manifest) []string {
	ids := make([]string, 0, len(m.Formats))
	for id := range m.Formats {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// readable: every format version writer writes is one that reader reads.
func readable(writer, reader *Manifest) error {
	for _, id := range formatIDs(writer) {
		if !contains(reader.Formats[id].Reads, writer.Formats[id].Writes) {
			return &Refusal{ReasonFormat, fmt.Sprintf("%s does not read the %s that %s writes", reader.Version, id, writer.Version)}
		}
	}
	return nil
}

// contains: every element of some is in all.
func contains(all, some []int64) bool {
	for _, s := range some {
		if !overlap(all, []int64{s}) {
			return false
		}
	}
	return true
}

func overlap(a, b []int64) bool {
	for _, x := range a {
		for _, y := range b {
			if x == y {
				return true
			}
		}
	}
	return false
}
