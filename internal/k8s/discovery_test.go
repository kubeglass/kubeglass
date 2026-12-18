// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime/schema"
)

// newTestDiscovery returns a ResourceDiscovery with pre-populated cache for testing.
func newTestDiscovery(t *testing.T, resources []APIResource, groups []APIGroupInfo) *ResourceDiscovery {
	t.Helper()
	rd := NewResourceDiscovery(nil)
	rd.mu.Lock()
	rd.resources = resources
	rd.groups = groups
	rd.lastRefresh = time.Now()
	rd.mu.Unlock()
	return rd
}

// NewResourceDiscovery

func TestNewResourceDiscovery(t *testing.T) {
	t.Parallel()
	rd := NewResourceDiscovery(nil)
	if rd == nil {
		t.Fatal("expected non-nil ResourceDiscovery")
	}
	if len(rd.Resources()) != 0 {
		t.Error("expected empty resources initially")
	}
	if len(rd.Groups()) != 0 {
		t.Error("expected empty groups initially")
	}
	if rd.LastRefresh() != (time.Time{}) {
		t.Error("expected zero LastRefresh initially")
	}
}

// SetRefreshInterval

func TestSetRefreshInterval(t *testing.T) {
	t.Parallel()
	rd := NewResourceDiscovery(nil)
	rd.SetRefreshInterval(10 * time.Minute)
	if rd.refreshInterval != 10*time.Minute {
		t.Errorf("refreshInterval = %v, want 10m", rd.refreshInterval)
	}
}

func TestSetRefreshInterval_IgnoresNonPositive(t *testing.T) {
	t.Parallel()
	rd := NewResourceDiscovery(nil)
	original := rd.refreshInterval
	rd.SetRefreshInterval(0)
	if rd.refreshInterval != original {
		t.Error("should not change for zero duration")
	}
	rd.SetRefreshInterval(-1 * time.Second)
	if rd.refreshInterval != original {
		t.Error("should not change for negative duration")
	}
}

// Resources - deep copy

func TestResources_DeepCopy(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, []APIResource{
		{Group: "apps", Version: "v1", Kind: "Deployment", Name: "deployments", Verbs: []string{"get", "list"}, ShortNames: []string{"deploy"}},
	}, nil)

	rr := rd.Resources()
	if len(rr) != 1 {
		t.Fatalf("expected 1 resource, got %d", len(rr))
	}
	// Mutate returned slice.
	rr[0].Verbs[0] = "MUTATED"
	rr[0].ShortNames[0] = "MUTATED"

	// Original cache should be unaffected.
	original := rd.Resources()
	if original[0].Verbs[0] == "MUTATED" {
		t.Error("Resources() should return deep copies - Verbs was mutated")
	}
	if original[0].ShortNames[0] == "MUTATED" {
		t.Error("Resources() should return deep copies - ShortNames was mutated")
	}
}

// Groups - deep copy

func TestGroups_DeepCopy(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, nil, []APIGroupInfo{
		{Name: "apps", PreferredVersion: "v1", Versions: []string{"v1", "v1beta1"}},
	})

	gg := rd.Groups()
	if len(gg) != 1 {
		t.Fatalf("expected 1 group, got %d", len(gg))
	}
	gg[0].Versions[0] = "MUTATED"

	original := rd.Groups()
	if original[0].Versions[0] == "MUTATED" {
		t.Error("Groups() should return deep copies - Versions was mutated")
	}
}

// HasCRD

func TestHasCRD(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, []APIResource{
		{Group: "networking.istio.io", Version: "v1", Kind: "VirtualService"},
		{Group: "apps", Version: "v1", Kind: "Deployment"},
	}, nil)

	tests := []struct {
		group string
		kind  string
		want  bool
	}{
		{"networking.istio.io", "VirtualService", true},
		{"Networking.Istio.IO", "virtualservice", true}, // case-insensitive
		{"apps", "Deployment", true},
		{"apps", "StatefulSet", false},
		{"missing.group", "Missing", false},
	}
	for _, tc := range tests {
		t.Run(tc.group+"/"+tc.kind, func(t *testing.T) {
			t.Parallel()
			if got := rd.HasCRD(tc.group, tc.kind); got != tc.want {
				t.Errorf("HasCRD(%q, %q) = %v, want %v", tc.group, tc.kind, got, tc.want)
			}
		})
	}
}

// FindResource

func TestFindResource_Found(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, []APIResource{
		{Group: "apps", Version: "v1", Kind: "Deployment", Name: "deployments", Verbs: []string{"get", "list"}},
	}, nil)

	res, found := rd.FindResource(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"})
	if !found {
		t.Fatal("expected to find Deployment")
	}
	if res.Name != "deployments" {
		t.Errorf("Name = %q, want %q", res.Name, "deployments")
	}
}

func TestFindResource_NotFound(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, nil, nil)
	_, found := rd.FindResource(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"})
	if found {
		t.Error("expected not found on empty cache")
	}
}

// FindResourceByGVR

func TestFindResourceByGVR_Found(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, []APIResource{
		{Group: "", Version: "v1", Kind: "Pod", Name: "pods", Verbs: []string{"get", "list", "watch"}},
	}, nil)

	res, found := rd.FindResourceByGVR("", "v1", "pods")
	if !found {
		t.Fatal("expected to find pods")
	}
	if res.Kind != "Pod" {
		t.Errorf("Kind = %q, want %q", res.Kind, "Pod")
	}
}

func TestFindResourceByGVR_NotFound(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, nil, nil)
	_, found := rd.FindResourceByGVR("apps", "v1", "deployments")
	if found {
		t.Error("expected not found on empty cache")
	}
}

// SupportsVerb

func TestSupportsVerb(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, []APIResource{
		{Group: "apps", Version: "v1", Name: "deployments", Verbs: []string{"get", "list", "create"}},
	}, nil)

	if !rd.SupportsVerb("apps", "v1", "deployments", "get") {
		t.Error("should support 'get'")
	}
	if !rd.SupportsVerb("apps", "v1", "deployments", "list") {
		t.Error("should support 'list'")
	}
	if rd.SupportsVerb("apps", "v1", "deployments", "delete") {
		t.Error("should not support 'delete'")
	}
}

func TestSupportsVerb_UnknownResource(t *testing.T) {
	t.Parallel()
	rd := newTestDiscovery(t, nil, nil)
	// Unknown resources should return true (assume supported).
	if !rd.SupportsVerb("unknown", "v1", "things", "get") {
		t.Error("unknown resource should be assumed to support verb")
	}
}

// LastRefresh

func TestLastRefresh(t *testing.T) {
	t.Parallel()
	rd := NewResourceDiscovery(nil)
	if !rd.LastRefresh().IsZero() {
		t.Error("expected zero time before any refresh")
	}

	now := time.Now()
	rd.mu.Lock()
	rd.lastRefresh = now
	rd.mu.Unlock()

	if lr := rd.LastRefresh(); !lr.Equal(now) {
		t.Errorf("LastRefresh() = %v, want %v", lr, now)
	}
}

// SetCircuitBreaker

func TestSetCircuitBreaker(t *testing.T) {
	t.Parallel()
	rd := NewResourceDiscovery(nil)
	cb := NewCircuitBreaker()
	rd.SetCircuitBreaker(cb)
	if rd.circuitBreaker != cb {
		t.Error("circuit breaker not set")
	}
}
