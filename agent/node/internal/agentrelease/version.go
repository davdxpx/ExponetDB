package agentrelease

import (
	"regexp"
	"strings"
)

// semanticVersion is a Semantic Versioning 2.0.0 version without build
// metadata: two releases never differ only in something that has no order.
type semanticVersion struct {
	core       [3]string
	prerelease []string
}

var (
	versionRE = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-([0-9A-Za-z.-]{1,64}))?$`)
	digitsRE  = regexp.MustCompile(`^[0-9]+$`)
)

// ValidVersion reports whether text is a version a release can have.
func ValidVersion(text string) bool {
	_, ok := parseVersion(text)
	return ok
}

func parseVersion(text string) (semanticVersion, bool) {
	m := versionRE.FindStringSubmatch(text)
	if m == nil {
		return semanticVersion{}, false
	}
	v := semanticVersion{core: [3]string{m[1], m[2], m[3]}}
	if m[4] != "" {
		v.prerelease = strings.Split(m[4], ".")
		for _, id := range v.prerelease {
			if id == "" || (digitsRE.MatchString(id) && len(id) > 1 && id[0] == '0') {
				return semanticVersion{}, false
			}
		}
	}
	return v, true
}

// compareNumbers compares decimal numbers without leading zeros.
func compareNumbers(a, b string) int {
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

// compare orders two versions as SemVer 2.0.0 §11 does.
func (v semanticVersion) compare(w semanticVersion) int {
	for i := range v.core {
		if c := compareNumbers(v.core[i], w.core[i]); c != 0 {
			return c
		}
	}
	switch {
	case len(v.prerelease) == 0 && len(w.prerelease) == 0:
		return 0
	case len(v.prerelease) == 0:
		return 1
	case len(w.prerelease) == 0:
		return -1
	}
	for i := 0; i < len(v.prerelease) && i < len(w.prerelease); i++ {
		a, b := v.prerelease[i], w.prerelease[i]
		aNumber, bNumber := digitsRE.MatchString(a), digitsRE.MatchString(b)
		c := 0
		switch {
		case aNumber && bNumber:
			c = compareNumbers(a, b)
		case aNumber:
			c = -1
		case bNumber:
			c = 1
		default:
			c = strings.Compare(a, b)
		}
		if c != 0 {
			return c
		}
	}
	return len(v.prerelease) - len(w.prerelease)
}
