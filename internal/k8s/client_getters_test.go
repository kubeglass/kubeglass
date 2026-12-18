// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"testing"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
)

// newTestKM returns a KubeManager for tests with an empty fake cluster.
func newTestKM(t *testing.T) *KubeManager {
	t.Helper()
	cs := fake.NewSimpleClientset()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{})
	return NewTestKubeManager(cs, dc)
}

// Getter tests

func TestClientset_Getter(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	if km.Clientset() == nil {
		t.Fatal("Clientset() returned nil")
	}
}

func TestStreamClientset_Getter(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	if km.StreamClientset() == nil {
		t.Fatal("StreamClientset() returned nil")
	}
}

func TestRESTConfig_Getter(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	cfg := km.RESTConfig()
	if cfg == nil {
		t.Fatal("RESTConfig() returned nil")
	}
	if cfg.Host != "https://localhost:6443" {
		t.Errorf("Host = %q, want https://localhost:6443", cfg.Host)
	}
}

func TestDynamicClient_Getter(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	if km.DynamicClient() == nil {
		t.Fatal("DynamicClient() returned nil")
	}
}

func TestCurrentContext_Getter(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	if km.CurrentContext() != "test-context" {
		t.Errorf("CurrentContext() = %q, want test-context", km.CurrentContext())
	}
}

func TestIsInCluster_Default(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	if km.IsInCluster() {
		t.Error("expected IsInCluster()=false for test manager")
	}
}

func TestCircuitBreaker_Getter(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	if km.CircuitBreaker() == nil {
		t.Fatal("CircuitBreaker() returned nil")
	}
}

// Registry tests

func TestClusterRegistryCopy_Empty(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	copy := km.ClusterRegistryCopy()
	if len(copy) != 0 {
		t.Errorf("expected 0 entries, got %d", len(copy))
	}
}

func TestClusterRegistryCopy_ScrubsCredentials(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	km.clusterRegistry["prod"] = &ClusterClient{
		Context:    "prod",
		RESTConfig: km.restConfig,
	}

	copyMap := km.ClusterRegistryCopy()
	cc := copyMap["prod"]
	if cc == nil {
		t.Fatal("expected prod in copy")
	}
	if cc.RESTConfig.BearerToken != "" {
		t.Error("BearerToken not scrubbed")
	}
	if cc.RESTConfig.Password != "" {
		t.Error("Password not scrubbed")
	}
}

// closeClusterClientTransport

func TestCloseClusterClientTransport_NilClient(t *testing.T) {
	t.Parallel()
	if err := closeClusterClientTransport(nil); err != nil {
		t.Errorf("expected nil error, got %v", err)
	}
}

func TestCloseClusterClientTransport_NilClientset(t *testing.T) {
	t.Parallel()
	cc := &ClusterClient{}
	if err := closeClusterClientTransport(cc); err != nil {
		t.Errorf("expected nil error, got %v", err)
	}
}

func TestCloseClusterClientTransport_FakeClientset(t *testing.T) {
	t.Parallel()
	cc := &ClusterClient{Clientset: fake.NewSimpleClientset()}
	if err := closeClusterClientTransport(cc); err != nil {
		t.Errorf("expected nil error, got %v", err)
	}
}

// In-cluster mode guards

func TestListContexts_InCluster(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	km.inCluster = true

	contexts, err := km.ListContexts()
	if err != nil {
		t.Fatalf("ListContexts() error: %v", err)
	}
	if len(contexts) != 1 {
		t.Fatalf("expected 1 context, got %d", len(contexts))
	}
	if contexts[0].Name != "in-cluster" {
		t.Errorf("Name = %q, want in-cluster", contexts[0].Name)
	}
	if !contexts[0].IsCurrent {
		t.Error("expected IsCurrent=true")
	}
	if contexts[0].AuthInfoType != "service-account" {
		t.Errorf("AuthInfoType = %q, want service-account", contexts[0].AuthInfoType)
	}
}

func TestSwitchContext_InCluster(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	km.inCluster = true

	err := km.SwitchContext("some-context")
	if err == nil {
		t.Fatal("expected error for in-cluster mode")
	}
}

func TestRemoveContext_InCluster(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	km.inCluster = true

	err := km.RemoveContext("some-context")
	if err == nil {
		t.Fatal("expected error for in-cluster mode")
	}
}

func TestRESTConfigForContext_InCluster_SelfContext(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	km.inCluster = true

	cfg, err := km.RESTConfigForContext("in-cluster")
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if cfg == nil {
		t.Fatal("expected non-nil config")
	}
	if cfg.Host != "https://localhost:6443" {
		t.Errorf("Host = %q, want https://localhost:6443", cfg.Host)
	}
}

func TestRESTConfigForContext_InCluster_OtherContext(t *testing.T) {
	t.Parallel()
	km := newTestKM(t)
	km.inCluster = true

	_, err := km.RESTConfigForContext("other")
	if err == nil {
		t.Fatal("expected error for non-in-cluster context")
	}
}
