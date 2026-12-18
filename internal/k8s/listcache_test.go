// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
)

var podsGVR = schema.GroupVersionResource{Version: "v1", Resource: "pods"}

func testPod(ns, name, node string, lbl map[string]string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: ns, Name: name, Labels: lbl,
			ManagedFields: []metav1.ManagedFieldsEntry{{Manager: "kubectl"}},
		},
		Spec: corev1.PodSpec{NodeName: node},
	}
}

func testClients(cs *fake.Clientset, user string) *Clients {
	return &Clients{Context: "test", User: user, Clientset: cs, Config: &rest.Config{Host: "https://test"}}
}

func names(objs []runtime.Object) []string {
	out := make([]string, 0, len(objs))
	for _, o := range objs {
		p := o.(metav1.Object)
		out = append(out, p.GetNamespace()+"/"+p.GetName())
	}
	return out
}

func TestListCache_List(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		testPod("shop", "web-2", "n1", map[string]string{"app": "web"}),
		testPod("blog", "db", "n2", map[string]string{"app": "db"}),
		testPod("shop", "web-1", "n2", map[string]string{"app": "web"}),
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "s"}, Data: map[string][]byte{"password": []byte("x")}},
	)
	lc := NewListCache()
	ctx := context.Background()
	c := testClients(cs, "")

	objs, ok := lc.List(ctx, c, podsGVR, "", nil, nil)
	if !ok {
		t.Fatal("pods not served from the cache")
	}
	if got, want := names(objs), []string{"blog/db", "shop/web-1", "shop/web-2"}; !equal(got, want) {
		t.Errorf("all pods = %v, want %v (sorted)", got, want)
	}
	if mf := objs[0].(*corev1.Pod).ManagedFields; mf != nil {
		t.Errorf("managedFields = %v, want them dropped", mf)
	}

	objs, _ = lc.List(ctx, c, podsGVR, "shop", labels.SelectorFromSet(labels.Set{"app": "web"}), fields.OneTermEqualSelector("spec.nodeName", "n2"))
	if got, want := names(objs), []string{"shop/web-1"}; !equal(got, want) {
		t.Errorf("filtered = %v, want %v", got, want)
	}
	if _, ok := lc.List(ctx, c, podsGVR, "", nil, fields.OneTermEqualSelector("spec.hostname", "x")); ok {
		t.Error("a field the cache can't test was answered from the cache")
	}

	secrets, ok := lc.List(ctx, c, schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, "shop", nil, nil)
	if !ok || len(secrets) != 1 {
		t.Fatalf("secrets = %v, %v", secrets, ok)
	}
	if v, has := secrets[0].(*corev1.Secret).Data["password"]; !has || v != nil {
		t.Errorf("cached secret data = %q (present %v), want the key without its value", v, has)
	}

	if _, ok := lc.List(ctx, c, schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}, "", nil, nil); ok {
		t.Error("custom resources are not cached")
	}
}

// A user who may not list pods cluster-wide is served by the API server,
// and the cache doesn't keep retrying the refused list.
func TestListCache_ForbiddenFallsBack(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(testPod("shop", "web", "n1", nil))
	var lists atomic.Int32
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		lists.Add(1)
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "", nil)
	})
	lc := NewListCache()
	c := testClients(cs, "dev-alice")
	if _, ok := lc.List(context.Background(), c, podsGVR, "shop", nil, nil); ok {
		t.Fatal("forbidden list answered from the cache")
	}
	before := lists.Load()
	if _, ok := lc.List(context.Background(), c, podsGVR, "shop", nil, nil); ok {
		t.Fatal("second call answered from the cache")
	}
	if lists.Load() != before {
		t.Errorf("the cache listed again (%d -> %d) within the retry window", before, lists.Load())
	}
	// Another identity has its own informer.
	if _, ok := lc.List(context.Background(), testClients(fake.NewClientset(), "admin"), podsGVR, "", nil, nil); !ok {
		t.Error("a different identity was refused too")
	}
}

// A 401 is the credentials, which a credential plugin renews on the next
// request, not RBAC: the kind isn't refused, so search lists it from the
// API server, and the cache tries again within seconds, not after
// cacheRetryAfter's 2 minutes.
func TestListCache_UnauthorizedIsNotARefusal(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(testPod("shop", "web", "n1", nil))
	var expired atomic.Bool
	expired.Store(true)
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		if expired.Load() {
			return true, nil, apierrors.NewUnauthorized("the token has expired")
		}
		return false, nil, nil
	})
	lc := NewListCache()
	c := testClients(cs, "dev-expired")
	if _, ok := lc.List(context.Background(), c, podsGVR, "", nil, nil); ok {
		t.Fatal("a 401 answered from the cache")
	}
	if lc.Refused(c, podsGVR) {
		t.Error("a 401 counts as a refusal")
	}
	if !lc.Failed(c, podsGVR) {
		t.Error("after a 401 the cache doesn't say it can't serve the kind")
	}
	expired.Store(false) // renewed
	for deadline := time.Now().Add(cacheRetryAfter / 2); ; time.Sleep(50 * time.Millisecond) {
		if objs, ok := lc.List(context.Background(), c, podsGVR, "", nil, nil); ok && len(objs) == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the cache didn't serve pods again once the credentials were renewed")
		}
	}
}

