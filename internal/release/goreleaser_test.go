// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package release

import (
	"path/filepath"
	"regexp"
	"slices"
	"testing"
)

// A release's notes list its commits less the ones that change nothing a
// user runs: chores (the release commit is chore(release)), CI, docs and
// tests, with a scope or without. GoReleaser matches changelog.filters
// against each commit's message.
func TestReleaseNotesLeaveOutChoresCIDocsAndTests(t *testing.T) {
	var cfg struct {
		Changelog struct {
			Filters struct {
				Exclude []string `yaml:"exclude"`
			} `yaml:"filters"`
		} `yaml:"changelog"`
	}
	readYAML(t, filepath.Join(root, ".goreleaser.yml"), &cfg)
	var filters []*regexp.Regexp
	for _, f := range cfg.Changelog.Filters.Exclude {
		re, err := regexp.Compile(f)
		if err != nil {
			t.Fatalf("changelog.filters.exclude %q: %v", f, err)
		}
		filters = append(filters, re)
	}
	leftOut := func(msg string) bool {
		return slices.ContainsFunc(filters, func(re *regexp.Regexp) bool { return re.MatchString(msg) })
	}
	for _, msg := range []string{
		"chore(release): 1.0.1", "chore: tidy up", "chore(deps): bump x",
		"ci: pin an action", "ci(release): check y",
		"docs: a guide", "docs(readme): a link",
		"test: a case", "test(e2e): a flow",
	} {
		if !leftOut(msg) {
			t.Errorf("the release notes would list %q", msg)
		}
	}
	for _, msg := range []string{
		"fix(release): the Helm chart is signed", "fix: a bug", "feat(web): a page",
		"feat!: a change", "build: the image's version", "perf(api): faster lists",
	} {
		if leftOut(msg) {
			t.Errorf("the release notes would leave out %q", msg)
		}
	}
}
