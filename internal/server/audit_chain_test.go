// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Every API request gets the session's cluster's clients, but a change to
// KubeGlass itself is on no cluster: a settings change made from cluster
// B's session is in cluster A's view of the audit log, which keeps B's
// own changes out. A setting of one cluster's is on that cluster, from
// whichever session.
func TestAuditLog_KubeGlassChangesAreOnNoCluster(t *testing.T) {
	t.Parallel()
	s, srv, _ := chainServer(t)
	home := s.kubeManager.CurrentContext()
	k8s.RegisterTestClusterClient(s.kubeManager, home, fake.NewSimpleClientset(), nil)
	k8s.RegisterTestClusterClient(s.kubeManager, "cluster-b", fake.NewSimpleClientset(), nil)

	do := func(method, path, body string) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "XMLHttpRequest")
		req.Header.Set("X-Session-ID", "session-on-cluster-b")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		_ = resp.Body.Close()
	}
	do(http.MethodPut, "/api/v1/contexts/cluster-b/switch", "")
	do(http.MethodPut, "/api/v1/settings", `{"theme":"dark"}`)
	do(http.MethodPut, "/api/v1/me/clusters/cluster-b/namespaces", `{"namespaces":["shop"]}`)
	do(http.MethodPut, "/api/v1/settings/clusters/"+home, `{}`)
	do(http.MethodPost, "/api/v1/nodes/node-1/cordon", "")

	// Each event's resource and cluster, in the view query asks for.
	view := func(query string) map[string]string {
		t.Helper()
		resp, err := srv.Client().Get(srv.URL + "/api/v1/audit/events" + query)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var got struct {
			Events []struct{ Resource, Context string } `json:"events"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		seen := map[string]string{}
		for _, e := range got.Events {
			seen[e.Resource] = e.Context
		}
		return seen
	}
	if all := view(""); all["nodes"] != "cluster-b" {
		t.Fatalf("the cordon isn't on cluster-b: %v", all)
	}
	seen := view("?context=" + home)
	for _, own := range []string{"contexts/cluster-b/switch", "settings"} {
		if c, ok := seen[own]; !ok || c != "" {
			t.Errorf("%s: in %s's view %v, on cluster %q; want it there, on none (all: %v)", own, home, ok, c, seen)
		}
	}
	if c, ok := seen["settings/clusters/"+home]; !ok || c != home {
		t.Errorf("%s's settings, changed from cluster-b's session: in its view %v, on cluster %q; want it there, on %s (all: %v)", home, ok, c, home, seen)
	}
	for _, theirs := range []string{"nodes", "me/clusters/cluster-b/namespaces"} {
		if _, ok := seen[theirs]; ok {
			t.Errorf("cluster-b's %s is in %s's view: %v", theirs, home, seen)
		}
	}
	if c := view("?context=cluster-b")["me/clusters/cluster-b/namespaces"]; c != "cluster-b" {
		t.Errorf("cluster-b's namespaces are on cluster %q, want cluster-b", c)
	}
}
