// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
)

func testHelmSDKRouter() *http.ServeMux {
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	r := http.NewServeMux()
	h.RegisterSDKRoutes(r)
	return r
}

func testFleetRouter() (*FleetHandler, *http.ServeMux) {
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	h := NewFleetHandler(km, nil, nil)
	r := http.NewServeMux()
	h.RegisterRoutes(r)
	return h, r
}

func testGitOpsProviderRouter() *http.ServeMux {
	h := NewGitOpsProviderHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	r := http.NewServeMux()
	h.RegisterRoutes(r)
	return r
}

func testCoverage2026KubeconfigYAML(contextName, clusterName, userName, server, namespace string) string {
	if namespace == "" {
		namespace = "default"
	}
	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: %s
  cluster:
    server: %s
users:
- name: %s
  user:
    token: token-%s
contexts:
- name: %s
  context:
    cluster: %s
    user: %s
    namespace: %s
current-context: %s
`, clusterName, server, userName, userName, contextName, clusterName, userName, namespace, contextName)
}

func testCoverage2026MultiContextKubeconfig(contexts []struct {
	Context   string
	Cluster   string
	User      string
	ServerURL string
	Namespace string
},
) string {
	var builder strings.Builder
	builder.WriteString("apiVersion: v1\nkind: Config\nclusters:\n")
	for _, item := range contexts {
		fmt.Fprintf(&builder, "- name: %s\n  cluster:\n    server: %s\n", item.Cluster, item.ServerURL)
	}
	builder.WriteString("users:\n")
	for _, item := range contexts {
		fmt.Fprintf(&builder, "- name: %s\n  user:\n    token: token-%s\n", item.User, item.User)
	}
	builder.WriteString("contexts:\n")
	for _, item := range contexts {
		namespace := item.Namespace
		if namespace == "" {
			namespace = "default"
		}
		fmt.Fprintf(&builder, "- name: %s\n  context:\n    cluster: %s\n    user: %s\n    namespace: %s\n", item.Context, item.Cluster, item.User, namespace)
	}
	builder.WriteString("current-context: ")
	builder.WriteString(contexts[0].Context)
	builder.WriteByte('\n')
	return builder.String()
}

func TestHelmSDKInstallValidation(t *testing.T) {
	t.Parallel()
	r := testHelmSDKRouter()

	tests := []struct {
		name       string
		body       string
		wantStatus int
		wantBody   string
	}{
		{name: "invalid json", body: `{`, wantStatus: http.StatusBadRequest, wantBody: ErrCodeInvalidBody},
		{name: "invalid release name", body: `{"releaseName":"BAD!","namespace":"default","chartName":"nginx","repoURL":"https://charts.example.invalid"}`, wantStatus: http.StatusBadRequest, wantBody: "release name"},
		{name: "invalid namespace", body: `{"releaseName":"demo","namespace":"BAD_NS","chartName":"nginx","repoURL":"https://charts.example.invalid"}`, wantStatus: http.StatusBadRequest, wantBody: "namespace"},
		{name: "invalid chart", body: `{"releaseName":"demo","namespace":"default","chartName":"bad chart","repoURL":"https://charts.example.invalid"}`, wantStatus: http.StatusBadRequest, wantBody: "chart name"},
		{name: "invalid repo url", body: `{"releaseName":"demo","namespace":"default","chartName":"nginx","repoURL":"ftp://charts.example.invalid"}`, wantStatus: http.StatusBadRequest, wantBody: "repository URL must start"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := apiPost(t, r, "/api/v1/helm/releases", tt.body)
			if rec.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tt.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tt.wantBody) {
				t.Fatalf("body = %s, want substring %q", rec.Body.String(), tt.wantBody)
			}
		})
	}
}

func TestHelmSDKInstallRejectsMetadataEndpoint(t *testing.T) {
	t.Parallel()
	r := testHelmSDKRouter()
	body, err := json.Marshal(map[string]any{
		"releaseName": "demo",
		"namespace":   "default",
		"chartName":   "nginx",
		"repoURL":     "http://169.254.169.254/charts",
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	rec := apiPost(t, r, "/api/v1/helm/releases", string(body))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body = %s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "metadata endpoints") {
		t.Fatalf("body = %s, want metadata endpoint validation", rec.Body.String())
	}
}

func TestHelmSDKUpgradeValidation(t *testing.T) {
	t.Parallel()
	r := testHelmSDKRouter()

	tests := []struct {
		name       string
		path       string
		body       string
		wantStatus int
		wantBody   string
	}{
		{name: "invalid namespace path", path: "/api/v1/helm/releases/BAD_NS/demo", body: `{}`, wantStatus: http.StatusBadRequest, wantBody: "namespace"},
		{name: "invalid release path", path: "/api/v1/helm/releases/default/BAD!", body: `{}`, wantStatus: http.StatusBadRequest, wantBody: "release name"},
		{name: "invalid json", path: "/api/v1/helm/releases/default/demo", body: `{`, wantStatus: http.StatusBadRequest, wantBody: ErrCodeInvalidBody},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := apiPut(t, r, tt.path, tt.body)
			if rec.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tt.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tt.wantBody) {
				t.Fatalf("body = %s, want substring %q", rec.Body.String(), tt.wantBody)
			}
		})
	}
}

func TestHelmSDKAddRepoValidation(t *testing.T) {
	t.Parallel()
	r := testHelmSDKRouter()

	tests := []struct {
		name       string
		body       string
		wantStatus int
		wantBody   string
	}{
		{name: "invalid json", body: `{`, wantStatus: http.StatusBadRequest, wantBody: ErrCodeInvalidBody},
		{name: "invalid name", body: `{"name":"BAD_NAME","url":"https://charts.example.invalid"}`, wantStatus: http.StatusBadRequest, wantBody: "repository name"},
		{name: "invalid url", body: `{"name":"stable","url":"ftp://charts.example.invalid"}`, wantStatus: http.StatusBadRequest, wantBody: "repository URL must start"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := apiPost(t, r, "/api/v1/helm/repos", tt.body)
			if rec.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tt.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tt.wantBody) {
				t.Fatalf("body = %s, want substring %q", rec.Body.String(), tt.wantBody)
			}
		})
	}
}

func TestMetricsNilProviderPaths(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t)

	paths := []string{
		"/api/v1/metrics/cluster",
		"/api/v1/metrics/namespaces/default/pods/demo",
		"/api/v1/metrics/namespaces/default/pods",
	}

	for _, path := range paths {
		t.Run(path, func(t *testing.T) {
			rec := apiGet(t, r, path)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, http.StatusServiceUnavailable, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), "metrics_unavailable") {
				t.Fatalf("body = %s, want metrics_unavailable", rec.Body.String())
			}
		})
	}
}

func TestMetricsAlertFallbackPaths(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t)

	for _, path := range []string{"/api/v1/metrics/alerts"} {
		t.Run(path, func(t *testing.T) {
			rec := apiGet(t, r, path)
			requireStatus(t, rec, http.StatusOK)
			if !strings.Contains(rec.Body.String(), `"data":[]`) {
				t.Fatalf("body = %s, want empty array data", rec.Body.String())
			}
		})
	}
}

func TestPortForwardValidationPaths(t *testing.T) {
	t.Parallel()
	h, r := testAPIRouter(t)

	tests := []struct {
		name       string
		path       string
		body       string
		setup      func()
		wantStatus int
		wantBody   string
	}{
		{name: "invalid namespace", path: "/api/v1/namespaces/BAD_NS/portforward", body: `{"podName":"demo","remotePort":80}`, wantStatus: http.StatusBadRequest, wantBody: "invalid_namespace"},
		{name: "registry full", path: "/api/v1/namespaces/default/portforward", body: `{"podName":"demo","remotePort":80}`, setup: func() {
			for i := 0; i < maxConcurrentPortForwards; i++ {
				h.portForwardRegistry[fmt.Sprintf("pf-%d", i)] = &activePortForward{ID: fmt.Sprintf("pf-%d", i), stopChan: make(chan struct{})}
			}
		}, wantStatus: http.StatusTooManyRequests, wantBody: "portforward_limit_reached"},
		{name: "invalid json", path: "/api/v1/namespaces/default/portforward", body: `{`, wantStatus: http.StatusBadRequest, wantBody: "invalid_body"},
		{name: "missing pod", path: "/api/v1/namespaces/default/portforward", body: `{"remotePort":80}`, wantStatus: http.StatusBadRequest, wantBody: "missing_pod_name"},
		{name: "invalid remote port", path: "/api/v1/namespaces/default/portforward", body: `{"podName":"demo","remotePort":70000}`, wantStatus: http.StatusBadRequest, wantBody: "invalid_port"},
		{name: "invalid local port", path: "/api/v1/namespaces/default/portforward", body: `{"podName":"demo","localPort":70000,"remotePort":80}`, wantStatus: http.StatusBadRequest, wantBody: "invalid_port"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			for k := range h.portForwardRegistry {
				delete(h.portForwardRegistry, k)
			}
			if tt.setup != nil {
				tt.setup()
			}
			rec := apiPost(t, r, tt.path, tt.body)
			if rec.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tt.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tt.wantBody) {
				t.Fatalf("body = %s, want substring %q", rec.Body.String(), tt.wantBody)
			}
		})
	}
}

func TestFleetResourceDependenciesUnsupportedKind(t *testing.T) {
	t.Parallel()
	_, r := testFleetRouter()
	rec := apiGet(t, r, "/api/v1/namespaces/default/resources/pods/demo/dependencies")
	requireStatus(t, rec, http.StatusOK)

	var resp DependencyGraphResponse
	decodeAPIResponse(t, rec, &resp)
	if resp.Root.Kind != "pods" {
		t.Fatalf("root kind = %q, want pods", resp.Root.Kind)
	}
	if resp.Root.Status != "unknown" {
		t.Fatalf("root status = %q, want unknown", resp.Root.Status)
	}
	if len(resp.Nodes) == 0 {
		t.Fatal("expected at least one dependency node")
	}
}

func TestConnectKubeconfigWarnings(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	r := connectRouter(t)
	kubeconfig := `apiVersion: v1
kind: Config
clusters:
- name: good-cluster
  cluster:
    server: https://127.0.0.1:65535
users:
- name: good-user
  user:
    token: token
contexts:
- name: good
  context:
    cluster: good-cluster
    user: good-user
    namespace: default
- name: missing-cluster
  context:
    cluster: absent-cluster
    user: good-user
- name: missing-user
  context:
    cluster: good-cluster
    user: absent-user
current-context: good
`
	body, err := json.Marshal(map[string]any{"kubeconfig": kubeconfig})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)

	var resp ConnectResult
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Clusters) != 1 {
		t.Fatalf("clusters = %d, want 1; body = %s", len(resp.Clusters), rec.Body.String())
	}
	if resp.Clusters[0].Name != "good" || resp.Clusters[0].Method != "kubeconfig" {
		t.Fatalf("cluster = %#v, want good kubeconfig context", resp.Clusters[0])
	}
	if !strings.Contains(resp.Message, "3 warnings") {
		t.Fatalf("message = %q, want warning count", resp.Message)
	}
}

func TestConnectBulkDedupAndFallbackName(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	r := connectRouter(t)
	body, err := json.Marshal(map[string]any{
		"skipValidation":   true,
		"namePrefix":       "-bad-",
		"defaultNamespace": "team-a",
		"clusters": []map[string]any{
			{"server": "https://api.one.example.com:6443", "token": "tok-1"},
			{"server": "https://api.one.example.com:6443/", "token": "tok-dup"},
			{"server": "api.two.example.com", "token": "tok-2"},
		},
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	rec := apiPost(t, r, "/api/v1/connect/bulk", string(body))
	requireStatus(t, rec, http.StatusOK)

	var resp ConnectResult
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Clusters) != 2 {
		t.Fatalf("clusters = %d, want 2; body = %s", len(resp.Clusters), rec.Body.String())
	}
	for i, cluster := range resp.Clusters {
		if cluster.Name != fmt.Sprintf("cluster-%d", i) {
			t.Fatalf("cluster[%d].Name = %q, want cluster-%d", i, cluster.Name, i)
		}
		if cluster.Status != "unknown" || cluster.Method != "bulk" || cluster.Namespace != "team-a" {
			t.Fatalf("cluster[%d] = %#v, want unknown bulk cluster in team-a", i, cluster)
		}
	}
	if !strings.Contains(resp.Message, "2 skipped validation") {
		t.Fatalf("message = %q, want skipped validation summary", resp.Message)
	}
}

func TestConnectBulkClusterListValidationFailures(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	r := connectRouter(t)
	body, err := json.Marshal(map[string]any{
		"namePrefix":       "-bad-",
		"defaultNamespace": "team-b",
		"clusterList":      "# comment\nhttps://127.0.0.1:1\ttok-1\nhttps://127.0.0.1:2\ttok-2",
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	rec := apiPost(t, r, "/api/v1/connect/bulk", string(body))
	requireStatus(t, rec, http.StatusOK)

	var resp ConnectResult
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Clusters) != 2 {
		t.Fatalf("clusters = %d, want 2; body = %s", len(resp.Clusters), rec.Body.String())
	}
	for i, cluster := range resp.Clusters {
		if cluster.Name != fmt.Sprintf("cluster-%d", i) {
			t.Fatalf("cluster[%d].Name = %q, want cluster-%d", i, cluster.Name, i)
		}
		// The row says why: nothing answers there.
		if cluster.Status != "error" || !strings.HasPrefix(cluster.StatusMessage, "Nothing answered at "+cluster.Server) || cluster.Method != "bulk" || cluster.Namespace != "team-b" {
			t.Fatalf("cluster[%d] = %#v, want failed bulk validation result", i, cluster)
		}
	}
	if !strings.Contains(resp.Message, "2 failed") {
		t.Fatalf("message = %q, want failure summary", resp.Message)
	}
}

func TestConnectDirectoryScanRecursive(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	dir := t.TempDir()
	nestedDir := filepath.Join(dir, "nested")
	if err := os.MkdirAll(nestedDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config"), []byte(testCoverage2026KubeconfigYAML("top", "top-cluster", "top-user", "https://top.example.com", "default")), 0o644); err != nil {
		t.Fatalf("WriteFile top config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nestedDir, "nested.yaml"), []byte(testCoverage2026KubeconfigYAML("nested", "nested-cluster", "nested-user", "https://nested.example.com", "ops")), 0o644); err != nil {
		t.Fatalf("WriteFile nested config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "broken.yaml"), []byte("not: [valid"), 0o644); err != nil {
		t.Fatalf("WriteFile broken config: %v", err)
	}
	r := connectRouter(t)

	nonRecursiveRec := apiPost(t, r, "/api/v1/connect/directory", fmt.Sprintf(`{"path":%q,"skipValidation":true}`, dir))
	requireStatus(t, nonRecursiveRec, http.StatusOK)
	var nonRecursiveResp ConnectResult
	decodeAPIResponse(t, nonRecursiveRec, &nonRecursiveResp)
	if len(nonRecursiveResp.Clusters) != 1 || nonRecursiveResp.Clusters[0].Name != "top" {
		t.Fatalf("non-recursive clusters = %#v, want only top context", nonRecursiveResp.Clusters)
	}
	if !strings.Contains(nonRecursiveResp.Message, "Scanned 2 files, imported 1 context") {
		t.Fatalf("message = %q, want non-recursive summary", nonRecursiveResp.Message)
	}

	recursiveRec := apiPost(t, r, "/api/v1/connect/directory", fmt.Sprintf(`{"path":%q,"recursive":true,"skipValidation":true}`, dir))
	requireStatus(t, recursiveRec, http.StatusOK)
	var recursiveResp ConnectResult
	decodeAPIResponse(t, recursiveRec, &recursiveResp)
	if len(recursiveResp.Clusters) != 2 {
		t.Fatalf("recursive clusters = %d, want 2; body = %s", len(recursiveResp.Clusters), recursiveRec.Body.String())
	}
	if !strings.Contains(recursiveResp.Message, "Scanned 3 files, imported 2 context") {
		t.Fatalf("message = %q, want recursive summary", recursiveResp.Message)
	}
}

func TestConnectMultiKubeconfigMixedInputs(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	r := connectRouter(t)
	body, err := json.Marshal(map[string]any{
		"skipValidation": true,
		"kubeconfigs": []string{
			testCoverage2026KubeconfigYAML("valid", "valid-cluster", "valid-user", "https://valid.example.com", "prod"),
			"not: [valid",
			strings.Repeat("a", connectMaxKubeconfigSize+1),
		},
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)

	var resp ConnectResult
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Clusters) != 1 {
		t.Fatalf("clusters = %d, want 1; body = %s", len(resp.Clusters), rec.Body.String())
	}
	if resp.Clusters[0].Name != "valid" || resp.Clusters[0].Status != "unknown" {
		t.Fatalf("cluster = %#v, want valid unknown cluster", resp.Clusters[0])
	}
	if !strings.Contains(resp.Message, "(2 left out)") || len(resp.Warnings) != 2 {
		t.Fatalf("message = %q, warnings %+v, want the 2 files left out, each with why", resp.Message, resp.Warnings)
	}
}

func TestConnectSSOInitSanitizesForwardedHost(t *testing.T) {
	r, ch := connectRouterAndHandler(t)
	baseURL := ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/.well-known/openid-configuration" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"authorization_endpoint":%q,"token_endpoint":%q,"issuer":%q}`,
			baseURL+"/oauth/authorize", baseURL+"/oauth/token", baseURL)
	}))
	defer srv.Close()
	baseURL = srv.URL
	ch.ssoHTTPClient = srv.Client()

	body, err := json.Marshal(map[string]any{
		"issuerURL":   srv.URL,
		"clientID":    "client-123",
		"scopes":      "openid,profile,email",
		"clusterList": "cluster-a.example.com   alpha\ncluster-b.example.com",
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/connect/sso", strings.NewReader(string(body)))
	req.Host = "kubeglass.local"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Forwarded-Host", "evil.com/path")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)

	var resp SSOInitResponse
	decodeAPIResponse(t, rec, &resp)
	if resp.State == "" || resp.AuthURL == "" {
		t.Fatalf("response = %#v, want auth URL and state", resp)
	}
	parsed, err := url.Parse(resp.AuthURL)
	if err != nil {
		t.Fatalf("Parse auth URL: %v", err)
	}
	redirectURI := parsed.Query().Get("redirect_uri")
	if redirectURI != "https://kubeglass.local/api/v1/connect/sso/callback" {
		t.Fatalf("redirect_uri = %q, want sanitized host", redirectURI)
	}
	if parsed.Query().Get("scope") != "openid profile email" {
		t.Fatalf("scope = %q, want openid profile email", parsed.Query().Get("scope"))
	}
	ch.ssoMu.Lock()
	session, ok := ch.ssoSessions[resp.State]
	ch.ssoMu.Unlock()
	if !ok {
		t.Fatal("expected SSO session to be stored")
	}
	if session.RedirectURI != redirectURI || len(session.Clusters) != 2 || session.DefaultNs != "default" {
		t.Fatalf("session = %#v, want stored redirect URI and clusters", session)
	}
}

func TestConnectSSOCallbackSuccessWithFailedClusterProbes(t *testing.T) {
	kubeconfigPath := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", kubeconfigPath)
	if err := os.WriteFile(kubeconfigPath, []byte("apiVersion: v1\nkind: Config\nclusters: []\nusers: []\ncontexts: []\ncurrent-context: \"\"\n"), 0o644); err != nil {
		t.Fatalf("WriteFile kubeconfig: %v", err)
	}
	r, ch := connectRouterAndHandler(t)
	baseURL := ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"token_endpoint":%q}`, baseURL+"/oauth/token")
		case "/oauth/token":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id_token":"id-token-123","refresh_token":"refresh-token-xyz","token_type":"Bearer","expires_in":3600}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	baseURL = srv.URL
	ch.ssoHTTPClient = srv.Client()

	state := "success-state-123"
	ch.ssoMu.Lock()
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL:     srv.URL,
		ClientID:      "client-123",
		ClientSecret:  "secret-123",
		Clusters:      []SSOClusterEntry{{Server: "https://127.0.0.1:1"}, {Server: "https://127.0.0.1:2"}},
		NamePrefix:    "-bad-",
		DefaultNs:     "team-a",
		RedirectURI:   "https://kubeglass.local/api/v1/connect/sso/callback",
		CreatedAt:     time.Now(),
		SkipTLSVerify: true,
	}
	ch.ssoMu.Unlock()

	rec := apiPost(t, r, "/api/v1/connect/sso/callback", `{"code":"auth-code-123","state":"success-state-123"}`)
	requireStatus(t, rec, http.StatusOK)

	var resp ConnectResult
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Clusters) != 2 {
		t.Fatalf("clusters = %d, want 2; body = %s", len(resp.Clusters), rec.Body.String())
	}
	for i, cluster := range resp.Clusters {
		if cluster.Name != fmt.Sprintf("sso-cluster-%d", i) {
			t.Fatalf("cluster[%d].Name = %q, want sso-cluster-%d", i, cluster.Name, i)
		}
		if cluster.Method != "sso" || cluster.Status != "error" || cluster.Namespace != "team-a" {
			t.Fatalf("cluster[%d] = %#v, want failed sso cluster result", i, cluster)
		}
	}
	if !strings.Contains(resp.Message, "Connected 0 cluster(s) via SSO") || !strings.Contains(resp.Message, "Refresh token saved") {
		t.Fatalf("message = %q, want SSO summary with refresh token note", resp.Message)
	}
	ch.ssoMu.Lock()
	_, exists := ch.ssoSessions[state]
	ch.ssoMu.Unlock()
	if exists {
		t.Fatal("expected SSO session to be consumed after callback")
	}
}

func TestFleetProbeClusterHealthClientUnavailable(t *testing.T) {
	t.Parallel()
	h, _ := testFleetRouter()
	result := h.clusterHealth(context.Background(), "missing-context")
	if result.Status != "unreachable" {
		t.Fatalf("status = %q, want unreachable", result.Status)
	}
	if result.Error != "failed to obtain client" {
		t.Fatalf("error = %q, want failed to obtain client", result.Error)
	}
}

func TestFleetProbeClusterHealthNodeListFailure(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	cs.PrependReactor("list", "nodes", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "nodes"}, "", fmt.Errorf("rbac denied"))
	})
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	k8s.RegisterTestClusterClient(km, "rbac-cluster", cs, nil)
	h := NewFleetHandler(km, nil, nil)

	result := h.clusterHealth(context.Background(), "rbac-cluster")
	if result.Status != "warning" {
		t.Fatalf("status = %q, want warning", result.Status)
	}
	if result.Error != "cannot list nodes" {
		t.Fatalf("error = %q, want cannot list nodes", result.Error)
	}
	if result.Version == "" {
		t.Fatal("expected version to be populated before node-list failure")
	}
}

func TestFleetProbeClusterHealthCriticalCrashLoop(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset(
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "default"},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{
					RestartCount: 12,
					State:        corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				}},
			},
		},
	)
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	k8s.RegisterTestClusterClient(km, "critical-cluster", cs, nil)
	h := NewFleetHandler(km, nil, nil)

	result := h.clusterHealth(context.Background(), "critical-cluster")
	if result.Status != "critical" {
		t.Fatalf("status = %q, want critical", result.Status)
	}
	if result.PodCount != 1 || result.WarningCount < 1 || result.CrashLoopCount != 1 {
		t.Fatalf("result = %#v, want warning/crashloop counts", result)
	}
	if result.NodeCount != 1 || result.ReadyNodeCount != 0 {
		t.Fatalf("result = %#v, want one unready node", result)
	}
}

func TestFleetBuildHealthAggregatesContexts(t *testing.T) {
	kubeconfigPath := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", kubeconfigPath)
	kubeconfig := testCoverage2026MultiContextKubeconfig([]struct {
		Context   string
		Cluster   string
		User      string
		ServerURL string
		Namespace string
	}{
		{Context: "prod-eks-us-east-1", Cluster: "prod-cluster", User: "prod-user", ServerURL: "https://prod.eks.us-east-1.example.com", Namespace: "default"},
		{Context: "stage-gke-europe-west1", Cluster: "stage-cluster", User: "stage-user", ServerURL: "https://stage.gke.europe-west1.example.com", Namespace: "default"},
	})
	if err := os.WriteFile(kubeconfigPath, []byte(kubeconfig), 0o644); err != nil {
		t.Fatalf("WriteFile kubeconfig: %v", err)
	}

	healthyClient := fake.NewSimpleClientset(
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "healthy-node"}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "healthy-pod", Namespace: "default"}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	)
	warningClient := fake.NewSimpleClientset(
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "warning-node"}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}},
	)
	warningClient.PrependReactor("list", "pods", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, fmt.Errorf("pods forbidden")
	})
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	k8s.RegisterTestClusterClient(km, "prod-eks-us-east-1", healthyClient, nil)
	k8s.RegisterTestClusterClient(km, "stage-gke-europe-west1", warningClient, nil)
	h := NewFleetHandler(km, nil, nil)

	resp, err := h.buildFleetHealth(context.Background())
	if err != nil {
		t.Fatalf("buildFleetHealth: %v", err)
	}
	if resp.Summary.TotalClusters != 2 || resp.Summary.HealthyClusters != 1 || resp.Summary.WarningClusters != 1 {
		t.Fatalf("summary = %#v, want one healthy and one warning cluster", resp.Summary)
	}
	if len(resp.Clusters) != 2 || resp.Clusters[0].Status != "warning" || resp.Clusters[1].Status != "healthy" {
		t.Fatalf("clusters = %#v, want warning sorted before healthy", resp.Clusters)
	}
	if resp.ProviderDistribution["kubernetes"] != 2 {
		t.Fatalf("provider distribution = %#v, want kubernetes=2 with fake clients", resp.ProviderDistribution)
	}
	if resp.RegionDistribution["us-east-1"] != 1 || resp.RegionDistribution["europe-west1"] != 1 {
		t.Fatalf("region distribution = %#v, want both regions counted", resp.RegionDistribution)
	}
	if len(resp.Regions) != 2 {
		t.Fatalf("regions = %#v, want two region summaries", resp.Regions)
	}
}

func TestGitOpsProviderEmptyEndpoints(t *testing.T) {
	t.Parallel()
	r := testGitOpsProviderRouter()
	tests := []struct {
		path           string
		wantTotal      string
		wantDataMarker string
	}{
		{path: "/api/v1/gitops/providers", wantDataMarker: `"data":[]`},
		{path: "/api/v1/gitops/providers/apps", wantTotal: `"total":0`, wantDataMarker: `"data":[]`},
		{path: "/api/v1/gitops/providers/sources", wantDataMarker: `"data":[]`},
		{path: "/api/v1/gitops/providers/ownership", wantTotal: `"total":0`, wantDataMarker: `"data":[]`},
		{path: "/api/v1/gitops/providers/clusters", wantTotal: `"total":0`, wantDataMarker: `"data":[]`},
		{path: "/api/v1/gitops/providers/topology", wantTotal: `"total":0`, wantDataMarker: `"data":[]`},
	}

	for _, tt := range tests {
		t.Run(tt.path, func(t *testing.T) {
			rec := apiGet(t, r, tt.path)
			requireStatus(t, rec, http.StatusOK)
			if tt.wantDataMarker != "" && !strings.Contains(rec.Body.String(), tt.wantDataMarker) {
				t.Fatalf("body = %s, want %s", rec.Body.String(), tt.wantDataMarker)
			}
			if tt.wantTotal != "" && !strings.Contains(rec.Body.String(), tt.wantTotal) {
				t.Fatalf("body = %s, want %s", rec.Body.String(), tt.wantTotal)
			}
		})
	}

	refreshRec := apiPost(t, r, "/api/v1/gitops/providers/refresh", "")
	requireStatus(t, refreshRec, http.StatusOK)
	if !strings.Contains(refreshRec.Body.String(), "GitOps provider discovery refreshed") {
		t.Fatalf("refresh body = %s, want refreshed message", refreshRec.Body.String())
	}
}

func TestGitOpsProviderApplicationRoutesNotFound(t *testing.T) {
	t.Parallel()
	r := testGitOpsProviderRouter()

	getPaths := []string{
		"/api/v1/gitops/providers/apps/default/demo/tree",
		"/api/v1/gitops/providers/apps/default/demo/events",
		"/api/v1/gitops/providers/apps/default/demo/history",
	}
	for _, path := range getPaths {
		t.Run(path, func(t *testing.T) {
			rec := apiGet(t, r, path)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, http.StatusNotFound, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), ErrCodeNotFound) {
				t.Fatalf("body = %s, want not_found", rec.Body.String())
			}
		})
	}

	postTests := []struct {
		path string
		body string
	}{
		{path: "/api/v1/gitops/providers/apps/default/demo/sync", body: `{}`},
		{path: "/api/v1/gitops/providers/apps/default/demo/refresh?hard=true", body: ``},
		{path: "/api/v1/gitops/providers/apps/default/demo/terminate", body: ``},
		{path: "/api/v1/gitops/providers/apps/default/demo/rollback?revision=7", body: ``},
	}
	for _, tt := range postTests {
		t.Run(tt.path, func(t *testing.T) {
			rec := apiPost(t, r, tt.path, tt.body)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, http.StatusNotFound, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), ErrCodeNotFound) {
				t.Fatalf("body = %s, want not_found", rec.Body.String())
			}
		})
	}
}

func TestDebugPodDefaultsAndTargetSuccess(t *testing.T) {
	t.Parallel()
	h, r := testFullAPIRouter(t, testK8sObjects()...)
	fakeClientset, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("expected fake clientset")
	}

	var updatedPod *corev1.Pod
	fakeClientset.PrependReactor("patch", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
		if action.GetSubresource() != "ephemeralcontainers" {
			return false, nil, nil
		}
		patchAction, ok := action.(ktesting.PatchAction)
		if !ok {
			t.Fatalf("unexpected action type %T", action)
		}
		pod := &corev1.Pod{}
		if err := json.Unmarshal(patchAction.GetPatch(), pod); err != nil {
			t.Fatalf("patch %s: %v", patchAction.GetPatch(), err)
		}
		updatedPod = pod
		return true, pod, nil
	})

	rec := apiPost(t, r, "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/debug", `{"target":"web"}`)
	requireStatus(t, rec, http.StatusCreated)

	var resp DebugPodResponse
	decodeAPIResponse(t, rec, &resp)
	if !strings.HasPrefix(resp.ContainerName, "debugger-") {
		t.Fatalf("containerName = %q, want debugger- prefix", resp.ContainerName)
	}
	if resp.PodName != "web-frontend-abc12-x1" || resp.Namespace != "default" || resp.Image != "busybox:latest" {
		t.Fatalf("response = %#v, want default image and selected pod", resp)
	}
	if updatedPod == nil || len(updatedPod.Spec.EphemeralContainers) == 0 {
		t.Fatalf("updatedPod = %#v, want ephemeral container appended", updatedPod)
	}
	ec := updatedPod.Spec.EphemeralContainers[len(updatedPod.Spec.EphemeralContainers)-1]
	if ec.Image != "busybox:latest" || ec.TargetContainerName != "web" || len(ec.Command) != 1 || ec.Command[0] != "/bin/sh" {
		t.Fatalf("ephemeral container = %#v, want default shell and target container", ec)
	}
}

func TestDebugPodValidationErrors(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	invalidJSONRec := apiPost(t, r, "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/debug", `{`)
	if invalidJSONRec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body = %s", invalidJSONRec.Code, http.StatusBadRequest, invalidJSONRec.Body.String())
	}
	if !strings.Contains(invalidJSONRec.Body.String(), ErrCodeInvalidBody) {
		t.Fatalf("body = %s, want invalid_body", invalidJSONRec.Body.String())
	}

	invalidTargetRec := apiPost(t, r, "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/debug", `{"target":"BAD TARGET"}`)
	if invalidTargetRec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body = %s", invalidTargetRec.Code, http.StatusBadRequest, invalidTargetRec.Body.String())
	}
	if !strings.Contains(invalidTargetRec.Body.String(), "invalid target container name") {
		t.Fatalf("body = %s, want invalid target message", invalidTargetRec.Body.String())
	}
}

func TestNodeShellPermissionDenied(t *testing.T) {
	t.Parallel()
	h, r := testFullAPIRouter(t, testK8sObjects()...)
	h.config.EnableNodeShell = true
	fakeClientset, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("expected fake clientset")
	}
	fakeClientset.PrependReactor("create", "selfsubjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
		review := &authorizationv1.SelfSubjectAccessReview{}
		review.Status.Allowed = false
		return true, review, nil
	})

	rec := apiPost(t, r, "/api/v1/nodes/node-1/shell", "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d; body = %s", rec.Code, http.StatusForbidden, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), ErrCodeInsufficientPermissions) {
		t.Fatalf("body = %s, want insufficient permissions", rec.Body.String())
	}
}

func TestNodeShellRejectsInvalidImageEnv(t *testing.T) {
	t.Setenv("KUBEGLASS_NODE_SHELL_IMAGE", "not a valid image")
	h, r := testFullAPIRouter(t, testK8sObjects()...)
	h.config.EnableNodeShell = true
	fakeClientset, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("expected fake clientset")
	}
	fakeClientset.PrependReactor("create", "selfsubjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
		review := &authorizationv1.SelfSubjectAccessReview{}
		review.Status.Allowed = true
		return true, review, nil
	})

	rec := apiPost(t, r, "/api/v1/nodes/node-1/shell", "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body = %s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "invalid node shell image reference") {
		t.Fatalf("body = %s, want invalid node shell image message", rec.Body.String())
	}
}

func TestNodeShellCreatesNamespaceAndPod(t *testing.T) {
	t.Parallel()
	h, r := testFullAPIRouter(t, testK8sObjects()...)
	h.config.EnableNodeShell = true
	stopCh := make(chan struct{})
	h.stopCh = stopCh
	t.Cleanup(func() { close(stopCh) })
	tracker := nodeshell.NewTracker(zerolog.Nop())
	h.SetNodeShells(tracker, "0123456789abcdef")
	fakeClientset, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("expected fake clientset")
	}

	var createdPod *corev1.Pod
	fakeClientset.PrependReactor("create", "selfsubjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
		review := &authorizationv1.SelfSubjectAccessReview{}
		review.Status.Allowed = true
		return true, review, nil
	})
	fakeClientset.PrependReactor("create", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
		createAction, ok := action.(ktesting.CreateAction)
		if !ok {
			t.Fatalf("unexpected action type %T", action)
		}
		pod, ok := createAction.GetObject().(*corev1.Pod)
		if !ok {
			t.Fatalf("unexpected object type %T", createAction.GetObject())
		}
		createdPod = pod.DeepCopy()
		return false, nil, nil
	})

	rec := apiPost(t, r, "/api/v1/nodes/node-1/shell", "")
	requireStatus(t, rec, http.StatusCreated)

	var resp NodeShellResponse
	decodeAPIResponse(t, rec, &resp)
	if resp.Namespace != nodeShellNamespace || resp.ContainerName != "shell" {
		t.Fatalf("response = %#v, want node shell namespace and container", resp)
	}
	if !strings.HasPrefix(resp.PodName, "kubeglass-node-shell-node-1-") {
		t.Fatalf("podName = %q, want kubeglass node shell prefix", resp.PodName)
	}
	if createdPod == nil {
		t.Fatal("expected node shell pod creation to be captured")
	}
	if createdPod.Spec.NodeName != "node-1" || !createdPod.Spec.HostPID || !createdPod.Spec.HostNetwork {
		t.Fatalf("pod spec = %#v, want host-level node shell scheduling", createdPod.Spec)
	}
	if len(createdPod.Spec.Containers) != 1 || createdPod.Spec.Containers[0].Name != "shell" {
		t.Fatalf("containers = %#v, want single shell container", createdPod.Spec.Containers)
	}
	if !strings.Contains(createdPod.Spec.Containers[0].Image, "alpine:3.19@sha256:") {
		t.Fatalf("image = %q, want default pinned alpine image", createdPod.Spec.Containers[0].Image)
	}
	// The pod only waits; each terminal on it runs the shell on the node.
	if c := createdPod.Spec.Containers[0]; len(c.Command) != 2 || c.Command[0] != "sleep" || c.Stdin || c.TTY {
		t.Fatalf("container = %#v, want one that sleeps, without stdin", c)
	}
	if createdPod.Labels[nodeshell.LabelInstance] != "0123456789abcdef" || !nodeshell.IsNodeShell(createdPod.Labels) {
		t.Fatalf("labels = %v", createdPod.Labels)
	}
	if !tracker.Known(nodeshell.Key{Cluster: h.kubeManager.CurrentContext(), Namespace: nodeShellNamespace, Name: resp.PodName}) {
		t.Fatal("the pod isn't tracked, so nothing deletes it when its terminal closes")
	}
	if _, err := fakeClientset.CoreV1().Namespaces().Get(context.Background(), nodeShellNamespace, metav1.GetOptions{}); err != nil {
		t.Fatalf("expected namespace %q to be created: %v", nodeShellNamespace, err)
	}
}
