// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/session"
)

// connectRouterAndHandler creates a router with ConnectHandler registered and
// also returns the handler so tests can manipulate internal state (e.g. ssoSessions).
func connectRouterAndHandler(t *testing.T, objs ...runtime.Object) (*http.ServeMux, *ConnectHandler) {
	t.Helper()
	fakeClientset := fake.NewSimpleClientset(objs...)
	scheme := runtime.NewScheme()
	fakeDynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{})
	km := k8s.NewTestKubeManager(fakeClientset, fakeDynClient)
	sr := session.NewRegistry(km, "")
	r := http.NewServeMux()
	api := r
	ch := NewConnectHandler(km, sr)
	ch.RegisterRoutes(api)
	return r, ch
}

// connectRouter creates a router with only ConnectHandler registered.
func connectRouter(t *testing.T, objs ...runtime.Object) *http.ServeMux {
	t.Helper()
	r, _ := connectRouterAndHandler(t, objs...)
	return r
}

func TestDeriveContextName(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		server string
		want   string
	}{
		{"https with port", "https://api.prod.example.com:6443", "prod-example-com"},
		{"http no port", "http://kubernetes.default.svc", "default-svc"},
		{"bare IP", "https://192.168.1.100:6443", "192-168-1-100"},
		{"strip api prefix", "https://api.cluster.local:443", "cluster-local"},
		{"strip kubernetes prefix", "https://kubernetes.myhost.com", "myhost-com"},
		{"empty gives cluster", "", "cluster"},
		{"long name truncated", "https://api." + strings.Repeat("abcdefghij.", 10) + "com:6443", ""},
		{"special chars replaced", "https://my_cluster@org:6443", "my-cluster-org"},
		{"uppercase lowercased", "https://MY-CLUSTER.EXAMPLE.COM", "my-cluster-example-com"},
		{"trailing hyphens trimmed", "https://---test---:6443", "test"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := deriveContextName(tt.server)

			if tt.want == "" {
				// Just check it doesn't panic and returns something ≤63 chars.
				if len(got) > 63 {
					t.Errorf("deriveContextName(%q) returned %d chars, want ≤63", tt.server, len(got))
				}
				return
			}
			if got != tt.want {
				t.Errorf("deriveContextName(%q) = %q, want %q", tt.server, got, tt.want)
			}
		})
	}
}

func TestIsValidContextName(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		input string
		want  bool
	}{
		{"simple", "my-cluster", true},
		{"single char", "a", true},
		{"with dots", "arn:aws:eks:us-east-1:123456:cluster/my-cluster", true},
		{"with at sign", "user@cluster", true},
		{"with colon", "gke_project_zone_cluster", true},
		{"empty", "", false},
		{"starts with hyphen", "-bad", false},
		{"ends with hyphen", "bad-", false},
		{"spaces", "my cluster", false},
		{"too long", strings.Repeat("a", 255), false},
		{"max length", strings.Repeat("a", 254), true},
		{"single digit", "1", true},
		{"two chars", "ab", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := isValidContextName(tt.input)
			if got != tt.want {
				t.Errorf("isValidContextName(%q) = %v, want %v", tt.input, got, tt.want)
			}
		})
	}
}

func TestDetectProviderFromVersion(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		gitVersion string
		want       string
	}{
		{"EKS", "v1.28.2-eks-a5df82a", "eks"},
		{"GKE", "v1.28.3-gke.1286000", "gke"},
		{"AKS", "v1.28.0-aks-1", "aks"},
		{"Rancher RKE2", "v1.28.3+rke2r1", "rancher"},
		{"K3s", "v1.28.3+k3s1", "k3s"},
		{"K0s", "v1.28.3+k0s.0", "k0s"},
		{"Minikube", "v1.28.3+minikube", "minikube"},
		{"Vanilla", "v1.28.3", "kubernetes"},
		{"Empty", "", "kubernetes"},
		{"case insensitive EKS", "v1.28-EKS", "eks"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := detectProviderFromVersion(tt.gitVersion)
			if got != tt.want {
				t.Errorf("detectProviderFromVersion(%q) = %q, want %q", tt.gitVersion, got, tt.want)
			}
		})
	}
}

