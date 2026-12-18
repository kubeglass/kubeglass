// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func clusterRole(name string, rules ...rbacv1.PolicyRule) *rbacv1.ClusterRole {
	return &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: name}, Rules: rules}
}

func role(ns, name string, rules ...rbacv1.PolicyRule) *rbacv1.Role {
	return &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns}, Rules: rules}
}

func clusterBinding(name, roleName string, subjects ...rbacv1.Subject) *rbacv1.ClusterRoleBinding {
	return &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: roleName},
		Subjects:   subjects,
	}
}

func binding(ns, name, roleKind, roleName string, subjects ...rbacv1.Subject) *rbacv1.RoleBinding {
	return &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: roleKind, Name: roleName},
		Subjects:   subjects,
	}
}

func rule(group, resource string, verbs ...string) rbacv1.PolicyRule {
	return rbacv1.PolicyRule{APIGroups: []string{group}, Resources: []string{resource}, Verbs: verbs}
}

// testCluster: view everywhere for jane, edit pods in demo for jane, a
// group binding for developers, a service account's own role, and a
// binding to a user who happens to share the developers group's name.
func testCluster() []runtime.Object {
	return []runtime.Object{
		clusterRole("view", rule("", "pods", "get", "list", "watch"), rule("apps", "deployments", "get", "list", "watch")),
		clusterRole("nodes-reader", rule("", "nodes", "get", "list")),
		role("demo", "pod-editor", rule("", "pods", "create", "delete", "patch")),
		role("demo", "one-secret", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"secrets"}, ResourceNames: []string{"app-token"}, Verbs: []string{"get"}}),
		clusterBinding("jane-view", "view", rbacv1.Subject{Kind: KindUser, Name: "jane"}),
		clusterBinding("devs-nodes", "nodes-reader", rbacv1.Subject{Kind: KindGroup, Name: "developers"}),
		clusterBinding("user-developers", "view", rbacv1.Subject{Kind: KindUser, Name: "developers"}),
		binding("demo", "jane-edit", "Role", "pod-editor", rbacv1.Subject{Kind: KindUser, Name: "jane"}),
		binding("demo", "builder-secret", "Role", "one-secret", rbacv1.Subject{Kind: KindServiceAccount, Name: "builder", Namespace: "demo"}),
		binding("demo", "builder-view", "ClusterRole", "view", rbacv1.Subject{Kind: KindUser, Name: "system:serviceaccount:demo:builder"}),
		binding("other", "jane-other", "ClusterRole", "view", rbacv1.Subject{Kind: KindUser, Name: "jane"}),
	}
}

