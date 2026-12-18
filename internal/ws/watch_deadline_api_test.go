// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
)

var deploymentsGVR = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}

// unstructuredOf is obj as the dynamic client returns it.
func unstructuredOf(t *testing.T, obj runtime.Object, apiVersion, kind string) unstructured.Unstructured {
	t.Helper()
	m, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
	if err != nil {
		t.Fatal(err)
	}
	u := unstructured.Unstructured{Object: m}
	u.SetAPIVersion(apiVersion)
	u.SetKind(kind)
	return u
}

// apiDeployments is an API server, through the dynamic client alone (as
// for a user the list cache can't serve), with one Deployment web in each
// of ns-0, ns-1 and so on: 3 replicas, 2 available, its rollout long done,
// its one pod that isn't ready unready for unreadyFor as of each list. It
// counts the lists of each resource.
type apiDeployments struct {
	dyn      *dynamicfake.FakeDynamicClient
	watchers chan *watch.FakeWatcher
	deploys  []unstructured.Unstructured

	mu    sync.Mutex
	lists map[string]int
	slow  map[string]time.Duration // a pause before a resource's list, through client
}

// client is f's dynamic client with the pauses of f.slow before each
// list. The fake holds a lock of its own while a reactor runs, so a pause
// in a reactor would make every list wait for the others.
func (f *apiDeployments) client() dynamic.Interface { return slowDynamic{f.dyn, f} }

type slowDynamic struct {
	dynamic.Interface
	f *apiDeployments
}

func (s slowDynamic) Resource(gvr schema.GroupVersionResource) dynamic.NamespaceableResourceInterface {
	return slowResource{s.Interface.Resource(gvr), s.f, gvr.Resource}
}

type slowResource struct {
	dynamic.NamespaceableResourceInterface
	f        *apiDeployments
	resource string
}

func (r slowResource) Namespace(ns string) dynamic.ResourceInterface {
	return slowNamespaced{r.NamespaceableResourceInterface.Namespace(ns), r.f, r.resource}
}

func (r slowResource) List(ctx context.Context, opts metav1.ListOptions) (*unstructured.UnstructuredList, error) {
	r.f.pause(r.resource)
	return r.NamespaceableResourceInterface.List(ctx, opts)
}

type slowNamespaced struct {
	dynamic.ResourceInterface
	f        *apiDeployments
	resource string
}

func (r slowNamespaced) List(ctx context.Context, opts metav1.ListOptions) (*unstructured.UnstructuredList, error) {
	r.f.pause(r.resource)
	return r.ResourceInterface.List(ctx, opts)
}

// pause waits f.slow[resource].
func (f *apiDeployments) pause(resource string) {
	f.mu.Lock()
	d := f.slow[resource]
	f.mu.Unlock()
	time.Sleep(d)
}

func newAPIDeployments(t *testing.T, namespaces int, deadline int32, unreadyFor time.Duration) *apiDeployments {
	t.Helper()
	f := &apiDeployments{
		dyn: dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
			deploymentsGVR: "DeploymentList", {Version: "v1", Resource: "pods"}: "PodList", {Group: "apps", Version: "v1", Resource: "replicasets"}: "ReplicaSetList",
		}),
		watchers: make(chan *watch.FakeWatcher, 8),
		lists:    map[string]int{},
		slow:     map[string]time.Duration{},
	}
	long := metav1.NewTime(time.Now().Add(-72 * time.Hour))
	for i := range namespaces {
		ns := fmt.Sprintf("ns-%d", i)
		f.deploys = append(f.deploys, unstructuredOf(t, &appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: ns, UID: types.UID("d-" + ns), Generation: 2, ResourceVersion: "90"},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](3), ProgressDeadlineSeconds: ptr.To(deadline)},
			Status: appsv1.DeploymentStatus{
				ObservedGeneration: 2, Replicas: 3, UpdatedReplicas: 3, ReadyReplicas: 2, AvailableReplicas: 2,
				Conditions: []appsv1.DeploymentCondition{
					{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: long},
					{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: long},
				},
			},
		}, "apps/v1", "Deployment"))
	}
	f.dyn.PrependReactor("list", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		resource, ns := a.GetResource().Resource, a.GetNamespace()
		f.mu.Lock()
		f.lists[resource]++
		f.mu.Unlock()
		list := &unstructured.UnstructuredList{}
		switch resource {
		case "deployments":
			for _, d := range f.deploys {
				if ns == "" || d.GetNamespace() == ns {
					list.Items = append(list.Items, *d.DeepCopy())
				}
			}
			list.SetResourceVersion("100")
		case "replicasets":
			list.Items = append(list.Items, unstructuredOf(t, &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
				Name: "web-abc", Namespace: ns, UID: types.UID("rs-" + ns),
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: types.UID("d-" + ns), Controller: ptr.To(true)}},
			}}, "apps/v1", "ReplicaSet"))
		case "pods":
			list.Items = append(list.Items, unstructuredOf(t, &corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Name: "web-abc-x", Namespace: ns, UID: types.UID("p-" + ns), CreationTimestamp: long,
					OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-abc", UID: types.UID("rs-" + ns), Controller: ptr.To(true)}},
				},
				Status: corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{
					{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(time.Now().Add(-unreadyFor))},
				}},
			}, "v1", "Pod"))
		default:
			return false, nil, nil
		}
		return true, list, nil
	})
	f.dyn.PrependWatchReactor("deployments", func(k8stesting.Action) (bool, watch.Interface, error) {
		fw := watch.NewFake()
		f.watchers <- fw
		return true, fw, nil
	})
	return f
}

