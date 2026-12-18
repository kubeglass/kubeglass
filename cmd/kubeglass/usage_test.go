// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"strings"
	"testing"
)

// kubeglass --help shows the mcp subcommand as its own usage does.
func TestUsage_McpLineMatchesItsOwnUsage(t *testing.T) {
	t.Parallel()
	own, _, _ := strings.Cut(strings.TrimPrefix(mcpUsage, "Usage: "), "\n")
	if !strings.Contains(usageHead, "\n  "+own+"\n") {
		t.Errorf("kubeglass --help doesn't show %q:\n%s", own, usageHead)
	}
}
