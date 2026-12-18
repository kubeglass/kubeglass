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

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

var (
	testArgoAppGVR = schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}
	testFluxKsGVR  = schema.GroupVersionResource{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}
)

// gitopsRouter serves the GitOps routes on a cluster with Argo CD and Flux
// holding objs (JSON, decoded as the dynamic client does), as user.
func gitopsRouter(t *testing.T, user string, objs ...string) (http.Handler, *fakedynamic.FakeDynamicClient) {
	t.Helper()
	router, dc, _ := gitopsRouterWith(t, user, nil, objs...)
	return router, dc
}

// gitopsRouterWith is gitopsRouter with core objects too, such as events.
func gitopsRouterWith(t *testing.T, user string, core []runtime.Object, objs ...string) (http.Handler, *fakedynamic.FakeDynamicClient, *fake.Clientset) {
	t.Helper()
	return gitopsRouterOn(t, user, true, true, core, objs...)
}

// gitopsRouterOn is gitopsRouterWith on a cluster with Argo CD (argo),
// Flux (flux) or both.
func gitopsRouterOn(t *testing.T, user string, argo, flux bool, core []runtime.Object, objs ...string) (http.Handler, *fakedynamic.FakeDynamicClient, *fake.Clientset) {
	t.Helper()
	var controllers []runtime.Object
	var served []*metav1.APIResourceList
	if argo {
		controllers = append(controllers, &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: "argocd"}, Status: appsv1.DeploymentStatus{AvailableReplicas: 1}})
		served = append(served, &metav1.APIResourceList{GroupVersion: "argoproj.io/v1alpha1", APIResources: []metav1.APIResource{{Name: "applications", Kind: "Application"}}})
	}
	if flux {
		controllers = append(controllers, &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "kustomize-controller", Namespace: "flux-system"}, Status: appsv1.DeploymentStatus{AvailableReplicas: 1}})
		served = append(served, &metav1.APIResourceList{GroupVersion: "kustomize.toolkit.fluxcd.io/v1", APIResources: []metav1.APIResource{{Name: "kustomizations", Kind: "Kustomization"}}})
	}
	cs := fake.NewSimpleClientset(append(controllers, core...)...)
	cs.Resources = append(cs.Resources, served...)
	decoded := make([]runtime.Object, 0, len(objs))
	for _, doc := range objs {
		u := &unstructured.Unstructured{}
		if err := u.UnmarshalJSON([]byte(doc)); err != nil {
			t.Fatal(err)
		}
		decoded = append(decoded, u)
	}
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		testArgoAppGVR: "ApplicationList",
		{Group: "argoproj.io", Version: "v1alpha1", Resource: "appprojects"}: "AppProjectList",
		testFluxKsGVR: "KustomizationList",
		{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:            "HelmReleaseList",
		{Group: "helm.toolkit.fluxcd.io", Version: "v2beta1", Resource: "helmreleases"}:       "HelmReleaseList",
		{Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "gitrepositories"}:       "GitRepositoryList",
		{Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "helmrepositories"}:      "HelmRepositoryList",
		{Group: "source.toolkit.fluxcd.io", Version: "v1beta2", Resource: "helmrepositories"}: "HelmRepositoryList",
		{Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "ocirepositories"}:       "OCIRepositoryList",
		{Group: "source.toolkit.fluxcd.io", Version: "v1beta2", Resource: "ocirepositories"}:  "OCIRepositoryList",
	}, decoded...)

	mux := http.NewServeMux()
	NewGitOpsProviderHandler(k8s.NewTestKubeManager(cs, dc)).RegisterRoutes(mux)
	// The session's cluster's clients, as the clients middleware makes
	// them: acting as the user, or as the identity they act as.
	withClients := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := &k8s.Clients{Context: "test-context", User: user, Clientset: cs, Dynamic: dc}
		if asUser, _ := middleware.ActAs(r.Context()); asUser != "" {
			c.User, c.ActAs = asUser, true
		}
		mux.ServeHTTP(w, r.WithContext(k8s.WithClients(r.Context(), c)))
	})
	signedIn := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		middleware.ImpersonationMiddleware(withClients).ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), middleware.ContextKeyUserID, user)))
	})
	return signedIn, dc, cs
}

const manualShop = `{
  "apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
  "metadata": {"name": "shop", "namespace": "argocd"},
  "spec": {"source": {"repoURL": "https://github.com/org/shop", "targetRevision": "main"}},
  "status": {"history": [
    {"id": 4, "revision": "aaaa", "deployedAt": "2026-10-01T10:00:00Z", "source": {"repoURL": "https://github.com/org/shop", "targetRevision": "main"}},
    {"id": 5, "revision": "bbbb", "deployedAt": "2026-10-02T10:00:00Z", "source": {"repoURL": "https://github.com/org/shop", "targetRevision": "main"}}
  ]}
}`

