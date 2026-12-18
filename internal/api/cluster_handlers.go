// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Cluster-related HTTP handlers: connect, disconnect, health-check, CRUD.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
)

// handleGetClusterInfo returns complete cluster information including
// provider detection, capabilities, version, and resource counts.
//
// GET /api/v1/cluster/info
//
// This endpoint is critical for multi-distribution support. The frontend uses
// it to adapt the UI based on the cluster provider and capabilities.
func (h *Handler) handleGetClusterInfo(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msg("Getting cluster info")

	if pd := h.detectorFor(r.Context()); pd != nil {
		info := pd.Info()
		if info != nil {
			// Inject server-side feature flags that depend on runtime config,
			// not cluster capabilities. These are resolved per-request to
			// reflect live config changes (e.g. env var toggled at runtime).
			// A copy: the detector's info is shared by every request.
			answer := *info
			answer.LocalShellEnabled, answer.LocalShellOff = h.localShell()
			answer.MCPHTTP, answer.MCPHTTPOff = h.mcpHTTP()
			answer.IsInCluster = h.kubeManager.IsInCluster()
			writeJSON(w, http.StatusOK, Response{Data: &answer})
			return
		}
	}

	// Fallback: build basic cluster info from available data.
	sv, err := h.kubeManager.Request(r.Context()).Clientset.Discovery().ServerVersion()
	if err != nil {
		writeError(w, r, http.StatusBadGateway, "api_unreachable",
			"failed to query Kubernetes API server version")
		return
	}

	localShell, localShellOff := h.localShell()
	mcpHTTP, mcpHTTPOff := h.mcpHTTP()
	info := map[string]any{
		"provider":            "kubernetes",
		"providerDisplayName": "Kubernetes",
		"kubernetesVersion":   sv.GitVersion,
		"platform":            sv.Platform,
		"gitVersion":          sv.GitVersion,
		"currentContext":      h.kubeManager.Request(r.Context()).Context,
		"isInCluster":         h.kubeManager.IsInCluster(),
		"localShellEnabled":   localShell,
		"localShellOff":       localShellOff,
		"mcpHttp":             mcpHTTP,
	}
	if mcpHTTPOff != "" {
		info["mcpHttpOff"] = mcpHTTPOff
	}

	writeJSON(w, http.StatusOK, Response{Data: info})
}

// clusterReachTimeout is how long the reach check waits for the API
// server: less than the browser's own wait, so it answers either way.
const clusterReachTimeout = 6 * time.Second

// ClusterReach is what GET /api/v1/cluster/reach answers.
type ClusterReach struct {
	// Reachable is false when the API server didn't answer: no
	// connection, or no answer in time. Any answer, a refusal too, is one.
	Reachable bool `json:"reachable"`
	// Version is the API server's, when it said.
	Version string `json:"version,omitempty"`
	// Why is why it isn't reachable: no answer, too slow, a credential
	// plugin or certificate KubeGlass can't use (Unreached); or, for one
	// that is, why it refused: the credentials, expired ones, the user.
	Why *Unreached `json:"why,omitempty"`
}

// handleClusterReach says whether the request's cluster answers, from its
// /version, which every user may read (system:public-info-viewer): a user
// limited to one namespace isn't refused, as a list would refuse them. It
// answers 200 either way, so the browser's connection check, which asks
// every few seconds, logs no error for a cluster that is down.
//
// GET /api/v1/cluster/reach
func (h *Handler) handleClusterReach(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), clusterReachTimeout)
	defer cancel()
	out := ClusterReach{}
	body, why, err := probeCluster(ctx, h.kubeManager, h.kubeManager.Request(r.Context()), "/version", clusterReachTimeout)
	var status apierrors.APIStatus
	switch {
	case err == nil:
		out.Reachable = true
		var v struct {
			GitVersion string `json:"gitVersion"`
		}
		if json.Unmarshal(body, &v) == nil {
			out.Version = v.GitVersion
		}
	case errors.As(err, &status) && status.Status().Code != 0:
		// It answered, if only to refuse: the pages stay, and say why.
		out.Reachable = true
		if why.Refusal() {
			out.Why = &why
		}
	default:
		out.Why = &why
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, Response{Data: out})
}