func TestParseBulkClusterList(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		wantLen int
		wantErr bool
	}{
		{"two fields server+token", "https://api.example.com:6443\tmy-token", 1, false},
		{"three fields server+token+name", "https://api.example.com:6443\tmy-token\tmy-cluster", 1, false},
		{"multiple lines", "https://api1.example.com\ttok1\nhttps://api2.example.com\ttok2", 2, false},
		{"with empty lines", "https://api1.example.com\ttok1\n\n\nhttps://api2.example.com\ttok2", 2, false},
		{"with comments", "# comment\nhttps://api1.example.com\ttok1", 1, false},
		{"comma delimited", "https://api.example.com,my-token,cluster1", 1, false},
		{"double-space delimited", "https://api.example.com  my-token  cluster1", 1, false},
		{"single field is error", "only-one-field", 0, true},
		{"empty returns empty", "", 0, false},
		{"only comments returns empty", "# comment\n# another", 0, false},
		{"only whitespace returns empty", "  \n  \n  ", 0, false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := parseBulkClusterList(tt.input)
			if (err != nil) != tt.wantErr {
				t.Fatalf("parseBulkClusterList() error = %v, wantErr %v", err, tt.wantErr)
			}
			if err == nil && len(got) != tt.wantLen {
				t.Errorf("parseBulkClusterList() returned %d entries, want %d", len(got), tt.wantLen)
			}
		})
	}
}

// HTTP-level handler tests

func TestConnect_GetMethods(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/methods")
	requireStatus(t, rec, http.StatusOK)
	body := rec.Body.String()
	for _, want := range []string{"token", "kubeconfig", "serviceaccount", "bulk", "bootstrap", "sso", "directory", "multikubeconfig"} {
		if !strings.Contains(body, want) {
			t.Errorf("GET /connect/methods: missing method %q", want)
		}
	}
}

