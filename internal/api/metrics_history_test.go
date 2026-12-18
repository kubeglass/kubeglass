// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	appsv1 "k8s.io/api/apps/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
)

// quietReader is a metrics-server with nothing to report, or that fails
// with err.
type quietReader struct{ err error }

func (q quietReader) NodeSamples(context.Context) ([]metrics.NodeSample, error) { return nil, q.err }

func (q quietReader) ContainerSamples(context.Context, string) ([]metrics.ContainerSample, error) {
	return nil, q.err
}

func historySampler(t *testing.T, readerErr error) *metrics.Sampler {
	t.Helper()
	return metrics.NewSampler(t.Context(), metrics.NewHistoryStore(0),
		func(string) (metrics.UsageReader, error) { return quietReader{readerErr}, nil },
		nil, nil, nil, zerolog.Nop())
}

func res(cpu, mem string) corev1.ResourceList {
	rl := corev1.ResourceList{}
	if cpu != "" {
		rl[corev1.ResourceCPU] = resource.MustParse(cpu)
	}
	if mem != "" {
		rl[corev1.ResourceMemory] = resource.MustParse(mem)
	}
	return rl
}

func historyPod(name, node string, phase corev1.PodPhase, labels map[string]string, containers ...corev1.Container) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", Labels: labels},
		Spec:       corev1.PodSpec{NodeName: node, Containers: containers},
		Status:     corev1.PodStatus{Phase: phase},
	}
}

// historyRequest calls the history handler as user (local mode when "")
// with cs as the request's clients.
func historyRequest(t *testing.T, h *Handler, cs *fake.Clientset, user, query string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/metrics/history?"+query, nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "test-context", User: user, Clientset: cs}))
	rec := httptest.NewRecorder()
	h.handleUsageHistory(rec, req)
	return rec
}

// historyBody is UsageHistory with nulls kept as nil.
type historyBody struct {
	UsageHistory
	Total struct {
		CPU    []*float64 `json:"cpu"`
		Memory []*float64 `json:"memory"`
	} `json:"total"`
	Containers []struct {
		Name     string         `json:"name"`
		CPU      []*float64     `json:"cpu"`
		Memory   []*float64     `json:"memory"`
		Requests UsageResources `json:"requests"`
		Limits   UsageResources `json:"limits"`
	} `json:"containers"`
}

func decodeHistory(t *testing.T, rec *httptest.ResponseRecorder) historyBody {
	t.Helper()
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data historyBody }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v; %s", err, rec.Body)
	}
	return body.Data
}

func last(v []*float64) float64 {
	for i := len(v) - 1; i >= 0; i-- {
		if v[i] != nil {
			return *v[i]
		}
	}
	return math.NaN()
}

func approx(t *testing.T, what string, got, want float64) {
	t.Helper()
	if math.Abs(got-want) > math.Abs(want)*0.002+1e-9 {
		t.Errorf("%s = %v, want %v", what, got, want)
	}
}

func TestUsageHistoryPodFromKubeGlassHistory(t *testing.T) {
	t.Parallel()
	pod := historyPod("web-1", "n1", corev1.PodRunning, nil,
		corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("100m", "128Mi"), Limits: res("500m", "256Mi")}},
		corev1.Container{Name: "proxy", Resources: corev1.ResourceRequirements{Requests: res("50m", "")}},
	)
	cs := fake.NewClientset(pod)
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	now := time.Now()
	h.usageSampler.Store().AddContainers("test-context", []metrics.ContainerSample{
		{ContainerRef: metrics.ContainerRef{Namespace: "shop", Pod: "web-1", Container: "app"}, At: now.Add(-time.Minute), CPUCores: 0.04, MemoryBytes: 100 << 20},
		{ContainerRef: metrics.ContainerRef{Namespace: "shop", Pod: "web-1", Container: "proxy"}, At: now.Add(-time.Minute), CPUCores: 0.01, MemoryBytes: 20 << 20},
	})

	got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=web-1&range=1h"))
	if got.State != historyOK || got.Source != "metrics-server" || got.StepSeconds != 60 || len(got.Times) != 60 || got.Since == nil {
		t.Fatalf("got state %q source %q step %d times %d since %v", got.State, got.Source, got.StepSeconds, len(got.Times), got.Since)
	}
	if len(got.Total.CPU) != 60 || len(got.Containers) != 2 {
		t.Fatalf("total %d points, %d containers", len(got.Total.CPU), len(got.Containers))
	}
	approx(t, "total cpu", last(got.Total.CPU), 0.05)
	approx(t, "total memory", last(got.Total.Memory), 120<<20)
	approx(t, "app cpu", last(got.Containers[0].CPU), 0.04)
	if got.Containers[0].Name != "app" || *got.Containers[0].Limits.CPUCores != 0.5 || got.Containers[1].Limits.CPUCores != nil {
		t.Errorf("containers = %+v", got.Containers)
	}
	// Requests add up; the pod has no CPU limit as a whole, as proxy has none.
	if *got.Requests.CPUCores != 0.15 || got.Limits.CPUCores != nil || *got.Requests.MemoryBytes != 128<<20 {
		t.Errorf("requests %+v limits %+v", got.Requests, got.Limits)
	}
	// The first point is empty: there was no sample an hour ago.
	if got.Total.CPU[0] != nil {
		t.Errorf("first point = %v, want null", *got.Total.CPU[0])
	}
}

