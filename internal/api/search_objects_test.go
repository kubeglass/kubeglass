// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func searchFixtures() []runtime.Object {
	template := corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "registry.example.com/web:1.27"}}}}
	return []runtime.Object{
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "u-dep", Labels: map[string]string{"app": "web"}},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](0), Template: template},
		},
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "u-svc"}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-7d9-abc", Namespace: "shop", UID: "u-pod"},
			Spec:       template.Spec,
			Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
			}}},
		},
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "web-config", Namespace: "other", UID: "u-cm"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop", UID: "u-ns"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "worker-1", UID: "u-node"}},
	}
}

func search(t *testing.T, router http.Handler, body string) []SearchResult {
	t.Helper()
	rec := apiPost(t, router, "/api/v1/search", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("search %s: %d %s", body, rec.Code, rec.Body)
	}
	var out struct {
		Data []SearchResult `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Data
}

func names(results []SearchResult) []string {
	out := make([]string, len(results))
	for i, r := range results {
		out[i] = r.Resource.Kind + "/" + r.Resource.Name
	}
	return out
}

func TestSearchEveryKind(t *testing.T) {
	for _, cached := range []bool{true, false} {
		h, router := testAPIRouter(t, searchFixtures()...)
		if !cached {
			k8s.DisableListCacheForTest(h.kubeManager)
		}
		// The cache loads on first use; a search waits a little for it.
		got := search(t, router, `{"query":"web"}`)
		if len(got) < 4 {
			t.Fatalf("cached=%v: %v", cached, names(got))
		}
		// Equal names rank by kind: the Deployment before the Service.
		if names(got)[0] != "Deployment/web" || names(got)[1] != "Service/web" {
			t.Errorf("cached=%v: order = %v", cached, names(got))
		}
		for _, r := range got {
			if r.Type != SearchResultTypeResource || r.Resource.UID == "" || r.Resource.Summary.Tone == "" || r.Resource.Resource == "" {
				t.Errorf("cached=%v: result %+v lacks its identity or summary", cached, r.Resource)
			}
			if r.Resource.Kind == "Pod" && r.Resource.Summary.Problem != "CrashLoop" {
				t.Errorf("cached=%v: pod summary = %+v", cached, r.Resource.Summary)
			}
		}

		// Every word must match, anywhere.
		if got := names(search(t, router, `{"query":"web other"}`)); len(got) != 1 || got[0] != "ConfigMap/web-config" {
			t.Errorf("cached=%v: two words = %v", cached, got)
		}
		// Container images are searchable.
		got = search(t, router, `{"query":"registry.example.com"}`)
		if len(got) != 2 {
			t.Errorf("cached=%v: by image = %v", cached, names(got))
		}
		// A namespace filter keeps cluster-scoped kinds.
		got = search(t, router, `{"query":"o","namespace":"other"}`)
		for _, r := range got {
			if r.Resource.Namespace != "" && r.Resource.Namespace != "other" {
				t.Errorf("cached=%v: %s/%s outside the namespace", cached, r.Resource.Namespace, r.Resource.Name)
			}
		}
		if got := search(t, router, `{"query":"web","maxResults":2}`); len(got) != 2 {
			t.Errorf("cached=%v: maxResults = %d", cached, len(got))
		}
	}
}

func TestSearchValidates(t *testing.T) {
	_, router := testAPIRouter(t)
	for _, body := range []string{`{"query":""}`, `not json`, `{"query":"x","namespace":"Bad_NS"}`} {
		if rec := apiPost(t, router, "/api/v1/search", body); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", body, rec.Code)
		}
	}
	if got := search(t, router, `{"query":"nothing-matches-this"}`); got == nil || len(got) != 0 {
		t.Errorf("no match = %v, want an empty list", got)
	}
}

// Search covers every kind the informer cache keeps, except events.
func TestSearchKindsMatchTheCache(t *testing.T) {
	searched := map[string]bool{}
	for _, k := range searchKinds {
		searched[k.gvr.String()] = true
	}
	for _, gvr := range k8s.CachedResources() {
		if gvr.Resource == "events" {
			continue
		}
		if !searched[gvr.String()] {
			t.Errorf("%s is cached but not searched", gvr)
		}
		delete(searched, gvr.String())
	}
	for gvr := range searched {
		t.Errorf("%s is searched but not cached", gvr)
	}
}

// An address in a query is found alone, with a port, in a URL or in a
// sentence; words that hold none stay words.
func TestQueryWordsFindAddresses(t *testing.T) {
	t.Parallel()
	for query, want := range map[string]string{
		"10.42.0.206:8080": "10.42.0.206",
		"dial tcp 10.42.0.206:8080: connection refused": "10.42.0.206",
		`Get "http://10.42.0.17:8080/healthz": EOF`:     "10.42.0.17",
		"from 10.0.0.1, to 10.0.0.2.":                   "10.0.0.1 10.0.0.2",
		"[fd00::1]:443 and ::1":                         "fd00::1 ::1",
		"web-7d9 registry.example.com/web:1.27 app=web": "web-7d9 registry.example.com/web:1.27 app=web",
		"shop.example.com":                              "shop.example.com",
	} {
		words, _ := queryWords(query)
		if got := strings.Join(words, " "); got != want {
			t.Errorf("queryWords(%q) = %q, want %q", query, got, want)
		}
	}
}

// A name containing a kind's name ("podinfo") gets no bonus for that kind.
func TestSearchKindBonusNeedsTheKindsName(t *testing.T) {
	pod := indexEntry{kind: "Pod", name: "web-podinfo-abc"}
	pod.searchText = buildSearchText(pod)
	deploy := indexEntry{kind: "Deployment", name: "web-podinfo"}
	deploy.searchText = buildSearchText(deploy)
	if p, d := scoreQuery([]string{"podinfo"}, pod), scoreQuery([]string{"podinfo"}, deploy); p > d {
		t.Errorf("pod %v ranks above its deployment %v", p, d)
	}
	if s := scoreQuery([]string{"deploy", "podinfo"}, deploy); s <= scoreQuery([]string{"deploy", "podinfo"}, pod) {
		t.Errorf("\"deploy\" doesn't favor the Deployment (%v)", s)
	}
}

func TestSearchFindsObjectsByState(t *testing.T) {
	_, router := testAPIRouter(t, searchFixtures()...)
	search(t, router, `{"query":"web"}`) // wait for the cache
	got := names(search(t, router, `{"query":"crash"}`))
	if len(got) != 1 || got[0] != "Pod/web-7d9-abc" {
		t.Errorf("crash = %v, want the crash-looping pod", got)
	}
	// With a name word too, both must match.
	if got := names(search(t, router, `{"query":"crash shop"}`)); len(got) != 1 {
		t.Errorf("crash shop = %v", got)
	}
	if got := names(search(t, router, `{"query":"crash other"}`)); len(got) != 0 {
		t.Errorf("crash other = %v, want nothing", got)
	}
}

// An address from a log line or an error finds what has it, and a label as
// people paste it (app=web) finds what carries it, from the cache and from
// the API server.
func TestSearchFindsAddressesAndLabels(t *testing.T) {
	objs := searchFixtures()
	for _, o := range objs {
		switch x := o.(type) {
		case *corev1.Pod:
			x.Status.PodIP, x.Status.HostIP, x.Spec.NodeName = "10.42.0.17", "192.168.5.1", "worker-1"
			x.Status.PodIPs = []corev1.PodIP{{IP: "10.42.0.17"}}
		case *corev1.Service:
			x.Spec.ClusterIP, x.Spec.ClusterIPs = "10.43.12.5", []string{"10.43.12.5"}
		case *corev1.Node:
			x.Status.Addresses = []corev1.NodeAddress{{Type: corev1.NodeInternalIP, Address: "192.168.5.1"}}
		}
	}
	objs = append(objs,
		&networkingv1.Ingress{
			ObjectMeta: metav1.ObjectMeta{Name: "storefront", Namespace: "shop", UID: "u-ing"},
			Spec:       networkingv1.IngressSpec{Rules: []networkingv1.IngressRule{{Host: "Shop.example.com"}}},
			Status: networkingv1.IngressStatus{LoadBalancer: networkingv1.IngressLoadBalancerStatus{Ingress: []networkingv1.IngressLoadBalancerIngress{
				{IP: "203.0.113.10"}, {Hostname: "lb-1.elb.example.net"},
			}}},
		},
		&discoveryv1.EndpointSlice{
			ObjectMeta:  metav1.ObjectMeta{Name: "legacy-db-x7k2p", Namespace: "shop", UID: "u-eps"},
			AddressType: discoveryv1.AddressTypeIPv4,
			Endpoints:   []discoveryv1.Endpoint{{Addresses: []string{"10.200.0.4"}}},
		},
	)
	for _, cached := range []bool{true, false} {
		h, router := testAPIRouter(t, objs...)
		if !cached {
			k8s.DisableListCacheForTest(h.kubeManager)
		}
		first := func(query string) string {
			t.Helper()
			got := search(t, router, `{"query":"`+query+`"}`)
			if len(got) == 0 {
				t.Fatalf("cached=%v: %q found nothing", cached, query)
			}
			return names(got)[0]
		}
		if got := first("10.42.0.17"); got != "Pod/web-7d9-abc" {
			t.Errorf("cached=%v: pod IP found %s first", cached, got)
		}
		// With a port, and inside the line that names it.
		for _, query := range []string{"10.42.0.17:8080", `dial tcp 10.42.0.17:8080: connection refused`, `Get \"http://10.42.0.17:8080/healthz\": EOF`} {
			if got := first(query); got != "Pod/web-7d9-abc" {
				t.Errorf("cached=%v: %q found %s first", cached, query, got)
			}
		}
		// An address matches whole, not as the start of another.
		for _, query := range []string{"10.42.0.1", "192.168.5.10"} {
			if got := search(t, router, `{"query":"`+query+`"}`); len(got) != 0 {
				t.Errorf("cached=%v: %q found %v", cached, query, names(got))
			}
		}
		// A line with two addresses finds what has either.
		got := names(search(t, router, `{"query":"connect from 10.42.0.17:41234 to 10.43.12.5:80 timed out"}`))
		if !slices.Contains(got, "Pod/web-7d9-abc") || !slices.Contains(got, "Service/web") {
			t.Errorf("cached=%v: two addresses found %v", cached, got)
		}
		if got := first("10.43.12.5"); got != "Service/web" {
			t.Errorf("cached=%v: cluster IP found %s first", cached, got)
		}
		if got := first("192.168.5.1"); got != "Node/worker-1" {
			t.Errorf("cached=%v: node address found %s first", cached, got)
		}
		if got := first("app=web"); got != "Deployment/web" {
			t.Errorf("cached=%v: app=web found %s first", cached, got)
		}
		for _, address := range []string{"shop.example.com", "203.0.113.10", "lb-1.elb.example.net"} {
			if got := first(address); got != "Ingress/storefront" {
				t.Errorf("cached=%v: the Ingress's %s found %s first", cached, address, got)
			}
		}
		if got := first("10.200.0.4"); got != "EndpointSlice/legacy-db-x7k2p" {
			t.Errorf("cached=%v: an endpoint's address found %s first", cached, got)
		}
	}
}