func TestConnect_TokenValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{not valid json`, http.StatusBadRequest},
		{"empty body", `{}`, http.StatusBadRequest},
		{"missing token", `{"server":"https://example.com"}`, http.StatusBadRequest},
		{"missing server", `{"token":"abc"}`, http.StatusBadRequest},
		{"token too long", `{"server":"https://example.com","token":"` + strings.Repeat("a", 16385) + `"}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/token", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_KubeconfigValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `not json`, http.StatusBadRequest},
		{"empty kubeconfig", `{"kubeconfig":""}`, http.StatusBadRequest},
		{"kubeconfig too large", `{"kubeconfig":"` + strings.Repeat("x", 1<<20+1) + `"}`, http.StatusBadRequest},
		{"no contexts", `{"kubeconfig":"apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []"}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/kubeconfig", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_BulkValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{bad`, http.StatusBadRequest},
		{"empty clusters", `{}`, http.StatusBadRequest},
		{"cluster without server", `{"clusters":[{"token":"t"}]}`, http.StatusBadRequest},
		{"cluster without token", `{"clusters":[{"server":"https://example.com"}]}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/bulk", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_BootstrapValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{bad`, http.StatusBadRequest},
		{"empty body", `{}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/bootstrap", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_SSOInitValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{bad`, http.StatusBadRequest},
		{"missing issuer URL", `{"clientID":"abc"}`, http.StatusBadRequest},
		{"missing client ID", `{"issuerURL":"https://example.com"}`, http.StatusBadRequest},
		{"missing clusters", `{"issuerURL":"https://example.com","clientID":"abc"}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/sso", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_SSOStatusNoSession(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/sso/status?state=nonexistent")
	requireStatus(t, rec, http.StatusOK)
	if !strings.Contains(rec.Body.String(), "unknown") {
		t.Error("expected status=unknown for non-existent SSO state")
	}
}

func TestConnect_DirectoryScanValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{bad`, http.StatusBadRequest},
		{"empty path", `{"path":""}`, http.StatusBadRequest},
		{"relative path", `{"path":"relative/path"}`, http.StatusBadRequest},
		{"nonexistent dir", `{"path":"/nonexistent/dir/that/does/not/exist"}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/directory", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_DirectoryValidDir(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/directory", `{"path":"`+tmpDir+`"}`)
	// Empty dir -> returns 404 (no kubeconfig files found)
	requireStatus(t, rec, http.StatusNotFound)
}

func TestConnect_MultiKubeconfigValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{bad`, http.StatusBadRequest},
		{"empty list", `{"kubeconfigs":[]}`, http.StatusBadRequest},
		{"null", `{}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_DisconnectNonexistent(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiDelete(t, r, "/api/v1/connect/clusters/nonexistent-ctx")
	if rec.Code == http.StatusOK {
		t.Error("disconnect of nonexistent context should not succeed")
	}
}

func TestConnect_ServiceAccountValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"invalid JSON", `{bad`, http.StatusBadRequest},
		{"missing name", `{"namespace":"default"}`, http.StatusBadRequest},
		{"missing namespace", `{"name":"my-sa"}`, http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/serviceaccount", tc.body)
			requireStatus(t, rec, tc.wantStatus)
		})
	}
}

func TestConnect_ServiceAccountNotFound(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/serviceaccount", `{"name":"nonexistent","namespace":"default"}`)
	requireStatus(t, rec, http.StatusNotFound)
}

func TestConnect_ServiceAccountExists(t *testing.T) {
	t.Parallel()
	sa := &corev1.ServiceAccount{
		ObjectMeta: metav1.ObjectMeta{Name: "test-sa", Namespace: "default"},
	}
	r := connectRouter(t, sa)
	rec := apiPost(t, r, "/api/v1/connect/serviceaccount", `{"name":"test-sa","namespace":"default"}`)
	// Fake clientset may not support CreateToken - accept 200 or 500
	if rec.Code != http.StatusInternalServerError && rec.Code != http.StatusOK {
		t.Errorf("unexpected status %d for SA token creation", rec.Code)
	}
}

// SSO callback handler tests

// ssoDoneOf is where the identity provider's tab was sent, and the query.
func ssoDoneOf(t *testing.T, rec *httptest.ResponseRecorder) url.Values {
	t.Helper()
	requireStatus(t, rec, http.StatusSeeOther)
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || loc.Path != "/connect/sso-done" {
		t.Fatalf("sent to %q", rec.Header().Get("Location"))
	}
	return loc.Query()
}

// The tab is sent to the app's page, which says how it went in the
// user's language, with the provider's error for it to show.
func TestConnect_SSOCallbackGET_ErrorParam(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/sso/callback?error=access_denied&error_description=user+denied+consent")
	q := ssoDoneOf(t, rec)
	if q.Get("result") != "failed" || q.Get("error") != "access_denied" || q.Get("detail") != "user denied consent" {
		t.Errorf("query %v", q)
	}
}

func TestConnect_SSOCallbackGET_MissingParams(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name string
		url  string
	}{
		{"no params", "/api/v1/connect/sso/callback"},
		{"code only", "/api/v1/connect/sso/callback?code=abc"},
		{"state only", "/api/v1/connect/sso/callback?state=xyz"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if q := ssoDoneOf(t, apiGet(t, r, tc.url)); q.Get("result") != "invalid" {
				t.Errorf("query %v", q)
			}
		})
	}
}

func TestConnect_SSOCallbackGET_UnknownState(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	if q := ssoDoneOf(t, apiGet(t, r, "/api/v1/connect/sso/callback?code=authcode123&state=nonexistent-state")); q.Get("result") != "expired" {
		t.Errorf("query %v", q)
	}
}

func TestConnect_SSOCallbackGET_ValidCodeState(t *testing.T) {
	t.Parallel()
	r, ch := connectRouterAndHandler(t)

	state := "test-state-12345678"
	ch.ssoMu.Lock()
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL: "https://idp.example.com",
		ClientID:  "my-client",
		CreatedAt: time.Now(),
	}
	ch.ssoMu.Unlock()

	if q := ssoDoneOf(t, apiGet(t, r, "/api/v1/connect/sso/callback?code=authcode-xyz&state="+state)); len(q) != 1 || q.Get("result") != "ok" {
		t.Errorf("query %v", q)
	}

	// Verify the code was stored in the session.
	ch.ssoMu.Lock()
	sess := ch.ssoSessions[state]
	ch.ssoMu.Unlock()
	if sess == nil {
		t.Fatal("session should still exist after GET callback")
	}
	if sess.Code != "authcode-xyz" {
		t.Errorf("session.Code = %q, want %q", sess.Code, "authcode-xyz")
	}
}

// SSO status handler tests (with seeded sessions)

func TestConnect_SSOStatus_MissingState(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/sso/status")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSOStatus_Pending(t *testing.T) {
	t.Parallel()
	r, ch := connectRouterAndHandler(t)

	state := "pending-state-abc"
	ch.ssoMu.Lock()
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL: "https://idp.example.com",
		ClientID:  "client",
		CreatedAt: time.Now(),
	}
	ch.ssoMu.Unlock()

	rec := apiGet(t, r, "/api/v1/connect/sso/status?state="+state)
	requireStatus(t, rec, http.StatusOK)
	body := rec.Body.String()
	if !strings.Contains(body, "pending") {
		t.Error("expected status=pending for session without code")
	}
}

func TestConnect_SSOStatus_Ready(t *testing.T) {
	t.Parallel()
	r, ch := connectRouterAndHandler(t)

	state := "ready-state-abc"
	ch.ssoMu.Lock()
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL: "https://idp.example.com",
		ClientID:  "client",
		CreatedAt: time.Now(),
		Code:      "my-auth-code",
	}
	ch.ssoMu.Unlock()

	rec := apiGet(t, r, "/api/v1/connect/sso/status?state="+state)
	requireStatus(t, rec, http.StatusOK)
	body := rec.Body.String()
	if !strings.Contains(body, "ready") {
		t.Error("expected status=ready for session with code")
	}
	if !strings.Contains(body, "my-auth-code") {
		t.Error("expected code in ready response")
	}
}

// SSO POST callback handler tests

func TestConnect_SSOCallbackPOST_InvalidJSON(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso/callback", `{bad json`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSOCallbackPOST_MissingFields(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)

	tests := []struct {
		name string
		body string
	}{
		{"empty body", `{}`},
		{"code only", `{"code":"abc"}`},
		{"state only", `{"state":"xyz"}`},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := apiPost(t, r, "/api/v1/connect/sso/callback", tc.body)
			requireStatus(t, rec, http.StatusBadRequest)
		})
	}
}

func TestConnect_SSOCallbackPOST_UnknownState(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso/callback", `{"code":"abc","state":"nonexistent"}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "invalid_state") {
		t.Error("expected invalid_state error for unknown state")
	}
}

func TestConnect_SSOCallbackPOST_ExpiredSession(t *testing.T) {
	t.Parallel()
	r, ch := connectRouterAndHandler(t)

	state := "expired-state-123"
	ch.ssoMu.Lock()
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL: "https://idp.example.com",
		ClientID:  "client",
		CreatedAt: time.Now().Add(-15 * time.Minute), // 15 min ago - exceeds 10 min limit
	}
	ch.ssoMu.Unlock()

	rec := apiPost(t, r, "/api/v1/connect/sso/callback", `{"code":"abc","state":"`+state+`"}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "session_expired") {
		t.Error("expected session_expired error for old session")
	}

	// Verify the session was consumed (removed from map).
	ch.ssoMu.Lock()
	_, exists := ch.ssoSessions[state]
	ch.ssoMu.Unlock()
	if exists {
		t.Error("expired session should have been consumed (deleted) from map")
	}
}

func TestConnect_SSOCallbackPOST_DiscoveryFails(t *testing.T) {
	t.Parallel()
	r, ch := connectRouterAndHandler(t)

	state := "disc-fail-state"
	ch.ssoMu.Lock()
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL: "https://127.0.0.1:1", // unreachable - discovery will fail
		ClientID:  "client",
		CreatedAt: time.Now(),
		Clusters:  []SSOClusterEntry{{Server: "https://k8s.example.com"}},
	}
	ch.ssoMu.Unlock()

	rec := apiPost(t, r, "/api/v1/connect/sso/callback", `{"code":"abc","state":"`+state+`"}`)
	requireStatus(t, rec, http.StatusBadGateway)
}

// Additional connect handler validation tests

func TestConnect_TokenInvalidName(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token",
		`{"server":"https://example.com","token":"tok","name":"-invalid-"}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "invalid_name") {
		t.Error("expected invalid_name error for bad context name")
	}
}

func TestConnect_TokenValidServer(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	// Valid fields but cluster is unreachable - should fail at probe/validation.
	rec := apiPost(t, r, "/api/v1/connect/token",
		`{"server":"https://127.0.0.1:1","token":"tok"}`)
	// Nothing answers there: a gateway error, never 401, which the
	// browser takes for its own sign-in having ended.
	requireStatus(t, rec, http.StatusBadGateway)
}

func TestConnect_BulkTokenTooLong(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	longToken := strings.Repeat("a", 16385)
	body := `{"clusters":[{"server":"https://example.com","token":"` + longToken + `"}]}`
	rec := apiPost(t, r, "/api/v1/connect/bulk", body)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "token_too_long") {
		t.Error("expected token_too_long error for oversized token in bulk connect")
	}
}

