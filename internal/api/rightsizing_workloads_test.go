// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// rsOwned is a pod named name whose controller is kind/owner, with labels.
func rsOwned(ns, name, kind, owner string, labels map[string]string, containers ...corev1.Container) corev1.Pod {
	p := rsPod(ns, name, containers...)
	p.Labels = labels
	p.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: kind, Name: owner, Controller: ptr.To(true)}}
	return p
}

// rsReplica is pod suffix of Deployment dep's ReplicaSet for template hash.
func rsReplica(ns, dep, hash, suffix string, containers ...corev1.Container) corev1.Pod {
	return rsOwned(ns, dep+"-"+hash+"-"+suffix, "ReplicaSet", dep+"-"+hash, map[string]string{"pod-template-hash": hash}, containers...)
}

// mirrorPod is the API server's copy of a static pod the kubelet on node
// runs, as kubeadm, kind and minikube run etcd and the control plane.
func mirrorPod(ns, name, node string, containers ...corev1.Container) corev1.Pod {
	p := rsPod(ns, name, containers...)
	p.OwnerReferences = []metav1.OwnerReference{{APIVersion: "v1", Kind: "Node", Name: node, Controller: ptr.To(true)}}
	return p
}

func rsUse(cpu, mem float64) *metrics.PodResourceUsage {
	return &metrics.PodResourceUsage{Containers: []metrics.ContainerUsage{{Name: "app", CPUCores: cpu, MemoryBytes: mem}}}
}

// A Deployment's three replicas were three rows with the same advice, none
// naming the Deployment. They are one recommendation for the workload,
// sized for the replica that uses the most CPU and the one that uses the
// most memory, since one change to the workload resizes them all; it
// saves that much on each of them.
func TestAnalyzeRightsizing_OneRecommendationPerWorkload(t *testing.T) {
	t.Parallel()
	app := rsContainer("app", "1", "1Gi", "", "")
	pods := []corev1.Pod{
		rsReplica("shop", "web", "7f9c", "a", app),
		rsReplica("shop", "web", "7f9c", "b", app),
		rsReplica("shop", "web", "7f9c", "c", app),
	}
	usage := map[string]*metrics.PodResourceUsage{
		"shop/web-7f9c-a": rsUse(0.35, 205*mebibyte),
		"shop/web-7f9c-b": rsUse(0.25, 305*mebibyte),
		"shop/web-7f9c-c": rsUse(0.15, 405*mebibyte),
	}
	resp := analyzeRightsizing(pods, usage, nil, 50, nil)

	over := recsFor(resp.Recommendations, "app", "over-provisioned")
	if len(over) != 1 {
		t.Fatalf("want one recommendation for the Deployment, got %+v", over)
	}
	r := over[0]
	if r.Owner == nil || *r.Owner != (RightsizingOwner{APIVersion: "apps/v1", Kind: "Deployment", Name: "web"}) || r.Pods != 3 || r.PodsWithUsage != 3 || r.PodName != "web-7f9c-a" {
		t.Errorf("owner %+v, %d pods (%d with usage), pod %q; want Deployment web, 3 of 3 pods, web-7f9c-a", r.Owner, r.Pods, r.PodsWithUsage, r.PodName)
	}
	// 350m and 405Mi with 30% headroom: 460m and 527Mi, a saving of 540m
	// and 497Mi on each replica.
	if r.CPUUsageCores != 0.35 || r.MemoryUsageBytes != 405*mebibyte || r.SuggestedCPUMillis != 460 || r.SuggestedMemoryBytes != 527*mebibyte {
		t.Errorf("use %v cores and %v bytes, suggested %dm and %d bytes; want 0.35, 405Mi, 460m, 527Mi", r.CPUUsageCores, r.MemoryUsageBytes, r.SuggestedCPUMillis, r.SuggestedMemoryBytes)
	}
	if r.CPUSavingsMillis != 3*540 || r.MemorySavingsBytes != 3*497*mebibyte {
		t.Errorf("savings %dm and %d bytes, want 3 × 540m and 3 × 497Mi", r.CPUSavingsMillis, r.MemorySavingsBytes)
	}
	s := resp.Summary
	if s.OverProvisioned != 1 || s.TotalCPUSavings != 3*540 || s.TotalMemorySavings != 3*497*mebibyte || s.TotalPods != 3 || s.PodsAnalyzed != 3 {
		t.Errorf("summary = %+v", s)
	}
}

// Replicas that each save too little to be listed are listed together
// when the workload saves enough.
func TestAnalyzeRightsizing_ListsAWorkloadThatSavesEnoughTogether(t *testing.T) {
	t.Parallel()
	app := rsContainer("app", "100m", "64Mi", "", "")
	var pods []corev1.Pod
	usage := map[string]*metrics.PodResourceUsage{}
	for _, s := range []string{"a", "b", "c", "d"} {
		p := rsReplica("shop", "api", "5d4c", s, app)
		pods = append(pods, p)
		usage["shop/"+p.Name] = rsUse(0.025, 30*mebibyte)
	}
	resp := analyzeRightsizing(pods, usage, nil, 50, nil)
	// 25m with headroom is 40m: 60m less on each of 4 replicas.
	over := recsFor(resp.Recommendations, "app", "over-provisioned")
	if len(over) != 1 || over[0].Pods != 4 || over[0].CPUSavingsMillis != 240 || resp.Summary.SmallSavings != 0 {
		t.Errorf("want the Deployment listed, saving 240m on its 4 pods; got %+v, summary %+v", over, resp.Summary)
	}
}

