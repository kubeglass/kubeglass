// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

import (
	"context"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fake "k8s.io/client-go/dynamic/fake"
	fakecs "k8s.io/client-go/kubernetes/fake"
)

// --- ArgoCD helpers ---

func newArgoApp(ns, name string, extra map[string]any) *unstructured.Unstructured {
	obj := map[string]any{
		"apiVersion": "argoproj.io/v1alpha1",
		"kind":       "Application",
		"metadata":   map[string]any{"name": name, "namespace": ns},
		"spec": map[string]any{
			"source":      map[string]any{"repoURL": "https://github.com/org/repo"},
			"destination": map[string]any{"server": "https://kubernetes.default.svc"},
			"project":     "default",
		},
	}
	for k, v := range extra {
		obj[k] = v
	}
	u := &unstructured.Unstructured{Object: obj}
	u.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "argoproj.io", Version: "v1alpha1", Kind: "Application",
	})
	return u
}

func newArgoDC(objs ...runtime.Object) *fake.FakeDynamicClient {
	scheme := runtime.NewScheme()
	return fake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			argoAppGVR:        "ApplicationList",
			argoAppProjectGVR: "AppProjectList",
		},
		objs...,
	)
}

func newArgoProvider(objs ...runtime.Object) *ArgoCDProvider {
	dc := newArgoDC(objs...)
	cs := fakecs.NewSimpleClientset()
	return NewArgoCDProvider(dc, cs, "argocd")
}

// --- Flux helpers ---

func newFluxKustomization(ns, name string, extra map[string]any) *unstructured.Unstructured {
	obj := map[string]any{
		"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
		"kind":       "Kustomization",
		"metadata":   map[string]any{"name": name, "namespace": ns},
		"spec": map[string]any{
			"sourceRef": map[string]any{"kind": "GitRepository", "name": "my-repo"},
			"path":      "./deploy",
		},
	}
	for k, v := range extra {
		obj[k] = v
	}
	u := &unstructured.Unstructured{Object: obj}
	u.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Kind: "Kustomization",
	})
	return u
}

func newFluxHelmRelease(ns, name string, extra map[string]any) *unstructured.Unstructured {
	obj := map[string]any{
		"apiVersion": "helm.toolkit.fluxcd.io/v2",
		"kind":       "HelmRelease",
		"metadata":   map[string]any{"name": name, "namespace": ns},
		"spec": map[string]any{
			"chart": map[string]any{
				"spec": map[string]any{
					"chart":   "nginx",
					"version": "1.0.0",
				},
			},
		},
	}
	for k, v := range extra {
		obj[k] = v
	}
	u := &unstructured.Unstructured{Object: obj}
	u.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "helm.toolkit.fluxcd.io", Version: "v2", Kind: "HelmRelease",
	})
	return u
}

func newFluxDC(objs ...runtime.Object) *fake.FakeDynamicClient {
	scheme := runtime.NewScheme()
	return fake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			fluxKustomizationGVR:      "KustomizationList",
			fluxHelmReleaseGVR:        "HelmReleaseList",
			fluxHelmReleaseV2Beta1GVR: "HelmReleaseList",
			fluxGitRepoGVR:            "GitRepositoryList",
			fluxHelmRepoGVR:           "HelmRepositoryList",
			fluxHelmRepoV1Beta2GVR:    "HelmRepositoryList",
			fluxOCIRepoGVR:            "OCIRepositoryList",
			fluxOCIRepoV1Beta2GVR:     "OCIRepositoryList",
		},
		objs...,
	)
}

func newFluxProvider(objs ...runtime.Object) *FluxProvider {
	dc := newFluxDC(objs...)
	cs := fakecs.NewSimpleClientset()
	return NewFluxProvider(dc, cs, "flux-system")
}

// ============================================================
// ArgoCD Write Operations
// ============================================================

