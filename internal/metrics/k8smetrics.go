// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

// k8smetrics.go - Kubernetes Metrics API (metrics-server) client.
//
// Queries metrics.k8s.io/v1beta1 - same data source
// backing `kubectl top nodes` and `kubectl top pods`.

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Kubernetes Metrics API response types (metrics.k8s.io/v1beta1).
//
// We define these locally rather than importing k8s.io/metrics to keep the
// dependency tree small. These structs mirror the upstream types exactly.

// NodeMetrics is the metrics.k8s.io/v1beta1 NodeMetrics resource.
type NodeMetrics struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata"`
	Timestamp         metav1.Time         `json:"timestamp"`
	Window            metav1.Duration     `json:"window"`
	Usage             corev1.ResourceList `json:"usage"`
}

// NodeMetricsList is a list of NodeMetrics.
type NodeMetricsList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata"`
	Items           []NodeMetrics `json:"items"`
}

// PodMetricsContainer holds per-container usage within a PodMetrics resource.
type PodMetricsContainer struct {
	Name  string              `json:"name"`
	Usage corev1.ResourceList `json:"usage"`
}

// PodMetricsItem is the metrics.k8s.io/v1beta1 PodMetrics resource.
type PodMetricsItem struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata"`
	Timestamp         metav1.Time           `json:"timestamp"`
	Window            metav1.Duration       `json:"window"`
	Containers        []PodMetricsContainer `json:"containers"`
}

// PodMetricsList is a list of PodMetrics.
type PodMetricsList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata"`
	Items           []PodMetricsItem `json:"items"`
}

// K8sMetricsClient - the lightweight fallback implementation.

// K8sMetricsClient queries the Kubernetes Metrics API (metrics-server) for
// real-time CPU and memory usage. It implements [Provider].
type K8sMetricsClient struct {
	clientset  kubernetes.Interface
	restClient rest.Interface
	logger     zerolog.Logger
}

// NewK8sMetricsClient wraps the given REST
// config to call the metrics.k8s.io API.  The [kubernetes.Interface] is used
// for listing nodes (to calculate allocatable capacity for percentages).
//
// Returns an error if the REST client cannot be configured.
func NewK8sMetricsClient(clientset kubernetes.Interface, cfg *rest.Config) (*K8sMetricsClient, error) {
	// Build a REST client targeting the metrics.k8s.io API group.
	metricsCfg := rest.CopyConfig(cfg)
	metricsCfg.GroupVersion = &corev1.SchemeGroupVersion // will be overridden by the path
	metricsCfg.APIPath = "/apis"
	metricsCfg.NegotiatedSerializer = scheme.Codecs.WithoutConversion()

	restClient, err := rest.UnversionedRESTClientFor(metricsCfg)
	if err != nil {
		return nil, fmt.Errorf("k8smetrics: failed to create REST client: %w", err)
	}

	return &K8sMetricsClient{
		clientset:  clientset,
		restClient: restClient,
		logger:     log.With().Str("component", "k8s-metrics").Logger(),
	}, nil
}

// apiError is err with the API server's Status from body when it sent one.
// The unversioned client the Metrics API is read with doesn't decode a
// Status, so a refusal came out as "unknown"; with it, it is the
// Forbidden (or NotFound) error kubectl shows, in the API server's words.
func apiError(err error, body []byte) error {
	var st metav1.Status
	if len(body) == 0 || json.Unmarshal(body, &st) != nil || st.Kind != "Status" || st.Code == 0 {
		return err
	}
	return &apierrors.StatusError{ErrStatus: st}
}

// Source returns "metrics-server" to identify this as a Kubernetes Metrics
// API-backed provider.  Implements [Provider].
func (c *K8sMetricsClient) Source() string { return "metrics-server" }

// GetClusterCPUUsage fetches the cluster-wide CPU utilization by summing
// node-level metrics from the Kubernetes Metrics API and comparing against
// total allocatable CPU across all nodes.
func (c *K8sMetricsClient) GetClusterCPUUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	nodes, nodeMetrics, err := c.fetchNodesAndMetrics(ctx)
	if err != nil {
		return nil, fmt.Errorf("GetClusterCPUUsage: %w", err)
	}

	var totalUsedMillis, totalAllocMillis int64
	allocatable := nodeAllocatableMap(nodes)

	// Only a node with both a usage sample and its allocatable counts: a node
	// metrics-server hasn't scraped would add capacity and no use.
	for _, nm := range nodeMetrics.Items {
		cpu, used := nm.Usage[corev1.ResourceCPU]
		alloc, known := allocatable[nm.Name]
		if !used || !known || alloc.cpu <= 0 {
			continue
		}
		totalUsedMillis += cpu.MilliValue()
		totalAllocMillis += alloc.cpu
	}
	if totalAllocMillis == 0 {
		return nil, fmt.Errorf("GetClusterCPUUsage: %w", ErrNoClusterUsage)
	}
	pct := (float64(totalUsedMillis) / float64(totalAllocMillis)) * 100

	return &ClusterResourceUsage{
		CPUUsagePercent: pct,
		Timestamp:       time.Now(),
	}, nil
}

