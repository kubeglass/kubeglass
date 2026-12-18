// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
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

func TestKyvernoActions(t *testing.T) {
	t.Parallel()
	rule := func(name string, validate map[string]interface{}) map[string]interface{} {
		return map[string]interface{}{"name": name, "validate": validate}
	}
	actions := kyvernoActions{
		"audit-default": {"rules": []interface{}{rule("r", map[string]interface{}{})}},
		"enforced":      {"validationFailureAction": "Enforce", "rules": []interface{}{rule("r", nil)}},
		"legacy-case":   {"validationFailureAction": "enforce"},
		"per-rule": {
			"validationFailureAction": "Audit",
			"rules": []interface{}{
				rule("strict", map[string]interface{}{"failureAction": "Enforce"}),
				rule("lenient", map[string]interface{}{}),
			},
		},
		"overrides": {
			"validationFailureAction": "Audit",
			"validationFailureActionOverrides": []interface{}{
				map[string]interface{}{"action": "Enforce", "namespaces": []interface{}{"prod-*"}},
			},
			"rules": []interface{}{
				rule("pods", map[string]interface{}{
					"failureAction": "Enforce",
					"failureActionOverrides": []interface{}{
						map[string]interface{}{"action": "Audit", "namespaces": []interface{}{"sandbox"}},
					},
				}),
				rule("other", nil),
			},
		},
		"shop/team-policy": {"validationFailureAction": "Enforce"},
	}
	cases := []struct {
		policy, rule, namespace, want string
	}{
		{"audit-default", "r", "default", "audit"},
		{"enforced", "r", "default", "deny"},
		{"enforced", "autogen-r", "default", "deny"},
		{"legacy-case", "any", "default", "deny"},
		{"per-rule", "strict", "default", "deny"},
		{"per-rule", "autogen-cronjob-strict", "default", "deny"},
		{"per-rule", "lenient", "default", "audit"},
		{"overrides", "other", "prod-eu", "deny"},
		{"overrides", "other", "dev", "audit"},
		{"overrides", "pods", "sandbox", "audit"},
		{"overrides", "pods", "dev", "deny"},
		// A namespaced Policy, by the name reports give it or by its own.
		{"shop/team-policy", "r", "shop", "deny"},
		{"team-policy", "r", "shop", "deny"},
		{"missing", "r", "default", ""},
	}
	for _, tc := range cases {
		if got := actions.action(tc.policy, tc.rule, tc.namespace); got != tc.want {
			t.Errorf("action(%q, %q, %q) = %q, want %q", tc.policy, tc.rule, tc.namespace, got, tc.want)
		}
	}
}

