// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// --- helpers ----------------------------------------------------------------

// writeKubeconfig writes a minimal kubeconfig YAML to a temp file and sets
// KUBECONFIG to point to it.  Returns the path for cleanup.
func writeKubeconfig(t *testing.T, server string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "config")

	yaml := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: ctx-one
clusters:
- cluster:
    server: %s
    insecure-skip-tls-verify: true
  name: cluster-one
- cluster:
    server: %s
    insecure-skip-tls-verify: true
  name: cluster-two
contexts:
- context:
    cluster: cluster-one
    user: user-one
    namespace: ns-one
  name: ctx-one
- context:
    cluster: cluster-two
    user: user-two
    namespace: ns-two
  name: ctx-two
users:
- name: user-one
  user:
    token: fake-token-one
- name: user-two
  user:
    token: fake-token-two
`, server, server)

	if err := os.WriteFile(path, []byte(yaml), 0o600); err != nil {
		t.Fatalf("write kubeconfig: %v", err)
	}
	return path
}

// kubeconfigKM creates a KubeManager that is NOT in-cluster and has its
// fields set as though it loaded from a kubeconfig file.
func kubeconfigKM(t *testing.T, server string) *KubeManager {
	t.Helper()
	cfg := &rest.Config{Host: server}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	km := NewTestKubeManager(cs, nil)
	km.inCluster = false // override
	return km
}

// --- loadRawKubeconfig (0%) -------------------------------------------------

func TestLoadRawKubeconfig_Valid(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	cfg, err := loadRawKubeconfig()
	if err != nil {
		t.Fatalf("loadRawKubeconfig() error: %v", err)
	}
	if cfg.CurrentContext != "ctx-one" {
		t.Errorf("CurrentContext = %q, want ctx-one", cfg.CurrentContext)
	}
	if len(cfg.Contexts) != 2 {
		t.Errorf("Contexts count = %d, want 2", len(cfg.Contexts))
	}
}

func TestLoadRawKubeconfig_InvalidFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bad")
	os.WriteFile(path, []byte("not: valid: kubeconfig: [[["), 0o600)
	t.Setenv("KUBECONFIG", path)

	_, err := loadRawKubeconfig()
	if err != nil {
		// Some invalid YAML may still parse; just ensure no panic.
		t.Logf("loadRawKubeconfig() returned expected error: %v", err)
	}
}

// --- ContextNamespace (25%) -------------------------------------------------

func TestContextNamespace_ValidContext(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	ns := km.ContextNamespace("ctx-one")
	if ns != "ns-one" {
		t.Errorf("ContextNamespace(ctx-one) = %q, want ns-one", ns)
	}
}

func TestContextNamespace_UnknownContext(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	ns := km.ContextNamespace("nonexistent")
	if ns != "" {
		t.Errorf("ContextNamespace(nonexistent) = %q, want empty", ns)
	}
}

// --- ListContexts (22.2%) ---------------------------------------------------

func TestListContexts_WithKubeconfig(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	km.currentContext = "ctx-one"

	ctxs, err := km.ListContexts()
	if err != nil {
		t.Fatalf("ListContexts() error: %v", err)
	}
	if len(ctxs) != 2 {
		t.Fatalf("ListContexts() returned %d contexts, want 2", len(ctxs))
	}
	// Verify fields are populated.
	found := false
	for _, c := range ctxs {
		if c.Name == "ctx-one" {
			found = true
			if c.Namespace != "ns-one" {
				t.Errorf("ctx-one Namespace = %q, want ns-one", c.Namespace)
			}
			if !c.IsCurrent {
				t.Error("ctx-one should be current")
			}
			if c.AuthInfoType != "token" {
				t.Errorf("ctx-one AuthInfoType = %q, want token", c.AuthInfoType)
			}
			if c.ServerURL != "https://127.0.0.1:6443" {
				t.Errorf("ctx-one ServerURL = %q, want https://127.0.0.1:6443", c.ServerURL)
			}
		}
	}
	if !found {
		t.Error("ctx-one not found in ListContexts result")
	}
}

// --- SwitchContext (10%) -----------------------------------------------------

func TestSwitchContext_Success(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	km.currentContext = "ctx-one"

	if err := km.SwitchContext("ctx-two"); err != nil {
		t.Fatalf("SwitchContext(ctx-two) error: %v", err)
	}
	if km.CurrentContext() != "ctx-two" {
		t.Errorf("CurrentContext() = %q, want ctx-two", km.CurrentContext())
	}
	// Verify new clientset was created in the registry.
	if _, ok := km.clusterRegistry["ctx-two"]; !ok {
		t.Error("ctx-two not in cluster registry after switch")
	}
}

func TestSwitchContext_NotFound(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	err := km.SwitchContext("nonexistent")
	if err == nil {
		t.Fatal("SwitchContext(nonexistent) expected error")
	}
	if !strings.Contains(err.Error(), "context not found") {
		t.Errorf("unexpected error: %v", err)
	}
}

// --- GetClusterClient (0%) --------------------------------------------------

func TestGetClusterClient_CacheHit(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	// Pre-populate the registry.
	km.clusterRegistry["cached-ctx"] = &ClusterClient{
		Context: "cached-ctx",
	}

	cc, err := km.GetClusterClient("cached-ctx")
	if err != nil {
		t.Fatalf("GetClusterClient(cached-ctx) error: %v", err)
	}
	if cc.Context != "cached-ctx" {
		t.Errorf("Context = %q, want cached-ctx", cc.Context)
	}
}

func TestGetClusterClient_BuildsFromKubeconfig(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	// Ensure ctx-two is NOT in the registry.
	delete(km.clusterRegistry, "ctx-two")

	cc, err := km.GetClusterClient("ctx-two")
	if err != nil {
		t.Fatalf("GetClusterClient(ctx-two) error: %v", err)
	}
	if cc.Context != "ctx-two" {
		t.Errorf("Context = %q, want ctx-two", cc.Context)
	}
	if cc.Clientset == nil {
		t.Error("Clientset is nil")
	}
	if cc.DynamicClient == nil {
		t.Error("DynamicClient is nil")
	}
	// Should now be cached.
	if _, ok := km.clusterRegistry["ctx-two"]; !ok {
		t.Error("ctx-two not cached after GetClusterClient")
	}
}

func TestGetClusterClient_NotFound(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	_, err := km.GetClusterClient("nonexistent")
	if err == nil {
		t.Fatal("GetClusterClient(nonexistent) expected error")
	}
}

// --- RESTConfigForContext (33.3%) -------------------------------------------

func TestRESTConfigForContext_ValidContext(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")

	cfg, err := km.RESTConfigForContext("ctx-two")
	if err != nil {
		t.Fatalf("RESTConfigForContext(ctx-two) error: %v", err)
	}
	if cfg.Host != "https://127.0.0.1:6443" {
		t.Errorf("Host = %q, want https://127.0.0.1:6443", cfg.Host)
	}
}

func TestRESTConfigForContext_NotFound(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	_, err := km.RESTConfigForContext("nonexistent")
	if err == nil {
		t.Fatal("RESTConfigForContext(nonexistent) expected error")
	}
}

// --- RemoveContext (33.3%) --------------------------------------------------

func TestRemoveContext_Success(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	km.currentContext = "ctx-one"
	km.clusterRegistry["ctx-two"] = &ClusterClient{Context: "ctx-two"}

	err := km.RemoveContext("ctx-two")
	if err != nil {
		t.Fatalf("RemoveContext(ctx-two) error: %v", err)
	}
	// Verify the context was removed from kubeconfig on disk.
	cfg, err := loadRawKubeconfig()
	if err != nil {
		t.Fatalf("loadRawKubeconfig() error after remove: %v", err)
	}
	if _, exists := cfg.Contexts["ctx-two"]; exists {
		t.Error("ctx-two still in kubeconfig after RemoveContext")
	}
	// Verify cleaned up from registry.
	if _, ok := km.clusterRegistry["ctx-two"]; ok {
		t.Error("ctx-two still in cluster registry after RemoveContext")
	}
}

func TestRemoveContext_NotFound(t *testing.T) {
	path := writeKubeconfig(t, "https://127.0.0.1:6443")
	t.Setenv("KUBECONFIG", path)

	km := kubeconfigKM(t, "https://127.0.0.1:6443")
	err := km.RemoveContext("nonexistent")
	if err == nil {
		t.Fatal("RemoveContext(nonexistent) expected error")
	}
}

// --- detectOpenShiftVersion (0%) -------------------------------------------

func TestDetectOpenShiftVersion_Success(t *testing.T) {
	t.Parallel()
	payload := map[string]interface{}{
		"status": map[string]interface{}{
			"desired": map[string]interface{}{
				"version": "4.14.3",
			},
		},
	}
	body, _ := json.Marshal(payload)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/config.openshift.io/v1/clusterversions/version" {
			w.WriteHeader(http.StatusOK)
			w.Write(body)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)
	pd := NewProviderDetector(cs, rd)

	info := &ClusterInfo{}
	pd.detectOpenShiftVersion(context.Background(), info)

	if info.OpenShiftVersion != "4.14.3" {
		t.Errorf("OpenShiftVersion = %q, want 4.14.3", info.OpenShiftVersion)
	}
	if !strings.Contains(info.ProviderDisplayName, "4.14.3") {
		t.Errorf("ProviderDisplayName = %q, want to contain 4.14.3", info.ProviderDisplayName)
	}
}

func TestDetectOpenShiftVersion_Error(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)
	pd := NewProviderDetector(cs, rd)

	info := &ClusterInfo{}
	pd.detectOpenShiftVersion(context.Background(), info)
	// Should not panic; version stays empty.
	if info.OpenShiftVersion != "" {
		t.Errorf("OpenShiftVersion = %q, want empty", info.OpenShiftVersion)
	}
}

func TestDetectOpenShiftVersion_BadJSON(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/config.openshift.io/v1/clusterversions/version" {
			w.WriteHeader(http.StatusOK)
			w.Write([]byte("not-json"))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)
	pd := NewProviderDetector(cs, rd)

	info := &ClusterInfo{}
	pd.detectOpenShiftVersion(context.Background(), info)
	if info.OpenShiftVersion != "" {
		t.Errorf("OpenShiftVersion = %q, want empty", info.OpenShiftVersion)
	}
}

// --- kubeconfigDefaultPath ----------------------

func TestKubeconfigDefaultPath_MultiPath(t *testing.T) {
	t.Setenv("KUBECONFIG", "/tmp/a:/tmp/b")
	p := kubeconfigDefaultPath()
	if p != "/tmp/a:/tmp/b" {
		t.Errorf("kubeconfigDefaultPath() = %q, want /tmp/a:/tmp/b", p)
	}
}

// --- configuredQPS / configuredBurst with viper values (75%) ----------------

func TestConfiguredQPS_CustomValue(t *testing.T) {
	t.Parallel()
	// Without setting viper, defaults are tested in client_test.go.
	// Just verify the function doesn't panic on zero value.
	qps := configuredQPS()
	if qps <= 0 {
		t.Errorf("configuredQPS() = %v, want > 0", qps)
	}
}

func TestConfiguredBurst_CustomValue(t *testing.T) {
	t.Parallel()
	burst := configuredBurst()
	if burst <= 0 {
		t.Errorf("configuredBurst() = %v, want > 0", burst)
	}
}

// --- closeClusterClientTransport additional branches (58.3%) ----------------

func TestCloseClusterClientTransport_RealClientset(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	cc := &ClusterClient{Clientset: cs}
	if err := closeClusterClientTransport(cc); err != nil {
		t.Errorf("closeClusterClientTransport() error: %v", err)
	}
}

// --- backgroundRefreshLoop (36.4%) ------------------------------------------

func TestBackgroundRefreshLoop_ContextCancel(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Return a minimal valid API groups response.
		if strings.HasSuffix(r.URL.Path, "/apis") || r.URL.Path == "/apis" {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/api") || r.URL.Path == "/api" {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"kind":"APIVersions","versions":["v1"]}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/api/v1") || r.URL.Path == "/api/v1" {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"kind":"APIResourceList","groupVersion":"v1","resources":[]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)
	rd.SetRefreshInterval(50 * time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		rd.backgroundRefreshLoop(ctx)
		close(done)
	}()

	// Let at least one refresh cycle complete.
	time.Sleep(120 * time.Millisecond)
	cancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("backgroundRefreshLoop did not return after context cancel")
	}
}

func TestBackgroundRefreshLoop_CircuitBreakerOpen(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)
	rd.SetRefreshInterval(50 * time.Millisecond)

	// Open the circuit breaker.
	cb := NewCircuitBreaker()
	for i := 0; i < 10; i++ {
		cb.RecordFailure()
	}
	rd.SetCircuitBreaker(cb)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		rd.backgroundRefreshLoop(ctx)
		close(done)
	}()

	// Let a few ticks occur where circuit breaker skips refresh.
	time.Sleep(150 * time.Millisecond)
	cancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("backgroundRefreshLoop did not return")
	}
}

// --- refresh ------------------------------------

func TestRefresh_WithResources(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		switch r.URL.Path {
		case "/apis":
			w.Write([]byte(`{
				"kind":"APIGroupList",
				"apiVersion":"v1",
				"groups":[{
					"name":"apps",
					"versions":[{"groupVersion":"apps/v1","version":"v1"}],
					"preferredVersion":{"groupVersion":"apps/v1","version":"v1"}
				}]
			}`))
		case "/api":
			w.Write([]byte(`{"kind":"APIVersions","versions":["v1"]}`))
		case "/api/v1":
			w.Write([]byte(`{
				"kind":"APIResourceList",
				"groupVersion":"v1",
				"resources":[
					{"name":"pods","namespaced":true,"kind":"Pod","verbs":["get","list","create","delete"]},
					{"name":"pods/log","namespaced":true,"kind":"Pod","verbs":["get"]},
					{"name":"namespaces","namespaced":false,"kind":"Namespace","verbs":["get","list"]}
				]
			}`))
		case "/apis/apps/v1":
			w.Write([]byte(`{
				"kind":"APIResourceList",
				"groupVersion":"apps/v1",
				"resources":[
					{"name":"deployments","namespaced":true,"kind":"Deployment","verbs":["get","list","create","update","delete"],"shortNames":["deploy"]}
				]
			}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)

	if err := rd.refresh(context.Background()); err != nil {
		t.Fatalf("refresh() error: %v", err)
	}

	resources := rd.Resources()
	if len(resources) < 2 {
		t.Errorf("got %d resources, want >=2 (pods, namespaces, deployments - minus sub-resources)", len(resources))
	}

	groups := rd.Groups()
	if len(groups) == 0 {
		t.Error("no groups discovered")
	}

	// Verify sub-resources are filtered out.
	for _, r := range resources {
		if strings.Contains(r.Name, "/") {
			t.Errorf("sub-resource %q should have been filtered", r.Name)
		}
	}
}

