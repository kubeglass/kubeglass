// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// GET /api/v1/top/pods and /api/v1/top/nodes list per-pod and per-node
// CPU and memory as a flat, sortable list, like kubectl top. Both need a
// metrics Provider (metrics-server or Prometheus).

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// writeMetricsError answers a metrics query that failed. The API server
// refusing it (the user may not read pod metrics across the cluster, or
// node metrics at all) is a 403 with its words, as a refused list is, and
// isn't a server error to log as one; anything else is the failed query it
// is. what names the metrics ("pod resource usage").
func (h *Handler) writeMetricsError(w http.ResponseWriter, r *http.Request, err error, what string) {
	if apierrors.IsForbidden(err) {
		h.logger.Debug().Err(err).Msg("The API server refused a metrics query")
		writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"your Kubernetes permissions do not allow reading "+what, err.Error())
		return
	}
	h.logger.Error().Err(err).Msg("Failed to fetch " + what)
	writeError(w, r, http.StatusBadGateway, "metrics_query_failed",
		fmt.Sprintf("failed to fetch %s: %v", what, err))
}

// TopPodEntry is the per-pod row returned by the top-pods endpoint.
type TopPodEntry struct {
	Namespace          string  `json:"namespace"`
	PodName            string  `json:"podName"`
	CPUCores           float64 `json:"cpuCores"`
	CPUUsagePercent    float64 `json:"cpuUsagePercent"`
	MemoryBytes        float64 `json:"memoryBytes"`
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`
}

// topPodsMeta says how many pods there are, and, for namespaces asked one by
// one, those whose usage the user may not read (403) and those whose read
// failed otherwise.
type topPodsMeta struct {
	Total   int      `json:"total,omitempty"`
	Refused []string `json:"refused,omitempty"`
	Failed  []string `json:"failed,omitempty"`
}

// HandleTopPods returns a sorted list of pod resource usage.
//
// GET /api/v1/top/pods?namespace=default&sort=cpu&order=desc&limit=100
// GET /api/v1/top/pods?namespaces=a,b,c
//
// namespaces (at most maxAllowedNamespaces, comma-separated) reads each
// one as the user, namespaceListsAtOnce at a time, for a user who may read
// pod usage in some namespaces only (the allowed namespaces of the
// cluster's settings) and not across the cluster; the answer names those
// that refused, and those that failed otherwise, in meta.
//
// Query parameters:
//   - sort: cpu (the default), memory, cpuPercent, memoryPercent, name or
//     namespace.
//   - order: desc (the default) or asc.
//   - limit: how many pods, 200 by default and 5000 at most.
//
// Pods that tie on the sort field come in namespace and name order, so the
// order, and the pods a limit keeps, are the same on every request.
func (h *Handler) HandleTopPods(w http.ResponseWriter, r *http.Request) {
	namespace := queryParam(r, "namespace", "")
	var several []string
	if namespace == "" && r.URL.Query().Has("namespaces") {
		var ok bool
		if several, ok = namespacesParam(w, r); !ok {
			return
		}
	}
	sortField := queryParam(r, "sort", "cpu")
	order := queryParam(r, "order", "desc")
	limitStr := queryParam(r, "limit", "200")

	limit, err := strconv.Atoi(limitStr)
	if err != nil || limit < 1 {
		limit = 200
	}
	if limit > 5000 {
		limit = 5000
	}

	mp := h.metricsFor(r.Context())
	if mp == nil {
		writeError(w, r, http.StatusServiceUnavailable, "metrics_unavailable",
			"No metrics source is available. Ensure metrics-server is installed or set KUBEGLASS_PROMETHEUS_URL.")
		return
	}

	var podUsage []metrics.PodResourceUsage
	var meta topPodsMeta
	if len(several) > 0 {
		var err error
		if podUsage, meta, err = h.podUsageIn(r.Context(), mp, several); err != nil {
			h.writeMetricsError(w, r, err, "pod resource usage")
			return
		}
	} else {
		var err error
		if podUsage, err = mp.GetPodResourceUsage(r.Context(), namespace); err != nil {
			h.writeMetricsError(w, r, err, "pod resource usage")
			return
		}
	}

	// Convert to our response type.
	entries := make([]TopPodEntry, len(podUsage))
	for i, p := range podUsage {
		entries[i] = TopPodEntry{
			Namespace:          p.Namespace,
			PodName:            p.PodName,
			CPUCores:           p.CPUCores,
			CPUUsagePercent:    p.CPUUsagePercent,
			MemoryBytes:        p.MemoryBytes,
			MemoryUsagePercent: p.MemoryUsagePercent,
		}
	}

	sortTopPods(entries, sortField, order == "desc")

	// Apply limit.
	if limit < len(entries) {
		entries = entries[:limit]
	}

	meta.Total = len(entries)
	writeJSON(w, http.StatusOK, struct {
		Data []TopPodEntry `json:"data"`
		Meta topPodsMeta   `json:"meta"`
	}{entries, meta})
}

// topPodsClusterRefused are the clients refused pod usage across the
// cluster lately (searchListKey), which podUsageIn doesn't ask again for a
// minute: a limited user's every poll would ask it first.
var topPodsClusterRefused = newSearchCache[struct{}](time.Minute, 1024)

// podMetricsGVR names pod usage in topPodsClusterRefused's keys.
var podMetricsGVR = schema.GroupVersionResource{Group: "metrics.k8s.io", Version: "v1beta1", Resource: "pods"}

// podUsageIn reads the pod usage of namespaces from mp as the user: once
// across the cluster, keeping the namespaces asked for, where the user may
// (an admin who narrowed the lists, or Prometheus), else each namespace on
// its own, a few at a time, as eachReadableNamespace does for lists. It
// names the namespaces that refused (403) and those that failed otherwise,
// a 401 among them. When nothing was read and something failed, not for
// want of permission, that is the error.
func (h *Handler) podUsageIn(ctx context.Context, mp metrics.Provider, namespaces []string) ([]metrics.PodResourceUsage, topPodsMeta, error) {
	key, keep := searchListKey(h.kubeManager.Request(ctx), podMetricsGVR, "")
	if _, refused := topPodsClusterRefused.Get(key); !refused || !keep {
		all, err := mp.GetPodResourceUsage(ctx, metav1.NamespaceAll)
		switch {
		case err == nil:
			out := make([]metrics.PodResourceUsage, 0, len(all))
			for _, u := range all {
				if slices.Contains(namespaces, u.Namespace) {
					out = append(out, u)
				}
			}
			return out, topPodsMeta{}, nil
		case apierrors.IsForbidden(err):
			if keep {
				topPodsClusterRefused.Set(key, struct{}{})
			}
		default:
			return nil, topPodsMeta{}, err
		}
	}
	lists := make([][]metrics.PodResourceUsage, len(namespaces))
	errs := inEachNamespace(ctx, namespaces, func(i int, ns string) error {
		var err error
		lists[i], err = mp.GetPodResourceUsage(ctx, ns)
		return err
	})
	var out []metrics.PodResourceUsage
	var meta topPodsMeta
	var firstErr error
	read := 0
	for i, err := range errs {
		switch {
		case err == nil:
			read++
			for _, u := range lists[i] {
				if u.Namespace == "" {
					u.Namespace = namespaces[i]
				}
				out = append(out, u)
			}
		case apierrors.IsForbidden(err):
			meta.Refused = append(meta.Refused, namespaces[i])
		default:
			h.logger.Debug().Err(err).Str("namespace", namespaces[i]).Msg("Failed to read a namespace's pod usage")
			meta.Failed = append(meta.Failed, namespaces[i])
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	if read == 0 && firstErr != nil {
		return nil, meta, firstErr
	}
	return out, meta, nil
}

// TopNodeEntry is the per-node row returned by the top-nodes endpoint.
type TopNodeEntry struct {
	NodeName           string  `json:"nodeName"`
	CPUUsagePercent    float64 `json:"cpuUsagePercent"`
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`
	DiskUsagePercent   float64 `json:"diskUsagePercent"`
}