// API Discovery endpoints - resources and groups

// handleListAPIResources returns all discovered API resources.
func (h *Handler) handleListAPIResources(w http.ResponseWriter, r *http.Request) {
	if h.discovery == nil {
		writeJSON(w, http.StatusOK, Response{Data: []any{}})
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: requestDiscovery(r.Context(), h.kubeManager, h.discovery).Resources()})
}

// handleListAPIGroups returns all discovered API groups.
func (h *Handler) handleListAPIGroups(w http.ResponseWriter, r *http.Request) {
	if h.discovery == nil {
		writeJSON(w, http.StatusOK, Response{Data: []any{}})
		return
	}
	groups := requestDiscovery(r.Context(), h.kubeManager, h.discovery).Groups()
	// Attach resources to each group for the CRD browser
	resources := requestDiscovery(r.Context(), h.kubeManager, h.discovery).Resources()
	type GroupWithResources struct {
		Name             string   `json:"name"`
		PreferredVersion string   `json:"preferredVersion"`
		Versions         []string `json:"versions"`
		Resources        []any    `json:"resources"`
	}
	result := make([]GroupWithResources, 0, len(groups))
	for _, g := range groups {
		gwr := GroupWithResources{
			Name:             g.Name,
			PreferredVersion: g.PreferredVersion,
			Versions:         g.Versions,
			Resources:        make([]any, 0),
		}
		for _, res := range resources {
			if res.Group == g.Name {
				gwr.Resources = append(gwr.Resources, res)
			}
		}
		result = append(result, gwr)
	}
	writeJSON(w, http.StatusOK, Response{Data: result})
}

// Node Operations - cordon, uncordon, drain

// handleCordonNode marks a node as unschedulable (cordon).
//
// POST /api/v1/nodes/{node}/cordon
//
// This is equivalent to `kubectl cordon <node>`.
// The operation patches the node's spec.unschedulable field to true.
func (h *Handler) handleCordonNode(w http.ResponseWriter, r *http.Request) {
	h.setNodeSchedulability(w, r, true)
}

// handleUncordonNode marks a node as schedulable (uncordon).
//
// POST /api/v1/nodes/{node}/uncordon
//
// This is equivalent to `kubectl uncordon <node>`.
// The operation patches the node's spec.unschedulable field to false.
func (h *Handler) handleUncordonNode(w http.ResponseWriter, r *http.Request) {
	h.setNodeSchedulability(w, r, false)
}

// setNodeSchedulability is the shared implementation for cordon/uncordon.
// When unschedulable is true the node is cordoned; when false it is uncordoned.
func (h *Handler) setNodeSchedulability(w http.ResponseWriter, r *http.Request, unschedulable bool) {
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	action := "cordoning"
	if !unschedulable {
		action = "uncordoning"
	}

	h.logger.Info().
		Str("user", userID).
		Str("node", nodeName).
		Str("action", action).
		Msg("Node operation")

	// Use impersonated client so the mutation respects the user's RBAC permissions.
	clientset := h.kubeManager.Request(r.Context()).Clientset

	// Patch the node's spec.unschedulable field.
	patch := fmt.Sprintf(`{"spec":{"unschedulable":%t}}`, unschedulable)
	_, err := clientset.CoreV1().Nodes().Patch(
		r.Context(),
		nodeName,
		types.StrategicMergePatchType,
		[]byte(patch),
		metav1.PatchOptions{},
	)
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"status":  action,
			"message": fmt.Sprintf("Node %s %s successfully", nodeName, action),
		},
	})
}

// int64Ptr returns a pointer to the given int64 value. This is a convenience
// helper for Kubernetes API structs that require *int64 fields.
func int64Ptr(i int64) *int64 {
	return &i
}

