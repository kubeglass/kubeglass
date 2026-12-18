// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"os"
	"regexp"
	"strconv"
	"testing"
)

// The README, the architecture notes and the chart say how many tools the
// MCP server has; each says as many as there are. The website's check holds
// its pages to the README's number.
func TestDocsGiveTheNumberOfTools(t *testing.T) {
	t.Parallel()
	count := regexp.MustCompile(`(\d+) (?:read-only )?tools`)
	for _, path := range []string{
		"../../README.md",
		"../../ARCHITECTURE.md",
		"../../deploy/helm/kubeglass/Chart.yaml",
	} {
		text, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		found := count.FindAllSubmatch(text, -1)
		if len(found) == 0 {
			t.Errorf("%s doesn't say how many tools there are", path)
		}
		for _, m := range found {
			if n, _ := strconv.Atoi(string(m[1])); n != len(tools) {
				t.Errorf("%s says %q; there are %d tools", path, m[0], len(tools))
			}
		}
	}
}