// GetClusterMemoryUsage reports the cluster-wide memory utilization by
// summing node-level metrics and comparing against total allocatable memory.
func (c *K8sMetricsClient) GetClusterMemoryUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	nodes, nodeMetrics, err := c.fetchNodesAndMetrics(ctx)
	if err != nil {
		return nil, fmt.Errorf("GetClusterMemoryUsage: %w", err)
	}

	var totalUsedBytes, totalAllocBytes int64
	allocatable := nodeAllocatableMap(nodes)

	for _, nm := range nodeMetrics.Items {
		mem, used := nm.Usage[corev1.ResourceMemory]
		alloc, known := allocatable[nm.Name]
		if !used || !known || alloc.memory <= 0 {
			continue
		}
		totalUsedBytes += mem.Value()
		totalAllocBytes += alloc.memory
	}
	if totalAllocBytes == 0 {
		return nil, fmt.Errorf("GetClusterMemoryUsage: %w", ErrNoClusterUsage)
	}
	pct := (float64(totalUsedBytes) / float64(totalAllocBytes)) * 100

	return &ClusterResourceUsage{
		MemoryUsagePercent: pct,
		Timestamp:          time.Now(),
	}, nil
}

// GetNodeResourceUsage returns per-node CPU and memory utilization.
// Disk usage is always 0 because metrics-server doesn't expose filesystem metrics.
func (c *K8sMetricsClient) GetNodeResourceUsage(ctx context.Context) ([]NodeResourceUsage, error) {
	nodes, nodeMetrics, err := c.fetchNodesAndMetrics(ctx)
	if err != nil {
		return nil, fmt.Errorf("GetNodeResourceUsage: %w", err)
	}

	allocatable := nodeAllocatableMap(nodes)
	result := make([]NodeResourceUsage, 0, len(nodeMetrics.Items))

	for _, nm := range nodeMetrics.Items {
		n := NodeResourceUsage{NodeName: nm.Name}

		if alloc, ok := allocatable[nm.Name]; ok {
			if cpu, ok := nm.Usage[corev1.ResourceCPU]; ok && alloc.cpu > 0 {
				n.CPUUsagePercent = (float64(cpu.MilliValue()) / float64(alloc.cpu)) * 100
			}
			if mem, ok := nm.Usage[corev1.ResourceMemory]; ok && alloc.memory > 0 {
				n.MemoryUsagePercent = (float64(mem.Value()) / float64(alloc.memory)) * 100
			}
		}

		// DiskUsagePercent stays 0 - metrics-server doesn't provide this.
		result = append(result, n)
	}

	return result, nil
}

// GetPodResourceUsage returns per-pod CPU and memory utilization for the
// given namespace.  Pass an empty namespace to query all namespaces.
//
// CPU/memory percentages are computed relative to the pod's resource
// requests.  If no requests are set, the percentage fields will be 0
// (the absolute values are still populated).
func (c *K8sMetricsClient) GetPodResourceUsage(ctx context.Context, namespace string) ([]PodResourceUsage, error) {
	podMetrics, err := c.fetchPodMetrics(ctx, namespace)
	if err != nil {
		return nil, fmt.Errorf("GetPodResourceUsage: %w", err)
	}

	// To compute percentage-of-request we need the pod specs.
	pods, err := c.listPods(ctx, namespace)
	if err != nil {
		c.logger.Warn().Err(err).Msg("Failed to list pods for request lookup; percentages will be 0")
		pods = nil
	}
	requestMap := podRequestMap(pods)

	result := make([]PodResourceUsage, 0, len(podMetrics.Items))
	for _, pm := range podMetrics.Items {
		p := PodResourceUsage{
			Namespace: pm.Namespace,
			PodName:   pm.Name,
		}

		// Sum container-level usage, keeping each container's share.
		var cpuMillis int64
		var memBytes int64
		for _, c := range pm.Containers {
			cu := ContainerUsage{Name: c.Name}
			if cpu, ok := c.Usage[corev1.ResourceCPU]; ok {
				cpuMillis += cpu.MilliValue()
				cu.CPUCores = float64(cpu.MilliValue()) / 1000.0
			}
			if mem, ok := c.Usage[corev1.ResourceMemory]; ok {
				memBytes += mem.Value()
				cu.MemoryBytes = float64(mem.Value())
			}
			p.Containers = append(p.Containers, cu)
		}

		p.CPUCores = float64(cpuMillis) / 1000.0
		p.MemoryBytes = float64(memBytes)

		// Compute percentages relative to resource requests.
		key := pm.Namespace + "/" + pm.Name
		if req, ok := requestMap[key]; ok {
			if req.cpu > 0 {
				p.CPUUsagePercent = (float64(cpuMillis) / float64(req.cpu)) * 100
			}
			if req.memory > 0 {
				p.MemoryUsagePercent = (float64(memBytes) / float64(req.memory)) * 100
			}
		}

		result = append(result, p)
	}

	return result, nil
}

