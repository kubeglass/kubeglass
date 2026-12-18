// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

func rsContainer(name, cpuReq, memReq, cpuLim, memLim string) corev1.Container {
	c := corev1.Container{Name: name, Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{}, Limits: corev1.ResourceList{}}}
	set := func(l corev1.ResourceList, n corev1.ResourceName, v string) {
		if v != "" {
			l[n] = resource.MustParse(v)
		}
	}
	set(c.Resources.Requests, corev1.ResourceCPU, cpuReq)
	set(c.Resources.Requests, corev1.ResourceMemory, memReq)
	set(c.Resources.Limits, corev1.ResourceCPU, cpuLim)
	set(c.Resources.Limits, corev1.ResourceMemory, memLim)
	return c
}

func rsPod(ns, name string, containers ...corev1.Container) corev1.Pod {
	return corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name},
		Spec:       corev1.PodSpec{Containers: containers},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
}

func TestSuggestResources(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name             string
		use              containerUse
		headroom         float64
		wantCPU, wantMem int64
	}{
		// A container using 2m and 389 Ki gets the floors, not "3m" and "506 Ki".
		{"floors", containerUse{cpuMillis: 2, memBytes: 389 * 1024}, requestHeadroom, 10, 64 * mebibyte},
		// 123m * 1.3 = 159.9m and 100 Mi * 1.3 = 130 Mi, rounded up.
		{"rounded below a core and a Gi", containerUse{cpuMillis: 123, memBytes: 100.2 * mebibyte}, requestHeadroom, 160, 131 * mebibyte},
		// 1200m * 1.3 = 1560m; 1 Gi * 1.3 = 1331.2 Mi, so 1344 Mi (21 * 64 Mi).
		{"rounded above a core and a Gi", containerUse{cpuMillis: 1200, memBytes: gibibyte}, requestHeadroom, 1600, 21 * 64 * mebibyte},
		{"limit headroom", containerUse{cpuMillis: 200, memBytes: 200 * mebibyte}, limitHeadroom, 300, 300 * mebibyte},
		{"idle", containerUse{}, requestHeadroom, 10, 64 * mebibyte},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cpu, mem := suggestResources(tc.use, tc.headroom)
			if cpu != tc.wantCPU || mem != tc.wantMem {
				t.Errorf("suggestResources(%+v, %v) = %dm, %d Mi; want %dm, %d Mi", tc.use, tc.headroom, cpu, mem/mebibyte, tc.wantCPU, tc.wantMem/mebibyte)
			}
		})
	}
}

func recsFor(recs []RightsizingRecommendation, container, category string) []RightsizingRecommendation {
	var out []RightsizingRecommendation
	for _, r := range recs {
		if r.ContainerName == container && r.Category == category {
			out = append(out, r)
		}
	}
	return out
}

func TestAnalyzeRightsizing_ComparesEachContainerWithItsOwnUsage(t *testing.T) {
	t.Parallel()
	pod := rsPod("shop", "web-1",
		rsContainer("app", "500m", "512Mi", "1", "1Gi"),
		rsContainer("proxy", "500m", "64Mi", "1", "128Mi"),
	)
	usage := map[string]*metrics.PodResourceUsage{
		"shop/web-1": {
			Namespace: "shop", PodName: "web-1", CPUCores: 0.41, MemoryBytes: 420 * mebibyte,
			Containers: []metrics.ContainerUsage{
				{Name: "app", CPUCores: 0.4, MemoryBytes: 400 * mebibyte},
				{Name: "proxy", CPUCores: 0.01, MemoryBytes: 20 * mebibyte},
			},
		},
	}
	resp := analyzeRightsizing([]corev1.Pod{pod}, usage, nil, 50, nil)

	// app uses 80% of its CPU request and 78% of its memory request: fine.
	if got := recsFor(resp.Recommendations, "app", "over-provisioned"); len(got) != 0 {
		t.Errorf("app should not be over-provisioned, got %+v", got)
	}
	// The pod's 410m isn't set against proxy's 100m limit.
	if got := recsFor(resp.Recommendations, "proxy", "under-provisioned"); len(got) != 0 {
		t.Errorf("proxy should not be under-provisioned, got %+v", got)
	}
	over := recsFor(resp.Recommendations, "proxy", "over-provisioned")
	if len(over) != 1 || over[0].SuggestedCPUMillis != 20 || over[0].CPUSavingsMillis != 480 || over[0].Severity != SeverityInfo {
		t.Fatalf("proxy CPU: want one informational suggestion of 20m saving 480m, got %+v", over)
	}
	// Its memory request (64Mi) is already the smallest suggestion.
	if over[0].SuggestedMemoryBytes != 0 {
		t.Errorf("proxy memory: want no suggestion, got %d", over[0].SuggestedMemoryBytes)
	}
	if over[0].CPUUsageCores != 0.01 || over[0].MemoryUsageBytes != 20*mebibyte {
		t.Errorf("proxy's recommendation should carry its own usage, got %v cores, %v bytes", over[0].CPUUsageCores, over[0].MemoryUsageBytes)
	}
	if resp.Summary.TotalPods != 1 || resp.Summary.PodsAnalyzed != 1 {
		t.Errorf("summary pods = %d analyzed of %d, want 1 of 1", resp.Summary.PodsAnalyzed, resp.Summary.TotalPods)
	}
}

