// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// listCounter counts the LISTs a fake dynamic client answers, by resource
// and namespace.
type listCounter struct {
	mu sync.Mutex
	n  map[string]int
}

func countLists(dyn *fakedynamic.FakeDynamicClient) *listCounter {
	c := &listCounter{n: map[string]int{}}
	dyn.PrependReactor("list", "*", c.count)
	return c
}

// alsoTyped counts cs's LISTs too: they reach the same API server.
func (c *listCounter) alsoTyped(cs *fake.Clientset) *listCounter {
	cs.PrependReactor("list", "*", c.count)
	return c
}

func (c *listCounter) count(a k8stesting.Action) (bool, runtime.Object, error) {
	c.mu.Lock()
	c.n[a.GetResource().Resource+" in "+a.GetNamespace()]++
	c.mu.Unlock()
	return false, nil, nil
}

func (c *listCounter) counts() map[string]int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return maps.Clone(c.n)
}

// listShareFixtures are a namespace's workloads: a Deployment with its
// ReplicaSet and pod, a StatefulSet and a DaemonSet.
func listShareFixtures(ns string) []runtime.Object {
	return []runtime.Object{
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: ns, UID: k8stypes.UID("dep-" + ns)}, Spec: appsv1.DeploymentSpec{Replicas: ptr.To[int32](1)}},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: ns, UID: k8stypes.UID("rs-" + ns), OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", UID: k8stypes.UID("dep-" + ns), Controller: ptr.To(true)}}}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web-1-a", Namespace: ns, UID: k8stypes.UID("pod-" + ns), OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-1", UID: k8stypes.UID("rs-" + ns), Controller: ptr.To(true)}}}},
		&appsv1.StatefulSet{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: ns, UID: k8stypes.UID("sts-" + ns)}},
		&appsv1.DaemonSet{ObjectMeta: metav1.ObjectMeta{Name: "agent", Namespace: ns, UID: k8stypes.UID("ds-" + ns)}},
	}
}

// fakeDynamicOf is the fake dynamic client of h's clients.
func fakeDynamicOf(t *testing.T, h *Handler) *fakedynamic.FakeDynamicClient {
	t.Helper()
	dyn, ok := h.kubeManager.Request(context.Background()).Dynamic.(*fakedynamic.FakeDynamicClient)
	if !ok {
		t.Fatal("test handler has no fake dynamic client")
	}
	return dyn
}