func TestArgoCD_SyncApplication_Basic(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", nil)
	p := newArgoProvider(app)

	result, err := p.SyncApplication(context.Background(), "argocd", "myapp", "", SyncOptions{
		Prune:    true,
		Revision: "abc123",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result.Status != "Syncing" {
		t.Errorf("status = %q, want Syncing", result.Status)
	}
}

func TestArgoCD_SyncApplication_WithOptions(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", nil)
	p := newArgoProvider(app)

	result, err := p.SyncApplication(context.Background(), "argocd", "myapp", "", SyncOptions{
		Prune:    true,
		Force:    true,
		DryRun:   true,
		Strategy: "hook",
		Resources: []SyncResource{
			{Group: "apps", Kind: "Deployment", Name: "web", Namespace: "default"},
		},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result == nil {
		t.Fatal("expected non-nil result")
	}
}

func TestArgoCD_SyncApplication_NotFound(t *testing.T) {
	t.Parallel()
	p := newArgoProvider() // no apps
	_, err := p.SyncApplication(context.Background(), "argocd", "gone", "", SyncOptions{})
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}

func TestArgoCD_RefreshApplication_Normal(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", nil)
	p := newArgoProvider(app)

	err := p.RefreshApplication(context.Background(), "argocd", "myapp", "", false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestArgoCD_RefreshApplication_Hard(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", nil)
	p := newArgoProvider(app)

	err := p.RefreshApplication(context.Background(), "argocd", "myapp", "", true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestArgoCD_RefreshApplication_NotFound(t *testing.T) {
	t.Parallel()
	p := newArgoProvider()
	err := p.RefreshApplication(context.Background(), "argocd", "gone", "", false)
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}

func TestArgoCD_TerminateSync_Running(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", map[string]any{
		"status": map[string]any{
			"operationState": map[string]any{
				"phase":   "Running",
				"message": "sync in progress",
			},
		},
	})
	p := newArgoProvider(app)

	err := p.TerminateSync(context.Background(), "argocd", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestArgoCD_TerminateSync_NotRunning(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", map[string]any{
		"status": map[string]any{
			"operationState": map[string]any{
				"phase": "Succeeded",
			},
		},
	})
	p := newArgoProvider(app)

	err := p.TerminateSync(context.Background(), "argocd", "myapp", "")
	if err == nil {
		t.Fatal("expected error for non-running operation")
	}
}

func TestArgoCD_TerminateSync_NoOperation(t *testing.T) {
	t.Parallel()
	app := newArgoApp("argocd", "myapp", nil)
	p := newArgoProvider(app)

	err := p.TerminateSync(context.Background(), "argocd", "myapp", "")
	if err == nil {
		t.Fatal("expected error for no active operation")
	}
}

func TestArgoCD_GetSyncHistory_NotFound(t *testing.T) {
	t.Parallel()
	p := newArgoProvider()
	_, err := p.GetSyncHistory(context.Background(), "argocd", "gone", "")
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}

// Utility function tests.

func TestMarshalMergePatch(t *testing.T) {
	t.Parallel()
	data := map[string]any{"key": "value"}
	b, err := marshalMergePatch(data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(b) == 0 {
		t.Error("expected non-empty bytes")
	}
}

// ============================================================
// Flux Write Operations
// ============================================================

func TestFlux_SyncApplication_Kustomization(t *testing.T) {
	t.Parallel()
	ks := newFluxKustomization("flux-system", "myapp", nil)
	p := newFluxProvider(ks)

	result, err := p.SyncApplication(context.Background(), "flux-system", "myapp", "", SyncOptions{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result.Status != "Syncing" {
		t.Errorf("status = %q, want Syncing", result.Status)
	}
}

func TestFlux_SyncApplication_HelmRelease(t *testing.T) {
	t.Parallel()
	hr := newFluxHelmRelease("flux-system", "myapp", nil)
	p := newFluxProvider(hr)

	result, err := p.SyncApplication(context.Background(), "flux-system", "myapp", "", SyncOptions{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result.Status != "Syncing" {
		t.Errorf("status = %q, want Syncing", result.Status)
	}
}

func TestFlux_SyncApplication_NotFound(t *testing.T) {
	t.Parallel()
	p := newFluxProvider()
	_, err := p.SyncApplication(context.Background(), "flux-system", "gone", "", SyncOptions{})
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}

func TestFlux_RefreshApplication(t *testing.T) {
	t.Parallel()
	ks := newFluxKustomization("flux-system", "myapp", nil)
	p := newFluxProvider(ks)

	err := p.RefreshApplication(context.Background(), "flux-system", "myapp", "", false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestFlux_TerminateSync_NotFound(t *testing.T) {
	t.Parallel()
	p := newFluxProvider()
	err := p.TerminateSync(context.Background(), "flux-system", "gone", "")
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}

func TestFlux_RollbackApplication_NotSupported(t *testing.T) {
	t.Parallel()
	p := newFluxProvider()
	_, err := p.RollbackApplication(context.Background(), "flux-system", "myapp", "", RollbackOptions{ID: 1})
	if err == nil {
		t.Fatal("expected error — rollback not supported by Flux")
	}
}

func TestFlux_GetSyncHistory_Kustomization(t *testing.T) {
	t.Parallel()
	ks := newFluxKustomization("flux-system", "myapp", map[string]any{
		"status": map[string]any{
			"lastAppliedRevision":    "main@sha1:abc123def",
			"lastHandledReconcileAt": "2024-06-01T10:00:00Z",
		},
	})
	p := newFluxProvider(ks)

	entries, err := p.GetSyncHistory(context.Background(), "flux-system", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected 1 entry, got %d", len(entries))
	}
	if entries[0].Revision != "main@sha1:abc123def" {
		t.Errorf("revision = %q", entries[0].Revision)
	}
}

func TestFlux_GetSyncHistory_NoRevision(t *testing.T) {
	t.Parallel()
	ks := newFluxKustomization("flux-system", "myapp", nil)
	p := newFluxProvider(ks)

	entries, err := p.GetSyncHistory(context.Background(), "flux-system", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("expected 0 entries, got %d", len(entries))
	}
}

func TestFlux_GetSyncHistory_NotFound(t *testing.T) {
	t.Parallel()
	p := newFluxProvider()
	_, err := p.GetSyncHistory(context.Background(), "flux-system", "gone", "")
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}

func TestFlux_GetApp_ByKind(t *testing.T) {
	t.Parallel()
	// A Kustomization and a HelmRelease of the same name.
	p := newFluxProvider(newFluxKustomization("flux-system", "myapp", nil), newFluxHelmRelease("flux-system", "myapp", nil))

	for kind, want := range map[string]schema.GroupVersionResource{
		"":              fluxKustomizationGVR,
		"Kustomization": fluxKustomizationGVR,
		"HelmRelease":   fluxHelmReleaseGVR,
	} {
		obj, gvr, err := p.getApp(context.Background(), "flux-system", "myapp", kind)
		if err != nil {
			t.Fatalf("kind %q: unexpected error: %v", kind, err)
		}
		if gvr != want || obj.GetName() != "myapp" {
			t.Errorf("kind %q: gvr = %v, want %v", kind, gvr, want)
		}
	}
	if _, _, err := p.getApp(context.Background(), "flux-system", "myapp", "Application"); err == nil {
		t.Error("kind Application: want an error, Flux has none")
	}
}

func TestFlux_GetApp_HelmReleaseWithoutKind(t *testing.T) {
	t.Parallel()
	p := newFluxProvider(newFluxHelmRelease("flux-system", "myapp", nil))

	_, gvr, err := p.getApp(context.Background(), "flux-system", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if gvr != fluxHelmReleaseGVR {
		t.Errorf("gvr = %v, want fluxHelmReleaseGVR", gvr)
	}
}

func TestFlux_GetApp_NotFound(t *testing.T) {
	t.Parallel()
	p := newFluxProvider()
	_, _, err := p.getApp(context.Background(), "flux-system", "gone", "")
	if err == nil {
		t.Fatal("expected error for missing app")
	}
}
