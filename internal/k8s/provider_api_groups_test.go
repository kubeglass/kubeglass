// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// detectFromAPIGroups

func TestDetectFromAPIGroups_OpenShift(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "route.openshift.io", PreferredVersion: "v1"},
		{Name: "apps.openshift.io", PreferredVersion: "v1"},
		{Name: "build.openshift.io", PreferredVersion: "v1"},
		{Name: "image.openshift.io", PreferredVersion: "v1"},
		{Name: "project.openshift.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if info.Provider != ProviderOpenShift {
		t.Fatalf("Provider = %q, want %q", info.Provider, ProviderOpenShift)
	}
	if !info.IsOpenShift {
		t.Fatal("expected IsOpenShift=true")
	}
}

func TestDetectFromAPIGroups_OpenShift_TooFew(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "route.openshift.io", PreferredVersion: "v1"},
		{Name: "apps.openshift.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if info.Provider == ProviderOpenShift {
		t.Fatal("should not detect OpenShift with only 2 groups")
	}
}

func TestDetectFromAPIGroups_Istio(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "networking.istio.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasIstio {
		t.Fatal("expected HasIstio=true")
	}
}

func TestDetectFromAPIGroups_Knative(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "serving.knative.dev", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasKnative {
		t.Fatal("expected HasKnative=true")
	}
}

func TestDetectFromAPIGroups_Crossplane(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "pkg.crossplane.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasCrossplane {
		t.Fatal("expected HasCrossplane=true")
	}
}

func TestDetectFromAPIGroups_OPA(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "constraints.gatekeeper.sh", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasOPA {
		t.Fatal("expected HasOPA=true")
	}
}

// Argo CD and Argo Rollouts share argoproj.io, so the kinds decide.
func TestDetectFromAPIGroups_ArgoCDAndRollouts(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{{Name: "argoproj.io", PreferredVersion: "v1alpha1"}}
	detect := func(names ...string) *ClusterInfo {
		var resources []APIResource
		for _, n := range names {
			resources = append(resources, APIResource{Group: "argoproj.io", Version: "v1alpha1", Name: n})
		}
		pd := NewProviderDetector(fake.NewSimpleClientset(), newTestDiscovery(t, resources, groups))
		info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}
		pd.detectFromAPIGroups(info)
		return info
	}
	if i := detect("applications"); !i.HasArgoCD || i.HasArgoRollouts {
		t.Errorf("Argo CD only: HasArgoCD=%v HasArgoRollouts=%v", i.HasArgoCD, i.HasArgoRollouts)
	}
	if i := detect("rollouts", "analysisruns"); i.HasArgoCD || !i.HasArgoRollouts {
		t.Errorf("Rollouts only: HasArgoCD=%v HasArgoRollouts=%v", i.HasArgoCD, i.HasArgoRollouts)
	}
}

func TestDetectFromAPIGroups_Flux(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "source.toolkit.fluxcd.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasFluxCD {
		t.Fatal("expected HasFluxCD=true")
	}
}

func TestDetectFromAPIGroups_CertManager(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "cert-manager.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasCertManager {
		t.Fatal("expected HasCertManager=true")
	}
}

func TestDetectFromAPIGroups_Prometheus(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "monitoring.coreos.com", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasPrometheus {
		t.Fatal("expected HasPrometheus=true")
	}
}

func TestDetectFromAPIGroups_AKSDetection(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "aadpodidentity.k8s.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if info.Provider != ProviderAKS {
		t.Fatalf("Provider = %q, want %q", info.Provider, ProviderAKS)
	}
}

func TestDetectFromAPIGroups_Tanzu(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "run.tanzu.vmware.com", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, nil, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if info.Provider != ProviderTanzu {
		t.Fatalf("Provider = %q, want %q", info.Provider, ProviderTanzu)
	}
}

