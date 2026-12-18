// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func testNamespace(name string, labels map[string]string) *corev1.Namespace {
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: labels}}
}

func postProject(t *testing.T, router http.Handler, path string, req ProjectApplyRequest) (int, ProjectApplyResponse) {
	t.Helper()
	body, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	rec := apiPost(t, router, path, string(body))
	var resp ProjectApplyResponse
	if rec.Code == http.StatusOK || rec.Code == http.StatusUnprocessableEntity {
		decodeAPIResponse(t, rec, &resp)
	}
	return rec.Code, resp
}

func byNamespace(resp ProjectApplyResponse) map[string]ProjectResult {
	out := map[string]ProjectResult{}
	for _, r := range resp.Results {
		out[r.Namespace] = r
	}
	return out
}

func TestProjectApply_LabelsCreatesAndRemoves(t *testing.T) {
	h, router := testAPIRouter(t,
		testNamespace("shop-api", nil),
		testNamespace("shop-web", map[string]string{HeadlampProjectLabel: "storefront"}),
		testNamespace("legacy", map[string]string{ProjectLabel: "shop", HeadlampProjectLabel: "shop", "team": "a"}),
		testNamespace("already", map[string]string{ProjectLabel: "shop"}),
		testNamespace("elsewhere", map[string]string{ProjectLabel: "billing"}),
	)
	code, resp := postProject(t, router, "/api/v1/projects/apply", ProjectApplyRequest{
		Project: "shop", Add: []string{"shop-api", "shop-web", "already"}, Create: []string{"shop-db"}, Remove: []string{"legacy", "elsewhere"},
	})
	if code != http.StatusOK || resp.DryRun || resp.Failed != 0 {
		t.Fatalf("status %d, %+v", code, resp)
	}
	got := byNamespace(resp)
	if r := got["shop-db"]; r.Action != "create" || r.After[ProjectLabel] != "shop" {
		t.Errorf("shop-db = %+v", r)
	}
	if r := got["shop-api"]; r.Action != "label" || r.After[ProjectLabel] != "shop" || r.FromProject != "" {
		t.Errorf("shop-api = %+v", r)
	}
	// Headlamp's label follows, so both tools put it in the same project.
	if r := got["shop-web"]; r.Action != "label" || r.FromProject != "storefront" || r.After[ProjectLabel] != "shop" || r.After[HeadlampProjectLabel] != "shop" {
		t.Errorf("shop-web = %+v", r)
	}
	if r := got["already"]; r.Action != "unchanged" {
		t.Errorf("already = %+v", r)
	}
	// Another project's label isn't this one's to take away.
	if r := got["elsewhere"]; r.Action != "unchanged" || r.After[ProjectLabel] != "billing" {
		t.Errorf("elsewhere = %+v", r)
	}
	if r := got["legacy"]; r.Action != "unlabel" || r.After[ProjectLabel] != "" || r.After[HeadlampProjectLabel] != "" || r.After["team"] != "a" || r.Before[ProjectLabel] != "shop" {
		t.Errorf("legacy = %+v", r)
	}

	cs := h.kubeManager.Clientset()
	for name, want := range map[string]string{"shop-db": "shop", "shop-api": "shop", "shop-web": "shop", "legacy": ""} {
		ns, err := cs.CoreV1().Namespaces().Get(t.Context(), name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if ns.Labels[ProjectLabel] != want {
			t.Errorf("%s is in project %q, want %q", name, ns.Labels[ProjectLabel], want)
		}
	}
}

func TestProjectApply_DryRunSavesNothing(t *testing.T) {
	h, router := testAPIRouter(t, testNamespace("shop-api", nil))
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	var dryRuns int
	// The fake API server ignores dryRun; answer such requests without saving, as a real one does.
	cs.PrependReactor("patch", "namespaces", func(a k8stesting.Action) (bool, runtime.Object, error) {
		p := a.(k8stesting.PatchActionImpl)
		if len(p.PatchOptions.DryRun) == 0 {
			return false, nil, nil
		}
		dryRuns++
		return true, testNamespace(p.Name, map[string]string{ProjectLabel: "shop"}), nil
	})
	cs.PrependReactor("create", "namespaces", func(a k8stesting.Action) (bool, runtime.Object, error) {
		c := a.(k8stesting.CreateActionImpl)
		if len(c.CreateOptions.DryRun) == 0 {
			return false, nil, nil
		}
		dryRuns++
		return true, c.Object, nil
	})

	code, resp := postProject(t, router, "/api/v1/projects/apply?dryRun=true", ProjectApplyRequest{Project: "shop", Add: []string{"shop-api"}, Create: []string{"shop-db"}})
	if code != http.StatusOK || !resp.DryRun || resp.Failed != 0 || dryRuns != 2 {
		t.Fatalf("status %d, dry runs %d, %+v", code, dryRuns, resp)
	}
	if r := byNamespace(resp)["shop-api"]; r.Action != "label" || r.After[ProjectLabel] != "shop" {
		t.Errorf("shop-api = %+v", r)
	}
	ns, _ := cs.CoreV1().Namespaces().Get(t.Context(), "shop-api", metav1.GetOptions{})
	if ns.Labels[ProjectLabel] != "" {
		t.Error("a dry run must not label the namespace")
	}
	if _, err := cs.CoreV1().Namespaces().Get(t.Context(), "shop-db", metav1.GetOptions{}); err == nil {
		t.Error("a dry run must not create the namespace")
	}
}

func TestProjectApply_Failures(t *testing.T) {
	_, router := testAPIRouter(t, testNamespace("shop-api", nil))
	code, resp := postProject(t, router, "/api/v1/projects/apply", ProjectApplyRequest{Project: "shop", Add: []string{"missing"}})
	if code != http.StatusUnprocessableEntity || resp.Failed != 1 {
		t.Fatalf("every namespace failing = %d %+v, want 422", code, resp)
	}
	if r := resp.Results[0]; r.Action != "error" || r.Reason != string(metav1.StatusReasonNotFound) || r.Message == "" {
		t.Errorf("missing = %+v", r)
	}

	code, resp = postProject(t, router, "/api/v1/projects/apply", ProjectApplyRequest{Project: "shop", Add: []string{"missing", "shop-api"}})
	if code != http.StatusOK || resp.Failed != 1 {
		t.Errorf("one failing of two = %d %+v, want 200", code, resp)
	}
}

func TestProjectApply_Validation(t *testing.T) {
	_, router := testAPIRouter(t)
	for _, req := range []ProjectApplyRequest{
		{Project: "", Add: []string{"a"}},
		{Project: "-shop", Add: []string{"a"}},
		{Project: "a/b", Add: []string{"a"}},
		{Project: "shop"},
		{Project: "shop", Add: []string{"a"}, Remove: []string{"a"}},
		{Project: "shop", Create: []string{"Not_OK"}},
	} {
		if code, _ := postProject(t, router, "/api/v1/projects/apply", req); code != http.StatusBadRequest {
			t.Errorf("%+v = %d, want 400", req, code)
		}
	}
	if rec := apiPost(t, router, "/api/v1/projects/apply", "not json"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad JSON = %d", rec.Code)
	}
}

func TestNamespaceProject(t *testing.T) {
	for _, tc := range []struct {
		labels   map[string]string
		want     string
		headlamp bool
	}{
		{nil, "", false},
		{map[string]string{ProjectLabel: "shop"}, "shop", false},
		{map[string]string{HeadlampProjectLabel: "store"}, "store", true},
		{map[string]string{ProjectLabel: "shop", HeadlampProjectLabel: "store"}, "shop", false},
	} {
		if got, headlamp := namespaceProject(tc.labels); got != tc.want || headlamp != tc.headlamp {
			t.Errorf("namespaceProject(%v) = %q %v", tc.labels, got, headlamp)
		}
	}
}
