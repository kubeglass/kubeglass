// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Handlers that bring internal/metrics to the REST API, for the cluster,
// pod and alert panels:
//   - Prometheus's own data types never leave this file; responses are
//     typed structs shaped for the UI.
//   - Without a metrics source the handlers answer 503 with a message, and
//     the UI hides its metrics panels.
//   - Alerts answer an empty list rather than an error when Alertmanager
//     isn't there, so the alerts panel always shows.

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// ClusterMetricsSummary is the response shape for the cluster metrics endpoint.
// It combines CPU and memory usage into a single response optimized for the
// dashboard overview panel.
type ClusterMetricsSummary struct {
	// CPU holds the cluster-wide CPU utilization data.
	CPU *metrics.ClusterResourceUsage `json:"cpu"`

	// Memory holds the cluster-wide memory utilization data.
	Memory *metrics.ClusterResourceUsage `json:"memory"`

	// Source identifies the metrics backend ("prometheus" or "metrics-server").
	// The frontend can display this to inform users of the data source.
	Source string `json:"source"`
}

// handleClusterMetrics returns cluster-level CPU and memory usage summary.
//
// GET /api/v1/metrics/cluster
//
// This endpoint combines two metrics queries (CPU and memory) into a single
// response to reduce the number of HTTP round-trips from the frontend.
func (h *Handler) handleClusterMetrics(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msg("Fetching cluster metrics")

	// Guard: a metrics provider must be available.
	mp := h.metricsFor(r.Context())
	if mp == nil {
		writeError(w, r, http.StatusServiceUnavailable, "metrics_unavailable",
			"No metrics source is available. Ensure metrics-server is installed or set KUBEGLASS_PROMETHEUS_URL.")
		return
	}

	// Fetch CPU usage.
	// A figure that failed, or that no node reported, goes as null: the
	// frontend shows "no metrics" for it rather than 0 %.
	cpuUsage, err := mp.GetClusterCPUUsage(r.Context())
	if err != nil {
		h.logClusterUsageError(err, "Failed to fetch cluster CPU usage")
	}

	// Fetch memory usage.
	memUsage, err := mp.GetClusterMemoryUsage(r.Context())
	if err != nil {
		h.logClusterUsageError(err, "Failed to fetch cluster memory usage")
	}

	summary := ClusterMetricsSummary{
		CPU:    cpuUsage,
		Memory: memUsage,
		Source: mp.Source(),
	}

	writeJSON(w, http.StatusOK, Response{Data: summary})
}

// logClusterUsageError logs a cluster usage figure that couldn't be read. No
// node reporting is a state metrics-server is in for a while after it starts,
// read on every Overview poll, so it goes at debug level.
func (h *Handler) logClusterUsageError(err error, msg string) {
	if errors.Is(err, metrics.ErrNoClusterUsage) {
		h.logger.Debug().Err(err).Msg(msg)
		return
	}
	h.logger.Warn().Err(err).Msg(msg)
}

