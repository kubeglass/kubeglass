// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Debug endpoint that creates an ephemeral container on
// an existing pod via the EphemeralContainers subresource (stable since K8s 1.25).
// The frontend can then attach to the debug container via /ws/exec.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
)

// DebugPodRequest is the JSON body for the debug endpoint.
type DebugPodRequest struct {
	// Image is the container image used for the ephemeral debug container.
	// Defaults to "busybox:latest" when empty.
	Image string `json:"image"`

	// Command is the entrypoint for the debug container.
	// Defaults to ["/bin/sh"] when empty.
	Command []string `json:"command"`

	// Target is the name of the container whose process namespace should be
	// shared with the ephemeral container (via TargetContainerName). Optional.
	Target string `json:"target"`
}

// DebugPodResponse is returned when an ephemeral debug container is created.
type DebugPodResponse struct {
	// ContainerName is the generated name of the ephemeral container
	// (e.g. "debugger-a1b2c3d4"). Use this to connect via /ws/exec.
	ContainerName string `json:"containerName"`

	PodName string `json:"podName"`

	Namespace string `json:"namespace"`

	// Image is the container image used for the debug container.
	Image string `json:"image"`

	// ReadsTargetFiles is true when the debug container's shell can read
	// the target's files under /proc/1/root: it runs as root with
	// SYS_PTRACE, or the namespace's admission refused that and it runs as
	// the user and group the pod's spec gives the target.
	ReadsTargetFiles bool `json:"readsTargetFiles"`
}

// handleDebugPod creates an ephemeral container on an existing pod to provide
// an interactive debug shell. The frontend can then connect to this container
// via the /ws/exec endpoint using the returned container name.
//
// POST /api/v1/namespaces/{namespace}/pods/{pod}/debug
//
// This is the API equivalent of `kubectl debug -it <pod> --image=<image>`.
func (h *Handler) handleDebugPod(w http.ResponseWriter, r *http.Request) {
	// Extract and validate path parameters
	ns, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	podName, ok := requirePathVar(w, r, "pod")
	if !ok {
		return
	}

	if err := validateK8sNamespace(ns); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
		return
	}
	if err := validateResourceName(podName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return
	}

	userID, _ := getUserFromContext(r)

	// Read and decode request body
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeReadError, "failed to read request body")
		return
	}

	var req DebugPodRequest
	if len(body) > 0 {
		if err := json.Unmarshal(body, &req); err != nil {
			h.logger.Error().Err(err).Msg("Invalid JSON in debug pod request body")
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody,
				"invalid JSON in request body")
			return
		}
	}

	// Apply defaults
	if req.Image == "" {
		req.Image = "busybox:latest"
	}
	if len(req.Command) == 0 {
		req.Command = []string{"/bin/sh"}
	}

	// Validate image
	if err := validateContainerImage(req.Image); err != nil {
		h.logger.Error().Err(err).Str("image", req.Image).Msg("Invalid container image in debug request")
		writeError(w, r, http.StatusBadRequest, "invalid_image",
			"invalid container image reference")
		return
	}

	// Validate target container name (if provided)
	if req.Target != "" {
		if err := validateResourceName(req.Target); err != nil {
			h.logger.Error().Err(err).Str("target", req.Target).Msg("Invalid target container name in debug request")
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
				"invalid target container name")
			return
		}
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", ns).
		Str("pod", podName).
		Str("image", req.Image).
		Str("target", req.Target).
		Msg("Creating ephemeral debug container")

	// Adding a debug container is an exec-level permission, so it runs as
	// the user.
	clientset := h.kubeManager.Request(r.Context()).Clientset
	ctx := r.Context()

	// Verify the pod exists
	pod, err := clientset.CoreV1().Pods(ns).Get(ctx, podName, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "pod", podName)
		return
	}

	// Generate a random container name
	randomBytes := make([]byte, 4)
	if _, err := rand.Read(randomBytes); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"failed to generate random container name suffix", err.Error())
		return
	}
	containerName := fmt.Sprintf("debugger-%s", hex.EncodeToString(randomBytes))

	// Build the ephemeral container spec
	ec := corev1.EphemeralContainer{
		EphemeralContainerCommon: corev1.EphemeralContainerCommon{
			Name:    containerName,
			Image:   req.Image,
			Command: req.Command,
			Stdin:   true,
			TTY:     true,
		},
	}
	ec.TargetContainerName = req.Target
	contexts := debugSecurityContexts(pod, req.Target)
	for i, sc := range contexts {
		ec.SecurityContext = sc
		err = addEphemeralContainer(ctx, clientset, ns, podName, ec)
		if i == len(contexts)-1 || !refusedByAdmission(err) {
			break
		}
		// The namespace's Pod Security level, or a policy, doesn't allow
		// it: try with less.
		h.logger.Debug().Err(err).Str("pod", podName).Str("namespace", ns).Msg("Debug container refused by admission; trying with fewer privileges")
	}
	if err != nil {
		h.logger.Error().Err(err).
			Str("pod", podName).
			Str("namespace", ns).
			Str("container", containerName).
			Msg("Failed to create ephemeral container")
		formatResourceError(w, r, err, "pod", podName)
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", ns).
		Str("pod", podName).
		Str("container", containerName).
		Str("image", req.Image).
		Msg("Ephemeral debug container created")

	writeJSON(w, http.StatusCreated, Response{
		Data: DebugPodResponse{
			ContainerName:    containerName,
			PodName:          podName,
			Namespace:        ns,
			Image:            req.Image,
			ReadsTargetFiles: debuggerReadsTargetFiles(pod, ec),
		},
	})
}