func sentOperation(t *testing.T, dc *fakedynamic.FakeDynamicClient) map[string]any {
	t.Helper()
	for _, a := range dc.Actions() {
		if p, ok := a.(k8stesting.PatchAction); ok {
			var patch struct{ Operation map[string]any }
			if err := json.Unmarshal(p.GetPatch(), &patch); err != nil {
				t.Fatal(err)
			}
			return patch.Operation
		}
	}
	t.Fatal("no patch sent")
	return nil
}

func TestGitOpsRollback_AsTheSignedInUser(t *testing.T) {
	t.Parallel()
	router, dc := gitopsRouter(t, "alice", manualShop)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/argocd/shop/rollback?revision=4", nil))
	requireStatus(t, rec, http.StatusOK)

	op := sentOperation(t, dc)
	if user := op["initiatedBy"].(map[string]any)["username"]; user != "alice" {
		t.Errorf("initiatedBy = %v, want alice", user)
	}
	sync := op["sync"].(map[string]any)
	if sync["revision"] != "aaaa" || sync["prune"] != nil {
		t.Errorf("sync = %v, want revision aaaa without prune", sync)
	}
}

func TestGitOpsRollback_ActAsAndPrune(t *testing.T) {
	t.Parallel()
	router, dc := gitopsRouter(t, "alice", manualShop)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/argocd/shop/rollback?revision=5&prune=true", nil)
	req.Header.Set("X-Impersonate-User", "bob")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)

	op := sentOperation(t, dc)
	if user := op["initiatedBy"].(map[string]any)["username"]; user != "alice as bob" {
		t.Errorf("initiatedBy = %v, want alice as bob", user)
	}
	if sync := op["sync"].(map[string]any); sync["prune"] != true || sync["revision"] != "bbbb" {
		t.Errorf("sync = %v, want prune and revision bbbb", sync)
	}
}

func TestGitOpsRollback_RefusedWhileAutoSyncIsOn(t *testing.T) {
	t.Parallel()
	auto := strings.Replace(manualShop, `"spec": {`, `"spec": {"syncPolicy": {"automated": {"selfHeal": true}},`, 1)
	router, dc := gitopsRouter(t, "alice", auto)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/argocd/shop/rollback?revision=4", nil))
	requireStatus(t, rec, http.StatusConflict)
	if body := rec.Body.String(); !strings.Contains(body, "Turn off auto-sync") {
		t.Errorf("body = %s, want what to do", body)
	}
	for _, a := range dc.Actions() {
		if a.GetVerb() == "patch" {
			t.Fatal("patched an application with auto-sync on")
		}
	}
}

func TestGitOpsRollback_ForbiddenByRBAC(t *testing.T) {
	t.Parallel()
	router, dc := gitopsRouter(t, "alice", manualShop)
	dc.PrependReactor("patch", "applications", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(testArgoAppGVR.GroupResource(), "shop", nil)
	})

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/argocd/shop/rollback?revision=4", nil))
	requireStatus(t, rec, http.StatusForbidden)
}

func TestGitOpsTerminate_FluxIsRefused(t *testing.T) {
	t.Parallel()
	router, dc := gitopsRouter(t, "alice", `{
  "apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
  "metadata": {"name": "web", "namespace": "flux-system"},
  "spec": {"suspend": true}
}`)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/flux-system/web/terminate", nil))
	requireStatus(t, rec, http.StatusConflict)
	if body := rec.Body.String(); !strings.Contains(body, "flux suspend kustomization web") {
		t.Errorf("body = %s, want how to suspend it", body)
	}
	for _, a := range dc.Actions() {
		if a.GetVerb() == "patch" {
			t.Fatal("patched the Kustomization")
		}
	}
}

func TestGitOpsSync_RefusedWhileAnotherOperationRuns(t *testing.T) {
	t.Parallel()
	running := strings.Replace(manualShop, `"status": {`, `"operation": {"sync": {"revision": "bbbb"}}, "status": {`, 1)
	router, dc := gitopsRouter(t, "alice", running)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/argocd/shop/sync", strings.NewReader(`{"revision":"cccc"}`)))
	requireStatus(t, rec, http.StatusConflict)
	if body := rec.Body.String(); !strings.Contains(body, "Another operation is running on shop") {
		t.Errorf("body = %s, want the refusal", body)
	}
	for _, a := range dc.Actions() {
		if a.GetVerb() == "patch" {
			t.Fatal("patched an application whose operation is running")
		}
	}
}

