// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Usage over time for the charts on pod, workload and node pages.
//
// The usage comes from Prometheus when KubeGlass has one for the cluster
// with container metrics, and otherwise from the history KubeGlass keeps by
// sampling metrics-server as itself (internal/metrics.Sampler). That
// history holds every namespace's data, so before answering the handler
// checks that the user may read the metrics it is asked for: get
// pods.metrics.k8s.io in the namespace, or get nodes.metrics.k8s.io for a
// node. The object, and its pods, are read as the user, so their
// permissions apply to the requests and limits too.

import (
	"context"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
	resourcehelper "k8s.io/component-helpers/resource"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
)

// History states, as UsageHistory.State reports them.
const (
	historyOK           = "ok"
	historyCollecting   = "collecting"    // KubeGlass is sampling but has no points yet
	historyNotRunning   = "not-running"   // the pod isn't running, so it has no usage
	historyNotInstalled = "not-installed" // no metrics-server and no Prometheus
	historyForbidden    = "forbidden"     // KubeGlass may not read the cluster's metrics
	historyUnavailable  = "unavailable"   // metrics-server doesn't answer
)

// historyRanges are the ranges a chart offers and the step of each.
var historyRanges = map[string]struct {
	span, step time.Duration
}{
	"1h":  {time.Hour, time.Minute},
	"6h":  {6 * time.Hour, time.Minute},
	"24h": {24 * time.Hour, 5 * time.Minute},
}

// historyPoints is a series of values that encodes NaN as null.
type historyPoints []float64

// MarshalJSON writes the values with six significant digits.
func (p historyPoints) MarshalJSON() ([]byte, error) {
	b := make([]byte, 0, 2+len(p)*10)
	b = append(b, '[')
	for i, v := range p {
		if i > 0 {
			b = append(b, ',')
		}
		if math.IsNaN(v) || math.IsInf(v, 0) {
			b = append(b, "null"...)
		} else {
			b = strconv.AppendFloat(b, v, 'g', 6, 64)
		}
	}
	return append(b, ']'), nil
}

// UsageLine is CPU in cores and memory in bytes, one value per time of the
// response, null where there is no data.
type UsageLine struct {
	CPU    historyPoints `json:"cpu"`
	Memory historyPoints `json:"memory"`
}

func usageLine(u metrics.UsageSeries) UsageLine {
	return UsageLine{CPU: u.CPU, Memory: u.Memory}
}

// UsageResources is an amount of CPU (cores) and memory (bytes); a field
// is left out when it isn't set.
type UsageResources struct {
	CPUCores    *float64 `json:"cpuCores,omitempty"`
	MemoryBytes *float64 `json:"memoryBytes,omitempty"`
}

// ContainerUsageHistory is one container of a pod.
type ContainerUsageHistory struct {
	Name string `json:"name"`
	UsageLine
	Requests UsageResources `json:"requests"`
	Limits   UsageResources `json:"limits"`
}

// UsageHistory is the response of GET /api/v1/metrics/history.
type UsageHistory struct {
	Kind        string `json:"kind"`
	Namespace   string `json:"namespace,omitempty"`
	Name        string `json:"name"`
	Range       string `json:"range"`
	StepSeconds int    `json:"stepSeconds"`
	// Times are the start of each step, in Unix seconds.
	Times []int64 `json:"times"`
	// Source is where the usage comes from: "prometheus" or "metrics-server".
	Source string `json:"source"`
	// State is "ok" when there is usage, or says why there is none.
	State string `json:"state"`
	// Since is when KubeGlass's own history of the cluster begins.
	Since *time.Time `json:"since,omitempty"`
	// Total is the pod's, the workload's pods' or the node's usage.
	Total UsageLine `json:"total"`
	// Containers are a pod's containers.
	Containers []ContainerUsageHistory `json:"containers,omitempty"`
	// Requests and Limits are the sums over the containers of the pods
	// running now (for a node, Requests is what its pods request). A limit
	// is left out when a container has none.
	Requests UsageResources `json:"requests"`
	Limits   UsageResources `json:"limits"`
	// Allocatable is what a node offers its pods.
	Allocatable *UsageResources `json:"allocatable,omitempty"`
	// Pods counts the workload's pods running now.
	Pods int `json:"pods,omitempty"`
}

