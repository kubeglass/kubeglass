// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// The ad-hoc PromQL endpoint behind the Metrics Explorer. It runs the
// PrometheusClient's QueryInstant and QueryRange for the UI and answers
// with typed JSON.
//
// The endpoint sits behind the same sign-in as the other API routes, and
// clusterWide lets only a user who may list pods in every namespace run a
// query.
//
//   - It is a POST, since a query can be longer than a URL should be.
//   - It needs Prometheus: with only metrics-server it answers 503.
//   - A range query's start, end and step are optional: the last hour, with
//     a step worked out from the range.
//   - Range results use the metrics package's TimeSeries model.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"
	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
)

// PromQueryHandler groups ad-hoc PromQL query endpoints.
type PromQueryHandler struct {
	metricsProvider metrics.Provider
	logger          zerolog.Logger
	// currentContext is the cluster whose Prometheus metricsProvider is.
	currentContext func() string
	// clusterProm holds the clusters' own Prometheus. May be nil.
	clusterProm *metrics.ClusterPrometheus
}

const (
	// maxPromQueryBodySize limits the request body for PromQL queries to 64 KB.
	// This prevents abuse via extremely large query payloads.
	maxPromQueryBodySize = 64 * 1024

	// maxPromQueryLength limits the PromQL expression itself to 4096 characters.
	// Legitimate queries rarely exceed a few hundred characters; extremely long
	// queries are either malformed or attempted DoS via regex complexity.
	maxPromQueryLength = 4096

	// maxPromQueryRangeDuration limits range query windows to 30 days.
	// This prevents accidentally scanning months of data.
	maxPromQueryRangeDuration = 30 * 24 * time.Hour
)

// NewPromQueryHandler constructs a PromQueryHandler.
func NewPromQueryHandler(mp metrics.Provider) *PromQueryHandler {
	return &PromQueryHandler{
		metricsProvider: mp,
		logger:          zerolog.Nop(),
	}
}

// WithCurrentContext tells the handler which cluster its Prometheus is
// for, so a request about another cluster gets no answer from it.
func (h *PromQueryHandler) WithCurrentContext(current func() string) *PromQueryHandler {
	h.currentContext = current
	return h
}

// WithClusterPrometheus lets a cluster with a Prometheus URL of its own be
// queried through it.
func (h *PromQueryHandler) WithClusterPrometheus(cp *metrics.ClusterPrometheus) *PromQueryHandler {
	h.clusterProm = cp
	return h
}

// RegisterRoutes attaches the /metrics/query endpoint to the given router.
func (h *PromQueryHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("POST /api/v1/metrics/query", clusterWide(h.handlePromQuery))
	r.HandleFunc("GET /api/v1/metrics/query/presets", h.handleQueryPresets)
}

// PromQueryRequest is the JSON body for a PromQL query.
type PromQueryRequest struct {
	// Query is the PromQL expression to evaluate. Required.
	Query string `json:"query"`

	// Type is "instant" or "range". Defaults to "instant" when omitted.
	Type string `json:"type,omitempty"`

	// Start is the range query start time (RFC-3339 or Unix timestamp).
	// Only used for range queries. Defaults to 1 hour ago.
	Start string `json:"start,omitempty"`

	// End is the range query end time. Defaults to now.
	End string `json:"end,omitempty"`

	// Step is the range query resolution step (e.g. "15s", "1m").
	// Defaults to auto-computed based on the time range.
	Step string `json:"step,omitempty"`
}

// PromQueryResponse is the JSON envelope for query results.
type PromQueryResponse struct {
	// ResultType is "vector" for instant queries, "matrix" for range queries.
	ResultType string `json:"resultType"`

	// Series contains time-series data (range queries).
	// Empty for instant queries.
	Series []metrics.TimeSeries `json:"series,omitempty"`

	// Instant contains scalar/vector results (instant queries).
	// Empty for range queries.
	Instant []InstantResult `json:"instant,omitempty"`

	// Stats contains execution metadata.
	Stats QueryStats `json:"stats"`
}

// InstantResult is a single metric value from an instant query.
type InstantResult struct {
	Labels map[string]string `json:"labels"`
	Value  float64           `json:"value"`
	Time   time.Time         `json:"time"`
}

// QueryStats carries metadata about the query execution.
type QueryStats struct {
	ExecutionTimeMs int64  `json:"executionTimeMs"`
	Source          string `json:"source"`
}

// QueryPreset is a suggested PromQL query.
type QueryPreset struct {
	ID          string   `json:"id"` // stable kebab-case key, also the web UI's message key
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Query       string   `json:"query"`
	Type        string   `json:"type"` // "instant" or "range"
	Category    string   `json:"category"`
	Tags        []string `json:"tags"`       // persona/role tags: "sre", "dev", "ops", "admin", "finops"
	Complexity  string   `json:"complexity"` // "basic", "intermediate", "advanced"
}

func (h *PromQueryHandler) handlePromQuery(w http.ResponseWriter, r *http.Request) {
	// A cluster's own Prometheus first; else the one KubeGlass found or was
	// given at startup, which is only for the cluster it started on.
	cluster := ""
	if c := k8s.ClientsFrom(r.Context()); c != nil {
		cluster = c.Context
	}
	if cluster == "" && h.currentContext != nil {
		cluster = h.currentContext()
	}
	pc, _ := h.clusterProm.For(cluster)
	if pc == nil && h.currentContext != nil && cluster != h.currentContext() {
		writeError(w, r, http.StatusServiceUnavailable, "prometheus_other_cluster",
			"No Prometheus for this cluster. Set its Prometheus URL in Settings, under Clusters.")
		return
	}
	if pc == nil {
		pc, _ = metrics.PrometheusOf(h.metricsProvider)
	}
	if pc == nil {
		writeError(w, r, http.StatusServiceUnavailable, "prometheus_required",
			"The Metrics Explorer requires Prometheus. Set KUBEGLASS_PROMETHEUS_URL or install Prometheus in the cluster.")
		return
	}

	// Parse request body with a size limit to prevent abuse.
	var req PromQueryRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxPromQueryBodySize)).Decode(&req); err != nil {
		h.logger.Error().Err(err).Str("action", "decode_query_request").Msg("invalid JSON body")
		writeError(w, r, http.StatusBadRequest, "invalid_body",
			"Invalid JSON in request body")
		return
	}
	if req.Query == "" {
		writeError(w, r, http.StatusBadRequest, "missing_query",
			"The 'query' field is required.")
		return
	}
	if len(req.Query) > maxPromQueryLength {
		writeError(w, r, http.StatusBadRequest, "query_too_long",
			fmt.Sprintf("PromQL query exceeds maximum length of %d characters.", maxPromQueryLength))
		return
	}

	start := time.Now()

	if req.Type == "range" {
		h.executeRangeQuery(w, r, pc, req, start)
	} else {
		h.executeInstantQuery(w, r, pc, req, start)
	}
}

