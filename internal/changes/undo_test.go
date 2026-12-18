// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	dynamicfake "k8s.io/client-go/dynamic/fake"
)

func image(t *testing.T, u *unstructured.Unstructured, container string) string {
	t.Helper()
	list, _, _ := unstructured.NestedSlice(u.Object, "spec", "template", "spec", "containers")
	for _, c := range list {
		if m := c.(map[string]any); m["name"] == container {
			return m["image"].(string)
		}
	}
	t.Fatalf("no container %s", container)
	return ""
}

// recorded is what the recorder keeps of an update from before to after.
func recorded(t *testing.T, kind string, before, after *unstructured.Unstructured) Change {
	t.Helper()
	b, a := before.DeepCopy(), after.DeepCopy()
	trim(kind, b)
	trim(kind, a)
	gvr := gvrDeployments
	for _, k := range watched {
		if k.kind == kind {
			gvr = k.gvr
		}
	}
	c := Change{ID: 7, Action: "updated", Group: gvr.Group, Resource: gvr.Resource, Kind: kind, Namespace: after.GetNamespace(), Name: after.GetName()}
	c.Undo, c.NoRevert = undoUpdate(kind, b, a)
	c.Revertible = c.Undo != nil
	return c
}

func TestRevertPutsBackWhatTheChangeSet(t *testing.T) {
	before := deployment("shop:1.0", 2, map[string]any{"team": "payments"}, nil)
	after := deployment("shop:1.1", 2, map[string]any{"team": "payments", "kubernetes.io/change-cause": "1.1"}, nil)
	c := recorded(t, "Deployment", before, after)
	if !c.Revertible {
		t.Fatalf("an image change should be revertible, got %q", c.NoRevert)
	}

	// Since the change, an autoscaler set replicas. Undoing the image
	// change must leave that alone.
	now := after.DeepCopy()
	_ = unstructured.SetNestedField(now.Object, int64(5), "spec", "replicas")
	client := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), now)

	was, got, err := Revert(context.Background(), client, c, false)
	if err != nil {
		t.Fatal(err)
	}
	if image(t, was, "app") != "shop:1.1" {
		t.Errorf("before should be the object as it was, got %s", image(t, was, "app"))
	}
	if image(t, got, "app") != "shop:1.0" || image(t, got, "proxy") != "envoy:1.30" {
		t.Errorf("images after revert: app %s, proxy %s", image(t, got, "app"), image(t, got, "proxy"))
	}
	if r, _, _ := unstructured.NestedInt64(got.Object, "spec", "replicas"); r != 5 {
		t.Errorf("replicas = %d, the autoscaler's 5 should stay", r)
	}
	if _, ok := got.GetAnnotations()["kubernetes.io/change-cause"]; ok {
		t.Error("the annotation the change added should be gone")
	}
	if got.GetAnnotations()["team"] != "payments" {
		t.Error("annotations the change didn't touch should stay")
	}
}

func TestRevertRefusesWhenTheFieldsChangedAgain(t *testing.T) {
	before := deployment("shop:1.0", 2, nil, nil)
	after := deployment("shop:1.1", 2, nil, nil)
	c := recorded(t, "Deployment", before, after)

	later := deployment("shop:1.2", 2, nil, nil)
	client := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), later)
	_, _, err := Revert(context.Background(), client, c, false)
	var since *ChangedSinceError
	if !errors.As(err, &since) {
		t.Fatalf("want ChangedSinceError, got %v", err)
	}
	if len(since.Paths) != 1 || since.Paths[0] != "spec.template.spec.containers[app].image" {
		t.Errorf("paths = %v", since.Paths)
	}
	got, _ := client.Resource(gvrDeployments).Namespace("shop").Get(context.Background(), "api", metav1.GetOptions{})
	if image(t, got, "app") != "shop:1.2" {
		t.Error("a refused revert must not change the object")
	}
}

func TestSecretValuesCantBeReverted(t *testing.T) {
	secret := func(pw string, labels map[string]any) *unstructured.Unstructured {
		return obj(map[string]any{
			"apiVersion": "v1", "kind": "Secret",
			"metadata": map[string]any{"name": "db", "namespace": "shop", "labels": labels},
			"data":     map[string]any{"password": pw},
		})
	}
	c := recorded(t, "Secret", secret("b2xk", nil), secret("bmV3", nil))
	if c.Revertible || c.NoRevert != NoRevertSecret {
		t.Errorf("a Secret value change: revertible %v, reason %q", c.Revertible, c.NoRevert)
	}
	// Its labels are another matter: the values are the same on both sides.
	c = recorded(t, "Secret", secret("b2xk", nil), secret("b2xk", map[string]any{"tier": "db"}))
	if !c.Revertible {
		t.Errorf("a Secret label change should be revertible, got %q", c.NoRevert)
	}
	if strings.Contains(string(c.Undo.Patch)+string(c.Undo.Expect), "sha256") {
		t.Error("the undo must not hold Secret value hashes")
	}
}