func TestGatekeeperAction(t *testing.T) {
	t.Parallel()
	constraint := func(spec map[string]interface{}) unstructured.Unstructured {
		return unstructured.Unstructured{Object: map[string]interface{}{"spec": spec}}
	}
	point := func(name string) map[string]interface{} { return map[string]interface{}{"name": name} }
	scoped := func(actions ...map[string]interface{}) map[string]interface{} {
		list := make([]interface{}, len(actions))
		for i, a := range actions {
			list[i] = a
		}
		return map[string]interface{}{"enforcementAction": "scoped", "scopedEnforcementActions": list}
	}
	cases := []struct {
		name string
		spec map[string]interface{}
		want string
	}{
		{"default", nil, "deny"},
		{"warn", map[string]interface{}{"enforcementAction": "warn"}, "warn"},
		{"dryrun", map[string]interface{}{"enforcementAction": "dryrun"}, "dryrun"},
		{"scoped", scoped(
			map[string]interface{}{"action": "warn", "enforcementPoints": []interface{}{point("validation.gatekeeper.sh")}},
			map[string]interface{}{"action": "deny", "enforcementPoints": []interface{}{point("gator.gatekeeper.sh")}},
		), "warn"},
		{"scoped everywhere", scoped(map[string]interface{}{"action": "deny", "enforcementPoints": []interface{}{point("*")}}), "deny"},
		{"scoped outside admission", scoped(map[string]interface{}{"action": "deny", "enforcementPoints": []interface{}{point("gator.gatekeeper.sh")}}), "dryrun"},
	}
	for _, tc := range cases {
		if got := gatekeeperAction(constraint(tc.spec)); got != tc.want {
			t.Errorf("%s: gatekeeperAction = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestPolicyRank(t *testing.T) {
	t.Parallel()
	order := []PolicyViolation{
		{Severity: "critical"},
		{Severity: "high"},
		{Action: "deny"},
		{Severity: "medium"},
		{Action: "warn"},
		{Severity: "low"},
		{Action: "dryrun"},
		{Severity: "info"},
	}
	for i := 1; i < len(order); i++ {
		if policyRank(order[i-1]) >= policyRank(order[i]) {
			t.Errorf("%+v should rank before %+v", order[i-1], order[i])
		}
	}
}

func gkConstraint(name string, labels map[string]interface{}, action string) *unstructured.Unstructured {
	meta := map[string]interface{}{"name": name}
	if labels != nil {
		meta["labels"] = labels
	}
	spec := map[string]interface{}{}
	if action != "" {
		spec["enforcementAction"] = action
	}
	return &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "constraints.gatekeeper.sh/v1beta1",
		// The fake client files objects under a guessed plural; this kind's is the template's name.
		"kind":     "K8sRequiredLabel",
		"metadata": meta,
		"spec":     spec,
		"status": map[string]interface{}{"violations": []interface{}{
			map[string]interface{}{"kind": "Pod", "name": name + "-pod", "namespace": "shop", "message": "missing label"},
		}},
	}}
}

func TestHandleListViolations_GatekeeperWithoutSeverity(t *testing.T) {
	t.Parallel()
	template := &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "templates.gatekeeper.sh/v1",
		"kind":       "ConstraintTemplate",
		"metadata":   map[string]interface{}{"name": "k8srequiredlabels"},
	}}
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{
			gatekeeperConstraintTemplateGVR: "ConstraintTemplateList",
			{Group: "constraints.gatekeeper.sh", Version: "v1beta1", Resource: "k8srequiredlabels"}: "K8sRequiredLabelsList",
			kyvernoPolicyReportGVR:        "PolicyReportList",
			kyvernoClusterPolicyReportGVR: "ClusterPolicyReportList",
			kyvernoClusterPolicyGVR:       "ClusterPolicyList",
			kyvernoPolicyGVR:              "PolicyList",
		},
		template,
		gkConstraint("rated", map[string]interface{}{"severity": "low"}, "deny"),
		gkConstraint("blocking", nil, ""),
		gkConstraint("warning", nil, "warn"),
		gkConstraint("dry", nil, "dryrun"),
	)
	router := http.NewServeMux()
	NewPolicyHandler(dyn).RegisterRoutes(router)

	get := func(query string) PolicyViolationsResponse {
		t.Helper()
		rec := apiGet(t, router, "/api/v1/policy/violations"+query)
		requireStatus(t, rec, http.StatusOK)
		var resp PolicyViolationsResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	resp := get("")
	var got []string
	for _, v := range resp.Violations {
		got = append(got, v.Policy+":"+v.Severity+":"+v.Action)
	}
	want := []string{"blocking::deny", "warning::warn", "rated:low:deny", "dry::dryrun"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("order: got %v, want %v", got, want)
		}
	}
	if resp.Summary.BySeverity["none"] != 3 || resp.Summary.BySeverity["high"] != 0 || resp.Summary.BySeverity["low"] != 1 {
		t.Errorf("bySeverity = %v", resp.Summary.BySeverity)
	}

	if none := get("?severity=none"); none.Summary.Total != 3 {
		t.Errorf("severity=none: %d violations, want 3", none.Summary.Total)
	}
}

// policyDynamic is a fake dynamic client for the policy kinds, holding objs.
func policyDynamic(objs ...runtime.Object) *fakedynamic.FakeDynamicClient {
	return fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{
			gatekeeperConstraintTemplateGVR: "ConstraintTemplateList",
			{Group: "constraints.gatekeeper.sh", Version: "v1beta1", Resource: "k8srequiredlabels"}: "K8sRequiredLabelsList",
			{Group: "constraints.gatekeeper.sh", Version: "v1beta1", Resource: "k8sallowedrepos"}:   "K8sAllowedReposList",
			{Group: "constraints.gatekeeper.sh", Version: "v1beta1", Resource: "k8snotready"}:       "K8sNotReadyList",
			kyvernoPolicyReportGVR:        "PolicyReportList",
			kyvernoClusterPolicyReportGVR: "ClusterPolicyReportList",
			kyvernoClusterPolicyGVR:       "ClusterPolicyList",
			kyvernoPolicyGVR:              "PolicyList",
		}, objs...)
}