// writeQueryError answers a query that failed with what Prometheus said:
// a query it couldn't parse is 400 invalid_query and one it couldn't run
// (as one that would load too many samples) 422 query_execution_failed,
// both with Prometheus's own message, so the user can fix the query; one
// that ran out of time is 504 query_timeout. Only no answer, or a broken
// one, is 502 query_failed.
func writeQueryError(w http.ResponseWriter, r *http.Request, err error) {
	var apiErr *v1.Error
	isAPIErr := errors.As(err, &apiErr)
	switch {
	case isAPIErr && apiErr.Type == v1.ErrBadData:
		writeError(w, r, http.StatusBadRequest, "invalid_query", apiErr.Msg)
	case isAPIErr && apiErr.Type == v1.ErrExec:
		writeError(w, r, http.StatusUnprocessableEntity, "query_execution_failed", apiErr.Msg)
	case isAPIErr && promTimedOut(apiErr), errors.Is(err, context.DeadlineExceeded):
		writeError(w, r, http.StatusGatewayTimeout, "query_timeout",
			"The query took too long for Prometheus. Narrow it to fewer series, or pick a shorter time range.")
	case errors.Is(err, metrics.ErrCircuitOpen):
		writeError(w, r, http.StatusBadGateway, "query_failed",
			"Prometheus didn't answer the last queries, so KubeGlass waits 30 seconds before asking it again.")
	case isAPIErr:
		writeError(w, r, http.StatusBadGateway, "query_failed",
			fmt.Sprintf("Prometheus failed the query: %s", apiErr.Msg))
	default:
		writeError(w, r, http.StatusBadGateway, "query_failed", "Prometheus didn't answer the query.")
	}
}

// promTimedOut reports whether Prometheus said the query timed out. It
// answers that with 503, which the client reads as a server error and
// keeps the body of as Detail.
func promTimedOut(apiErr *v1.Error) bool {
	if apiErr.Type == v1.ErrTimeout {
		return true
	}
	var body struct {
		ErrorType v1.ErrorType `json:"errorType"`
	}
	return apiErr.Type == v1.ErrServer && json.Unmarshal([]byte(apiErr.Detail), &body) == nil && body.ErrorType == v1.ErrTimeout
}