func TestAccessMatrix(t *testing.T) {
	t.Parallel()
	ra := NewAnalyzer(fake.NewClientset(testCluster()...))
	ctx := context.Background()

	janeView := Grant{RoleKind: "ClusterRole", Role: "view", BindingKind: "ClusterRoleBinding", Binding: "jane-view"}
	janeEdit := Grant{RoleKind: "Role", Role: "pod-editor", BindingKind: "RoleBinding", Binding: "jane-edit", Namespace: "demo"}
	janeOther := Grant{RoleKind: "ClusterRole", Role: "view", BindingKind: "RoleBinding", Binding: "jane-other", Namespace: "other"}
	devNodes := Grant{RoleKind: "ClusterRole", Role: "nodes-reader", BindingKind: "ClusterRoleBinding", Binding: "devs-nodes"}

	tests := []struct {
		name      string
		subject   Subject
		groups    []string
		namespace string
		want      []AccessRule
	}{
		{
			name:    "every namespace: one row per resource and place",
			subject: Subject{Kind: KindUser, Name: "jane"},
			want: []AccessRule{
				{APIGroup: "", Resource: "pods", Namespace: "", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{janeView}},
				{APIGroup: "", Resource: "pods", Namespace: "demo", Verbs: []string{"create", "delete", "patch"}, Grants: []Grant{janeEdit}},
				{APIGroup: "", Resource: "pods", Namespace: "other", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{janeOther}},
				{APIGroup: "apps", Resource: "deployments", Namespace: "", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{janeView}},
				{APIGroup: "apps", Resource: "deployments", Namespace: "other", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{janeOther}},
			},
		},
		{
			name:      "one namespace: what is granted there and everywhere, folded",
			subject:   Subject{Kind: KindUser, Name: "jane"},
			namespace: "demo",
			want: []AccessRule{
				{APIGroup: "", Resource: "pods", Namespace: "demo", Verbs: []string{"create", "delete", "get", "list", "patch", "watch"}, Grants: []Grant{janeView, janeEdit}},
				{APIGroup: "apps", Resource: "deployments", Namespace: "", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{janeView}},
			},
		},
		{
			name:    "a group's bindings count for its members",
			subject: Subject{Kind: KindUser, Name: "dave"},
			groups:  []string{"developers"},
			want:    []AccessRule{{APIGroup: "", Resource: "nodes", Verbs: []string{"get", "list"}, Grants: []Grant{devNodes}}},
		},
		{
			name:    "a group is not the user of the same name",
			subject: Subject{Kind: KindGroup, Name: "developers"},
			want:    []AccessRule{{APIGroup: "", Resource: "nodes", Verbs: []string{"get", "list"}, Grants: []Grant{devNodes}}},
		},
		{
			name:      "a service account, bound by kind and by its user name",
			subject:   Subject{Kind: KindServiceAccount, Name: "builder", Namespace: "demo"},
			namespace: "demo",
			want: []AccessRule{
				{APIGroup: "", Resource: "pods", Namespace: "demo", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{{RoleKind: "ClusterRole", Role: "view", BindingKind: "RoleBinding", Binding: "builder-view", Namespace: "demo"}}},
				{APIGroup: "", Resource: "secrets", ResourceNames: []string{"app-token"}, Namespace: "demo", Verbs: []string{"get"}, Grants: []Grant{{RoleKind: "Role", Role: "one-secret", BindingKind: "RoleBinding", Binding: "builder-secret", Namespace: "demo"}}},
				{APIGroup: "apps", Resource: "deployments", Namespace: "demo", Verbs: []string{"get", "list", "watch"}, Grants: []Grant{{RoleKind: "ClusterRole", Role: "view", BindingKind: "RoleBinding", Binding: "builder-view", Namespace: "demo"}}},
			},
		},
		{
			name:    "no bindings, no rules",
			subject: Subject{Kind: KindUser, Name: "nobody"},
			want:    []AccessRule{},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := ra.AccessMatrix(ctx, tt.subject, tt.groups, tt.namespace)
			if err != nil {
				t.Fatal(err)
			}
			if got.Subject != tt.subject || got.Namespace != tt.namespace || got.Groups == nil {
				t.Errorf("subject %+v in %q, groups %v", got.Subject, got.Namespace, got.Groups)
			}
			if !reflect.DeepEqual(got.Rules, tt.want) {
				t.Errorf("rules:\n got %+v\nwant %+v", got.Rules, tt.want)
			}
		})
	}
}

// refusing is testCluster's API server refusing to list resources, as
// it refuses a user who may not read them.
func refusing(resources ...string) *fake.Clientset {
	cs := fake.NewClientset(testCluster()...)
	for _, res := range resources {
		cs.PrependReactor("list", res, func(a k8stesting.Action) (bool, runtime.Object, error) {
			gr := schema.GroupResource{Group: rbacv1.GroupName, Resource: res}
			return true, nil, apierrors.NewForbidden(gr, "", errors.New(`User "jane" cannot list resource "`+res+`"`))
		})
	}
	return cs
}

// What the lists that could be read say, which lists were refused, and
// the bindings to roles that couldn't be read.
func TestAccessMatrix_SomeListsRefused(t *testing.T) {
	t.Parallel()
	jane := Subject{Kind: KindUser, Name: "jane"}

	got, err := NewAnalyzer(refusing("clusterrolebindings", "clusterroles")).AccessMatrix(context.Background(), jane, nil, "demo")
	if err != nil {
		t.Fatal(err)
	}
	janeEdit := Grant{RoleKind: "Role", Role: "pod-editor", BindingKind: "RoleBinding", Binding: "jane-edit", Namespace: "demo"}
	want := []AccessRule{{APIGroup: "", Resource: "pods", Namespace: "demo", Verbs: []string{"create", "delete", "patch"}, Grants: []Grant{janeEdit}}}
	if !reflect.DeepEqual(got.Rules, want) {
		t.Errorf("rules:\n got %+v\nwant %+v", got.Rules, want)
	}
	if len(got.Refused) != 2 || got.Refused[0].Kind != "ClusterRoleBindings" || got.Refused[1].Kind != "ClusterRoles" ||
		!strings.Contains(got.Refused[0].Reason, `cannot list resource "clusterrolebindings"`) {
		t.Errorf("refused = %+v", got.Refused)
	}
	if len(got.Unread) != 0 {
		t.Errorf("unread = %+v, want none: jane's RoleBindings in demo are to a Role", got.Unread)
	}

	// Bound to a ClusterRole it may not read: the binding says so.
	sa := Subject{Kind: KindServiceAccount, Name: "builder", Namespace: "demo"}
	got, err = NewAnalyzer(refusing("clusterroles")).AccessMatrix(context.Background(), sa, ImpliedGroups(sa), "demo")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Rules) != 1 || got.Rules[0].Resource != "secrets" {
		t.Errorf("rules = %+v, want the Role's secret", got.Rules)
	}
	if want := []Grant{{RoleKind: "ClusterRole", Role: "view", BindingKind: "RoleBinding", Binding: "builder-view", Namespace: "demo"}}; !reflect.DeepEqual(got.Unread, want) {
		t.Errorf("unread = %+v, want %+v", got.Unread, want)
	}
	if len(got.Refused) != 1 || got.Refused[0].Kind != "ClusterRoles" {
		t.Errorf("refused = %+v", got.Refused)
	}

	// Everything read: neither is said.
	got, err = NewAnalyzer(fake.NewClientset(testCluster()...)).AccessMatrix(context.Background(), sa, nil, "demo")
	if err != nil || got.Refused != nil || got.Unread != nil {
		t.Errorf("refused %+v, unread %+v, err %v", got.Refused, got.Unread, err)
	}
}