func TestListCache_Subscribe(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(testPod("shop", "web-1", "n1", nil), testPod("blog", "db", "n1", nil))
	lc := NewListCache()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	var got []string
	snapshot, ok := lc.Subscribe(ctx, testClients(cs, ""), podsGVR, "shop", nil, nil, func(eventType string, obj runtime.Object) {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, eventType+" "+obj.(metav1.Object).GetName())
	})
	if !ok {
		t.Fatal("subscribe not served from the cache")
	}
	if want := []string{"shop/web-1"}; !equal(names(snapshot), want) {
		t.Errorf("snapshot = %v, want %v (one namespace)", names(snapshot), want)
	}

	pods := cs.CoreV1().Pods("shop")
	_, _ = pods.Create(ctx, testPod("shop", "web-2", "n1", nil), metav1.CreateOptions{})
	_, _ = cs.CoreV1().Pods("blog").Create(ctx, testPod("blog", "other", "n1", nil), metav1.CreateOptions{})
	p := testPod("shop", "web-1", "n2", nil)
	_, _ = pods.Update(ctx, p, metav1.UpdateOptions{})
	_ = pods.Delete(ctx, "web-2", metav1.DeleteOptions{})

	want := []string{"ADDED web-2", "MODIFIED web-1", "DELETED web-2"}
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		done := len(got) >= len(want)
		mu.Unlock()
		if done || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if !equal(got, want) {
		t.Errorf("events = %v, want %v", got, want)
	}
}