// refuseList makes dyn refuse to list resource in the namespaces given, ""
// for a cluster-wide list, or everywhere when none are given.
func refuseList(dyn *fakedynamic.FakeDynamicClient, resource string, namespaces ...string) {
	dyn.PrependReactor("list", resource, func(a ktesting.Action) (bool, runtime.Object, error) {
		if len(namespaces) > 0 && !slices.Contains(namespaces, a.GetNamespace()) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", nil)
	})
}

func kyvernoReport(namespace string, results ...interface{}) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "wgpolicyk8s.io/v1alpha2",
		"kind":       "PolicyReport",
		"metadata":   map[string]interface{}{"name": "polr-" + namespace, "namespace": namespace},
		"results":    results,
	}}
}

func kyvernoFail(policy, kind, name, namespace string) map[string]interface{} {
	return map[string]interface{}{
		"policy": policy, "rule": "check", "result": "fail", "message": "failed",
		"resources": []interface{}{map[string]interface{}{"kind": kind, "name": name, "namespace": namespace}},
	}
}

// policyAnswer is what the page reads to tell an all-clear from reports it
// couldn't read.
type policyAnswer struct {
	Violations                []PolicyViolation `json:"violations"`
	Summary                   PolicySummary     `json:"summary"`
	Engines                   map[string]string `json:"engines"`
	SkippedNamespaces         []string          `json:"skippedNamespaces"`
	SkippedClusterReports     bool              `json:"skippedClusterReports"`
	SkippedConstraints        []string          `json:"skippedConstraints"`
	UnavailableConstraints    []string          `json:"unavailableConstraints"`
	ClusterReportsUnavailable bool              `json:"clusterReportsUnavailable"`
}

func getPolicies(t *testing.T, dyn *fakedynamic.FakeDynamicClient, cs *fake.Clientset, query string) policyAnswer {
	t.Helper()
	return getPoliciesFrom(t, NewPolicyHandler(dyn), dyn, cs, query)
}

func getPoliciesFrom(t *testing.T, h *PolicyHandler, dyn *fakedynamic.FakeDynamicClient, cs *fake.Clientset, query string) policyAnswer {
	t.Helper()
	router := http.NewServeMux()
	h.RegisterRoutes(router)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/policy/violations"+query, nil)
	if cs != nil {
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "policies", User: "viewer", Clientset: cs, Dynamic: dyn}))
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)
	var resp policyAnswer
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

// A user who may not read the reports gets no all-clear: the answer says,
// per engine, whether its reports were read.
func TestPolicyViolations_SayWhichEnginesWereRead(t *testing.T) {
	t.Parallel()
	template := &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "templates.gatekeeper.sh/v1", "kind": "ConstraintTemplate",
		"metadata": map[string]interface{}{"name": "k8srequiredlabels"},
	}}
	report := kyvernoReport("shop", kyvernoFail("require-probes", "Deployment", "web", "shop"))

	dyn := policyDynamic(template, report)
	refuseList(dyn, "constrainttemplates")
	refuseList(dyn, "policyreports")
	refuseList(dyn, "clusterpolicyreports")
	got := getPolicies(t, dyn, nil, "")
	if got.Engines["gatekeeper"] != scannerForbidden || got.Engines["kyverno"] != scannerForbidden {
		t.Errorf("all refused: engines = %v, want both forbidden", got.Engines)
	}

	got = getPolicies(t, policyDynamic(template, report), nil, "")
	if got.Engines["gatekeeper"] != scannerOK || got.Engines["kyverno"] != scannerOK || got.Summary.Total != 1 {
		t.Errorf("all read: engines = %v, total %d, want both ok and 1", got.Engines, got.Summary.Total)
	}

	// RBAC refuses before the API server looks for the type: discovery says
	// whether an engine is installed.
	dyn = policyDynamic()
	refuseList(dyn, "constrainttemplates")
	refuseList(dyn, "policyreports")
	got = getPolicies(t, dyn, fake.NewClientset(), "?namespace=shop")
	if got.Engines["gatekeeper"] != scannerNotInstalled || got.Engines["kyverno"] != scannerNotInstalled {
		t.Errorf("neither installed: engines = %v, want both notInstalled", got.Engines)
	}

	// An engine filter asks about that engine only.
	if got := getPolicies(t, policyDynamic(template, report), nil, "?engine=kyverno"); len(got.Engines) != 1 || got.Engines["kyverno"] != scannerOK {
		t.Errorf("engine=kyverno: engines = %v, want kyverno only", got.Engines)
	}
}