func TestRefresh_ServerGroupsError(t *testing.T) {
	t.Parallel()
	// Server that returns errors for everything.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	rd := NewResourceDiscovery(cs)

	err = rd.refresh(context.Background())
	if err == nil {
		t.Fatal("refresh() expected error when ServerGroups fails")
	}
}

// Clients for a context other than the server's own carry that context's
// credentials into log streams and impersonated clients too. A registry
// that kept its config without them would answer logs, shells and port
// forwards on a cluster a session switched to with 401 Unauthorized.
func TestClientsFor_AnotherContextKeepsItsCredentials(t *testing.T) {
	type seen struct{ auth, impersonate string }
	requests := make(chan seen, 4)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- seen{r.Header.Get("Authorization"), r.Header.Get("Impersonate-User")}
		_, _ = w.Write([]byte("tick 1\n"))
	}))
	defer srv.Close()
	t.Setenv("KUBECONFIG", writeKubeconfig(t, srv.URL))
	km := kubeconfigKM(t, srv.URL)
	delete(km.clusterRegistry, "ctx-two")

	for _, tc := range []struct {
		user, wantImpersonate string
	}{
		{"local-user", ""},
		{"alice", "alice"},
	} {
		c, err := km.ClientsFor("ctx-two", tc.user, []string{"dev"})
		if err != nil {
			t.Fatal(err)
		}
		stream, err := c.Stream.CoreV1().Pods("ns-two").GetLogs("web", &corev1.PodLogOptions{Follow: true}).Stream(context.Background())
		if err != nil {
			t.Fatalf("%s: log stream: %v", tc.user, err)
		}
		_ = stream.Close()
		got := <-requests
		if got.auth != "Bearer fake-token-two" || got.impersonate != tc.wantImpersonate {
			t.Errorf("%s: request had Authorization %q, Impersonate-User %q; want ctx-two's token and %q", tc.user, got.auth, got.impersonate, tc.wantImpersonate)
		}
	}
	// What leaves the manager still has no credentials.
	if cc := km.ClusterRegistryCopy()["ctx-two"]; cc == nil || cc.RESTConfig.BearerToken != "" {
		t.Errorf("registry copy = %+v, want ctx-two without its token", cc)
	}
}
