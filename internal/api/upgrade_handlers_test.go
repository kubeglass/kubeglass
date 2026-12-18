// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/version"
	fakediscovery "k8s.io/client-go/discovery/fake"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// The lifecycle table comes from k8s.io/api, so it covers releases past
// the last list anyone kept by hand.
func TestAPILifecyclesComeFromTheModule(t *testing.T) {
	t.Parallel()
	lc := apiLifecycles()
	for _, tc := range []struct {
		gvk                  schema.GroupVersionKind
		deprecated, removed  int
		replacementGroupKind string
	}{
		{schema.GroupVersionKind{Group: "flowcontrol.apiserver.k8s.io", Version: "v1beta3", Kind: "FlowSchema"}, 29, 32, "flowcontrol.apiserver.k8s.io/v1 FlowSchema"},
		{schema.GroupVersionKind{Group: "networking.k8s.io", Version: "v1beta1", Kind: "ServiceCIDR"}, 34, 37, "networking.k8s.io/v1 ServiceCIDR"},
		{schema.GroupVersionKind{Group: "resource.k8s.io", Version: "v1beta1", Kind: "DeviceClass"}, 35, 38, "resource.k8s.io/v1 DeviceClass"},
	} {
		got, ok := lc[tc.gvk]
		if !ok {
			t.Errorf("%v missing", tc.gvk)
			continue
		}
		rep := got.replacement.GroupVersion().String() + " " + got.replacement.Kind
		if got.deprecated != tc.deprecated || got.removed != tc.removed || rep != tc.replacementGroupKind {
			t.Errorf("%v = deprecated 1.%d, removed 1.%d, replaced by %s", tc.gvk, got.deprecated, got.removed, rep)
		}
	}
	if _, ok := lc[schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"}]; ok {
		t.Error("a GA kind has a removal date")
	}
	if latestKnownMinor() != 37 {
		t.Errorf("latestKnownMinor = %d, want the k8s.io/api module's 37", latestKnownMinor())
	}
}

func TestUpgradeReadiness(t *testing.T) {
	t.Parallel()
	node := func(name, kubelet string) *corev1.Node {
		return &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name}, Status: corev1.NodeStatus{NodeInfo: corev1.NodeSystemInfo{KubeletVersion: kubelet}}}
	}
	cs := fake.NewClientset(node("a", "v1.37.0"), node("b", "v1.34.2"))
	disco := cs.Discovery().(*fakediscovery.FakeDiscovery)
	disco.FakedServerVersion = &version.Info{GitVersion: "v1.37.1"}
	disco.Resources = []*metav1.APIResourceList{
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{{Name: "deployments", Kind: "Deployment"}}},
		{GroupVersion: "resource.k8s.io/v1beta1", APIResources: []metav1.APIResource{{Name: "deviceclasses", Kind: "DeviceClass"}, {Name: "resourceclaims/status", Kind: "ResourceClaim"}}},
		{GroupVersion: "resource.k8s.io/v1beta2", APIResources: []metav1.APIResource{{Name: "deviceclasses", Kind: "DeviceClass"}}},
	}
	mux := http.NewServeMux()
	NewUpgradeHandler(cs).RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/upgrade/readiness", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var resp struct{ Data UpgradeReadinessReport }
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	r := resp.Data
	if r.TargetVersion != "1.38" || r.LatestStable != "1.37" || r.UpgradeAvailable || r.UsageKnown {
		t.Errorf("report = target %s, latest %s, available %v, usage known %v", r.TargetVersion, r.LatestStable, r.UpgradeAvailable, r.UsageKnown)
	}
	if len(r.DeprecatedAPIs) != 2 {
		t.Fatalf("deprecated = %+v, want the two resource.k8s.io betas", r.DeprecatedAPIs)
	}
	v1beta1, v1beta2 := r.DeprecatedAPIs[0], r.DeprecatedAPIs[1]
	if v1beta1.Version != "v1beta1" || !v1beta1.RemovedByTarget || v1beta1.RemovedIn != "1.38" || v1beta1.Replacement != "resource.k8s.io/v1 DeviceClass" || v1beta1.PreferredVersion != "v1" || v1beta1.Requested != nil {
		t.Errorf("v1beta1 = %+v", v1beta1)
	}
	if v1beta2.RemovedByTarget || v1beta2.RemovedIn != "1.39" || v1beta2.DeprecatedIn != "1.36" {
		t.Errorf("v1beta2 = %+v", v1beta2)
	}
	if r.Nodes[0].Skew != 0 || !r.Nodes[0].SkewOKAfterUpgrade || r.Nodes[1].Skew != 3 || !r.Nodes[1].SkewOK || r.Nodes[1].SkewOKAfterUpgrade {
		t.Errorf("nodes = %+v", r.Nodes)
	}
	checks := map[string]ReadinessCheck{}
	for _, c := range r.Checks {
		checks[c.ID] = c
	}
	if c := checks["node-skew"]; c.Status != "fail" || !strings.Contains(c.Detail, "b") || !strings.Contains(c.Detail, "1.38") {
		t.Errorf("node-skew = %+v, want node b flagged for 1.38", c)
	}
	if c := checks["deprecated-apis"]; c.Status != "warn" || !strings.Contains(c.Detail, "deviceclasses.v1beta1.resource.k8s.io") || !strings.Contains(c.Detail, "may be missing") {
		t.Errorf("deprecated-apis = %+v", c)
	}
}