func TestAnalyzeRightsizing_CountsPodsNotContainers(t *testing.T) {
	t.Parallel()
	pods := []corev1.Pod{
		rsPod("a", "three", rsContainer("x", "100m", "", "", ""), rsContainer("y", "100m", "", "", ""), rsContainer("z", "100m", "", "", "")),
		rsPod("a", "no-metrics", rsContainer("x", "100m", "", "", "")),
		{ObjectMeta: metav1.ObjectMeta{Namespace: "a", Name: "done"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "x"}}}, Status: corev1.PodStatus{Phase: corev1.PodSucceeded}},
	}
	usage := map[string]*metrics.PodResourceUsage{
		"a/three": {Containers: []metrics.ContainerUsage{{Name: "x", CPUCores: 0.05}, {Name: "y", CPUCores: 0.05}, {Name: "z", CPUCores: 0.05}}},
	}
	s := analyzeRightsizing(pods, usage, nil, 50, nil).Summary
	if s.TotalPods != 2 || s.PodsAnalyzed != 1 {
		t.Errorf("got %d analyzed of %d, want 1 of 2", s.PodsAnalyzed, s.TotalPods)
	}
}

func TestAnalyzeRightsizing_PodTotalOnlyCountsForOneContainer(t *testing.T) {
	t.Parallel()
	single := rsPod("a", "single", rsContainer("app", "1", "1Gi", "", ""))
	multi := rsPod("a", "multi", rsContainer("app", "1", "1Gi", "", ""), rsContainer("side", "1", "1Gi", "", ""))
	usage := map[string]*metrics.PodResourceUsage{
		"a/single": {CPUCores: 0.1, MemoryBytes: 100 * mebibyte},
		"a/multi":  {CPUCores: 0.1, MemoryBytes: 100 * mebibyte},
	}
	resp := analyzeRightsizing([]corev1.Pod{single, multi}, usage, nil, 50, nil)
	for _, r := range resp.Recommendations {
		if r.PodName == "multi" && r.Category == "over-provisioned" {
			t.Errorf("a pod's total was compared with one of its containers: %+v", r)
		}
	}
	if got := recsFor(resp.Recommendations, "app", "over-provisioned"); len(got) != 1 || got[0].SuggestedCPUMillis != 130 || got[0].SuggestedMemoryBytes != 130*mebibyte {
		t.Errorf("single-container pod: want one suggestion of 130m and 130Mi, got %+v", got)
	}
	if resp.Summary.PodsAnalyzed != 1 {
		t.Errorf("PodsAnalyzed = %d, want 1", resp.Summary.PodsAnalyzed)
	}
}

func TestAnalyzeRightsizing_NoRequestsGetsFloors(t *testing.T) {
	t.Parallel()
	pod := rsPod("a", "tiny", rsContainer("app", "", "", "", ""))
	usage := map[string]*metrics.PodResourceUsage{
		"a/tiny": {Containers: []metrics.ContainerUsage{{Name: "app", CPUCores: 0.002, MemoryBytes: 389 * 1024}}},
	}
	recs := recsFor(analyzeRightsizing([]corev1.Pod{pod}, usage, nil, 50, nil).Recommendations, "app", "no-requests")
	if len(recs) != 1 || recs[0].SuggestedCPUMillis != 10 || recs[0].SuggestedMemoryBytes != 64*mebibyte {
		t.Fatalf("want 10m and 64 Mi, got %+v", recs)
	}

	// Without usage there is nothing to suggest.
	recs = recsFor(analyzeRightsizing([]corev1.Pod{pod}, nil, nil, 50, nil).Recommendations, "app", "no-requests")
	if len(recs) != 1 || recs[0].SuggestedCPUMillis != 0 || recs[0].SuggestedMemoryBytes != 0 {
		t.Fatalf("want no suggestion without usage, got %+v", recs)
	}
}