// HandleTopNodes returns a sorted list of node resource usage.
//
// GET /api/v1/top/nodes?sort=cpu&order=desc
//
// sort is cpu (the default), memory, disk or name, and order is desc (the
// default) or asc. Nodes that tie come in name order.
func (h *Handler) HandleTopNodes(w http.ResponseWriter, r *http.Request) {
	sortField := queryParam(r, "sort", "cpu")
	order := queryParam(r, "order", "desc")

	mp := h.metricsFor(r.Context())
	if mp == nil {
		writeError(w, r, http.StatusServiceUnavailable, "metrics_unavailable",
			"No metrics source is available. Ensure metrics-server is installed or set KUBEGLASS_PROMETHEUS_URL.")
		return
	}

	nodeUsage, err := mp.GetNodeResourceUsage(r.Context())
	if err != nil {
		h.writeMetricsError(w, r, err, "node resource usage")
		return
	}

	entries := make([]TopNodeEntry, len(nodeUsage))
	for i, n := range nodeUsage {
		entries[i] = TopNodeEntry{
			NodeName:           n.NodeName,
			CPUUsagePercent:    n.CPUUsagePercent,
			MemoryUsagePercent: n.MemoryUsagePercent,
			DiskUsagePercent:   n.DiskUsagePercent,
		}
	}

	sortTopNodes(entries, sortField, order == "desc")

	writeJSON(w, http.StatusOK, Response{
		Data: entries,
		Meta: &ResponseMeta{Total: len(entries)},
	})
}

