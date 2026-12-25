// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package release

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// root is the repository's root, from this package's directory.
const root = "../.."

type step struct {
	Name string         `yaml:"name"`
	Uses string         `yaml:"uses"`
	Run  string         `yaml:"run"`
	With map[string]any `yaml:"with"`
}

type workflow struct {
	Jobs map[string]struct {
		Steps []step `yaml:"steps"`
	} `yaml:"jobs"`
}

func readYAML(t *testing.T, path string, v any) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := yaml.Unmarshal(b, v); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

// cosignWrites matches the cosign commands that push to a registry: sign and
// attest, not sign-blob or attest-blob, which write files.
var cosignWrites = regexp.MustCompile(`\bcosign\s+(sign|attest)(\s|$)`)

// pushesWithDockerCredentials says whether a step writes to a registry with
// the credentials docker login saves: cosign's signatures, the attest
// actions' attestations pushed to the registry, and an image push.
func pushesWithDockerCredentials(s step) bool {
	switch {
	case cosignWrites.MatchString(s.Run):
		return true
	case strings.HasPrefix(s.Uses, "actions/attest"):
		return s.With["push-to-registry"] == true
	case strings.HasPrefix(s.Uses, "docker/build-push-action@"):
		return s.With["push"] == true
	}
	return false
}

func label(s step) string {
	switch {
	case s.Name != "":
		return s.Name
	case s.Uses != "":
		return s.Uses
	}
	return strings.SplitN(strings.TrimSpace(s.Run), "\n", 2)[0]
}

// A step that writes to a registry with Docker's credentials comes after a
// docker/login-action step in its job. helm registry login doesn't count: it
// saves Helm's own credentials, which cosign and the attest action don't
// read, and the 1.0.0 release's chart went out unsigned that way.
func TestRegistryWritesComeAfterADockerLogin(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(root, ".github", "workflows", "*.yml"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no workflows in %s (%v)", filepath.Join(root, ".github", "workflows"), err)
	}
	writes := 0
	for _, f := range files {
		var w workflow
		readYAML(t, f, &w)
		for name, job := range w.Jobs {
			loggedIn := false
			for i, s := range job.Steps {
				if strings.HasPrefix(s.Uses, "docker/login-action@") {
					loggedIn = true
				}
				if !pushesWithDockerCredentials(s) {
					continue
				}
				writes++
				if !loggedIn {
					t.Errorf("%s: job %s, step %d (%s) writes to a registry with Docker's credentials, and no docker/login-action step comes before it",
						filepath.Base(f), name, i+1, label(s))
				}
			}
		}
	}
	// The release pushes the image, and signs and attests it and the chart.
	// Fewer writes than that means this test no longer recognizes them.
	if writes < 5 {
		t.Errorf("the workflows have %d registry writes this test recognizes, want at least the release's 5", writes)
	}
}

// runner is a job's runs-on, which is a label or a list of them.
type runner []string

func (r *runner) UnmarshalYAML(n *yaml.Node) error {
	if n.Kind == yaml.ScalarNode {
		*r = runner{n.Value}
		return nil
	}
	var labels []string
	if err := n.Decode(&labels); err != nil {
		return err
	}
	*r = labels
	return nil
}

func (r runner) on(prefix string) bool {
	return slices.ContainsFunc(r, func(l string) bool { return strings.HasPrefix(l, prefix) })
}

type runnerWorkflow struct {
	Jobs map[string]struct {
		RunsOn runner `yaml:"runs-on"`
		Uses   string `yaml:"uses"`
		Steps  []step `yaml:"steps"`
	} `yaml:"jobs"`
}

// GitHub sometimes finds no macOS runner for a job for 15 minutes and
// cancels it ("not acquired", twice on 2026-12-25), which says nothing about
// the code. So the release workflow, and the workflows it runs, have no
// macOS job; the Homebrew formula is built on Linux in CI and on macOS in a
// workflow of its own.
func TestReleaseRunsNoMacOSJobAndTheFormulaBuildsOnBoth(t *testing.T) {
	dir := filepath.Join(root, ".github", "workflows")
	files, err := filepath.Glob(filepath.Join(dir, "*.yml"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no workflows in %s (%v)", dir, err)
	}
	workflows := map[string]runnerWorkflow{}
	for _, f := range files {
		var w runnerWorkflow
		readYAML(t, f, &w)
		workflows[filepath.Base(f)] = w
	}

	// release.yml and what it calls, and what those call.
	release := []string{"release.yml"}
	for i := 0; i < len(release); i++ {
		w, ok := workflows[release[i]]
		if !ok {
			t.Fatalf("release.yml runs %s, which isn't in %s", release[i], dir)
		}
		for _, job := range w.Jobs {
			if called, ok := strings.CutPrefix(job.Uses, "./.github/workflows/"); ok && !slices.Contains(release, called) {
				release = append(release, called)
			}
		}
	}
	if !slices.Contains(release, "ci.yml") {
		t.Errorf("release.yml runs %v, not ci.yml; this test reads the workflows it calls from jobs' uses", release)
	}
	for _, name := range release {
		for job, j := range workflows[name].Jobs {
			if j.RunsOn.on("macos") {
				t.Errorf("%s: job %s runs on %v; the release runs %s, and a macOS runner GitHub doesn't find would stop it", name, job, j.RunsOn, name)
			}
		}
	}

	var linux, macOS []string
	for name, w := range workflows {
		for job, j := range w.Jobs {
			if !slices.ContainsFunc(j.Steps, func(s step) bool { return strings.Contains(s.Run, "scripts/brew-formula-check.sh") }) {
				continue
			}
			where := name + " " + job
			switch {
			case j.RunsOn.on("ubuntu"):
				linux = append(linux, where)
			case j.RunsOn.on("macos"):
				macOS = append(macOS, where)
			}
		}
	}
	if !slices.ContainsFunc(linux, func(w string) bool { return strings.HasPrefix(w, "ci.yml ") }) {
		t.Errorf("no ci.yml job builds the formula on Linux (Linux: %v)", linux)
	}
	if len(macOS) == 0 {
		t.Error("no workflow builds the formula on macOS")
	}
}
