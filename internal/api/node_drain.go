// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Node drain works like kubectl drain: cordon the node, then evict its pods
// through the Eviction API so PodDisruptionBudgets apply, retrying evictions
// a budget blocks until the drain times out.

const (
	drainTimeout = 10 * time.Minute
	// evictionRetry is how often a blocked eviction is tried again.
	evictionRetry = 5 * time.Second
	// finishedDrainTTL is how long the result of a drain stays readable.
	finishedDrainTTL = 15 * time.Minute
)

// DrainNodeRequest is the JSON body for the drain operation. Without a body
// the defaults match kubectl drain --ignore-daemonsets --delete-emptydir-data.
type DrainNodeRequest struct {
	// GracePeriodSeconds is the grace period for pod termination. 0 (the
	// default) uses each pod's own terminationGracePeriodSeconds, as
	// kubectl drain's default --grace-period=-1 does.
	GracePeriodSeconds int64 `json:"gracePeriodSeconds,omitempty"`

	// IgnoreDaemonSets leaves DaemonSet pods on the node. Without it, a
	// node with DaemonSet pods can't be drained.
	IgnoreDaemonSets bool `json:"ignoreDaemonSets,omitempty"`

	// DeleteEmptyDirData allows evicting pods whose emptyDir data is lost.
	DeleteEmptyDirData bool `json:"deleteEmptyDirData,omitempty"`

	// Force also evicts pods that no controller will recreate.
	Force bool `json:"force,omitempty"`
}

// Drain pod states.
const (
	drainPodPending  = "pending"
	drainPodEvicting = "evicting" // eviction accepted; waiting for the pod to go
	drainPodBlocked  = "blocked"  // a PodDisruptionBudget refused; retrying
	drainPodEvicted  = "evicted"
	drainPodFailed   = "failed"
)

// DrainPod is one pod's progress in a drain.
type DrainPod struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	State     string `json:"state"`
	Message   string `json:"message,omitempty"`
}