// A user who may not list Kyverno's reports across the cluster gets those
// of the namespaces they may read, and is told which they may not.
func TestPolicyViolations_KyvernoNamespaceByNamespace(t *testing.T) {
	t.Parallel()
	dyn := policyDynamic(
		kyvernoReport("shop", kyvernoFail("require-probes", "Deployment", "web", "shop")),
		kyvernoReport("kube-system", kyvernoFail("require-probes", "Deployment", "coredns", "kube-system")),
	)
	refuseList(dyn, "policyreports", "", "kube-system")
	refuseList(dyn, "clusterpolicyreports")
	cs := fake.NewClientset(
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},
	)
	cs.Resources = []*metav1.APIResourceList{{GroupVersion: "wgpolicyk8s.io/v1alpha2", APIResources: []metav1.APIResource{
		{Name: "policyreports", Namespaced: true, Kind: "PolicyReport"},
		{Name: "clusterpolicyreports", Kind: "ClusterPolicyReport"},
	}}}
	got := getPolicies(t, dyn, cs, "?engine=kyverno")
	if got.Engines["kyverno"] != scannerOK {
		t.Errorf("engines = %v, want kyverno ok", got.Engines)
	}
	if len(got.Violations) != 1 || got.Violations[0].ResourceName != "web" {
		t.Errorf("violations = %+v, want web's only", got.Violations)
	}
	if !slices.Equal(got.SkippedNamespaces, []string{"kube-system"}) || !got.SkippedClusterReports {
		t.Errorf("skipped namespaces %v, cluster reports %v; want [kube-system] and true", got.SkippedNamespaces, got.SkippedClusterReports)
	}

	// Refused in every namespace: Kyverno's reports were not read.
	dyn = policyDynamic(kyvernoReport("shop", kyvernoFail("require-probes", "Deployment", "web", "shop")))
	refuseList(dyn, "policyreports")
	if got := getPolicies(t, dyn, cs, "?engine=kyverno"); got.Engines["kyverno"] != scannerForbidden {
		t.Errorf("refused everywhere: engines = %v, want kyverno forbidden", got.Engines)
	}
}

