// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// GET /api/v1/dashboard/summary returns the cluster's counts in one request,
// so the dashboard doesn't need every pod, deployment and event to show them.

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/util"
)

// DashboardSummary is the response payload for GET /api/v1/dashboard/summary.
type DashboardSummary struct {
	Nodes       DashboardNodeSummary       `json:"nodes"`
	Pods        DashboardPodSummary        `json:"pods"`
	Deployments DashboardDeploymentSummary `json:"deployments"`
	Events      DashboardEventSummary      `json:"events"`

	// Unavailable lists the sections ("nodes", "pods", "deployments",
	// "events") the user may not list. Their counts are zero, not empty.
	Unavailable []string `json:"unavailable,omitempty"`
}

// DashboardNodeSummary holds aggregate node statistics.
type DashboardNodeSummary struct {
	Total int `json:"total"`
	Ready int `json:"ready"`
}

// DashboardPodSummary holds aggregate pod statistics.
type DashboardPodSummary struct {
	Total   int `json:"total"`
	Running int `json:"running"`
	Pending int `json:"pending"`
	Failed  int `json:"failed"`
	// Succeeded counts finished pods, such as a Job's, so they don't read
	// as pods that aren't running.
	Succeeded    int `json:"succeeded"`
	CrashLooping int `json:"crashLooping"`
	// NeedAttention counts pods with a podstatus problem; Problems breaks
	// it down by problem, e.g. {"CrashLoop": 2, "Unschedulable": 1}.
	NeedAttention int                       `json:"needAttention"`
	Problems      map[podstatus.Problem]int `json:"problems,omitempty"`
}

// DashboardDeploymentSummary holds aggregate deployment statistics.
type DashboardDeploymentSummary struct {
	Total     int `json:"total"`
	Available int `json:"available"`
	Degraded  int `json:"degraded"`
}

// DashboardEventSummary holds aggregate event statistics.
type DashboardEventSummary struct {
	Total    int `json:"total"`
	Warnings int `json:"warnings"`
}

