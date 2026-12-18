// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// A node often has two taints of one key, such as a dedicated node's
// NoSchedule and NoExecute: the API server keeps taints unique by key and
// effect, and kubectl taint key:effect- removes one of them.
func taintedNode() *corev1.Node {
	return &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "gpu-1"},
		Spec: corev1.NodeSpec{Taints: []corev1.Taint{
			{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule},
			{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoExecute},
			{Key: "other", Value: "x", Effect: corev1.TaintEffectPreferNoSchedule},
		}},
	}
}

func nodeTaints(t *testing.T, h *Handler) []string {
	t.Helper()
	node, err := h.kubeManager.Request(context.Background()).Clientset.CoreV1().Nodes().Get(context.Background(), "gpu-1", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get node: %v", err)
	}
	out := make([]string, 0, len(node.Spec.Taints))
	for _, tn := range node.Spec.Taints {
		out = append(out, tn.Key+":"+string(tn.Effect))
	}
	return out
}

func TestRemoveTaintWithEffectRemovesOnlyThatTaint(t *testing.T) {
	t.Parallel()
	h, r := testAPIRouter(t, taintedNode())
	rec := apiDelete(t, r, "/api/v1/nodes/gpu-1/taint/dedicated?effect=NoExecute")
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	got := nodeTaints(t, h)
	want := []string{"dedicated:NoSchedule", "other:PreferNoSchedule"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("taints %v, want %v", got, want)
	}
}

func TestRemoveTaintWithoutEffectRemovesEveryTaintOfTheKey(t *testing.T) {
	t.Parallel()
	h, r := testAPIRouter(t, taintedNode())
	rec := apiDelete(t, r, "/api/v1/nodes/gpu-1/taint/dedicated")
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if got := nodeTaints(t, h); len(got) != 1 || got[0] != "other:PreferNoSchedule" {
		t.Fatalf("taints %v, want only other:PreferNoSchedule", got)
	}
}

func TestRemoveTaintWithEffectTheNodeLacks(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, taintedNode())
	if rec := apiDelete(t, r, "/api/v1/nodes/gpu-1/taint/other?effect=NoExecute"); rec.Code != http.StatusNotFound {
		t.Fatalf("status %d, want 404: %s", rec.Code, rec.Body.String())
	}
	if rec := apiDelete(t, r, "/api/v1/nodes/gpu-1/taint/dedicated?effect=Sometimes"); rec.Code != http.StatusBadRequest {
		t.Fatalf("status %d, want 400: %s", rec.Code, rec.Body.String())
	}
}

func TestAddTaintOfAKeyWithAnotherEffect(t *testing.T) {
	t.Parallel()
	node := taintedNode()
	node.Spec.Taints = node.Spec.Taints[:1]
	h, r := testAPIRouter(t, node)
	if rec := apiPost(t, r, "/api/v1/nodes/gpu-1/taint", `{"key":"dedicated","value":"gpu","effect":"NoExecute"}`); rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if got := nodeTaints(t, h); len(got) != 2 || got[1] != "dedicated:NoExecute" {
		t.Fatalf("taints %v", got)
	}
	// The same key and effect again is the conflict.
	if rec := apiPost(t, r, "/api/v1/nodes/gpu-1/taint", `{"key":"dedicated","value":"cpu","effect":"NoExecute"}`); rec.Code != http.StatusConflict {
		t.Fatalf("status %d, want 409: %s", rec.Code, rec.Body.String())
	}
}
