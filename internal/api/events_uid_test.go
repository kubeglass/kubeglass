// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A pod deleted and made again under its name (every StatefulSet pod)
// shows only its own events, as kubectl describe does, though the old
// pod's stay for an hour. Events with no UID are kept, and so are a
// node's kubelet events, which name the node in place of its UID.
func TestEventsOfThisIncarnationOnly(t *testing.T) {
	event := func(name, kind, obj, uid, reason string) *corev1.Event {
		return &corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: name, Namespace: "shop"},
			InvolvedObject: corev1.ObjectReference{Kind: kind, Name: obj, Namespace: "shop", UID: types.UID(uid)},
			Reason:         reason, Type: corev1.EventTypeWarning, Message: reason, Count: 1,
		}
	}
	nodeEvent := func(name, uid, reason string) *corev1.Event {
		e := event(name, "Node", "node-1", uid, reason)
		e.Namespace, e.InvolvedObject.Namespace = "default", ""
		return e
	}
	owner := []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "StatefulSet", Name: "db", UID: "uid-sts", Controller: ptr.To(true)}}
	objs := []runtime.Object{
		&appsv1.StatefulSet{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "shop", UID: "uid-sts"}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "db-0", Namespace: "shop", UID: "uid-new", OwnerReferences: owner}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1", UID: "uid-node"}},
		event("old-1", "Pod", "db-0", "uid-old", "Failed"),
		event("old-2", "Pod", "db-0", "uid-old", "BackOff"),
		event("new-1", "Pod", "db-0", "uid-new", "Pulled"),
		event("new-2", "Pod", "db-0", "uid-new", "Started"),
		event("no-uid", "Pod", "db-0", "", "Noted"),
		event("sts-old", "StatefulSet", "db", "uid-sts-old", "SuccessfulDelete"),
		event("sts-new", "StatefulSet", "db", "uid-sts", "SuccessfulCreate"),
		nodeEvent("node-kubelet", "node-1", "NodeReady"),
		nodeEvent("node-controller", "uid-node", "RegisteredNode"),
		nodeEvent("node-old", "uid-node-old", "RemovingNode"),
	}
	for _, cached := range []bool{true, false} {
		h, router := testAPIRouter(t, objs...)
		if !cached {
			k8s.DisableListCacheForTest(h.kubeManager)
		}
		// The fake API server ignores field selectors without the cache;
		// only "keep" is what the selector would let through.
		get := func(path string, keep ...string) []string {
			t.Helper()
			rec := apiGet(t, router, path)
			if rec.Code != http.StatusOK {
				t.Fatalf("cached=%v %s: %d %s", cached, path, rec.Code, rec.Body)
			}
			var resp struct{ Data []DedupedEvent }
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			var out []string
			for _, e := range resp.Data {
				if len(keep) == 0 || slices.Contains(keep, e.InvolvedObject.Name) {
					out = append(out, e.Reason)
				}
			}
			slices.Sort(out)
			return out
		}
		if got, want := get("/api/v1/events?namespace=shop&involvedKind=Pod&involvedName=db-0&involvedUID=uid-new", "db-0"), []string{"Noted", "Pulled", "Started"}; !slices.Equal(got, want) {
			t.Errorf("cached=%v: the new pod's events = %v, want %v", cached, got, want)
		}
		if got, want := get("/api/v1/events?namespace=shop&involvedKind=StatefulSet&involvedName=db&involvedUID=uid-sts&includeOwned=true"), []string{"Pulled", "Started", "SuccessfulCreate"}; !slices.Equal(got, want) {
			t.Errorf("cached=%v: the StatefulSet with its pod = %v, want %v", cached, got, want)
		}
		if got, want := get("/api/v1/events?involvedKind=Node&involvedName=node-1&involvedUID=uid-node", "node-1"), []string{"NodeReady", "RegisteredNode"}; !slices.Equal(got, want) {
			t.Errorf("cached=%v: the node's events = %v, want %v", cached, got, want)
		}
		// Without a UID, every incarnation's, as before.
		if got := get("/api/v1/events?namespace=shop&involvedKind=Pod&involvedName=db-0", "db-0"); len(got) != 5 {
			t.Errorf("cached=%v: without involvedUID = %v, want all 5", cached, got)
		}
		if rec := apiGet(t, router, "/api/v1/events?namespace=shop&involvedName=db-0&involvedUID=a%2Cb%3Dc"); rec.Code != http.StatusBadRequest {
			t.Errorf("cached=%v: a UID with , and = answered %d, want 400", cached, rec.Code)
		}
	}
}