func TestUsageHistoryStates(t *testing.T) {
	t.Parallel()
	running := historyPod("web-1", "n1", corev1.PodRunning, nil, corev1.Container{Name: "app"})
	done := historyPod("job-1", "n1", corev1.PodSucceeded, nil, corev1.Container{Name: "app"})
	cs := fake.NewClientset(running, done)

	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	if got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=web-1")); got.State != historyCollecting {
		t.Errorf("new pod state = %q, want collecting", got.State)
	}
	if got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=job-1")); got.State != historyNotRunning {
		t.Errorf("finished pod state = %q, want not-running", got.State)
	}

	notFound := apierrors.NewNotFound(schema.GroupResource{Group: "metrics.k8s.io", Resource: "pods"}, "")
	h2 := testAPIHandler(t)
	h2.usageSampler = historySampler(t, notFound)
	h2.usageSampler.Use("test-context")
	deadline := time.Now().Add(5 * time.Second)
	for h2.usageSampler.Status("test-context").State != metrics.SamplerNotInstalled && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := decodeHistory(t, historyRequest(t, h2, cs, "", "kind=pod&namespace=shop&name=web-1")); got.State != historyNotInstalled {
		t.Errorf("state = %q, want not-installed", got.State)
	}

	if rec := historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=gone"); rec.Code != http.StatusNotFound {
		t.Errorf("a missing pod: status %d", rec.Code)
	}
}

// gatedReader may not read any pod metrics; a namespace's read waits for gate.
type gatedReader struct{ gate chan struct{} }

func (g gatedReader) NodeSamples(context.Context) ([]metrics.NodeSample, error) {
	return nil, apierrors.NewForbidden(schema.GroupResource{Group: "metrics.k8s.io", Resource: "nodes"}, "", errors.New("no"))
}

func (g gatedReader) ContainerSamples(ctx context.Context, namespace string) ([]metrics.ContainerSample, error) {
	if namespace != "" {
		select {
		case <-g.gate:
		case <-ctx.Done():
		}
	}
	return nil, apierrors.NewForbidden(schema.GroupResource{Group: "metrics.k8s.io", Resource: "pods"}, "", errors.New("no"))
}

// KubeGlass may not read every pod's metrics: a namespace it hasn't read
// yet may still be readable, so its history is coming; once it has read
// and may not, it says so.
func TestUsageHistoryOfANamespaceNotReadYetIsComing(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(historyPod("web-1", "n1", corev1.PodRunning, nil, corev1.Container{Name: "app"}))
	reader := gatedReader{gate: make(chan struct{})}
	h := testAPIHandler(t)
	h.usageSampler = metrics.NewSampler(t.Context(), metrics.NewHistoryStore(0), func(string) (metrics.UsageReader, error) { return reader, nil }, nil, nil, nil, zerolog.Nop())
	h.usageSampler.Use("test-context")
	waitUntil := func(ok func() bool) {
		deadline := time.Now().Add(5 * time.Second)
		for !ok() && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
	}
	waitUntil(func() bool { return h.usageSampler.Status("test-context").State == metrics.SamplerForbidden })
	if got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=web-1")); got.State != historyCollecting {
		t.Errorf("before shop is read, state = %q, want collecting", got.State)
	}
	close(reader.gate)
	waitUntil(func() bool { return !h.usageSampler.Pending("test-context", "shop") })
	if got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=web-1")); got.State != historyForbidden {
		t.Errorf("once shop is read and refused, state = %q, want forbidden", got.State)
	}
}