// A Kustomization and a HelmRelease often share a name: the Kustomization
// that applies an app's HelmRelease is named after the app.
const (
	podinfoKustomization = `{
  "apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
  "metadata": {"name": "podinfo", "namespace": "flux-system"},
  "spec": {"sourceRef": {"kind": "GitRepository", "name": "flux-system"}},
  "status": {"lastAppliedRevision": "main@sha1:aaaa", "inventory": {"entries": [
    {"id": "flux-system_podinfo_helm.toolkit.fluxcd.io_HelmRelease", "v": "v2"}]}}
}`
	podinfoHelmRelease = `{
  "apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
  "metadata": {"name": "podinfo", "namespace": "flux-system"},
  "spec": {"chart": {"spec": {"chart": "podinfo"}}},
  "status": {"history": [{"chartName": "podinfo", "chartVersion": "6.7.0", "version": 3, "status": "deployed", "lastDeployed": "2026-10-01T10:00:00Z"}]}
}`
)

func gitopsGet(t *testing.T, router http.Handler, path string) []map[string]any {
	t.Helper()
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data []map[string]any }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Data
}

func TestGitOpsFlux_KindPicksTheHelmReleaseNotTheKustomization(t *testing.T) {
	t.Parallel()
	const app, query = "/api/v1/gitops/providers/apps/flux-system/podinfo", "?instance=flux/flux-system&kind=HelmRelease"

	router, dc := gitopsRouter(t, "alice", podinfoKustomization, podinfoHelmRelease)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, app+"/sync"+query, strings.NewReader(`{"force":true}`)))
	requireStatus(t, rec, http.StatusOK)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, app+"/refresh"+query, nil))
	requireStatus(t, rec, http.StatusOK)
	patched := 0
	for _, a := range dc.Actions() {
		if a.GetVerb() != "patch" {
			continue
		}
		patched++
		if res := a.GetResource().Resource; res != "helmreleases" {
			t.Errorf("patched %s, want the HelmRelease", res)
		}
	}
	if patched != 2 {
		t.Errorf("%d patches, want one for the sync and one for the refresh", patched)
	}

	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, app+"/terminate"+query, nil))
	requireStatus(t, rec, http.StatusConflict)
	if body := rec.Body.String(); !strings.Contains(body, "flux suspend helmrelease podinfo") {
		t.Errorf("terminate: %s, want the HelmRelease's command", body)
	}

	if history := gitopsGet(t, router, app+"/history"+query); len(history) != 1 || history[0]["revision"] != "6.7.0" {
		t.Errorf("history = %v, want the HelmRelease's release 6.7.0", history)
	}
	if tree := gitopsGet(t, router, app+"/tree"+query); len(tree) != 0 {
		t.Errorf("tree = %v, want the HelmRelease's, which lists no inventory", tree)
	}

	// Without a kind, the Kustomization, as before.
	if tree := gitopsGet(t, router, app+"/tree"); len(tree) != 1 || tree[0]["kind"] != "HelmRelease" {
		t.Errorf("tree without a kind = %v, want the Kustomization's", tree)
	}
}

// event is an event in flux-system about the object kind/name.
func event(kind, name, reason string) *corev1.Event {
	return &corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: name + "." + reason, Namespace: "flux-system"},
		InvolvedObject: corev1.ObjectReference{Kind: kind, Name: name, Namespace: "flux-system"},
		Type:           "Normal",
		Reason:         reason,
	}
}

// selectEvents has the fake clientset list events by their field selector,
// as the API server does; the fake tracker ignores it.
func selectEvents(cs *fake.Clientset) {
	cs.PrependReactor("list", "events", func(a k8stesting.Action) (bool, runtime.Object, error) {
		obj, err := cs.Tracker().List(corev1.SchemeGroupVersion.WithResource("events"), corev1.SchemeGroupVersion.WithKind("Event"), a.GetNamespace())
		if err != nil {
			return true, nil, err
		}
		selector := a.(k8stesting.ListAction).GetListRestrictions().Fields
		list := obj.(*corev1.EventList)
		kept := list.Items[:0]
		for _, ev := range list.Items {
			if selector.Matches(fields.Set{"involvedObject.kind": ev.InvolvedObject.Kind, "involvedObject.name": ev.InvolvedObject.Name}) {
				kept = append(kept, ev)
			}
		}
		list.Items = kept
		return true, list, nil
	})
}

