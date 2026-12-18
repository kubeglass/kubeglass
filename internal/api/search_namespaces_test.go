// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// searchAnswer is POST /api/v1/search's answer with its meta.
type searchAnswer struct {
	Data []SearchResult `json:"data"`
	Meta struct {
		Total      int      `json:"total"`
		Namespaces []string `json:"namespaces"`
		Unsearched []string `json:"unsearched"`
	} `json:"meta"`
}

// A user who may list objects only in some namespaces, the multi-tenant
// setup, finds them in the palette: the kinds they may not list across the
// cluster are searched in the namespaces the palette sends (the allowed
// namespaces from settings, or the one in view). The answer says where it
// looked and which kinds it couldn't search.
func TestSearchForUserLimitedToNamespaces(t *testing.T) {
	for _, tc := range []struct {
		name           string
		cached         bool
		mayListNS      bool
		body           string
		wantNamespaces []string
	}{
		{name: "allowed namespaces sent, cache", cached: true, body: `{"query":"web","namespaces":["shop"]}`, wantNamespaces: []string{"shop"}},
		{name: "allowed namespaces sent, no cache", body: `{"query":"web","namespaces":["shop"]}`, wantNamespaces: []string{"shop"}},
		// Namespace other refuses every kind: it isn't said to be searched.
		{name: "a namespace that refuses too", cached: true, mayListNS: true, body: `{"query":"web","namespaces":["other","shop"]}`, wantNamespaces: []string{"shop"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			objs := append(searchFixtures(), &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "other", UID: "u-ns-other"}})
			h, router := testAPIRouter(t, objs...)
			if !tc.cached {
				k8s.DisableListCacheForTest(h.kubeManager)
			}
			// Lists are refused everywhere but in namespace shop (and, for
			// mayListNS, the namespace list itself).
			refuse := func(a ktesting.Action) (bool, runtime.Object, error) {
				if a.GetNamespace() == "shop" || (tc.mayListNS && a.GetResource().Resource == "namespaces") {
					return false, nil, nil
				}
				return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("RBAC: list only in shop"))
			}
			h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("list", "*", refuse)
			h.kubeManager.DynamicClient().(*fakedynamic.FakeDynamicClient).PrependReactor("list", "*", refuse)

			var got searchAnswer
			// The cache takes a moment to learn that it may not list them.
			for deadline := time.Now().Add(5 * time.Second); ; {
				rec := apiPost(t, router, "/api/v1/search", tc.body)
				if rec.Code != http.StatusOK {
					t.Fatalf("%d %s", rec.Code, rec.Body)
				}
				got = searchAnswer{}
				if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
					t.Fatal(err)
				}
				if len(got.Data) > 0 || time.Now().After(deadline) {
					break
				}
				time.Sleep(100 * time.Millisecond)
			}
			found := names(got.Data)
			for _, want := range []string{"Deployment/web", "Service/web", "Pod/web-7d9-abc"} {
				if !slices.Contains(found, want) {
					t.Errorf("results %v, want %s", found, want)
				}
			}
			if !slices.Equal(got.Meta.Namespaces, tc.wantNamespaces) {
				t.Errorf("meta.namespaces = %v, want %v", got.Meta.Namespaces, tc.wantNamespaces)
			}
			if !slices.Contains(got.Meta.Unsearched, "Node") || slices.Contains(got.Meta.Unsearched, "Deployment") {
				t.Errorf("meta.unsearched = %v, want Node and not Deployment", got.Meta.Unsearched)
			}
		})
	}
}

// A user who may list everything gets no meta beyond the total.
func TestSearchClusterWideSaysNothingLeftOut(t *testing.T) {
	_, router := testAPIRouter(t, searchFixtures()...)
	rec := apiPost(t, router, "/api/v1/search", `{"query":"web","namespaces":["shop"]}`)
	var got searchAnswer
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Meta.Namespaces) != 0 || len(got.Meta.Unsearched) != 0 {
		t.Errorf("meta = %+v, want neither namespaces nor unsearched", got.Meta)
	}
	if rec := apiPost(t, router, "/api/v1/search", `{"query":"web","namespaces":["Not_A_Namespace"]}`); rec.Code != http.StatusBadRequest {
		t.Errorf("an invalid namespace answered %d, want 400", rec.Code)
	}
}