// SetUsageHistory gives the handler the sampler whose history it serves.
func (h *Handler) SetUsageHistory(s *metrics.Sampler) {
	h.usageSampler = s
}

// requestCluster is the context name of the request's cluster.
func (h *Handler) requestCluster(ctx context.Context) string {
	if c := k8s.ClientsFrom(ctx); c != nil && c.Context != "" {
		return c.Context
	}
	if h.kubeManager != nil {
		return h.kubeManager.CurrentContext()
	}
	return ""
}

// clusterPrometheus returns the Prometheus KubeGlass uses for the request's
// cluster: the one set for that cluster, or else for the cluster KubeGlass
// started on, the one configured or found at startup.
func (h *Handler) clusterPrometheus(ctx context.Context) (*metrics.PrometheusClient, metrics.PrometheusInfo) {
	cluster := h.requestCluster(ctx)
	if prom, info := h.clusterProm.For(cluster); prom != nil {
		return prom, info
	}
	if h.kubeManager != nil && cluster != h.kubeManager.CurrentContext() {
		return nil, metrics.PrometheusInfo{}
	}
	return metrics.PrometheusOf(h.metricsProvider)
}

// handleUsageHistory returns CPU and memory over time for a pod, a
// workload's pods, or a node.
//
// GET /api/v1/metrics/history?kind=pod|deployment|statefulset|daemonset|node&namespace=&name=&range=1h|6h|24h
func (h *Handler) handleUsageHistory(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	kind, namespace, name := q.Get("kind"), q.Get("namespace"), q.Get("name")
	rangeName := queryParam(r, "range", "1h")
	rng, ok := historyRanges[rangeName]
	if !ok {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "range must be 1h, 6h or 24h")
		return
	}
	switch kind {
	case "pod", "deployment", "statefulset", "daemonset":
		if err := validateK8sNamespace(namespace); err != nil || namespace == "" {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, "a namespace is required")
			return
		}
	case "node":
		namespace = ""
	default:
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "kind must be pod, deployment, statefulset, daemonset or node")
		return
	}
	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return
	}

	// The history holds every namespace's usage; answer only users who may
	// read this one's.
	ctx := r.Context()
	if kind == "node" {
		if !requireAccess(w, r, "get", "metrics.k8s.io", "nodes", "") {
			return
		}
	} else if !requireAccess(w, r, "get", "metrics.k8s.io", "pods", namespace) {
		return
	}

	window := metrics.NewHistoryWindow(time.Now(), rng.span, rng.step)
	resp := UsageHistory{
		Kind: kind, Namespace: namespace, Name: name, Range: rangeName,
		StepSeconds: int(window.Step / time.Second), Times: make([]int64, window.Points),
	}
	for i, t := range window.Times() {
		resp.Times[i] = t.Unix()
	}

	cs := h.kubeManager.Request(ctx).Clientset
	var err error
	switch kind {
	case "pod":
		err = h.podHistory(ctx, cs, namespace, name, window, &resp)
	case "node":
		err = h.nodeHistory(ctx, cs, name, window, &resp)
	default:
		err = h.workloadHistory(ctx, cs, kind, namespace, name, window, &resp)
	}
	var queryErr *historyQueryError
	switch {
	case errors.As(err, &queryErr):
		h.logger.Warn().Err(queryErr.err).Str("kind", kind).Str("namespace", namespace).Str("name", name).Msg("Usage history query failed")
		writeError(w, r, http.StatusBadGateway, "metrics_query_failed", "Prometheus did not answer the usage query")
		return
	case err != nil:
		formatResourceError(w, r, err, kind, name)
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// historyQueryError is a failed Prometheus query, as opposed to an error
// reading the object.
type historyQueryError struct{ err error }

func (e *historyQueryError) Error() string { return e.err.Error() }

// fromStore fills in the source, state and start of KubeGlass's own
// history, sampling namespace from now on if it isn't yet.
func (h *Handler) fromStore(ctx context.Context, namespace string, resp *UsageHistory) (*metrics.HistoryStore, string) {
	cluster := h.requestCluster(ctx)
	resp.Source = "metrics-server"
	if h.usageSampler == nil {
		resp.State = historyUnavailable
		return nil, cluster
	}
	if namespace != "" {
		h.usageSampler.Want(cluster, namespace)
	} else {
		h.usageSampler.Use(cluster)
	}
	if since := h.usageSampler.Store().Since(cluster); !since.IsZero() {
		resp.Since = &since
	}
	return h.usageSampler.Store(), cluster
}

// storeState is the state of a response from KubeGlass's own history of
// namespace ("" for a node's).
func (h *Handler) storeState(cluster, namespace string, hasData bool) string {
	if hasData {
		return historyOK
	}
	if h.usageSampler == nil {
		return historyUnavailable
	}
	switch h.usageSampler.Status(cluster).State {
	case metrics.SamplerNotInstalled:
		return historyNotInstalled
	case metrics.SamplerForbidden:
		// It may not read every pod's metrics, but it hasn't tried this
		// namespace's yet, which the user may read.
		if namespace != "" && h.usageSampler.Pending(cluster, namespace) {
			return historyCollecting
		}
		return historyForbidden
	case metrics.SamplerUnavailable:
		return historyUnavailable
	}
	return historyCollecting
}

func (h *Handler) podHistory(ctx context.Context, cs kubernetes.Interface, namespace, name string, w metrics.HistoryWindow, resp *UsageHistory) error {
	pod, err := cs.CoreV1().Pods(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return err
	}
	resp.Requests, resp.Limits = podTotals(pod)

	var byContainer map[string]metrics.UsageSeries
	if prom, info := h.clusterPrometheus(ctx); prom != nil && info.ContainerMetrics {
		resp.Source = "prometheus"
		if byContainer, err = prom.ContainerUsageRange(ctx, namespace, name, w); err != nil {
			return &historyQueryError{err}
		}
	} else if store, cluster := h.fromStore(ctx, namespace, resp); store != nil {
		byContainer = store.Containers(cluster, namespace, name, w)
	}

	total := metrics.UsageSeries{CPU: nanSlice(w.Points), Memory: nanSlice(w.Points)}
	for _, c := range podContainers(pod) {
		u, ok := byContainer[c.Name]
		if !ok {
			u = metrics.UsageSeries{CPU: nanSlice(w.Points), Memory: nanSlice(w.Points)}
		}
		addSeries(total.CPU, u.CPU)
		addSeries(total.Memory, u.Memory)
		resp.Containers = append(resp.Containers, ContainerUsageHistory{
			Name: c.Name, UsageLine: usageLine(u),
			Requests: resources(c.Resources.Requests), Limits: resources(c.Resources.Limits),
		})
	}
	resp.Total = usageLine(total)
	resp.State = h.historyState(ctx, resp, total.HasData())
	if resp.State != historyOK && pod.Status.Phase != corev1.PodRunning {
		resp.State = historyNotRunning
	}
	return nil
}

func (h *Handler) workloadHistory(ctx context.Context, cs kubernetes.Interface, kind, namespace, name string, w metrics.HistoryWindow, resp *UsageHistory) error {
	selector, patterns, err := workloadPods(ctx, cs, kind, namespace, name)
	if err != nil {
		return err
	}
	pods, err := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{LabelSelector: selector})
	if err != nil {
		return err
	}
	var running []corev1.Pod
	for _, p := range pods.Items {
		if p.Status.Phase != corev1.PodSucceeded && p.Status.Phase != corev1.PodFailed {
			running = append(running, p)
		}
	}
	resp.Pods = len(running)
	resp.Requests, resp.Limits = podsTotals(running)
	regex := podNameRegex(patterns, running)

	var total metrics.UsageSeries
	if prom, info := h.clusterPrometheus(ctx); prom != nil && info.ContainerMetrics {
		resp.Source = "prometheus"
		if total, err = prom.PodsUsageRange(ctx, namespace, regex, w); err != nil {
			return &historyQueryError{err}
		}
	} else if store, cluster := h.fromStore(ctx, namespace, resp); store != nil {
		re := regexp.MustCompile("^(?:" + regex + ")$")
		total, _ = store.PodsTotal(cluster, namespace, re.MatchString, w)
	} else {
		total = metrics.UsageSeries{CPU: nanSlice(w.Points), Memory: nanSlice(w.Points)}
	}
	resp.Total = usageLine(total)
	resp.State = h.historyState(ctx, resp, total.HasData())
	if resp.State != historyOK && len(running) == 0 {
		resp.State = historyNotRunning
	}
	return nil
}

