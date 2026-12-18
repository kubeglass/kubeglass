// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReadOnly(t *testing.T) {
	t.Parallel()
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := ReadOnly(true)(ok)

	for _, tc := range []struct {
		method, target string
		want           int
	}{
		{"GET", "/api/v1/pods", http.StatusOK},
		{"POST", "/api/v1/search", http.StatusOK},
		{"POST", "/api/v1/authz/can-i", http.StatusOK},
		{"POST", "/api/v1/cross-cluster/diff", http.StatusOK},
		{"PUT", "/api/v1/contexts/prod/switch", http.StatusOK},
		{"PUT", "/api/v1/me/clusters/prod", http.StatusOK},
		{"PUT", "/api/v1/namespaces/shop/deployments/web/yaml?dryRun=true", http.StatusOK},
		{"DELETE", "/api/v1/portforward/abc", http.StatusOK},
		{"POST", "/api/v1/manifests/fetch", http.StatusOK},
		{"POST", "/api/v1/extensions/validate", http.StatusOK},
		{"POST", "/api/v1/apply?dryRun=true", http.StatusOK},
		{"GET", "/ws/logs?namespace=shop&pod=web", http.StatusOK},

		{"PUT", "/api/v1/namespaces/shop/deployments/web/yaml", http.StatusForbidden},
		{"DELETE", "/api/v1/namespaces/shop/pods/web", http.StatusForbidden},
		{"PATCH", "/api/v1/namespaces/shop/deployments/web/metadata", http.StatusForbidden},
		{"POST", "/api/v1/namespaces/shop/deployments/web/restart", http.StatusForbidden},
		{"POST", "/api/v1/namespaces/shop/portforward", http.StatusForbidden},
		{"POST", "/api/v1/connect/kubeconfig", http.StatusForbidden},
		{"POST", "/api/v1/apply", http.StatusForbidden},
		{"PUT", "/api/v1/settings", http.StatusForbidden},
		{"PUT", "/api/v1/extensions/file", http.StatusForbidden},
		{"PUT", "/api/v1/settings/clusters/prod", http.StatusForbidden},
		{"PUT", "/api/v1/me/../settings/clusters/prod", http.StatusForbidden},
		{"PUT", "/api/v1/contexts/prod", http.StatusForbidden},
		{"POST", "/api/v1/search/../namespaces/shop/pods", http.StatusForbidden},
		{"POST", "/api/v1/cross-cluster/../namespaces/shop/deployments/web/restart", http.StatusForbidden},
		{"GET", "/ws/exec?namespace=shop&pod=web", http.StatusForbidden},
		{"GET", "/ws/local-shell", http.StatusForbidden},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.target, nil))
		if rec.Code != tc.want {
			t.Errorf("%s %s = %d, want %d", tc.method, tc.target, rec.Code, tc.want)
		}
	}

	// Off, it lets everything through.
	rec := httptest.NewRecorder()
	ReadOnly(false)(ok).ServeHTTP(rec, httptest.NewRequest("DELETE", "/api/v1/namespaces/shop/pods/web", nil))
	if rec.Code != http.StatusOK {
		t.Errorf("read-only off refused a delete: %d", rec.Code)
	}
}

func TestReadOnlyHeader(t *testing.T) {
	t.Parallel()
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := ReadOnly(false)(ok)
	send := func(method, target string, marked bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, target, nil)
		if marked {
			r.Header.Set(HeaderReadOnly, "1")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec
	}

	// A cluster the user marked read-only: changes are refused, reads and checks pass.
	rec := send("DELETE", "/api/v1/namespaces/shop/pods/web", true)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "You marked this cluster read-only") {
		t.Errorf("marked delete = %d %s, want 403 with the mark's message", rec.Code, rec.Body.String())
	}
	for _, tc := range []struct{ method, target string }{
		{"GET", "/api/v1/namespaces/shop/pods"},
		{"POST", "/api/v1/authz/can-i"},
		{"PUT", "/api/v1/namespaces/shop/deployments/web/yaml?dryRun=true"},
	} {
		if rec := send(tc.method, tc.target, true); rec.Code != http.StatusOK {
			t.Errorf("marked %s %s = %d, want 200", tc.method, tc.target, rec.Code)
		}
	}
	// Without the header, nothing changes.
	if rec := send("DELETE", "/api/v1/namespaces/shop/pods/web", false); rec.Code != http.StatusOK {
		t.Errorf("unmarked delete = %d, want 200", rec.Code)
	}
}

