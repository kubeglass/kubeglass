// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/graph"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
)

// mapFixtures: an Ingress to a Service whose only pod crash-loops, a
// Service that selects nothing, and a ConfigMap the Deployment mounts.
func mapFixtures() []runtime.Object {
	labels := map[string]string{"app": "notify"}
	return []runtime.Object{
		&networkingv1.Ingress{
			ObjectMeta: metav1.ObjectMeta{Name: "notify", Namespace: "kg", UID: "ing"},
			Spec: networkingv1.IngressSpec{DefaultBackend: &networkingv1.IngressBackend{
				Service: &networkingv1.IngressServiceBackend{Name: "notify", Port: networkingv1.ServiceBackendPort{Number: 80}},
			}},
		},
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "notify", Namespace: "kg", UID: "svc"}, Spec: corev1.ServiceSpec{Selector: labels}},
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "orphan", Namespace: "kg", UID: "orphan"}, Spec: corev1.ServiceSpec{Selector: map[string]string{"app": "none"}}},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "notify", Namespace: "kg", UID: "dep", Generation: 1},
			Spec: appsv1.DeploymentSpec{Replicas: ptr.To[int32](1), Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels},
				Spec: corev1.PodSpec{Volumes: []corev1.Volume{{Name: "c", VolumeSource: corev1.VolumeSource{
					ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "notify-config"}},
				}}}},
			}},
			Status: appsv1.DeploymentStatus{ObservedGeneration: 1, Replicas: 1},
		},
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: "notify-5c4", Namespace: "kg", UID: "rs",
				OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "notify", UID: "dep", APIVersion: "apps/v1", Controller: ptr.To(true)}},
			},
			Spec: appsv1.ReplicaSetSpec{Replicas: ptr.To[int32](1)},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "notify-5c4-x", Namespace: "kg", UID: "pod", Labels: labels,
				OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "notify-5c4", UID: "rs", APIVersion: "apps/v1", Controller: ptr.To(true)}},
			},
			Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", RestartCount: 5, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
			}}},
		},
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "notify-config", Namespace: "kg", UID: "cm"}},
	}
}

func decodeGraph(t *testing.T, body []byte) graph.Graph {
	t.Helper()
	var g graph.Graph
	if err := json.Unmarshal(body, &g); err != nil {
		t.Fatalf("decode: %v\n%s", err, body)
	}
	return g
}

func TestGraphEndpoint(t *testing.T) {
	for _, cached := range []bool{true, false} {
		h, router := testAPIRouter(t, mapFixtures()...)
		if !cached {
			k8s.DisableListCacheForTest(h.kubeManager)
		}
		rec := apiGet(t, router, "/api/v1/graph?namespace=kg")
		if rec.Code != http.StatusOK {
			t.Fatalf("cached=%v: %d %s", cached, rec.Code, rec.Body)
		}
		g := decodeGraph(t, rec.Body.Bytes())
		byID := map[string]graph.Node{}
		for _, n := range g.Nodes {
			byID[n.ID] = n
		}
		for _, e := range []graph.Edge{
			{From: "Ingress/kg/notify", To: "Service/kg/notify", Type: graph.Routes},
			{From: "Service/kg/notify", To: "Deployment/kg/notify", Type: graph.Selects},
			{From: "Deployment/kg/notify", To: "Pod/kg/notify-5c4-x", Type: graph.Owns},
			{From: "Deployment/kg/notify", To: "ConfigMap/kg/notify-config", Type: graph.Mounts},
		} {
			if !slices.Contains(g.Edges, e) {
				t.Errorf("cached=%v: missing edge %+v in %+v", cached, e, g.Edges)
			}
		}
		// The Deployment's problem is its pod's, from internal/problems.
		if p := byID["Deployment/kg/notify"].Problem; p == nil || p.Summary.Problem != "CrashLoop" || p.Count != 1 {
			t.Errorf("cached=%v: deployment problem = %+v", cached, p)
		}
		if p := byID["Service/kg/notify"].Problem; p == nil || p.Summary.Problem != status.NoReadyEndpoints {
			t.Errorf("cached=%v: service problem = %+v", cached, p)
		}
		if p := byID["Service/kg/orphan"].Problem; p == nil || p.Summary.Problem != graph.NoMatchingPods {
			t.Errorf("cached=%v: orphan problem = %+v", cached, p)
		}
		if g.GroupBy != graph.ByNamespace || len(g.Groups) != 1 || g.Groups[0].ID != "kg" || g.Truncated || g.Unavailable == nil {
			t.Errorf("cached=%v: graph = %+v", cached, g)
		}
	}
}

