// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/store"
)

// The web UI keeps its own copy of some of the server's limits, so it can
// cut a list or refuse a file before sending it. Each copy must match: a
// list longer than the server takes is refused whole, and a shorter limit
// in the web leaves the user less than the server allows.
func TestWebLimitsMatchTheServers(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		file, name string
		want       int
	}{
		{"../../web/src/lib/allowed-namespaces.ts", "MAX_ALLOWED_NAMESPACES", maxAllowedNamespaces},
		{"../../web/src/lib/cluster-settings.ts", "MAX_WORK_NAMESPACES", store.MaxLocalNamespaces},
		{"../../web/src/lib/pod-upload.ts", "MAX_UPLOAD_BYTES", MaxUploadBytes},
		{"../../web/src/hooks/cluster/useLabelAccess.ts", "BATCH", authzMaxChecks},
	} {
		raw, err := os.ReadFile(c.file)
		if err != nil {
			t.Fatal(err)
		}
		m := regexp.MustCompile(`(?m)^(?:export )?const ` + c.name + ` = ([0-9_ *]+);`).FindSubmatch(raw)
		if m == nil {
			t.Fatalf("%s: no const %s = <number>", c.file, c.name)
		}
		if got := product(t, string(m[1])); got != c.want {
			t.Errorf("%s: %s = %d, the server's is %d", c.file, c.name, got, c.want)
		}
	}
}

// product evaluates a constant such as "256 * 1024 * 1024" or "2_000".
func product(t *testing.T, expr string) int {
	t.Helper()
	n := 1
	for _, f := range regexp.MustCompile(`\s*\*\s*`).Split(expr, -1) {
		v, err := strconv.Atoi(strings.ReplaceAll(f, "_", ""))
		if err != nil {
			t.Fatalf("%q: %v", expr, err)
		}
		n *= v
	}
	return n
}
