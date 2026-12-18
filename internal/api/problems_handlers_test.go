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
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	appsv1 "k8s.io/api/apps/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/problems"
	"github.com/kubeglass/kubeglass/internal/status"
)

func TestProblemsEndpoint(t *testing.T) {
	for _, cached := range []bool{true, false} {
		h, router := testAPIRouter(t, objectsFixtures()...)
		if !cached {
			k8s.DisableListCacheForTest(h.kubeManager)
		}
		rec := apiGet(t, router, "/api/v1/problems?namespace=shop")
		if rec.Code != http.StatusOK {
			t.Fatalf("cached=%v: %d %s", cached, rec.Code, rec.Body)
		}
		var res problems.Result
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		// The crash-looping pod; the scaled-down Deployment and the Secret are fine.
		if len(res.Rows) != 1 || res.Rows[0].Kind != "Pod" || res.Rows[0].Name != "web-1" || res.Rows[0].Summary.Problem != "CrashLoop" || res.Rows[0].Count != 1 {
			t.Errorf("cached=%v: rows = %+v", cached, res.Rows)
		}
	}
	// The whole cluster's answer counts its nodes.
	ready := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1"}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}}
	down := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n2"}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionFalse}}}}
	_, router := testAPIRouter(t, ready, down)
	rec := apiGet(t, router, "/api/v1/problems")
	var res problems.Result
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res.Nodes == nil || *res.Nodes != (problems.NodeCounts{Ready: 1, Total: 2}) {
		t.Errorf("nodes = %+v, want 1 of 2 ready", res.Nodes)
	}
	if rec := apiGet(t, router, "/api/v1/problems?namespace=Bad_NS"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad namespace: %d", rec.Code)
	}
}

func TestContextProblemsShape(t *testing.T) {
	_, router := testAPIRouter(t, objectsFixtures()...)
	rec := apiGet(t, router, "/api/v1/contexts/problems")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	var out []ContextProblems
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v\n%s", err, rec.Body)
	}
	for _, c := range out {
		// Fake clusters can't answer /healthz, so each is unreachable with a reason.
		if c.Context == "" || c.Reachable || c.Error == "" || c.Problems == nil || c.Alerts == nil {
			t.Errorf("entry = %+v", c)
		}
	}
}

// Firing alerts go on the row of the object they name, or in alerts.
func TestProblemsIncludeFiringAlerts(t *testing.T) {
	am := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`[
			{"labels":{"alertname":"KubePodCrashLooping","severity":"warning","namespace":"shop","pod":"web-1"},"annotations":{"summary":"Pod is crash looping."},"startsAt":"2026-10-04T10:00:00Z","status":{"state":"active"}},
			{"labels":{"alertname":"KubeQuotaAlmostFull","severity":"warning","namespace":"shop"},"annotations":{"description":"Quota almost full."},"startsAt":"2026-10-04T10:00:00Z","status":{"state":"active"}},
			{"labels":{"alertname":"Watchdog","severity":"none"},"status":{"state":"active"}}
		]`))
	}))
	defer am.Close()
	h, router := testAPIRouter(t, objectsFixtures()...)
	h.alertManager = metrics.NewAlertManagerWithContext(t.Context(), metrics.AlertManagerConfig{
		Endpoint: func(context.Context) (string, *http.Client, error) { return am.URL, am.Client(), nil },
	})
	if err := h.alertManager.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}

	rec := apiGet(t, router, "/api/v1/problems?namespace=shop")
	var res problems.Result
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	var pod *problems.Row
	for i, r := range res.Rows {
		if r.Name == "web-1" {
			pod = &res.Rows[i]
		}
	}
	if pod == nil || pod.UID != "pod-web-1" || pod.Summary.Problem != "CrashLoop" || len(pod.Alerts) != 1 ||
		pod.Alerts[0].Name != "KubePodCrashLooping" || pod.Alerts[0].Summary != "Pod is crash looping." {
		t.Errorf("rows = %+v, want the pod's crash loop with its alert", res.Rows)
	}
	if len(res.Alerts) != 1 || res.Alerts[0].Name != "KubeQuotaAlmostFull" || res.Alerts[0].Summary != "Quota almost full." {
		t.Errorf("alerts = %+v", res.Alerts)
	}
}

