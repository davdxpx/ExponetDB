package agentrelease

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davdxpx/ExponetDB/agent/node/internal/nodecrypto"
)

type goldenFile struct {
	Contract      string `json:"contract"`
	Specification string `json:"specification"`
	Notes         string `json:"notes"`
	TrustedKeys   []struct {
		KeyID     string `json:"keyId"`
		PublicKey string `json:"publicKey"`
	} `json:"trustedKeys"`
	Vectors []struct {
		ID             string `json:"id"`
		Description    string `json:"description"`
		Manifest       string `json:"manifest"`
		ManifestSHA256 string `json:"manifestSha256"`
		SeedHex        string `json:"seedHex"`
		KeyID          string `json:"keyId"`
		Signature      string `json:"signature"`
		SignatureValid bool   `json:"signatureValid"`
		Accepted       bool   `json:"accepted"`
	} `json:"vectors"`
}

func golden(t *testing.T) (goldenFile, []Key) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tooling", "golden", "agent-release.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file goldenFile
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&file); err != nil {
		t.Fatal(err)
	}
	var keys []Key
	for _, k := range file.TrustedKeys {
		raw, ok := nodecrypto.FromB64UOf(k.PublicKey, 32)
		if !ok || nodecrypto.KeyFingerprint(raw) != k.KeyID {
			t.Fatalf("golden key %s", k.KeyID)
		}
		keys = append(keys, Key{ID: k.KeyID, PublicKey: raw})
	}
	return file, keys
}

func signatureFile(keyID, signature string) []byte {
	data, _ := json.Marshal(map[string]string{"schema": SignatureSchema, "keyId": keyID, "signature": signature})
	return data
}

func TestGoldenAgentRelease(t *testing.T) {
	file, keys := golden(t)
	if len(file.Vectors) < 13 {
		t.Fatalf("%d vectors", len(file.Vectors))
	}
	for _, v := range file.Vectors {
		t.Run(v.ID, func(t *testing.T) {
			sum := sha256.Sum256([]byte(v.Manifest))
			if hex.EncodeToString(sum[:]) != v.ManifestSHA256 {
				t.Fatal("the vector's own digest")
			}
			m, err := Verify([]byte(v.Manifest), signatureFile(v.KeyID, v.Signature), keys)
			switch {
			case v.Accepted:
				if err != nil {
					t.Fatalf("%s: %v", v.Description, err)
				}
				again, err := m.Encode()
				if err != nil || string(again) != v.Manifest {
					t.Fatalf("Encode does not give the same bytes: %v", err)
				}
			case v.SignatureValid:
				if !errors.Is(err, ErrManifest) {
					t.Fatalf("%s: %v, want an invalid manifest", v.Description, err)
				}
			default:
				if !errors.Is(err, ErrSignature) {
					t.Fatalf("%s: %v, want an invalid signature", v.Description, err)
				}
			}
		})
	}
}

