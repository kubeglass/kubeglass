// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/kube"
	kubefake "helm.sh/helm/v4/pkg/kube/fake"
	"helm.sh/helm/v4/pkg/release/common"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage"
	"helm.sh/helm/v4/pkg/storage/driver"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/resource"
	"k8s.io/client-go/kubernetes/fake"
	restfake "k8s.io/client-go/rest/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// renderedObject is an object of a rendered manifest whose API server
// answers status with body, and records what it was sent.
func renderedObject(t *testing.T, kind, name string, status int, body string, sent *[]*http.Request, mu *sync.Mutex) *resource.Info {
	t.Helper()
	gvk := schema.GroupVersionKind{Group: "", Version: "v1", Kind: kind}
	client := &restfake.RESTClient{
		NegotiatedSerializer: resource.UnstructuredPlusDefaultContentConfig().NegotiatedSerializer,
		GroupVersion:         gvk.GroupVersion(),
		Client: restfake.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
			mu.Lock()
			*sent = append(*sent, req)
			mu.Unlock()
			return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
		}),
	}
	obj := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": kind, "metadata": map[string]any{"name": name, "namespace": "shop"}}}
	return &resource.Info{
		Client:    client,
		Mapping:   &meta.RESTMapping{Resource: gvk.GroupVersion().WithResource(strings.ToLower(kind) + "s"), GroupVersionKind: gvk, Scope: meta.RESTScopeNamespace},
		Namespace: "shop",
		Name:      name,
		Object:    obj,
	}
}

func TestCheckRenderedReportsWhatTheAPIServerRefuses(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var sent []*http.Request
	ok := renderedObject(t, "ConfigMap", "web", http.StatusOK, `{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"web"}}`, &sent, &mu)
	bad := renderedObject(t, "Service", "web", http.StatusUnprocessableEntity,
		`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"Service \"web\" is invalid: spec.type: Unsupported value: \"Bogus\"","reason":"Invalid","code":422}`, &sent, &mu)
	ac := &action.Configuration{KubeClient: &kubefake.FailingKubeClient{DummyResources: kube.ResourceList{ok, bad}}}
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}}), nil))

	got := h.checkRendered(context.Background(), ac, "shop", "kind: Service\n", true)
	if got.Checked != 2 || got.Skipped != "" || len(got.Problems) != 1 {
		t.Fatalf("check = %+v", got)
	}
	if p := got.Problems[0]; p.Kind != "Service" || p.Name != "web" || p.Message != `Service "web" is invalid: spec.type: Unsupported value: "Bogus"` {
		t.Errorf("problem = %+v", p)
	}
	for _, req := range sent {
		q := req.URL.Query()
		if req.Method != http.MethodPatch || q.Get("dryRun") != "All" || q.Get("fieldManager") != "helm" || q.Get("force") != "true" ||
			req.Header.Get("Content-Type") != "application/apply-patch+yaml" {
			t.Errorf("sent %s %s (%s), want a forced server-side apply dry run as helm", req.Method, req.URL, req.Header.Get("Content-Type"))
		}
	}
}

func TestCheckRenderedSkipsWhatItCantCheck(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var sent []*http.Request
	obj := renderedObject(t, "ConfigMap", "web", http.StatusOK, `{}`, &sent, &mu)
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	req := context.Background()

	// The install creates the namespace; nothing in it can be checked before.
	got := h.checkRendered(req, &action.Configuration{KubeClient: &kubefake.FailingKubeClient{DummyResources: kube.ResourceList{obj}}}, "shop", "kind: ConfigMap\n", false)
	if got.Checked != 0 || got.Skipped != "namespace" || len(sent) != 0 {
		t.Errorf("new namespace: %+v, %d sent", got, len(sent))
	}

	got = h.checkRendered(req, &action.Configuration{KubeClient: &kubefake.FailingKubeClient{BuildError: errors.New(`no matches for kind "ServiceMonitor"`)}}, "shop", "kind: ServiceMonitor\n", false)
	if got.Skipped != "error" || !strings.Contains(got.Unchecked, "ServiceMonitor") {
		t.Errorf("unknown kind: %+v", got)
	}

	if got := h.checkRendered(req, &action.Configuration{}, "shop", "  \n", false); got.Checked != 0 || got.Skipped != "" {
		t.Errorf("empty manifest: %+v", got)
	}

	// Little time left in the request: the check would outlast it.
	soon, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	got = h.checkRendered(soon, &action.Configuration{KubeClient: &kubefake.FailingKubeClient{DummyResources: kube.ResourceList{obj}}}, "default", "kind: ConfigMap\n", false)
	if got.Checked != 0 || got.Skipped != "time" || got.Unchecked != noTimeToCheck || len(sent) != 0 {
		t.Errorf("a second left: %+v, %d sent", got, len(sent))
	}
}