// sortTopPods orders pods by field, largest first when desc, and pods that
// tie by namespace and name. Flipping a less-than for desc made ties
// compare less both ways, so they came out in an order that followed the
// metrics source's, and a limit kept different pods from one poll to the
// next.
func sortTopPods(entries []TopPodEntry, field string, desc bool) {
	slices.SortFunc(entries, func(a, b TopPodEntry) int {
		var c int
		switch field {
		case "memory":
			c = cmp.Compare(a.MemoryBytes, b.MemoryBytes)
		case "cpuPercent":
			c = cmp.Compare(a.CPUUsagePercent, b.CPUUsagePercent)
		case "memoryPercent":
			c = cmp.Compare(a.MemoryUsagePercent, b.MemoryUsagePercent)
		case "name":
			c = strings.Compare(a.PodName, b.PodName)
		case "namespace":
			c = strings.Compare(a.Namespace, b.Namespace)
		default: // "cpu"
			c = cmp.Compare(a.CPUCores, b.CPUCores)
		}
		if desc {
			c = -c
		}
		return cmp.Or(c, strings.Compare(a.Namespace, b.Namespace), strings.Compare(a.PodName, b.PodName))
	})
}

// sortTopNodes orders nodes by field, largest first when desc, and nodes
// that tie by name.
func sortTopNodes(entries []TopNodeEntry, field string, desc bool) {
	slices.SortFunc(entries, func(a, b TopNodeEntry) int {
		var c int
		switch field {
		case "memory":
			c = cmp.Compare(a.MemoryUsagePercent, b.MemoryUsagePercent)
		case "disk":
			c = cmp.Compare(a.DiskUsagePercent, b.DiskUsagePercent)
		case "name":
			c = strings.Compare(a.NodeName, b.NodeName)
		default: // "cpu"
			c = cmp.Compare(a.CPUUsagePercent, b.CPUUsagePercent)
		}
		if desc {
			c = -c
		}
		return cmp.Or(c, strings.Compare(a.NodeName, b.NodeName))
	})
}
