// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"context"
	"errors"
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func pod(ns, name string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "app:1"}}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
}

func namespace(name string) *corev1.Namespace {
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name}}
}

// namespaceUser denies what a user with RoleBindings in some namespaces
// can't do: list anything across the cluster, and the given resources in
// the given namespaces ("" for every namespace).
func namespaceUser(cs *fake.Clientset, denied map[string]string) {
	cs.PrependReactor("list", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		res := a.GetResource().Resource
		forbid := func() (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: res}, "", nil)
		}
		if ns, ok := denied[res]; ok && (ns == "" || ns == a.GetNamespace()) {
			return forbid()
		}
		if a.GetNamespace() == "" && res != "namespaces" {
			return forbid()
		}
		return false, nil, nil
	})
}

func TestScanReadsTheNamespacesTheUserCan(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(namespace("shop"), namespace("dev"), namespace("payroll"), namespace("kube-system"),
		pod("shop", "web"), pod("dev", "api"), pod("payroll", "pay"), pod("kube-system", "dns"))
	namespaceUser(cs, map[string]string{"pods": "payroll", "secrets": "shop"})

	res, err := NewScanner(cs).Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if !slices.Equal(res.Namespaces, []string{"dev", "shop"}) {
		t.Errorf("namespaces = %v, want dev and shop", res.Namespaces)
	}
	if !slices.Equal(res.SkippedNamespaces, []string{"payroll"}) {
		t.Errorf("skipped = %v, want payroll", res.SkippedNamespaces)
	}
	if res.ResourceCounts["pods"] != 2 {
		t.Errorf("pods = %d, want web and api", res.ResourceCounts["pods"])
	}
	for _, want := range []ResourceScope{{Resource: "persistentvolumes"}, {Resource: "nodes"}, {Resource: "secrets", Namespace: "shop"}} {
		if !slices.Contains(res.Unavailable, want) {
			t.Errorf("unavailable = %v, missing %v", res.Unavailable, want)
		}
	}
	if len(res.Unavailable) != 3 {
		t.Errorf("unavailable = %v, want only those three", res.Unavailable)
	}
}

func TestScanFallsBackToTheContextNamespace(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(pod("shop", "web"), pod("dev", "api"))
	namespaceUser(cs, map[string]string{"namespaces": ""})

	res, err := NewScanner(cs).WithFallbackNamespace("shop").Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if !slices.Equal(res.Namespaces, []string{"shop"}) || res.ResourceCounts["pods"] != 1 {
		t.Errorf("namespaces = %v, pods = %d, want shop's one pod", res.Namespaces, res.ResourceCounts["pods"])
	}
	if !slices.Contains(res.Unavailable, ResourceScope{Resource: "namespaces"}) {
		t.Errorf("unavailable = %v, want namespaces", res.Unavailable)
	}

	// Without a namespace to fall back to there is nothing to score.
	if _, err := NewScanner(cs).Scan(context.Background(), ScanOptions{}); !errors.Is(err, ErrNothingReadable) {
		t.Errorf("err = %v, want ErrNothingReadable", err)
	}
	// Nor in a namespace the user can't read.
	if _, err := NewScanner(cs).Scan(context.Background(), ScanOptions{Namespaces: []string{"dev"}}); err != nil {
		t.Errorf("dev: %v", err)
	}
	namespaceUser(cs, map[string]string{"pods": "dev"})
	if _, err := NewScanner(cs).Scan(context.Background(), ScanOptions{Namespaces: []string{"dev"}}); !errors.Is(err, ErrNothingReadable) {
		t.Errorf("err = %v, want ErrNothingReadable for dev", err)
	}
}

// A system namespace asked for by name is scanned without IncludeSystem.
func TestScanOfASystemNamespace(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(pod("kube-system", "dns"), pod("shop", "web"))
	res, err := NewScanner(cs).Scan(context.Background(), ScanOptions{Namespaces: []string{"kube-system"}})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.ResourceCounts["pods"] != 1 || !slices.Equal(res.Namespaces, []string{"kube-system"}) {
		t.Errorf("pods = %d, namespaces = %v", res.ResourceCounts["pods"], res.Namespaces)
	}
}
