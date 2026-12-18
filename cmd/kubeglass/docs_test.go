// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// publishFlag is a port Docker publishes: -p [address:]host:container.
var publishFlag = regexp.MustCompile(`(?:^|\s)(?:-p|--publish)[\s=]+(\S+)`)

// The container image listens on all of the container's interfaces with no
// sign-in, so every docker run the README and CI show publishes its port on
// this computer only. A bare -p 8090:8090 publishes it on every network the
// computer is on. The website's check holds its pages to the same.
func TestDocs_DockerRunPublishesOnLoopback(t *testing.T) {
	t.Parallel()
	root := filepath.Join("..", "..")
	files := []string{filepath.Join(root, "README.md"), filepath.Join(root, ".github", "workflows", "ci.yml")}
	var runs int
	for _, path := range files {
		data, err := os.ReadFile(path) //nolint:gosec // the repository's own docs
		if err != nil {
			t.Fatal(err)
		}
		for i, line := range strings.Split(string(data), "\n") {
			if !strings.Contains(line, "docker run") {
				continue
			}
			for _, m := range publishFlag.FindAllStringSubmatch(line, -1) {
				runs++
				if !strings.HasPrefix(m[1], "127.0.0.1:") {
					t.Errorf("%s:%d publishes %s on every interface; use -p 127.0.0.1:%s", path, i+1, m[1], m[1])
				}
			}
		}
	}
	if runs == 0 {
		t.Error("no docker run with -p found: the test reads the wrong files")
	}
}

// The README's list of flags has every flag kubeglass defines (but -h and
// --help, which the flag package adds). The website's check holds the
// command line reference to the same flags.
func TestDocs_ReadmeListsEveryFlag(t *testing.T) {
	t.Parallel()
	readme, err := os.ReadFile(filepath.Join("..", "..", "README.md"))
	if err != nil {
		t.Fatal(err)
	}
	flags := commandLineFlags(t, "main.go", "main", "flags")
	if len(flags) < 10 {
		t.Fatalf("found %d flags in main: the test reads the wrong code", len(flags))
	}
	for _, name := range flags {
		dash := "--"
		if len(name) == 1 {
			dash = "-"
		}
		if !strings.Contains(string(readme), "`"+dash+name+"`") {
			t.Errorf("README.md doesn't list %s%s", dash, name)
		}
	}
}

// commandLineFlags is the names of the flags function fn in file defines on
// its flag set variable: the first argument of each flags.Bool("name", …)
// and flags.StringVar(&v, "name", …).
func commandLineFlags(t *testing.T, file, fn, variable string) []string {
	t.Helper()
	parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, decl := range parsed.Decls {
		f, ok := decl.(*ast.FuncDecl)
		if !ok || f.Name.Name != fn || f.Recv != nil {
			continue
		}
		ast.Inspect(f.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if x, ok := sel.X.(*ast.Ident); !ok || x.Name != variable {
				return true
			}
			arg := 0
			if strings.HasSuffix(sel.Sel.Name, "Var") {
				arg = 1
			}
			if len(call.Args) <= arg {
				return true
			}
			if lit, ok := call.Args[arg].(*ast.BasicLit); ok && lit.Kind == token.STRING {
				if name, err := strconv.Unquote(lit.Value); err == nil {
					names = append(names, name)
				}
			}
			return true
		})
	}
	return names
}
