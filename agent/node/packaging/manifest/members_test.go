package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// recordTypes are the Go types of the files that are read strictly: a reader
// refuses a member it does not know. The other formats of the table are lines
// with their own version (journal, ledger, caches, digest key).
var recordTypes = []struct{ format, dir, name string }{
	{"engine-outcome", "helper", "runOutcome"},
	{"engine-run", "helper", "runRecord"},
	{"engine-run-progress", "helper", "runProgress"},
	{"effect-ledger-record", "helper", "LedgerRecord"},
	{"helper-trust", "helper", "Trust"},
	{"node-config", "config", "Config"},
	{"node-identity", "state", "Identity"},
	{"node-state", "state", "State"},
	{"tls-install", "helper", "pairRecord"},
	{"update-record", "agentupdate", "Record"},
}

type fileFormat struct {
	ID      string   `json:"id"`
	Members []string `json:"members"`
}

// A member more or less is a new format version: the version before it cannot
// read the file, and the return of an update would leave a host whose old
// agent refuses its own files (ADR-0042 §6). The lists are golden vectors, so
// a version that was released once cannot be edited.
func TestStrictFilesKeepTheirMembers(t *testing.T) {
	table, err := formats()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile("../../../../tooling/golden/node-files.json")
	if err != nil {
		t.Fatal(err)
	}
	var golden struct {
		Vectors []fileFormat `json:"vectors"`
	}
	if err := json.Unmarshal(data, &golden); err != nil {
		t.Fatal(err)
	}
	for _, r := range recordTypes {
		f, ok := table[strings.TrimSuffix(r.format, "-progress")]
		if !ok {
			t.Fatalf("%s is not in the table", r.format)
		}
		now := fileFormat{ID: fmt.Sprintf("%s-v%d", r.format, f.Reads[len(f.Reads)-1]), Members: members(t, "../../internal/"+r.dir, r.name)}
		i := slices.IndexFunc(golden.Vectors, func(v fileFormat) bool { return v.ID == now.ID })
		if i < 0 || !slices.Equal(golden.Vectors[i].Members, now.Members) {
			want, _ := json.Marshal(now)
			t.Errorf("%s: the members of a strictly read file changed. Raise the version of its schema: one release "+
				"reads the new version, the next one writes it (ADR-0042 §6). Then add to tooling/golden/node-files.json:\n%s", now.ID, want)
		}
	}
}

// members lists the JSON members of a struct with their types, and those of
// the structs of the same package in it.
func members(t *testing.T, dir, name string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	structs := map[string]*ast.StructType{}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), dir+"/"+e.Name(), nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			if s, ok := n.(*ast.TypeSpec); ok {
				if st, ok := s.Type.(*ast.StructType); ok {
					structs[s.Name.Name] = st
				}
			}
			return true
		})
	}
	var out []string
	var walk func(prefix string, st *ast.StructType)
	walk = func(prefix string, st *ast.StructType) {
		for _, f := range st.Fields.List {
			if f.Tag == nil || len(f.Names) != 1 {
				t.Fatalf("%s: a field without a JSON name", name)
			}
			raw, _ := strconv.Unquote(f.Tag.Value)
			tag := reflect.StructTag(raw).Get("json")
			if tag == "-" {
				continue
			}
			kind, inner := typeName(f.Type)
			out = append(out, prefix+tag+" "+kind)
			member, _, _ := strings.Cut(tag, ",")
			if anonymous, ok := inner.(*ast.StructType); ok {
				walk(prefix+member+".", anonymous)
			} else if id, ok := inner.(*ast.Ident); ok && structs[id.Name] != nil {
				walk(prefix+member+".", structs[id.Name])
			}
		}
	}
	if structs[name] == nil {
		t.Fatalf("%s has no struct %s", dir, name)
	}
	walk("", structs[name])
	sort.Strings(out)
	return out
}

func typeName(e ast.Expr) (string, ast.Expr) {
	switch e := e.(type) {
	case *ast.StarExpr:
		n, inner := typeName(e.X)
		return "*" + n, inner
	case *ast.ArrayType:
		n, inner := typeName(e.Elt)
		return "[]" + n, inner
	case *ast.MapType:
		n, inner := typeName(e.Value)
		return "map " + n, inner
	case *ast.SelectorExpr:
		return e.X.(*ast.Ident).Name + "." + e.Sel.Name, e
	case *ast.StructType:
		return "struct", e
	case *ast.Ident:
		return e.Name, e
	}
	return fmt.Sprintf("%T", e), e
}