// floodCluster is a cluster of 30 namespaces, ns-00 to ns-28 and team-z,
// with a Deployment and a Secret named web in team-z, whose fake clients
// refuse the lists refused(resource, namespace) says, and count them.
func floodCluster(t *testing.T, refused func(resource, namespace string) bool) (*Handler, http.Handler, *atomic.Int64) {
	t.Helper()
	objs := []runtime.Object{
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "team-z", UID: "u-dep"}},
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "team-z", UID: "u-sec"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-z"}},
	}
	for i := range 29 {
		objs = append(objs, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("ns-%02d", i)}})
	}
	h, router := testAPIRouter(t, objs...)
	var count atomic.Int64
	refuse := func(a ktesting.Action) (bool, runtime.Object, error) {
		if !refused(a.GetResource().Resource, a.GetNamespace()) {
			return false, nil, nil
		}
		count.Add(1)
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("RBAC"))
	}
	h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("list", "*", refuse)
	h.kubeManager.DynamicClient().(*fakedynamic.FakeDynamicClient).PrependReactor("list", "*", refuse)
	return h, router, &count
}

// searchUntil searches until the answer satisfies done, as the list cache
// learns which lists it may not run, and returns that answer. It fails the
// test when that takes more than 10 seconds.
func searchUntil(t *testing.T, router http.Handler, body string, done func(searchAnswer) bool) searchAnswer {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); ; {
		rec := apiPost(t, router, "/api/v1/search", body)
		if rec.Code != http.StatusOK {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		var got searchAnswer
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if done(got) {
			return got
		}
		if time.Now().After(deadline) {
			t.Fatalf("searches didn't settle in 10 seconds; the last found %v, unsearched %v", names(got.Data), got.Meta.Unsearched)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// A search asks no more than 2 refused lists for a user bound to view, and
// a list refused once isn't asked again with every keystroke: spread over
// namespaces, a search could send 77 for that user, and 505 for a user who
// may list namespaces but read objects in one of 30.
func TestSearchDoesNotFloodTheAPIServerWithRefusedLists(t *testing.T) {
	t.Parallel()
	view := func(resource, _ string) bool {
		switch resource {
		case "secrets", "roles", "rolebindings", "clusterroles", "clusterrolebindings":
			return true
		}
		return false
	}
	oneNamespace := func(resource, namespace string) bool { return resource != "namespaces" && namespace != "team-z" }
	for _, tc := range []struct {
		name    string
		refused func(resource, namespace string) bool
		sent    string // the namespace the palette sends, if any
		found   string
	}{
		{"bound to view", view, "", "Deployment/web"},
		{"one namespace of 30, none sent", oneNamespace, "", ""},
		{"one namespace of 30, sent", oneNamespace, "team-z", "Secret/web"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h, router, refusedLists := floodCluster(t, tc.refused)
			body := `{"query":"web"}`
			if tc.sent != "" {
				body = fmt.Sprintf(`{"query":"web","namespaces":[%q]}`, tc.sent)
			}
			// Settled: every kind refused across the cluster has been
			// refused (the informers' first lists, which come when they
			// come), and is said to be unsearched where it can't be read
			// anywhere search looks. A kind still loading is skipped
			// without a word, and counting before then counts its list.
			clients := h.kubeManager.Request(context.Background())
			cache := h.kubeManager.ListCache()
			settled := func(got searchAnswer) bool {
				if tc.found != "" && !slices.Contains(names(got.Data), tc.found) {
					return false
				}
				for _, k := range searchKinds {
					if !tc.refused(k.gvr.Resource, "") {
						continue
					}
					if !cache.Refused(clients, k.gvr) {
						return false
					}
					nowhere := !k.namespaced || tc.sent == "" || tc.refused(k.gvr.Resource, tc.sent)
					if nowhere != slices.Contains(got.Meta.Unsearched, k.kind) {
						return false
					}
				}
				return true
			}
			got := searchUntil(t, router, body, settled)
			if tc.found == "" && len(got.Meta.Namespaces) != 0 {
				t.Errorf("meta.namespaces = %v: with none sent and no context namespace, no namespace is searched", got.Meta.Namespaces)
			}
			refusedLists.Store(0)
			for range 3 {
				apiPost(t, router, "/api/v1/search", body)
			}
			if n := refusedLists.Load(); n > 2 {
				t.Errorf("three more searches sent %d refused lists, want at most 2 (2 a search for view)", n)
			}
		})
	}
}
