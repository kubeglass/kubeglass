// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"fmt"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// An admin's search of 5,000 pods from the informer cache, matching a few.
func BenchmarkSearchCachedPods(b *testing.B) {
	objs := make([]runtime.Object, 0, 5000)
	for i := range 5000 {
		objs = append(objs, &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("pod-%04d", i), Namespace: fmt.Sprintf("ns-%02d", i%50), Labels: map[string]string{"app": fmt.Sprintf("app-%d", i%40)}},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "registry.example.com/app:1"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		})
	}
	h := testAPIHandler(b, objs...)
	clients := h.kubeManager.Request(context.Background())
	pods := map[string]bool{"pod": true}
	// Let the cache load.
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if out, _, _ := h.searchObjects(context.Background(), clients, "pod-0001", "", pods); len(out) > 0 {
			break
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		h.searchObjects(context.Background(), clients, "pod-0042", "", pods)
	}
}
