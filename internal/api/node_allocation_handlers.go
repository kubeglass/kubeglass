// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Shows per-pod resource requests/limits and actual usage on a given node,
// allowing users to see exactly how a node's capacity is consumed.

import (
	"context"
	"net/http"
	"sort"

	resourcehelper "k8s.io/component-helpers/resource"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"
)

// NodeAllocationPod represents one pod's resource footprint on a node.
type NodeAllocationPod struct {
	Name           string  `json:"name"`
	Namespace      string  `json:"namespace"`
	Status         string  `json:"status"`
	CPURequests    int64   `json:"cpuRequestsMillis"`
	CPULimits      int64   `json:"cpuLimitsMillis"`
	MemoryRequests int64   `json:"memoryRequestsBytes"`
	MemoryLimits   int64   `json:"memoryLimitsBytes"`
	CPUUsage       float64 `json:"cpuUsageCores,omitempty"`
	MemoryUsage    int64   `json:"memoryUsageBytes,omitempty"`
	ContainerCount int     `json:"containerCount"`
	// CPUUnlimited and MemoryUnlimited: a container that runs (or a
	// sidecar) has no limit for it, so the pod may use what the node has,
	// and its limits for the resource say nothing.
	CPUUnlimited    bool `json:"cpuUnlimited,omitempty"`
	MemoryUnlimited bool `json:"memoryUnlimited,omitempty"`
}

// NodeAllocationSummary is the capacity breakdown for a single node.
type NodeAllocationSummary struct {
	NodeName string `json:"nodeName"`

	// Allocatable capacity
	AllocatableCPUMillis   int64 `json:"allocatableCpuMillis"`
	AllocatableMemoryBytes int64 `json:"allocatableMemoryBytes"`

	// Total requests across all pods
	TotalCPURequests    int64 `json:"totalCpuRequestsMillis"`
	TotalMemoryRequests int64 `json:"totalMemoryRequestsBytes"`

	// Total limits across the pods with a limit for the resource; the
	// others are counted in UnlimitedCPUPods and UnlimitedMemoryPods.
	TotalCPULimits      int64 `json:"totalCpuLimitsMillis"`
	TotalMemoryLimits   int64 `json:"totalMemoryLimitsBytes"`
	UnlimitedCPUPods    int   `json:"unlimitedCpuPods,omitempty"`
	UnlimitedMemoryPods int   `json:"unlimitedMemoryPods,omitempty"`

	// Percentages
	CPURequestPercent    float64 `json:"cpuRequestPercent"`
	MemoryRequestPercent float64 `json:"memoryRequestPercent"`

	// Running pods on this node
	PodCount int                 `json:"podCount"`
	Pods     []NodeAllocationPod `json:"pods"`
}

// HandleNodeAllocation returns a per-pod resource allocation breakdown for a node.
// GET /api/v1/nodes/{name}/allocation
func (h *Handler) HandleNodeAllocation(w http.ResponseWriter, r *http.Request) {
	nodeName := r.PathValue("name")
	if nodeName == "" {
		writeError(w, r, http.StatusBadRequest, "bad_request", "node name required")
		return
	}
	if err := validateResourceName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return
	}

	ctx := r.Context()
	clientset := h.kubeManager.Request(r.Context()).Clientset

	// 1. Get the node to read allocatable capacity
	node, err := clientset.CoreV1().Nodes().Get(ctx, nodeName, metav1.GetOptions{})
	if err != nil {
		h.logger.Error().Err(err).Str("node", nodeName).Msg("Failed to get node for allocation")
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	allocCPU := node.Status.Allocatable.Cpu().MilliValue()
	allocMem := node.Status.Allocatable.Memory().Value()

	// 2. List the pods on this node that haven't finished
	pods, err := getPodsOnNode(ctx, clientset.CoreV1(), nodeName)
	if err != nil {
		h.logger.Error().Err(err).Str("node", nodeName).Msg("Failed to list pods on node")
		if apierrors.IsForbidden(err) {
			// A node's pods come from every namespace: the sums of the ones
			// the user can read would make the node look emptier than it is.
			writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden,
				"your Kubernetes permissions do not allow listing pods in all namespaces, which the node's allocation needs", err.Error())
			return
		}
		formatResourceError(w, r, err, "pods", "")
		return
	}

	// 3. (Optional) Get pod metrics for actual usage
	podUsageMap := make(map[string]struct {
		CPU float64
		Mem int64
	})
	mp := h.metricsFor(r.Context())
	if mp != nil {
		// Get all pod resource usage across all namespaces
		for _, ns := range uniqueNamespaces(pods) {
			usage, err := mp.GetPodResourceUsage(ctx, ns)
			if err == nil {
				for _, u := range usage {
					podUsageMap[ns+"/"+u.PodName] = struct {
						CPU float64
						Mem int64
					}{CPU: u.CPUCores, Mem: int64(u.MemoryBytes)}
				}
			}
		}
	}

	// 4. Build per-pod allocation entries
	var (
		totalCPUReq  int64
		totalMemReq  int64
		totalCPULim  int64
		totalMemLim  int64
		unlimitedCPU int
		unlimitedMem int
		podEntries   []NodeAllocationPod
	)

	for _, pod := range pods {
		cpuReq, cpuLim, memReq, memLim := podResourceTotals(pod)
		cpuUnlimited, memUnlimited := hasNoLimit(pod, corev1.ResourceCPU), hasNoLimit(pod, corev1.ResourceMemory)
		totalCPUReq += cpuReq
		totalMemReq += memReq
		if cpuUnlimited {
			unlimitedCPU++
		} else {
			totalCPULim += cpuLim
		}
		if memUnlimited {
			unlimitedMem++
		} else {
			totalMemLim += memLim
		}

		entry := NodeAllocationPod{
			Name:            pod.Name,
			Namespace:       pod.Namespace,
			Status:          string(pod.Status.Phase),
			CPURequests:     cpuReq,
			CPULimits:       cpuLim,
			MemoryRequests:  memReq,
			MemoryLimits:    memLim,
			ContainerCount:  len(pod.Spec.Containers),
			CPUUnlimited:    cpuUnlimited,
			MemoryUnlimited: memUnlimited,
		}

		if usage, ok := podUsageMap[pod.Namespace+"/"+pod.Name]; ok {
			entry.CPUUsage = usage.CPU
			entry.MemoryUsage = usage.Mem
		}

		podEntries = append(podEntries, entry)
	}

	// Sort pods by CPU request descending
	sort.Slice(podEntries, func(i, j int) bool {
		return podEntries[i].CPURequests > podEntries[j].CPURequests
	})

	summary := NodeAllocationSummary{
		NodeName:               nodeName,
		AllocatableCPUMillis:   allocCPU,
		AllocatableMemoryBytes: allocMem,
		TotalCPURequests:       totalCPUReq,
		TotalMemoryRequests:    totalMemReq,
		TotalCPULimits:         totalCPULim,
		TotalMemoryLimits:      totalMemLim,
		UnlimitedCPUPods:       unlimitedCPU,
		UnlimitedMemoryPods:    unlimitedMem,
		PodCount:               len(podEntries),
		Pods:                   podEntries,
	}

	if allocCPU > 0 {
		summary.CPURequestPercent = float64(totalCPUReq) / float64(allocCPU) * 100.0
	}
	if allocMem > 0 {
		summary.MemoryRequestPercent = float64(totalMemReq) / float64(allocMem) * 100.0
	}

	writeJSON(w, http.StatusOK, Response{Data: summary})
}