func TestDeletedObjectsComeBack(t *testing.T) {
	svc := obj(map[string]any{
		"apiVersion": "v1", "kind": "Service",
		"metadata": map[string]any{"name": "web", "namespace": "shop", "uid": "u1", "resourceVersion": "9", "labels": map[string]any{"app": "web"}},
		"spec": map[string]any{
			"clusterIP": "10.96.0.7", "clusterIPs": []any{"10.96.0.7"},
			"selector": map[string]any{"app": "web"},
			"ports":    []any{map[string]any{"port": int64(80)}},
		},
		"status": map[string]any{"loadBalancer": map[string]any{}},
	})
	trim("Service", svc)
	u, why := undoDelete("Service", svc)
	if u == nil {
		t.Fatalf("not restorable: %s", why)
	}
	c := Change{ID: 3, Action: "deleted", Resource: "services", Kind: "Service", Namespace: "shop", Name: "web", Undo: u, Revertible: true}
	client := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	_, got, err := Revert(context.Background(), client, c, false)
	if err != nil {
		t.Fatal(err)
	}
	if got.GetUID() != "" || got.GetLabels()["app"] != "web" {
		t.Errorf("restored metadata: %+v", got.Object["metadata"])
	}
	if _, ok, _ := unstructured.NestedString(got.Object, "spec", "clusterIP"); ok {
		t.Error("a restored Service should get a new cluster IP")
	}
	if _, ok := got.Object["status"]; ok {
		t.Error("status isn't restored")
	}
}

func TestLogDropsTheOldestUndosPastItsBudget(t *testing.T) {
	old := undoBudget
	undoBudget = 100
	defer func() { undoBudget = old }()

	l := NewLog(10)
	big := &Undo{Patch: []byte(strings.Repeat("x", 60))}
	first := l.Add(Change{Action: "updated", Undo: big, Revertible: true})
	second := l.Add(Change{Action: "updated", Undo: big, Revertible: true})

	if c, _ := l.Get(first.ID); c.Undo != nil || c.Revertible || c.NoRevert != NoRevertExpired {
		t.Errorf("the oldest undo should go: %+v", c)
	}
	if c, _ := l.Get(second.ID); c.Undo == nil || !c.Revertible {
		t.Errorf("the newest undo should stay: %+v", c)
	}
	if !l.MarkReverted(second.ID) || l.MarkReverted(second.ID) {
		t.Error("MarkReverted should report the first time only")
	}
}

// Where the undo removes a whole field, the field must hold exactly what
// the change left there, at any depth; elsewhere a field may hold more.
func TestMismatchesWantAFieldTheUndoRemovesExactly(t *testing.T) {
	for _, tc := range []struct {
		name             string
		want, have, undo string
		differ           []string
	}{
		{"data removed, another key added since", `{"data":{"y":"2"}}`, `{"data":{"y":"2","z":"3"}}`, `{"data":null}`, []string{"data.z"}},
		{"a selector removed, another key added since", `{"spec":{"selector":{"app":"web"}}}`, `{"spec":{"selector":{"app":"web","tier":"api"}}}`, `{"spec":{"selector":null}}`, []string{"spec.selector.tier"}},
		{"a selector removed, a key expected absent is", `{"spec":{"selector":{"app":"web","tier":null}}}`, `{"spec":{"selector":{"app":"web"}}}`, `{"spec":{"selector":null}}`, nil},
		{"one key removed, another key added since", `{"data":{"y":"2"}}`, `{"data":{"y":"2","z":"3"}}`, `{"data":{"y":null}}`, nil},
	} {
		var want, have, undo any
		for _, j := range []struct {
			s string
			v *any
		}{{tc.want, &want}, {tc.have, &have}, {tc.undo, &undo}} {
			if err := json.Unmarshal([]byte(j.s), j.v); err != nil {
				t.Fatal(err)
			}
		}
		var differ []string
		mismatches(want, have, undo, "", &differ)
		if !slices.Equal(differ, tc.differ) {
			t.Errorf("%s: differ at %v, want %v", tc.name, differ, tc.differ)
		}
	}
}