// askPerNamespaceAs asks router for path in each of namespaces with ctx's clients.
func askPerNamespaceAs(ctx context.Context, t *testing.T, router http.Handler, path, namespaces string) []PerNamespaceAnswer {
	t.Helper()
	q := url.Values{"path": {path}, "namespaces": {namespaces}}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/per-namespace?"+q.Encode(), nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		return nil
	}
	var out struct {
		Data []PerNamespaceAnswer `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Errorf("%s: %v", path, err)
	}
	for _, a := range out.Data {
		if a.Status != http.StatusOK {
			t.Errorf("%s in %s: %d %s", path, a.Namespace, a.Status, a.Body)
		}
	}
	return out.Data
}

// overviewLists are the lists the Overview asks for in each allowed
// namespace that read workloads (lib/per-namespace).
var overviewLists = []string{
	"/api/v1/problems?namespace={namespace}",
	"/api/v1/objects/apps/v1/deployments?namespace={namespace}",
	"/api/v1/objects/apps/v1/statefulsets?namespace={namespace}",
	"/api/v1/objects/apps/v1/daemonsets?namespace={namespace}",
	"/api/v1/objects/_core/v1/pods?namespace={namespace}",
	"/api/v1/namespaces/{namespace}/pods",
}

// A user who may list only in some namespaces has each list read from the
// API server, in each namespace, as the cache of cluster-wide lists can't
// serve them. The Overview's lists read the same kinds again: Problems
// lists a dozen, Deployments their pods and ReplicaSets, and two cards ask
// for Problems. At 50 namespaces that was about 1,700 LISTs in 40 s. In the
// load of a page, a namespace's list of a kind is one LIST.
func TestPerNamespace_ListsANamespacesKindOnceForAPagesLoad(t *testing.T) {
	h, router := testAPIRouter(t, append(listShareFixtures("shop"), listShareFixtures("blog")...)...)
	k8s.DisableListCacheForTest(h.kubeManager)
	lists := countLists(fakeDynamicOf(t, h)).alsoTyped(fakeClientset(t, h))
	ctx := context.Background()

	var wg sync.WaitGroup
	for _, path := range overviewLists {
		wg.Go(func() { askPerNamespaceAs(ctx, t, router, path, "shop,blog") })
	}
	wg.Wait()
	// A second card asks for Problems a moment later.
	askPerNamespaceAs(ctx, t, router, overviewLists[0], "shop,blog")

	got := lists.counts()
	for _, ns := range []string{"shop", "blog"} {
		for _, kind := range []string{"pods", "deployments", "statefulsets", "daemonsets", "replicasets"} {
			if n := got[kind+" in "+ns]; n != 1 {
				t.Errorf("%s in %s listed %d times, want once", kind, ns, n)
			}
		}
	}
	// A kind in no namespace that Problems reads with each namespace's.
	if n := got["storageclasses in "]; n > 1 {
		t.Errorf("storage classes listed %d times, want once", n)
	}
	// The typed list's answer is the namespace's pods, as the cache gives them.
	answers := askPerNamespaceAs(ctx, t, router, "/api/v1/namespaces/{namespace}/pods", "shop")
	var pods Response
	if len(answers) != 1 || json.Unmarshal(answers[0].Body, &pods) != nil {
		t.Fatalf("pods: %+v", answers)
	}
	if items, _ := pods.Data.([]any); len(items) != 1 || items[0].(map[string]any)["metadata"].(map[string]any)["name"] != "web-1-a" {
		t.Errorf("pods = %v, want web-1-a", pods.Data)
	}
}

// A request for one list on its own reads it from the API server each
// time, as before: only a per-namespace request's lists are shared.
func TestListObjects_AListAskedForAloneIsReadEachTime(t *testing.T) {
	h, router := testAPIRouter(t, listShareFixtures("shop")...)
	k8s.DisableListCacheForTest(h.kubeManager)
	lists := countLists(fakeDynamicOf(t, h))
	for range 2 {
		if rec := apiGet(t, router, "/api/v1/objects/apps/v1/statefulsets?namespace=shop"); rec.Code != http.StatusOK {
			t.Fatalf("statefulsets: %d %s", rec.Code, rec.Body)
		}
	}
	if n := lists.counts()["statefulsets in shop"]; n != 2 {
		t.Errorf("listed %d times, want 2", n)
	}
}

// identityClients are clients of base's cluster acting as user, whose
// API server has objs.
func identityClients(t *testing.T, h *Handler, user string, objs ...runtime.Object) (*k8s.Clients, *listCounter) {
	t.Helper()
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme, map[schema.GroupVersionResource]string{
		{Version: "v1", Resource: "pods"}: "PodList",
	}, objs...)
	base := h.kubeManager.Request(context.Background())
	return k8s.ActingAsForTest(base, user, []string{"dev"}, fake.NewSimpleClientset(objs...), dyn), countLists(dyn)
}

func sharedPodNames(t *testing.T, answers []PerNamespaceAnswer) []string {
	t.Helper()
	var names []string
	for _, a := range answers {
		for _, obj := range decodeObjects(t, a.Body).Data {
			if m, ok := obj.(map[string]any)["metadata"].(map[string]any); ok {
				names = append(names, fmt.Sprint(m["name"]))
			}
		}
	}
	slices.Sort(names)
	return names
}

// What one identity was answered never answers another, even in the same
// moment on the same cluster: each is asked for its own.
func TestPerNamespace_SharesNoListBetweenIdentities(t *testing.T) {
	h, router := testAPIRouter(t)
	k8s.DisableListCacheForTest(h.kubeManager)
	pod := func(name string) *corev1.Pod {
		return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: k8stypes.UID("uid-" + name)}}
	}
	alice, aliceLists := identityClients(t, h, "alice", pod("alice-pod"))
	bob, bobLists := identityClients(t, h, "bob", pod("bob-pod"))
	path := "/api/v1/objects/_core/v1/pods?namespace={namespace}"

	if got := sharedPodNames(t, askPerNamespaceAs(k8s.WithClients(context.Background(), alice), t, router, path, "shop")); !slices.Equal(got, []string{"alice-pod"}) {
		t.Errorf("alice got %v", got)
	}
	if got := sharedPodNames(t, askPerNamespaceAs(k8s.WithClients(context.Background(), bob), t, router, path, "shop")); !slices.Equal(got, []string{"bob-pod"}) {
		t.Errorf("bob got %v, want only his own", got)
	}
	if got := sharedPodNames(t, askPerNamespaceAs(k8s.WithClients(context.Background(), alice), t, router, path, "shop")); !slices.Equal(got, []string{"alice-pod"}) {
		t.Errorf("alice got %v the second time", got)
	}
	if a, b := aliceLists.counts()["pods in shop"], bobLists.counts()["pods in shop"]; a != 1 || b != 1 {
		t.Errorf("alice's pods listed %d times, bob's %d; want once each", a, b)
	}
}

// A change you make shows in your next lists at once: what was kept for
// you is forgotten.
func TestPerNamespace_ListsAgainAfterAChange(t *testing.T) {
	h, mux := testAPIRouter(t, listShareFixtures("shop")...)
	k8s.DisableListCacheForTest(h.kubeManager)
	router := ClientsMiddleware(h.kubeManager, nil)(mux)
	lists := countLists(fakeDynamicOf(t, h))
	path := "/api/v1/objects/apps/v1/statefulsets?namespace={namespace}"
	ctx := context.Background()

	askPerNamespaceAs(ctx, t, router, path, "shop")
	askPerNamespaceAs(ctx, t, router, path, "shop")
	if n := lists.counts()["statefulsets in shop"]; n != 1 {
		t.Fatalf("listed %d times before the change, want once", n)
	}
	req := httptest.NewRequest(http.MethodDelete, "/api/v1/namespaces/shop/statefulsets/db", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code >= 300 {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body)
	}
	answers := askPerNamespaceAs(ctx, t, router, path, "shop")
	if n := lists.counts()["statefulsets in shop"]; n != 2 {
		t.Errorf("listed %d times after the change, want 2", n)
	}
	if len(answers) == 1 && len(decodeObjects(t, answers[0].Body).Data) != 0 {
		t.Errorf("the deleted StatefulSet is still listed: %s", answers[0].Body)
	}
}