func TestConnect_BulkMissingServer(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bulk", `{"clusters":[{"server":"","token":"tok"}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "missing_server") {
		t.Error("expected missing_server error")
	}
}

func TestConnect_BulkWithClusterList(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	// clusterList text format - two fields, server+token
	rec := apiPost(t, r, "/api/v1/connect/bulk",
		`{"clusterList":"https://127.0.0.1:1\ttok1\nhttps://127.0.0.1:2\ttok2","skipValidation":true}`)
	// These will fail to connect but should get past validation. Accept 200 or 500.
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 200 or 500 for bulk with clusterList, got %d", rec.Code)
	}
}

func TestConnect_BootstrapMissingServer(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bootstrap",
		`{"clusters":[{"server":"","token":"tok"}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "missing_server") {
		t.Error("expected missing_server error for bootstrap")
	}
}

func TestConnect_BootstrapMissingToken(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bootstrap",
		`{"clusters":[{"server":"https://example.com","token":""}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if !strings.Contains(rec.Body.String(), "missing_token") {
		t.Error("expected missing_token error for bootstrap")
	}
}

func TestConnect_BootstrapWithClusterList(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bootstrap",
		`{"clusterList":"https://127.0.0.1:1\ttok1"}`)
	// Will fail at probe stage - accept 200 or 500
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 200 or 500 for bootstrap with clusterList, got %d", rec.Code)
	}
}