func TestGraphProblemsOnlyAndGrouping(t *testing.T) {
	_, router := testAPIRouter(t, mapFixtures()...)
	g := decodeGraph(t, apiGet(t, router, "/api/v1/graph?namespace=kg&problemsOnly=true&groupBy=app").Body.Bytes())
	var ids []string
	for _, n := range g.Nodes {
		ids = append(ids, n.ID)
	}
	// The ConfigMap stays: the Deployment with the problem mounts it.
	want := []string{"Ingress/kg/notify", "Service/kg/notify", "Service/kg/orphan", "Deployment/kg/notify", "Pod/kg/notify-5c4-x", "ConfigMap/kg/notify-config"}
	for _, id := range want {
		if !slices.Contains(ids, id) {
			t.Errorf("problems only lost %s: %v", id, ids)
		}
	}
	if len(ids) != len(want) {
		t.Errorf("nodes = %v", ids)
	}
	if g.GroupBy != graph.ByApp || len(g.Groups) != 1 || g.Groups[0].ID != "kg/notify" {
		t.Errorf("groups = %+v", g.Groups)
	}

	for _, bad := range []string{"/api/v1/graph?groupBy=pods", "/api/v1/graph?namespace=Bad_NS"} {
		if rec := apiGet(t, router, bad); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", bad, rec.Code)
		}
	}
}

func TestGraphInputNamesWhatTheUserCantList(t *testing.T) {
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", errors.New("no"))
	list := func(_ context.Context, gvr schema.GroupVersionResource, _ string) ([]runtime.Object, error) {
		switch gvr.Resource {
		case "secrets":
			return nil, forbidden
		case "gateways", "httproutes", "grpcroutes":
			return nil, apierrors.NewNotFound(gvr.GroupResource(), "")
		}
		return nil, nil
	}
	in, unavailable, unanswered := graphInput(context.Background(), list, "kg")
	if !slices.Equal(unavailable, []string{"secrets"}) || len(unanswered) != 0 || in.Listed["secrets"] || !in.Listed["configmaps"] {
		t.Errorf("unavailable = %v, unanswered = %v, listed = %v", unavailable, unanswered, in.Listed)
	}
}

func TestOnceLister(t *testing.T) {
	var calls atomic.Int32
	list := onceLister(func(context.Context, schema.GroupVersionResource, string) ([]runtime.Object, error) {
		calls.Add(1)
		time.Sleep(20 * time.Millisecond)
		return nil, nil
	})
	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() { _, _ = list(context.Background(), gvrPods, "kg") })
	}
	wg.Wait()
	_, _ = list(context.Background(), gvrPods, "other")
	if n := calls.Load(); n != 2 {
		t.Errorf("listed %d times, want 2", n)
	}
}

// Fetched together, twenty slow lists take about as long as one.
func TestPrefetchListsTogether(t *testing.T) {
	var calls atomic.Int32
	list := onceLister(func(context.Context, schema.GroupVersionResource, string) ([]runtime.Object, error) {
		calls.Add(1)
		time.Sleep(50 * time.Millisecond)
		return nil, nil
	})
	gvrs := make([]schema.GroupVersionResource, 16)
	for i := range gvrs {
		gvrs[i] = schema.GroupVersionResource{Version: "v1", Resource: fmt.Sprint("r", i)}
	}
	start := time.Now()
	prefetch(context.Background(), list, "kg", gvrs)
	if took := time.Since(start); took > 400*time.Millisecond {
		t.Errorf("prefetch took %v, lists ran in turn", took)
	}
	for _, gvr := range gvrs {
		_, _ = list(context.Background(), gvr, "kg")
	}
	if n := calls.Load(); n != 16 {
		t.Errorf("listed %d times, want 16", n)
	}
}