func (h *PromQueryHandler) executeInstantQuery(
	w http.ResponseWriter, r *http.Request,
	pc *metrics.PrometheusClient, req PromQueryRequest, startTime time.Time,
) {
	// A person's query: one that runs past its deadline is its size, and
	// doesn't count against Prometheus (metrics.UserQuery).
	result, err := pc.QueryInstant(metrics.UserQuery(r.Context()), req.Query)
	if err != nil {
		h.logger.Warn().Err(err).Str("action", "instant_query").Msg("Prometheus query failed")
		writeQueryError(w, r, err)
		return
	}

	elapsed := time.Since(startTime).Milliseconds()

	// Convert result to InstantResult slice.
	var instant []InstantResult
	switch v := result.(type) {
	case model.Vector:
		instant = make([]InstantResult, 0, len(v))
		for _, sample := range v {
			labels := make(map[string]string, len(sample.Metric))
			for k, val := range sample.Metric {
				labels[string(k)] = string(val)
			}
			instant = append(instant, InstantResult{
				Labels: labels,
				Value:  float64(sample.Value),
				Time:   sample.Timestamp.Time(),
			})
		}
	case *model.Scalar:
		instant = []InstantResult{{
			Labels: map[string]string{},
			Value:  float64(v.Value),
			Time:   v.Timestamp.Time(),
		}}
	}

	resp := PromQueryResponse{
		ResultType: "vector",
		Instant:    instant,
		Stats: QueryStats{
			ExecutionTimeMs: elapsed,
			Source:          "prometheus",
		},
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *PromQueryHandler) executeRangeQuery(
	w http.ResponseWriter, r *http.Request,
	pc *metrics.PrometheusClient, req PromQueryRequest, startTime time.Time,
) {
	now := time.Now()

	// Parse start/end times.
	qStart, err := parseTimeParam(req.Start, now.Add(-1*time.Hour))
	if err != nil {
		h.logger.Error().Err(err).Str("action", "parse_start_time").Msg("invalid start time")
		writeError(w, r, http.StatusBadRequest, "invalid_start",
			"Invalid start time")
		return
	}
	qEnd, err := parseTimeParam(req.End, now)
	if err != nil {
		h.logger.Error().Err(err).Str("action", "parse_end_time").Msg("invalid end time")
		writeError(w, r, http.StatusBadRequest, "invalid_end",
			"Invalid end time")
		return
	}
	if qEnd.Sub(qStart) > maxPromQueryRangeDuration {
		writeError(w, r, http.StatusBadRequest, "range_too_wide",
			fmt.Sprintf("Query range exceeds maximum of %d days.", int(maxPromQueryRangeDuration.Hours()/24)))
		return
	}

	// Parse or auto-compute step.
	step := autoStep(qStart, qEnd)
	if req.Step != "" {
		parsed, pErr := time.ParseDuration(req.Step)
		if pErr != nil {
			h.logger.Error().Err(pErr).Str("action", "parse_step").Msg("invalid step duration")
			writeError(w, r, http.StatusBadRequest, "invalid_step",
				"Invalid step duration")
			return
		}
		step = parsed
	}

	series, err := pc.QueryRange(metrics.UserQuery(r.Context()), req.Query, qStart, qEnd, step)
	if err != nil {
		h.logger.Warn().Err(err).Str("action", "range_query").Msg("Prometheus range query failed")
		writeQueryError(w, r, err)
		return
	}

	elapsed := time.Since(startTime).Milliseconds()

	resp := PromQueryResponse{
		ResultType: "matrix",
		Series:     series,
		Stats: QueryStats{
			ExecutionTimeMs: elapsed,
			Source:          "prometheus",
		},
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleQueryPresets returns a list of suggested PromQL queries.
func (h *PromQueryHandler) handleQueryPresets(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, queryPresets())
}

// queryPresets is the query library. The web UI shows a preset's name and
// description from its own messages (metricsExplorer.preset.<id>) and falls
// back to the English here; a test keeps the two the same.
func queryPresets() []QueryPreset {
	return []QueryPreset{
		// Cluster Overview
		{ID: "cluster-cpu-usage", Name: "Cluster CPU usage", Description: "Overall cluster CPU utilization percentage", Query: `100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)`, Type: "range", Category: "Cluster", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "cluster-memory-usage", Name: "Cluster memory usage", Description: "Overall cluster memory utilization percentage", Query: `100 * (1 - (sum(node_memory_MemAvailable_bytes) / sum(node_memory_MemTotal_bytes)))`, Type: "range", Category: "Cluster", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "node-count", Name: "Node count", Description: "Number of nodes in the cluster", Query: `count(kube_node_info)`, Type: "instant", Category: "Cluster", Tags: []string{"ops", "admin"}, Complexity: "basic"},
		{ID: "cluster-pod-capacity", Name: "Cluster pod capacity", Description: "Pod usage vs allocatable capacity", Query: `sum(kube_pod_status_phase{phase="Running"}) / sum(kube_node_status_allocatable{resource="pods"}) * 100`, Type: "range", Category: "Cluster", Tags: []string{"ops", "admin"}, Complexity: "basic"},
		{ID: "cluster-cpu-allocatable-vs-requested", Name: "Cluster CPU allocatable vs requested", Description: "How much CPU is requested vs total allocatable", Query: metrics.RunningRequestsQuery("cpu") + ` / sum(kube_node_status_allocatable{resource="cpu"}) * 100`, Type: "range", Category: "Cluster", Tags: []string{"sre", "finops"}, Complexity: "intermediate"},
		{ID: "cluster-memory-allocatable-vs-requested", Name: "Cluster memory allocatable vs requested", Description: "How much memory is requested vs total allocatable", Query: metrics.RunningRequestsQuery("memory") + ` / sum(kube_node_status_allocatable{resource="memory"}) * 100`, Type: "range", Category: "Cluster", Tags: []string{"sre", "finops"}, Complexity: "intermediate"},
		{ID: "cluster-wide-network-throughput", Name: "Cluster-wide network throughput", Description: "Total network I/O across all nodes", Query: `sum(rate(node_network_receive_bytes_total{device!~"lo|veth.*|docker.*|flannel.*|cali.*|cbr.*"}[5m])) + sum(rate(node_network_transmit_bytes_total{device!~"lo|veth.*|docker.*|flannel.*|cali.*|cbr.*"}[5m]))`, Type: "range", Category: "Cluster", Tags: []string{"sre", "ops"}, Complexity: "intermediate"},
		{ID: "namespaces-by-pod-count", Name: "Namespaces by pod count", Description: "Number of running pods per namespace", Query: `sort_desc(count by (namespace) (kube_pod_status_phase{phase="Running"}))`, Type: "instant", Category: "Cluster", Tags: []string{"ops", "admin"}, Complexity: "basic"},

		// Nodes
		{ID: "cpu-per-node", Name: "CPU per node", Description: "CPU usage percentage per node", Query: `100 - (avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "memory-per-node", Name: "Memory per node", Description: "Memory usage percentage per node", Query: `100 * (1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes))`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "disk-usage-per-node", Name: "Disk usage per node", Description: "Root filesystem usage per node", Query: `100 - (node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"} * 100)`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "node-load-average-15m", Name: "Node load average (15m)", Description: "15-minute load average normalized by CPU count", Query: `node_load15 / count without (cpu, mode) (node_cpu_seconds_total{mode="idle"})`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "intermediate"},
		{ID: "node-disk-io-utilization", Name: "Node disk I/O utilization", Description: "Disk I/O time percentage per node device", Query: `rate(node_disk_io_time_seconds_total[5m]) * 100`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "intermediate"},
		{ID: "node-network-errors", Name: "Node network errors", Description: "Network interface errors per second per node", Query: `rate(node_network_receive_errs_total[5m]) + rate(node_network_transmit_errs_total[5m])`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "intermediate"},
		{ID: "node-conditions-not-ready", Name: "Node conditions (not ready)", Description: "Nodes that are not in Ready condition", Query: `kube_node_status_condition{condition="Ready", status="false"} == 1`, Type: "instant", Category: "Nodes", Tags: []string{"sre", "ops", "admin"}, Complexity: "basic"},
		{ID: "node-pressure", Name: "Node pressure", Description: "Nodes under memory, disk, or PID pressure", Query: `kube_node_status_condition{condition=~"MemoryPressure|DiskPressure|PIDPressure", status="true"} == 1`, Type: "instant", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "unschedulable-nodes", Name: "Unschedulable nodes", Description: "Nodes marked as unschedulable (cordoned)", Query: `kube_node_spec_unschedulable == 1`, Type: "instant", Category: "Nodes", Tags: []string{"ops", "admin"}, Complexity: "basic"},
		{ID: "node-cpu-steal-time", Name: "Node CPU steal time", Description: "CPU steal percentage (noisy neighbor indicator in VMs)", Query: `avg by (instance) (rate(node_cpu_seconds_total{mode="steal"}[5m])) * 100`, Type: "range", Category: "Nodes", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "node-entropy-available", Name: "Node entropy available", Description: "Available entropy pool (low values indicate crypto slowness)", Query: `node_entropy_available_bits`, Type: "range", Category: "Nodes", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "node-open-file-descriptors", Name: "Node open file descriptors", Description: "Percentage of open file descriptors vs limit", Query: `node_filefd_allocated / node_filefd_maximum * 100`, Type: "range", Category: "Nodes", Tags: []string{"sre", "ops"}, Complexity: "intermediate"},
		{ID: "node-conntrack-usage", Name: "Node conntrack usage", Description: "Conntrack table usage percentage per node", Query: `node_nf_conntrack_entries / node_nf_conntrack_entries_limit * 100`, Type: "range", Category: "Nodes", Tags: []string{"sre"}, Complexity: "advanced"},

		// Pods & Containers
		{ID: "pod-cpu-usage-top-10", Name: "Pod CPU usage (top 10)", Description: "Top 10 pods by CPU usage", Query: `topk(10, sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!=""}[5m])))`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "pod-memory-usage-top-10", Name: "Pod memory usage (top 10)", Description: "Top 10 pods by memory RSS", Query: `topk(10, sum by (namespace, pod) (container_memory_rss{container!=""}))`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "container-restarts", Name: "Container restarts", Description: "Containers with most restarts in the last hour", Query: `topk(10, increase(kube_pod_container_status_restarts_total[1h]))`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "oomkilled-containers", Name: "OOMKilled containers", Description: "Containers whose last termination was an OOM kill", Query: `kube_pod_container_status_last_terminated_reason{reason="OOMKilled"}`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev"}, Complexity: "basic"},
		{ID: "crashloopbackoff-pods", Name: "CrashLoopBackOff pods", Description: "Pods in CrashLoopBackOff state", Query: `kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"} == 1`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "pods-not-ready", Name: "Pods not ready", Description: "Running pods where containers are not ready", Query: `kube_pod_status_ready{condition="false"} == 1 and on (namespace, pod) kube_pod_status_phase{phase="Running"} == 1`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev", "ops"}, Complexity: "intermediate"},
		{ID: "cpu-throttled-containers", Name: "CPU throttled containers", Description: "Containers being CPU-throttled (top 10 by throttle ratio)", Query: `topk(10, sum by (namespace, pod, container) (rate(container_cpu_cfs_throttled_periods_total[5m])) / sum by (namespace, pod, container) (rate(container_cpu_cfs_periods_total[5m])) * 100)`, Type: "instant", Category: "Pods", Tags: []string{"sre", "dev"}, Complexity: "advanced"},
		{ID: "pod-cpu-request-vs-actual", Name: "Pod CPU request vs actual", Description: "Ratio of actual CPU usage to CPU requests (over-provisioning signal)", Query: `sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!=""}[5m])) / ` + metrics.RunningRequestsQuery("cpu", "namespace", "pod") + ` * 100`, Type: "instant", Category: "Pods", Tags: []string{"sre", "finops"}, Complexity: "advanced"},
		{ID: "pod-memory-request-vs-actual", Name: "Pod memory request vs actual", Description: "Ratio of actual memory to memory requests (over-provisioning signal)", Query: `sum by (namespace, pod) (container_memory_working_set_bytes{container!=""}) / ` + metrics.RunningRequestsQuery("memory", "namespace", "pod") + ` * 100`, Type: "instant", Category: "Pods", Tags: []string{"sre", "finops"}, Complexity: "advanced"},
		{ID: "pods-without-resource-limits", Name: "Pods without resource limits", Description: "Containers running without a memory limit", Query: `count by (namespace, pod, container) (kube_pod_container_info) unless count by (namespace, pod, container) (kube_pod_container_resource_limits{resource="memory"})`, Type: "instant", Category: "Pods", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "long-running-pods-7d", Name: "Long-running pods (>7d)", Description: "Pods running for more than 7 days", Query: `(time() - kube_pod_start_time) > 7 * 24 * 3600`, Type: "instant", Category: "Pods", Tags: []string{"ops", "admin"}, Complexity: "basic"},
		{ID: "container-image-pull-errors", Name: "Container image pull errors", Description: "Containers in ImagePullBackOff or ErrImagePull state", Query: `kube_pod_container_status_waiting_reason{reason=~"ImagePullBackOff|ErrImagePull"} == 1`, Type: "instant", Category: "Pods", Tags: []string{"dev", "ops"}, Complexity: "basic"},

		// Workloads
		{ID: "deployment-replica-mismatch", Name: "Deployment replica mismatch", Description: "Deployments where available replicas < desired", Query: `kube_deployment_spec_replicas - kube_deployment_status_replicas_available > 0`, Type: "instant", Category: "Workloads", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "pending-pods", Name: "Pending pods", Description: "Pods stuck in Pending phase", Query: `kube_pod_status_phase{phase="Pending"} == 1`, Type: "instant", Category: "Workloads", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "daemonset-incomplete", Name: "DaemonSet incomplete", Description: "DaemonSets whose pod isn't available on every node", Query: `kube_daemonset_status_desired_number_scheduled - kube_daemonset_status_number_available > 0`, Type: "instant", Category: "Workloads", Tags: []string{"ops", "admin"}, Complexity: "basic"},
		{ID: "statefulset-replica-mismatch", Name: "StatefulSet replica mismatch", Description: "StatefulSets where ready replicas < desired", Query: `kube_statefulset_replicas - kube_statefulset_status_replicas_ready > 0`, Type: "instant", Category: "Workloads", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "failed-jobs", Name: "Failed jobs", Description: "Jobs that have failed", Query: `kube_job_status_failed > 0`, Type: "instant", Category: "Workloads", Tags: []string{"dev", "ops"}, Complexity: "basic"},
		{ID: "job-duration", Name: "Job duration", Description: "How long each completed Job ran", Query: `kube_job_status_completion_time - kube_job_status_start_time`, Type: "instant", Category: "Workloads", Tags: []string{"dev", "ops"}, Complexity: "basic"},
		{ID: "hpa-at-max-replicas", Name: "HPA at max replicas", Description: "HPAs that have scaled to their maximum", Query: `kube_horizontalpodautoscaler_status_current_replicas == kube_horizontalpodautoscaler_spec_max_replicas`, Type: "instant", Category: "Workloads", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "hpa-scaling-activity", Name: "HPA scaling activity", Description: "HPA desired vs current replicas over time", Query: `kube_horizontalpodautoscaler_status_desired_replicas - kube_horizontalpodautoscaler_status_current_replicas`, Type: "range", Category: "Workloads", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "deployment-rollout-stuck", Name: "Deployment rollout stuck", Description: "Deployments where updated replicas < desired (stuck rollout)", Query: `kube_deployment_spec_replicas - kube_deployment_status_replicas_updated > 0`, Type: "instant", Category: "Workloads", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "pods-per-deployment", Name: "Pods per deployment", Description: "Running pod count per deployment", Query: `sum by (namespace, deployment) (kube_deployment_status_replicas_available)`, Type: "instant", Category: "Workloads", Tags: []string{"dev", "ops"}, Complexity: "basic"},

		// Network
		{ID: "network-rx-per-pod", Name: "Network Rx per pod", Description: "Bytes received per second (top 10)", Query: `topk(10, sum by (namespace, pod) (rate(container_network_receive_bytes_total[5m])))`, Type: "range", Category: "Network", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "network-tx-per-pod", Name: "Network Tx per pod", Description: "Bytes transmitted per second (top 10)", Query: `topk(10, sum by (namespace, pod) (rate(container_network_transmit_bytes_total[5m])))`, Type: "range", Category: "Network", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "network-packet-drops", Name: "Network packet drops", Description: "Packet drops per second across all pods", Query: `sum by (namespace, pod) (rate(container_network_receive_packets_dropped_total[5m]) + rate(container_network_transmit_packets_dropped_total[5m]))`, Type: "range", Category: "Network", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "network-errors-by-interface", Name: "Network errors by interface", Description: "Network interface errors aggregated by device", Query: `sum by (device) (rate(node_network_receive_errs_total[5m]) + rate(node_network_transmit_errs_total[5m]))`, Type: "range", Category: "Network", Tags: []string{"sre", "ops"}, Complexity: "intermediate"},
		{ID: "tcp-connection-states", Name: "TCP connection states", Description: "Current TCP connections by state across nodes", Query: `sum by (state) (node_tcp_connection_states)`, Type: "instant", Category: "Network", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "tcp-retransmissions", Name: "TCP retransmissions", Description: "TCP retransmission rate (indicates network issues)", Query: `rate(node_netstat_Tcp_RetransSegs[5m]) / rate(node_netstat_Tcp_OutSegs[5m]) * 100`, Type: "range", Category: "Network", Tags: []string{"sre"}, Complexity: "advanced"},

		// API Server
		{ID: "api-request-rate", Name: "API request rate", Description: "Kubernetes API server request rate by verb", Query: `sum by (verb) (rate(apiserver_request_total[5m]))`, Type: "range", Category: "API Server", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "api-request-latency-p99", Name: "API request latency p99", Description: "99th percentile API request latency", Query: `histogram_quantile(0.99, sum by (le, verb) (rate(apiserver_request_duration_seconds_bucket[5m])))`, Type: "range", Category: "API Server", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "api-request-latency-p50", Name: "API request latency p50", Description: "Median API request latency by resource", Query: `histogram_quantile(0.50, sum by (le, resource) (rate(apiserver_request_duration_seconds_bucket[5m])))`, Type: "range", Category: "API Server", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "api-error-rate", Name: "API error rate", Description: "API server error rate (5xx responses)", Query: `sum(rate(apiserver_request_total{code=~"5.."}[5m]))`, Type: "range", Category: "API Server", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "api-request-rate-by-resource", Name: "API request rate by resource", Description: "Request rate broken down by resource type", Query: `topk(10, sum by (resource, verb) (rate(apiserver_request_total[5m])))`, Type: "instant", Category: "API Server", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "api-server-inflight-requests", Name: "API server inflight requests", Description: "Current in-flight API request concurrency", Query: `sum by (request_kind) (apiserver_current_inflight_requests)`, Type: "range", Category: "API Server", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "api-server-client-errors", Name: "API server client errors", Description: "4xx error rate by resource (RBAC issues, bad requests)", Query: `sum by (resource, code) (rate(apiserver_request_total{code=~"4.."}[5m]))`, Type: "range", Category: "API Server", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "watch-event-rate", Name: "Watch event rate", Description: "Rate of watch events served by the API server", Query: `rate(apiserver_watch_events_total[5m])`, Type: "range", Category: "API Server", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "admission-webhook-latency", Name: "Admission webhook latency", Description: "p99 admission webhook latency (can block deploys)", Query: `histogram_quantile(0.99, sum by (le, name) (rate(apiserver_admission_webhook_admission_duration_seconds_bucket[5m])))`, Type: "range", Category: "API Server", Tags: []string{"sre", "admin"}, Complexity: "advanced"},

		// etcd
		{ID: "etcd-leader-changes", Name: "etcd leader changes", Description: "Total leader election changes (high = instability)", Query: `changes(etcd_server_leader_changes_seen_total[1h])`, Type: "range", Category: "etcd", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "etcd-db-size", Name: "etcd DB size", Description: "etcd database size in MiB", Query: `etcd_mvcc_db_total_size_in_bytes / 1024 / 1024`, Type: "range", Category: "etcd", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "etcd-disk-sync-duration-p99", Name: "etcd disk sync duration p99", Description: "99th percentile WAL fsync latency", Query: `histogram_quantile(0.99, sum by (le) (rate(etcd_disk_wal_fsync_duration_seconds_bucket[5m])))`, Type: "range", Category: "etcd", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "etcd-proposal-failures", Name: "etcd proposal failures", Description: "Rate of failed Raft proposals", Query: `rate(etcd_server_proposals_failed_total[5m])`, Type: "range", Category: "etcd", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "etcd-grpc-request-rate", Name: "etcd gRPC request rate", Description: "gRPC requests per second by method", Query: `sum by (grpc_method) (rate(grpc_server_started_total{grpc_service="etcdserverpb.KV"}[5m]))`, Type: "range", Category: "etcd", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "etcd-peer-round-trip-time", Name: "etcd peer round trip time", Description: "Network round trip between etcd peers", Query: `histogram_quantile(0.99, sum by (le, To) (rate(etcd_network_peer_round_trip_time_seconds_bucket[5m])))`, Type: "range", Category: "etcd", Tags: []string{"sre"}, Complexity: "advanced"},

		// Scheduler
		{ID: "scheduling-latency-p99", Name: "Scheduling latency p99", Description: "99th percentile pod scheduling latency", Query: `histogram_quantile(0.99, sum by (le) (rate(scheduler_scheduling_attempt_duration_seconds_bucket[5m])))`, Type: "range", Category: "Scheduler", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "scheduling-failures", Name: "Scheduling failures", Description: "Rate of scheduling errors and unschedulable pods", Query: `sum by (result) (rate(scheduler_scheduling_attempt_duration_seconds_count[5m]))`, Type: "range", Category: "Scheduler", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "pending-scheduling-queue", Name: "Pending scheduling queue", Description: "Number of pods waiting in the scheduler queue", Query: `scheduler_pending_pods`, Type: "range", Category: "Scheduler", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "preemption-attempts", Name: "Preemption attempts", Description: "Rate of pod preemption events", Query: `rate(scheduler_preemption_attempts_total[5m])`, Type: "range", Category: "Scheduler", Tags: []string{"sre"}, Complexity: "advanced"},

		// CoreDNS
		{ID: "dns-query-rate", Name: "DNS query rate", Description: "CoreDNS queries per second by type", Query: `sum by (type) (rate(coredns_dns_requests_total[5m]))`, Type: "range", Category: "CoreDNS", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "dns-error-rate", Name: "DNS error rate", Description: "DNS NXDOMAIN and SERVFAIL responses per second", Query: `sum by (rcode) (rate(coredns_dns_responses_total{rcode=~"NXDOMAIN|SERVFAIL"}[5m]))`, Type: "range", Category: "CoreDNS", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "dns-latency-p99", Name: "DNS latency p99", Description: "99th percentile CoreDNS request duration", Query: `histogram_quantile(0.99, sum by (le) (rate(coredns_dns_request_duration_seconds_bucket[5m])))`, Type: "range", Category: "CoreDNS", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "dns-cache-hit-rate", Name: "DNS cache hit rate", Description: "CoreDNS cache hit ratio", Query: `sum(rate(coredns_cache_hits_total[5m])) / (sum(rate(coredns_cache_hits_total[5m])) + sum(rate(coredns_cache_misses_total[5m]))) * 100`, Type: "range", Category: "CoreDNS", Tags: []string{"sre"}, Complexity: "advanced"},

		// Storage
		{ID: "pvc-usage", Name: "PVC usage", Description: "Persistent volume claim usage percentage", Query: `100 * (kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes)`, Type: "instant", Category: "Storage", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "pvc-almost-full-85", Name: "PVC almost full (>85%)", Description: "PVCs with usage above 85%", Query: `(kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes) * 100 > 85`, Type: "instant", Category: "Storage", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "pvc-inodes-usage", Name: "PVC inodes usage", Description: "Inode usage percentage on PVCs (can block writes even with space)", Query: `kubelet_volume_stats_inodes_used / kubelet_volume_stats_inodes * 100`, Type: "instant", Category: "Storage", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "unbound-pvcs", Name: "Unbound PVCs", Description: "Persistent volume claims that are not bound", Query: `kube_persistentvolumeclaim_status_phase{phase!="Bound"}`, Type: "instant", Category: "Storage", Tags: []string{"ops", "dev"}, Complexity: "basic"},
		{ID: "pv-reclaim-status", Name: "PV reclaim status", Description: "Status of persistent volumes by reclaim policy", Query: `count by (phase, reclaim_policy) (kube_persistentvolume_status_phase)`, Type: "instant", Category: "Storage", Tags: []string{"admin"}, Complexity: "basic"},
		{ID: "pvc-usage-growth", Name: "PVC usage growth", Description: "How fast the used space of each PVC grows, in bytes per second", Query: `sum by (persistentvolumeclaim) (rate(kubelet_volume_stats_used_bytes[5m]))`, Type: "range", Category: "Storage", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},

		// SLOs & Reliability (USE/RED)
		{ID: "api-server-availability", Name: "API server availability (5xx ratio)", Description: "Percentage of API server responses that aren't 5xx (proxy for availability)", Query: `(1 - sum(rate(apiserver_request_total{code=~"5.."}[30m])) / sum(rate(apiserver_request_total[30m]))) * 100`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "error-budget-burn-rate", Name: "Error budget burn rate", Description: "How fast the error budget is being consumed (>1 = burning too fast)", Query: `(1 - (sum(rate(apiserver_request_total{code!~"5.."}[1h])) / sum(rate(apiserver_request_total[1h])))) / (1 - 0.999)`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "request-rate-red", Name: "Request rate (RED)", Description: "Total HTTP request rate across instrumented services", Query: `sum(rate(http_requests_total[5m]))`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre", "dev"}, Complexity: "basic"},
		{ID: "error-rate-red", Name: "Error rate (RED)", Description: "HTTP 5xx error rate across services", Query: `sum(rate(http_requests_total{code=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) * 100`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "duration-p99-red", Name: "Duration p99 (RED)", Description: "99th percentile request latency across services", Query: `histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "duration-p50-red", Name: "Duration p50 (RED)", Description: "Median request latency across services", Query: `histogram_quantile(0.50, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre", "dev"}, Complexity: "basic"},
		{ID: "apdex-score-500ms-2s", Name: "Apdex score (500ms/2s)", Description: "Apdex application performance index (T=500ms, 4T=2s)", Query: `(sum(rate(http_request_duration_seconds_bucket{le="0.5"}[5m])) + sum(rate(http_request_duration_seconds_bucket{le="2.0"}[5m]))) / 2 / sum(rate(http_request_duration_seconds_count[5m]))`, Type: "range", Category: "SLOs & Reliability", Tags: []string{"sre", "dev"}, Complexity: "advanced"},

		// Resource Efficiency & FinOps
		{ID: "cpu-requests-vs-usage-by-ns", Name: "CPU requests vs usage by NS", Description: "CPU over-provisioning ratio per namespace (higher = more waste)", Query: metrics.RunningRequestsQuery("cpu", "namespace") + ` / sum by (namespace) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))`, Type: "instant", Category: "Resource Efficiency", Tags: []string{"finops", "sre"}, Complexity: "intermediate"},
		{ID: "memory-requests-vs-usage-by-ns", Name: "Memory requests vs usage by NS", Description: "Memory over-provisioning ratio per namespace", Query: metrics.RunningRequestsQuery("memory", "namespace") + ` / sum by (namespace) (container_memory_working_set_bytes{container!=""})`, Type: "instant", Category: "Resource Efficiency", Tags: []string{"finops", "sre"}, Complexity: "intermediate"},
		{ID: "idle-cpu-requested-but-unused", Name: "Idle CPU (requested but unused)", Description: "CPU cores requested but not used cluster-wide", Query: metrics.RunningRequestsQuery("cpu") + ` - sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))`, Type: "range", Category: "Resource Efficiency", Tags: []string{"finops"}, Complexity: "intermediate"},
		{ID: "idle-memory-requested-but-unused", Name: "Idle memory (requested but unused)", Description: "Memory requested but not used cluster-wide", Query: metrics.RunningRequestsQuery("memory") + ` - sum(container_memory_working_set_bytes{container!=""})`, Type: "range", Category: "Resource Efficiency", Tags: []string{"finops"}, Complexity: "intermediate"},
		{ID: "containers-without-requests", Name: "Containers without requests", Description: "Containers running without a CPU request", Query: `count(kube_pod_container_info unless on (namespace, pod, container) kube_pod_container_resource_requests{resource="cpu"})`, Type: "instant", Category: "Resource Efficiency", Tags: []string{"finops", "admin"}, Complexity: "intermediate"},
		{ID: "namespace-resource-quota-usage", Name: "Namespace resource quota usage", Description: "Resource quota utilization per namespace", Query: `kube_resourcequota{type="used"} / kube_resourcequota{type="hard"} * 100`, Type: "instant", Category: "Resource Efficiency", Tags: []string{"admin", "finops"}, Complexity: "basic"},
		{ID: "cost-weighted-cpu-waste", Name: "Cost-weighted CPU waste", Description: "Top namespaces by requested-but-unused CPU (waste proxy)", Query: `topk(10, sum by (namespace) (kube_pod_container_resource_requests{resource="cpu"} - on (namespace, pod, container) rate(container_cpu_usage_seconds_total{container!=""}[5m])))`, Type: "instant", Category: "Resource Efficiency", Tags: []string{"finops"}, Complexity: "advanced"},

		// Security & Compliance
		{ID: "serviceaccounts-per-namespace", Name: "ServiceAccounts per namespace", Description: "Number of service accounts in each namespace", Query: `count by (namespace) (kube_serviceaccount_info)`, Type: "instant", Category: "Security", Tags: []string{"admin"}, Complexity: "basic"},
		{ID: "secrets-count-by-namespace", Name: "Secrets count by namespace", Description: "Number of secrets per namespace", Query: `count by (namespace) (kube_secret_info)`, Type: "instant", Category: "Security", Tags: []string{"admin"}, Complexity: "basic"},
		{ID: "certificate-expiry", Name: "Certificate expiry", Description: "TLS certificates expiring within 30 days", Query: `(certmanager_certificate_expiration_timestamp_seconds - time()) / 86400 < 30`, Type: "instant", Category: "Security", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "api-audit-event-rate", Name: "API audit event rate", Description: "Rate of Kubernetes audit log events by verb", Query: `sum by (verb) (rate(apiserver_audit_event_total[5m]))`, Type: "range", Category: "Security", Tags: []string{"admin", "sre"}, Complexity: "intermediate"},
		{ID: "rbac-denied-requests", Name: "RBAC denied requests", Description: "Authorization decisions that were denied", Query: `sum by (decision) (rate(apiserver_authorization_decisions_total{decision="deny"}[5m]))`, Type: "range", Category: "Security", Tags: []string{"admin", "sre"}, Complexity: "intermediate"},

		// Ingress & Service Mesh
		{ID: "ingress-request-rate", Name: "Ingress request rate", Description: "NGINX Ingress request rate per host", Query: `sum by (host) (rate(nginx_ingress_controller_requests[5m]))`, Type: "range", Category: "Ingress", Tags: []string{"sre", "dev", "ops"}, Complexity: "basic"},
		{ID: "ingress-error-rate", Name: "Ingress error rate", Description: "NGINX Ingress 5xx error percentage per host", Query: `sum by (host) (rate(nginx_ingress_controller_requests{status=~"5.."}[5m])) / sum by (host) (rate(nginx_ingress_controller_requests[5m])) * 100`, Type: "range", Category: "Ingress", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "ingress-latency-p99", Name: "Ingress latency p99", Description: "99th percentile upstream response time per host", Query: `histogram_quantile(0.99, sum by (le, host) (rate(nginx_ingress_controller_request_duration_seconds_bucket[5m])))`, Type: "range", Category: "Ingress", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "ingress-active-connections", Name: "Ingress active connections", Description: "Current active connections to the ingress controller", Query: `nginx_ingress_controller_nginx_process_connections{state="active"}`, Type: "range", Category: "Ingress", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "ingress-ssl-certificate-expiry", Name: "Ingress SSL certificate expiry", Description: "Days until ingress TLS certificates expire", Query: `(nginx_ingress_controller_ssl_expire_time_seconds - time()) / 86400`, Type: "instant", Category: "Ingress", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "istio-request-rate", Name: "Istio request rate", Description: "Istio service mesh request rate per destination", Query: `sum by (destination_service_name) (rate(istio_requests_total[5m]))`, Type: "range", Category: "Ingress", Tags: []string{"sre", "dev"}, Complexity: "intermediate"},
		{ID: "istio-error-rate", Name: "Istio error rate", Description: "Istio 5xx response rate per destination", Query: `sum by (destination_service_name) (rate(istio_requests_total{response_code=~"5.."}[5m])) / sum by (destination_service_name) (rate(istio_requests_total[5m])) * 100`, Type: "range", Category: "Ingress", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "istio-latency-p99", Name: "Istio latency p99", Description: "99th percentile Istio request duration per service", Query: `histogram_quantile(0.99, sum by (le, destination_service_name) (rate(istio_request_duration_milliseconds_bucket[5m])))`, Type: "range", Category: "Ingress", Tags: []string{"sre"}, Complexity: "advanced"},

		// Application Metrics (Golden Signals)
		{ID: "grpc-request-rate", Name: "gRPC request rate", Description: "gRPC request rate per service and method", Query: `sum by (grpc_service, grpc_method) (rate(grpc_server_handled_total[5m]))`, Type: "range", Category: "Application", Tags: []string{"dev", "sre"}, Complexity: "basic"},
		{ID: "grpc-error-rate", Name: "gRPC error rate", Description: "gRPC error rate (non-OK status codes)", Query: `sum by (grpc_service) (rate(grpc_server_handled_total{grpc_code!="OK"}[5m])) / sum by (grpc_service) (rate(grpc_server_handled_total[5m])) * 100`, Type: "range", Category: "Application", Tags: []string{"dev", "sre"}, Complexity: "intermediate"},
		{ID: "grpc-latency-p99", Name: "gRPC latency p99", Description: "99th percentile gRPC server-side latency", Query: `histogram_quantile(0.99, sum by (le, grpc_service) (rate(grpc_server_handling_seconds_bucket[5m])))`, Type: "range", Category: "Application", Tags: []string{"dev", "sre"}, Complexity: "intermediate"},
		{ID: "go-goroutine-count", Name: "Go goroutine count", Description: "Number of goroutines per Go application", Query: `sum by (job) (go_goroutines)`, Type: "range", Category: "Application", Tags: []string{"dev"}, Complexity: "basic"},
		{ID: "go-gc-duration", Name: "Go GC duration", Description: "Go garbage collection pause duration (p99)", Query: `histogram_quantile(0.99, sum by (le, job) (rate(go_gc_duration_seconds_bucket[5m])))`, Type: "range", Category: "Application", Tags: []string{"dev"}, Complexity: "intermediate"},
		{ID: "go-memory-alloc", Name: "Go memory alloc", Description: "Go heap memory in use per application", Query: `go_memstats_heap_inuse_bytes`, Type: "range", Category: "Application", Tags: []string{"dev"}, Complexity: "basic"},
		{ID: "jvm-heap-usage", Name: "JVM heap usage", Description: "JVM heap memory used vs max per pod", Query: `jvm_memory_used_bytes{area="heap"} / jvm_memory_max_bytes{area="heap"} * 100`, Type: "range", Category: "Application", Tags: []string{"dev"}, Complexity: "basic"},
		{ID: "jvm-gc-pause-time", Name: "JVM GC pause time", Description: "JVM garbage collection pause duration", Query: `rate(jvm_gc_pause_seconds_sum[5m]) / rate(jvm_gc_pause_seconds_count[5m])`, Type: "range", Category: "Application", Tags: []string{"dev"}, Complexity: "intermediate"},
		{ID: "jvm-thread-count", Name: "JVM thread count", Description: "Number of JVM threads per application", Query: `jvm_threads_current`, Type: "range", Category: "Application", Tags: []string{"dev"}, Complexity: "basic"},
		{ID: "process-open-fds", Name: "Process open FDs", Description: "Open file descriptors per process", Query: `process_open_fds / process_max_fds * 100`, Type: "range", Category: "Application", Tags: []string{"dev", "sre"}, Complexity: "basic"},

		// Kubelet & Container Runtime
		{ID: "kubelet-pod-start-latency", Name: "Kubelet pod start latency", Description: "p99 time from pod creation to running", Query: `histogram_quantile(0.99, sum by (le) (rate(kubelet_pod_worker_duration_seconds_bucket[5m])))`, Type: "range", Category: "Kubelet", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "kubelet-running-pods", Name: "Kubelet running pods", Description: "Number of pods managed per kubelet", Query: `kubelet_running_pods`, Type: "instant", Category: "Kubelet", Tags: []string{"sre", "ops"}, Complexity: "basic"},
		{ID: "kubelet-api-request-rate", Name: "Kubelet API request rate", Description: "Rate of kubelet REST API requests", Query: `sum by (method) (rate(kubelet_http_requests_total[5m]))`, Type: "range", Category: "Kubelet", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "container-runtime-operations", Name: "Container runtime operations", Description: "Container runtime operation rate (docker/containerd)", Query: `sum by (operation_type) (rate(kubelet_runtime_operations_total[5m]))`, Type: "range", Category: "Kubelet", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "container-runtime-errors", Name: "Container runtime errors", Description: "Container runtime error rate", Query: `sum by (operation_type) (rate(kubelet_runtime_operations_errors_total[5m]))`, Type: "range", Category: "Kubelet", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "image-pull-duration-p99", Name: "Image pull duration p99", Description: "99th percentile image pull latency", Query: `histogram_quantile(0.99, sum by (le) (rate(kubelet_docker_operations_duration_seconds_bucket{operation_type="pull_image"}[5m])))`, Type: "range", Category: "Kubelet", Tags: []string{"sre", "dev"}, Complexity: "advanced"},

		// Prometheus
		{ID: "prometheus-scrape-duration", Name: "Prometheus scrape duration", Description: "Average scrape duration per target job", Query: `scrape_duration_seconds`, Type: "range", Category: "Prometheus", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "prometheus-targets-up", Name: "Prometheus targets up", Description: "Targets that are being successfully scraped", Query: `count by (job) (up == 1)`, Type: "instant", Category: "Prometheus", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "prometheus-targets-down", Name: "Prometheus targets down", Description: "Targets that are failing to be scraped", Query: `count by (job) (up == 0)`, Type: "instant", Category: "Prometheus", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "prometheus-tsdb-head-series", Name: "Prometheus TSDB head series", Description: "Number of active time series in Prometheus", Query: `prometheus_tsdb_head_series`, Type: "range", Category: "Prometheus", Tags: []string{"sre", "admin"}, Complexity: "intermediate"},
		{ID: "prometheus-ingestion-rate", Name: "Prometheus ingestion rate", Description: "Samples ingested per second", Query: `rate(prometheus_tsdb_head_samples_appended_total[5m])`, Type: "range", Category: "Prometheus", Tags: []string{"sre"}, Complexity: "intermediate"},
		{ID: "prometheus-memory-usage", Name: "Prometheus memory usage", Description: "Prometheus process resident memory", Query: `process_resident_memory_bytes{job="prometheus"}`, Type: "range", Category: "Prometheus", Tags: []string{"sre", "admin"}, Complexity: "basic"},
		{ID: "prometheus-query-duration-p99", Name: "Prometheus query duration p99", Description: "99th percentile PromQL query execution time", Query: `histogram_quantile(0.99, sum by (le) (rate(prometheus_engine_query_duration_seconds_bucket[5m])))`, Type: "range", Category: "Prometheus", Tags: []string{"sre"}, Complexity: "advanced"},
		{ID: "prometheus-rule-evaluation-failures", Name: "Prometheus rule evaluation failures", Description: "Rate of recording/alerting rule evaluation failures", Query: `sum by (rule_group) (rate(prometheus_rule_evaluation_failures_total[5m]))`, Type: "range", Category: "Prometheus", Tags: []string{"sre"}, Complexity: "intermediate"},
	}
}

// parseTimeParam parses a time string that is either RFC-3339 or an Unix
// timestamp (seconds). Returns fallback when the input is empty.
func parseTimeParam(s string, fallback time.Time) (time.Time, error) {
	if s == "" {
		return fallback, nil
	}
	// Try RFC-3339 first.
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, nil
	}
	// Try Unix timestamp.
	var ts int64
	if _, err := fmt.Sscanf(s, "%d", &ts); err == nil {
		return time.Unix(ts, 0), nil
	}
	return time.Time{}, fmt.Errorf("cannot parse %q as RFC-3339 or Unix timestamp", s)
}

// autoStep computes a reasonable step duration based on the query time range.
// Targets roughly 250 data points.
func autoStep(start, end time.Time) time.Duration {
	duration := end.Sub(start)
	switch {
	case duration <= 15*time.Minute:
		return 5 * time.Second
	case duration <= 1*time.Hour:
		return 15 * time.Second
	case duration <= 6*time.Hour:
		return 1 * time.Minute
	case duration <= 24*time.Hour:
		return 5 * time.Minute
	case duration <= 7*24*time.Hour:
		return 30 * time.Minute
	default:
		return 1 * time.Hour
	}
}