func TestVerifyRefusesDamagedSignatureFiles(t *testing.T) {
	file, keys := golden(t)
	v := file.Vectors[0]
	manifest := []byte(v.Manifest)
	good := string(signatureFile(v.KeyID, v.Signature))
	for name, sig := range map[string]string{
		"empty":            "",
		"other schema":     strings.Replace(good, "signature/v1", "signature/v2", 1),
		"more members":     strings.Replace(good, "{", `{"alg":"none",`, 1),
		"duplicate member": strings.Replace(good, "{", `{"keyId":"x",`, 1),
		"short signature":  string(signatureFile(v.KeyID, v.Signature[:80])),
		"padding":          string(signatureFile(v.KeyID, v.Signature+"==")),
		"too large":        good + strings.Repeat(" ", MaxSignatureBytes),
	} {
		if _, err := Verify(manifest, []byte(sig), keys); !errors.Is(err, ErrSignature) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := Verify(manifest, []byte(good), nil); !errors.Is(err, ErrSignature) {
		t.Errorf("without a trusted key: %v", err)
	}
	if MaxManifestBytes != 64*1024 { // protocol.md §7.7
		t.Errorf("%d bytes", MaxManifestBytes)
	}
	if _, err := Verify(make([]byte, MaxManifestBytes+1), []byte(good), keys); !errors.Is(err, ErrSignature) {
		t.Errorf("a manifest that is too large: %v", err)
	}
}

func TestBuiltInKeysAreValid(t *testing.T) {
	if _, err := Keys(); err != nil {
		t.Fatal(err)
	}
}

func TestParseKeys(t *testing.T) {
	file, _ := golden(t)
	key := func(i int) string {
		k := file.TrustedKeys[i]
		return `{"keyId":"` + k.KeyID + `","use":"release","publicKey":"` + k.PublicKey + `"}`
	}
	doc := func(keys ...string) []byte {
		return []byte(`{"schema":"` + KeysSchema + `","keys":[` + strings.Join(keys, ",") + `]}`)
	}
	if keys, err := parseKeys(doc(key(0), key(1))); err != nil || len(keys) != 2 {
		t.Fatalf("%d keys, %v", len(keys), err)
	}
	for name, data := range map[string][]byte{
		"the same key twice":        doc(key(0), key(0)),
		"three keys":                doc(key(0), key(1), key(0)),
		"id of another key":         doc(strings.Replace(key(0), file.TrustedKeys[0].KeyID, file.TrustedKeys[1].KeyID, 1)),
		"no key list":               []byte(`{"schema":"` + KeysSchema + `","keys":null}`),
		"other schema":              bytes.Replace(doc(), []byte("/v1"), []byte("/v2"), 1),
		"a private key beside them": doc(strings.Replace(key(0), "{", `{"privateKey":"x",`, 1)),
	} {
		if _, err := parseKeys(data); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

// sample is a valid manifest that a test changes.
func sample(version string) *Manifest {
	digest := strings.Repeat("ab", 32)
	archs := map[string]Archive{}
	for _, arch := range []string{"amd64", "arm64"} {
		p := Programs(version, arch)
		archs[arch] = Archive{Name: ArchiveName(version, arch), Size: 10, SHA256: digest, Files: []File{
			{Path: "doc/LICENSE", Size: 1, SHA256: digest},
			{Path: p[0], Size: 1, SHA256: digest, Executable: true},
			{Path: p[1], Size: 1, SHA256: digest, Executable: true},
		}}
		if p[1] < p[0] {
			f := archs[arch].Files
			f[1], f[2] = f[2], f[1]
		}
	}
	return &Manifest{Version: version, Commit: strings.Repeat("0a", 20), Layout: 2, ProtocolMajors: []int64{1},
		Formats:       map[string]Format{"journal": {Reads: []int64{1, 2}, Writes: []int64{2}}},
		Architectures: archs}
}

func TestEncodeRefusesInvalidManifests(t *testing.T) {
	if _, err := sample("1.2.3").Encode(); err != nil {
		t.Fatal(err)
	}
	edit := func(f func(*Archive)) func(*Manifest) {
		return func(m *Manifest) {
			a := m.Architectures["amd64"]
			f(&a)
			m.Architectures["amd64"] = a
		}
	}
	for name, change := range map[string]func(*Manifest){
		"build metadata":          func(m *Manifest) { m.Version = "1.2.3+x" },
		"short commit":            func(m *Manifest) { m.Commit = "0a0a" },
		"no layout":               func(m *Manifest) { m.Layout = 0 },
		"no protocol":             func(m *Manifest) { m.ProtocolMajors = nil },
		"unsorted protocols":      func(m *Manifest) { m.ProtocolMajors = []int64{2, 1} },
		"no formats":              func(m *Manifest) { m.Formats = nil },
		"written but not read":    func(m *Manifest) { m.Formats["journal"] = Format{Reads: []int64{1}, Writes: []int64{2}} },
		"unknown architecture":    func(m *Manifest) { m.Architectures["riscv64"] = m.Architectures["amd64"] },
		"no architecture":         func(m *Manifest) { m.Architectures = nil },
		"negative size":           edit(func(a *Archive) { a.Size = -1 }),
		"upper case digest":       edit(func(a *Archive) { a.SHA256 = strings.ToUpper(a.SHA256) }),
		"archive of another arch": edit(func(a *Archive) { a.Name = ArchiveName("1.2.3", "arm64") }),
		"absolute path":           edit(func(a *Archive) { a.Files[0].Path = "/etc/passwd" }),
		"parent path":             edit(func(a *Archive) { a.Files[0].Path = "doc/../../x" }),
		"hidden file":             edit(func(a *Archive) { a.Files[0].Path = "doc/.x" }),
		"executable document":     edit(func(a *Archive) { a.Files[0].Executable = true }),
		"program not executable":  edit(func(a *Archive) { a.Files[1].Executable = false }),
		"program missing":         edit(func(a *Archive) { a.Files = a.Files[:2] }),
		"listed twice":            edit(func(a *Archive) { a.Files = append([]File{a.Files[0]}, a.Files...) }),
		"file and directory": edit(func(a *Archive) {
			d := a.Files[0]
			x, y, z := d, d, d
			x.Path, y.Path, z.Path = "a", "a.b", "a/b"
			a.Files = append([]File{x, y, z}, a.Files...)
		}),
	} {
		m := sample("1.2.3")
		change(m)
		if _, err := m.Encode(); !errors.Is(err, ErrManifest) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestCheckReplace(t *testing.T) {
	journal := func(reads, writes []int64) func(*Manifest) {
		return func(m *Manifest) { m.Formats["journal"] = Format{Reads: reads, Writes: writes} }
	}
	config := func(reads ...int64) func(*Manifest) {
		return func(m *Manifest) { m.Formats["config"] = Format{Reads: reads} }
	}
	none := func(*Manifest) {}
	for _, c := range []struct {
		name, from, to  string
		installed, next func(*Manifest)
		want            string
	}{
		{"a newer version", "1.2.3", "1.2.4", none, none, ""},
		{"the release after its candidate", "1.3.0-rc.2", "1.3.0", none, none, ""},
		{"the same version", "1.2.3", "1.2.3", none, none, ReasonNotNewer},
		{"an older version", "1.10.0", "1.9.9", none, none, ReasonNotNewer},
		{"a candidate of the installed version", "1.3.0", "1.3.0-rc.9", none, none, ReasonNotNewer},
		{"another layout", "1.2.3", "1.2.4", none, func(m *Manifest) { m.Layout = 3 }, ReasonLayout},
		{"no common protocol", "1.2.3", "1.2.4", none, func(m *Manifest) { m.ProtocolMajors = []int64{2} }, ReasonProtocol},
		{"a second protocol", "1.2.3", "1.2.4", none, func(m *Manifest) { m.ProtocolMajors = []int64{1, 2} }, ""},
		{"no package for this host", "1.2.3", "1.2.4", none, func(m *Manifest) { delete(m.Architectures, "amd64") }, ReasonArchitecture},
		{"it reads the next format", "1.2.3", "1.2.4", none, journal([]int64{1, 2, 3}, []int64{2}), ""},
		{"it writes a format the installed one reads", "1.2.3", "1.2.4", journal([]int64{2, 3}, []int64{2}), journal([]int64{2, 3}, []int64{3}), ""},
		{"it writes a format the installed one cannot read", "1.2.3", "1.2.4", none, journal([]int64{1, 2, 3}, []int64{3}), ReasonFormat},
		{"it cannot read what is on the disk", "1.2.3", "1.2.4", none, journal([]int64{3}, []int64{3}), ReasonFormat},
		{"a new file the installed one does not know", "1.2.3", "1.2.4", none, func(m *Manifest) { m.Formats["record"] = Format{Reads: []int64{1}, Writes: []int64{1}} }, ReasonFormat},
		{"a new file it only reads", "1.2.3", "1.2.4", none, func(m *Manifest) { m.Formats["record"] = Format{Reads: []int64{1}} }, ""},
		{"it reads the operator's file in a further format", "1.2.3", "1.2.4", config(1), config(1, 2), ""},
		{"it no longer reads the operator's file", "1.2.3", "1.2.4", config(1, 2), config(2), ReasonFormat},
		{"it forgets the operator's file", "1.2.3", "1.2.4", config(1), none, ReasonFormat},
	} {
		installed, next := sample(c.from), sample(c.to)
		c.installed(installed)
		c.next(next)
		err := CheckReplace(installed, next, "amd64")
		var refusal *Refusal
		got := ""
		if errors.As(err, &refusal) {
			got = refusal.Reason
		} else if err != nil {
			t.Errorf("%s: %v", c.name, err)
		}
		if got != c.want {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.want)
		}
	}
}

// The order of SemVer 2.0.0 §11, its own example included.
func TestVersionOrder(t *testing.T) {
	ordered := []string{"0.8.1-rc.1", "0.8.1", "0.8.2", "0.10.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta",
		"1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "2.0.0", "10.0.0"}
	for i, a := range ordered {
		for j, b := range ordered {
			v, okV := parseVersion(a)
			w, okW := parseVersion(b)
			if c := v.compare(w); !okV || !okW || (c < 0) != (i < j) || (c > 0) != (i > j) {
				t.Errorf("%s and %s: %d", a, b, c)
			}
		}
	}
	for _, bad := range []string{"", "1.2", "v1.2.3", "01.2.3", "1.2.3-", "1.2.3-01", "1.2.3-a..b", "1.2.3+b", "1.2.3\n", "1.2.3-ä"} {
		if _, ok := parseVersion(bad); ok {
			t.Errorf("%q was accepted", bad)
		}
	}
}

func TestVerifyArchive(t *testing.T) {
	content := "archive"
	sum := sha256.Sum256([]byte(content))
	a := Archive{Name: "x", Size: int64(len(content)), SHA256: hex.EncodeToString(sum[:])}
	if err := a.VerifyArchive(strings.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	for _, other := range []string{"", "archiv", "archivE", "archive+"} {
		if err := a.VerifyArchive(strings.NewReader(other)); err == nil {
			t.Errorf("%q was accepted", other)
		}
	}
}

func FuzzParse(f *testing.F) {
	data, err := sample("1.2.3").Encode()
	if err != nil {
		f.Fatal(err)
	}
	f.Add(data)
	f.Fuzz(func(t *testing.T, data []byte) {
		m, err := Parse(data)
		if err != nil {
			return
		}
		if again, err := m.Encode(); err != nil || !bytes.Equal(again, data) {
			t.Fatalf("an accepted manifest does not encode to itself: %v", err)
		}
	})
}
