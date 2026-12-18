// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// reachOf asks GET /api/v1/cluster/reach of a cluster whose API server is
// at host.
func reachOf(t *testing.T, host string) (int, ClusterReach) {
	t.Helper()
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: host})
	if err != nil {
		t.Fatal(err)
	}
	h := testAPIHandler(t)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/cluster/reach", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "prod", Clientset: cs}))
	rec := httptest.NewRecorder()
	h.handleClusterReach(rec, req)
	var body struct{ Data ClusterReach }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s: %v", rec.Body, err)
	}
	return rec.Code, body.Data
}

// The connection check asks the API server's /version, which a user
// limited to one namespace may read, and gets 200 whether the cluster
// answers or not.
func TestClusterReach(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/version" {
			// A namespace-limited user may list nothing across the cluster.
			http.Error(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`, http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"gitVersion":"v1.34.1+k3s1"}`))
	}))
	defer srv.Close()
	if code, got := reachOf(t, srv.URL); code != http.StatusOK || !got.Reachable || got.Version != "v1.34.1+k3s1" {
		t.Errorf("an answering cluster: %d %+v", code, got)
	}

	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))
	}))
	defer refusing.Close()
	if code, got := reachOf(t, refusing.URL); code != http.StatusOK || !got.Reachable {
		t.Errorf("a cluster that refuses the credentials still answers: %d %+v", code, got)
	}

	down := httptest.NewServer(http.NotFoundHandler())
	down.Close()
	if code, got := reachOf(t, down.URL); code != http.StatusOK || got.Reachable {
		t.Errorf("a cluster that doesn't answer: %d %+v, want 200 and not reachable", code, got)
	}
}

// A current cluster that refuses its credentials answered, so its pages
// stay, but the check said nothing more: the pill was a green "Connected"
// while the switcher said the credentials expired. It says why, staying
// reachable.
func TestClusterReachSaysWhyItRefused(t *testing.T) {
	t.Parallel()
	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))
	}))
	defer refusing.Close()
	expiredCert, expiredKey := clientCertificate(t, time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC))
	cfg := &rest.Config{Host: refusing.URL, TLSClientConfig: rest.TLSClientConfig{CertData: expiredCert, KeyData: expiredKey}}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h := testAPIHandler(t)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/cluster/reach", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "prod", Clientset: cs, Config: cfg}))
	rec := httptest.NewRecorder()
	h.handleClusterReach(rec, req)
	var body struct{ Data ClusterReach }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s: %v", rec.Body, err)
	}
	if !body.Data.Reachable || body.Data.Why == nil || body.Data.Why.Reason != reasonClientCertificateExpired {
		t.Errorf("a cluster refusing an expired certificate: %s, want reachable, saying it expired", rec.Body)
	}
}