// With access to the API server's metrics and CRDs, the report knows what
// is still requested and which custom versions are deprecated.
func TestDeprecatedUsageAndCustomVersions(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/metrics":
			_, _ = w.Write([]byte(`# HELP apiserver_requested_deprecated_apis Gauge of deprecated APIs that have been requested
# TYPE apiserver_requested_deprecated_apis gauge
apiserver_requested_deprecated_apis{group="resource.k8s.io",removed_release="1.38",resource="deviceclasses",subresource="",version="v1beta1"} 1
apiserver_requested_deprecated_apis{group="resource.k8s.io",removed_release="1.38",resource="resourceclaims",subresource="status",version="v1beta1"} 1
apiserver_requested_deprecated_apis{group="",removed_release="",resource="endpoints",subresource="",version="v1"} 1
apiserver_request_total{code="200"} 5
`))
		case "/apis/apiextensions.k8s.io/v1/customresourcedefinitions":
			_, _ = w.Write([]byte(`{"items":[{"spec":{"group":"example.com","names":{"plural":"widgets","kind":"Widget"},"versions":[
				{"name":"v1alpha1","served":true,"storage":false,"deprecated":true,"deprecationWarning":"use v1"},
				{"name":"v1","served":true,"storage":true},
				{"name":"v0","served":false,"deprecated":true}]}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	client, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	requested, ok := requestedDeprecatedAPIs(ctx, client)
	if !ok || len(requested) != 2 || requested[schema.GroupVersionResource{Group: "resource.k8s.io", Version: "v1beta1", Resource: "deviceclasses"}] != "1.38" {
		t.Errorf("requested = %v, %v", requested, ok)
	}
	custom := deprecatedCustomVersions(ctx, client)
	if len(custom) != 1 || custom[0].Version != "v1alpha1" || custom[0].PreferredVersion != "v1" || custom[0].Warning != "use v1" || !custom[0].Custom {
		t.Errorf("custom = %+v", custom)
	}

	yes := true
	report := UpgradeReadinessReport{TargetVersion: "1.38", UsageKnown: true, DeprecatedAPIs: []DeprecatedAPIInfo{
		{Group: "resource.k8s.io", Version: "v1beta1", Resource: "deviceclasses", RemovedIn: "1.38", RemovedByTarget: true, Requested: &yes},
		{Version: "v1", Resource: "endpoints", Requested: &yes},
	}}
	if c := deprecatedAPICheck(report, 37, 38); c.Status != "fail" || !strings.Contains(c.Detail, "deviceclasses.v1beta1.resource.k8s.io") {
		t.Errorf("in use and removed = %+v", c)
	}
	no := false
	report.DeprecatedAPIs[0].Requested = &no
	if c := deprecatedAPICheck(report, 37, 38); c.Status != "pass" || !strings.Contains(c.Detail, "nothing has requested") || !strings.Contains(c.Detail, "no removal planned: endpoints.v1") {
		t.Errorf("not requested = %+v", c)
	}
}

// Each check's detail comes sentence by sentence as codes and values too,
// which the UI words in its own language; Detail keeps the English.
func TestUpgradeChecksSayTheirDetailAsPhrases(t *testing.T) {
	t.Parallel()
	latest := latestKnownMinor()
	var nodes []NodeVersionInfo
	for _, n := range []string{"n1", "n2", "n3", "n4", "n5", "n6", "n7"} {
		nodes = append(nodes, NodeVersionInfo{Name: n, SkewOK: true})
	}
	yes := true
	report := UpgradeReadinessReport{
		ControlPlaneVersion: fmt.Sprintf("v1.%d.2", latest), TargetVersion: fmt.Sprintf("1.%d", latest+1), UsageKnown: true, Nodes: nodes,
		DeprecatedAPIs: []DeprecatedAPIInfo{{Version: "v1", Resource: "endpoints", Requested: &yes}},
	}
	byID := map[string]ReadinessCheck{}
	for _, c := range buildUpgradeChecks(report, latest) {
		byID[c.ID] = c
	}
	codes := func(c ReadinessCheck) []string {
		var out []string
		for _, p := range c.DetailParts {
			out = append(out, p.Code)
		}
		return out
	}
	if c := byID["cp-version"]; !slices.Equal(codes(c), []string{"cp-latest"}) || c.DetailParts[0].Params["version"] != report.ControlPlaneVersion {
		t.Errorf("cp-version = %+v", c)
	}
	skew := byID["node-skew"]
	if !slices.Equal(codes(skew), []string{"skew-after"}) {
		t.Fatalf("node-skew = %+v", skew)
	}
	// Five names and how many more, the same list the English gives.
	if p := skew.DetailParts[0].Params; p["count"] != "7" || p["total"] != "7" || p["names"] != "n1, n2, n3, n4, n5" || p["more"] != "2" || p["target"] != report.TargetVersion {
		t.Errorf("node-skew params = %v", p)
	}
	if !strings.Contains(skew.Detail, "n1, n2, n3, n4, n5 and 2 more") {
		t.Errorf("node-skew detail = %q", skew.Detail)
	}
	apis := byID["deprecated-apis"]
	if want := []string{"apis-none", "apis-kept", "apis-lifecycles-unknown"}; !slices.Equal(codes(apis), want) {
		t.Errorf("deprecated-apis codes = %v, want %v", codes(apis), want)
	}
	if !strings.HasPrefix(apis.Detail, "Nothing this cluster serves is removed in") || !strings.Contains(apis.Detail, " Still requested though deprecated") {
		t.Errorf("deprecated-apis detail = %q", apis.Detail)
	}
	for _, id := range []string{"etcd-backup", "pdb-review"} {
		if c := byID[id]; len(c.DetailParts) != 0 || c.Detail == "" {
			t.Errorf("%s = %+v, want its English detail only", id, c)
		}
	}
}

// A cluster far behind the newest release gets a warning for it, not a
// failure: being behind doesn't block the next minor upgrade.
func TestFarBehindIsAWarning(t *testing.T) {
	t.Parallel()
	latest := latestKnownMinor()
	report := UpgradeReadinessReport{
		ControlPlaneVersion: fmt.Sprintf("v1.%d.4", latest-5), TargetVersion: fmt.Sprintf("1.%d", latest-4), UsageKnown: true,
		Nodes: []NodeVersionInfo{{Name: "n1", SkewOK: true, SkewOKAfterUpgrade: true}},
	}
	for _, c := range buildUpgradeChecks(report, latest-5) {
		if c.ID == "cp-version" && (c.Status != "warn" || c.DetailParts[0].Code != "cp-far-behind") {
			t.Errorf("cp-version = %+v, want a cp-far-behind warning", c)
		}
		if c.Status == "fail" {
			t.Errorf("%s fails: %+v", c.ID, c)
		}
	}
}
