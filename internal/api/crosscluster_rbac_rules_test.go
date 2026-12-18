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

// The access diff applies a binding to a subject as the RBAC authorizer
// does (appliesToUser in plugin/pkg/auth/authorizer/rbac): a RoleBinding's
// ServiceAccount without a namespace is in the binding's namespace, the
// user system:anonymous is in system:unauthenticated and not in
// system:authenticated, and the user system:serviceaccount:<ns>:<name> is
// that ServiceAccount.
func TestSubjectMatchesBinding_AsTheAuthorizerDoes(t *testing.T) {
	t.Parallel()
	sa := func(ns, name string) rbacSubject {
		return rbacSubject{Kind: "ServiceAccount", Name: name, Namespace: ns}
	}
	user := func(name string) rbacSubject { return rbacSubject{Kind: "User", Name: name} }
	group := func(name string) rbacSubject { return rbacSubject{Kind: "Group", Name: name} }
	bound := func(kind, name, ns string) []rbacv1.Subject {
		return []rbacv1.Subject{{Kind: kind, Name: name, Namespace: ns}}
	}
	for _, tc := range []struct {
		what      string
		subject   rbacSubject
		bindingNS string
		subjects  []rbacv1.Subject
		want      bool
	}{
		{"a RoleBinding's ServiceAccount without a namespace, in the binding's", sa("app", "builder"), "app", bound("ServiceAccount", "builder", ""), true},
		{"a RoleBinding's ServiceAccount without a namespace, another namespace's account", sa("other", "builder"), "app", bound("ServiceAccount", "builder", ""), false},
		{"a ClusterRoleBinding's ServiceAccount without a namespace", sa("app", "builder"), "", bound("ServiceAccount", "builder", ""), false},
		{"anonymous in system:unauthenticated", user("system:anonymous"), "", bound("Group", "system:unauthenticated", ""), true},
		{"anonymous not in system:authenticated", user("system:anonymous"), "", bound("Group", "system:authenticated", ""), false},
		{"anonymous by name", user("system:anonymous"), "", bound("User", "system:anonymous", ""), true},
		{"a user in system:authenticated", user("bob"), "", bound("Group", "system:authenticated", ""), true},
		{"a user not in system:unauthenticated", user("bob"), "", bound("Group", "system:unauthenticated", ""), false},
		{"a ServiceAccount's user name, as the account", user("system:serviceaccount:shop:app"), "", bound("ServiceAccount", "app", "shop"), true},
		{"a ServiceAccount's user name, in its namespace's group", user("system:serviceaccount:shop:app"), "", bound("Group", "system:serviceaccounts:shop", ""), true},
		{"a group by name", group("devs"), "", bound("Group", "devs", ""), true},
		{"a group isn't every authenticated user", group("devs"), "", bound("Group", "system:authenticated", ""), false},
	} {
		if got := subjectMatchesBinding(tc.subject, tc.bindingNS, tc.subjects); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.what, got, tc.want)
		}
	}
}

// app/builder, bound in app by a RoleBinding that names no namespace for
// it, gets that binding's rules.
func TestResolveEffectivePermissions_RoleBindingServiceAccountWithoutANamespace(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "deployer", Namespace: "app"}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"patch"}}}},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "builder", Namespace: "app"},
			RoleRef:    rbacv1.RoleRef{Kind: "Role", Name: "deployer"},
			Subjects:   []rbacv1.Subject{{Kind: "ServiceAccount", Name: "builder"}},
		},
	)
	perms, err := testAPIHandler(t).resolveEffectivePermissions(context.Background(), &k8s.Clients{Clientset: cs}, rbacSubject{Kind: "ServiceAccount", Name: "builder", Namespace: "app"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(perms) != 1 || perms[0].RoleName != "deployer" {
		t.Errorf("permissions = %+v, want the deployer Role's rule", perms)
	}
}

// For a ServiceAccount the Namespace field names the account's namespace;
// its RoleBindings in every namespace count. They counted only in that
// one, so a CI account bound in the namespaces it deploys to lost those
// rules unless its name was typed as namespace/name.
func TestCrossClusterRBACDiff_AServiceAccountsBindingsInEveryNamespace(t *testing.T) {
	t.Parallel()
	role := func(ns string) *rbacv1.Role {
		return &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "deployer", Namespace: ns}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"patch"}}}}
	}
	binding := func(ns string) *rbacv1.RoleBinding {
		return &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "ci", Namespace: ns},
			RoleRef:    rbacv1.RoleRef{Kind: "Role", Name: "deployer"},
			Subjects:   []rbacv1.Subject{{Kind: "ServiceAccount", Name: "deployer", Namespace: "ci"}},
		}
	}
	h := testAPIHandler(t)
	k8s.RegisterTestClusterClient(h.kubeManager, "a", fake.NewClientset(role("app"), binding("app"), role("web"), binding("web")), nil)
	k8s.RegisterTestClusterClient(h.kubeManager, "b", fake.NewClientset(role("app"), binding("app")), nil)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	rec := apiPost(t, mux, "/api/v1/cross-cluster/rbac-diff", `{"sourceContext":"a","targetContext":"b","subjectKind":"ServiceAccount","subjectName":"deployer","namespace":"ci"}`)
	requireStatus(t, rec, http.StatusOK)
	var res CrossClusterRBACDiffResponse
	decodeAPIResponse(t, rec, &res)
	if len(res.SourcePermissions) != 2 || len(res.OnlyInSource) != 1 || res.OnlyInSource[0].Namespace != "web" {
		t.Errorf("source %+v, only in source %+v; want app's and web's rules, web's only in a", res.SourcePermissions, res.OnlyInSource)
	}
}
