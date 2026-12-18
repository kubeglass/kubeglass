// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"

	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ErrCodeEvictionBlocked is the error code when a PodDisruptionBudget
// refuses an eviction.
const ErrCodeEvictionBlocked = "eviction_blocked"

// handleEvictPod evicts a pod through the Eviction API, as kubectl drain
// does for each pod, so PodDisruptionBudgets apply. A budget that refuses
// answers 429 with the API server's reason.
//
//	POST /api/v1/namespaces/{namespace}/pods/{pod}/eviction
func (h *Handler) handleEvictPod(w http.ResponseWriter, r *http.Request) {
	ns, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "pod")
	if !ok {
		return
	}
	if err := validateK8sNamespace(ns); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
		return
	}
	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return
	}

	eviction := &policyv1.Eviction{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns}}
	err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Pods(ns).EvictV1(r.Context(), eviction)
	switch {
	case err == nil:
		h.auditLog(r, "evict", "pods", ns, name, "success")
		writeJSON(w, http.StatusAccepted, Response{Data: map[string]string{"namespace": ns, "name": name}})
	case apierrors.IsTooManyRequests(err):
		h.auditLog(r, "evict", "pods", ns, name, "blocked")
		writeError(w, r, http.StatusTooManyRequests, ErrCodeEvictionBlocked, err.Error())
	default:
		h.auditLog(r, "evict", "pods", ns, name, "failed")
		formatResourceError(w, r, err, "pod", name)
	}
}