// debugSecurityContexts are what a debug container asks for, most first;
// each one the namespace's admission refuses gives way to the next. With a
// target, its shell reads the target's files under /proc/1/root, which the
// kernel allows to a process of the target's user and group, or to one
// with CAP_SYS_PTRACE. A pod-level runAsUser (65532 in distroless images)
// applies to the debug container too and keeps it from using the
// capability, so it first asks to run as root with SYS_PTRACE (Pod
// Security "privileged"), then for SYS_PTRACE only as kubectl debug's
// general profile does (for policies that refuse root), then for nothing
// ("baseline"). Without a target it needs nothing more than the defaults.
// Last comes what "restricted" allows.
func debugSecurityContexts(pod *corev1.Pod, target string) []*corev1.SecurityContext {
	restricted := restrictedDebugContext(pod, target)
	if target == "" {
		return []*corev1.SecurityContext{nil, restricted}
	}
	root, nonRoot := int64(0), false
	ptrace := &corev1.Capabilities{Add: []corev1.Capability{"SYS_PTRACE"}}
	return []*corev1.SecurityContext{
		{RunAsUser: &root, RunAsNonRoot: &nonRoot, Capabilities: ptrace},
		{Capabilities: ptrace},
		nil,
		restricted,
	}
}

// nonRootDebugUser is the user and group a debug container runs as under
// Pod Security restricted when the pod's spec names no user: the nonroot
// user of distroless and Chainguard images. busybox, the default image,
// runs as root, which runAsNonRoot would keep from starting.
const nonRootDebugUser = 65532

