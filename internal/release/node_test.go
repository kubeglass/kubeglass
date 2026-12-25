// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package release

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// ciNodeJobs is the part of ci.yml that names Node versions.
type ciNodeJobs struct {
	Jobs map[string]struct {
		Strategy struct {
			Matrix struct {
				Node []string `yaml:"node"`
			} `yaml:"matrix"`
		} `yaml:"strategy"`
		Steps []struct {
			If   string         `yaml:"if"`
			Uses string         `yaml:"uses"`
			With map[string]any `yaml:"with"`
		} `yaml:"steps"`
	} `yaml:"jobs"`
}

// engineMajors reads web/package.json's engines.node, which lists each
// allowed line as "^22.22.2" (that major only) or ">=26" (it and later),
// and returns the majors it names and whether the last one is open-ended.
func engineMajors(t *testing.T, engines string) (majors []int, openEnded bool) {
	t.Helper()
	part := regexp.MustCompile(`^(\^|>=)(\d+)(\.\d+){0,2}$`)
	for _, alt := range strings.Split(engines, "||") {
		m := part.FindStringSubmatch(strings.TrimSpace(alt))
		if m == nil {
			t.Fatalf("engines.node %q: can't read %q; this test knows ^X.Y.Z and >=X", engines, alt)
		}
		major, _ := strconv.Atoi(m[2])
		majors = append(majors, major)
		openEnded = m[1] == ">="
	}
	return majors, openEnded
}

// A Node bump has to move .nvmrc, the Dockerfile's UI stage and CI's
// frontend matrix together: the image, the release binaries (setup-node
// reads .nvmrc) and the UI the end-to-end job tests are built with the
// .nvmrc line, and CI tests every line web/package.json says it runs on.
func TestNodeVersionsAgree(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(root, ".nvmrc"))
	if err != nil {
		t.Fatal(err)
	}
	nvmrc := strings.TrimSpace(string(b))
	if !regexp.MustCompile(`^\d+$`).MatchString(nvmrc) {
		t.Fatalf(".nvmrc is %q, want a major version such as 26", nvmrc)
	}

	dockerfile, err := os.ReadFile(filepath.Join(root, "Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	stage := regexp.MustCompile(`(?m)^FROM --platform=\$BUILDPLATFORM node:(\d+)-alpine@sha256:[0-9a-f]{64} AS frontend$`).FindSubmatch(dockerfile)
	if stage == nil {
		t.Fatal("the Dockerfile has no node:<major>-alpine@sha256:… frontend stage")
	}
	if got := string(stage[1]); got != nvmrc {
		t.Errorf("the Dockerfile builds the UI with Node %s, .nvmrc says %s", got, nvmrc)
	}

	var ci ciNodeJobs
	readYAML(t, filepath.Join(root, ".github", "workflows", "ci.yml"), &ci)
	frontend, ok := ci.Jobs["frontend"]
	if !ok {
		t.Fatal("ci.yml has no frontend job")
	}
	matrix := frontend.Strategy.Matrix.Node
	upload := ""
	for _, s := range frontend.Steps {
		if strings.HasPrefix(s.Uses, "actions/upload-artifact@") && s.With["name"] == "ui" {
			upload = s.If
		}
	}
	if want := "matrix.node == '" + nvmrc + "'"; upload != want {
		t.Errorf("the frontend job uploads the UI the end-to-end job tests when %q, want %q", upload, want)
	}

	var pkg struct {
		Engines struct {
			Node string `json:"node"`
		} `json:"engines"`
	}
	b, err = os.ReadFile(filepath.Join(root, "web", "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &pkg); err != nil {
		t.Fatal(err)
	}
	majors, openEnded := engineMajors(t, pkg.Engines.Node)
	allowed := func(major int) bool {
		last := majors[len(majors)-1]
		return slices.Contains(majors, major) || (openEnded && major >= last)
	}

	var tested []int
	for _, v := range matrix {
		major, err := strconv.Atoi(v)
		if err != nil {
			t.Fatalf("ci.yml's frontend matrix has %q, want major versions", v)
		}
		tested = append(tested, major)
		if !allowed(major) {
			t.Errorf("CI tests Node %d, which engines.node %q doesn't allow", major, pkg.Engines.Node)
		}
	}
	for _, major := range majors {
		if !slices.Contains(tested, major) {
			t.Errorf("engines.node %q allows Node %d, which CI's frontend matrix %v doesn't test", pkg.Engines.Node, major, matrix)
		}
	}
	n, _ := strconv.Atoi(nvmrc)
	if !slices.Contains(tested, n) {
		t.Errorf("CI's frontend matrix %v leaves out Node %s, the .nvmrc line", matrix, nvmrc)
	}
	if !allowed(n) {
		t.Errorf(".nvmrc's Node %s isn't allowed by engines.node %q", nvmrc, pkg.Engines.Node)
	}

	// Every other job and workflow reads .nvmrc, so none can fall behind.
	files, err := filepath.Glob(filepath.Join(root, ".github", "workflows", "*.yml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		var wf ciNodeJobs
		readYAML(t, f, &wf)
		for name, job := range wf.Jobs {
			for _, s := range job.Steps {
				if !strings.HasPrefix(s.Uses, "actions/setup-node@") {
					continue
				}
				file, version := s.With["node-version-file"], s.With["node-version"]
				if file != ".nvmrc" && version != "${{ matrix.node }}" {
					t.Errorf("%s job %s sets up Node with node-version %v, node-version-file %v; want node-version-file: .nvmrc", filepath.Base(f), name, version, file)
				}
			}
		}
	}
}
