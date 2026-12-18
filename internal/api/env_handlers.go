// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Reads a pod's spec and resolves all env sources (direct values, configMapKeyRef,
// secretKeyRef, fieldRef, resourceFieldRef, envFrom) into a flat list of key=value
// pairs. This saves users from manually cross-referencing YAML to find actual env values.

import (
	"fmt"
	"net/http"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ResolvedEnvVar is a single resolved environment variable.
type ResolvedEnvVar struct {
	Name         string `json:"name"`
	Value        string `json:"value"`
	Source       string `json:"source"`       // "inline", "configmap", "secret", "fieldRef", "resourceFieldRef", "envFrom"
	SourceDetail string `json:"sourceDetail"` // e.g., "configmap/my-config:KEY" or "secret/my-secret:KEY"
	Masked       bool   `json:"masked"`       // true if from a Secret (value masked)
	// Overridden marks a value the container doesn't get: a later envFrom
	// source or an env entry with the same name, OverriddenBy's, replaces it.
	Overridden   bool   `json:"overridden,omitempty"`
	OverriddenBy string `json:"overriddenBy,omitempty"`
	// Unset marks an optional configMapKeyRef or secretKeyRef whose object
	// or key isn't there, which the kubelet skips: it sets nothing.
	Unset bool `json:"unset,omitempty"`
}

// ResolvedEnvResponse is the response for the env resolution endpoint.
type ResolvedEnvResponse struct {
	PodName       string           `json:"podName"`
	ContainerName string           `json:"containerName"`
	Env           []ResolvedEnvVar `json:"env"`
}

// HandlePodEnv returns resolved environment variables for a pod container.
// GET /api/v1/namespaces/{namespace}/pods/{name}/env?container=
func (h *Handler) HandlePodEnv(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	podName := r.PathValue("name")
	containerName := r.URL.Query().Get("container")

	// Validate inputs to prevent log injection and unexpected API server behavior.
	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}
	if err := validateResourceName(podName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	ctx := r.Context()
	clientset := h.kubeManager.Request(r.Context()).Clientset

	// Get the pod
	pod, err := clientset.CoreV1().Pods(namespace).Get(ctx, podName, metav1.GetOptions{})
	if err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("pod", podName).Msg("Failed to get pod for env resolution")
		formatResourceError(w, r, err, "pod", podName)
		return
	}

	// Find the container
	var container *corev1.Container
	allContainers := make([]corev1.Container, 0, len(pod.Spec.Containers)+len(pod.Spec.InitContainers))
	allContainers = append(allContainers, pod.Spec.Containers...)
	allContainers = append(allContainers, pod.Spec.InitContainers...)
	if containerName == "" && len(pod.Spec.Containers) > 0 {
		container = &pod.Spec.Containers[0]
		containerName = container.Name
	} else {
		for i := range allContainers {
			if allContainers[i].Name == containerName {
				container = &allContainers[i]
				break
			}
		}
	}

	if container == nil {
		writeError(w, r, http.StatusBadRequest, "bad_request", "container not found")
		return
	}

	var envVars []ResolvedEnvVar

	// Process envFrom (ConfigMap/Secret references that inject all keys)
	for _, envFrom := range container.EnvFrom {
		prefix := envFrom.Prefix
		if envFrom.ConfigMapRef != nil {
			cm, err := clientset.CoreV1().ConfigMaps(namespace).Get(ctx, envFrom.ConfigMapRef.Name, metav1.GetOptions{})
			if err != nil {
				envVars = append(envVars, ResolvedEnvVar{
					Name:         prefix + "(error)",
					Value:        "failed to resolve configmap: " + envFrom.ConfigMapRef.Name,
					Source:       "envFrom",
					SourceDetail: "configmap/" + envFrom.ConfigMapRef.Name,
				})
				continue
			}
			for k, v := range cm.Data {
				envVars = append(envVars, ResolvedEnvVar{
					Name:         prefix + k,
					Value:        v,
					Source:       "configmap",
					SourceDetail: fmt.Sprintf("configmap/%s:%s", envFrom.ConfigMapRef.Name, k),
				})
			}
		}
		if envFrom.SecretRef != nil {
			sec, err := clientset.CoreV1().Secrets(namespace).Get(ctx, envFrom.SecretRef.Name, metav1.GetOptions{})
			if err != nil {
				envVars = append(envVars, ResolvedEnvVar{
					Name:         prefix + "(error)",
					Value:        "failed to resolve secret: " + envFrom.SecretRef.Name,
					Source:       "envFrom",
					SourceDetail: "secret/" + envFrom.SecretRef.Name,
					Masked:       true,
				})
				continue
			}
			for k := range sec.Data {
				envVars = append(envVars, ResolvedEnvVar{
					Name:         prefix + k,
					Value:        "••••••••",
					Source:       "secret",
					SourceDetail: fmt.Sprintf("secret/%s:%s", envFrom.SecretRef.Name, k),
					Masked:       true,
				})
			}
		}
	}

	// Process individual env vars
	for _, env := range container.Env {
		ev := ResolvedEnvVar{Name: env.Name}

		if env.ValueFrom == nil {
			// Direct inline value
			ev.Value = env.Value
			ev.Source = "inline"
			ev.SourceDetail = "inline"
		} else if env.ValueFrom.ConfigMapKeyRef != nil {
			ref := env.ValueFrom.ConfigMapKeyRef
			ev.Source = "configmap"
			ev.SourceDetail = fmt.Sprintf("configmap/%s:%s", ref.Name, ref.Key)
			optional := ref.Optional != nil && *ref.Optional
			cm, err := clientset.CoreV1().ConfigMaps(namespace).Get(ctx, ref.Name, metav1.GetOptions{})
			switch {
			case optional && apierrors.IsNotFound(err):
				ev.Unset = true
			case err != nil:
				h.logger.Error().Err(err).Str("namespace", namespace).Str("configmap", ref.Name).Str("key", ref.Key).Msg("Failed to resolve configmap key ref")
				ev.Value = "(error: lookup failed)"
			default:
				v, ok := cm.Data[ref.Key]
				ev.Value, ev.Unset = v, optional && !ok
			}
		} else if env.ValueFrom.SecretKeyRef != nil {
			ref := env.ValueFrom.SecretKeyRef
			ev.Source = "secret"
			ev.SourceDetail = fmt.Sprintf("secret/%s:%s", ref.Name, ref.Key)
			ev.Value = "••••••••"
			ev.Masked = true
			if ref.Optional != nil && *ref.Optional {
				// Whether it sets anything takes the Secret; one the user
				// may not read counts as set.
				sec, err := clientset.CoreV1().Secrets(namespace).Get(ctx, ref.Name, metav1.GetOptions{})
				if apierrors.IsNotFound(err) {
					ev.Unset = true
				} else if err == nil {
					_, ok := sec.Data[ref.Key]
					ev.Unset = !ok
				}
			}
		} else if env.ValueFrom.FieldRef != nil {
			ref := env.ValueFrom.FieldRef
			ev.Source = "fieldRef"
			ev.SourceDetail = "fieldRef:" + ref.FieldPath
			ev.Value = resolveFieldRef(pod, ref.FieldPath)
		} else if env.ValueFrom.ResourceFieldRef != nil {
			ref := env.ValueFrom.ResourceFieldRef
			ev.Source = "resourceFieldRef"
			ev.SourceDetail = fmt.Sprintf("resourceFieldRef:%s/%s", ref.ContainerName, ref.Resource)
			ev.Value = "(resource field)"
		}
		if ev.Unset {
			ev.Value, ev.Masked = "", false
		}

		envVars = append(envVars, ev)
	}

	envVars = applyEnvPrecedence(envVars)

	writeJSON(w, http.StatusOK, Response{Data: ResolvedEnvResponse{
		PodName:       podName,
		ContainerName: containerName,
		Env:           envVars,
	}})
}

