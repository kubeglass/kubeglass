// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/nodeshell"
)

// At start KubeGlass deletes the node shell pods it left behind, in the
// node shell namespace, and nothing else: not another KubeGlass's, not
// one made after it started, not a pod named otherwise or elsewhere.
func TestOnlyThisKubeGlasssLeftoverNodeShellsAreDeleted(t *testing.T) {
	t.Parallel()
	before := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	shell := func(name, ns, instance, made string) *corev1.Pod {
		return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: ns,
			Labels:      map[string]string{nodeshell.LabelApp: nodeshell.AppName, nodeshell.LabelNodeShell: "true", nodeshell.LabelInstance: instance},
			Annotations: map[string]string{"kubeglass.io/created-at": made},
		}}
	}
	const mine = "aaaaaaaaaaaaaaaa"
	h, _ := testFullAPIRouter(t,
		shell("kubeglass-node-shell-n1-1", "kubeglass-system", mine, before),
		shell("kubeglass-node-shell-n1-2", "kubeglass-system", "bbbbbbbbbbbbbbbb", before),
		shell("kubeglass-node-shell-n1-3", "kubeglass-system", mine, time.Now().Add(time.Hour).UTC().Format(time.RFC3339)),
		shell("app-1", "kubeglass-system", mine, before),
		shell("kubeglass-node-shell-n1-4", "shop", mine, before),
	)
	h.SetNodeShells(nil, mine)
	h.ReconcileOrphanedDebugPods()
	cs := h.kubeManager.Clientset()
	for ns, names := range map[string][]string{"kubeglass-system": {"kubeglass-node-shell-n1-2", "kubeglass-node-shell-n1-3", "app-1"}, "shop": {"kubeglass-node-shell-n1-4"}} {
		for _, name := range names {
			if _, err := cs.CoreV1().Pods(ns).Get(context.Background(), name, metav1.GetOptions{}); err != nil {
				t.Errorf("%s/%s was deleted: %v", ns, name, err)
			}
		}
	}
	if _, err := cs.CoreV1().Pods("kubeglass-system").Get(context.Background(), "kubeglass-node-shell-n1-1", metav1.GetOptions{}); err == nil {
		t.Error("this KubeGlass's leftover pod is still there")
	}
}

// node_shell_namespace puts the pods in another namespace.
func TestNodeShellNamespaceIsASetting(t *testing.T) {
	t.Parallel()
	h, r := testFullAPIRouter(t, testK8sObjects()...)
	h.config.EnableNodeShell = true
	h.config.NodeShellNamespace = "kg-home-ops"
	h.SetNodeShells(nodeshell.NewTracker(zerolog.Nop()), "0123456789abcdef")
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(ktesting.Action) (bool, runtime.Object, error) {
		review := &authorizationv1.SelfSubjectAccessReview{}
		review.Status.Allowed = true
		return true, review, nil
	})
	rec := apiPost(t, r, "/api/v1/nodes/node-1/shell", "")
	requireStatus(t, rec, http.StatusCreated)
	var resp NodeShellResponse
	decodeAPIResponse(t, rec, &resp)
	if resp.Namespace != "kg-home-ops" {
		t.Fatalf("namespace %q", resp.Namespace)
	}
	if _, err := cs.CoreV1().Pods("kg-home-ops").Get(context.Background(), resp.PodName, metav1.GetOptions{}); err != nil {
		t.Fatal(err)
	}
}