func (h *Handler) nodeHistory(ctx context.Context, cs kubernetes.Interface, name string, w metrics.HistoryWindow, resp *UsageHistory) error {
	node, err := cs.CoreV1().Nodes().Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return err
	}
	resp.Allocatable = &UsageResources{
		CPUCores:    ptrTo(node.Status.Allocatable.Cpu().AsApproximateFloat64()),
		MemoryBytes: ptrTo(node.Status.Allocatable.Memory().AsApproximateFloat64()),
	}
	// Requests need the pods on the node, which not everyone may list.
	if pods, err := getPodsOnNode(ctx, cs.CoreV1(), name); err == nil {
		var running []corev1.Pod
		for _, p := range pods {
			if p.Status.Phase != corev1.PodSucceeded && p.Status.Phase != corev1.PodFailed {
				running = append(running, p)
			}
		}
		resp.Requests = scheduledRequests(running)
	}
	// Node usage comes from metrics-server even with a Prometheus, which
	// may have no node-exporter and labels nodes by address.
	store, cluster := h.fromStore(ctx, "", resp)
	u := metrics.UsageSeries{CPU: nanSlice(w.Points), Memory: nanSlice(w.Points)}
	found := false
	if store != nil {
		u, found = store.Node(cluster, name, w)
	}
	resp.Total = usageLine(u)
	resp.State = h.storeState(cluster, "", found)
	return nil
}

