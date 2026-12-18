// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/url"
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

func TestEventsIncludeOwned(t *testing.T) {
	owner := func(kind, name, uid string) []metav1.OwnerReference {
		return []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: kind, Name: name, UID: types.UID(uid), Controller: ptr.To(true)}}
	}
	event := func(name, kind, obj, uid, reason string) *corev1.Event {
		return &corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: name, Namespace: "shop"},
			InvolvedObject: corev1.ObjectReference{Kind: kind, Name: obj, Namespace: "shop", UID: types.UID(uid)},
			Reason:         reason, Type: corev1.EventTypeWarning, Message: reason, Count: 1,
		}
	}
	objs := []runtime.Object{
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "uid-web"}},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "shop", UID: "uid-rs", OwnerReferences: owner("Deployment", "web", "uid-web")}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web-abc-1", Namespace: "shop", UID: "uid-pod", OwnerReferences: owner("ReplicaSet", "web-abc", "uid-rs")}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "db-0", Namespace: "shop", UID: "uid-db"}},
		event("e1", "Deployment", "web", "uid-web", "ScalingReplicaSet"),
		event("e2", "ReplicaSet", "web-abc", "uid-rs", "SuccessfulCreate"),
		event("e3", "Pod", "web-abc-1", "uid-pod", "FailedScheduling"),
		event("e4", "Pod", "db-0", "uid-db", "BackOff"),
	}
	for _, cached := range []bool{true, false} {
		h, router := testAPIRouter(t, objs...)
		if !cached {
			k8s.DisableListCacheForTest(h.kubeManager)
		}
		get := func(path string) []string {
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
				out = append(out, e.Reason)
			}
			slices.Sort(out)
			return out
		}
		// The fake API server ignores field selectors, so only the cache
		// narrows a plain query.
		if got := get("/api/v1/events?namespace=shop&involvedKind=Deployment&involvedName=web"); cached && !slices.Equal(got, []string{"ScalingReplicaSet"}) {
			t.Errorf("cached=%v: the Deployment's own events = %v", cached, got)
		}
		if got := get("/api/v1/events?namespace=shop&involvedKind=Deployment&involvedName=web&includeOwned=true"); !slices.Equal(got, []string{"FailedScheduling", "ScalingReplicaSet", "SuccessfulCreate"}) {
			t.Errorf("cached=%v: with what it owns = %v", cached, got)
		}
		if got := get("/api/v1/namespaces/shop/events?involvedKind=ReplicaSet&involvedName=web-abc&includeOwned=true"); !slices.Equal(got, []string{"FailedScheduling", "SuccessfulCreate"}) {
			t.Errorf("cached=%v: the ReplicaSet with its pod = %v", cached, got)
		}
		if rec := apiGet(t, router, "/api/v1/events?involvedKind=Deployment&involvedName=web&includeOwned=true"); rec.Code != http.StatusBadRequest {
			t.Errorf("cached=%v: without a namespace: %d", cached, rec.Code)
		}
	}
}

// The events of an RBAC object, whose name has colons, are found by that
// name; a comma or an equals sign in a name can't add terms to the selector.
func TestEventsOfAnObjectWithColonsInItsName(t *testing.T) {
	t.Parallel()
	event := func(name, obj string) *corev1.Event {
		return &corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: name, Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{Kind: "ClusterRole", Name: obj},
			Reason:         name, Type: corev1.EventTypeNormal, Message: name, Count: 1,
		}
	}
	_, router := testAPIRouter(t, event("about-node", "system:node"), event("about-edit", "system:aggregate-to-edit"), event("about-ab", "a,b=c"))
	get := func(path string) []string {
		t.Helper()
		rec := apiGet(t, router, path)
		requireStatus(t, rec, http.StatusOK)
		var resp struct{ Data []DedupedEvent }
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, e := range resp.Data {
			out = append(out, e.Reason)
		}
		return out
	}
	if got := get("/api/v1/events?involvedKind=ClusterRole&involvedName=system%3Anode"); !slices.Equal(got, []string{"about-node"}) {
		t.Errorf("system:node's events = %v, want about-node", got)
	}
	if got := get("/api/v1/events?involvedKind=ClusterRole&involvedName=" + url.QueryEscape("a,b=c")); !slices.Equal(got, []string{"about-ab"}) {
		t.Errorf("a,b=c's events = %v, want about-ab", got)
	}
}