func TestListCache_EvictsIdle(t *testing.T) {
	t.Parallel()
	lc := NewListCache()
	c := testClients(fake.NewClientset(), "")
	if _, ok := lc.List(context.Background(), c, podsGVR, "", nil, nil); !ok {
		t.Fatal("not cached")
	}
	lc.evictIdle(time.Now().Add(cacheIdleTimeout + time.Minute))
	lc.mu.Lock()
	n := len(lc.entries)
	lc.mu.Unlock()
	if n != 0 {
		t.Errorf("%d informers left after they went idle", n)
	}
	var nilCache *ListCache
	if _, ok := nilCache.List(context.Background(), c, podsGVR, "", nil, nil); ok {
		t.Error("a nil cache answered")
	}
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// A cluster that can't be reached (its name doesn't resolve) failed every
// list after cacheSyncTimeout (20 s), although the API server could have
// said so at once. The cache stops waiting at the first such failure, and
// serves again once its informer has listed.
func TestListCache_UnreachableDoesNotWait(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(testPod("shop", "web", "n1", nil))
	var down atomic.Bool
	down.Store(true)
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		if down.Load() {
			return true, nil, errors.New(`Get "https://test:6443/api/v1/pods": dial tcp: lookup test: no such host`)
		}
		return false, nil, nil
	})
	lc := NewListCache()
	c := testClients(cs, "local-user")
	start := time.Now()
	if _, ok := lc.List(context.Background(), c, podsGVR, "shop", nil, nil); ok {
		t.Fatal("an unreachable cluster answered from the cache")
	}
	if waited := time.Since(start); waited > 5*time.Second {
		t.Fatalf("waited %s for a cluster that can't be reached", waited)
	}
	down.Store(false)
	deadline := time.Now().Add(15 * time.Second)
	for {
		if objs, ok := lc.List(context.Background(), c, podsGVR, "shop", nil, nil); ok {
			if len(objs) != 1 {
				t.Fatalf("after it came back: %v", names(objs))
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the cache didn't serve again once the cluster answered")
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// realClientsAt are clients of a real clientset for the API server at host.
func realClientsAt(t *testing.T, host string) *Clients {
	t.Helper()
	config := &rest.Config{Host: host}
	cs, err := kubernetes.NewForConfig(config)
	if err != nil {
		t.Fatal(err)
	}
	return &Clients{Context: "refusing", Clientset: cs, Config: config}
}

// A cluster that refuses connections (stopped, or a tunnel that closed)
// is told apart as fast as one whose name doesn't resolve: client-go's
// watch-list retries a refused connection without telling the informer,
// so the cache asks the API server for its version when the first list is
// slow. The cluster's other types stop waiting as soon.
func TestListCache_ARefusedConnectionDoesNotWait(t *testing.T) {
	t.Parallel()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host := "http://" + l.Addr().String()
	_ = l.Close() // nothing listens there now: connections are refused
	lc := NewListCache()
	c := realClientsAt(t, host)
	t.Cleanup(func() {
		for _, e := range lc.entries {
			e.halt()
		}
	})
	for _, gvr := range []schema.GroupVersionResource{podsGVR, {Group: "apps", Version: "v1", Resource: "deployments"}} {
		start := time.Now()
		if _, ok := lc.List(context.Background(), c, gvr, "", nil, nil); ok {
			t.Fatalf("%s: a cluster that refuses connections answered from the cache", gvr.Resource)
		}
		if waited := time.Since(start); waited > 3*time.Second {
			t.Errorf("%s: waited %s for a cluster that refuses connections", gvr.Resource, waited)
		}
	}
}

// A cluster that answers but is slow to list isn't taken for one that
// doesn't answer: the cache keeps waiting for its first list.
func TestListCache_ASlowClusterIsNotTakenAsDown(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/version" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"major":"1","minor":"37","gitVersion":"v1.37.0"}`)
			return
		}
		select { // lists and watches take their time
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() {
		close(release)
		srv.CloseClientConnections()
		srv.Close()
	})
	lc := NewListCache()
	c := realClientsAt(t, srv.URL)
	t.Cleanup(func() {
		for _, e := range lc.entries {
			e.halt()
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, ok := lc.List(ctx, c, podsGVR, "", nil, nil); ok {
		t.Fatal("listed from a cluster that hasn't answered the list")
	}
	if waited := time.Since(start); waited < time.Second {
		t.Errorf("gave up after %s on a cluster that answers its version", waited)
	}
}

// Informers were keyed by context, host and identity, so after a
// context's clients were rebuilt with other credentials for the same host
// (the kubeconfig's user changed, say) the informers started with the old
// ones kept serving, and in local mode, where the identity is "", without
// the new credentials' RBAC. They are keyed by the base clients' ID too,
// and the old informers stop.
func TestListCache_RebuiltClientsGetTheirOwnInformers(t *testing.T) {
	t.Parallel()
	lc := NewListCache()
	built := func(cs *fake.Clientset, id uint64) *Clients {
		c := testClients(cs, "")
		c.id, c.baseID = id, id
		return c
	}
	old := built(fake.NewClientset(testPod("shop", "old-creds", "n1", nil)), nextClientsID())
	if objs, ok := lc.List(context.Background(), old, podsGVR, "", nil, nil); !ok || len(objs) != 1 {
		t.Fatalf("old clients listed %v, %v", names(objs), ok)
	}
	lc.mu.Lock()
	oldEntry := lc.entries[cacheKey(old, podsGVR)]
	lc.mu.Unlock()

	rebuilt := built(fake.NewClientset(testPod("shop", "new-creds", "n1", nil)), nextClientsID())
	objs, ok := lc.List(context.Background(), rebuilt, podsGVR, "", nil, nil)
	if got := names(objs); !ok || len(got) != 1 || got[0] != "shop/new-creds" {
		t.Errorf("rebuilt clients listed %v, %v; want shop/new-creds from their own informer", got, ok)
	}
	select {
	case <-oldEntry.stop:
	default:
		t.Error("the old clients' informer still runs")
	}
	lc.mu.Lock()
	n := len(lc.entries)
	lc.mu.Unlock()
	if n != 1 {
		t.Errorf("%d informers, want only the rebuilt clients'", n)
	}

	// Impersonated clients share their base clients' informers' key, not
	// their own ID, which changes every 10 minutes (userClients).
	alice := testClients(fake.NewClientset(), "alice")
	alice.id, alice.baseID = nextClientsID(), rebuilt.ID()
	again := *alice
	again.id = nextClientsID()
	if cacheKey(alice, podsGVR) != cacheKey(&again, podsGVR) {
		t.Error("impersonated clients rebuilt from the same base clients get other informers")
	}
}

// A check that took its clients before they were retired (a slow
// cluster's background check, a request in flight) started informers on
// them, which went on listing and watching the old server with the old
// entry's credentials for 10 minutes. The cache refuses retired clients.
func TestListCache_RefusesRetiredClients(t *testing.T) {
	t.Parallel()
	lc := NewListCache()
	cs := fake.NewClientset(testPod("shop", "web", "n1", nil))
	c := testClients(cs, "")
	c.id = nextClientsID()
	c.baseID = c.id
	lc.stopBase(c.BaseID())
	if _, ok := lc.List(context.Background(), c, podsGVR, "", nil, nil); ok {
		t.Error("retired clients were listed from an informer")
	}
	lc.mu.Lock()
	n := len(lc.entries)
	lc.mu.Unlock()
	if n != 0 || len(cs.Actions()) != 0 {
		t.Errorf("%d informers and %d requests for retired clients, want none", n, len(cs.Actions()))
	}
}
