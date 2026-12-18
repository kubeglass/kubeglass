// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func vulnReport(name, repo string, findings ...map[string]interface{}) *unstructured.Unstructured {
	vulns := make([]interface{}, len(findings))
	for i, f := range findings {
		vulns[i] = f
	}
	return &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "aquasecurity.github.io/v1alpha1",
		"kind":       "VulnerabilityReport",
		"metadata":   map[string]interface{}{"name": name, "namespace": "shop"},
		"report": map[string]interface{}{
			"artifact":        map[string]interface{}{"repository": repo, "tag": "1.0"},
			"vulnerabilities": vulns,
		},
	}}
}

func finding(id, severity, fixed string) map[string]interface{} {
	f := map[string]interface{}{"vulnerabilityID": id, "severity": severity, "resource": "lib", "installedVersion": "1"}
	if fixed != "" {
		f["fixedVersion"] = fixed
	}
	return f
}

// Trivy writes a score of 10.0 as 10, which the dynamic client decodes as
// an integer: it still shows, and sorts above 7.5.
func TestVulnerabilities_WholeScoresComeThrough(t *testing.T) {
	t.Parallel()
	report := &unstructured.Unstructured{}
	if err := report.UnmarshalJSON([]byte(`{"apiVersion":"aquasecurity.github.io/v1alpha1","kind":"VulnerabilityReport",
		"metadata":{"name":"web","namespace":"shop"},
		"report":{"artifact":{"repository":"shop/web","tag":"1.0"},"vulnerabilities":[
			{"vulnerabilityID":"CVE-2021-44228","severity":"CRITICAL","resource":"log4j","installedVersion":"2.14","score":10},
			{"vulnerabilityID":"CVE-2","severity":"HIGH","resource":"lib","installedVersion":"1","score":7.5}]}}`)); err != nil {
		t.Fatal(err)
	}
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{trivyVulnReportGVR: "VulnerabilityReportList"}, report)
	router := http.NewServeMux()
	NewVulnHandler(dyn).RegisterRoutes(router)
	rec := apiGet(t, router, "/api/v1/vulnerabilities")
	requireStatus(t, rec, http.StatusOK)
	var resp VulnResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	scores := map[string]float64{}
	for _, v := range resp.Vulnerabilities {
		scores[v.VulnerabilityID] = v.Score
	}
	if scores["CVE-2021-44228"] != 10 || scores["CVE-2"] != 7.5 {
		t.Fatalf("scores %v", scores)
	}
}

func TestVulnerabilities_CountsFollowTheFilters(t *testing.T) {
	t.Parallel()
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{trivyVulnReportGVR: "VulnerabilityReportList"},
		vulnReport("web", "shop/web", finding("CVE-1", "CRITICAL", "2"), finding("CVE-2", "LOW", "")),
		vulnReport("api", "shop/api", finding("CVE-1", "CRITICAL", "2"), finding("CVE-3", "HIGH", "")),
		vulnReport("db", "shop/db", finding("CVE-4", "MEDIUM", "")),
	)
	router := http.NewServeMux()
	NewVulnHandler(dyn).RegisterRoutes(router)

	get := func(query string) VulnSummary {
		t.Helper()
		rec := apiGet(t, router, "/api/v1/vulnerabilities"+query)
		requireStatus(t, rec, http.StatusOK)
		var resp VulnResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp.Summary
	}

	all := get("")
	if all.Total != 5 || all.UniqueCVEs != 4 || all.UniqueImages != 3 || all.ReportCount != 3 {
		t.Errorf("unfiltered: %+v", all)
	}
	critical := get("?severity=critical")
	if critical.Total != 2 || critical.UniqueCVEs != 1 || critical.UniqueImages != 2 {
		t.Errorf("critical: total %d, unique CVEs %d, images %d; want 2, 1, 2", critical.Total, critical.UniqueCVEs, critical.UniqueImages)
	}
	fixable := get("?fixable=true")
	if fixable.Total != 2 || fixable.UniqueCVEs != 1 || fixable.Fixable != 2 {
		t.Errorf("fixable: %+v", fixable)
	}
}

