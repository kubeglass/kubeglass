// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"context"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

// ListRoles

func TestListRoles_Empty(t *testing.T) {
	t.Parallel()

	client := fake.NewSimpleClientset()
	ra := NewAnalyzer(client)

	roles, err := ra.ListRoles(context.Background())
	if err != nil {
		t.Fatalf("ListRoles: %v", err)
	}
	if len(roles) != 0 {
		t.Errorf("got %d roles, want 0", len(roles))
	}
}

func TestListRoles_MixedTypesAndSorting(t *testing.T) {
	t.Parallel()

	client := fake.NewSimpleClientset(
		&rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: "zebra-role"},
			Rules: []rbacv1.PolicyRule{
				{Verbs: []string{"get"}, Resources: []string{"pods"}, APIGroups: []string{""}},
			},
		},
		&rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: "alpha-role"},
			Rules: []rbacv1.PolicyRule{
				{Verbs: []string{"list"}, Resources: []string{"nodes"}, APIGroups: []string{""}},
			},
		},
		&rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: "ns-role", Namespace: "default"},
			Rules: []rbacv1.PolicyRule{
				{Verbs: []string{"get"}, Resources: []string{"secrets"}, APIGroups: []string{""}},
			},
		},
	)
	ra := NewAnalyzer(client)

	roles, err := ra.ListRoles(context.Background())
	if err != nil {
		t.Fatalf("ListRoles: %v", err)
	}
	if len(roles) != 3 {
		t.Fatalf("got %d roles, want 3", len(roles))
	}

	// ClusterRoles should come first, sorted by name.
	if roles[0].Kind != "ClusterRole" || roles[0].Name != "alpha-role" {
		t.Errorf("roles[0] = %s/%s, want ClusterRole/alpha-role", roles[0].Kind, roles[0].Name)
	}
	if roles[1].Kind != "ClusterRole" || roles[1].Name != "zebra-role" {
		t.Errorf("roles[1] = %s/%s, want ClusterRole/zebra-role", roles[1].Kind, roles[1].Name)
	}
	if roles[2].Kind != "Role" || roles[2].Name != "ns-role" {
		t.Errorf("roles[2] = %s/%s, want Role/ns-role", roles[2].Kind, roles[2].Name)
	}
}

func TestListRoles_AggregationLabels(t *testing.T) {
	t.Parallel()

	client := fake.NewSimpleClientset(
		&rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: "agg-role"},
			AggregationRule: &rbacv1.AggregationRule{
				ClusterRoleSelectors: []metav1.LabelSelector{
					{MatchLabels: map[string]string{"rbac.authorization.k8s.io/aggregate-to-edit": "true"}},
				},
			},
		},
	)
	ra := NewAnalyzer(client)

	roles, err := ra.ListRoles(context.Background())
	if err != nil {
		t.Fatalf("ListRoles: %v", err)
	}
	if len(roles) != 1 {
		t.Fatalf("got %d roles, want 1", len(roles))
	}
	if roles[0].AggregationLabels == nil {
		t.Fatal("expected aggregation labels to be populated")
	}
	if roles[0].AggregationLabels["rbac.authorization.k8s.io/aggregate-to-edit"] != "true" {
		t.Error("aggregation label not found")
	}
}

// ListBindings

func TestListBindings_Empty(t *testing.T) {
	t.Parallel()

	client := fake.NewSimpleClientset()
	ra := NewAnalyzer(client)

	bindings, err := ra.ListBindings(context.Background())
	if err != nil {
		t.Fatalf("ListBindings: %v", err)
	}
	if len(bindings) != 0 {
		t.Errorf("got %d bindings, want 0", len(bindings))
	}
}

func TestListBindings_MixedTypes(t *testing.T) {
	t.Parallel()

	client := fake.NewSimpleClientset(
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "crb-admin"},
			RoleRef: rbacv1.RoleRef{
				APIGroup: "rbac.authorization.k8s.io",
				Kind:     "ClusterRole",
				Name:     "cluster-admin",
			},
			Subjects: []rbacv1.Subject{
				{Kind: "User", Name: "admin-user"},
			},
		},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "rb-dev", Namespace: "dev"},
			RoleRef: rbacv1.RoleRef{
				APIGroup: "rbac.authorization.k8s.io",
				Kind:     "Role",
				Name:     "dev-role",
			},
			Subjects: []rbacv1.Subject{
				{Kind: "User", Name: "dev-user"},
			},
		},
	)
	ra := NewAnalyzer(client)

	bindings, err := ra.ListBindings(context.Background())
	if err != nil {
		t.Fatalf("ListBindings: %v", err)
	}
	if len(bindings) != 2 {
		t.Fatalf("got %d bindings, want 2", len(bindings))
	}

	// Check ClusterRoleBinding.
	found := false
	for _, b := range bindings {
		if b.Kind == "ClusterRoleBinding" && b.Name == "crb-admin" {
			found = true
			if b.RoleRef.Name != "cluster-admin" {
				t.Errorf("RoleRef.Name = %q, want %q", b.RoleRef.Name, "cluster-admin")
			}
		}
	}
	if !found {
		t.Error("ClusterRoleBinding crb-admin not found")
	}
}