// PodMetricsResponse holds the response for pod-level metrics queries.
type PodMetricsResponse struct {
	// PodName is the pod name.
	PodName string `json:"podName"`

	// Namespace is the pod's namespace.
	Namespace string `json:"namespace"`

	// CPUUsagePercent is the pod's CPU usage as a percentage of its request/limit.
	CPUUsagePercent float64 `json:"cpuUsagePercent"`

	// MemoryUsagePercent is the pod's memory usage as a percentage.
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`

	// CPUCores is the absolute CPU usage in cores.
	CPUCores float64 `json:"cpuCores"`

	// MemoryBytes is the absolute memory usage in bytes.
	MemoryBytes float64 `json:"memoryBytes"`

	// Containers is each container's usage.
	Containers []metrics.ContainerUsage `json:"containers,omitempty"`
}

// handlePodMetrics returns detailed resource metrics for a specific pod.
//
// GET /api/v1/metrics/namespaces/{namespace}/pods/{pod}
//
// This endpoint is used by the pod detail view to show resource utilization
// alongside the Kubernetes status information.
func (h *Handler) handlePodMetrics(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	podName := r.PathValue("pod")
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}
	if err := validateResourceName(podName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().
		Str("user", userID).
		Str("namespace", namespace).
		Str("pod", podName).
		Msg("Fetching pod metrics")

	// Guard: a metrics provider must be available.
	mp := h.metricsFor(r.Context())
	if mp == nil {
		writeError(w, r, http.StatusServiceUnavailable, "metrics_unavailable",
			"No metrics source is available. Ensure metrics-server is installed or set KUBEGLASS_PROMETHEUS_URL.")
		return
	}

	// Fetch metrics for the specific pod.
	pod, err := mp.GetSinglePodResourceUsage(r.Context(), namespace, podName)
	if err != nil {
		h.writeMetricsError(w, r, err, fmt.Sprintf("the metrics of pod %s/%s", namespace, podName))
		return
	}

	if pod == nil {
		// Pod not found in Prometheus data - it may not have any metrics yet
		// (newly created) or may be a short-lived pod that already terminated.
		writeError(w, r, http.StatusNotFound, "pod_metrics_not_found",
			fmt.Sprintf("no metrics available for pod %s/%s - the pod may be too new or already terminated", namespace, podName))
		return
	}

	response := PodMetricsResponse{
		PodName:            pod.PodName,
		Namespace:          pod.Namespace,
		CPUUsagePercent:    pod.CPUUsagePercent,
		MemoryUsagePercent: pod.MemoryUsagePercent,
		CPUCores:           pod.CPUCores,
		MemoryBytes:        pod.MemoryBytes,
		Containers:         pod.Containers,
	}
	writeJSON(w, http.StatusOK, Response{Data: response})
}

// handleNamespacePodMetrics returns resource metrics for all pods in a namespace.
//
// GET /api/v1/metrics/namespaces/{namespace}/pods
//
// This endpoint powers the CPU/MEM columns in the workload table, providing
// a single bulk fetch instead of N per-pod requests.
func (h *Handler) handleNamespacePodMetrics(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}

	h.logger.Debug().
		Str("user", userID).
		Str("namespace", namespace).
		Msg("Fetching batch pod metrics")

	mp := h.metricsFor(r.Context())
	if mp == nil {
		writeError(w, r, http.StatusServiceUnavailable, "metrics_unavailable",
			"No metrics source is available. Ensure metrics-server is installed or set KUBEGLASS_PROMETHEUS_URL.")
		return
	}

	podUsage, err := mp.GetPodResourceUsage(r.Context(), namespace)
	if err != nil {
		h.writeMetricsError(w, r, err, fmt.Sprintf("the pod metrics in %s", namespace))
		return
	}

	result := make([]PodMetricsResponse, 0, len(podUsage))
	for _, pod := range podUsage {
		result = append(result, PodMetricsResponse{
			PodName:            pod.PodName,
			Namespace:          pod.Namespace,
			CPUUsagePercent:    pod.CPUUsagePercent,
			MemoryUsagePercent: pod.MemoryUsagePercent,
			CPUCores:           pod.CPUCores,
			MemoryBytes:        pod.MemoryBytes,
		})
	}

	writeJSON(w, http.StatusOK, Response{Data: result})
}

// handleListAlerts returns all currently firing alerts from the AlertManager.
//
// GET /api/v1/metrics/alerts?severity=critical
//
// Query parameters:
//   - severity: critical, warning or info. Empty returns all severities.
//
// When there is no Alertmanager for the request's cluster (none configured or
// found, or KubeGlass uses another cluster's), this endpoint returns an empty
// list rather than an error, and GET /api/v1/alertmanager/status says why.
func (h *Handler) handleListAlerts(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	severityFilter := queryParam(r, "severity", "")
	h.logger.Debug().Str("user", userID).Str("severity", severityFilter).Msg("Listing alerts")

	// Without an Alertmanager for this cluster, the list is empty; the
	// status endpoint says why.
	if h.alertManager == nil || h.alertmanagerElsewhere(r.Context()) != "" {
		writeJSON(w, http.StatusOK, Response{
			Data: []any{},
			Meta: &ResponseMeta{Total: 0},
		})
		return
	}

	// Fetch alerts, optionally filtered by severity.
	var alerts []metrics.Alert
	if severityFilter != "" {
		alerts = h.alertManager.GetAlertsBySeverity(metrics.AlertSeverity(severityFilter))
	} else {
		alerts = h.alertManager.GetFiringAlerts()
	}

	writeJSON(w, http.StatusOK, Response{
		Data: alerts,
		Meta: &ResponseMeta{Total: len(alerts)},
	})
}
