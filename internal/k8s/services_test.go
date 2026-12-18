// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"k8s.io/client-go/rest"
)

func TestEndpointAs_GoesThroughTheProxyAsTheGivenIdentity(t *testing.T) {
	t.Parallel()
	var got struct{ path, user string }
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		got.path, got.user = r.URL.Path, r.Header.Get("Impersonate-User")
	}))
	t.Cleanup(srv.Close)

	svc := ServiceRef{Namespace: "monitoring", Name: "alertmanager-operated", Port: "http-web"}
	found := &Endpoint{BaseURL: "https://unused", Client: &http.Client{Timeout: 7 * time.Second}, Service: &svc}
	ep, err := found.As(&rest.Config{Host: srv.URL, Impersonate: rest.ImpersonationConfig{UserName: "alice"}})
	if err != nil {
		t.Fatal(err)
	}
	if ep.Client.Timeout != 7*time.Second || ep.Service != found.Service {
		t.Errorf("endpoint = %+v, want the found one's service and timeout", ep)
	}
	resp, err := ep.Client.Get(ep.BaseURL + "/api/v2/status")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if got.path != "/api/v1/namespaces/monitoring/services/alertmanager-operated:http-web/proxy/api/v2/status" || got.user != "alice" {
		t.Errorf("request = %+v, want the service proxy as alice", got)
	}
}

func TestEndpointAs_RefusesAConfiguredURL(t *testing.T) {
	t.Parallel()
	configured := &Endpoint{BaseURL: "https://alertmanager.example.com", Client: http.DefaultClient}
	if _, err := configured.As(&rest.Config{Host: "https://cluster.example.com"}); err == nil {
		t.Error("As accepted an endpoint that isn't a service in the cluster")
	}
}

// A config with no TLS, credentials or user agent gets http.DefaultClient
// from client-go. ServiceProxy's timeout must go on a client of its own,
// not on the process's shared one.
func TestServiceProxy_LeavesTheDefaultClientAlone(t *testing.T) {
	before := http.DefaultClient.Timeout
	t.Cleanup(func() { http.DefaultClient.Timeout = before })

	svc := ServiceRef{Namespace: "monitoring", Name: "alertmanager-operated", Port: "http-web"}
	_, client, err := ServiceProxy(&rest.Config{Host: "https://cluster.example.com"}, svc, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if http.DefaultClient.Timeout != before {
		t.Errorf("http.DefaultClient.Timeout = %v after ServiceProxy, want %v", http.DefaultClient.Timeout, before)
	}
	if client == http.DefaultClient || client.Timeout != 5*time.Second {
		t.Errorf("client = %p with timeout %v, want a client of its own with 5s", client, client.Timeout)
	}
}