// Until the Alertmanager has answered once, its alerts are unanswered, not
// an empty list: the page took that for "nothing firing" and announced
// every alert as new on the next poll.
func TestProblemsAlertsUnansweredUntilFirstRefresh(t *testing.T) {
	alertsUnanswered := func(t *testing.T, endpoint metrics.AlertmanagerEndpoint, refresh bool) bool {
		t.Helper()
		h, router := testAPIRouter(t, objectsFixtures()...)
		h.alertManager = metrics.NewAlertManagerWithContext(t.Context(), metrics.AlertManagerConfig{Endpoint: endpoint})
		if refresh {
			_ = h.alertManager.Refresh(t.Context())
		}
		var res problems.Result
		if err := json.Unmarshal(apiGet(t, router, "/api/v1/problems?namespace=shop").Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		return slices.Contains(res.Unanswered, "alerts")
	}
	// The first refresh hasn't come back yet.
	waiting := func(ctx context.Context) (string, *http.Client, error) { <-ctx.Done(); return "", nil, ctx.Err() }
	if !alertsUnanswered(t, waiting, false) {
		t.Error("alerts answered before the Alertmanager did")
	}
	// The Alertmanager can't be reached: still no answer.
	failing := func(context.Context) (string, *http.Client, error) { return "", nil, errors.New("connection refused") }
	if !alertsUnanswered(t, failing, true) {
		t.Error("alerts answered after a failed refresh")
	}
	// None configured is an answer: nothing fires.
	none := func(context.Context) (string, *http.Client, error) { return "", nil, nil }
	if alertsUnanswered(t, none, true) {
		t.Error("alerts unanswered with no Alertmanager to ask")
	}
}

// A cluster's counts add up its rows and its alerts, as the Overview does.
func TestProblemCountsIncludeAlerts(t *testing.T) {
	res := problems.Result{
		Rows: []problems.Row{
			{Summary: status.Summary{Tone: status.ToneError}},
			{Summary: status.Summary{Tone: status.ToneWarn}},
		},
		Alerts: []problems.AlertRow{{Name: "TargetDown", Tone: status.ToneError}, {Name: "KubeQuotaAlmostFull", Tone: status.ToneWarn}},
		Nodes:  &problems.NodeCounts{Ready: 2, Total: 3},
	}
	if got := problemCounts(res); got.Error != 2 || got.Warn != 2 || got.Nodes == nil || *got.Nodes != (problems.NodeCounts{Ready: 2, Total: 3}) {
		t.Errorf("counts = %+v, want 2 errors, 2 warnings and the nodes", got)
	}
}

// A cluster that answers but whose kinds the user may not list says which,
// so the Clusters page doesn't call it healthy for having no problems.
func TestContextProblemsNameForbiddenKinds(t *testing.T) {
	forbidden := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/healthz" {
			_, _ = w.Write([]byte("ok"))
			return
		}
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`))
	}))
	t.Cleanup(func() {
		forbidden.CloseClientConnections()
		forbidden.Close()
	})
	h := testAPIHandler(t)
	cs, dyn := realClients(t, forbidden.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "namespace-only", cs, dyn)

	got := h.contextProblems(t.Context(), "namespace-only")
	if !got.Reachable || got.Counts.Error+got.Counts.Warn != 0 {
		t.Fatalf("entry = %+v, want reachable with no problems counted", got)
	}
	if !slices.Contains(got.Unavailable, "pods") || !slices.Contains(got.Unavailable, "deployments") {
		t.Errorf("unavailable = %v, want pods and deployments", got.Unavailable)
	}
}

// On a first start the change before a crash can be a rollout KubeGlass
// never saw, read from the Deployment's ReplicaSets, and it can be undone.
// The cluster CA every pod mounts is never the cause.
func TestProblemsLinkACrashToTheRolloutBeforeIt(t *testing.T) {
	began := time.Now().Add(-5 * time.Minute).Truncate(time.Second)
	yes := true
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "dep-web"},
		Spec: appsv1.DeploymentSpec{Replicas: ptr.To[int32](1), Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "app", Image: "shop:2"}},
			Volumes: []corev1.Volume{{Name: "kube-api-access", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{
				{ConfigMap: &corev1.ConfigMapProjection{LocalObjectReference: corev1.LocalObjectReference{Name: "kube-root-ca.crt"}}},
			}}}}},
		}}},
	}
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: "web-2", Namespace: "shop", UID: "rs-web-2",
		OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "dep-web", Controller: &yes}},
	}}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "web-2-x", Namespace: "shop", UID: "pod-web-2-x",
			OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-2", UID: "rs-web-2", Controller: &yes}},
		},
		Spec: deploy.Spec.Template.Spec,
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(began)}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", RestartCount: 5, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}}},
		},
	}
	h, router := testAPIRouter(t, deploy, rs, pod)
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	h.SetChanges(mgr)
	mgr.Use("test-context").Seed([]changes.Change{
		{Time: began.Add(-48 * time.Hour), Action: "created", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "web", UID: "dep-web", Source: changes.SourceMetadata},
		{
			Time: began.Add(-time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "web", UID: "dep-web",
			Source: changes.SourceReplicaSets, Revision: 2, Manager: "kubectl-set", Revertible: true, Undo: &changes.Undo{Patch: []byte(`{}`), Expect: []byte(`{}`)},
			Fields: []changes.FieldChange{{Path: "spec.template.spec.containers[app].image", Old: "shop:1", New: "shop:2"}},
		},
		// k3s rewrote the CA bundle after the rollout.
		{Time: began.Add(-30 * time.Second), Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "kube-root-ca.crt", Source: changes.SourceMetadata, FieldsUnknown: true},
	})

	rec := apiGet(t, router, "/api/v1/problems?namespace=shop")
	var res problems.Result
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if len(res.Rows) != 1 || res.Rows[0].Change == nil {
		t.Fatalf("rows = %+v, want the Deployment with the change before it", res.Rows)
	}
	c := res.Rows[0].Change
	if c.Kind != "Deployment" || c.Revision != 2 || c.Source != changes.SourceReplicaSets || !c.Revertible || c.Fields[0].New != "shop:2" {
		t.Errorf("change = %+v, want the rollout of revision 2", c)
	}
}

// A scale that made the pod in view, or came just after it started, isn't
// what came before its crash loop, and Revert on the banner didn't undo
// what broke it: the template change before it is.
func TestProblemsDontNameAScaleAsTheChangeBeforeACrashLoop(t *testing.T) {
	began := time.Now().Add(-5 * time.Minute).Truncate(time.Second)
	yes := true
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "crashy", Namespace: "shop", UID: "dep-crashy"},
		Spec: appsv1.DeploymentSpec{Replicas: ptr.To[int32](1), Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "app", Image: "busybox:1.36", Command: []string{"sh", "-c", "exit 1"}}},
		}}},
	}
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: "crashy-8", Namespace: "shop", UID: "rs-crashy-8",
		OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "crashy", UID: "dep-crashy", Controller: &yes}},
	}}
	// The pod the scale up made.
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "crashy-8-x", Namespace: "shop", UID: "pod-crashy-8-x",
			OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "crashy-8", UID: "rs-crashy-8", Controller: &yes}},
		},
		Spec: deploy.Spec.Template.Spec,
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(began)}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", RestartCount: 5, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}}},
		},
	}
	h, router := testAPIRouter(t, deploy, rs, pod)
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	h.SetChanges(mgr)
	scale := func(at time.Duration, from, to string) changes.Change {
		return changes.Change{
			Time: began.Add(at), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "crashy", UID: "dep-crashy",
			Manager: "kubeglass", Revertible: true, Undo: &changes.Undo{Patch: []byte(`{}`), Expect: []byte(`{}`)},
			Fields: []changes.FieldChange{{Path: "spec.replicas", Old: from, New: to}},
		}
	}
	mgr.Use("test-context").Seed([]changes.Change{
		// The rollout that broke it, two hours before.
		{
			Time: began.Add(-2 * time.Hour), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "crashy", UID: "dep-crashy",
			Source: changes.SourceReplicaSets, Revision: 8, Manager: "kubectl-patch", Revertible: true, Undo: &changes.Undo{Patch: []byte(`{}`), Expect: []byte(`{}`)},
			Fields: []changes.FieldChange{{Path: "spec.template.spec.containers[app].command", Old: "", New: "exit 1"}},
		},
		scale(-20*time.Second, "1", "2"),
		scale(10*time.Second, "2", "1"),
	})

	rec := apiGet(t, router, "/api/v1/problems?namespace=shop")
	var res problems.Result
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if len(res.Rows) != 1 || res.Rows[0].Change == nil {
		t.Fatalf("rows = %+v, want the Deployment with a change before it", res.Rows)
	}
	if c := res.Rows[0].Change; c.Revision != 8 || len(c.Fields) != 1 || c.Fields[0].Path != "spec.template.spec.containers[app].command" {
		t.Errorf("change = %+v, want the template change of revision 8, not a scale", c)
	}
}

// The change before a problem is the newest the user may see: a newer
// Helm release change, for someone who can't list Secrets, doesn't hide
// the Deployment's.
func TestProblemChangeIsTheNewestTheUserMaySee(t *testing.T) {
	const cluster = "finder-rbac-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	began := time.Now().Add(-5 * time.Minute)
	mgr.Use(cluster).Seed([]changes.Change{
		{
			Time: began.Add(-time.Hour), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "web", Source: changes.SourceReplicaSets, Revision: 2,
			Fields: []changes.FieldChange{{Path: "spec.template.spec.containers[app].image", Old: "1", New: "2"}},
		},
		{Time: began.Add(-time.Minute), Action: "updated", Group: changes.HelmGroup, Resource: changes.HelmResource, Kind: changes.HelmKind, Namespace: "shop", Name: "web", Source: changes.SourceHelm, Revision: 3},
	})
	cs := fake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = review.Spec.ResourceAttributes.Resource != "secrets"
		return true, review, nil
	})
	h := &Handler{changes: mgr}
	find := h.changeFinder(t.Context(), &k8s.Clients{Context: cluster, User: "dave", Clientset: cs})
	c := find([]problems.ObjectKey{
		{Resource: "deployments", Namespace: "shop", Name: "web"},
		{Resource: changes.HelmResource, Namespace: "shop", Name: "web"},
	}, began.Add(-24*time.Hour), began.Add(time.Minute), true)
	if c == nil || c.Kind != "Deployment" || c.Revision != 2 {
		t.Fatalf("change = %+v, want the Deployment's", c)
	}
}

// failingLists has h's lists of resources ("*" for all) fail with err,
// without an answer from the API server.
func failingLists(t *testing.T, h *Handler, err error, resources ...string) {
	t.Helper()
	k8s.DisableListCacheForTest(h.kubeManager)
	dyn, ok := h.kubeManager.DynamicClient().(*dynamicfake.FakeDynamicClient)
	if !ok {
		t.Fatalf("dynamic client is %T", h.kubeManager.DynamicClient())
	}
	for _, r := range resources {
		dyn.PrependReactor("list", r, func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, err })
	}
}

// One list that broke off doesn't hide what the others found: problems
// and the map answer with their rows and name what they couldn't check.
func TestProblemsAndMapAnswerWhatTheOtherListsFound(t *testing.T) {
	h, router := testAPIRouter(t, objectsFixtures()...)
	failingLists(t, h, errors.New(`Get "https://10.0.0.1:6443/api/v1/configmaps": http2: client connection lost`), "jobs", "configmaps")
	rec := apiGet(t, router, "/api/v1/problems?namespace=shop")
	var res problems.Result
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("problems: %d %s", rec.Code, rec.Body)
	}
	if len(res.Rows) != 1 || res.Rows[0].Name != "web-1" || !slices.Contains(res.Unanswered, "jobs") || slices.Contains(res.Unavailable, "jobs") {
		t.Errorf("problems: rows %+v, unanswered %v, unavailable %v", res.Rows, res.Unanswered, res.Unavailable)
	}
	rec = apiGet(t, router, "/api/v1/graph?namespace=shop")
	var g struct {
		Nodes       []json.RawMessage `json:"nodes"`
		Unavailable []string          `json:"unavailable"`
		Unanswered  []string          `json:"unanswered"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &g); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("graph: %d %s", rec.Code, rec.Body)
	}
	if len(g.Nodes) == 0 || !slices.Contains(g.Unanswered, "jobs") || !slices.Contains(g.Unanswered, "configmaps") || len(g.Unavailable) != 0 {
		t.Errorf("graph: %d nodes, unanswered %v, unavailable %v", len(g.Nodes), g.Unanswered, g.Unavailable)
	}
}

// A kubeconfig credential plugin that fails (an expired cloud login) is
// said to be that, not an API server that didn't answer.
func TestProblemsSayWhenTheCredentialsFailed(t *testing.T) {
	plugin := errors.New(`Get "https://eks.example.com/api/v1/pods": getting credentials: exec: executable aws failed with exit code 255`)
	for _, path := range []string{"/api/v1/problems", "/api/v1/graph", "/api/v1/namespaces/shop/pods"} {
		h, router := testAPIRouter(t, objectsFixtures()...)
		failingLists(t, h, plugin, "*")
		h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("list", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, plugin })
		rec := apiGet(t, router, path)
		var body struct{ Error, Message string }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if rec.Code != http.StatusBadGateway || body.Error != ErrCodeCredentialsFailed || !strings.Contains(body.Message, "couldn't get credentials") || !strings.HasSuffix(body.Message, ": exec: executable aws failed with exit code 255") {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}
