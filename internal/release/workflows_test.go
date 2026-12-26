// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package release

import (
	"encoding/json"
	"fmt"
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

// githubActions is the GitHub Actions app's ID. A required check names it,
// so a commit status of the same name from anything else doesn't count.
const githubActions = 15368

// Jobs that run on pull requests and aren't required, with why.
var notRequired = map[string]string{
	"Homebrew formula (macOS)": "GitHub sometimes finds no macOS runner for it for 15 minutes",
}

// prWorkflow is what a workflow's check names come from.
type prWorkflow struct {
	On   yaml.Node `yaml:"on"`
	Jobs map[string]struct {
		Name     string `yaml:"name"`
		Uses     string `yaml:"uses"`
		Strategy struct {
			Matrix map[string]any `yaml:"matrix"`
		} `yaml:"strategy"`
	} `yaml:"jobs"`
}

// onPullRequest says whether a workflow's on runs it for pull requests.
func (w prWorkflow) onPullRequest() bool {
	switch w.On.Kind {
	case yaml.ScalarNode:
		return w.On.Value == "pull_request"
	case yaml.SequenceNode:
		return slices.ContainsFunc(w.On.Content, func(n *yaml.Node) bool { return n.Value == "pull_request" })
	case yaml.MappingNode:
		for i := 0; i < len(w.On.Content); i += 2 {
			if w.On.Content[i].Value == "pull_request" {
				return true
			}
		}
	}
	return false
}

var matrixRef = regexp.MustCompile(`\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}`)

// checkNames are the names a job's checks have: its name, or its ID, once
// for each value of the matrix entry the name uses.
func checkNames(t *testing.T, id, name string, matrix map[string]any) []string {
	t.Helper()
	if name == "" {
		return []string{id}
	}
	m := matrixRef.FindStringSubmatch(name)
	if m == nil {
		return []string{name}
	}
	var values []any
	if list, ok := matrix[m[1]].([]any); ok {
		values = list
	} else if include, ok := matrix["include"].([]any); ok {
		for _, entry := range include {
			if v, ok := entry.(map[string]any)[m[1]]; ok {
				values = append(values, v)
			}
		}
	}
	if len(values) == 0 {
		t.Fatalf("job %s: no matrix values for %s", id, m[0])
	}
	var names []string
	for _, v := range values {
		names = append(names, strings.Replace(name, m[0], fmt.Sprint(v), 1))
	}
	return names
}

// The main branch's ruleset (.github/rulesets/main.json, as applied with
// gh api -X PUT repos/kubeglass/kubeglass/rulesets/30122881) requires a
// pull request's checks to pass. Each required check is a job that runs on
// pull requests, or the check would never report and every pull request
// would wait for it, as one would have when PR #21 renamed the Homebrew
// job. And each job that runs on pull requests is required, but for the
// ones in notRequired. A pull request's branch has to be up to date with
// main, so its checks ran on what main becomes.
func TestTheRulesetRequiresEachPullRequestJob(t *testing.T) {
	var ruleset struct {
		Rules []struct {
			Type       string `json:"type"`
			Parameters struct {
				Checks []struct {
					Context       string `json:"context"`
					IntegrationID int    `json:"integration_id"`
				} `json:"required_status_checks"`
				Strict bool `json:"strict_required_status_checks_policy"`
			} `json:"parameters"`
		} `json:"rules"`
	}
	b, err := os.ReadFile(filepath.Join(root, ".github", "rulesets", "main.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &ruleset); err != nil {
		t.Fatalf("main.json: %v", err)
	}
	required := map[string]bool{}
	for _, r := range ruleset.Rules {
		if r.Type != "required_status_checks" {
			continue
		}
		if !r.Parameters.Strict {
			t.Error("a pull request can merge without its checks having run with main's newest commit")
		}
		for _, c := range r.Parameters.Checks {
			if c.IntegrationID != githubActions {
				t.Errorf("required check %q is from app %d, want GitHub Actions (%d)", c.Context, c.IntegrationID, githubActions)
			}
			required[c.Context] = true
		}
	}
	if len(required) == 0 {
		t.Fatal("the ruleset requires no checks")
	}

	files, err := filepath.Glob(filepath.Join(root, ".github", "workflows", "*.yml"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no workflows (%v)", err)
	}
	jobs := map[string]string{} // check name -> workflow
	for _, f := range files {
		var w prWorkflow
		readYAML(t, f, &w)
		if !w.onPullRequest() {
			continue
		}
		for id, job := range w.Jobs {
			if job.Uses != "" {
				t.Fatalf("%s: job %s calls %s, whose checks are named \"caller / callee\"; teach this test those names", filepath.Base(f), id, job.Uses)
			}
			for _, name := range checkNames(t, id, job.Name, job.Strategy.Matrix) {
				jobs[name] = filepath.Base(f)
			}
		}
	}
	for name := range required {
		if _, ok := jobs[name]; !ok {
			t.Errorf("the ruleset requires %q, which no job that runs on pull requests is named", name)
		}
	}
	for name, file := range jobs {
		if why, ok := notRequired[name]; ok {
			if required[name] {
				t.Errorf("%q is required, but notRequired says %s", name, why)
			}
			continue
		}
		if !required[name] {
			t.Errorf("%s: job %q runs on pull requests, but the ruleset doesn't require it", file, name)
		}
	}
}