// Most namespace-limited users may not list namespaces. Under All
// namespaces they get the reports of the namespaces the page sends (the
// allowed namespaces from Settings), or else of their context's namespace.
func TestPolicyViolations_NamespaceLimitedUser(t *testing.T) {
	t.Parallel()
	newDyn := func() *fakedynamic.FakeDynamicClient {
		dyn := policyDynamic(
			kyvernoReport("shop", kyvernoFail("require-probes", "Deployment", "web", "shop")),
			kyvernoReport("billing", kyvernoFail("require-probes", "Deployment", "invoices", "billing")),
			&unstructured.Unstructured{Object: map[string]interface{}{
				"apiVersion": "templates.gatekeeper.sh/v1", "kind": "ConstraintTemplate",
				"metadata": map[string]interface{}{"name": "k8srequiredlabels"},
			}},
			gkConstraint("owner", nil, ""), // a violation in shop
		)
		refuseList(dyn, "policyreports", "", "kube-system")
		refuseList(dyn, "clusterpolicyreports")
		return dyn
	}
	cs := fake.NewClientset()
	cs.PrependReactor("list", "namespaces", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "", nil)
	})
	cs.Resources = []*metav1.APIResourceList{
		{GroupVersion: "wgpolicyk8s.io/v1alpha2", APIResources: []metav1.APIResource{
			{Name: "policyreports", Namespaced: true, Kind: "PolicyReport"},
			{Name: "clusterpolicyreports", Kind: "ClusterPolicyReport"},
		}},
		{GroupVersion: "templates.gatekeeper.sh/v1", APIResources: []metav1.APIResource{{Name: "constrainttemplates", Kind: "ConstraintTemplate"}}},
	}
	inShop := func(string) string { return "shop" }

	resources := func(got policyAnswer) []string {
		var out []string
		for _, v := range got.Violations {
			out = append(out, v.Engine+":"+v.ResourceNamespace+"/"+v.ResourceName)
		}
		slices.Sort(out)
		return out
	}

	// No namespaces sent: the context's namespace.
	dyn := newDyn()
	got := getPoliciesFrom(t, NewPolicyHandler(dyn).WithContextNamespace(inShop), dyn, cs, "?engine=kyverno")
	if got.Engines["kyverno"] != scannerOK || !slices.Equal(resources(got), []string{"kyverno:shop/web"}) {
		t.Errorf("context namespace: engines %v, violations %v; want kyverno ok and shop/web", got.Engines, resources(got))
	}

	// The allowed namespaces from Settings: those, whatever the context's.
	dyn = newDyn()
	got = getPoliciesFrom(t, NewPolicyHandler(dyn).WithContextNamespace(inShop), dyn, cs, "?namespaces=billing,kube-system")
	if got.Engines["kyverno"] != scannerOK || !slices.Equal(resources(got), []string{"kyverno:billing/invoices"}) {
		t.Errorf("namespaces=billing,kube-system: engines %v, violations %v; want kyverno ok and billing/invoices only", got.Engines, resources(got))
	}
	if !slices.Equal(got.SkippedNamespaces, []string{"kube-system"}) {
		t.Errorf("namespaces=billing,kube-system: skipped %v, want [kube-system]", got.SkippedNamespaces)
	}

	dyn = newDyn()
	got = getPoliciesFrom(t, NewPolicyHandler(dyn), dyn, cs, "?namespaces=shop")
	if want := []string{"gatekeeper:shop/owner-pod", "kyverno:shop/web"}; !slices.Equal(resources(got), want) {
		t.Errorf("namespaces=shop: violations %v, want %v", resources(got), want)
	}
}

// Gatekeeper's constraints of a template the user may not list are named;
// a template whose constraint kind doesn't exist (yet) has none.
func TestPolicyViolations_GatekeeperConstraintsRefused(t *testing.T) {
	t.Parallel()
	tmpl := func(name string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]interface{}{
			"apiVersion": "templates.gatekeeper.sh/v1", "kind": "ConstraintTemplate",
			"metadata": map[string]interface{}{"name": name},
		}}
	}
	dyn := policyDynamic(tmpl("k8srequiredlabels"), tmpl("k8sallowedrepos"), tmpl("k8snotready"), gkConstraint("owner", nil, ""))
	refuseList(dyn, "k8sallowedrepos")
	dyn.PrependReactor("list", "k8snotready", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewNotFound(schema.GroupResource{Group: "constraints.gatekeeper.sh", Resource: "k8snotready"}, "")
	})
	got := getPolicies(t, dyn, nil, "?engine=gatekeeper")
	if got.Engines["gatekeeper"] != scannerOK || len(got.Violations) != 1 {
		t.Errorf("engines = %v, %d violations; want gatekeeper ok and 1", got.Engines, len(got.Violations))
	}
	if !slices.Equal(got.SkippedConstraints, []string{"k8sallowedrepos"}) {
		t.Errorf("skipped constraints = %v, want [k8sallowedrepos]", got.SkippedConstraints)
	}
}

