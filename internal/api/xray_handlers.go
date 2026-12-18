// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Xray traverses Kubernetes owner references and well-known relationships to
// build a dependency tree for any resource. This helps users answer:
// "What depends on this? What does this depend on?"
//
//
// The tree is built by:
//  1. Fetching the target resource.
//  2. Walking UP via ownerReferences to find parents (ReplicaSet -> Deployment).
//  3. Walking DOWN by listing resources that have ownerReferences to the target.
//  4. Adding well-known relationships: Service -> Pods (via selector), Ingress  ->
//     Service (via backend refs), PVC -> PV (via volumeName).
//
// The relationships are read with internal/graph's helpers, which the map
// (graph_handlers.go) uses too.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"k8s.io/utils/ptr"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/graph"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/podstatus"
)

// XrayHandler groups resource dependency tree endpoints.
type XrayHandler struct {
	kubeManager *k8s.KubeManager
	logger      zerolog.Logger
}

// NewXrayHandler wires up the dependency-tree endpoint.
func NewXrayHandler(km *k8s.KubeManager) *XrayHandler {
	return &XrayHandler{
		kubeManager: km,
		logger:      log.With().Str("component", "api-xray").Logger(),
	}
}

// RegisterRoutes mounts xray routes on the API router.
func (h *XrayHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/xray/namespaces/{namespace}/{resource}/{name}", h.handleNamespacedXray)
	r.HandleFunc("GET /api/v1/xray/{resource}/{name}", h.handleClusterXray)
}

// XrayNode is a node in the dependency tree.
type XrayNode struct {
	Kind string `json:"kind"`
	// Name of the resource.
	Name string `json:"name"`
	// Namespace (empty for cluster-scoped resources).
	Namespace string `json:"namespace,omitempty"`
	// Status is a simplified status: "ok", "warning", "error", "unknown".
	Status string `json:"status"`
	// Relationship describes how this node relates to its parent in the tree.
	Relationship string `json:"relationship"`
	// Children are resources that this resource owns or is related to.
	Children []XrayNode `json:"children,omitempty"`
}

// handleNamespacedXray builds a dependency tree for a namespaced resource.
func (h *XrayHandler) handleNamespacedXray(w http.ResponseWriter, r *http.Request) {
	namespace, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	resource, ok := requirePathVar(w, r, "resource")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}

	clientset := h.kubeManager.Request(r.Context()).Clientset
	tree, err := h.buildTree(r.Context(), clientset, resource, r.URL.Query(), name, namespace)
	if err != nil {
		h.writeError(w, r, err, resource, name)
		return
	}

	writeJSON(w, http.StatusOK, Response{Data: tree})
}

// handleClusterXray builds a dependency tree for a cluster-scoped resource.
func (h *XrayHandler) handleClusterXray(w http.ResponseWriter, r *http.Request) {
	resource, ok := requirePathVar(w, r, "resource")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}

	clientset := h.kubeManager.Request(r.Context()).Clientset
	tree, err := h.buildTree(r.Context(), clientset, resource, r.URL.Query(), name, "")
	if err != nil {
		h.writeError(w, r, err, resource, name)
		return
	}

	writeJSON(w, http.StatusOK, Response{Data: tree})
}

// writeError answers a tree that couldn't be built. Its object's own
// answer comes as other requests give it: 403 for one the user may not
// read, 404 for one that is gone, 502 for a cluster that didn't answer.
func (h *XrayHandler) writeError(w http.ResponseWriter, r *http.Request, err error, resource, name string) {
	var status apierrors.APIStatus
	if errors.As(err, &status) || isNetworkError(err) {
		formatResourceError(w, r, err, resource, name)
		return
	}
	if _, ok := credentialsFailed(err); ok {
		writeNoAnswer(w, r, err)
		return
	}
	h.logger.Error().Err(err).Str("resource", resource).Str("name", name).Msg("Xray tree build failed")
	writeJSON(w, http.StatusInternalServerError, ErrorResponse{
		Error:   "xray_failed",
		Message: "Failed to build dependency tree",
	})
}

