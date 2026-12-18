// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"sort"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// quantityMilliValue / quantityValue - node_allocation_handlers.go

func TestQuantityMilliValue(t *testing.T) {
	t.Parallel()

	t.Run("nil resource list", func(t *testing.T) {
		if got := quantityMilliValue(nil, corev1.ResourceCPU); got != 0 {
			t.Errorf("expected 0, got %d", got)
		}
	})

	t.Run("missing key", func(t *testing.T) {
		rl := corev1.ResourceList{
			corev1.ResourceMemory: resource.MustParse("512Mi"),
		}
		if got := quantityMilliValue(rl, corev1.ResourceCPU); got != 0 {
			t.Errorf("expected 0, got %d", got)
		}
	})

	t.Run("250m CPU", func(t *testing.T) {
		rl := corev1.ResourceList{
			corev1.ResourceCPU: resource.MustParse("250m"),
		}
		got := quantityMilliValue(rl, corev1.ResourceCPU)
		if got != 250 {
			t.Errorf("expected 250, got %d", got)
		}
	})

	t.Run("2 CPU cores", func(t *testing.T) {
		rl := corev1.ResourceList{
			corev1.ResourceCPU: resource.MustParse("2"),
		}
		got := quantityMilliValue(rl, corev1.ResourceCPU)
		if got != 2000 {
			t.Errorf("expected 2000, got %d", got)
		}
	})
}

func TestQuantityValue(t *testing.T) {
	t.Parallel()

	t.Run("nil resource list", func(t *testing.T) {
		if got := quantityValue(nil, corev1.ResourceMemory); got != 0 {
			t.Errorf("expected 0, got %d", got)
		}
	})

	t.Run("missing key", func(t *testing.T) {
		rl := corev1.ResourceList{
			corev1.ResourceCPU: resource.MustParse("1"),
		}
		if got := quantityValue(rl, corev1.ResourceMemory); got != 0 {
			t.Errorf("expected 0, got %d", got)
		}
	})

	t.Run("512Mi memory", func(t *testing.T) {
		rl := corev1.ResourceList{
			corev1.ResourceMemory: resource.MustParse("512Mi"),
		}
		got := quantityValue(rl, corev1.ResourceMemory)
		if got != 536870912 {
			t.Errorf("expected 536870912, got %d", got)
		}
	})
}

// podResourceTotals - node_allocation_handlers.go

func TestPodResourceTotals(t *testing.T) {
	t.Parallel()

	t.Run("single container", func(t *testing.T) {
		pod := corev1.Pod{
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{
					{
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceCPU:    resource.MustParse("500m"),
								corev1.ResourceMemory: resource.MustParse("256Mi"),
							},
							Limits: corev1.ResourceList{
								corev1.ResourceCPU:    resource.MustParse("1"),
								corev1.ResourceMemory: resource.MustParse("512Mi"),
							},
						},
					},
				},
			},
		}
		cpuReq, cpuLim, memReq, memLim := podResourceTotals(pod)
		if cpuReq != 500 {
			t.Errorf("cpuReq = %d, want 500", cpuReq)
		}
		if cpuLim != 1000 {
			t.Errorf("cpuLim = %d, want 1000", cpuLim)
		}
		if memReq != 268435456 {
			t.Errorf("memReq = %d, want 268435456", memReq)
		}
		if memLim != 536870912 {
			t.Errorf("memLim = %d, want 536870912", memLim)
		}
	})

	t.Run("multiple containers sum", func(t *testing.T) {
		pod := corev1.Pod{
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{
					{
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceCPU: resource.MustParse("100m"),
							},
						},
					},
					{
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceCPU: resource.MustParse("200m"),
							},
						},
					},
				},
			},
		}
		cpuReq, _, _, _ := podResourceTotals(pod)
		if cpuReq != 300 {
			t.Errorf("cpuReq = %d, want 300", cpuReq)
		}
	})

	t.Run("init container larger than app containers wins", func(t *testing.T) {
		cpu := func(v string) corev1.ResourceRequirements {
			return corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse(v)}}
		}
		pod := corev1.Pod{
			Spec: corev1.PodSpec{
				InitContainers: []corev1.Container{{Resources: cpu("2")}},
				Containers:     []corev1.Container{{Resources: cpu("300m")}, {Resources: cpu("200m")}},
			},
		}
		cpuReq, _, _, _ := podResourceTotals(pod)
		if cpuReq != 2000 {
			t.Errorf("cpuReq = %d, want 2000 (the init container needs more than the app containers combined)", cpuReq)
		}
	})

	t.Run("empty pod", func(t *testing.T) {
		pod := corev1.Pod{}
		cpuReq, cpuLim, memReq, memLim := podResourceTotals(pod)
		if cpuReq != 0 || cpuLim != 0 || memReq != 0 || memLim != 0 {
			t.Errorf("expected all zeros for empty pod")
		}
	})
}

// uniqueNamespaces - node_allocation_handlers.go

func TestUniqueNamespaces(t *testing.T) {
	t.Parallel()

	t.Run("empty", func(t *testing.T) {
		result := uniqueNamespaces(nil)
		if len(result) != 0 {
			t.Errorf("expected empty, got %d items", len(result))
		}
	})

	t.Run("deduplicates", func(t *testing.T) {
		pods := []corev1.Pod{
			{ObjectMeta: metav1.ObjectMeta{Namespace: "default"}},
			{ObjectMeta: metav1.ObjectMeta{Namespace: "kube-system"}},
			{ObjectMeta: metav1.ObjectMeta{Namespace: "default"}},
			{ObjectMeta: metav1.ObjectMeta{Namespace: "monitoring"}},
		}
		result := uniqueNamespaces(pods)
		sort.Strings(result)
		if len(result) != 3 {
			t.Fatalf("expected 3 namespaces, got %d", len(result))
		}
		expected := []string{"default", "kube-system", "monitoring"}
		for i, ns := range expected {
			if result[i] != ns {
				t.Errorf("result[%d] = %q, want %q", i, result[i], ns)
			}
		}
	})
}