// A WebSocket can't carry the header, so its URL carries the mark (ro=1).
// Behind WithWSRefuser a refused socket is closed with WSCloseReadOnly.
func TestReadOnlyQueryOnWebSockets(t *testing.T) {
	t.Parallel()
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	var refused []string
	refuse := func(w http.ResponseWriter, r *http.Request, code int, why string) {
		refused = append(refused, r.URL.Path)
		if code != WSCloseReadOnly || why != readOnlyMarkedMessage {
			t.Errorf("refused %s with %d %q", r.URL.Path, code, why)
		}
	}
	h := Chain(next, WithWSRefuser(refuse), ReadOnly(false))
	send := func(target string) int {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", target, nil))
		return rec.Code
	}

	for _, target := range []string{"/ws/exec?namespace=shop&pod=web&ro=1", "/ws/local-shell?ro=1"} {
		send(target)
	}
	if strings.Join(refused, ",") != "/ws/exec,/ws/local-shell" {
		t.Errorf("refused %v, want every shell", refused)
	}
	// Watching and logs pass.
	refused = nil
	for _, target := range []string{"/ws/watch?resource=pods&ro=1", "/ws/logs?namespace=shop&pod=web&ro=1"} {
		if code := send(target); code != http.StatusOK || len(refused) != 0 {
			t.Errorf("%s on a marked cluster = %d, refused %v", target, code, refused)
		}
	}
	// Without the mark nothing is refused, and outside /ws/ the query means nothing.
	if send("/ws/exec?namespace=shop&pod=web"); len(refused) != 0 {
		t.Errorf("unmarked exec refused: %v", refused)
	}
	plain := httptest.NewRecorder()
	ReadOnly(false)(next).ServeHTTP(plain, httptest.NewRequest("DELETE", "/api/v1/namespaces/shop/pods/web?ro=1", nil))
	if plain.Code != http.StatusOK {
		t.Errorf("ro=1 on an API request = %d, want it ignored", plain.Code)
	}
	// Both messages fit in a WebSocket close frame.
	for _, m := range []string{readOnlyServerMessage, readOnlyMarkedMessage} {
		if len(m) > 123 {
			t.Errorf("%q is %d bytes, more than a close reason holds", m, len(m))
		}
	}
}

// A dry run passes only on the routes whose handlers send it to the API
// server as one. Elsewhere dryRun=true means nothing to the handler, so the
// request would really make the change.
func TestReadOnlyDryRuns(t *testing.T) {
	t.Parallel()
	var got string
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = string(b)
		w.WriteHeader(http.StatusOK)
	})
	h := ReadOnly(true)(ok)

	for _, tc := range []struct {
		method, target, body string
		want                 int
	}{
		{"POST", "/api/v1/apply?dryRun=true", "", http.StatusOK},
		{"PUT", "/api/v1/namespaces/shop/deployments/web/yaml?dryRun=true&group=apps", "", http.StatusOK},
		{"PUT", "/api/v1/cluster/clusterroles/view/yaml?dryRun=true", "", http.StatusOK},
		{"POST", "/api/v1/projects/apply?dryRun=true", "", http.StatusOK},
		{"POST", "/api/v1/namespaces/shop/deployments/web/revert?change=3&dryRun=true", "", http.StatusOK},
		{"POST", "/api/v1/helm/releases", `{"releaseName":"web","dryRun":true}`, http.StatusOK},
		{"PUT", "/api/v1/helm/releases/shop/web", `{"chartName":"web","dryRun":true,"wait":false}`, http.StatusOK},

		{"POST", "/api/v1/apply?dryRun=false", "", http.StatusForbidden},
		{"POST", "/api/v1/apply?dryRun=All", "", http.StatusForbidden},
		{"DELETE", "/api/v1/namespaces/shop/pods/web?dryRun=true", "", http.StatusForbidden},
		{"DELETE", "/api/v1/cluster/namespaces/shop?dryRun=true", "", http.StatusForbidden},
		{"PUT", "/api/v1/namespaces/shop/deployments/web/scale?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/namespaces/shop/deployments/web/restart?dryRun=true", "", http.StatusForbidden},
		{"PUT", "/api/v1/namespaces/shop/deployments/web/yaml/x?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/helm/releases/shop/web/rollback?dryRun=true", "", http.StatusForbidden},
		{"DELETE", "/api/v1/helm/releases/shop/web?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/helm/repos/update?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/nodes/n1/drain?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/namespaces/shop/pods/web/debug?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/namespaces/shop/portforward?dryRun=true", "", http.StatusForbidden},
		{"PUT", "/api/v1/settings/clusters/prod?dryRun=true", "", http.StatusForbidden},
		{"POST", "/api/v1/helm/releases?dryRun=true", `{"releaseName":"web"}`, http.StatusForbidden},
		{"POST", "/api/v1/helm/releases", `{"releaseName":"web","dryRun":false}`, http.StatusForbidden},
		{"POST", "/api/v1/helm/releases", `{"dryRun":true,"dryRun":false}`, http.StatusForbidden},
		{"POST", "/api/v1/helm/releases", `{"dryRun":"yes"}`, http.StatusForbidden},
		{"POST", "/api/v1/helm/releases", `not json`, http.StatusForbidden},
		{"POST", "/api/v1/helm/releases", `{"dryRun":true,"values":"` + strings.Repeat("x", maxDryRunBody) + `"}`, http.StatusForbidden},
		{"PUT", "/api/v1/helm/releases/shop/web/x", `{"dryRun":true}`, http.StatusForbidden},
	} {
		got = ""
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body)))
		if rec.Code != tc.want {
			t.Errorf("%s %s %.40s = %d, want %d", tc.method, tc.target, tc.body, rec.Code, tc.want)
		}
		if rec.Code == http.StatusOK && got != tc.body {
			t.Errorf("%s %s: the handler read %q, want the whole body", tc.method, tc.target, got)
		}
	}
}