func TestConnect_MultiKubeconfigOversized(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	huge := strings.Repeat("x", 1<<20+1) // > 1 MiB
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig",
		`{"kubeconfigs":["`+huge+`"]}`)
	// Returns 200 with parse errors (oversized file is skipped, not rejected).
	// May also return 500 depending on kubeconfig save.
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 200 or 500 for multi-kubeconfig with oversized file, got %d", rec.Code)
	}
}

func TestConnect_MultiKubeconfigInvalidYAML(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig",
		`{"kubeconfigs":["not yaml at all {{"]}`)
	// Returns 200 with parse errors (invalid file is skipped).
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 200 or 500 for multi-kubeconfig with invalid YAML, got %d", rec.Code)
	}
}

func TestConnect_DirectoryScanNotADir(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	// Use a file path that exists but is not a directory.
	rec := apiPost(t, r, "/api/v1/connect/directory", `{"path":"/dev/null"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_DirectoryScanWithKubeconfigs(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	tmpDir := t.TempDir()

	// Write a minimal kubeconfig file.
	kubeconfigContent := `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://127.0.0.1:1
  name: test-cluster
contexts:
- context:
    cluster: test-cluster
    user: test-user
  name: test-context
current-context: test-context
users:
- name: test-user
  user:
    token: test-token
`
	if err := writeTestFile(t, tmpDir+"/config.yaml", kubeconfigContent); err != nil {
		t.Fatal(err)
	}
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/directory", `{"path":"`+tmpDir+`"}`)
	// Directory has a kubeconfig - should attempt to import. Cluster is unreachable
	// so results may have errors, but should return 200 with ConnectResult.
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 200 or 500 for directory scan with kubeconfigs, got %d", rec.Code)
	}
}

func writeTestFile(t *testing.T, path, content string) error {
	t.Helper()
	//nolint:gosec // test helper, not production code
	return os.WriteFile(path, []byte(content), 0o644)
}
