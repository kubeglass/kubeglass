// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A rule on some Secrets by name isn't the same access as one on every
// Secret, nor is a rule on URLs one on nothing.
func TestDiffPermissions_ResourceNamesAndURLsCount(t *testing.T) {
	t.Parallel()
	named := []RBACPermission{{RoleName: "app", RoleKind: "Role", Namespace: "shop", APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"get"}, ResourceNames: []string{"app-tls"}}}
	every := []RBACPermission{{RoleName: "app", RoleKind: "Role", Namespace: "shop", APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"get"}}}
	if src, tgt := diffPermissions(named, every); len(src) != 1 || len(tgt) != 1 {
		t.Errorf("only in source %d, only in target %d, want one each", len(src), len(tgt))
	}
	metrics := []RBACPermission{{RoleName: "m", RoleKind: "ClusterRole", NonResourceURLs: []string{"/metrics"}, Verbs: []string{"get"}}}
	health := []RBACPermission{{RoleName: "m", RoleKind: "ClusterRole", NonResourceURLs: []string{"/healthz"}, Verbs: []string{"get"}}}
	if src, tgt := diffPermissions(metrics, health); len(src) != 1 || len(tgt) != 1 {
		t.Errorf("URLs: only in source %d, only in target %d, want one each", len(src), len(tgt))
	}
}

// A ServiceAccount has what its groups are bound to, and only its own
// namespace's ServiceAccount of that name is it.
func TestResolveEffectivePermissions_ServiceAccountGroups(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "metrics-reader"}, Rules: []rbacv1.PolicyRule{{NonResourceURLs: []string{"/metrics"}, Verbs: []string{"get"}}}},
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "all-sa-metrics"},
			RoleRef:    rbacv1.RoleRef{Kind: "ClusterRole", Name: "metrics-reader"},
			Subjects:   []rbacv1.Subject{{Kind: "Group", Name: "system:serviceaccounts"}},
		},
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "tls", Namespace: "shop"}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"get"}, ResourceNames: []string{"app-tls"}}}},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "shop-sas", Namespace: "shop"},
			RoleRef:    rbacv1.RoleRef{Kind: "Role", Name: "tls"},
			Subjects:   []rbacv1.Subject{{Kind: "Group", Name: "system:serviceaccounts:shop"}},
		},
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "pods", Namespace: "other"}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"delete"}}}},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "other-app", Namespace: "other"},
			RoleRef:    rbacv1.RoleRef{Kind: "Role", Name: "pods"},
			Subjects:   []rbacv1.Subject{{Kind: "ServiceAccount", Name: "app", Namespace: "other"}},
		},
	)
	h := testAPIHandler(t)
	subject, err := parseRBACSubject("ServiceAccount", "app", "shop")
	if err != nil {
		t.Fatal(err)
	}
	perms, err := h.resolveEffectivePermissions(context.Background(), &k8s.Clients{Clientset: cs}, subject, "")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, p := range perms {
		got[permissionKey(p)] = true
	}
	if len(perms) != 2 {
		t.Errorf("permissions = %+v, want the metrics URL and the named Secret, not other/app's pods", perms)
	}
	for _, p := range perms {
		switch p.RoleName {
		case "metrics-reader":
			if len(p.NonResourceURLs) != 1 || p.NonResourceURLs[0] != "/metrics" {
				t.Errorf("metrics-reader rule = %+v, want its URL", p)
			}
		case "tls":
			if len(p.ResourceNames) != 1 || p.ResourceNames[0] != "app-tls" {
				t.Errorf("tls rule = %+v, want its Secret's name", p)
			}
		default:
			t.Errorf("unexpected rule %+v", p)
		}
	}
	_ = got
}

// A ServiceAccount is named by its namespace too.
func TestCrossClusterRBACDiff_ServiceAccountNeedsANamespace(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	rec := apiPost(t, mux, "/api/v1/cross-cluster/rbac-diff", `{"sourceContext":"a","targetContext":"b","subjectKind":"ServiceAccount","subjectName":"app"}`)
	requireStatus(t, rec, http.StatusBadRequest)
	for _, name := range []string{"shop/app", "system:serviceaccount:shop:app"} {
		s, err := parseRBACSubject("ServiceAccount", name, "")
		if err != nil || s.Namespace != "shop" || s.Name != "app" {
			t.Errorf("%s: %+v %v, want shop/app", name, s, err)
		}
	}
}