// handleListReplicaSets returns replicasets in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/replicasets?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListReplicaSets(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "replicasets", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().ReplicaSets(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllReplicaSets returns replicasets from ALL namespaces.
func (h *Handler) handleListAllReplicaSets(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "replicasets", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.AppsV1().ReplicaSets("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListHPAs returns horizontal pod autoscalers in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/horizontalpodautoscalers?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListHPAs(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "horizontalpodautoscalers", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		hpas, err := h.kubeManager.Request(r.Context()).Clientset.AutoscalingV2().HorizontalPodAutoscalers(ns).List(ctx, opts)
		if err != nil {
			// Fall back to v1 if v2 is not available.
			hpasV1, errV1 := h.kubeManager.Request(r.Context()).Clientset.AutoscalingV1().HorizontalPodAutoscalers(ns).List(ctx, opts)
			if errV1 != nil {
				return nil, 0, "", nil, err
			}
			return ensureSlice(hpasV1.Items), len(hpasV1.Items), hpasV1.Continue, hpasV1.RemainingItemCount, nil
		}
		return ensureSlice(hpas.Items), len(hpas.Items), hpas.Continue, hpas.RemainingItemCount, nil
	})
}

// handleListAllHPAs returns HPAs from ALL namespaces.
func (h *Handler) handleListAllHPAs(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "horizontalpodautoscalers", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		hpas, err := h.kubeManager.Request(r.Context()).Clientset.AutoscalingV2().HorizontalPodAutoscalers("").List(ctx, opts)
		if err != nil {
			// Fall back to v1 if v2 is not available.
			hpasV1, errV1 := h.kubeManager.Request(r.Context()).Clientset.AutoscalingV1().HorizontalPodAutoscalers("").List(ctx, opts)
			if errV1 != nil {
				return nil, 0, "", nil, err
			}
			return ensureSlice(hpasV1.Items), len(hpasV1.Items), hpasV1.Continue, hpasV1.RemainingItemCount, nil
		}
		return ensureSlice(hpas.Items), len(hpas.Items), hpas.Continue, hpas.RemainingItemCount, nil
	})
}

