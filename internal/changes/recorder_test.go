// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"errors"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"
)

func listKinds() map[schema.GroupVersionResource]string {
	out := map[schema.GroupVersionResource]string{}
	for _, k := range watched {
		out[k.gvr] = k.kind + "List"
	}
	// What a recorder reads the cluster's history from, besides those, and
	// where it looks for namespaces to record one at a time.
	out[gvrReplicaSets] = "ReplicaSetList"
	out[gvrControllerRevisions] = "ControllerRevisionList"
	out[gvrNamespaces] = "NamespaceList"
	return out
}

func withManager(u *unstructured.Unstructured, manager string, at time.Time) *unstructured.Unstructured {
	t := metav1.NewTime(at)
	u.SetManagedFields([]metav1.ManagedFieldsEntry{
		{Manager: "kube-controller-manager", Operation: metav1.ManagedFieldsOperationUpdate, Subresource: "status", Time: &metav1.Time{Time: at.Add(time.Hour)}},
		{Manager: manager, Operation: metav1.ManagedFieldsOperationUpdate, Time: &t},
	})
	return u
}

func waitFor(t *testing.T, l *Log, n int) []Change {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if got, total := l.Query(Filter{Automatic: true}, 100); total >= n {
			return got
		}
		time.Sleep(20 * time.Millisecond)
	}
	got, _ := l.Query(Filter{Automatic: true}, 100)
	t.Fatalf("wanted %d changes, have %+v", n, got)
	return nil
}