// getPodsOnNode lists the pods on a node that haven't finished, as kubectl
// describe node's "Non-terminated Pods": a Succeeded or Failed pod (a Job's,
// kept for its history) reserves nothing, and the scheduler leaves it out.
// The phases are filtered here too, for API servers that don't apply the
// selector.
func getPodsOnNode(ctx context.Context, coreV1 typedcorev1.CoreV1Interface, nodeName string) ([]corev1.Pod, error) {
	podList, err := coreV1.Pods("").List(ctx, metav1.ListOptions{
		FieldSelector: "spec.nodeName=" + nodeName + ",status.phase!=" + string(corev1.PodSucceeded) + ",status.phase!=" + string(corev1.PodFailed),
	})
	if err != nil {
		return nil, err
	}
	pods := podList.Items[:0]
	for _, p := range podList.Items {
		if p.Status.Phase != corev1.PodSucceeded && p.Status.Phase != corev1.PodFailed {
			pods = append(pods, p)
		}
	}
	return pods, nil
}

// podResourceTotals returns a pod's effective CPU (millicores) and memory
// (bytes) requests and limits, computed the same way the scheduler does:
// init containers, sidecars, and pod overhead included.
func podResourceTotals(pod corev1.Pod) (cpuReq, cpuLim, memReq, memLim int64) {
	requests := resourcehelper.PodRequests(&pod, resourcehelper.PodResourcesOptions{})
	limits := resourcehelper.PodLimits(&pod, resourcehelper.PodResourcesOptions{})
	return quantityMilliValue(requests, corev1.ResourceCPU), quantityMilliValue(limits, corev1.ResourceCPU),
		quantityValue(requests, corev1.ResourceMemory), quantityValue(limits, corev1.ResourceMemory)
}

// hasNoLimit reports whether a container of pod that runs alongside the
// others, one of its containers or a sidecar (an init container that
// restarts always), has no limit for name: the pod may then use as much of
// it as the node has. An init container that runs to completion first
// doesn't count.
func hasNoLimit(pod corev1.Pod, name corev1.ResourceName) bool {
	for _, c := range pod.Spec.Containers {
		if _, ok := c.Resources.Limits[name]; !ok {
			return true
		}
	}
	for _, c := range pod.Spec.InitContainers {
		if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			if _, ok := c.Resources.Limits[name]; !ok {
				return true
			}
		}
	}
	return false
}

func quantityMilliValue(rl corev1.ResourceList, name corev1.ResourceName) int64 {
	if rl == nil {
		return 0
	}
	q, ok := rl[name]
	if !ok {
		return 0
	}
	return q.MilliValue()
}

func quantityValue(rl corev1.ResourceList, name corev1.ResourceName) int64 {
	if rl == nil {
		return 0
	}
	q, ok := rl[name]
	if !ok {
		return 0
	}
	return q.Value()
}

func uniqueNamespaces(pods []corev1.Pod) []string {
	seen := make(map[string]bool)
	var result []string
	for _, p := range pods {
		if !seen[p.Namespace] {
			seen[p.Namespace] = true
			result = append(result, p.Namespace)
		}
	}
	return result
}

// Ensure resource import is used (it's referenced indirectly via corev1.ResourceList).
var _ = resource.DecimalSI