// treeGroups are the API groups of the resources buildTree has a tree for.
var treeGroups = map[string]string{
	"pods": "", "pod": "",
	"deployments": "apps", "deployment": "apps",
	"statefulsets": "apps", "statefulset": "apps",
	"daemonsets": "apps", "daemonset": "apps",
	"services": "", "service": "",
	"ingresses": "networking.k8s.io", "ingress": "networking.k8s.io",
	"replicasets": "apps", "replicaset": "apps",
	"persistentvolumeclaims": "", "persistentvolumeclaim": "", "pvc": "",
	"nodes": "", "node": "",
}

// buildTree constructs the dependency tree for a given resource. With a
// group in the query (?group=, "" for the core group), the tree of a
// built-in resource is only for that resource's own group: a custom
// resource of the same plural, such as Knative's services in
// serving.knative.dev, gets itself alone. Without one, the plural decides.
func (h *XrayHandler) buildTree(ctx context.Context, clientset kubernetes.Interface, resource string, query url.Values, name, namespace string) (*XrayNode, error) {
	kind := resourceToKind(resource)

	root := &XrayNode{
		Kind:         kind,
		Name:         name,
		Namespace:    namespace,
		Status:       "ok",
		Relationship: "self",
	}

	plural := strings.ToLower(resource)
	if query.Has("group") {
		if g, ok := treeGroups[plural]; !ok || g != query.Get("group") {
			return root, nil
		}
	}

	switch plural {
	case "pods", "pod":
		return h.buildPodTree(ctx, clientset, root)
	case "deployments", "deployment":
		return h.buildDeploymentTree(ctx, clientset, root)
	case "statefulsets", "statefulset":
		return h.buildStatefulSetTree(ctx, clientset, root)
	case "daemonsets", "daemonset":
		return h.buildDaemonSetTree(ctx, clientset, root)
	case "services", "service":
		return h.buildServiceTree(ctx, clientset, root)
	case "ingresses", "ingress":
		return h.buildIngressTree(ctx, clientset, root)
	case "replicasets", "replicaset":
		return h.buildReplicaSetTree(ctx, clientset, root)
	case "persistentvolumeclaims", "persistentvolumeclaim", "pvc":
		return h.buildPVCTree(ctx, clientset, root)
	case "nodes", "node":
		return h.buildNodeTree(ctx, clientset, root)
	default:
		// For unknown resource types, return just the root with owner references.
		return root, nil
	}
}

// Per-resource tree builders

func (h *XrayHandler) buildPodTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	pod, err := cs.CoreV1().Pods(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get pod: %w", err)
	}

	// Set pod status.
	root.Status = podPhaseToStatus(string(pod.Status.Phase))

	// Walk UP: owner references.
	for _, owner := range pod.OwnerReferences {
		ownerNode := &XrayNode{
			Kind:         owner.Kind,
			Name:         owner.Name,
			Namespace:    root.Namespace,
			Status:       "ok",
			Relationship: "owner",
		}
		// If owned by a ReplicaSet, walk up one more level to Deployment.
		if owner.Kind == "ReplicaSet" {
			rs, err := cs.AppsV1().ReplicaSets(root.Namespace).Get(ctx, owner.Name, metav1.GetOptions{})
			if err == nil {
				for _, rsOwner := range rs.OwnerReferences {
					if rsOwner.Kind == "Deployment" {
						depNode := &XrayNode{
							Kind:         "Deployment",
							Name:         rsOwner.Name,
							Namespace:    root.Namespace,
							Status:       "ok",
							Relationship: "owner",
						}
						depNode.Children = append(depNode.Children, *ownerNode)
						ownerNode = depNode
					}
				}
			}
		}
		// Insert the pod under the owner chain.
		ownerNode.Children = append(ownerNode.Children, *root)
		*root = *ownerNode
	}

	// Walk DOWN: services selecting this pod.
	svcs, err := cs.CoreV1().Services(pod.Namespace).List(ctx, metav1.ListOptions{})
	if err == nil {
		for i := range svcs.Items {
			svc := &svcs.Items[i]
			if podstatus.ServiceSelects(svc.Spec.Selector, pod.Labels) {
				leaf := findLeafByKindName(root, "Pod", pod.Name)
				if leaf != nil {
					leaf.Children = append(leaf.Children, XrayNode{
						Kind:         "Service",
						Name:         svc.Name,
						Namespace:    svc.Namespace,
						Status:       "ok",
						Relationship: "selects-pod",
					})
				}
			}
		}
	}

	// Node assignment.
	if pod.Spec.NodeName != "" {
		leaf := findLeafByKindName(root, "Pod", pod.Name)
		if leaf != nil {
			leaf.Children = append(leaf.Children, XrayNode{
				Kind:         "Node",
				Name:         pod.Spec.NodeName,
				Status:       "ok",
				Relationship: "scheduled-on",
			})
		}
	}

	return root, nil
}

