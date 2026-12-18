// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIsReadOnlyRequest(t *testing.T) {
	t.Parallel()
	tests := []struct {
		method, target string
		want           bool
	}{
		{http.MethodPost, "/api/v1/authz/can-i", true},
		{http.MethodPost, "/api/v1/search", true},
		{http.MethodPost, "/api/v1/apply?dryRun=All", true},
		{http.MethodPost, "/api/v1/manifests/fetch", true},
		// Checks the extensions file it is sent; saving it is a change.
		{http.MethodPost, "/api/v1/extensions/validate", true},
		{http.MethodPut, "/api/v1/extensions/file", false},
		{http.MethodPatch, "/api/v1/namespaces/a/deployments/b?dryRun=true", true},
		{http.MethodPost, "/api/v1/apply", false},
		{http.MethodDelete, "/api/v1/namespaces/a/pods/b", false},
		{http.MethodPut, "/api/v1/search", false},
	}
	for _, tt := range tests {
		if got := isReadOnlyRequest(httptest.NewRequest(tt.method, tt.target, nil)); got != tt.want {
			t.Errorf("%s %s = %v, want %v", tt.method, tt.target, got, tt.want)
		}
	}
}