// The objects are checked in parallel, each before the request ends: the
// request's end stops those waiting on the API server and says so, not as
// the objects' problems, and objects skipped for a namespace that doesn't
// exist yet say so too. Run with -race.
func TestCheckRenderedSkipsSafelyWhileCheckingInParallel(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var sent []*http.Request
	// The API server answers nothing; the first request ends the request.
	stuck := func(name, namespace string) *resource.Info {
		info := renderedObject(t, "ConfigMap", name, http.StatusOK, `{}`, &sent, &mu)
		info.Namespace = namespace
		info.Client = &restfake.RESTClient{
			NegotiatedSerializer: resource.UnstructuredPlusDefaultContentConfig().NegotiatedSerializer,
			GroupVersion:         info.Mapping.GroupVersionKind.GroupVersion(),
			Client: restfake.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
				cancel()
				<-req.Context().Done()
				return nil, req.Context().Err()
			}),
		}
		return info
	}
	list := kube.ResourceList{}
	for i := range 6 {
		list = append(list, stuck(fmt.Sprintf("a%d", i), "kube-public"))
	}
	for i := range 20 {
		list = append(list, stuck(fmt.Sprintf("b%d", i), "shop"))
	}
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))

	got := h.checkRendered(ctx, &action.Configuration{KubeClient: &kubefake.FailingKubeClient{DummyResources: list}}, "shop", "kind: ConfigMap\n", false)
	if got.Checked != 6 || len(got.Problems) != 0 || (got.Skipped != "namespace" && got.Skipped != "time") {
		t.Errorf("check = %+v", got)
	}
	if got.Skipped == "time" && got.Unchecked != ranOutOfTime {
		t.Errorf("unchecked = %q", got.Unchecked)
	}
}

// A server-side apply that another field manager's fields would change
// fails with 409 unless it forces them, as the API server answers.
func conflictingObject(t *testing.T, sent *[]*http.Request, mu *sync.Mutex) *resource.Info {
	t.Helper()
	info := renderedObject(t, "Deployment", "web", http.StatusOK, `{}`, sent, mu)
	info.Client = &restfake.RESTClient{
		NegotiatedSerializer: resource.UnstructuredPlusDefaultContentConfig().NegotiatedSerializer,
		GroupVersion:         info.Mapping.GroupVersionKind.GroupVersion(),
		Client: restfake.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
			mu.Lock()
			*sent = append(*sent, req)
			mu.Unlock()
			status, body := http.StatusOK, `{"apiVersion":"v1","kind":"Deployment","metadata":{"name":"web"}}`
			if req.URL.Query().Get("force") != "true" {
				status, body = http.StatusConflict, `{"kind":"Status","apiVersion":"v1","status":"Failure","message":"Apply failed with 1 conflict: conflict with \"kubectl-scale\" using apps/v1: .spec.replicas","reason":"Conflict","details":{"causes":[{"reason":"FieldManagerConflict","message":"conflict with \"kubectl-scale\" using apps/v1","field":".spec.replicas"}]},"code":409}`
			}
			return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
		}),
	}
	return info
}