func (h *XrayHandler) buildDeploymentTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	dep, err := cs.AppsV1().Deployments(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get deployment: %w", err)
	}

	if dep.Status.ReadyReplicas < ptr.Deref(dep.Spec.Replicas, 1) {
		root.Status = "warning"
	}

	// Find owned ReplicaSets.
	rsList, err := cs.AppsV1().ReplicaSets(root.Namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		// Show the deployment without its children rather than failing the whole tree.
		h.logger.Warn().Err(err).Str("deployment", root.Name).Msg("Could not list ReplicaSets for xray tree")
		return root, nil //nolint:nilerr // partial tree, logged above
	}
	for i := range rsList.Items {
		rs := &rsList.Items[i]
		if !graph.OwnedBy(rs.OwnerReferences, "Deployment", dep.Name) {
			continue
		}
		replicas := int32(0)
		if rs.Spec.Replicas != nil {
			replicas = *rs.Spec.Replicas
		}
		rsNode := XrayNode{
			Kind:         "ReplicaSet",
			Name:         rs.Name,
			Namespace:    rs.Namespace,
			Status:       "ok",
			Relationship: "owned",
		}
		if replicas == 0 {
			rsNode.Status = "inactive"
		}

		// Find pods owned by this RS.
		pods, _ := cs.CoreV1().Pods(root.Namespace).List(ctx, metav1.ListOptions{})
		if pods != nil {
			for j := range pods.Items {
				pod := &pods.Items[j]
				if graph.OwnedBy(pod.OwnerReferences, "ReplicaSet", rs.Name) {
					rsNode.Children = append(rsNode.Children, XrayNode{
						Kind:         "Pod",
						Name:         pod.Name,
						Namespace:    pod.Namespace,
						Status:       podPhaseToStatus(string(pod.Status.Phase)),
						Relationship: "owned",
					})
				}
			}
		}
		root.Children = append(root.Children, rsNode)
	}

	// Find services selecting this Deployment's pods.
	if len(dep.Spec.Template.Labels) > 0 {
		svcs, _ := cs.CoreV1().Services(root.Namespace).List(ctx, metav1.ListOptions{})
		if svcs != nil {
			for i := range svcs.Items {
				svc := &svcs.Items[i]
				if podstatus.ServiceSelects(svc.Spec.Selector, dep.Spec.Template.Labels) {
					root.Children = append(root.Children, XrayNode{
						Kind:         "Service",
						Name:         svc.Name,
						Namespace:    svc.Namespace,
						Status:       "ok",
						Relationship: "selects",
					})
				}
			}
		}
	}

	// Find HPAs targeting this Deployment.
	hpas, _ := cs.AutoscalingV2().HorizontalPodAutoscalers(root.Namespace).List(ctx, metav1.ListOptions{})
	if hpas != nil {
		for i := range hpas.Items {
			hpa := &hpas.Items[i]
			if hpa.Spec.ScaleTargetRef.Kind == "Deployment" && hpa.Spec.ScaleTargetRef.Name == dep.Name {
				root.Children = append(root.Children, XrayNode{
					Kind:         "HorizontalPodAutoscaler",
					Name:         hpa.Name,
					Namespace:    hpa.Namespace,
					Status:       "ok",
					Relationship: "targets",
				})
			}
		}
	}

	return root, nil
}