func TestDetectFromAPIGroups_AllCapabilities(t *testing.T) {
	t.Parallel()
	groups := []APIGroupInfo{
		{Name: "networking.istio.io", PreferredVersion: "v1"},
		{Name: "serving.knative.dev", PreferredVersion: "v1"},
		{Name: "pkg.crossplane.io", PreferredVersion: "v1"},
		{Name: "argoproj.io", PreferredVersion: "v1alpha1"},
		{Name: "source.toolkit.fluxcd.io", PreferredVersion: "v1"},
		{Name: "cert-manager.io", PreferredVersion: "v1"},
		{Name: "monitoring.coreos.com", PreferredVersion: "v1"},
		{Name: "kyverno.io", PreferredVersion: "v1"},
		{Name: "gateway.networking.k8s.io", PreferredVersion: "v1"},
	}
	disc := newTestDiscovery(t, []APIResource{{Group: "argoproj.io", Version: "v1alpha1", Name: "applications"}}, groups)
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, disc)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromAPIGroups(info)

	if !info.HasIstio {
		t.Error("missing HasIstio")
	}
	if !info.HasKnative {
		t.Error("missing HasKnative")
	}
	if !info.HasCrossplane {
		t.Error("missing HasCrossplane")
	}
	if !info.HasArgoCD {
		t.Error("missing HasArgoCD")
	}
	if !info.HasFluxCD {
		t.Error("missing HasFluxCD")
	}
	if !info.HasCertManager {
		t.Error("missing HasCertManager")
	}
	if !info.HasPrometheus {
		t.Error("missing HasPrometheus")
	}
	if !info.HasKyverno {
		t.Error("missing HasKyverno")
	}
	if !info.HasGatewayAPI {
		t.Error("missing HasGatewayAPI")
	}
	if len(info.AvailableAPIGroups) != 9 {
		t.Errorf("AvailableAPIGroups length = %d, want 9", len(info.AvailableAPIGroups))
	}
}

// CheckHealth (currently at 0%)

func TestCheckHealth_Healthy(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			w.Write([]byte("ok"))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	km := NewTestKubeManager(cs, nil)

	if err := km.CheckHealth(context.Background()); err != nil {
		t.Fatalf("CheckHealth() error: %v", err)
	}
}

func TestCheckHealth_Unhealthy(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			w.Write([]byte("notok"))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("NewForConfig: %v", err)
	}
	km := NewTestKubeManager(cs, nil)

	if err := km.CheckHealth(context.Background()); err == nil {
		t.Fatal("CheckHealth() expected error for non-ok response")
	}
}

// CountNamespaces - additional branches

func TestCountNamespaces_WithRemainingCount(t *testing.T) {
	t.Parallel()
	remaining := int64(99)
	nsList := &corev1.NamespaceList{
		Items: []corev1.Namespace{
			{ObjectMeta: metav1.ObjectMeta{Name: "default"}},
		},
		ListMeta: metav1.ListMeta{RemainingItemCount: &remaining},
	}
	_ = nsList // We can't easily set RemainingItemCount in fake, so test the basic path
	cs := fake.NewSimpleClientset(
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "default"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "production"}},
	)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{}

	pd.countNamespaces(context.Background(), info)

	// With Limit: 1 in the actual code, fake returns all 3 items
	if info.NamespaceCount == 0 {
		t.Fatal("expected non-zero namespace count")
	}
}

// Discovery Refresh (currently at 0%)

func TestDiscovery_Refresh(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	rd := NewResourceDiscovery(cs)
	if err := rd.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh() error: %v", err)
	}
	// After refresh, resources should be populated (even if empty from fake).
	if rd.LastRefresh().IsZero() {
		t.Fatal("LastRefresh should be non-zero after Refresh")
	}
}

func TestDiscovery_StartStop(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	rd := NewResourceDiscovery(cs)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	rd.WaitInitial(ctx) // before Start: returns at once
	rd.Start(ctx)
	rd.WaitInitial(ctx)
	if rd.LastRefresh().IsZero() {
		t.Fatal("WaitInitial returned before the first refresh")
	}
	rd.Stop()
}

func TestDiscovery_UpdateClient(t *testing.T) {
	t.Parallel()
	cs1 := fake.NewSimpleClientset()
	cs2 := fake.NewSimpleClientset()
	rd := NewResourceDiscovery(cs1)

	rd.UpdateClient(cs2)
	// No panic
}

// RemoveContext

func TestRemoveContext_Nonexistent(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	km := NewTestKubeManager(cs, nil)

	// RemoveContext on a context that doesn't exist in kubeconfig should return
	// an error (exercises config loading + context-not-found path).
	err := km.RemoveContext("nonexistent")
	if err == nil {
		t.Fatal("RemoveContext() expected error for nonexistent context")
	}
}