// DrainStatus is the body of GET /api/v1/nodes/{node}/drain.
type DrainStatus struct {
	Node string `json:"node"`
	// State is "running", "done", "failed" or "canceled".
	State      string     `json:"state"`
	StartedAt  time.Time  `json:"startedAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	Message    string     `json:"message,omitempty"`
	Pods       []DrainPod `json:"pods"`
}

// drainOp is a running or recently finished drain.
type drainOp struct {
	cancel context.CancelFunc
	// owner is the signed-in user who started it. Only they, and KubeGlass
	// admins, see and stop it.
	owner string

	mu       sync.Mutex
	status   DrainStatus
	canceled bool
}

func (d *drainOp) snapshot() DrainStatus {
	d.mu.Lock()
	defer d.mu.Unlock()
	s := d.status
	s.Pods = append([]DrainPod(nil), d.status.Pods...)
	return s
}

func (d *drainOp) running() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.status.State == "running"
}

func (d *drainOp) setPod(i int, state, message string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.status.Pods[i].State = state
	d.status.Pods[i].Message = message
}

func (d *drainOp) finish() {
	d.mu.Lock()
	defer d.mu.Unlock()
	now := time.Now()
	d.status.FinishedAt = &now
	left := 0
	for _, p := range d.status.Pods {
		if p.State != drainPodEvicted {
			left++
		}
	}
	switch {
	case d.canceled:
		d.status.State = "canceled"
	case left == 0:
		d.status.State = "done"
	default:
		d.status.State = "failed"
		d.status.Message = fmt.Sprintf("%d of %d pods are still on the node", left, len(d.status.Pods))
	}
}

// drainablePods picks the pods a drain evicts. It returns an error naming
// the pods that stop the drain, as kubectl drain does, when they need an
// option the request didn't set.
func drainablePods(pods []corev1.Pod, req DrainNodeRequest) ([]*corev1.Pod, error) {
	var evict []*corev1.Pod
	var daemonSet, unmanaged, localData []string
	for i := range pods {
		pod := &pods[i]
		if _, mirror := pod.Annotations[corev1.MirrorPodAnnotationKey]; mirror {
			continue // static pods belong to the kubelet
		}
		if pod.DeletionTimestamp != nil {
			continue
		}
		finished := pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
		if isDaemonSetPod(pod) {
			if !req.IgnoreDaemonSets {
				daemonSet = append(daemonSet, pod.Namespace+"/"+pod.Name)
			}
			continue
		}
		if !finished && metav1.GetControllerOf(pod) == nil && !req.Force {
			unmanaged = append(unmanaged, pod.Namespace+"/"+pod.Name)
			continue
		}
		if !finished && hasEmptyDir(pod) && !req.DeleteEmptyDirData {
			localData = append(localData, pod.Namespace+"/"+pod.Name)
			continue
		}
		evict = append(evict, pod)
	}
	var problems []string
	if len(daemonSet) > 0 {
		problems = append(problems, "DaemonSet pods ("+listSome(daemonSet)+") need ignoreDaemonSets")
	}
	if len(unmanaged) > 0 {
		problems = append(problems, "pods without a controller ("+listSome(unmanaged)+") would not come back; they need force")
	}
	if len(localData) > 0 {
		problems = append(problems, "pods with emptyDir data ("+listSome(localData)+") would lose it; they need deleteEmptyDirData")
	}
	if len(problems) > 0 {
		return nil, errors.New("can't drain: " + strings.Join(problems, "; "))
	}
	return evict, nil
}

func hasEmptyDir(pod *corev1.Pod) bool {
	for _, v := range pod.Spec.Volumes {
		if v.EmptyDir != nil {
			return true
		}
	}
	return false
}

func listSome(names []string) string {
	if len(names) <= 3 {
		return strings.Join(names, ", ")
	}
	return fmt.Sprintf("%s and %d more", strings.Join(names[:3], ", "), len(names)-3)
}

// isDaemonSetPod checks if a pod is managed by a DaemonSet.
func isDaemonSetPod(pod *corev1.Pod) bool {
	for _, ref := range pod.OwnerReferences {
		if ref.Kind == "DaemonSet" {
			return true
		}
	}
	return false
}

// drainKey is a drain's key in activeDrains: the cluster the request is
// for and the node, so same-named nodes of two clusters (or of two
// sessions on different clusters) never share a drain.
func (h *Handler) drainKey(r *http.Request, node string) string {
	return h.kubeManager.Request(r.Context()).Context + "\x00" + node
}

// seenDrain is the drain of node the request's user may see: their own, or
// anyone's for a KubeGlass admin.
func (h *Handler) seenDrain(r *http.Request, node string) (*drainOp, bool) {
	v, ok := h.activeDrains.Load(h.drainKey(r, node))
	if !ok {
		return nil, false
	}
	op := v.(*drainOp)
	if user, groups := getUserFromContext(r); op.owner != user && (h.config == nil || !h.config.IsAdmin(user, groups)) {
		return nil, false
	}
	return op, true
}

// handleDrainNode cordons a node and evicts its pods in the background.
//
//	POST /api/v1/nodes/{node}/drain   body: DrainNodeRequest (optional)
//
// It answers 202 with the DrainStatus once the node is cordoned; follow the
// progress with GET on the same path. Pods that a drain can't move without an
// option (see DrainNodeRequest) make it fail with 409 before anything changes.
func (h *Handler) handleDrainNode(w http.ResponseWriter, r *http.Request) {
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}
	req := DrainNodeRequest{IgnoreDaemonSets: true, DeleteEmptyDirData: true}
	if r.ContentLength > 0 {
		req = DrainNodeRequest{}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
			writeError(w, r, http.StatusBadRequest, "invalid_body", "malformed drain options")
			return
		}
	}
	key := h.drainKey(r, nodeName)
	if v, ok := h.activeDrains.Load(key); ok && v.(*drainOp).running() {
		writeError(w, r, http.StatusConflict, ErrCodeDrainInProgress, fmt.Sprintf("a drain of node %q is already running", nodeName))
		return
	}

	clientset := h.kubeManager.Request(r.Context()).Clientset
	pods, err := clientset.CoreV1().Pods("").List(r.Context(), metav1.ListOptions{FieldSelector: "spec.nodeName=" + nodeName})
	if err != nil {
		formatResourceError(w, r, err, "pods", "")
		return
	}
	evict, err := drainablePods(pods.Items, req)
	if err != nil {
		writeError(w, r, http.StatusConflict, "drain_blocked", err.Error())
		return
	}
	if _, err := clientset.CoreV1().Nodes().Patch(r.Context(), nodeName, types.StrategicMergePatchType,
		[]byte(`{"spec":{"unschedulable":true}}`), metav1.PatchOptions{}); err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	userID, _ := getUserFromContext(r)
	ctx, cancel := context.WithTimeout(context.Background(), drainTimeout)
	op := &drainOp{cancel: cancel, owner: userID, status: DrainStatus{Node: nodeName, State: "running", StartedAt: time.Now(), Pods: make([]DrainPod, len(evict))}}
	for i, pod := range evict {
		op.status.Pods[i] = DrainPod{Namespace: pod.Namespace, Name: pod.Name, State: drainPodPending}
	}
	if prev, loaded := h.activeDrains.Swap(key, op); loaded && prev.(*drainOp).running() {
		// Another request started a drain between the check and here.
		h.activeDrains.Swap(key, prev)
		cancel()
		writeError(w, r, http.StatusConflict, ErrCodeDrainInProgress, fmt.Sprintf("a drain of node %q is already running", nodeName))
		return
	}

	h.logger.Info().Str("user", userID).Str("node", nodeName).Int("pods", len(evict)).Msg("Draining node")
	h.auditLog(r, "drain", "nodes", "", nodeName, "started")

	h.drainWg.Add(1)
	util.SafeGoNamed("node-drain", func() {
		defer h.drainWg.Done()
		defer cancel()
		util.SafeGoNamed("node-drain-stop", func() {
			select {
			case <-h.stopCh:
				cancel()
			case <-ctx.Done():
			}
		})
		var wg sync.WaitGroup
		for i, pod := range evict {
			wg.Go(func() { evictForDrain(ctx, clientset, op, i, pod, req.GracePeriodSeconds) })
		}
		wg.Wait()
		op.finish()
		s := op.snapshot()
		h.logger.Info().Str("node", nodeName).Str("state", s.State).Msg("Node drain finished")
		time.AfterFunc(finishedDrainTTL, func() { h.activeDrains.CompareAndDelete(key, op) })
	})

	writeJSON(w, http.StatusAccepted, Response{Data: op.snapshot()})
}

// evictForDrain evicts one pod and waits until it is gone, retrying while a
// PodDisruptionBudget blocks the eviction.
func evictForDrain(ctx context.Context, cs kubernetes.Interface, op *drainOp, i int, pod *corev1.Pod, grace int64) {
	eviction := &policyv1.Eviction{ObjectMeta: metav1.ObjectMeta{Name: pod.Name, Namespace: pod.Namespace}}
	if grace > 0 {
		eviction.DeleteOptions = &metav1.DeleteOptions{GracePeriodSeconds: &grace}
	}
	for {
		err := cs.CoreV1().Pods(pod.Namespace).EvictV1(ctx, eviction)
		switch {
		case err == nil:
			op.setPod(i, drainPodEvicting, "")
			waitForPodGone(ctx, cs, op, i, pod)
			return
		case apierrors.IsNotFound(err):
			op.setPod(i, drainPodEvicted, "")
			return
		case apierrors.IsTooManyRequests(err):
			op.setPod(i, drainPodBlocked, err.Error())
		default:
			op.setPod(i, drainPodFailed, err.Error())
			return
		}
		select {
		case <-ctx.Done():
			return // stays "blocked" with the budget's message
		case <-time.After(evictionRetry):
		}
	}
}

func waitForPodGone(ctx context.Context, cs kubernetes.Interface, op *drainOp, i int, pod *corev1.Pod) {
	for {
		got, err := cs.CoreV1().Pods(pod.Namespace).Get(ctx, pod.Name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) || (err == nil && got.UID != pod.UID) {
			op.setPod(i, drainPodEvicted, "")
			return
		}
		select {
		case <-ctx.Done():
			op.setPod(i, drainPodFailed, "the pod was still terminating when the drain stopped")
			return
		case <-time.After(time.Second):
		}
	}
}

// handleGetDrain reports a node's current or last drain.
//
//	GET /api/v1/nodes/{node}/drain
func (h *Handler) handleGetDrain(w http.ResponseWriter, r *http.Request) {
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}
	op, ok := h.seenDrain(r, nodeName)
	if !ok {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, "no drain of this node in the last 15 minutes")
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: op.snapshot()})
}

// handleCancelDrain stops a running drain. Pods already evicted stay
// evicted and the node stays cordoned.
//
//	DELETE /api/v1/nodes/{node}/drain
func (h *Handler) handleCancelDrain(w http.ResponseWriter, r *http.Request) {
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}
	op, ok := h.seenDrain(r, nodeName)
	if !ok || !op.running() {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, "no drain of this node is running")
		return
	}
	op.mu.Lock()
	op.canceled = true
	op.mu.Unlock()
	op.cancel()

	userID, _ := getUserFromContext(r)
	h.logger.Info().Str("user", userID).Str("node", nodeName).Msg("Drain canceled")
	writeJSON(w, http.StatusOK, Response{Data: op.snapshot()})
}