func (h *XrayHandler) buildStatefulSetTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	sts, err := cs.AppsV1().StatefulSets(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get statefulset: %w", err)
	}

	replicas := int32(1)
	if sts.Spec.Replicas != nil {
		replicas = *sts.Spec.Replicas
	}
	if sts.Status.ReadyReplicas < replicas {
		root.Status = "warning"
	}

	// Find owned pods.
	pods, _ := cs.CoreV1().Pods(root.Namespace).List(ctx, metav1.ListOptions{})
	if pods != nil {
		for i := range pods.Items {
			pod := &pods.Items[i]
			if graph.OwnedBy(pod.OwnerReferences, "StatefulSet", sts.Name) {
				root.Children = append(root.Children, XrayNode{
					Kind:         "Pod",
					Name:         pod.Name,
					Namespace:    pod.Namespace,
					Status:       podPhaseToStatus(string(pod.Status.Phase)),
					Relationship: "owned",
				})
			}
		}
	}

	// PVCs from volume claim templates: <template>-<statefulset>-<ordinal>
	// for each ordinal it runs, from spec.ordinals.start, listed at once,
	// or got one by one when the user may get claims but not list them.
	claim := func(string) *corev1.PersistentVolumeClaim { return nil }
	if len(sts.Spec.VolumeClaimTemplates) > 0 {
		list, err := cs.CoreV1().PersistentVolumeClaims(root.Namespace).List(ctx, metav1.ListOptions{})
		switch {
		case err == nil:
			claims := make(map[string]*corev1.PersistentVolumeClaim, len(list.Items))
			for i := range list.Items {
				claims[list.Items[i].Name] = &list.Items[i]
			}
			claim = func(name string) *corev1.PersistentVolumeClaim { return claims[name] }
		case apierrors.IsForbidden(err):
			claim = func(name string) *corev1.PersistentVolumeClaim {
				pvc, err := cs.CoreV1().PersistentVolumeClaims(root.Namespace).Get(ctx, name, metav1.GetOptions{})
				if err != nil {
					return nil
				}
				return pvc
			}
		}
	}
	start := int32(0)
	if sts.Spec.Ordinals != nil {
		start = sts.Spec.Ordinals.Start
	}
	for _, vct := range sts.Spec.VolumeClaimTemplates {
		for i := start; i < start+replicas; i++ {
			pvc := claim(fmt.Sprintf("%s-%s-%d", vct.Name, sts.Name, i))
			if pvc == nil {
				continue
			}
			pvcNode := XrayNode{
				Kind:         "PersistentVolumeClaim",
				Name:         pvc.Name,
				Namespace:    pvc.Namespace,
				Status:       pvcPhaseToStatus(string(pvc.Status.Phase)),
				Relationship: "volume-claim",
			}
			if pvc.Spec.VolumeName != "" {
				pvcNode.Children = append(pvcNode.Children, XrayNode{
					Kind:         "PersistentVolume",
					Name:         pvc.Spec.VolumeName,
					Status:       "ok",
					Relationship: "bound-to",
				})
			}
			root.Children = append(root.Children, pvcNode)
		}
	}

	// Services selecting this StatefulSet.
	if len(sts.Spec.Template.Labels) > 0 {
		svcs, _ := cs.CoreV1().Services(root.Namespace).List(ctx, metav1.ListOptions{})
		if svcs != nil {
			for i := range svcs.Items {
				svc := &svcs.Items[i]
				if podstatus.ServiceSelects(svc.Spec.Selector, sts.Spec.Template.Labels) {
					root.Children = append(root.Children, XrayNode{
						Kind:         "Service",
						Name:         svc.Name,
						Namespace:    svc.Namespace,
						Status:       "ok",
						Relationship: "selects",
					})
				}
			}
		}
	}

	return root, nil
}

func (h *XrayHandler) buildDaemonSetTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	ds, err := cs.AppsV1().DaemonSets(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get daemonset: %w", err)
	}

	if ds.Status.NumberUnavailable > 0 {
		root.Status = "warning"
	}

	// Find owned pods.
	pods, _ := cs.CoreV1().Pods(root.Namespace).List(ctx, metav1.ListOptions{})
	if pods != nil {
		for i := range pods.Items {
			pod := &pods.Items[i]
			if graph.OwnedBy(pod.OwnerReferences, "DaemonSet", ds.Name) {
				podNode := XrayNode{
					Kind:         "Pod",
					Name:         pod.Name,
					Namespace:    pod.Namespace,
					Status:       podPhaseToStatus(string(pod.Status.Phase)),
					Relationship: "owned",
				}
				if pod.Spec.NodeName != "" {
					podNode.Children = append(podNode.Children, XrayNode{
						Kind:         "Node",
						Name:         pod.Spec.NodeName,
						Status:       "ok",
						Relationship: "scheduled-on",
					})
				}
				root.Children = append(root.Children, podNode)
			}
		}
	}

	return root, nil
}

