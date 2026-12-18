// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

// rulesFor are the rules the probe and run-as-root checks give each
// container of pod, as "container:rule".
func rulesFor(pod *corev1.Pod) []string {
	snap := &ClusterSnapshot{Pods: []PodInfo{podInfo(pod)}}
	var got []string
	for _, f := range slices.Concat(checkMissingProbes(snap), checkRunAsRoot(snap)) {
		got = append(got, f.Params["container"]+":"+f.Rule)
	}
	slices.Sort(got)
	return got
}

func ownedPod(spec corev1.PodSpec) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "shop", OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-6d4f"}}},
		Spec:       spec,
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
}

var probe = &corev1.Probe{ProbeHandler: corev1.ProbeHandler{HTTPGet: &corev1.HTTPGetAction{Path: "/healthz"}}}

// Kubernetes refuses probes on an init container that isn't a sidecar, and
// a pod's securityContext sets runAsNonRoot for its containers.
func TestPodChecks_InitContainersAndPodSecurityContext(t *testing.T) {
	t.Parallel()
	app := corev1.Container{Name: "app", Image: "app:1", ReadinessProbe: probe, LivenessProbe: probe}

	hardened := ownedPod(corev1.PodSpec{
		SecurityContext: &corev1.PodSecurityContext{RunAsNonRoot: ptr.To(true), RunAsUser: ptr.To[int64](1000)},
		InitContainers:  []corev1.Container{{Name: "migrate", Image: "app:1"}},
		Containers:      []corev1.Container{app},
	})
	if got := rulesFor(hardened); len(got) != 0 {
		t.Errorf("pod-level runAsNonRoot, init container without probes: %v, want none", got)
	}

	// A sidecar runs beside the app, and may have probes.
	sidecar := ownedPod(corev1.PodSpec{
		SecurityContext: &corev1.PodSecurityContext{RunAsNonRoot: ptr.To(true)},
		InitContainers:  []corev1.Container{{Name: "proxy", Image: "proxy:1", RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways)}},
		Containers:      []corev1.Container{app},
	})
	if got, want := rulesFor(sidecar), []string{"proxy:POD-005", "proxy:POD-006"}; !slices.Equal(got, want) {
		t.Errorf("sidecar without probes: %v, want %v", got, want)
	}

	// The container's own setting wins over the pod's, and a user ID other
	// than 0 is no root.
	mixed := ownedPod(corev1.PodSpec{
		SecurityContext: &corev1.PodSecurityContext{RunAsNonRoot: ptr.To(true)},
		Containers: []corev1.Container{
			{Name: "root", Image: "app:1", ReadinessProbe: probe, LivenessProbe: probe, SecurityContext: &corev1.SecurityContext{RunAsNonRoot: ptr.To(false)}},
			{Name: "uid", Image: "app:1", ReadinessProbe: probe, LivenessProbe: probe, SecurityContext: &corev1.SecurityContext{RunAsNonRoot: ptr.To(false), RunAsUser: ptr.To[int64](1000)}},
		},
	})
	if got, want := rulesFor(mixed), []string{"root:SEC-001"}; !slices.Equal(got, want) {
		t.Errorf("container settings over the pod's: %v, want %v", got, want)
	}

	// A securityContext that doesn't say how to run is no non-root.
	unsaid := ownedPod(corev1.PodSpec{Containers: []corev1.Container{
		{Name: "app", Image: "app:1", ReadinessProbe: probe, LivenessProbe: probe, SecurityContext: &corev1.SecurityContext{AllowPrivilegeEscalation: ptr.To(false)}},
		{Name: "uid", Image: "app:1", ReadinessProbe: probe, LivenessProbe: probe, SecurityContext: &corev1.SecurityContext{RunAsUser: ptr.To[int64](1000)}},
	}})
	if got, want := rulesFor(unsaid), []string{"app:SEC-001"}; !slices.Equal(got, want) {
		t.Errorf("security context without runAsNonRoot: %v, want %v", got, want)
	}
}