// With neither list of bindings to read, there is nothing to say: the
// error is the API server's refusals.
func TestAccessMatrix_BindingsRefused(t *testing.T) {
	t.Parallel()
	ra := NewAnalyzer(refusing("clusterrolebindings", "rolebindings", "clusterroles", "roles"))
	_, err := ra.AccessMatrix(context.Background(), Subject{Kind: KindUser, Name: "jane"}, nil, "demo")
	if !apierrors.IsForbidden(err) {
		t.Fatalf("err = %v, want a refusal", err)
	}
	for _, res := range []string{"rolebindings", "clusterrolebindings", "roles", "clusterroles"} {
		if !strings.Contains(err.Error(), `cannot list resource "`+res+`"`) {
			t.Errorf("error %q doesn't give the reason for %s", err, res)
		}
	}

	// A failure that isn't a refusal is one still.
	cs := fake.NewClientset()
	cs.PrependReactor("list", "roles", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("connection refused")
	})
	if _, err := NewAnalyzer(cs).AccessMatrix(context.Background(), Subject{Kind: KindUser, Name: "jane"}, nil, ""); err == nil || apierrors.IsForbidden(err) {
		t.Errorf("err = %v, want the failure", err)
	}
}

func TestParseSubject(t *testing.T) {
	t.Parallel()
	tests := []struct {
		kind, name string
		want       Subject
		wantErr    bool
	}{
		{kind: "User", name: "jane@example.com", want: Subject{Kind: KindUser, Name: "jane@example.com"}},
		{kind: "", name: "jane", want: Subject{Kind: KindUser, Name: "jane"}},
		{kind: "Group", name: "system:masters", want: Subject{Kind: KindGroup, Name: "system:masters"}},
		{kind: "ServiceAccount", name: "system:serviceaccount:demo:builder", want: Subject{Kind: KindServiceAccount, Name: "builder", Namespace: "demo"}},
		{kind: "User", name: "system:serviceaccount:demo:builder", want: Subject{Kind: KindServiceAccount, Name: "builder", Namespace: "demo"}},
		{kind: "ServiceAccount", name: "builder", wantErr: true},
		{kind: "ServiceAccount", name: "system:serviceaccount:demo", wantErr: true},
		{kind: "Robot", name: "r2", wantErr: true},
	}
	for _, tt := range tests {
		got, err := ParseSubject(tt.kind, tt.name)
		if (err != nil) != tt.wantErr || got != tt.want {
			t.Errorf("ParseSubject(%q, %q) = %+v, %v", tt.kind, tt.name, got, err)
		}
	}
}

func TestImpliedGroups(t *testing.T) {
	t.Parallel()
	sa := ImpliedGroups(Subject{Kind: KindServiceAccount, Name: "builder", Namespace: "demo"})
	if want := []string{"system:serviceaccounts", "system:serviceaccounts:demo", "system:authenticated"}; !reflect.DeepEqual(sa, want) {
		t.Errorf("service account groups = %v", sa)
	}
	if g := ImpliedGroups(Subject{Kind: KindGroup, Name: "devs"}); g != nil {
		t.Errorf("a group is in no groups, got %v", g)
	}
}
