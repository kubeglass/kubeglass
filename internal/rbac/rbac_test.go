// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
)

// mergeStrings tests

func TestMergeStrings(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		a, b []string
		want []string
	}{
		{name: "no overlap", a: []string{"default"}, b: []string{"kube-system"}, want: []string{"default", "kube-system"}},
		{name: "duplicates removed", a: []string{"default", "kube-system"}, b: []string{"kube-system", "production"}, want: []string{"default", "kube-system", "production"}},
		{name: "empty inputs", a: nil, b: nil, want: []string{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := mergeStrings(tt.a, tt.b)
			if len(got) != len(tt.want) {
				t.Fatalf("mergeStrings got %v, want %v", got, tt.want)
			}
			for i, v := range tt.want {
				if got[i] != v {
					t.Errorf("mergeStrings[%d] = %q, want %q", i, got[i], v)
				}
			}
		})
	}
}

// convertSubjects tests

func TestConvertSubjects(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		subjects []rbacv1.Subject
		wantLen  int
	}{
		{name: "nil subjects returns empty", subjects: nil, wantLen: 0},
		{name: "empty subjects returns empty", subjects: []rbacv1.Subject{}, wantLen: 0},
		{
			name: "converts subjects correctly",
			subjects: []rbacv1.Subject{
				{Kind: "User", Name: "alice"},
				{Kind: "ServiceAccount", Name: "deployer", Namespace: "default"},
			},
			wantLen: 2,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := convertSubjects(tt.subjects)
			if len(got) != tt.wantLen {
				t.Errorf("convertSubjects returned %d items, want %d", len(got), tt.wantLen)
			}
			for i, s := range tt.subjects {
				if got[i].Kind != s.Kind || got[i].Name != s.Name || got[i].Namespace != s.Namespace {
					t.Errorf("convertSubjects[%d] = %+v, want Kind=%q Name=%q Namespace=%q",
						i, got[i], s.Kind, s.Name, s.Namespace)
				}
			}
		})
	}
}

// sortedKeys tests

func TestSortedKeys(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		m    map[string]bool
		want []string
	}{
		{name: "returns sorted keys", m: map[string]bool{"c": true, "a": true, "b": true}, want: []string{"a", "b", "c"}},
		{name: "nil map returns empty", m: nil, want: []string{}},
		{name: "empty map returns empty", m: map[string]bool{}, want: []string{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := sortedKeys(tt.m)
			if len(got) != len(tt.want) {
				t.Fatalf("sortedKeys got %v, want %v", got, tt.want)
			}
			for i, v := range tt.want {
				if got[i] != v {
					t.Errorf("sortedKeys[%d] = %q, want %q", i, got[i], v)
				}
			}
		})
	}
}