// GetSinglePodResourceUsage returns CPU and memory utilization for a single
// pod.  Returns nil (without error) if the pod has no metrics yet.
func (c *K8sMetricsClient) GetSinglePodResourceUsage(ctx context.Context, namespace, podName string) (*PodResourceUsage, error) {
	// Query the single pod metrics endpoint.
	body, err := c.restClient.Get().
		AbsPath(fmt.Sprintf("/apis/metrics.k8s.io/v1beta1/namespaces/%s/pods/%s", namespace, podName)).
		DoRaw(ctx)
	if err != nil {
		err = apiError(err, body)
	}
	if apierrors.IsNotFound(err) {
		// metrics-server returns 404 for pods that don't have metrics yet.
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("get metrics for pod %s/%s: %w", namespace, podName, err)
	}

	var pm PodMetricsItem
	if err := json.Unmarshal(body, &pm); err != nil {
		return nil, fmt.Errorf("GetSinglePodResourceUsage: unmarshal: %w", err)
	}

	p := &PodResourceUsage{
		Namespace: namespace,
		PodName:   podName,
	}

	var cpuMillis int64
	var memBytes int64
	for _, c := range pm.Containers {
		var cu ContainerUsage
		cu.Name = c.Name
		if cpu, ok := c.Usage[corev1.ResourceCPU]; ok {
			cpuMillis += cpu.MilliValue()
			cu.CPUCores = float64(cpu.MilliValue()) / 1000.0
		}
		if mem, ok := c.Usage[corev1.ResourceMemory]; ok {
			memBytes += mem.Value()
			cu.MemoryBytes = float64(mem.Value())
		}
		p.Containers = append(p.Containers, cu)
	}

	p.CPUCores = float64(cpuMillis) / 1000.0
	p.MemoryBytes = float64(memBytes)

	// Try to get pod spec for request-based percentages.
	pod, err := c.clientset.CoreV1().Pods(namespace).Get(ctx, podName, metav1.GetOptions{})
	if err == nil && pod != nil {
		req := podRequests(pod)
		if req.cpu > 0 {
			p.CPUUsagePercent = (float64(cpuMillis) / float64(req.cpu)) * 100
		}
		if req.memory > 0 {
			p.MemoryUsagePercent = (float64(memBytes) / float64(req.memory)) * 100
		}
	}

	return p, nil
}

// nodeAlloc holds parsed allocatable resources for a single node.
type nodeAlloc struct {
	cpu    int64 // milliCPU
	memory int64 // bytes
}

// nodeAllocatableMap builds a map of node name -> allocatable resources.
func nodeAllocatableMap(nodes *corev1.NodeList) map[string]nodeAlloc {
	m := make(map[string]nodeAlloc, len(nodes.Items))
	for _, node := range nodes.Items {
		a := nodeAlloc{}
		if cpu := node.Status.Allocatable[corev1.ResourceCPU]; true {
			a.cpu = cpu.MilliValue()
		}
		if mem := node.Status.Allocatable[corev1.ResourceMemory]; true {
			a.memory = mem.Value()
		}
		m[node.Name] = a
	}
	return m
}

// podReq holds summed resource requests for a single pod.
type podReq struct {
	cpu    int64 // milliCPU
	memory int64 // bytes
}