// Helm upgrades a release it installed with server-side apply (every one
// KubeGlass installs) without forcing conflicts, so the check doesn't
// force them either: a field kubectl scale took makes the upgrade fail,
// and the check says so, naming the field and who owns it.
func TestCheckRenderedReportsFieldsOtherManagersOwn(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var sent []*http.Request
	ac := &action.Configuration{KubeClient: &kubefake.FailingKubeClient{DummyResources: kube.ResourceList{conflictingObject(t, &sent, &mu)}}}
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}}), nil))

	got := h.checkRendered(context.Background(), ac, "shop", "kind: Deployment\n", false)
	if len(sent) != 1 || sent[0].URL.Query().Get("force") != "false" {
		t.Fatalf("sent %v, want one apply that doesn't force conflicts", sent)
	}
	if len(got.Problems) != 1 {
		t.Fatalf("check = %+v, want the conflict", got)
	}
	if c := got.Problems[0].Conflicts; len(c) != 1 || c[0].Field != ".spec.replicas" || c[0].Manager != "kubectl-scale" {
		t.Errorf("conflicts = %+v, want .spec.replicas owned by kubectl-scale", c)
	}

	// Taking the fields over, as the upgrade will with forceConflicts.
	if got := h.checkRendered(context.Background(), ac, "shop", "kind: Deployment\n", true); len(got.Problems) != 0 || got.Checked != 1 {
		t.Errorf("forced: %+v, want it accepted", got)
	}
}

// A conflict's manager is quoted as Go quotes it, and may be followed by
// its subresource and API version; the name is read whole, quotes in it too.
func TestFieldConflictsReadsTheManagerWhole(t *testing.T) {
	t.Parallel()
	cause := func(message string) metav1.StatusCause {
		return metav1.StatusCause{Type: metav1.CauseTypeFieldManagerConflict, Message: message, Field: ".spec.replicas"}
	}
	err := &apierrors.StatusError{ErrStatus: metav1.Status{Reason: metav1.StatusReasonConflict, Details: &metav1.StatusDetails{Causes: []metav1.StatusCause{
		cause(`conflict with "kubectl-scale" using apps/v1`),
		cause(`conflict with "deploy \"blue\" tool" using apps/v1 at 2026-10-15T10:00:00Z`),
		cause(`conflict with "kubectl" with subresource "scale" using autoscaling/v1`),
		cause(`conflict with "helm"`),
		cause(`conflict with someone`),
		{Type: metav1.CauseTypeFieldValueInvalid, Message: `conflict with "not-a-conflict"`, Field: ".spec"},
	}}}}
	var managers []string
	for _, c := range fieldConflicts(err) {
		managers = append(managers, c.Manager)
	}
	want := []string{"kubectl-scale", `deploy "blue" tool`, "kubectl", "helm", ""}
	if fmt.Sprint(managers) != fmt.Sprint(want) {
		t.Errorf("managers = %q, want %q", managers, want)
	}
}

// The check forces conflicts where the upgrade overwrites them: a release
// Helm 3 installed (client-side apply) gets a three-way merge, and one
// applied server-side takes them only when asked to.
func TestConflictsForced(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		method string
		asked  bool
		want   bool
	}{
		{"ssa", false, false},
		{"ssa", true, true},
		{"csa", false, true},
		{"", false, true},
	} {
		if got := conflictsForced(tc.method, tc.asked); got != tc.want {
			t.Errorf("conflictsForced(%q, %v) = %v, want %v", tc.method, tc.asked, got, tc.want)
		}
	}
}

// Helm refuses forceConflicts for a release it upgrades with client-side
// apply, after recording a failed revision; the upgrade asks for it only
// where Helm applies server-side.
func TestUpgradeForcesConflictsOnlyWithServerSideApply(t *testing.T) {
	t.Parallel()
	ac := &action.Configuration{Releases: storage.Init(driver.NewMemory())}
	for _, rel := range []*rv1.Release{
		{Name: "web", Namespace: "shop", Version: 1, ApplyMethod: "ssa", Info: &rv1.Info{Status: common.StatusDeployed}},
		{Name: "legacy", Namespace: "shop", Version: 3, ApplyMethod: "csa", Info: &rv1.Info{Status: common.StatusDeployed}},
	} {
		if err := ac.Releases.Create(rel); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name  string
		asked bool
		want  bool
	}{
		{"web", true, true},
		{"web", false, false},
		{"legacy", true, false},
		{"missing", true, false},
	} {
		if got := upgradeForcesConflicts(ac, tc.name, tc.asked); got != tc.want {
			t.Errorf("%s, asked %v: %v, want %v", tc.name, tc.asked, got, tc.want)
		}
	}
}
