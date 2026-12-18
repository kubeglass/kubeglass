// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// List handlers. Like every request handler they use the request's clients
// (h.kubeManager.Request), so the API server applies the user's RBAC.

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// handleListNamespaces returns all namespaces in the cluster.
//
// GET /api/v1/namespaces?limit=100&continue=<token>&labelSelector=<selector>
//
// Response: paginated list of namespace objects with status information.
func (h *Handler) handleListNamespaces(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "namespaces", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		// Use the impersonated clientset so namespace listing respects user RBAC.

		clientset := h.kubeManager.Request(r.Context()).Clientset
		result, err := clientset.CoreV1().Namespaces().List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListPods returns pods in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/pods?limit=100&continue=<token>&labelSelector=<sel>&fieldSelector=<sel>
//
// Response: paginated list of pod objects with container status details.
func (h *Handler) handleListPods(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "pods", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Pods(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleGetPodLogs returns the log output of a specific pod.
//
// GET /api/v1/namespaces/{namespace}/pods/{pod}/log?tailLines=500&container=<name>&previous=true&timestamps=true
//
// Response: the log text wrapped in the standard Response envelope: {"data": "..."}.
func (h *Handler) handleGetPodLogs(w http.ResponseWriter, r *http.Request) {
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

	h.logger.Debug().Str("user", userID).Str("namespace", namespace).Str("pod", podName).Msg("Getting pod logs")

	// Build PodLogOptions from query params.
	opts := &corev1.PodLogOptions{}

	if container := r.URL.Query().Get("container"); container != "" {
		opts.Container = container
	}
	if tailStr := r.URL.Query().Get("tailLines"); tailStr != "" {
		tl, err := strconv.ParseInt(tailStr, 10, 64)
		if err != nil || tl < 0 {
			writeError(w, r, http.StatusBadRequest, "invalid_parameter",
				"tailLines must be a non-negative integer")
			return
		}
		if tl > 0 {
			opts.TailLines = &tl
		}
	} else {
		// Default tail lines to 500 to avoid fetching unbounded logs.
		defaultTail := int64(500)
		opts.TailLines = &defaultTail
	}
	if r.URL.Query().Get("previous") == "true" {
		opts.Previous = true
	}
	if r.URL.Query().Get("timestamps") == "true" {
		opts.Timestamps = true
	}
	if sinceStr := r.URL.Query().Get("sinceSeconds"); sinceStr != "" {
		ss, err := strconv.ParseInt(sinceStr, 10, 64)
		if err != nil || ss <= 0 {
			writeError(w, r, http.StatusBadRequest, "invalid_parameter",
				"sinceSeconds must be a positive integer")
			return
		}
		opts.SinceSeconds = &ss
	}

	req := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Pods(namespace).GetLogs(podName, opts)
	stream, err := req.Stream(r.Context())
	if err != nil {
		formatResourceError(w, r, err, "pod/log", podName)
		return
	}
	defer stream.Close()

	// Stream log data directly to the response writer using io.Copy to avoid
	// buffering the entire log in memory. A LimitReader caps the output at
	// 10 MB to prevent unbounded reads. This is critical for pods that
	// produce very large log volumes - buffering via io.ReadAll would cause
	// significant memory pressure and potential OOM under concurrent requests.
	const maxLogBytes = 10 * 1024 * 1024 // 10 MB
	// The kubelet's note that the log is gone is no line the container
	// wrote; the answer is an empty log then.
	head := make([]byte, 256)
	n, readErr := io.ReadFull(stream, head)
	head = head[:n]
	gone := (errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF)) && k8s.UnretrievableLogs(string(head))
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if gone {
		return
	}
	_, _ = w.Write(head)

	copied, err := io.Copy(w, io.LimitReader(stream, maxLogBytes-int64(n)))
	copied += int64(n)
	if err != nil {
		// Headers are already sent, so we can only log the error.
		h.logger.Error().Err(err).Str("pod", podName).Str("namespace", namespace).Msg("Error streaming pod logs")
		return
	}
	if copied >= maxLogBytes {
		h.logger.Warn().Str("pod", podName).Str("namespace", namespace).Int64("bytes", copied).Msg("Pod log output truncated at maxLogBytes")
	}
}

// handleListDeployments returns deployments in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/deployments?limit=100&continue=<token>&labelSelector=<sel>
//
// Response: paginated list of deployment objects with replica counts and conditions.
func (h *Handler) handleListDeployments(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "deployments", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().Deployments(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListStatefulSets returns statefulsets in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/statefulsets?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListStatefulSets(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "statefulsets", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().StatefulSets(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListDaemonSets returns daemonsets in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/daemonsets?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListDaemonSets(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "daemonsets", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().DaemonSets(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListCronJobs returns cronjobs in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/cronjobs?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListCronJobs(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "cronjobs", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.BatchV1().CronJobs(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListServices returns services in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/services?limit=100&continue=<token>&labelSelector=<sel>
//
// Response: paginated list of service objects with type, ports, and selector info.
func (h *Handler) handleListServices(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "services", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Services(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListIngresses returns ingresses in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/ingresses?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListIngresses(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "ingresses", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.NetworkingV1().Ingresses(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// checkSecretAccess reports whether the request's user may read secrets
// in namespace.
func (h *Handler) checkSecretAccess(ctx context.Context, namespace string) bool {
	return canI(ctx, "get", "", "secrets", namespace)
}

//
// The helpers below hold what every list handler shares, so each handler is
// a short wrapper that provides only its resource's API call, as a callback.

// resourceListFunc is the callback signature for performing a Kubernetes list API call.
// Both listAllResources and listNamespacedResources delegate the actual typed
// API call to implementations of this type.
//
//	(e.g., context.WithTimeout) if the resource type requires it.
//	and field selector already applied by the helper.
type resourceListFunc func(ctx context.Context, opts metav1.ListOptions) (items interface{}, total int, continueToken string, remainingCount *int64, err error)

// listAllResources is a generic handler for listing Kubernetes resources across
// all namespaces (cluster-wide), with what the handleListAll* functions share:
// user extraction, debug logging and pagination parsing.
func (h *Handler) listAllResources(
	w http.ResponseWriter,
	r *http.Request,
	resourceName string,
	listFunc resourceListFunc,
) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msgf("Listing %s across all namespaces", resourceName)

	pagination := h.parsePagination(r)
	listOpts := metav1.ListOptions{
		Limit:         pagination.Limit,
		Continue:      pagination.Continue,
		LabelSelector: queryParam(r, "labelSelector", ""),
	}
	if fs := queryParam(r, "fieldSelector", ""); fs != "" {
		listOpts.FieldSelector = fs
	}

	if objs, ok := h.listFromCache(r, resourceName, "", pagination); ok {
		writeJSON(w, http.StatusOK, Response{Data: objs, Meta: &ResponseMeta{Total: len(objs)}})
		return
	}
	items, total, continueToken, remainingCount, err := listFunc(r.Context(), listOpts)
	if err != nil {
		formatResourceError(w, r, err, resourceName, "")
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: items,
		Meta: &ResponseMeta{
			Total:              total,
			Continue:           continueToken,
			RemainingItemCount: remainingCount,
		},
	})
}

// namespacedListFunc is the callback signature for performing a namespaced
// Kubernetes list API call. The namespace is provided as the first argument
// so the closure can pass it to the appropriate client method.
type namespacedListFunc func(ns string, ctx context.Context, opts metav1.ListOptions) (items interface{}, total int, continueToken string, remainingCount *int64, err error)

// listNamespacedResources is the namespaced counterpart to listAllResources.
// It handles the same boilerplate but additionally extracts the namespace from
// the URL path variable "namespace" and includes it in log output.
//
// The listFunc callback receives the namespace as its first argument so it can
// be forwarded to the appropriate namespaced Kubernetes API client method.
func (h *Handler) listNamespacedResources(
	w http.ResponseWriter,
	r *http.Request,
	resourceName string,
	listFunc namespacedListFunc,
) {
	namespace := r.PathValue("namespace")
	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Str("namespace", namespace).Msgf("Listing %s", resourceName)

	pagination := h.parsePagination(r)
	listOpts := metav1.ListOptions{
		Limit:         pagination.Limit,
		Continue:      pagination.Continue,
		LabelSelector: queryParam(r, "labelSelector", ""),
	}
	if fs := queryParam(r, "fieldSelector", ""); fs != "" {
		listOpts.FieldSelector = fs
	}

	if objs, ok := h.listFromCache(r, resourceName, namespace, pagination); ok {
		writeJSON(w, http.StatusOK, Response{Data: objs, Meta: &ResponseMeta{Total: len(objs)}})
		return
	}
	if objs, ok, err := h.listShared(r, resourceName, namespace, pagination, listOpts); ok {
		if err != nil {
			formatResourceError(w, r, err, resourceName, "")
			return
		}
		writeJSON(w, http.StatusOK, Response{Data: objs, Meta: &ResponseMeta{Total: len(objs)}})
		return
	}
	items, total, continueToken, remainingCount, err := listFunc(namespace, r.Context(), listOpts)
	if err != nil {
		formatResourceError(w, r, err, resourceName, "")
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: items,
		Meta: &ResponseMeta{
			Total:              total,
			Continue:           continueToken,
			RemainingItemCount: remainingCount,
		},
	})
}

// Cluster-wide list handlers (all namespaces)
// These handlers list resources across ALL namespaces by passing "" as the
// namespace parameter to the Kubernetes API client. This is the standard
// Kubernetes convention for cluster-wide list operations.
//
// Each handler is a thin wrapper around listAllResources, providing only the
// resource-specific Kubernetes API call via a closure.

// handleListAllPods returns pods from ALL namespaces.
func (h *Handler) handleListAllPods(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "pods", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Pods("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllDeployments returns deployments from ALL namespaces.
func (h *Handler) handleListAllDeployments(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "deployments", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().Deployments("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllServices returns services from ALL namespaces.
func (h *Handler) handleListAllServices(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "services", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Services("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllStatefulSets returns statefulsets from ALL namespaces.
func (h *Handler) handleListAllStatefulSets(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "statefulsets", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().StatefulSets("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllDaemonSets returns daemonsets from ALL namespaces.
func (h *Handler) handleListAllDaemonSets(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "daemonsets", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().DaemonSets("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllCronJobs returns cronjobs from ALL namespaces.
func (h *Handler) handleListAllCronJobs(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "cronjobs", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.BatchV1().CronJobs("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllIngresses returns ingresses from ALL namespaces.
func (h *Handler) handleListAllIngresses(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "ingresses", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.NetworkingV1().Ingresses("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListNodes returns all nodes with enriched resource information.
//
// GET /api/v1/nodes?limit=100&continue=<token>&labelSelector=<sel>
//
// Response: paginated list of enriched node summaries with capacity, allocatable,
// status, roles, and conditions.
func (h *Handler) handleListNodes(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msg("Listing nodes")

	pagination := h.parsePagination(r)
	labelSelector := queryParam(r, "labelSelector", "")

	listOpts := metav1.ListOptions{
		Limit:         pagination.Limit,
		Continue:      pagination.Continue,
		LabelSelector: labelSelector,
	}

	if objs, ok := h.listFromCache(r, "nodes", "", pagination); ok {
		writeJSON(w, http.StatusOK, Response{Data: objs, Meta: &ResponseMeta{Total: len(objs)}})
		return
	}
	nodes, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Nodes().List(r.Context(), listOpts)
	if err != nil {
		formatResourceError(w, r, err, "nodes", "")
		return
	}

	for i := range nodes.Items {
		nodes.Items[i].ManagedFields = nil
	}

	meta := &ResponseMeta{
		Total:              len(nodes.Items),
		Continue:           nodes.Continue,
		RemainingItemCount: nodes.RemainingItemCount,
	}

	writeJSON(w, http.StatusOK, Response{Data: ensureSlice(nodes.Items), Meta: meta})
}

// handleGetNode returns detailed information about a specific node.
//
// GET /api/v1/nodes/{node}
//
// Response: the Node object.
func (h *Handler) handleGetNode(w http.ResponseWriter, r *http.Request) {
	nodeName := r.PathValue("node")
	userID, _ := getUserFromContext(r)

	if err := validateResourceName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("node", nodeName).Msg("Getting node details")

	node, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Nodes().Get(r.Context(), nodeName, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	node.ManagedFields = nil
	writeJSON(w, http.StatusOK, Response{Data: node})
}

// handleGetNamespace returns a single namespace.
//
// GET /api/v1/namespaces/{name}
func (h *Handler) handleGetNamespace(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("namespace", name).Msg("Getting namespace")

	ns, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Namespaces().Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "namespace", name)
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: ns})
}

// handleGetPersistentVolume returns a single persistent volume.
//
// GET /api/v1/persistentvolumes/{name}
func (h *Handler) handleGetPersistentVolume(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	userID, _ := getUserFromContext(r)

	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("pv", name).Msg("Getting persistent volume")

	pv, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().PersistentVolumes().Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "persistentvolume", name)
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: pv})
}

// handleGetStorageClass returns a single storage class.
//
// GET /api/v1/storageclasses/{name}
func (h *Handler) handleGetStorageClass(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	userID, _ := getUserFromContext(r)

	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("storageclass", name).Msg("Getting storage class")

	sc, err := h.kubeManager.Request(r.Context()).Clientset.StorageV1().StorageClasses().Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "storageclass", name)
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: sc})
}

// handleGetClusterRole returns a single cluster role.
//
// GET /api/v1/clusterroles/{name}
func (h *Handler) handleGetClusterRole(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	userID, _ := getUserFromContext(r)

	if err := validateObjectName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("clusterrole", name).Msg("Getting cluster role")

	cr, err := h.kubeManager.Request(r.Context()).Clientset.RbacV1().ClusterRoles().Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "clusterrole", name)
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: cr})
}

// handleGetClusterRoleBinding returns a single cluster role binding.
//
// GET /api/v1/clusterrolebindings/{name}
func (h *Handler) handleGetClusterRoleBinding(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	userID, _ := getUserFromContext(r)

	if err := validateObjectName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("clusterrolebinding", name).Msg("Getting cluster role binding")

	crb, err := h.kubeManager.Request(r.Context()).Clientset.RbacV1().ClusterRoleBindings().Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "clusterrolebinding", name)
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: crb})
}

// listShared answers a namespace's typed list asked for in a per-namespace
// request from the list it shares with the requests beside it
// (listFromAPIServer), as the cache would: whole, without managedFields.
// Problems lists the namespace's pods, Deployments and the rest too. ok is
// false when it doesn't apply: a page of a list, Secrets, or a list too
// long to read whole, which the API server is asked for as before.
func (h *Handler) listShared(r *http.Request, resourceName, namespace string, p PaginationParams, opts metav1.ListOptions) (objs []map[string]any, ok bool, err error) {
	if !sharesLists(r.Context()) || p.Limit != 0 || p.Continue != "" || resourceName == "secrets" {
		return nil, false, nil
	}
	res, known := builtinResources[resourceName]
	if !known || !res.namespaced {
		return nil, false, nil
	}
	list, err := listFromAPIServer(r.Context(), h.kubeManager.Request(r.Context()), res.gvr, namespace, metav1.ListOptions{LabelSelector: opts.LabelSelector, FieldSelector: opts.FieldSelector, Limit: objectsPageSize})
	if err != nil {
		return nil, true, err
	}
	if !list.complete {
		return nil, false, nil
	}
	objs = make([]map[string]any, len(list.items))
	for i := range list.items {
		list.items[i].SetManagedFields(nil)
		objs[i] = list.items[i].Object
	}
	return objs, true, nil
}

// listFromCache answers a list request from the informer cache when it
// can: built-in types, no paging, selectors the cache can evaluate, and an
// identity allowed to list the type cluster-wide. Secrets are never
// answered here: /api/v1/objects empties their values.
func (h *Handler) listFromCache(r *http.Request, resourceName, namespace string, p PaginationParams) ([]runtime.Object, bool) {
	if p.Limit != 0 || p.Continue != "" || resourceName == "secrets" {
		return nil, false
	}
	res, ok := builtinResources[resourceName]
	if !ok || !k8s.IsCached(res.gvr) {
		return nil, false
	}
	labelSel, err := labels.Parse(queryParam(r, "labelSelector", ""))
	if err != nil {
		return nil, false // the API server reports the bad selector
	}
	fieldSel, err := fields.ParseSelector(queryParam(r, "fieldSelector", ""))
	if err != nil {
		return nil, false
	}
	objs, ok := h.kubeManager.ListCache().List(r.Context(), h.kubeManager.Request(r.Context()), res.gvr, namespace, labelSel, fieldSel)
	if !ok {
		return nil, false
	}
	return objs, true
}