// handleGetDashboardSummary returns an aggregated cluster overview.
//
// All four K8s queries run concurrently with a shared timeout context,
// keeping response latency at the cost of the slowest single list call
// rather than the sum of all four.
func (h *Handler) handleGetDashboardSummary(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), h.config.ListAllTimeout)
	defer cancel()

	var summary DashboardSummary
	var mu sync.Mutex
	var wg sync.WaitGroup
	var firstErr error

	// A section the user may not list is reported as unavailable, so
	// view-only or namespace-scoped credentials still get the rest.
	setErr := func(section string, err error) {
		mu.Lock()
		defer mu.Unlock()
		if apierrors.IsForbidden(err) {
			summary.Unavailable = append(summary.Unavailable, section)
			return
		}
		if firstErr == nil {
			firstErr = err
		}
	}

	opts := metav1.ListOptions{}
	cs := h.kubeManager.Request(r.Context()).Clientset

	wg.Add(1)
	util.SafeGoNamed("dashboard-nodes", func() {
		defer wg.Done()
		nodes, err := listTyped(ctx, h, gvrNodes, func() ([]corev1.Node, error) {
			l, err := cs.CoreV1().Nodes().List(ctx, opts)
			return listItems(l, err, func(l *corev1.NodeList) []corev1.Node { return l.Items })
		})
		if err != nil {
			setErr("nodes", err)
			return
		}
		var ready int
		for i := range nodes {
			for _, c := range nodes[i].Status.Conditions {
				if c.Type == "Ready" && c.Status == "True" {
					ready++
					break
				}
			}
		}
		mu.Lock()
		summary.Nodes = DashboardNodeSummary{Total: len(nodes), Ready: ready}
		mu.Unlock()
	})

	wg.Add(1)
	util.SafeGoNamed("dashboard-pods", func() {
		defer wg.Done()
		pods, err := listTyped(ctx, h, gvrPods, func() ([]corev1.Pod, error) {
			l, err := cs.CoreV1().Pods("").List(ctx, opts)
			return listItems(l, err, func(l *corev1.PodList) []corev1.Pod { return l.Items })
		})
		if err != nil {
			setErr("pods", err)
			return
		}
		p := DashboardPodSummary{Total: len(pods), Problems: map[podstatus.Problem]int{}}
		now := time.Now()
		for i := range pods {
			switch pods[i].Status.Phase {
			case "Running":
				p.Running++
			case "Pending":
				p.Pending++
			case "Failed":
				p.Failed++
			case "Succeeded":
				p.Succeeded++
			}
			if problem := podstatus.Of(&pods[i], now).Problem; problem != podstatus.None {
				p.NeedAttention++
				p.Problems[problem]++
			}
		}
		p.CrashLooping = p.Problems[podstatus.CrashLoop]
		mu.Lock()
		summary.Pods = p
		mu.Unlock()
	})

	wg.Add(1)
	util.SafeGoNamed("dashboard-deployments", func() {
		defer wg.Done()
		deps, err := listTyped(ctx, h, gvrDeployments, func() ([]appsv1.Deployment, error) {
			l, err := cs.AppsV1().Deployments("").List(ctx, opts)
			return listItems(l, err, func(l *appsv1.DeploymentList) []appsv1.Deployment { return l.Items })
		})
		if err != nil {
			setErr("deployments", err)
			return
		}
		var available, degraded int
		for i := range deps {
			desired := int32(1)
			if deps[i].Spec.Replicas != nil {
				desired = *deps[i].Spec.Replicas
			}
			if deps[i].Status.AvailableReplicas >= desired {
				available++
			} else {
				degraded++
			}
		}
		mu.Lock()
		summary.Deployments = DashboardDeploymentSummary{
			Total: len(deps), Available: available, Degraded: degraded,
		}
		mu.Unlock()
	})

	wg.Add(1)
	util.SafeGoNamed("dashboard-events", func() {
		defer wg.Done()
		events, err := listTyped(ctx, h, gvrEvents, func() ([]corev1.Event, error) {
			l, err := cs.CoreV1().Events("").List(ctx, opts)
			return listItems(l, err, func(l *corev1.EventList) []corev1.Event { return l.Items })
		})
		if err != nil {
			setErr("events", err)
			return
		}
		var warnings int
		for i := range events {
			if events[i].Type == "Warning" {
				warnings++
			}
		}
		mu.Lock()
		summary.Events = DashboardEventSummary{Total: len(events), Warnings: warnings}
		mu.Unlock()
	})

	wg.Wait()

	if firstErr != nil {
		formatResourceError(w, r, firstErr, "dashboard summary", "")
		return
	}
	slices.Sort(summary.Unavailable)

	writeJSON(w, http.StatusOK, Response{Data: summary})
}

var (
	gvrPods        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	gvrNodes       = schema.GroupVersionResource{Version: "v1", Resource: "nodes"}
	gvrEvents      = schema.GroupVersionResource{Version: "v1", Resource: "events"}
	gvrDeployments = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
)

// listTyped returns every object of type gvr across namespaces, from the
// list cache when it can serve the request's identity, else from fallback.
func listTyped[T any](ctx context.Context, h *Handler, gvr schema.GroupVersionResource, fallback func() ([]T, error)) ([]T, error) {
	if objs, ok := h.kubeManager.ListCache().List(ctx, h.kubeManager.Request(ctx), gvr, "", nil, nil); ok {
		out := make([]T, 0, len(objs))
		for _, obj := range objs {
			if t, ok := any(obj).(*T); ok {
				out = append(out, *t)
			}
		}
		return out, nil
	}
	return fallback()
}

// listItems returns the items of a typed list call's result.
func listItems[L, T any](list *L, err error, items func(*L) []T) ([]T, error) {
	if err != nil {
		return nil, err
	}
	return items(list), nil
}