func TestUsageHistoryRejectsBadQueries(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	cs := fake.NewClientset()
	for _, q := range []string{
		"kind=pod&namespace=shop&name=web-1&range=2h",
		"kind=service&namespace=shop&name=web",
		"kind=pod&name=web-1",
		"kind=pod&namespace=shop&name=Not_A_Name",
	} {
		if rec := historyRequest(t, h, cs, "", q); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", q, rec.Code)
		}
	}
}

// metricsAccessRuns numbers the runs of
// TestUsageHistoryChecksTheUserMayReadMetrics, so that with -count the
// answers canI kept from an earlier run (for 30 seconds, in a cache the
// package shares) aren't served to the next.
var metricsAccessRuns atomic.Int32

func TestUsageHistoryChecksTheUserMayReadMetrics(t *testing.T) {
	t.Parallel()
	user := fmt.Sprintf("history-alice-%d", metricsAccessRuns.Add(1))
	pod := historyPod("web-1", "n1", corev1.PodRunning, nil, corev1.Container{Name: "app"})
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1"}}
	cs := fake.NewClientset(pod, node)
	var mu sync.Mutex
	var reviews []authorizationv1.ResourceAttributes
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		attrs := *review.Spec.ResourceAttributes
		mu.Lock()
		reviews = append(reviews, attrs)
		mu.Unlock()
		// The user may read the metrics of shop's pods, and nothing else.
		review.Status.Allowed = attrs.Group == "metrics.k8s.io" && attrs.Resource == "pods" && attrs.Namespace == "shop"
		return true, review, nil
	})
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)

	pod2 := pod.DeepCopy()
	pod2.Namespace = "bank"
	if err := cs.Tracker().Add(pod2); err != nil {
		t.Fatal(err)
	}
	if rec := historyRequest(t, h, cs, user, "kind=pod&namespace=shop&name=web-1"); rec.Code != http.StatusOK {
		t.Errorf("own namespace: status %d", rec.Code)
	}
	if rec := historyRequest(t, h, cs, user, "kind=pod&namespace=bank&name=web-1"); rec.Code != http.StatusForbidden {
		t.Errorf("another namespace: status %d, want 403", rec.Code)
	}
	if rec := historyRequest(t, h, cs, user, "kind=node&name=n1"); rec.Code != http.StatusForbidden {
		t.Errorf("a node: status %d, want 403", rec.Code)
	}
	mu.Lock()
	defer mu.Unlock()
	want := map[string]bool{"get metrics.k8s.io/pods shop": true, "get metrics.k8s.io/pods bank": true, "get metrics.k8s.io/nodes ": true}
	for _, r := range reviews {
		delete(want, fmt.Sprintf("%s %s/%s %s", r.Verb, r.Group, r.Resource, r.Namespace))
	}
	if len(want) != 0 {
		t.Errorf("missing reviews %v in %+v", want, reviews)
	}
}

func TestUsageHistoryWorkloadSumsItsPodsOverTime(t *testing.T) {
	t.Parallel()
	labels := map[string]string{"app": "web"}
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: types.UID("dep-uid")},
		Spec:       appsv1.DeploymentSpec{Selector: &metav1.LabelSelector{MatchLabels: labels}},
	}
	owned := func(name string) *appsv1.ReplicaSet {
		yes := true
		return &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", OwnerReferences: []metav1.OwnerReference{
			{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "dep-uid", Controller: &yes},
		}}}
	}
	current := historyPod("web-7c9f8-abcde", "n1", corev1.PodRunning, labels,
		corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("100m", "64Mi"), Limits: res("200m", "128Mi")}})
	cs := fake.NewClientset(dep, owned("web-7c9f8"), owned("web-6b5d4"), current)

	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	now := time.Now()
	sample := func(pod string, ago time.Duration, cores float64) metrics.ContainerSample {
		return metrics.ContainerSample{ContainerRef: metrics.ContainerRef{Namespace: "shop", Pod: pod, Container: "app"}, At: now.Add(-ago), CPUCores: cores, MemoryBytes: 50 << 20}
	}
	h.usageSampler.Store().AddContainers("test-context", []metrics.ContainerSample{
		sample("web-6b5d4-zzzzz", 10*time.Minute, 0.03), // replaced by the rollout
		sample("web-7c9f8-abcde", time.Minute, 0.05),
		sample("webapp-55d-xxxxx", time.Minute, 9), // another Deployment
		sample("web-7c9f8-abcde-extra", time.Minute, 9),
	})

	got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=deployment&namespace=shop&name=web&range=1h"))
	if got.Pods != 1 || got.State != historyOK {
		t.Fatalf("pods %d state %q", got.Pods, got.State)
	}
	approx(t, "now", last(got.Total.CPU), 0.05)
	approx(t, "before the rollout", *got.Total.CPU[len(got.Total.CPU)-11], 0.03)
	if *got.Requests.CPUCores != 0.1 || *got.Limits.MemoryBytes != 128<<20 {
		t.Errorf("requests %+v limits %+v", got.Requests, got.Limits)
	}
}