func (h *XrayHandler) buildServiceTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	svc, err := cs.CoreV1().Services(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get service: %w", err)
	}

	// Find pods matching selector.
	if len(svc.Spec.Selector) > 0 {
		sel := labels.SelectorFromSet(svc.Spec.Selector)
		pods, _ := cs.CoreV1().Pods(root.Namespace).List(ctx, metav1.ListOptions{
			LabelSelector: sel.String(),
		})
		if pods != nil {
			for i := range pods.Items {
				pod := &pods.Items[i]
				root.Children = append(root.Children, XrayNode{
					Kind:         "Pod",
					Name:         pod.Name,
					Namespace:    pod.Namespace,
					Status:       podPhaseToStatus(string(pod.Status.Phase)),
					Relationship: "selected-by",
				})
			}
		}
	}

	// Endpoints.
	if counts, err := k8s.ServiceEndpointCounts(ctx, cs, root.Namespace, root.Name); err == nil {
		epStatus := "ok"
		if counts.Ready == 0 {
			epStatus = "warning"
		}
		root.Children = append(root.Children, XrayNode{
			Kind:         "Endpoints",
			Name:         root.Name,
			Namespace:    root.Namespace,
			Status:       epStatus,
			Relationship: "endpoints",
		})
	}

	// Find ingresses referencing this service.
	ingresses, _ := cs.NetworkingV1().Ingresses(root.Namespace).List(ctx, metav1.ListOptions{})
	if ingresses != nil {
		for i := range ingresses.Items {
			ing := &ingresses.Items[i]
			if slices.Contains(graph.IngressServices(ing), svc.Name) {
				root.Children = append(root.Children, XrayNode{
					Kind:         "Ingress",
					Name:         ing.Name,
					Namespace:    ing.Namespace,
					Status:       "ok",
					Relationship: "routes-to",
				})
			}
		}
	}

	return root, nil
}

func (h *XrayHandler) buildIngressTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	ing, err := cs.NetworkingV1().Ingresses(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get ingress: %w", err)
	}

	// Referenced services, the default backend's included.
	for _, name := range graph.IngressServices(ing) {
		root.Children = append(root.Children, XrayNode{
			Kind:         "Service",
			Name:         name,
			Namespace:    root.Namespace,
			Status:       "ok",
			Relationship: "backend",
		})
	}

	// TLS secrets.
	for _, name := range graph.IngressTLSSecrets(ing) {
		status := "ok"
		_, err := cs.CoreV1().Secrets(root.Namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			status = "error"
		}
		root.Children = append(root.Children, XrayNode{
			Kind:         "Secret",
			Name:         name,
			Namespace:    root.Namespace,
			Status:       status,
			Relationship: "tls-secret",
		})
	}

	return root, nil
}

func (h *XrayHandler) buildReplicaSetTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	rs, err := cs.AppsV1().ReplicaSets(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get replicaset: %w", err)
	}

	// Walk UP to owning Deployment.
	for _, owner := range rs.OwnerReferences {
		if owner.Kind == "Deployment" {
			depNode := &XrayNode{
				Kind:         "Deployment",
				Name:         owner.Name,
				Namespace:    root.Namespace,
				Status:       "ok",
				Relationship: "owner",
			}
			depNode.Children = append(depNode.Children, *root)
			*root = *depNode
		}
	}

	// Find owned pods.
	rsLeaf := findLeafByKindName(root, "ReplicaSet", rs.Name)
	if rsLeaf == nil {
		rsLeaf = root
	}

	pods, _ := cs.CoreV1().Pods(root.Namespace).List(ctx, metav1.ListOptions{})
	if pods != nil {
		for i := range pods.Items {
			pod := &pods.Items[i]
			if graph.OwnedBy(pod.OwnerReferences, "ReplicaSet", rs.Name) {
				rsLeaf.Children = append(rsLeaf.Children, XrayNode{
					Kind:         "Pod",
					Name:         pod.Name,
					Namespace:    pod.Namespace,
					Status:       podPhaseToStatus(string(pod.Status.Phase)),
					Relationship: "owned",
				})
			}
		}
	}

	return root, nil
}