// historyState is the state of a pod or workload response.
func (h *Handler) historyState(ctx context.Context, resp *UsageHistory, hasData bool) string {
	if resp.Source == "prometheus" {
		if hasData {
			return historyOK
		}
		return historyCollecting
	}
	return h.storeState(h.requestCluster(ctx), resp.Namespace, hasData)
}

// workloadPods returns the label selector of a workload's pods and the
// patterns its pods' names follow, including pods it has replaced.
func workloadPods(ctx context.Context, cs kubernetes.Interface, kind, namespace, name string) (selector string, patterns []string, err error) {
	var sel *metav1.LabelSelector
	switch kind {
	case "deployment":
		d, err := cs.AppsV1().Deployments(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return "", nil, err
		}
		sel = d.Spec.Selector
		// Pods are named after their ReplicaSet, and the Deployment keeps
		// the ReplicaSets of its last revisions.
		if rsList, err := cs.AppsV1().ReplicaSets(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, rs := range rsList.Items {
				if metav1.IsControlledBy(&rs, d) {
					patterns = append(patterns, generatedNameRegex(rs.Name))
				}
			}
		}
	case "statefulset":
		s, err := cs.AppsV1().StatefulSets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return "", nil, err
		}
		sel = s.Spec.Selector
		patterns = append(patterns, regexp.QuoteMeta(name)+"-[0-9]+")
	case "daemonset":
		ds, err := cs.AppsV1().DaemonSets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return "", nil, err
		}
		sel = ds.Spec.Selector
		patterns = append(patterns, generatedNameRegex(name))
	}
	ls, err := metav1.LabelSelectorAsSelector(sel)
	if err != nil {
		return "", nil, err
	}
	if ls.Empty() {
		// A selector that matches everything would list every pod.
		ls = labels.Nothing()
	}
	return ls.String(), patterns, nil
}

// generatedNameRegex matches the names Kubernetes generates from owner:
// the owner's name and a dash, cut to 58 characters, and five random ones.
func generatedNameRegex(owner string) string {
	base := owner + "-"
	if len(base) > 58 {
		base = base[:58]
	}
	return regexp.QuoteMeta(base) + "[a-z0-9]{5}"
}

// podNameRegex matches the patterns and the names of the pods that follow
// none of them.
func podNameRegex(patterns []string, pods []corev1.Pod) string {
	parts := append([]string(nil), patterns...)
	var compiled []*regexp.Regexp
	for _, p := range patterns {
		compiled = append(compiled, regexp.MustCompile("^(?:"+p+")$"))
	}
	for _, p := range pods {
		matched := false
		for _, re := range compiled {
			if re.MatchString(p.Name) {
				matched = true
				break
			}
		}
		if !matched {
			parts = append(parts, regexp.QuoteMeta(p.Name))
		}
	}
	if len(parts) == 0 {
		// Matches no pod name, which are never empty.
		return "$^"
	}
	return strings.Join(parts, "|")
}

// podContainers are the containers of a pod that run alongside each
// other: its containers and its sidecars (init containers that keep
// running).
func podContainers(pod *corev1.Pod) []corev1.Container { return metrics.RunningContainers(pod) }