func TestWorkloadPodPatterns(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("a", 60)
	tests := []struct {
		regex string
		name  string
		want  bool
	}{
		{generatedNameRegex("web-7c9f8"), "web-7c9f8-abcde", true},
		{generatedNameRegex("web-7c9f8"), "web-7c9f8-abcdef", false},
		{generatedNameRegex("web.v2"), "webxv2-abcde", false},
		{generatedNameRegex(long), long[:58] + "abcde", true},
		{"db-[0-9]+", "db-0", true},
		{"db-[0-9]+", "db-backup-0", false},
	}
	for _, tt := range tests {
		if got := mustMatch(tt.regex, tt.name); got != tt.want {
			t.Errorf("%s ~ %s = %v", tt.regex, tt.name, got)
		}
	}
	// Pods named otherwise are matched by name.
	re := podNameRegex([]string{generatedNameRegex("web-1")}, []corev1.Pod{{ObjectMeta: metav1.ObjectMeta{Name: "web-1-abcde"}}, {ObjectMeta: metav1.ObjectMeta{Name: "adopted.pod"}}})
	if re != `web-1-[a-z0-9]{5}|adopted\.pod` {
		t.Errorf("regex = %s", re)
	}
	if !mustMatch(re, "adopted.pod") || mustMatch(re, "adoptedxpod") {
		t.Error("an adopted pod should match by its exact name")
	}
	if mustMatch(podNameRegex(nil, nil), "anything") {
		t.Error("no patterns should match nothing")
	}
}

// mustMatch reports whether regex matches all of name, as Prometheus would.
func mustMatch(regex, name string) bool {
	return regexp.MustCompile("^(?:" + regex + ")$").MatchString(name)
}

func TestUsageHistoryNode(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1"}, Status: corev1.NodeStatus{Allocatable: res("4", "8Gi")}}
	a := historyPod("a-1", "n1", corev1.PodRunning, nil, corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("500m", "1Gi")}})
	b := historyPod("b-1", "n1", corev1.PodRunning, nil, corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("250m", "")}})
	elsewhere := historyPod("c-1", "n2", corev1.PodRunning, nil, corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("2", "")}})
	cs := fake.NewClientset(node, a, b, elsewhere)
	// The fake clientset ignores field selectors; filter like the API server.
	cs.PrependReactor("list", "pods", func(act k8stesting.Action) (bool, runtime.Object, error) {
		fs := act.(k8stesting.ListAction).GetListRestrictions().Fields
		if fs == nil || fs.Empty() {
			return false, nil, nil
		}
		return true, &corev1.PodList{Items: []corev1.Pod{*a, *b}}, nil
	})
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	h.usageSampler.Store().AddNodes("test-context", []metrics.NodeSample{{Node: "n1", At: time.Now(), CPUCores: 1.2, MemoryBytes: 3 << 30}})

	got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=node&name=n1&range=24h"))
	if got.State != historyOK || got.StepSeconds != 300 || len(got.Times) != 288 || got.Namespace != "" {
		t.Fatalf("state %q step %d points %d", got.State, got.StepSeconds, len(got.Times))
	}
	approx(t, "cpu", last(got.Total.CPU), 1.2)
	if *got.Allocatable.CPUCores != 4 || *got.Allocatable.MemoryBytes != 8<<30 || *got.Requests.CPUCores != 0.75 {
		t.Errorf("allocatable %+v requests %+v", got.Allocatable, got.Requests)
	}
}