func TestAnalyzeRightsizing_UnderProvisionedSuggestsALimit(t *testing.T) {
	t.Parallel()
	pod := rsPod("a", "hot", rsContainer("app", "100m", "128Mi", "200m", "256Mi"))
	usage := map[string]*metrics.PodResourceUsage{
		"a/hot": {Containers: []metrics.ContainerUsage{{Name: "app", CPUCores: 0.19, MemoryBytes: 245 * mebibyte}}},
	}
	resp := analyzeRightsizing([]corev1.Pod{pod}, usage, nil, 50, nil)
	under := recsFor(resp.Recommendations, "app", "under-provisioned")
	if len(under) != 1 {
		t.Fatalf("want CPU and memory in one, got %+v", under)
	}
	if under[0].SuggestedCPUMillis != 290 || under[0].SuggestedMemoryBytes != 368*mebibyte {
		t.Errorf("suggested limits = %dm and %d Mi, want 290m and 368 Mi", under[0].SuggestedCPUMillis, under[0].SuggestedMemoryBytes/mebibyte)
	}
	if resp.Summary.UnderProvisioned != 1 {
		t.Errorf("UnderProvisioned = %d, want 1", resp.Summary.UnderProvisioned)
	}
}

// Savings below 100m of CPU and 128Mi of memory aren't listed, only
// counted; what is listed comes biggest saving first, CPU and memory
// weighed by their share of the total.
func TestAnalyzeRightsizing_ListsSavingsWorthMaking(t *testing.T) {
	t.Parallel()
	pods := []corev1.Pod{
		// 100m request, 30m use: 60m to save. Too little.
		rsPod("a", "small", rsContainer("app", "100m", "128Mi", "", "")),
		// 1 core, 100m use: 870m to save.
		rsPod("a", "cpu", rsContainer("app", "1", "128Mi", "", "")),
		// 2Gi, 100Mi use: 1918Mi to save (and 60m of its 100m CPU request).
		rsPod("a", "mem", rsContainer("app", "100m", "2Gi", "", "")),
		// 300m and 512Mi, 30m and 100Mi use: 260m and 382Mi.
		rsPod("a", "both", rsContainer("app", "300m", "512Mi", "", "")),
	}
	use := func(cpu, mem float64) *metrics.PodResourceUsage {
		return &metrics.PodResourceUsage{Containers: []metrics.ContainerUsage{{Name: "app", CPUCores: cpu, MemoryBytes: mem}}}
	}
	usage := map[string]*metrics.PodResourceUsage{
		"a/small": use(0.03, 100*mebibyte), "a/cpu": use(0.1, 100*mebibyte), "a/mem": use(0.03, 100*mebibyte), "a/both": use(0.03, 100*mebibyte),
	}
	resp := analyzeRightsizing(pods, usage, nil, 50, nil)
	var order []string
	for _, r := range resp.Recommendations {
		if r.Category == "over-provisioned" {
			order = append(order, r.PodName)
		}
	}
	// Of 1190m and 2300Mi: mem frees 0.05 + 0.83, cpu 0.73 + 0, both 0.22 + 0.17.
	if want := []string{"mem", "cpu", "both"}; !slices.Equal(order, want) {
		t.Errorf("listed %v, want %v", order, want)
	}
	s := resp.Summary
	if s.SmallSavings != 1 || s.OverProvisioned != 3 || s.MinCPUSavingsMillis != 100 || s.MinMemorySavingsBytes != 128*mebibyte {
		t.Errorf("summary = %+v", s)
	}
	if s.TotalCPUSavings != 870+60+260 || s.TotalMemorySavings != (1918+382)*mebibyte {
		t.Errorf("savings = %dm and %d bytes, want the listed containers' 1190m and 2300Mi", s.TotalCPUSavings, s.TotalMemorySavings)
	}
}

func forbidPods(cs *fake.Clientset, allowed ...string) {
	cs.PrependReactor("list", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if ns := a.GetNamespace(); slices.Contains(allowed, ns) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "", nil)
	})
}

func forbidNamespaces(cs *fake.Clientset) {
	cs.PrependReactor("list", "namespaces", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "", nil)
	})
}

func rsObjects() []runtime.Object {
	a, b := rsPod("team-a", "a-1", rsContainer("app", "100m", "", "", "")), rsPod("team-b", "b-1", rsContainer("app", "100m", "", "", ""))
	return []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-b"}},
		&a, &b,
	}
}

func podNames(pods []corev1.Pod) []string {
	var names []string
	for _, p := range pods {
		names = append(names, p.Name)
	}
	slices.Sort(names)
	return names
}

