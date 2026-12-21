// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package release

import (
	"os"
	"path/filepath"
	"regexp"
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
