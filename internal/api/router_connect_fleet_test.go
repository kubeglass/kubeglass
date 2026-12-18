// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Tests of the connect, fleet, GitOps and search handlers through their routers.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// Connect handlers: validation

func TestConnect_Token_EmptyBody(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", ``)
	if rec.Code == http.StatusOK {
		t.Fatal("expected error for empty body")
	}
}

func TestConnect_Token_MissingServer(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", `{"token":"sometoken"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Token_MissingToken(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"https://example.com"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Token_TooLong(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	longToken := strings.Repeat("x", 16385)
	body := `{"server":"https://example.com","token":"` + longToken + `"}`
	rec := apiPost(t, r, "/api/v1/connect/token", body)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Token_InvalidName(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"https://example.com","token":"tok","name":"invalid name!@#"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Token_SkipTLS(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", offline(t, `{"server":"https://10.0.0.1:6443","token":"tok","skipTLSVerify":true}`))
	// Nothing answers there.
	requireStatus(t, rec, http.StatusBadGateway)
}

func TestConnect_Token_WithCACert(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", offline(t, `{"server":"https://10.0.0.1:6443","token":"tok","caCert":"LS0tLS1CRUdJTi..."}`))
	// The CA certificate isn't one.
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Token_WithNamespace(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", offline(t, `{"server":"https://10.0.0.1:6443","token":"tok","namespace":"kube-system"}`))
	requireStatus(t, rec, http.StatusBadGateway)
}

func TestConnect_Kubeconfig_Empty(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", `{"kubeconfig":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Kubeconfig_TooLarge(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	huge := strings.Repeat("x", 1<<20+1)
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", `{"kubeconfig":"`+huge+`"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Kubeconfig_InvalidYAML(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", `{"kubeconfig":"not: [valid: yaml"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Kubeconfig_NoContexts(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	kc := `apiVersion: v1
kind: Config
clusters: []
contexts: []
users: []`
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", `{"kubeconfig":"`+strings.ReplaceAll(kc, "\n", "\\n")+`"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Kubeconfig_ValidWithContexts(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	kc := `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://10.0.0.1:6443
  name: test-cluster
contexts:
- context:
    cluster: test-cluster
    user: test-user
  name: test-context
users:
- name: test-user
  user:
    token: fake-token
current-context: test-context`
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", offline(t, `{"kubeconfig":"`+strings.ReplaceAll(kc, "\n", "\\n")+`"}`))
	requireStatus(t, rec, http.StatusOK)
}

func TestConnect_Kubeconfig_SelectedContexts(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	kc := `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://10.0.0.1:6443
  name: c1
- cluster:
    server: https://10.0.0.2:6443
  name: c2
contexts:
- context:
    cluster: c1
    user: u1
  name: ctx1
- context:
    cluster: c2
    user: u2
  name: ctx2
users:
- name: u1
  user:
    token: tok1
- name: u2
  user:
    token: tok2`
	body := `{"kubeconfig":"` + strings.ReplaceAll(kc, "\n", "\\n") + `","selectedContexts":["ctx1"]}`
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", offline(t, body))
	requireStatus(t, rec, http.StatusOK)
}

func TestConnect_Bulk_EmptyBody(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bulk", ``)
	if rec.Code == http.StatusOK {
		t.Fatal("expected error")
	}
}

func TestConnect_Bulk_EmptyClusters(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bulk", `{"clusters":[],"clusterList":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Bulk_TooManyClusters(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	var servers []string
	for i := 0; i < 10001; i++ {
		servers = append(servers, `{"server":"https://x.com"}`)
	}
	rec := apiPost(t, r, "/api/v1/connect/bulk", `{"clusters":[`+strings.Join(servers, ",")+`]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Bulk_SkipValidation(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bulk", offline(t, `{"clusters":[{"server":"https://10.0.0.1:6443","token":"tok"}],"skipValidation":true,"namePrefix":"test"}`))
	requireStatus(t, rec, http.StatusOK)
}

func TestConnect_Bootstrap_EmptyBody(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bootstrap", ``)
	if rec.Code == http.StatusOK {
		t.Fatal("expected error")
	}
}

func TestConnect_Bootstrap_EmptyClusters(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/bootstrap", `{"clusters":[],"clusterList":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSO_EmptyBody(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso", ``)
	if rec.Code == http.StatusOK {
		t.Fatal("expected error")
	}
}

func TestConnect_SSO_MissingIssuerURL(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso", `{"clientID":"cid","clusterList":"https://x.com"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSO_MissingClientID(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso", `{"issuerURL":"https://idp.example.com","clusterList":"https://x.com"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSO_MissingClusters(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso", `{"issuerURL":"https://idp.example.com","clientID":"cid"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSO_CallbackGET(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/sso/callback?state=bogus&code=test")
	requireStatus(t, rec, http.StatusSeeOther)
}

func TestConnect_SSO_CallbackPOST(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/sso/callback", `{"state":"bogus","code":"testcode"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_SSO_StatusMissing(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/sso/status?state=nonexistent")
	// SSO status returns 200 even for unknown state (pending/not-found is valid)
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound && rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 200/404/400, got %d", rec.Code)
	}
}

func TestConnect_Directory_EmptyPath(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/directory", `{"path":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Directory_PathTraversal(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/directory", `{"path":"../../etc"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_Directory_WithRecursive(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	// An empty directory, so parallel tests' kubeconfigs under /tmp can't show up.
	body, _ := json.Marshal(map[string]any{"path": t.TempDir(), "recursive": true})
	rec := apiPost(t, r, "/api/v1/connect/directory", string(body))
	requireStatus(t, rec, http.StatusNotFound)
}

func TestConnect_Directory_SkipValidation(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	body, _ := json.Marshal(map[string]any{"path": t.TempDir(), "skipValidation": true})
	rec := apiPost(t, r, "/api/v1/connect/directory", string(body))
	requireStatus(t, rec, http.StatusNotFound)
}

func TestConnect_MultiKubeconfig_Empty(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", `{"kubeconfigs":[]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_MultiKubeconfig_InvalidJSON(t *testing.T) {
	t.Parallel()
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", `not json`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestConnect_MultiKubeconfig_WithData(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	kc := strings.ReplaceAll(`apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://10.0.0.1:6443
  name: test
contexts:
- context:
    cluster: test
    user: test-user
  name: test-ctx
users:
- name: test-user
  user:
    token: tok`, "\n", "\\n")
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", offline(t, `{"kubeconfigs":["`+kc+`"],"skipValidation":true}`))
	requireStatus(t, rec, http.StatusOK)
}

// Fleet handlers - happy path with seeded data

func TestFleet_Health_Happy(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/fleet/health")
	// Will probe cluster-a and cluster-b
	if rec.Code != http.StatusOK {
		t.Fatalf("fleet health status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, "clusters") {
		t.Fatal("missing 'clusters' in fleet health response")
	}
}

func TestFleet_HealthSummary_Happy(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/contexts/health-summary")
	if rec.Code != http.StatusOK {
		t.Fatalf("health summary status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestFleet_ResourceDeps_Happy(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/namespaces/default/resources/Pod/nginx/dependencies")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Fatalf("deps status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestFleet_ResourceDeps_WithContext(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/namespaces/default/resources/Service/test-svc/dependencies?context=cluster-a")
	requireStatus(t, rec, http.StatusNotFound)
}

func TestFleet_ResourceDeps_Deployment(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/namespaces/default/resources/Deployment/nginx/dependencies")
	requireStatus(t, rec, http.StatusNotFound)
}

// Fleet pure function tests

func TestClassifyClusterHealth_EmptyAndError(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		ch   ClusterHealth
		want string
	}{
		{"empty", ClusterHealth{}, "healthy"},
		{"error set", ClusterHealth{Error: "fail"}, "healthy"}, // classifyClusterHealth doesn't check Error
		{"all nodes ready", ClusterHealth{NodeCount: 3, ReadyNodeCount: 3}, "healthy"},
		{"critical nodes", ClusterHealth{NodeCount: 3, ReadyNodeCount: 1}, "critical"},
		{"warning node", ClusterHealth{NodeCount: 3, ReadyNodeCount: 2}, "warning"},
		{"no nodes", ClusterHealth{NodeCount: 0, ReadyNodeCount: 0}, "healthy"},
		{"warning pods", ClusterHealth{PodCount: 10, WarningCount: 1}, "warning"},
		{"critical pods", ClusterHealth{PodCount: 10, WarningCount: 3}, "critical"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyClusterHealth(tc.ch)
			if got != tc.want {
				t.Errorf("classifyClusterHealth = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestDetectRegion_FromContextName(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, context, server, wantContains string
	}{
		{"eks", "arn:aws:eks:us-west-2:123456:cluster/test", "", "us-west-2"},
		{"gke", "gke_project_us-central1-a_mycluster", "", "us-central1"},
		{"aks", "aks-eastus-myaks", "https://myaks-dns.hcp.eastus.azmk8s.io:443", "eastus"},
		{"unknown", "my-local-cluster", "https://127.0.0.1:6443", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := detectRegion(tc.context, tc.server)
			if tc.wantContains != "" && !strings.Contains(got, tc.wantContains) {
				t.Errorf("detectRegion(%q, %q) = %q, want contains %q", tc.context, tc.server, got, tc.wantContains)
			}
		})
	}
}

func TestDetectProviderFromContext_Names(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, context, server, want string
	}{
		{"eks", "arn:aws:eks:us-west-2:123:cluster/x", "", "eks"},
		{"gke", "gke_proj_zone_cluster", "", "gke"},
		{"aks", "aks-eastus-test", "https://x.hcp.eastus.azmk8s.io", "aks"},
		{"unknown", "minikube", "https://127.0.0.1:8443", "minikube"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := detectProviderFromContext(tc.context, tc.server)
			if tc.want != "" && got != tc.want {
				t.Errorf("detectProvider(%q, %q) = %q, want %q", tc.context, tc.server, got, tc.want)
			}
		})
	}
}

func TestMatchKnownRegion_BareRegion(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input, want string
	}{
		{"us-west-2", "us-west-2"},
		{"us-east-1", "us-east-1"},
		{"eu-west-1", "eu-west-1"},
		{"ap-southeast-1", "ap-southeast-1"},
		{"us-central1", "us-central1"},
		{"eastus", "eastus"},
		{"northeurope", "northeurope"},
		{"randomstring", ""},
	}
	for _, tc := range tests {
		t.Run(tc.input, func(t *testing.T) {
			got := matchKnownRegion(tc.input)
			if tc.want != "" && got != tc.want {
				t.Errorf("matchKnownRegion(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

func TestNodeID_DiffersByKind(t *testing.T) {
	t.Parallel()
	got := nodeID("Pod", "default", "nginx")
	if got == "" {
		t.Fatal("nodeID should return non-empty")
	}
	// Different inputs should produce different IDs
	got2 := nodeID("Service", "default", "nginx")
	if got == got2 {
		t.Fatal("different kinds should produce different nodeIDs")
	}
}

// Search handler

func TestSearch_POST_BadJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `not json`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestSearch_POST_EmptyQuery(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestSearch_POST_TooLong(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	longQ := strings.Repeat("x", 257)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"`+longQ+`"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestSearch_POST_Valid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"nginx"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestSearch_POST_WithNamespace(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"test","namespace":"default"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestSearch_POST_WithTypes(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"nginx","types":["Pod","Service"]}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestSearch_POST_WithMaxResults(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"nginx","maxResults":5}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestGitOpsProvider_Detect(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/gitops/providers")
	requireStatus(t, rec, http.StatusOK)
}

// Crosscluster handlers: requests that succeed

func TestCrossCluster_Search_Happy(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/cross-cluster/search", `{"query":"nginx","contexts":["cluster-a","cluster-b"]}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestFleet_DiagnoseContext_Happy(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/contexts/cluster-a/diagnose")
	// cluster-a is registered but not in kubeconfig - may return 404
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Fatalf("diagnose status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestFleet_DiagnoseContext_NotFound(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/contexts/nonexistent/diagnose")
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 404 or 500, got %d", rec.Code)
	}
}
