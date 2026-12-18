// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"strings"
	"testing"
)

func frameSrc(csp string) string {
	for d := range strings.SplitSeq(csp, ";") {
		if d = strings.TrimSpace(d); strings.HasPrefix(d, "frame-src ") {
			return strings.TrimPrefix(d, "frame-src ")
		}
	}
	return ""
}

func TestContentSecurityPolicyFramesExactlyTheAllowedOrigins(t *testing.T) {
	if got := frameSrc(ContentSecurityPolicy(nil)); got != "'none'" {
		t.Errorf("no origins: frame-src %q, want 'none'", got)
	}
	got := frameSrc(ContentSecurityPolicy([]string{"https://grafana.example.com", "http://localhost:3000"}))
	if got != "https://grafana.example.com http://localhost:3000" {
		t.Errorf("frame-src %q", got)
	}
	// Anything that could end the directive or widen it is left out.
	for _, bad := range []string{"https://a.example.com; script-src *", "*", "'self'", "https://*.example.com", "data:", "https://a.example.com/path"} {
		csp := ContentSecurityPolicy([]string{bad})
		if frameSrc(csp) != "'none'" || strings.Count(csp, "script-src") != 1 {
			t.Errorf("%q made %q", bad, csp)
		}
	}
	if !strings.Contains(ContentSecurityPolicy(nil), "script-src 'self';") {
		t.Error("the rest of the policy is missing")
	}
}