// RunningContainers are the containers of a pod that run alongside each
// other: its native sidecars (init containers with restartPolicy Always)
// and its containers.
func RunningContainers(pod *corev1.Pod) []corev1.Container {
	var out []corev1.Container
	for _, c := range pod.Spec.InitContainers {
		if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			out = append(out, c)
		}
	}
	return append(out, pod.Spec.Containers...)
}

// RunningRequests is what a pod's running containers asked for: by
// resource, the pod-level request when the pod sets one, else the sum of
// RunningContainers' requests. It leaves out what the scheduler adds,
// the request of an init container that has finished and the sandbox's
// overhead, as the usage metrics-server measures leaves them out.
func RunningRequests(pod *corev1.Pod) corev1.ResourceList {
	out := corev1.ResourceList{}
	for _, c := range RunningContainers(pod) {
		for name, q := range c.Resources.Requests {
			sum := out[name]
			sum.Add(q)
			out[name] = sum
		}
	}
	if pod.Spec.Resources != nil {
		for name, q := range pod.Spec.Resources.Requests {
			out[name] = q.DeepCopy()
		}
	}
	return out
}

// podRequests is RunningRequests' CPU (millicores) and memory (bytes).
func podRequests(pod *corev1.Pod) podReq {
	req := RunningRequests(pod)
	return podReq{cpu: req.Cpu().MilliValue(), memory: req.Memory().Value()}
}

// podRequestMap builds a map of "namespace/name" -> the pod's requests.
func podRequestMap(pods *corev1.PodList) map[string]podReq {
	if pods == nil {
		return nil
	}
	m := make(map[string]podReq, len(pods.Items))
	for i := range pods.Items {
		pod := &pods.Items[i]
		m[pod.Namespace+"/"+pod.Name] = podRequests(pod)
	}
	return m
}

// fetchNodesAndMetrics concurrently fetches the node list (for allocatable
// capacity) and node metrics from the Metrics API.
func (c *K8sMetricsClient) fetchNodesAndMetrics(ctx context.Context) (*corev1.NodeList, *NodeMetricsList, error) {
	var (
		nodes       *corev1.NodeList
		nodeMetrics *NodeMetricsList
		mu          sync.Mutex
		errs        [2]error
	)

	var wg sync.WaitGroup
	wg.Add(2)

	util.SafeGoNamed("fetch-nodes", func() {
		defer wg.Done()
		n, err := c.clientset.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
		mu.Lock()
		nodes = n
		errs[0] = err
		mu.Unlock()
	})

	util.SafeGoNamed("fetch-node-metrics", func() {
		defer wg.Done()
		body, err := c.restClient.Get().
			AbsPath("/apis/metrics.k8s.io/v1beta1/nodes").
			DoRaw(ctx)
		mu.Lock()
		if err != nil {
			errs[1] = apiError(err, body)
		} else {
			var nm NodeMetricsList
			if err := json.Unmarshal(body, &nm); err != nil {
				errs[1] = fmt.Errorf("unmarshal node metrics: %w", err)
			} else {
				nodeMetrics = &nm
			}
		}
		mu.Unlock()
	})

	wg.Wait()

	if errs[0] != nil {
		return nil, nil, fmt.Errorf("list nodes: %w", errs[0])
	}
	if errs[1] != nil {
		return nil, nil, fmt.Errorf("fetch node metrics: %w", errs[1])
	}

	return nodes, nodeMetrics, nil
}

// fetchPodMetrics fetches pod metrics from the Metrics API.
// If namespace is empty, fetches across all namespaces.
func (c *K8sMetricsClient) fetchPodMetrics(ctx context.Context, namespace string) (*PodMetricsList, error) {
	path := "/apis/metrics.k8s.io/v1beta1/pods"
	if namespace != "" {
		path = fmt.Sprintf("/apis/metrics.k8s.io/v1beta1/namespaces/%s/pods", namespace)
	}

	body, err := c.restClient.Get().AbsPath(path).DoRaw(ctx)
	if err != nil {
		return nil, fmt.Errorf("fetch pod metrics: %w", apiError(err, body))
	}

	var pm PodMetricsList
	if err := json.Unmarshal(body, &pm); err != nil {
		return nil, fmt.Errorf("unmarshal pod metrics: %w", err)
	}

	return &pm, nil
}

// listPods lists pods in a namespace (or all namespaces if empty).
func (c *K8sMetricsClient) listPods(ctx context.Context, namespace string) (*corev1.PodList, error) {
	if namespace == "" {
		return c.clientset.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	}
	return c.clientset.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{})
}