// A Flux application's events are its own, also with Argo CD installed,
// and not those of the objects it applies, which often share its name.
func TestGitOpsFlux_EventsAreTheApplicationsOwn(t *testing.T) {
	t.Parallel()
	router, _, cs := gitopsRouterWith(t, "alice", []runtime.Object{
		event("HelmRelease", "podinfo", "InstallSucceeded"),
		event("Kustomization", "podinfo", "ReconciliationSucceeded"),
		event("Deployment", "podinfo", "ScalingReplicaSet"),
	}, podinfoKustomization, podinfoHelmRelease)
	selectEvents(cs)

	reasons := func(path string) []string {
		var out []string
		for _, ev := range gitopsGet(t, router, path) {
			out = append(out, ev["reason"].(string))
		}
		return out
	}
	const app = "/api/v1/gitops/providers/apps/flux-system/podinfo/events"
	if got := reasons(app + "?instance=flux/flux-system&kind=HelmRelease"); !slices.Equal(got, []string{"InstallSucceeded"}) {
		t.Errorf("HelmRelease's events = %v, want [InstallSucceeded]", got)
	}
	if got := reasons(app + "?kind=Kustomization"); !slices.Equal(got, []string{"ReconciliationSucceeded"}) {
		t.Errorf("Kustomization's events = %v, want [ReconciliationSucceeded]", got)
	}
}

func TestGitOpsSync_FluxSuspendedIsRefused(t *testing.T) {
	t.Parallel()
	router, dc := gitopsRouter(t, "alice", `{
  "apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
  "metadata": {"name": "web", "namespace": "flux-system"},
  "spec": {"suspend": true}
}`)

	for _, action := range []string{"sync", "refresh"} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gitops/providers/apps/flux-system/web/"+action+"?kind=Kustomization", strings.NewReader("{}")))
		requireStatus(t, rec, http.StatusConflict)
		if body := rec.Body.String(); !strings.Contains(body, "flux resume kustomization web -n flux-system") {
			t.Errorf("%s: body = %s, want how to resume it", action, body)
		}
	}
	for _, a := range dc.Actions() {
		if a.GetVerb() == "patch" {
			t.Fatal("patched a suspended Kustomization")
		}
	}
}

// refuseLists has the API server refuse to list resources, as RBAC does.
func refuseLists(dc *fakedynamic.FakeDynamicClient, resources ...string) {
	dc.PrependReactor("list", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if !slices.Contains(resources, a.GetResource().Resource) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("RBAC: access denied"))
	})
}

type gitopsListAnswer struct {
	Data   []map[string]any `json:"data"`
	Error  string           `json:"error"`
	Failed []struct {
		InstanceID string `json:"instanceId"`
		Provider   string `json:"provider"`
		Status     int    `json:"status"`
		Message    string `json:"message"`
		Partial    bool   `json:"partial"`
	} `json:"failed"`
}

func gitopsList(t *testing.T, router http.Handler, path string, status int) gitopsListAnswer {
	t.Helper()
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	requireStatus(t, rec, status)
	var body gitopsListAnswer
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}

// A user who may not list Argo CD's or Flux's objects isn't told there
// are none: the lists say which installation refused, and answer 403 when
// every one did.
func TestGitOpsLists_SayWhichInstallationRefused(t *testing.T) {
	t.Parallel()
	webKs := `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
	  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {}}`

	// Argo CD refuses; Flux lists its Kustomization.
	router, dc := gitopsRouter(t, "alice", manualShop, webKs)
	refuseLists(dc, "applications", "appprojects")
	for _, route := range []string{"apps", "clusters", "topology"} {
		got := gitopsList(t, router, "/api/v1/gitops/providers/"+route, http.StatusOK)
		if len(got.Data) == 0 {
			t.Errorf("%s: no data, want Flux's", route)
		}
		if len(got.Failed) != 1 || got.Failed[0].InstanceID != "argocd/argocd" || got.Failed[0].Provider != "argocd" ||
			got.Failed[0].Status != http.StatusForbidden || !strings.Contains(got.Failed[0].Message, "applications.argoproj.io is forbidden") {
			t.Errorf("%s: failed = %+v, want Argo CD's 403", route, got.Failed)
		}
	}
	if got := gitopsList(t, router, "/api/v1/gitops/providers/sources", http.StatusOK); len(got.Failed) != 1 || got.Failed[0].InstanceID != "argocd/argocd" {
		t.Errorf("sources: failed = %+v, want Argo CD's", got.Failed)
	}

	// Both refuse: 403, naming both. The topology has the controllers.
	router, dc = gitopsRouter(t, "alice", manualShop, webKs)
	refuseLists(dc, "applications", "appprojects", "kustomizations", "helmreleases", "gitrepositories", "helmrepositories", "ocirepositories")
	for _, route := range []string{"apps", "clusters", "sources"} {
		got := gitopsList(t, router, "/api/v1/gitops/providers/"+route, http.StatusForbidden)
		if got.Error != "forbidden" || len(got.Failed) != 2 {
			t.Errorf("%s: error %q, failed %+v; want forbidden, naming both installations", route, got.Error, got.Failed)
		}
	}

	// Nothing refused: no failed.
	router, _ = gitopsRouter(t, "alice", manualShop, webKs)
	if got := gitopsList(t, router, "/api/v1/gitops/providers/apps", http.StatusOK); len(got.Data) != 2 || got.Failed != nil {
		t.Errorf("apps = %d, failed %+v; want both and no failed", len(got.Data), got.Failed)
	}
}