func TestRecorderRecordsChangesAfterTheFirstList(t *testing.T) {
	gvrDeploy := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	gvrSecret := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	gvrCM := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}

	existing := withManager(deployment("shop:1.0", 2, nil, nil), "helm", time.Now())
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds(), existing)
	log := NewLog(100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewRecorder(client, log, zerolog.Nop()).Run(ctx)
	time.Sleep(300 * time.Millisecond) // let the informers list

	if got, _ := log.Query(Filter{}, 10); len(got) != 0 {
		t.Fatalf("what was there at the start isn't a change: %+v", got)
	}

	updated := withManager(deployment("shop:1.1", 2, nil, nil), "kubectl-edit", time.Now())
	updated.SetResourceVersion("2")
	if _, err := client.Resource(gvrDeploy).Namespace("shop").Update(ctx, updated, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	got := waitFor(t, log, 1)
	if c := got[0]; c.Action != "updated" || c.Kind != "Deployment" || c.Manager != "kubectl-edit" || len(c.Fields) != 1 || c.Fields[0].New != "shop:1.1" {
		t.Fatalf("got %+v", c)
	}

	// An autoscaler changing replicas is recorded as automatic.
	scaled := withManager(deployment("shop:1.1", 5, nil, nil), "kube-controller-manager", time.Now())
	scaled.SetResourceVersion("3")
	if _, err := client.Resource(gvrDeploy).Namespace("shop").Update(ctx, scaled, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := waitFor(t, log, 2); !got[0].Automatic {
		t.Fatalf("replicas by the controller manager: %+v", got[0])
	}

	secret := func(rv, password, kind string) *unstructured.Unstructured {
		u := obj(map[string]any{"apiVersion": "v1", "kind": "Secret", "type": kind, "metadata": map[string]any{"name": "db-" + strings.ReplaceAll(kind, "/", "-"), "namespace": "shop", "resourceVersion": rv}, "data": map[string]any{"password": password}})
		return u
	}
	for _, typ := range []string{"Opaque", "helm.sh/release.v1"} {
		if _, err := client.Resource(gvrSecret).Namespace("shop").Create(ctx, secret("1", "b2xk", typ), metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		if _, err := client.Resource(gvrSecret).Namespace("shop").Update(ctx, secret("2", "bmV3", typ), metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	// Helm's: an uninstall that deletes it says who (api.ChangeAuthor).
	cm := obj(map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "cfg", "namespace": "shop", "annotations": map[string]any{"meta.helm.sh/release-name": "podinfo"}}, "data": map[string]any{"a": "1"}})
	if _, err := client.Resource(gvrCM).Namespace("shop").Create(ctx, cm, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := client.Resource(gvrCM).Namespace("shop").Delete(ctx, "cfg", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}

	got = waitFor(t, log, 6)
	actions := []string{}
	for _, c := range got {
		actions = append(actions, c.Action+" "+c.Kind+"/"+c.Name)
		if c.Kind == "Secret" {
			for _, f := range c.Fields {
				if f.Old != "" || f.New != "" {
					t.Fatalf("a Secret's values were kept: %+v", c)
				}
			}
		}
		if strings.Contains(c.Name, "helm") {
			t.Fatalf("Helm's release records are left out: %+v", c)
		}
		if c.Action == "deleted" && c.Release != "podinfo" {
			t.Errorf("the deleted ConfigMap is podinfo's: %+v", c)
		}
	}
	// Each kind has its own watch, so only the order within a kind is fixed.
	sort.Strings(actions)
	want := "created ConfigMap/cfg, created Secret/db-Opaque, deleted ConfigMap/cfg, updated Deployment/api, updated Deployment/api, updated Secret/db-Opaque"
	if strings.Join(actions, ", ") != want {
		t.Fatalf("got %s", strings.Join(actions, ", "))
	}
}

func TestChangedByTellsApartChangesInTheSameSecond(t *testing.T) {
	at := metav1.NewTime(time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC))
	later := metav1.NewTime(at.Add(time.Second))
	entries := func(label, rollout metav1.Time) []metav1.ManagedFieldsEntry {
		return []metav1.ManagedFieldsEntry{
			{Manager: "kubectl-label", Operation: metav1.ManagedFieldsOperationUpdate, Time: &label},
			{Manager: "kubectl-rollout", Operation: metav1.ManagedFieldsOperationUpdate, Time: &rollout},
		}
	}
	before, after := deployment("a", 1, nil, nil), deployment("a", 1, nil, nil)
	// The rollout ran first; the label came in the same second, after it.
	before.SetManagedFields(entries(at, later))
	after.SetManagedFields(entries(later, later))
	if got, sure := changedBy(before, after); got != "kubectl-label" || !sure {
		t.Fatalf("got %q", got)
	}
}

// hpaFor is an autoscaler in shop that targets the Deployment named name.
func hpaFor(name string) *unstructured.Unstructured {
	return obj(map[string]any{
		"apiVersion": "autoscaling/v2", "kind": "HorizontalPodAutoscaler",
		"metadata": map[string]any{"name": name, "namespace": "shop"},
		"spec":     map[string]any{"scaleTargetRef": map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": name}},
	})
}

// On k3s an autoscaler's scale is written as "k3s" through the scale
// subresource, whose managed-fields entry has no time. It is the
// autoscaler's (automatic), not the last person's to touch the Deployment.
func TestRecorderCreditsAnAutoscalersScaleOnK3s(t *testing.T) {
	t.Parallel()
	deploy := watched[0]
	set := metav1.NewTime(time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC))
	kubectlSet := metav1.ManagedFieldsEntry{Manager: "kubectl-set", Operation: metav1.ManagedFieldsOperationUpdate, Time: &set}
	k3sScale := metav1.ManagedFieldsEntry{Manager: "k3s", Operation: metav1.ManagedFieldsOperationUpdate, Subresource: "scale"}
	version := func(replicas int64, rv string, entries ...metav1.ManagedFieldsEntry) *unstructured.Unstructured {
		u := deployment("shop:1.0", replicas, nil, nil)
		u.SetResourceVersion(rv)
		u.SetManagedFields(entries)
		return u
	}
	record := func(hpas bool, before, after *unstructured.Unstructured) Change {
		t.Helper()
		log := NewLog(10)
		r := NewRecorder(nil, log, zerolog.Nop())
		if hpas {
			// The namespace's own watch, as for an identity limited to it.
			r.hpas["shop"] = cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc})
			if err := r.hpas["shop"].Add(hpaFor("api")); err != nil {
				t.Fatal(err)
			}
		}
		r.handler(deploy).OnUpdate(before, after)
		got, _ := log.Query(Filter{Automatic: true}, 10)
		if len(got) != 1 {
			t.Fatalf("changes %+v, want one", got)
		}
		return got[0]
	}

	// The first scale: the scale entry appears.
	if c := record(true, version(1, "1", kubectlSet), version(3, "2", kubectlSet, k3sScale)); !c.Automatic || c.Manager != "k3s" {
		t.Errorf("first scale: automatic %v by %q, want automatic by k3s", c.Automatic, c.Manager)
	}
	// Later ones: the entry was there already and still has no time.
	if c := record(true, version(3, "2", kubectlSet, k3sScale), version(5, "3", kubectlSet, k3sScale)); !c.Automatic || c.Manager != "k3s" {
		t.Errorf("later scale: automatic %v by %q, want automatic by k3s", c.Automatic, c.Manager)
	}
	// Without an autoscaler nothing says an autoscaler did it, so it isn't
	// hidden; the scale entry, which owns the replicas, says who wrote them.
	if c := record(false, version(3, "2", kubectlSet, k3sScale), version(5, "3", kubectlSet, k3sScale)); c.Automatic || c.Manager != "k3s" {
		t.Errorf("with no autoscaler: automatic %v by %q, want k3s, shown", c.Automatic, c.Manager)
	}
	// Someone scaling twice through the scale subresource, before the autoscaler takes the replicas back.
	kgScale := metav1.ManagedFieldsEntry{Manager: "kubeglass", Operation: metav1.ManagedFieldsOperationUpdate, Subresource: "scale"}
	if c := record(true, version(3, "2", kubectlSet, kgScale), version(4, "3", kubectlSet, kgScale)); c.Automatic || c.Manager != "kubeglass" {
		t.Errorf("by hand again: automatic %v by %q, want kubeglass, shown", c.Automatic, c.Manager)
	}
	// Someone scaling by hand has an entry of their own with a time.
	later := metav1.NewTime(set.Add(time.Minute))
	byHand := metav1.ManagedFieldsEntry{Manager: "kubectl", Operation: metav1.ManagedFieldsOperationUpdate, Subresource: "scale", Time: &later}
	if c := record(true, version(3, "2", kubectlSet, k3sScale), version(4, "3", kubectlSet, k3sScale, byHand)); c.Automatic || c.Manager != "kubectl" {
		t.Errorf("by hand: automatic %v by %q, want kubectl, shown", c.Automatic, c.Manager)
	}
}

// A scale through the scale subresource, which on k3s writes its entry
// without a time, was put down to the manager of the newest timed entry,
// which owns other fields: two scales from KubeGlass's list and one kubectl
// scale read "by kubectl-patch", 40 minutes after kubectl-patch last wrote.
func TestRecorderCreditsAScaleToItsScaleEntry(t *testing.T) {
	t.Parallel()
	deploy := watched[0]
	created := metav1.NewTime(time.Date(2026, 10, 15, 4, 0, 0, 0, time.UTC))
	patched := metav1.NewTime(time.Date(2026, 10, 15, 5, 28, 53, 0, time.UTC))
	create := metav1.ManagedFieldsEntry{
		Manager: "kubectl-create", Operation: metav1.ManagedFieldsOperationUpdate, Time: &created,
		FieldsV1: metav1.NewFieldsV1(`{"f:spec":{"f:selector":{},"f:template":{}}}`),
	}
	patch := metav1.ManagedFieldsEntry{
		Manager: "kubectl-patch", Operation: metav1.ManagedFieldsOperationUpdate, Time: &patched,
		FieldsV1: metav1.NewFieldsV1(`{"f:spec":{"f:template":{}}}`),
	}
	kgScale := metav1.ManagedFieldsEntry{Manager: "kubeglass", Operation: metav1.ManagedFieldsOperationUpdate, Subresource: "scale"}
	kubectlScale := metav1.ManagedFieldsEntry{Manager: "kubectl", Operation: metav1.ManagedFieldsOperationUpdate, Subresource: "scale"}
	edited := metav1.NewTime(time.Date(2026, 10, 15, 5, 40, 0, 0, time.UTC))
	kgEdit := metav1.ManagedFieldsEntry{
		Manager: "kubeglass", Operation: metav1.ManagedFieldsOperationUpdate, Time: &edited,
		FieldsV1: metav1.NewFieldsV1(`{"f:spec":{"f:template":{}}}`),
	}
	version := func(replicas int64, rv string, entries ...metav1.ManagedFieldsEntry) *unstructured.Unstructured {
		u := deployment("crashy:8", replicas, nil, nil)
		u.SetName("crashy")
		u.SetResourceVersion(rv)
		u.SetCreationTimestamp(created)
		u.SetManagedFields(entries)
		return u
	}
	for _, step := range []struct {
		name          string
		before, after *unstructured.Unstructured
		want          string
	}{
		{"the first KubeGlass scale, whose entry appears", version(2, "1", create, patch), version(1, "2", create, patch, kgScale), "kubeglass"},
		{"the second, its entry there already", version(1, "2", create, patch, kgScale), version(2, "3", create, patch, kgScale), "kubeglass"},
		{"kubectl scale after it, which takes the replicas from KubeGlass's entry", version(2, "3", create, patch, kgScale), version(1, "4", create, patch, kubectlScale), "kubectl"},
		{"kubectl scale again", version(1, "4", create, patch, kubectlScale), version(2, "5", create, patch, kubectlScale), "kubectl"},
		// KubeGlass also wrote the template earlier; that write's time isn't the scale's.
		{"a KubeGlass scale after a KubeGlass edit", version(2, "6", create, kgEdit, kgScale), version(3, "7", create, kgEdit, kgScale), "kubeglass"},
	} {
		log := NewLog(10)
		r := NewRecorder(nil, log, zerolog.Nop())
		r.handler(deploy).OnUpdate(step.before, step.after)
		got, _ := log.Query(Filter{Automatic: true}, 10)
		if len(got) != 1 {
			t.Fatalf("%s: changes %+v, want one", step.name, got)
		}
		// The scale entry has no time, so the change isn't dated from kubectl-patch's.
		if c := got[0]; c.Manager != step.want || !c.Written.IsZero() || c.Automatic {
			t.Errorf("%s: by %q written %v automatic %v, want by %q, undated, shown", step.name, c.Manager, c.Written, c.Automatic, step.want)
		}
	}
}

// When no entry says who made a change, the guess is the manager that
// wrote last, in the second the change was made in; one whose last write
// was long before the change was seen didn't make it.
func TestRecorderNamesNobodyWhenTheLastWriteIsLongBeforeTheChange(t *testing.T) {
	t.Parallel()
	deploy := watched[0]
	record := func(at time.Time) Change {
		t.Helper()
		patched := metav1.NewTime(at.Truncate(time.Second))
		patch := metav1.ManagedFieldsEntry{
			Manager: "kubectl-patch", Operation: metav1.ManagedFieldsOperationUpdate, Time: &patched,
			FieldsV1: metav1.NewFieldsV1(`{"f:spec":{"f:template":{}}}`),
		}
		before, after := deployment("shop:1.0", 1, nil, nil), deployment("shop:1.1", 1, nil, nil)
		before.SetResourceVersion("1")
		after.SetResourceVersion("2")
		before.SetManagedFields([]metav1.ManagedFieldsEntry{patch})
		after.SetManagedFields([]metav1.ManagedFieldsEntry{patch})
		log := NewLog(10)
		r := NewRecorder(nil, log, zerolog.Nop())
		r.handler(deploy).OnUpdate(before, after)
		got, _ := log.Query(Filter{Automatic: true}, 10)
		if len(got) != 1 {
			t.Fatalf("changes %+v, want one", got)
		}
		return got[0]
	}
	if c := record(time.Now().Add(-40 * time.Minute)); c.Manager != "" || !c.Written.IsZero() {
		t.Errorf("last write 40 minutes before: by %q written %v, want nobody", c.Manager, c.Written)
	}
	// Written again in the same second as before: the entry's time doesn't move.
	if c := record(time.Now()); c.Manager != "kubectl-patch" {
		t.Errorf("last write just now: by %q, want kubectl-patch", c.Manager)
	}
}

// k3s and MicroK8s run the controllers in one binary, which writes as
// "k3s" or "kubelite".
func TestAutomaticKnowsTheControllerManagersOfK3sAndMicroK8s(t *testing.T) {
	t.Parallel()
	replicas := []FieldChange{{Path: "spec.replicas", Old: "1", New: "3"}}
	for _, m := range []string{"kube-controller-manager", "k3s", "kubelite"} {
		if !automatic(Change{Manager: m, Fields: replicas}) {
			t.Errorf("%s setting replicas should be automatic", m)
		}
	}
	if automatic(Change{Manager: "k3s", Fields: []FieldChange{{Path: "spec.template.spec.containers[app].image"}}}) {
		t.Error("only replicas are automatic")
	}
	if automatic(Change{Manager: "kubectl-scale", Fields: replicas}) {
		t.Error("kubectl scale is someone's")
	}
}

func TestRecorderSaysWhichKindsItMayNotListEverywhere(t *testing.T) {
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds())
	// The cluster's credentials may list Deployments and ConfigMaps in some namespaces only.
	client.PrependReactor("list", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if r := a.GetResource().Resource; (r == "deployments" || r == "configmaps") && a.GetNamespace() == "" {
			return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("namespaced role"))
		}
		return false, nil, nil
	})
	log := NewLog(10)
	// It keeps looking for namespaces to record those in.
	running(t, NewRecorder(client, log, zerolog.Nop()))
	deadline := time.Now().Add(5 * time.Second)
	for log.Unrecorded() == nil && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := strings.Join(log.Unrecorded(), ","); got != "deployments,configmaps" {
		t.Fatalf("unrecorded: %q", got)
	}
}

func TestRecorderSaysWhenItMayListNothingEverywhere(t *testing.T) {
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds())
	client.PrependReactor("list", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("namespaced role"))
	})
	log := NewLog(10)
	// With nothing to watch, it keeps looking for namespaces it may.
	running(t, NewRecorder(client, log, zerolog.Nop()))
	deadline := time.Now().Add(5 * time.Second)
	for log.Unrecorded() == nil && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := len(log.Unrecorded()); got != len(watched) {
		t.Fatalf("unrecorded %d of %d kinds: %v", got, len(watched), log.Unrecorded())
	}
}