// restrictedDebugContext is what Pod Security restricted allows a debug
// container, as kubectl debug's restricted profile asks for it: no
// privilege escalation, no capabilities, the runtime's seccomp profile and
// a user other than root. That is the target's user and group when the
// pod's spec names them, so that its shell can still read the target's
// files, and otherwise nonRootDebugUser. A group the spec doesn't name
// comes from the image, as the target's does.
func restrictedDebugContext(pod *corev1.Pod, target string) *corev1.SecurityContext {
	uid, gid := runsAs(pod, containerSecurityContext(pod, target))
	if uid == nil || *uid == 0 {
		nonRoot := int64(nonRootDebugUser)
		uid = &nonRoot
		if gid == nil {
			gid = &nonRoot
		}
	}
	no, yes := false, true
	return &corev1.SecurityContext{
		AllowPrivilegeEscalation: &no,
		Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
		RunAsNonRoot:             &yes,
		RunAsUser:                uid,
		RunAsGroup:               gid,
		SeccompProfile:           &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
}

// containerSecurityContext is the security context of the pod's container
// named name, or nil.
func containerSecurityContext(pod *corev1.Pod, name string) *corev1.SecurityContext {
	if pod == nil || name == "" {
		return nil
	}
	for _, list := range [][]corev1.Container{pod.Spec.Containers, pod.Spec.InitContainers} {
		for i := range list {
			if list[i].Name == name {
				return list[i].SecurityContext
			}
		}
	}
	return nil
}

// runsAs is the user and group the pod's spec gives a container with
// security context sc: its own, else the pod's; nil where neither names
// one (the image decides).
func runsAs(pod *corev1.Pod, sc *corev1.SecurityContext) (uid, gid *int64) {
	if sc != nil {
		uid, gid = sc.RunAsUser, sc.RunAsGroup
	}
	if pod != nil && pod.Spec.SecurityContext != nil {
		if uid == nil {
			uid = pod.Spec.SecurityContext.RunAsUser
		}
		if gid == nil {
			gid = pod.Spec.SecurityContext.RunAsGroup
		}
	}
	return uid, gid
}

// debuggerReadsTargetFiles reports whether debug container ec's shell can
// read its target's files under /proc/1/root: as root with SYS_PTRACE, or
// as the target's own user and group, both named in the pod's spec. Root
// without the capability isn't enough, since a target running as root may
// have capabilities the debug container lacks; a user other than root has
// none after exec.
func debuggerReadsTargetFiles(pod *corev1.Pod, ec corev1.EphemeralContainer) bool {
	if ec.TargetContainerName == "" {
		return false
	}
	uid, gid := runsAs(pod, ec.SecurityContext)
	if sc := ec.SecurityContext; sc != nil && sc.Capabilities != nil && slices.Contains(sc.Capabilities.Add, "SYS_PTRACE") && uid != nil && *uid == 0 {
		return true
	}
	tuid, tgid := runsAs(pod, containerSecurityContext(pod, ec.TargetContainerName))
	return uid != nil && gid != nil && tuid != nil && tgid != nil && *uid != 0 && *uid == *tuid && *gid == *tgid
}

// addEphemeralContainer adds ec to the pod as kubectl debug does: a strategic
// merge patch of the ephemeralcontainers subresource, which merges the list
// by name. RBAC grants it as patch on pods/ephemeralcontainers, the verb
// kubectl debug needs and the one the UI checks (pod:debug); an update of
// the subresource would need update as well.
func addEphemeralContainer(ctx context.Context, clientset kubernetes.Interface, ns, pod string, ec corev1.EphemeralContainer) error {
	patch, err := json.Marshal(map[string]any{"spec": map[string]any{"ephemeralContainers": []corev1.EphemeralContainer{ec}}})
	if err != nil {
		return fmt.Errorf("debug container patch: %w", err)
	}
	_, err = clientset.CoreV1().Pods(ns).Patch(ctx, pod, types.StrategicMergePatchType, patch, metav1.PatchOptions{}, "ephemeralcontainers")
	return err
}

// refusedByAdmission reports whether the API server refused a change for
// the namespace's Pod Security level (pod-security.kubernetes.io/enforce),
// a ValidatingAdmissionPolicy or an admission webhook (Kyverno,
// Gatekeeper), rather than for RBAC or a bad request.
func refusedByAdmission(err error) bool {
	_, ok := admissionRefusalOf(err)
	return ok
}