// listPods lists pods through eachReadableNamespace, as Certificates lists Secrets.
func listPods(ctx context.Context, cs *fake.Clientset, asked []string, fallback string) ([]corev1.Pod, []string, error) {
	var pods []corev1.Pod
	skipped, _, err := eachReadableNamespace(ctx, cs, asked, fallback, func(ns string) error {
		list, err := cs.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{})
		if err == nil {
			pods = append(pods, list.Items...)
		}
		return err
	})
	return pods, skipped, err
}

func TestEachReadableNamespace(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("cluster-wide", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewSimpleClientset(rsObjects()...)
		pods, skipped, err := listPods(ctx, cs, nil, "")
		if err != nil || len(skipped) != 0 || !slices.Equal(podNames(pods), []string{"a-1", "b-1"}) {
			t.Fatalf("got %v, skipped %v, err %v", podNames(pods), skipped, err)
		}
	})

	t.Run("namespaces the user can list", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewSimpleClientset(rsObjects()...)
		forbidPods(cs, "team-a")
		pods, skipped, err := listPods(ctx, cs, nil, "")
		if err != nil || !slices.Equal(podNames(pods), []string{"a-1"}) || !slices.Equal(skipped, []string{"team-b"}) {
			t.Fatalf("got %v, skipped %v, err %v", podNames(pods), skipped, err)
		}
	})

	t.Run("the context's namespace when namespaces can't be listed", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewSimpleClientset(rsObjects()...)
		forbidPods(cs, "team-b")
		forbidNamespaces(cs)
		pods, _, err := listPods(ctx, cs, nil, "team-b")
		if err != nil || !slices.Equal(podNames(pods), []string{"b-1"}) {
			t.Fatalf("got %v, err %v", podNames(pods), err)
		}
	})

	t.Run("namespaces asked for", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewSimpleClientset(rsObjects()...)
		forbidPods(cs, "team-a", "team-b")
		pods, _, err := listPods(ctx, cs, []string{"team-a", "team-b"}, "")
		if err != nil || !slices.Equal(podNames(pods), []string{"a-1", "b-1"}) {
			t.Fatalf("got %v, err %v", podNames(pods), err)
		}
	})

	t.Run("nothing readable", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewSimpleClientset(rsObjects()...)
		forbidPods(cs)
		forbidNamespaces(cs)
		if _, _, err := listPods(ctx, cs, nil, ""); !errors.Is(err, errNoReadableNamespace) {
			t.Fatalf("err = %v, want errNoReadableNamespace", err)
		}
	})
}

func TestHandleRightsizing_ForbiddenEverywhere(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t, rsObjects()...)
	cs, ok := h.kubeManager.Request(context.Background()).Clientset.(*fake.Clientset)
	if !ok {
		t.Fatal("test handler has no fake clientset")
	}
	forbidPods(cs)
	forbidNamespaces(cs)

	rec := httptest.NewRecorder()
	h.HandleRightsizing(rec, httptest.NewRequest(http.MethodGet, "/api/v1/rightsizing", nil))
	requireStatus(t, rec, http.StatusForbidden)
}

func TestHandleRightsizing_SkipsNamespacesItCantRead(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t, rsObjects()...)
	cs := h.kubeManager.Request(context.Background()).Clientset.(*fake.Clientset)
	forbidPods(cs, "team-a")
	h.metricsProvider = richMetricsProvider{pods: []metrics.PodResourceUsage{
		{Namespace: "team-a", PodName: "a-1", Containers: []metrics.ContainerUsage{{Name: "app", CPUCores: 0.01, MemoryBytes: 10 * mebibyte}}},
	}}

	rec := httptest.NewRecorder()
	h.HandleRightsizing(rec, httptest.NewRequest(http.MethodGet, "/api/v1/rightsizing", nil))
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data RightsizingResponse `json:"data"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(resp.Data.SkippedNamespaces, []string{"team-b"}) {
		t.Errorf("skipped = %v, want [team-b]", resp.Data.SkippedNamespaces)
	}
	if resp.Data.Summary.TotalPods != 1 || resp.Data.Summary.PodsAnalyzed != 1 {
		t.Errorf("summary = %+v, want 1 of 1 analyzed", resp.Data.Summary)
	}
}

func TestHandleRightsizing_RejectsBadNamespaces(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	h.HandleRightsizing(rec, httptest.NewRequest(http.MethodGet, "/api/v1/rightsizing?namespaces=ok,Not_Valid", nil))
	requireStatus(t, rec, http.StatusBadRequest)
}