// On the API path, the one a user the cache can't serve takes (as one
// who may list some namespaces only), a short Deployment is sent again at
// its deadline whether the browser brings a list of its own (listVersion)
// or not. With one, the watch had nothing to go on: it listed nothing, so
// it knew none of the browser's Deployments. It still says it resumes
// rather than sending a snapshot.
func TestResourceWatcher_APIPathSendsADeploymentAgainAtItsDeadline(t *testing.T) {
	t.Parallel()
	f := newAPIDeployments(t, 1, 2, time.Second)
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	for _, tc := range []struct {
		since k8s.ListVersion
		first string
	}{
		{k8s.ListVersion{}, MessageTypeResourceWatchSnapshot},
		{k8s.ListVersion{Fingerprint: fingerprint("d-ns-0", "90"), ResourceVersion: "90"}, MessageTypeResourceWatchResumed},
	} {
		server, client := wsPair(t)
		cfg := WatchConfig{GVR: deploymentsGVR, Namespace: "ns-0", CoalesceWindow: 20 * time.Millisecond, Since: tc.since}
		read := startWatcher(t, NewResourceWatcher("rw-api-deadline", server, hub, f.dyn, []WatchConfig{cfg}, nil), client)
		readMessage(t, read, tc.first)
		var evt WatchEvent
		_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatch).Payload, &evt)
		if evt.EventType != "MODIFIED" || evt.Name != "web" || evt.Summary.Problem != status.Unavailable {
			t.Errorf("listVersion %q: then %s %s %+v, want web MODIFIED, Unavailable", tc.since.ResourceVersion, evt.EventType, evt.Name, evt.Summary)
		}
	}
}

// counted is how many lists of resource were made, and resets the count.
func (f *apiDeployments) counted(resource string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := f.lists[resource]
	f.lists[resource] = 0
	return n
}

// A watch on the API path lists each namespace's pods and ReplicaSets once
// for its snapshot, and not again for the events that follow while those
// lists are fresh. It built three status envs, each keeping lists of its
// own: each namespace was listed twice before the snapshot went out, and
// again for its first event.
func TestResourceWatcher_APIPathListsANamespacesPodsOnce(t *testing.T) {
	t.Parallel()
	const n = 20
	f := newAPIDeployments(t, n, 600, time.Minute)
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: deploymentsGVR, CoalesceWindow: 20 * time.Millisecond}
	read := startWatcher(t, NewResourceWatcher("rw-api-lists", server, hub, f.dyn, []WatchConfig{cfg}, nil), client)
	readMessage(t, read, MessageTypeResourceWatchSnapshot)
	if pods, sets := f.counted("pods"), f.counted("replicasets"); pods != n || sets != n {
		t.Errorf("for the snapshot: %d pod lists and %d ReplicaSet lists, want %d of each", pods, sets, n)
	}

	fw := <-f.watchers
	for _, d := range f.deploys {
		u := d.DeepCopy()
		u.SetResourceVersion("101")
		fw.Modify(u)
	}
	for got := 0; got < n; {
		m := read()
		switch m.Type {
		case MessageTypeResourceWatch:
			got++
		case "resource_watch_batch":
			var evts []WatchEvent
			_ = json.Unmarshal(m.Payload, &evts)
			got += len(evts)
		}
	}
	if pods, sets := f.counted("pods"), f.counted("replicasets"); pods != 0 || sets != 0 {
		t.Errorf("for one event each: %d pod lists and %d ReplicaSet lists, want none", pods, sets)
	}
}

// A snapshot reads the pods and ReplicaSets of the namespaces with a short
// Deployment eight namespaces at a time, each once, as the per-namespace
// lists elsewhere go: one namespace after another, a slow API server (200
// ms a list here) held the snapshot of 10 namespaces back 4 s.
func TestResourceWatcher_ASnapshotReadsEightNamespacesAtATime(t *testing.T) {
	t.Parallel()
	f := newAPIDeployments(t, 10, 600, time.Minute)
	f.mu.Lock()
	f.slow["pods"], f.slow["replicasets"] = 200*time.Millisecond, 200*time.Millisecond
	f.mu.Unlock()
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: deploymentsGVR, CoalesceWindow: 20 * time.Millisecond}
	start := time.Now()
	read := startWatcher(t, NewResourceWatcher("rw-api-prefetch", server, hub, f.client(), []WatchConfig{cfg}, nil), client)
	readMessage(t, read, MessageTypeResourceWatchSnapshot)
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("the snapshot took %s, want about two rounds of lists, 0.8 s", took.Round(10*time.Millisecond))
	}
	if pods, sets := f.counted("pods"), f.counted("replicasets"); pods != 10 || sets != 10 {
		t.Errorf("%d pod lists and %d ReplicaSet lists, want 10 of each", pods, sets)
	}
}