// A replica without usage yet, such as one that just started, is one of
// the workload's pods, and the recommendation says how many of them it is
// sized on.
func TestAnalyzeRightsizing_SaysHowManyPodsItIsSizedOn(t *testing.T) {
	t.Parallel()
	app := rsContainer("app", "1", "1Gi", "", "")
	pods := []corev1.Pod{rsReplica("shop", "web", "7f9c", "a", app), rsReplica("shop", "web", "7f9c", "b", app), rsReplica("shop", "web", "7f9c", "c", app)}
	usage := map[string]*metrics.PodResourceUsage{"shop/web-7f9c-a": rsUse(0.35, 405*mebibyte)}
	resp := analyzeRightsizing(pods, usage, nil, 50, nil)
	over := recsFor(resp.Recommendations, "app", "over-provisioned")
	if len(over) != 1 || over[0].Pods != 3 || over[0].PodsWithUsage != 1 || over[0].CPUSavingsMillis != 3*540 {
		t.Errorf("want one recommendation for 3 pods sized on 1, saving 3 × 540m; got %+v", over)
	}
	if resp.Summary.TotalPods != 3 || resp.Summary.PodsAnalyzed != 1 {
		t.Errorf("summary = %+v, want 1 of 3 pods analyzed", resp.Summary)
	}
}

// During a rollout a Deployment's old and new pods have other settings, so
// each set is its own recommendation; a pod with a StatefulSet, a
// ReplicaSet of its own or no controller belongs to that, and a static
// pod, whose controller is its Node, is its own.
func TestAnalyzeRightsizing_WorkloadsAndTheirSettings(t *testing.T) {
	t.Parallel()
	low := rsUse(0.05, 105*mebibyte)
	pods := []corev1.Pod{
		rsReplica("shop", "web", "6d8b", "old", rsContainer("app", "1", "1Gi", "", "")),
		rsReplica("shop", "web", "7f9c", "a", rsContainer("app", "500m", "1Gi", "", "")),
		rsReplica("shop", "web", "7f9c", "b", rsContainer("app", "500m", "1Gi", "", "")),
		rsOwned("shop", "db-0", "StatefulSet", "db", nil, rsContainer("app", "1", "1Gi", "", "")),
		rsOwned("shop", "legacy-x1", "ReplicaSet", "legacy", nil, rsContainer("app", "1", "1Gi", "", "")),
		rsPod("shop", "debug", rsContainer("app", "1", "1Gi", "", "")),
		mirrorPod("shop", "etcd-cp1", "cp1", rsContainer("app", "1", "1Gi", "", "")),
	}
	usage := map[string]*metrics.PodResourceUsage{}
	for _, p := range pods {
		usage["shop/"+p.Name] = low
	}
	got := map[string]RightsizingRecommendation{}
	for _, r := range recsFor(analyzeRightsizing(pods, usage, nil, 50, nil).Recommendations, "app", "over-provisioned") {
		got[r.PodName] = r
	}
	want := map[string]struct {
		owner *RightsizingOwner
		pods  int
		cpu   int64
	}{
		"web-6d8b-old": {&RightsizingOwner{"apps/v1", "Deployment", "web"}, 1, 1000},
		"web-7f9c-a":   {&RightsizingOwner{"apps/v1", "Deployment", "web"}, 2, 500},
		"db-0":         {&RightsizingOwner{"apps/v1", "StatefulSet", "db"}, 1, 1000},
		"legacy-x1":    {&RightsizingOwner{"apps/v1", "ReplicaSet", "legacy"}, 1, 1000},
		"debug":        {nil, 1, 1000},
		// A static pod's controller is its Node, which is no workload.
		"etcd-cp1": {nil, 1, 1000},
	}
	if len(got) != len(want) {
		t.Errorf("recommendations for %v, want one each for %v", keys(got), keys(want))
	}
	for pod, w := range want {
		r, ok := got[pod]
		if !ok {
			t.Errorf("no recommendation for %s", pod)
			continue
		}
		if (r.Owner == nil) != (w.owner == nil) || (r.Owner != nil && *r.Owner != *w.owner) || r.Pods != w.pods || r.CPURequestMillis != w.cpu {
			t.Errorf("%s: owner %+v, %d pods, %dm; want %+v, %d, %dm", pod, r.Owner, r.Pods, r.CPURequestMillis, w.owner, w.pods, w.cpu)
		}
	}
}

func keys[V any](m map[string]V) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}