// An engine read in part is read: what it listed is kept, and the answer
// names what the API server failed to give, as it names what was refused.
func TestPolicyViolations_EngineReadInPart(t *testing.T) {
	t.Parallel()
	tmpl := func(name string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]interface{}{
			"apiVersion": "templates.gatekeeper.sh/v1", "kind": "ConstraintTemplate",
			"metadata": map[string]interface{}{"name": name},
		}}
	}
	failList := func(dyn *fakedynamic.FakeDynamicClient, resource string) {
		dyn.PrependReactor("list", resource, func(ktesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewInternalError(errors.New("etcd timeout"))
		})
	}

	// Gatekeeper: one constraint kind fails, Kyverno's reports are refused.
	dyn := policyDynamic(tmpl("k8srequiredlabels"), tmpl("k8sallowedrepos"), gkConstraint("owner", nil, ""))
	failList(dyn, "k8sallowedrepos")
	refuseList(dyn, "policyreports")
	refuseList(dyn, "clusterpolicyreports")
	got := getPolicies(t, dyn, nil, "")
	if got.Engines["gatekeeper"] != scannerOK || got.Engines["kyverno"] != scannerForbidden {
		t.Errorf("engines = %v, want gatekeeper ok and kyverno forbidden", got.Engines)
	}
	if len(got.Violations) != 1 || got.Summary.Total != 1 {
		t.Errorf("%d violations, total %d; want owner's 1", len(got.Violations), got.Summary.Total)
	}
	if !slices.Equal(got.UnavailableConstraints, []string{"k8sallowedrepos"}) {
		t.Errorf("unavailable constraints = %v, want [k8sallowedrepos]", got.UnavailableConstraints)
	}

	// Every constraint kind fails: nothing of Gatekeeper's was read.
	dyn = policyDynamic(tmpl("k8srequiredlabels"), tmpl("k8sallowedrepos"), gkConstraint("owner", nil, ""))
	failList(dyn, "k8sallowedrepos")
	failList(dyn, "k8srequiredlabels")
	got = getPolicies(t, dyn, nil, "?engine=gatekeeper")
	if got.Engines["gatekeeper"] != scannerUnavailable || len(got.Violations) != 0 || len(got.UnavailableConstraints) != 0 {
		t.Errorf("all failed: engines = %v, %d violations, unavailable %v; want unavailable, none, none", got.Engines, len(got.Violations), got.UnavailableConstraints)
	}

	// Kyverno: the namespaced reports are read, the ClusterPolicyReports fail.
	dyn = policyDynamic(kyvernoReport("shop", kyvernoFail("require-probes", "Deployment", "web", "shop")))
	failList(dyn, "clusterpolicyreports")
	got = getPolicies(t, dyn, nil, "?engine=kyverno")
	if got.Engines["kyverno"] != scannerOK || len(got.Violations) != 1 || !got.ClusterReportsUnavailable {
		t.Errorf("cluster reports failed: engines = %v, %d violations, clusterReportsUnavailable %v; want ok, 1, true",
			got.Engines, len(got.Violations), got.ClusterReportsUnavailable)
	}
}

// Kyverno 1.10 and later write a report per resource, named in its scope,
// with results that name no resources.
func TestExtractKyvernoViolations_ResourceFromScope(t *testing.T) {
	t.Parallel()
	result := func(policy string) map[string]interface{} {
		return map[string]interface{}{"policy": policy, "rule": "check", "result": "fail", "message": "failed"}
	}
	report := func(namespace string, scope map[string]interface{}, results ...interface{}) unstructured.Unstructured {
		meta := map[string]interface{}{"name": "r"}
		if namespace != "" {
			meta["namespace"] = namespace
		}
		obj := map[string]interface{}{"metadata": meta, "results": results}
		if scope != nil {
			obj["scope"] = scope
		}
		return unstructured.Unstructured{Object: obj}
	}
	h := NewPolicyHandler(nil)
	cases := []struct {
		name   string
		report unstructured.Unstructured
		want   string
	}{
		{"scope", report("shop", map[string]interface{}{"apiVersion": "v1", "kind": "Pod", "name": "web-1", "namespace": "shop"}, result("disallow-privileged")), "Pod/web-1/shop"},
		{"scope without a namespace", report("shop", map[string]interface{}{"apiVersion": "apps/v1", "kind": "Deployment", "name": "web"}, result("require-probes")), "Deployment/web/shop"},
		{"cluster-wide object", report("", map[string]interface{}{"apiVersion": "v1", "kind": "Namespace", "name": "shop"}, result("require-owner")), "Namespace/shop/"},
		{"resources first", report("shop", map[string]interface{}{"kind": "Pod", "name": "other", "namespace": "shop"}, kyvernoFail("p", "Deployment", "api", "shop")), "Deployment/api/shop"},
	}
	for _, tc := range cases {
		vs := h.extractKyvernoViolations(tc.report, kyvernoActions{})
		if len(vs) != 1 {
			t.Fatalf("%s: %d violations, want 1", tc.name, len(vs))
		}
		if got := vs[0].ResourceKind + "/" + vs[0].ResourceName + "/" + vs[0].ResourceNamespace; got != tc.want {
			t.Errorf("%s: resource %q, want %q", tc.name, got, tc.want)
		}
	}
}

