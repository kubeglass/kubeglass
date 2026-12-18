// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// The palette's search of every cluster said why a cluster wasn't searched
// in words of its own, untraced: a dial that ran out of time was "too slow",
// a kubeconfig entry that can't be used "cluster unreachable", and an expired
// client certificate "refused the credentials". It says why as the other
// pages about every cluster do, with the reason in clusterWhy.
func TestTheSearchOfEveryClusterSaysWhyAsTheOthersDo(t *testing.T) {
	oldProbe := contextProbeTimeout
	contextProbeTimeout = 200 * time.Millisecond
	t.Cleanup(func() { contextProbeTimeout = oldProbe })
	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))
	}))
	t.Cleanup(refusing.Close)
	missing := filepath.Join(t.TempDir(), "gone.crt")
	kubeconfig := "apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: \"" + refusing.URL + "\"}\n" +
		"users:\n- name: gone\n  user: {client-certificate: \"" + missing + "\", client-key: \"" + missing + "\"}\n" +
		"contexts:\n- name: test-search-gone\n  context: {cluster: c, user: gone}\ncurrent-context: test-search-gone\n"
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)

	h := testAPIHandler(t)
	expiredCert, expiredKey := clientCertificate(t, time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC))
	for name, cfg := range map[string]*rest.Config{
		"test-search-hang":    {Host: "https://" + silentListener(t), TLSClientConfig: rest.TLSClientConfig{Insecure: true}},
		"test-search-expired": {Host: refusing.URL, TLSClientConfig: rest.TLSClientConfig{CertData: expiredCert, KeyData: expiredKey}},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, cfg); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	rec := apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web","contexts":["test-search-hang","test-search-expired","test-search-gone"],"resourceKinds":["Pod"]}`)
	requireStatus(t, rec, http.StatusOK)
	var res struct {
		ClusterStatus map[string]string         `json:"clusterStatus"`
		ClusterWhy    map[string]map[string]any `json:"clusterWhy"`
	}
	decodeAPIResponse(t, rec, &res)
	for name, want := range map[string]struct{ reason, status string }{
		"test-search-hang":    {"noAnswer", "error: " + clusterNoAnswer},
		"test-search-expired": {"clientCertificateExpired", "error: the client certificate expired on "},
		"test-search-gone":    {"badEntry", "error: KubeGlass can't use the context's kubeconfig entry: "},
	} {
		if res.ClusterWhy[name]["reason"] != want.reason || len(res.ClusterStatus[name]) < len(want.status) || res.ClusterStatus[name][:len(want.status)] != want.status {
			t.Errorf("%s: status %q, why %v, want %s (%q)", name, res.ClusterStatus[name], res.ClusterWhy[name], want.reason, want.status)
		}
	}
}