// resources reads CPU and memory from a resource list.
func resources(rl corev1.ResourceList) UsageResources {
	var r UsageResources
	if q, ok := rl[corev1.ResourceCPU]; ok {
		r.CPUCores = ptrTo(q.AsApproximateFloat64())
	}
	if q, ok := rl[corev1.ResourceMemory]; ok {
		r.MemoryBytes = ptrTo(q.AsApproximateFloat64())
	}
	return r
}

// podTotals returns what the pod's running containers asked for
// (metrics.RunningRequests) and its limits (podLimit), which are only set
// when the pod sets them or every running container has one.
func podTotals(pod *corev1.Pod) (requests, limits UsageResources) {
	return podsTotals([]corev1.Pod{*pod})
}

// podsTotals sums podTotals over pods.
func podsTotals(pods []corev1.Pod) (requests, limits UsageResources) {
	if len(pods) == 0 {
		return requests, limits
	}
	// Quantities add exactly, so 50m and 10m make 60m, not 0.060000000000000005.
	var cpuReq, memReq, cpuLim, memLim resource.Quantity
	cpuLimited, memLimited := true, true
	for i := range pods {
		// What the running containers asked for, as the Pods list's share
		// of the request takes it (metrics.RunningRequests).
		req := metrics.RunningRequests(&pods[i])
		cpuReq.Add(*req.Cpu())
		memReq.Add(*req.Memory())
		cpu, cpuOK := podLimit(&pods[i], corev1.ResourceCPU)
		mem, memOK := podLimit(&pods[i], corev1.ResourceMemory)
		cpuLim.Add(cpu)
		memLim.Add(mem)
		cpuLimited = cpuLimited && cpuOK
		memLimited = memLimited && memOK
	}
	if !cpuReq.IsZero() {
		requests.CPUCores = ptrTo(cpuReq.AsApproximateFloat64())
	}
	if !memReq.IsZero() {
		requests.MemoryBytes = ptrTo(memReq.AsApproximateFloat64())
	}
	if cpuLimited {
		limits.CPUCores = ptrTo(cpuLim.AsApproximateFloat64())
	}
	if memLimited {
		limits.MemoryBytes = ptrTo(memLim.AsApproximateFloat64())
	}
	return requests, limits
}

// scheduledRequests sums what the scheduler reserves for pods, as a
// node's Allocation tab and kubectl describe node count it: a running init
// container's request, when larger, and the pods' overhead too.
func scheduledRequests(pods []corev1.Pod) UsageResources {
	var cpu, mem resource.Quantity
	for i := range pods {
		req := resourcehelper.PodRequests(&pods[i], resourcehelper.PodResourcesOptions{})
		cpu.Add(*req.Cpu())
		mem.Add(*req.Memory())
	}
	var out UsageResources
	if !cpu.IsZero() {
		out.CPUCores = ptrTo(cpu.AsApproximateFloat64())
	}
	if !mem.IsZero() {
		out.MemoryBytes = ptrTo(mem.AsApproximateFloat64())
	}
	return out
}

// podLimit is the pod's limit of name, as the Pods list takes it: the
// pod-level one when the pod sets it, else the sum of its running
// containers' when every one of them has one (ok false when one hasn't).
func podLimit(pod *corev1.Pod, name corev1.ResourceName) (resource.Quantity, bool) {
	if pod.Spec.Resources != nil {
		if q, ok := pod.Spec.Resources.Limits[name]; ok {
			return q, true
		}
	}
	var sum resource.Quantity
	for _, c := range podContainers(pod) {
		q, ok := c.Resources.Limits[name]
		if !ok {
			return resource.Quantity{}, false
		}
		sum.Add(q)
	}
	return sum, true
}

func ptrTo(v float64) *float64 { return &v }

func nanSlice(n int) []float64 {
	out := make([]float64, n)
	for i := range out {
		out[i] = math.NaN()
	}
	return out
}

// addSeries adds src into dst, where a value plus no data is the value.
func addSeries(dst, src []float64) {
	for i := range dst {
		if i >= len(src) || math.IsNaN(src[i]) {
			continue
		}
		if math.IsNaN(dst[i]) {
			dst[i] = src[i]
		} else {
			dst[i] += src[i]
		}
	}
}