// The list stops at the 500 most severe findings; the search looks through
// all of them on the server, and the answer says how many matched, so a
// low CVE past the cut is found and the page can say the list is cut.
func TestVulnerabilities_SearchLooksPastTheLimit(t *testing.T) {
	t.Parallel()
	high := make([]map[string]interface{}, 501)
	for i := range high {
		high[i] = finding(fmt.Sprintf("CVE-2026-%04d", i), "HIGH", "")
	}
	low := finding("CVE-2099-0001", "LOW", "")
	low["title"] = "xz backdoor"
	big := vulnReport("big", "shop/big", high...)
	small := vulnReport("small", "shop/low", low)
	small.SetLabels(map[string]string{"trivy-operator.resource.kind": "Deployment", "trivy-operator.resource.name": "checkout"})
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{trivyVulnReportGVR: "VulnerabilityReportList"}, big, small)
	router := http.NewServeMux()
	NewVulnHandler(dyn).RegisterRoutes(router)
	get := func(query string) VulnResponse {
		t.Helper()
		rec := apiGet(t, router, "/api/v1/vulnerabilities"+query)
		requireStatus(t, rec, http.StatusOK)
		var resp VulnResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	all := get("")
	if len(all.Vulnerabilities) != 500 || all.Matched != 502 || all.Summary.Total != 502 {
		t.Errorf("unsearched: %d shown, %d matched, total %d; want 500 of 502", len(all.Vulnerabilities), all.Matched, all.Summary.Total)
	}
	for _, q := range []string{"CVE-2099-0001", "cve-2099", "xz backdoor", "shop/low", "checkout", "lib 1 xz"} {
		got := get("?q=" + url.QueryEscape(q))
		if len(got.Vulnerabilities) != 1 || got.Vulnerabilities[0].VulnerabilityID != "CVE-2099-0001" || got.Matched != 1 {
			t.Errorf("q=%q: %d shown, %d matched; want CVE-2099-0001 alone", q, len(got.Vulnerabilities), got.Matched)
		}
		// The tiles count what the filters pick, not what the search does.
		if got.Summary.Total != 502 || got.Summary.BySeverity["LOW"] != 1 {
			t.Errorf("q=%q: summary %+v, want the unsearched one", q, got.Summary)
		}
	}
	if got := get("?q=CVE-2026-04"); got.Matched != 100 || len(got.Vulnerabilities) != 100 {
		t.Errorf("q=CVE-2026-04: %d shown of %d, want 100 of 100", len(got.Vulnerabilities), got.Matched)
	}
	if got := get("?q=nothing-like-it"); got.Matched != 0 || len(got.Vulnerabilities) != 0 || got.Vulnerabilities == nil {
		t.Errorf("no match: %d shown of %d (nil %v), want an empty list", len(got.Vulnerabilities), got.Matched, got.Vulnerabilities == nil)
	}
}

// No findings is an all-clear only when there were reports to read: the
// page tells "not scanned" and "may not read the reports" from "clean".
func TestVulnerabilities_SaysWhetherThereAreReports(t *testing.T) {
	t.Parallel()
	scanner := func(t *testing.T, listErr error, reports ...runtime.Object) string {
		t.Helper()
		dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
			map[schema.GroupVersionResource]string{trivyVulnReportGVR: "VulnerabilityReportList"}, reports...)
		if listErr != nil {
			dyn.PrependReactor("list", "vulnerabilityreports", func(ktesting.Action) (bool, runtime.Object, error) {
				return true, nil, listErr
			})
		}
		router := http.NewServeMux()
		NewVulnHandler(dyn).RegisterRoutes(router)
		rec := apiGet(t, router, "/api/v1/vulnerabilities")
		requireStatus(t, rec, http.StatusOK)
		var resp VulnResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp.Scanner
	}
	gr := schema.GroupResource{Group: trivyVulnReportGVR.Group, Resource: trivyVulnReportGVR.Resource}
	if got := scanner(t, apierrors.NewNotFound(gr, "")); got != scannerNotInstalled {
		t.Errorf("no Trivy Operator: scanner = %q, want %q", got, scannerNotInstalled)
	}
	if got := scanner(t, apierrors.NewForbidden(gr, "", nil)); got != scannerForbidden {
		t.Errorf("forbidden: scanner = %q, want %q", got, scannerForbidden)
	}
	if got := scanner(t, nil, vulnReport("web", "shop/web")); got != scannerOK {
		t.Errorf("a clean report: scanner = %q, want %q", got, scannerOK)
	}
}

// RBAC refuses a list before the API server looks for the type, so a user
// who may not list VulnerabilityReports in a cluster without the Trivy
// Operator is told it isn't installed, from discovery, rather than that
// they may not read the reports.
func TestVulnerabilities_NotInstalledForAUserWhoMayNotListThem(t *testing.T) {
	t.Parallel()
	gr := schema.GroupResource{Group: trivyVulnReportGVR.Group, Resource: trivyVulnReportGVR.Resource}
	for _, tc := range []struct {
		name     string
		resource []*metav1.APIResourceList
		want     string
	}{
		{"no Trivy Operator", nil, scannerNotInstalled},
		{"the operator, reports refused", []*metav1.APIResourceList{{GroupVersion: "aquasecurity.github.io/v1alpha1", APIResources: []metav1.APIResource{{Name: "vulnerabilityreports", Namespaced: true, Kind: "VulnerabilityReport"}}}}, scannerForbidden},
	} {
		dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{trivyVulnReportGVR: "VulnerabilityReportList"})
		dyn.PrependReactor("list", "vulnerabilityreports", func(ktesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(gr, "", nil)
		})
		cs := fake.NewClientset()
		cs.Resources = tc.resource
		router := http.NewServeMux()
		NewVulnHandler(dyn).RegisterRoutes(router)
		req := httptest.NewRequest(http.MethodGet, "/api/v1/vulnerabilities?namespace=shop", nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "vulns", User: "viewer", Clientset: cs, Dynamic: dyn}))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var resp VulnResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		if resp.Scanner != tc.want {
			t.Errorf("%s: scanner = %q, want %q", tc.name, resp.Scanner, tc.want)
		}
	}
}