func (h *XrayHandler) buildPVCTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	pvc, err := cs.CoreV1().PersistentVolumeClaims(root.Namespace).Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get pvc: %w", err)
	}

	root.Status = pvcPhaseToStatus(string(pvc.Status.Phase))

	// Bound PV.
	if pvc.Spec.VolumeName != "" {
		pvStatus := "ok"
		pv, err := cs.CoreV1().PersistentVolumes().Get(ctx, pvc.Spec.VolumeName, metav1.GetOptions{})
		if err == nil {
			pvStatus = pvPhaseToStatus(string(pv.Status.Phase))
		}
		root.Children = append(root.Children, XrayNode{
			Kind:         "PersistentVolume",
			Name:         pvc.Spec.VolumeName,
			Status:       pvStatus,
			Relationship: "bound-to",
		})
	}

	// Find pods using this PVC.
	pods, _ := cs.CoreV1().Pods(root.Namespace).List(ctx, metav1.ListOptions{})
	if pods != nil {
		for i := range pods.Items {
			pod := &pods.Items[i]
			if slices.Contains(graph.SpecRefs(&pod.Spec), graph.SpecRef{Kind: "PersistentVolumeClaim", Name: pvc.Name, Via: graph.ViaVolume}) {
				root.Children = append(root.Children, XrayNode{
					Kind:         "Pod",
					Name:         pod.Name,
					Namespace:    pod.Namespace,
					Status:       podPhaseToStatus(string(pod.Status.Phase)),
					Relationship: "mounts",
				})
			}
		}
	}

	return root, nil
}

func (h *XrayHandler) buildNodeTree(ctx context.Context, cs kubernetes.Interface, root *XrayNode) (*XrayNode, error) {
	node, err := cs.CoreV1().Nodes().Get(ctx, root.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get node: %w", err)
	}

	// Node status.
	for _, cond := range node.Status.Conditions {
		if cond.Type == "Ready" {
			if cond.Status != "True" {
				root.Status = "error"
			}
		}
	}

	// Pods on this node.
	pods, _ := cs.CoreV1().Pods("").List(ctx, metav1.ListOptions{
		FieldSelector: "spec.nodeName=" + root.Name,
	})
	if pods != nil {
		for i := range pods.Items {
			pod := &pods.Items[i]
			root.Children = append(root.Children, XrayNode{
				Kind:         "Pod",
				Name:         pod.Name,
				Namespace:    pod.Namespace,
				Status:       podPhaseToStatus(string(pod.Status.Phase)),
				Relationship: "runs-on",
			})
		}
	}

	return root, nil
}

func resourceToKind(resource string) string {
	kindMap := map[string]string{
		"pods": "Pod", "pod": "Pod",
		"deployments": "Deployment", "deployment": "Deployment",
		"statefulsets": "StatefulSet", "statefulset": "StatefulSet",
		"daemonsets": "DaemonSet", "daemonset": "DaemonSet",
		"services": "Service", "service": "Service",
		"ingresses": "Ingress", "ingress": "Ingress",
		"replicasets": "ReplicaSet", "replicaset": "ReplicaSet",
		"persistentvolumeclaims": "PersistentVolumeClaim", "persistentvolumeclaim": "PersistentVolumeClaim", "pvc": "PersistentVolumeClaim",
		"nodes": "Node", "node": "Node",
		"configmaps": "ConfigMap", "configmap": "ConfigMap",
		"secrets": "Secret", "secret": "Secret",
	}
	if k, ok := kindMap[strings.ToLower(resource)]; ok {
		return k
	}
	// Title case fallback.
	if len(resource) > 0 {
		return strings.ToUpper(resource[:1]) + resource[1:]
	}
	return resource
}

func findLeafByKindName(node *XrayNode, kind, name string) *XrayNode {
	if node.Kind == kind && node.Name == name {
		return node
	}
	for i := range node.Children {
		if found := findLeafByKindName(&node.Children[i], kind, name); found != nil {
			return found
		}
	}
	return nil
}

func podPhaseToStatus(phase string) string {
	switch phase {
	case "Running":
		return "ok"
	case "Succeeded":
		return "ok"
	case "Pending":
		return "warning"
	case "Failed":
		return "error"
	default:
		return "unknown"
	}
}

func pvcPhaseToStatus(phase string) string {
	switch phase {
	case "Bound":
		return "ok"
	case "Pending":
		return "warning"
	default:
		return "error"
	}
}

func pvPhaseToStatus(phase string) string {
	switch phase {
	case "Bound", "Available":
		return "ok"
	case "Released":
		return "warning"
	default:
		return "error"
	}
}
