// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

func requesting(name, cpu, memory string) corev1.Container {
	return corev1.Container{Name: name, Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
		corev1.ResourceCPU:    resource.MustParse(cpu),
		corev1.ResourceMemory: resource.MustParse(memory),
	}}}
}

// sidecarPod runs app and a native sidecar (an init container that keeps
// running), 100m and 64Mi each, after a setup init container.
func sidecarPod() *corev1.Pod {
	always := corev1.ContainerRestartPolicyAlways
	proxy := requesting("proxy", "100m", "64Mi")
	proxy.RestartPolicy = &always
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1"},
		Spec: corev1.PodSpec{
			InitContainers: []corev1.Container{requesting("setup", "50m", "32Mi"), proxy},
			Containers:     []corev1.Container{requesting("app", "100m", "64Mi")},
		},
	}
}

// metrics-server lists the sidecar's usage with the app's, so its requests
// count too, as the pod's usage chart counts them (api podsTotals).
func TestPodRequestMap_CountsNativeSidecars(t *testing.T) {
	t.Parallel()
	got := podRequestMap(&corev1.PodList{Items: []corev1.Pod{*sidecarPod()}})["shop/web-1"]
	if want := (podReq{cpu: 200, memory: 128 << 20}); got != want {
		t.Errorf("requests = %+v, want %+v (app and proxy)", got, want)
	}
}

func TestGetSinglePodResourceUsage_CountsNativeSidecars(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"metadata":{"name":"web-1","namespace":"shop"},"containers":[` +
			`{"name":"app","usage":{"cpu":"50m","memory":"32Mi"}},{"name":"proxy","usage":{"cpu":"50m","memory":"32Mi"}}]}`))
	}))
	t.Cleanup(srv.Close)
	c, err := NewK8sMetricsClient(fake.NewClientset(sidecarPod()), &rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	p, err := c.GetSinglePodResourceUsage(context.Background(), "shop", "web-1")
	if err != nil || p == nil {
		t.Fatalf("usage %v, err %v", p, err)
	}
	if math.Abs(p.CPUUsagePercent-50) > 0.01 || math.Abs(p.MemoryUsagePercent-50) > 0.01 {
		t.Errorf("cpu %.1f%%, memory %.1f%% of requests, want 50%% each: 100m of 200m, 64Mi of 128Mi", p.CPUUsagePercent, p.MemoryUsagePercent)
	}
}

// overheadPod runs app (100m, 128Mi) after an init container that asked
// for 1 CPU and 1Gi, with a RuntimeClass overhead of 250m and 160Mi.
func overheadPod() *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1"},
		Spec: corev1.PodSpec{
			InitContainers: []corev1.Container{requesting("migrate", "1", "1Gi")},
			Containers:     []corev1.Container{requesting("app", "100m", "128Mi")},
			Overhead: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse("250m"),
				corev1.ResourceMemory: resource.MustParse("160Mi"),
			},
		},
	}
}

// metrics-server's usage holds neither a finished init container nor the
// sandbox, so the request it is a share of leaves them out: the scheduler's
// 1250m and 1184Mi made 100Mi used read 8% of the request.
func TestPodRequests_RunningContainersOnly(t *testing.T) {
	t.Parallel()
	got := podRequestMap(&corev1.PodList{Items: []corev1.Pod{*overheadPod()}})["shop/web-1"]
	if want := (podReq{cpu: 100, memory: 128 << 20}); got != want {
		t.Errorf("requests = %+v, want %+v (app only)", got, want)
	}
	pod := overheadPod()
	pod.Spec.Resources = &corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("256Mi")}}
	got = podRequestMap(&corev1.PodList{Items: []corev1.Pod{*pod}})["shop/web-1"]
	if want := (podReq{cpu: 100, memory: 256 << 20}); got != want {
		t.Errorf("with a pod-level memory request, requests = %+v, want %+v", got, want)
	}
}