// A Flux installation that lists one of its kinds and is refused another
// has listed: with no Kustomizations and HelmReleases refused, the lists
// answer that there are none and name the refused kind.
func TestGitOpsLists_AnInstallationThatListedAKindListed(t *testing.T) {
	t.Parallel()
	router, dc, _ := gitopsRouterOn(t, "alice", false, true, nil)
	refuseLists(dc, "helmreleases", "helmrepositories")
	for route, kind := range map[string]string{"apps": "helmreleases", "clusters": "helmreleases", "sources": "helmrepositories"} {
		got := gitopsList(t, router, "/api/v1/gitops/providers/"+route, http.StatusOK)
		if len(got.Data) != 0 {
			t.Errorf("%s: data = %v, want none", route, got.Data)
		}
		// partial: the page doesn't say no installation could be listed.
		if len(got.Failed) != 1 || got.Failed[0].InstanceID != "flux/flux-system" || got.Failed[0].Status != http.StatusForbidden ||
			!strings.Contains(got.Failed[0].Message, kind) || !got.Failed[0].Partial {
			t.Errorf("%s: failed = %+v, want Flux's partial 403 for %s", route, got.Failed, kind)
		}
	}
	if got := gitopsList(t, router, "/api/v1/gitops/providers/topology", http.StatusOK); len(got.Failed) != 1 || !got.Failed[0].Partial {
		t.Errorf("topology: failed = %+v, want Flux's, partial", got.Failed)
	}

	// Refused every kind it serves, it listed nothing.
	router, dc, _ = gitopsRouterOn(t, "alice", false, true, nil)
	refuseLists(dc, "kustomizations", "helmreleases")
	if got := gitopsList(t, router, "/api/v1/gitops/providers/apps", http.StatusForbidden); len(got.Failed) != 1 || got.Failed[0].Partial {
		t.Errorf("apps: failed = %+v, want Flux's, not partial", got.Failed)
	}
}

// The topology has the controllers, which discovery found, whatever their
// lists answered, and names each installation whose list failed.
func TestGitOpsTopology_KeepsTheControllersWhenAListFails(t *testing.T) {
	t.Parallel()
	webKs := `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
	  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {}}`
	tests := []struct {
		name       string
		argo, flux bool
		refused    []string
		wantNodes  []string
		wantFailed []string
	}{
		{
			"every installation refused", true, true,
			[]string{"applications", "kustomizations", "helmreleases"},
			[]string{"ctrl:argocd/argocd", "ctrl:flux/flux-system"},
			[]string{"argocd/argocd", "flux/flux-system"},
		},
		{
			"Flux refused HelmReleases", false, true,
			[]string{"helmreleases"},
			[]string{"ctrl:flux/flux-system", "app:flux-system/web", "cluster:in-cluster"},
			[]string{"flux/flux-system"},
		},
		{
			"Argo CD refused", true, false,
			[]string{"applications"},
			[]string{"ctrl:argocd/argocd"},
			[]string{"argocd/argocd"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			router, dc, _ := gitopsRouterOn(t, "alice", tt.argo, tt.flux, nil, manualShop, webKs)
			refuseLists(dc, tt.refused...)
			got := gitopsList(t, router, "/api/v1/gitops/providers/topology", http.StatusOK)
			var nodes, failed []string
			for _, n := range got.Data {
				nodes = append(nodes, n["id"].(string))
			}
			for _, f := range got.Failed {
				if f.Status != http.StatusForbidden {
					t.Errorf("failed %+v, want 403", f)
				}
				failed = append(failed, f.InstanceID)
			}
			if !slices.Equal(nodes, tt.wantNodes) {
				t.Errorf("nodes = %v, want %v", nodes, tt.wantNodes)
			}
			if !slices.Equal(failed, tt.wantFailed) {
				t.Errorf("failed = %v, want %v", failed, tt.wantFailed)
			}
		})
	}
}