// handleListPDBs returns pod disruption budgets in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/poddisruptionbudgets?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListPDBs(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "poddisruptionbudgets", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.PolicyV1().PodDisruptionBudgets(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllPDBs returns PDBs from ALL namespaces.
func (h *Handler) handleListAllPDBs(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "poddisruptionbudgets", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.PolicyV1().PodDisruptionBudgets("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListLimitRanges returns limit ranges in a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/limitranges?limit=100&continue=<token>&labelSelector=<sel>
func (h *Handler) handleListLimitRanges(w http.ResponseWriter, r *http.Request) {
	h.listNamespacedResources(w, r, "limitranges", func(ns string, ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().LimitRanges(ns).List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// handleListAllLimitRanges returns limit ranges from ALL namespaces.
func (h *Handler) handleListAllLimitRanges(w http.ResponseWriter, r *http.Request) {
	h.listAllResources(w, r, "limitranges", func(ctx context.Context, opts metav1.ListOptions) (interface{}, int, string, *int64, error) {
		ctx, cancel := context.WithTimeout(ctx, h.config.ListAllTimeout)
		defer cancel()
		result, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().LimitRanges("").List(ctx, opts)
		if err != nil {
			return nil, 0, "", nil, err
		}
		return ensureSlice(result.Items), len(result.Items), result.Continue, result.RemainingItemCount, nil
	})
}

// nodeShellNamespace is the default namespace for node shell debug pods;
// node_shell_namespace (KUBEGLASS_NODE_SHELL_NAMESPACE) names another.
const nodeShellNamespace = config.DefaultNodeShellNamespace

// nodeShellDeadline is the longest a node shell pod runs: Kubernetes ends
// it then, whatever its terminals do.
const nodeShellDeadline = 30 * time.Minute

// containerImageRefRegex is a basic validation pattern for container image
// references. It allows registry/image:tag and registry/image@sha256:digest
// forms. This is intentionally permissive - the kubelet performs the
// authoritative image reference validation.
var containerImageRefRegex = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._\-/]*(:[a-zA-Z0-9._\-]+)?(@sha256:[a-f0-9]{64})?$`)

// validateContainerImage checks that an image reference is syntactically
// plausible. Returns an error for clearly invalid references (empty, shell
// metacharacters, etc.).
//
// Note: For maximum security, pin the node-shell image to a digest rather than
// a mutable tag (e.g., "alpine@sha256:abcdef..."). Tags like ":latest" can be
// overwritten in the registry, enabling supply-chain attacks.
func validateContainerImage(image string) error {
	if image == "" {
		return fmt.Errorf("container image must not be empty")
	}
	if len(image) > 255 {
		return fmt.Errorf("container image reference exceeds 255 characters")
	}
	if !containerImageRefRegex.MatchString(image) {
		return fmt.Errorf("container image reference %q is not a valid image reference", image)
	}
	return nil
}

// validateNodeName validates that a node name is a legal Kubernetes node name
// and not a CIDR range or IP range that could indicate parameter injection.
// Kubernetes node names follow DNS subdomain rules or can be IP addresses, but
// should never be CIDR notations (e.g., "10.0.0.0/24").
func validateNodeName(name string) error {
	if err := validateResourceName(name); err != nil {
		return err
	}
	// Reject CIDR notation (e.g., "10.0.0.0/24") which is never a valid node
	// name and could indicate an injection attempt via path params.
	if _, _, err := net.ParseCIDR(name); err == nil {
		return fmt.Errorf("node name %q looks like a CIDR range, not a valid node name", name)
	}
	return nil
}

// NodeShellResponse is returned when a node shell pod is created.
type NodeShellResponse struct {
	PodName       string `json:"podName"`
	Namespace     string `json:"namespace"`
	ContainerName string `json:"containerName"`
}

// handleNodeShell creates a privileged debug pod (hostPID, hostNetwork,
// nsenter) on the node, for a root shell on the host. The frontend connects
// to the pod through the terminal WebSocket.
//
// POST /api/v1/nodes/{node}/shell
//
// It is off unless KUBEGLASS_ENABLE_NODE_SHELL is true, and the user also
// needs RBAC permission to create the pod.
func (h *Handler) handleNodeShell(w http.ResponseWriter, r *http.Request) {
	if !h.config.EnableNodeShell {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"Node shells are turned off. Start KubeGlass with KUBEGLASS_ENABLE_NODE_SHELL=true to allow them.")
		return
	}
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("node", nodeName).
		Msg("Creating node shell debug pod")

	clientset := h.kubeManager.Request(r.Context()).Clientset
	ctx := r.Context()

	// Verify the node exists.
	_, err := clientset.CoreV1().Nodes().Get(ctx, nodeName, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	// Authorization gate: verify the *end user* has nodes/proxy create
	// permission. We use an impersonated clientset so the API server
	// evaluates the user's actual RBAC bindings rather than the KubeGlass
	// service account's permissions.
	// A terminal on the pod is checked the same way (internal/ws).
	if !nodeshell.Allowed(ctx, h.kubeManager.Request(r.Context()).Clientset, nodeshell.OnNode(nodeName)) {
		writeError(w, r, http.StatusForbidden, ErrCodeInsufficientPermissions, "node shell requires nodes/proxy create permission")
		return
	}

	// Generate a short random suffix for the pod name.
	randomBytes := make([]byte, 4)
	if _, err := rand.Read(randomBytes); err != nil {
		writeError(w, r, http.StatusInternalServerError, "internal_error",
			"failed to generate random pod name suffix")
		return
	}
	randomSuffix := hex.EncodeToString(randomBytes)

	// Sanitize the node name for use in pod names (replace dots with dashes).
	sanitizedNode := strings.ReplaceAll(nodeName, ".", "-")
	if len(sanitizedNode) > 40 {
		sanitizedNode = sanitizedNode[:40]
	}

	podName := fmt.Sprintf("%s%s-%s", nodeshell.PodPrefix, sanitizedNode, randomSuffix)
	containerName := "shell"
	ns := h.nodeShellNamespace()

	// Allow the node-shell image to be configured via environment variable.
	nodeShellImage := os.Getenv("KUBEGLASS_NODE_SHELL_IMAGE")
	if nodeShellImage == "" {
		// NOTE: Pin to a digest for production use to prevent supply-chain
		// attacks via tag overwrite. E.g.:
		//   alpine@sha256:<digest>
		nodeShellImage = "alpine:3.19@sha256:c5b1261d6d3e43071626931fc004f70149baeba2c8ec672bd4f27761f8e1ad6b"
	}

	// Validate the image reference to reject clearly invalid values.
	if err := validateContainerImage(nodeShellImage); err != nil {
		h.logger.Error().Err(err).Str("image", nodeShellImage).Msg("Invalid node shell image")
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			"invalid node shell image reference")
		return
	}

	// Ensure the namespace exists (create if missing).
	_, err = clientset.CoreV1().Namespaces().Get(ctx, ns, metav1.GetOptions{})
	if err != nil {
		// Attempt to create the namespace.
		_, createErr := clientset.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: ns},
		}, metav1.CreateOptions{})
		if createErr != nil && !apierrors.IsAlreadyExists(createErr) {
			h.logger.Error().Err(createErr).Str("namespace", ns).Msg("Failed to ensure namespace exists")
			writeError(w, r, http.StatusInternalServerError, "namespace_error",
				fmt.Sprintf("failed to ensure namespace %q exists", ns))
			return
		}
	}

	// Build the privileged debug pod spec.
	privileged := true
	hostPID := true
	hostNetwork := true
	var zero int64

	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      podName,
			Namespace: ns,
			Labels: map[string]string{
				nodeshell.LabelApp:             nodeshell.AppName,
				"app.kubernetes.io/managed-by": "kubeglass",
				nodeshell.LabelNodeShell:       "true",
				nodeshell.LabelInstance:        h.instanceID,
				"kubeglass.io/target-node":     nodeName,
			},
			Annotations: map[string]string{
				"kubeglass.io/created-by": userID,
				"kubeglass.io/purpose":    "node-shell",
				"kubeglass.io/created-at": time.Now().UTC().Format(time.RFC3339),
			},
		},
		Spec: corev1.PodSpec{
			NodeName:      nodeName,
			HostPID:       hostPID,
			HostNetwork:   hostNetwork,
			RestartPolicy: corev1.RestartPolicyNever,
			// Hard TTL: Kubernetes kills the pod after 30 minutes regardless
			// of whether the shell session is still active.
			ActiveDeadlineSeconds:         int64Ptr(int64(nodeShellDeadline.Seconds())),
			TerminationGracePeriodSeconds: &zero,
			Containers: []corev1.Container{
				{
					Name:  containerName,
					Image: nodeShellImage,
					// It only waits: each terminal on it runs
					// nodeshell.Command, a shell on the node.
					Command: []string{"sleep", strconv.Itoa(int(nodeShellDeadline.Seconds()) + 60)},
					SecurityContext: &corev1.SecurityContext{
						Privileged: &privileged,
					},
				},
			},
			// Tolerate all taints so the pod can be scheduled on any node
			// (including control-plane nodes with NoSchedule taints).
			Tolerations: []corev1.Toleration{
				{
					Operator: corev1.TolerationOpExists,
				},
			},
		},
	}

	// Create the debug pod.
	createdPod, err := clientset.CoreV1().Pods(ns).Create(ctx, pod, metav1.CreateOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node-shell-pod", podName)
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("node", nodeName).
		Str("pod", createdPod.Name).
		Str("namespace", ns).
		Msg("Node shell debug pod created")

	// Deleted as the user who made it, a little after its last terminal
	// closes, or when none opened; the deadline is the backstop.
	cluster := h.kubeManager.CurrentContext()
	if c := k8s.ClientsFrom(ctx); c != nil && c.Context != "" {
		cluster = c.Context
	}
	h.nodeShells.Created(nodeshell.Key{Cluster: cluster, Namespace: ns, Name: createdPod.Name}, func(ctx context.Context) error {
		err := clientset.CoreV1().Pods(ns).Delete(ctx, createdPod.Name, metav1.DeleteOptions{})
		if apierrors.IsNotFound(err) {
			return nil
		}
		return err
	})

	writeJSON(w, http.StatusCreated, Response{
		Data: NodeShellResponse{
			PodName:       createdPod.Name,
			Namespace:     ns,
			ContainerName: containerName,
		},
	})
}

// nodeShellNamespace is where node shell pods go.
func (h *Handler) nodeShellNamespace() string {
	if h.config != nil && h.config.NodeShellNamespace != "" {
		return h.config.NodeShellNamespace
	}
	return nodeShellNamespace
}

// leftoverNodeShell reports whether pod is a node shell pod this KubeGlass
// (its instance ID) made before it started this time: named as one,
// labeled as one with this instance's ID, and made before startedAt.
func (h *Handler) leftoverNodeShell(pod *corev1.Pod) bool {
	started := h.startedAt
	if started.IsZero() {
		started = time.Now()
	}
	made, err := time.Parse(time.RFC3339, pod.Annotations["kubeglass.io/created-at"])
	return err == nil && made.Before(started.Truncate(time.Second)) &&
		strings.HasPrefix(pod.Name, nodeshell.PodPrefix) && nodeshell.IsNodeShell(pod.Labels) &&
		pod.Labels[nodeshell.LabelInstance] == h.instanceID
}

// ReconcileOrphanedDebugPods deletes the node shell pods this KubeGlass
// left over from a previous unclean shutdown (leftoverNodeShell), in the
// node shell namespace of the current cluster. Another KubeGlass's, and
// anything else, are left alone. Call once at startup, when node shells
// are on.
func (h *Handler) ReconcileOrphanedDebugPods() {
	if h.instanceID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	clientset := h.kubeManager.Clientset()
	ns := h.nodeShellNamespace()
	list, err := clientset.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{
		LabelSelector: nodeshell.LabelNodeShell + "=true," + nodeshell.LabelInstance + "=" + h.instanceID,
	})
	if err != nil {
		h.logger.Warn().Err(err).Str("namespace", ns).Msg("Failed to list orphaned debug pods during startup reconciliation")
		return
	}
	pods := slices.DeleteFunc(list.Items, func(p corev1.Pod) bool { return !h.leftoverNodeShell(&p) })
	if len(pods) == 0 {
		return
	}

	h.logger.Info().Int("count", len(pods)).Msg("Cleaning up orphaned debug pods from previous shutdown")
	for _, pod := range pods {
		delCtx, delCancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := clientset.CoreV1().Pods(pod.Namespace).Delete(delCtx, pod.Name, metav1.DeleteOptions{}); err != nil {
			h.logger.Warn().Err(err).
				Str("pod", pod.Name).
				Str("namespace", pod.Namespace).
				Msg("Failed to delete orphaned debug pod")
		} else {
			h.logger.Info().
				Str("pod", pod.Name).
				Str("namespace", pod.Namespace).
				Msg("Deleted orphaned debug pod")
		}
		delCancel()
	}
}

// Cluster Health: what the background health check of the cluster
// KubeGlass started on last saw, and the circuit breaker it feeds.

// clusterHealthResponse is the JSON payload for GET /api/v1/cluster/health.
type clusterHealthResponse struct {
	// Healthy is whether the last health check reached the API server.
	Healthy bool `json:"healthy"`
	// Status is "healthy", "degraded" (the last checks failed, too few in
	// a row to open the breaker) or "unreachable" (the breaker is open).
	Status string `json:"status"`
	// State is the breaker's: "closed", or "open" while watches and log
	// streams of the cluster wait for it.
	State               string `json:"state"`
	ConsecutiveFailures int    `json:"consecutiveFailures"`
	// FailingSince is when the failed checks in a row began.
	FailingSince *time.Time `json:"failingSince,omitempty"`
	// LastCheck is when the last check ran; none before the first.
	LastCheck *time.Time `json:"lastCheck,omitempty"`
}

// handleGetClusterHealth reports whether the background health check
// (every 30 seconds by default) reaches the API server of the cluster
// KubeGlass started on, and the circuit breaker's state. One failed check
// shows as degraded; the breaker opens after three in a row.
func (h *Handler) handleGetClusterHealth(w http.ResponseWriter, _ *http.Request) {
	cb := h.kubeManager.CircuitBreaker()

	resp := clusterHealthResponse{
		Healthy:             cb.ConsecutiveFailures() == 0,
		Status:              "healthy",
		State:               "closed",
		ConsecutiveFailures: cb.ConsecutiveFailures(),
	}
	switch {
	case !cb.IsHealthy():
		resp.Status, resp.State = "unreachable", "open"
	case !resp.Healthy:
		resp.Status = "degraded"
	}
	if t := cb.FailingSince(); !t.IsZero() && !resp.Healthy {
		resp.FailingSince = &t
	}
	if t := cb.LastCheck(); !t.IsZero() {
		resp.LastCheck = &t
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	_ = json.NewEncoder(w).Encode(resp) // the client may have gone away
}