// fakePrometheus answers range queries with one stream per container, or a
// single stream for sums, and counts the queries.
func fakePrometheus(t *testing.T) (*metrics.PrometheusClient, *[]string) {
	t.Helper()
	var mu sync.Mutex
	var queries []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		q := r.Form.Get("query")
		mu.Lock()
		queries = append(queries, q)
		mu.Unlock()
		start, _ := time.Parse(time.RFC3339Nano, r.Form.Get("start"))
		if start.IsZero() {
			var sec float64
			_, _ = fmt.Sscan(r.Form.Get("start"), &sec)
			start = time.Unix(int64(sec), 0)
		}
		value := "0.25"
		if strings.Contains(q, "memory") {
			value = "1048576"
		}
		metric := `{}`
		if strings.Contains(q, "by (container)") {
			metric = `{"container":"app"}`
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":%s,"values":[[%d,"%s"]]}]}}`, metric, start.Unix(), value)
	}))
	t.Cleanup(srv.Close)
	pc, err := metrics.NewPrometheusClient(t.Context(), srv.URL, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	return pc, &queries
}

func TestUsageHistoryFromPrometheus(t *testing.T) {
	t.Parallel()
	labels := map[string]string{"app": "db"}
	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "shop"},
		Spec:       appsv1.StatefulSetSpec{Selector: &metav1.LabelSelector{MatchLabels: labels}},
	}
	pod := historyPod("db-0", "n1", corev1.PodRunning, labels, corev1.Container{Name: "app"})
	cs := fake.NewClientset(sts, pod)
	pc, queries := fakePrometheus(t)
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	h.metricsProvider = metrics.NewSwitch(metrics.NewMixed(nil, pc, metrics.PrometheusInfo{ContainerMetrics: true}))

	got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=db-0"))
	if got.Source != "prometheus" || got.State != historyOK || got.Since != nil {
		t.Fatalf("source %q state %q since %v", got.Source, got.State, got.Since)
	}
	if v := got.Containers[0].CPU[0]; v == nil || *v != 0.25 {
		t.Errorf("first cpu point = %v", v)
	}
	got = decodeHistory(t, historyRequest(t, h, cs, "", "kind=statefulset&namespace=shop&name=db"))
	if v := got.Total.Memory[0]; v == nil {
		t.Error("no first memory point")
	} else {
		approx(t, "first memory point", *v, 1<<20)
	}
	found := false
	for _, q := range *queries {
		if strings.Contains(q, `pod=~"db-[0-9]+"`) {
			found = true
		}
	}
	if !found {
		t.Errorf("no query by the StatefulSet's pod names in %q", *queries)
	}

	// A Prometheus without container metrics leaves pods to KubeGlass's history.
	h.metricsProvider = metrics.NewSwitch(metrics.NewMixed(nil, pc, metrics.PrometheusInfo{NodeMetrics: true}))
	if got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=pod&namespace=shop&name=db-0")); got.Source != "metrics-server" {
		t.Errorf("source = %q, want metrics-server", got.Source)
	}
}

func TestMetricsSource(t *testing.T) {
	t.Parallel()
	pc, _ := fakePrometheus(t)
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	ms, err := metrics.NewK8sMetricsClient(fake.NewClientset(), &rest.Config{Host: "https://localhost:6443"})
	if err != nil {
		t.Fatal(err)
	}
	h.metricsProvider = metrics.NewSwitch(metrics.NewMixed(ms, pc, metrics.PrometheusInfo{Location: "monitoring/prometheus", ContainerMetrics: true}))

	cs := fake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = false
		return true, review, nil
	})
	get := func(cluster, user string) MetricsSource {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/metrics/source", nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, User: user, Clientset: cs}))
		rec := httptest.NewRecorder()
		h.handleMetricsSource(rec, req)
		requireStatus(t, rec, http.StatusOK)
		var body struct{ Data MetricsSource }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	// No discovery in tests: metrics-server counts as there until the
	// sampler finds otherwise.
	src := get("test-context", "")
	if src.Pods != "prometheus" || src.Nodes != "metrics-server" || src.Prometheus == nil || src.Prometheus.Location != "monitoring/prometheus" || src.HistoryHours != 24 {
		t.Fatalf("default cluster: %+v", src)
	}
	if src := get("test-context", "source-bob"); src.Prometheus != nil {
		t.Errorf("a user who can't list every pod sees the Prometheus: %+v", src.Prometheus)
	}
	if src := get("other", ""); src.Prometheus != nil || src.Pods != "metrics-server" {
		t.Errorf("another cluster: %+v", src)
	}
}

func TestHistoryPointsMarshalNaNAsNull(t *testing.T) {
	t.Parallel()
	b, err := json.Marshal(historyPoints{0.1, math.NaN(), 123456789, math.Inf(1)})
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "[0.1,null,1.23457e+08,null]" {
		t.Errorf("json = %s", b)
	}
}