// applyEnvPrecedence marks the values the container doesn't get and sorts
// the list by name, the value it gets first. envVars are in the order
// Kubernetes applies them: the envFrom sources, then env, a later one with
// a name replacing an earlier (core/v1 Container.EnvFrom). The rows for a
// source that couldn't be read replace nothing.
func applyEnvPrecedence(envVars []ResolvedEnvVar) []ResolvedEnvVar {
	last := make(map[string]int, len(envVars))
	for i, ev := range envVars {
		if envSets(ev) {
			last[ev.Name] = i
		}
	}
	for i := range envVars {
		if winner, ok := last[envVars[i].Name]; ok && winner != i && envSets(envVars[i]) {
			envVars[i].Overridden = true
			envVars[i].OverriddenBy = envVars[winner].SourceDetail
		}
	}
	// The value the container gets, then those replaced, then what sets nothing.
	rank := func(ev ResolvedEnvVar) int {
		switch {
		case ev.Overridden:
			return 1
		case !envSets(ev):
			return 2
		}
		return 0
	}
	sort.SliceStable(envVars, func(i, j int) bool {
		if envVars[i].Name != envVars[j].Name {
			return envVars[i].Name < envVars[j].Name
		}
		return rank(envVars[i]) < rank(envVars[j])
	})
	return envVars
}

// envSets reports whether ev sets a variable: not the row of an envFrom
// source that couldn't be read, nor an optional reference that finds
// nothing, which the kubelet skips.
func envSets(ev ResolvedEnvVar) bool {
	return ev.Source != "envFrom" && !ev.Unset
}

// resolveFieldRef resolves common downward API field references.
func resolveFieldRef(pod *corev1.Pod, fieldPath string) string {
	switch fieldPath {
	case "metadata.name":
		return pod.Name
	case "metadata.namespace":
		return pod.Namespace
	case "metadata.uid":
		return string(pod.UID)
	case "spec.nodeName":
		return pod.Spec.NodeName
	case "spec.serviceAccountName":
		return pod.Spec.ServiceAccountName
	case "status.hostIP":
		return pod.Status.HostIP
	case "status.podIP":
		return pod.Status.PodIP
	default:
		// Check labels/annotations - format: metadata.labels['key'] / metadata.annotations['key']
		if strings.HasPrefix(fieldPath, "metadata.labels['") && strings.HasSuffix(fieldPath, "']") {
			key := fieldPath[17 : len(fieldPath)-2]
			return pod.Labels[key]
		}
		if strings.HasPrefix(fieldPath, "metadata.annotations['") && strings.HasSuffix(fieldPath, "']") {
			key := fieldPath[22 : len(fieldPath)-2]
			return pod.Annotations[key]
		}
		return "(unresolved: " + fieldPath + ")"
	}
}
