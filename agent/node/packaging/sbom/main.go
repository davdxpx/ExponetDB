// Command sbom writes the bill of materials of one node agent release as a
// CycloneDX 1.6 JSON document: every shipped file with its SHA-256, and what
// the binaries were built from, read back from the binaries themselves
// (debug/buildinfo), not from go.mod. The output depends only on its inputs,
// so two builds of one commit give the same document.
//
// Build tool of packaging/build.sh; never shipped, never run on a host.
package main

import (
	"crypto/sha256"
	"debug/buildinfo"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type hash struct {
	Alg     string `json:"alg"`
	Content string `json:"content"`
}

type licenseName struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name,omitempty"`
}

type license struct {
	License licenseName `json:"license"`
}

type property struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type component struct {
	Type       string     `json:"type"`
	BOMRef     string     `json:"bom-ref"`
	Name       string     `json:"name"`
	Version    string     `json:"version,omitempty"`
	Hashes     []hash     `json:"hashes,omitempty"`
	Licenses   []license  `json:"licenses,omitempty"`
	PURL       string     `json:"purl,omitempty"`
	Properties []property `json:"properties,omitempty"`
}

type dependency struct {
	Ref       string   `json:"ref"`
	DependsOn []string `json:"dependsOn"`
}

type metadata struct {
	Timestamp string    `json:"timestamp"`
	Component component `json:"component"`
}

type document struct {
	BOMFormat    string       `json:"bomFormat"`
	SpecVersion  string       `json:"specVersion"`
	SerialNumber string       `json:"serialNumber"`
	Version      int          `json:"version"`
	Metadata     metadata     `json:"metadata"`
	Components   []component  `json:"components"`
	Dependencies []dependency `json:"dependencies"`
}

type release struct {
	version, commit string
	time            time.Time
	dir             string
	// Paths below dir; those in binaries are read with debug/buildinfo too.
	binaries, files []string
}

func main() {
	var r release
	var seconds int64
	flag.StringVar(&r.version, "version", "", "release version")
	flag.StringVar(&r.commit, "commit", "", "commit the release is built from")
	flag.Int64Var(&seconds, "time", 0, "commit time (Unix seconds)")
	flag.StringVar(&r.dir, "dir", "", "release directory")
	flag.Parse()
	r.time = time.Unix(seconds, 0).UTC()
	for _, name := range flag.Args() {
		if strings.HasPrefix(name, "exponetdb-node-") {
			r.binaries = append(r.binaries, name)
		} else {
			r.files = append(r.files, name)
		}
	}
	doc, err := build(r)
	if err != nil {
		fmt.Fprintln(os.Stderr, "sbom:", err)
		os.Exit(1)
	}
	os.Stdout.Write(doc)
}

func build(r release) ([]byte, error) {
	if r.version == "" || r.commit == "" || r.time.Unix() <= 0 {
		return nil, errors.New("-version, -commit and -time are required")
	}
	if len(r.binaries) == 0 {
		return nil, errors.New("no binaries given")
	}
	root := component{
		Type: "application", BOMRef: "exponetdb-node@" + r.version, Name: "exponetdb-node", Version: r.version,
		Licenses:   []license{{licenseName{Name: "LicenseRef-ESAL-1.0"}}},
		Properties: []property{{"exponetdb:commit", r.commit}},
	}
	rootDependsOn := []string{}
	components := []component{}
	dependencies := []dependency{}
	libraries := map[string]component{}

	for _, name := range r.binaries {
		path := filepath.Join(r.dir, name)
		sum, err := sha256File(path)
		if err != nil {
			return nil, err
		}
		info, err := buildinfo.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		c := component{
			Type: "application", BOMRef: "file:" + name, Name: name, Version: r.version,
			Hashes:     []hash{{"SHA-256", sum}},
			Properties: []property{{"exponetdb:go-version", info.GoVersion}},
		}
		for _, s := range info.Settings {
			if s.Key == "GOOS" || s.Key == "GOARCH" || s.Key == "CGO_ENABLED" {
				c.Properties = append(c.Properties, property{"exponetdb:" + s.Key, s.Value})
			}
		}
		std := strings.TrimPrefix(info.GoVersion, "go")
		uses := []string{addLibrary(libraries, "stdlib", std, "BSD-3-Clause")}
		for _, m := range info.Deps {
			if m.Replace != nil {
				m = m.Replace
			}
			uses = append(uses, addLibrary(libraries, m.Path, m.Version, ""))
		}
		sort.Strings(uses)
		components = append(components, c)
		dependencies = append(dependencies, dependency{c.BOMRef, uses})
		rootDependsOn = append(rootDependsOn, c.BOMRef)
	}
	for _, name := range r.files {
		sum, err := sha256File(filepath.Join(r.dir, name))
		if err != nil {
			return nil, err
		}
		c := component{Type: "file", BOMRef: "file:" + name, Name: name, Hashes: []hash{{"SHA-256", sum}}}
		components = append(components, c)
		rootDependsOn = append(rootDependsOn, c.BOMRef)
	}
	for _, c := range libraries {
		components = append(components, c)
		dependencies = append(dependencies, dependency{c.BOMRef, []string{}})
	}
	sort.Strings(rootDependsOn)
	dependencies = append(dependencies, dependency{root.BOMRef, rootDependsOn})
	sort.Slice(components, func(i, j int) bool { return components[i].BOMRef < components[j].BOMRef })
	sort.Slice(dependencies, func(i, j int) bool { return dependencies[i].Ref < dependencies[j].Ref })

	doc := document{
		BOMFormat: "CycloneDX", SpecVersion: "1.6", Version: 1,
		Metadata:   metadata{Timestamp: r.time.Format(time.RFC3339), Component: root},
		Components: components, Dependencies: dependencies,
	}
	// The serial number names this content: derived from it, so it is stable.
	unnumbered, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	id := sha256.Sum256(unnumbered)
	id[6] = id[6]&0x0f | 0x80
	id[8] = id[8]&0x3f | 0x80
	doc.SerialNumber = fmt.Sprintf("urn:uuid:%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16])
	out, err := json.MarshalIndent(doc, "", "  ")
	return append(out, '\n'), err
}

func addLibrary(all map[string]component, path, version, spdx string) string {
	purl := "pkg:golang/" + path + "@" + version
	c := component{Type: "library", BOMRef: purl, Name: path, Version: version, PURL: purl}
	if spdx != "" {
		c.Licenses = []license{{licenseName{ID: spdx}}}
	}
	all[purl] = c
	return purl
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