// Gatekeeper's audit keeps 20 violations a constraint by default
// (--constraint-violations-limit) and counts the rest in totalViolations:
// the summary counts them all, and the answer says which are cut.
func TestPolicyViolations_GatekeeperCountsWhatItDoesntList(t *testing.T) {
	t.Parallel()
	template := &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "templates.gatekeeper.sh/v1", "kind": "ConstraintTemplate",
		"metadata": map[string]interface{}{"name": "k8srequiredlabels"},
	}}
	cut := gkConstraint("must-have-owner", map[string]interface{}{"severity": "high"}, "")
	listed := make([]interface{}, 20)
	for i := range listed {
		listed[i] = map[string]interface{}{"kind": "Pod", "name": fmt.Sprintf("pod-%d", i), "namespace": "shop", "message": "missing label"}
	}
	cut.Object["status"] = map[string]interface{}{"totalViolations": int64(57), "violations": listed}
	whole := gkConstraint("must-have-team", map[string]interface{}{"severity": "low"}, "warn")
	whole.Object["status"].(map[string]interface{})["totalViolations"] = int64(1)

	type truncated struct {
		Engine, Policy string
		Listed, Total  int
	}
	get := func(query string) (PolicySummary, []truncated) {
		t.Helper()
		router := http.NewServeMux()
		NewPolicyHandler(policyDynamic(template, cut, whole)).RegisterRoutes(router)
		rec := apiGet(t, router, "/api/v1/policy/violations"+query)
		requireStatus(t, rec, http.StatusOK)
		var resp struct {
			Summary   PolicySummary `json:"summary"`
			Truncated []truncated   `json:"truncated"`
		}
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp.Summary, resp.Truncated
	}

	summary, cutOff := get("")
	if summary.Total != 58 || summary.BySeverity["high"] != 57 || summary.BySeverity["low"] != 1 ||
		summary.ByEngine["gatekeeper"] != 58 || summary.ByAction["deny"] != 57 || summary.ByAction["warn"] != 1 {
		t.Errorf("summary = %+v, want 58: 57 high deny and 1 low warn", summary)
	}
	if want := []truncated{{"gatekeeper", "must-have-owner", 20, 57}}; !slices.Equal(cutOff, want) {
		t.Errorf("truncated = %+v, want %+v", cutOff, want)
	}

	// The severity filter picks by the constraint's.
	if summary, cutOff := get("?severity=low"); summary.Total != 1 || len(cutOff) != 0 {
		t.Errorf("severity=low: total %d, truncated %+v; want 1 and none", summary.Total, cutOff)
	}
	// totalViolations isn't per namespace: in one, the counts are of those listed.
	if summary, cutOff := get("?namespace=shop"); summary.Total != 21 || len(cutOff) != 1 {
		t.Errorf("namespace=shop: total %d, truncated %+v; want 21 and must-have-owner", summary.Total, cutOff)
	}
}

// The severity filter matches in any case, for both engines: a link that
// says LOW, as Vulnerabilities' severities do, finds the low violations.
func TestHandleListViolations_SeverityInAnyCase(t *testing.T) {
	t.Parallel()
	template := &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "templates.gatekeeper.sh/v1", "kind": "ConstraintTemplate",
		"metadata": map[string]interface{}{"name": "k8srequiredlabels"},
	}}
	low := kyvernoFail("require-probes", "Deployment", "web", "shop")
	low["severity"] = "low"
	router := http.NewServeMux()
	NewPolicyHandler(policyDynamic(template,
		gkConstraint("rated", map[string]interface{}{"severity": "low"}, "deny"),
		gkConstraint("blocking", nil, ""),
		kyvernoReport("shop", low),
	)).RegisterRoutes(router)

	for query, want := range map[string]int{"?severity=low": 2, "?severity=LOW": 2, "?severity=Low": 2, "?severity=NONE": 1} {
		rec := apiGet(t, router, "/api/v1/policy/violations"+query)
		requireStatus(t, rec, http.StatusOK)
		var resp PolicyViolationsResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		if resp.Summary.Total != want || len(resp.Violations) != want {
			t.Errorf("%s: %d violations (total %d), want %d", query, len(resp.Violations), resp.Summary.Total, want)
		}
	}
}
