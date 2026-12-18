// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"testing"
	"time"

	"github.com/rs/zerolog"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/cache"
)

// The fields managers own, as the API server lists them: what made a
// Deployment (its selector among them), a container's resources set
// afterward, a label, kubectl apply's last-applied copy and the
// revision annotation an older controller wrote outside the status.
const (
	madeFields       = `{"f:metadata":{"f:labels":{".":{},"f:app":{}}},"f:spec":{"f:replicas":{},"f:selector":{},"f:template":{"f:metadata":{"f:labels":{}},"f:spec":{"f:containers":{"k:{\"name\":\"app\"}":{".":{},"f:image":{},"f:name":{}}}}}}}`
	appliedFields    = `{"f:metadata":{"f:annotations":{".":{},"f:kubectl.kubernetes.io/last-applied-configuration":{}},"f:labels":{".":{},"f:app":{}}},"f:spec":{"f:selector":{},"f:template":{"f:spec":{"f:containers":{"k:{\"name\":\"app\"}":{"f:image":{}}}}}}}`
	resourcesFields  = `{"f:spec":{"f:template":{"f:spec":{"f:containers":{"k:{\"name\":\"app\"}":{"f:resources":{"f:limits":{".":{},"f:memory":{}}}}}}}}}`
	labelFields      = `{"f:metadata":{"f:labels":{"f:team":{}}}}`
	annotationFields = `{"f:metadata":{"f:annotations":{"f:deployment.kubernetes.io/revision":{}}}}`
	dataFields       = `{"f:data":{".":{},"f:a":{}}}`
)

// wrote is manager's managed-fields entry, an update, owning fields, last
// written at at.
func wrote(manager string, at time.Time, fields string) metav1.ManagedFieldsEntry {
	t := metav1.NewTime(at)
	return metav1.ManagedFieldsEntry{Manager: manager, Operation: metav1.ManagedFieldsOperationUpdate, Time: &t, FieldsType: "FieldsV1", FieldsV1: metav1.NewFieldsV1(fields)}
}

// applied is wrote for a server-side apply.
func applied(manager string, at time.Time, fields string) metav1.ManagedFieldsEntry {
	e := wrote(manager, at, fields)
	e.Operation = metav1.ManagedFieldsOperationApply
	return e
}

// Who made a Deployment and who made its second revision, when the times
// managed fields keep, whole seconds, tie or nearly do. The answer is the
// same whether the Deployment is listed or read, trimmed, from the
// recorder's store, and whatever order the entries come in.
func TestHistoryCreditsTheManagerThatMadeEachChange(t *testing.T) {
	t.Parallel()
	hour := t0.Add(time.Hour)
	for _, tc := range []struct {
		name    string
		entries []metav1.ManagedFieldsEntry
		// made is when the second revision's ReplicaSet was made; zero for
		// a Deployment with one revision.
		made              time.Time
		creator, revision string
	}{
		{
			name:    "kubectl create and kubectl set resources in the same second",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, madeFields), wrote("kubectl-set", t0, resourcesFields)},
			made:    t0, creator: "kubectl-create", revision: "kubectl-set",
		},
		{
			name:    "the same, with the ReplicaSet made in the next second",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, madeFields), wrote("kubectl-set", t0, resourcesFields)},
			made:    t0.Add(time.Second), creator: "kubectl-create", revision: "kubectl-set",
		},
		{
			name:    "a second apart",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, madeFields), wrote("kubectl-set", t0.Add(time.Second), resourcesFields)},
			made:    t0.Add(time.Second), creator: "kubectl-create", revision: "kubectl-set",
		},
		{
			name:    "the creator only, applying twice in one second",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-client-side-apply", t0, appliedFields)},
			made:    t0, creator: "kubectl-client-side-apply", revision: "kubectl-client-side-apply",
		},
		{
			name:    "kubectl apply again an hour later, a label just after it was made",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-label", t0.Add(2*time.Second), labelFields), wrote("kubectl-client-side-apply", hour, appliedFields)},
			made:    hour, creator: "kubectl-client-side-apply", revision: "kubectl-client-side-apply",
		},
		{
			name:    "a label in the second it was made",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, madeFields), wrote("kubectl-annotate", t0, labelFields)},
			creator: "kubectl-create",
		},
		{
			name: "two other managers wrote the template in the same second",
			entries: []metav1.ManagedFieldsEntry{
				wrote("kubectl-create", t0, madeFields), wrote("kubectl-edit", hour, resourcesFields), wrote("kubectl-set", hour, resourcesFields),
			},
			made: hour, creator: "kubectl-create", revision: "",
		},
		{
			name: "two other managers a second either side of the ReplicaSet",
			entries: []metav1.ManagedFieldsEntry{
				wrote("kubectl-create", t0, madeFields), wrote("kubectl-set", hour, resourcesFields), wrote("kubectl-edit", hour.Add(2*time.Second), resourcesFields),
			},
			made: hour.Add(time.Second), creator: "kubectl-create", revision: "kubectl-set",
		},
		{
			name:    "a controller's write in the second it was made",
			entries: []metav1.ManagedFieldsEntry{wrote("k3s", t0, annotationFields), wrote("kubectl-create", t0, madeFields)},
			creator: "kubectl-create",
		},
		{
			name:    "a controller's write when it was made, by one that has written again since",
			entries: []metav1.ManagedFieldsEntry{wrote("kube-controller-manager", t0, annotationFields), wrote("kubectl-client-side-apply", hour, appliedFields)},
			made:    hour, creator: "kubectl-client-side-apply", revision: "kubectl-client-side-apply",
		},
		{
			name:    "helm install, then helm upgrade",
			entries: []metav1.ManagedFieldsEntry{wrote("helm", hour, madeFields)},
			made:    hour, creator: "helm", revision: "helm",
		},
		{
			name:    "helm install and kubectl set in the same second",
			entries: []metav1.ManagedFieldsEntry{wrote("helm", t0, madeFields), wrote("kubectl-set", t0, resourcesFields)},
			made:    t0, creator: "helm", revision: "kubectl-set",
		},
		{
			name:    "a server-side apply and kubectl set in the same second",
			entries: []metav1.ManagedFieldsEntry{applied("kubectl", t0, madeFields), wrote("kubectl-set", t0, resourcesFields)},
			made:    t0, creator: "kubectl", revision: "kubectl-set",
		},
		{
			name:    "kubectl create, then another tool's server-side apply",
			entries: []metav1.ManagedFieldsEntry{applied("argocd-controller", hour, madeFields), wrote("kubectl-create", t0, madeFields)},
			made:    hour, creator: "kubectl-create", revision: "argocd-controller",
		},
		{
			name:    "two server-side appliers",
			entries: []metav1.ManagedFieldsEntry{applied("kubectl", t0, madeFields), applied("argocd-controller", hour, madeFields)},
			made:    hour, creator: "kubectl", revision: "argocd-controller",
		},
		{
			name:    "made with the write a second before the creation time",
			entries: []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0.Add(-time.Second), madeFields), wrote("kubectl-label", t0.Add(time.Second), labelFields)},
			creator: "kubectl-create",
		},
	} {
		for _, reversed := range []bool{false, true} {
			entries := append([]metav1.ManagedFieldsEntry(nil), tc.entries...)
			if reversed {
				for i, j := 0, len(entries)-1; i < j; i, j = i+1, j-1 {
					entries[i], entries[j] = entries[j], entries[i]
				}
			}
			api := workloadObject("Deployment", "api", "shop:1.1", t0, entries...)
			objs := []runtime.Object{replicaSet("api", "a1", "shop:1.0", t0, tc.made, "", "1")}
			if !tc.made.IsZero() {
				objs = append(objs, replicaSet("api", "b2", "shop:1.1", tc.made, time.Time{}, "", "2"))
			}
			listed := historyClient(append(objs, api.DeepCopy())...)
			store := cache.NewStore(cache.MetaNamespaceKeyFunc)
			trimmed := api.DeepCopy()
			trim("Deployment", trimmed)
			if err := store.Add(trimmed); err != nil {
				t.Fatal(err)
			}
			for _, h := range []*history{
				{client: listed, since: t0.Add(-time.Hour), logger: zerolog.Nop()},
				{client: historyClient(objs...), stores: map[storeKey]cache.Store{{gvr: gvrDeployments}: store}, since: t0.Add(-time.Hour), logger: zerolog.Nop()},
			} {
				from := "listed"
				if h.stores != nil {
					from = "from the store"
				}
				if reversed {
					from += ", entries reversed"
				}
				got := h.read(context.Background())
				created, ok := find(got, "created", "Deployment", "api")
				if !ok || created.Manager != tc.creator {
					t.Errorf("%s (%s): created by %q, want %q", tc.name, from, created.Manager, tc.creator)
				}
				if tc.made.IsZero() {
					continue
				}
				if r, ok := byRevision(got, "deployments", "api")[2]; !ok || r.Manager != tc.revision {
					t.Errorf("%s (%s): revision 2 by %q, want %q", tc.name, from, r.Manager, tc.revision)
				}
			}
		}
	}
}

// A rollback brings back an older ReplicaSet, so the revision is dated by
// the latest write to the template, and credited to its manager when one
// manager wrote it then.
func TestHistoryCreditsARollbackToTheLatestTemplateWrite(t *testing.T) {
	t.Parallel()
	hour, later := t0.Add(time.Hour), t0.Add(2*time.Hour)
	for _, tc := range []struct {
		name    string
		entries []metav1.ManagedFieldsEntry
		want    string
	}{
		{"kubectl rollout undo", []metav1.ManagedFieldsEntry{
			wrote("kubectl-create", t0, madeFields), wrote("kubectl-set", hour, resourcesFields), wrote("kubectl-rollout", later, resourcesFields),
		}, "kubectl-rollout"},
		{"two managers in that second", []metav1.ManagedFieldsEntry{
			wrote("kubectl-create", t0, madeFields), wrote("kubectl-edit", later, resourcesFields), wrote("kubectl-rollout", later, resourcesFields),
		}, ""},
	} {
		api := workloadObject("Deployment", "api", "shop:1.0", t0, tc.entries...)
		client := historyClient(api,
			// 1.0 rolled out first and is back as revision 3; 1.1 was scaled
			// down an hour later.
			replicaSet("api", "a1", "shop:1.0", t0, t0.Add(30*time.Minute), "", "3", "1"),
			replicaSet("api", "b2", "shop:1.1", hour, later, "", "2"),
		)
		h := &history{client: client, since: t0.Add(-time.Hour), logger: zerolog.Nop()}
		r := byRevision(h.read(context.Background()), "deployments", "api")[3]
		if !r.Time.Equal(later) || r.Manager != tc.want {
			t.Errorf("%s: revision 3 at %v by %q, want %v by %q", tc.name, r.Time, r.Manager, later, tc.want)
		}
	}
}

// For ConfigMaps and Secrets the managed fields are all there is: the
// write closest to the creation made it, and the latest is the last
// write, unless two managers wrote in that second.
func TestHistoryCreditsConfigWrites(t *testing.T) {
	t.Parallel()
	hour := t0.Add(time.Hour)
	for _, tc := range []struct {
		name             string
		entries          []metav1.ManagedFieldsEntry
		creator, updater string
	}{
		{"made only", []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, dataFields)}, "kubectl-create", "-"},
		{"a label a few seconds after", []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, dataFields), wrote("kubectl-label", t0.Add(3*time.Second), labelFields)}, "kubectl-create", "kubectl-label"},
		{"a label in the same second", []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, dataFields), wrote("kubectl-label", t0, labelFields)}, "", "-"},
		{"the creator's write a second before", []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0.Add(-time.Second), dataFields), wrote("kubectl-label", t0.Add(time.Second), labelFields)}, "kubectl-create", "-"},
		{"an edit later", []metav1.ManagedFieldsEntry{wrote("kubectl-create", t0, dataFields), wrote("kubectl-edit", hour, dataFields)}, "kubectl-create", "kubectl-edit"},
		{"two managers in the last second", []metav1.ManagedFieldsEntry{
			wrote("kubectl-create", t0, dataFields), wrote("kubectl-edit", hour, dataFields), wrote("kubectl-label", hour, labelFields),
		}, "kubectl-create", ""},
		{"made by a controller", []metav1.ManagedFieldsEntry{wrote("k3s", t0, dataFields)}, "k3s", "-"},
	} {
		for _, reversed := range []bool{false, true} {
			entries := append([]metav1.ManagedFieldsEntry(nil), tc.entries...)
			if reversed {
				for i, j := 0, len(entries)-1; i < j; i, j = i+1, j-1 {
					entries[i], entries[j] = entries[j], entries[i]
				}
			}
			cm := obj(map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "cfg", "namespace": "shop", "uid": "uid-cfg", "creationTimestamp": t0.Format(time.RFC3339)}})
			cm.SetManagedFields(entries)
			got := metadataChanges(gvrConfigMaps, "ConfigMap", cm, t0.Add(-time.Hour))
			created, _ := find(got, "created", "ConfigMap", "cfg")
			updated, ok := find(got, "updated", "ConfigMap", "cfg")
			updater := updated.Manager
			if !ok {
				updater = "-"
			}
			if created.Manager != tc.creator || updater != tc.updater {
				t.Errorf("%s (reversed %v): created by %q, updated by %q; want %q, %q", tc.name, reversed, created.Manager, updater, tc.creator, tc.updater)
			}
		}
	}
}

// The recorder sees each write: the manager whose entry is new or newer
// made it. When the watch missed one in between, or a manager wrote twice
// in one second, the same tie-breaks as for the cluster's records apply.
func TestRecorderCreditsTheManagerThatMadeEachChange(t *testing.T) {
	t.Parallel()
	hour := t0.Add(time.Hour)
	version := func(rv, image string, entries ...metav1.ManagedFieldsEntry) *unstructured.Unstructured {
		u := workloadObject("Deployment", "api", image, t0, entries...)
		u.SetResourceVersion(rv)
		trim("Deployment", u)
		return u
	}
	create := wrote("kubectl-create", t0, madeFields)
	for _, tc := range []struct {
		name          string
		before, after *unstructured.Unstructured
		want          string
		sure          bool
	}{
		{
			"kubectl set in the second it was made", version("1", "shop:1.0", create), version("2", "shop:1.1", create, wrote("kubectl-set", t0, resourcesFields)),
			"kubectl-set", true,
		},
		{
			"kubectl set twice in the second it was made",
			version("2", "shop:1.1", wrote("rancher", t0, madeFields), wrote("kubectl-set", t0, resourcesFields)),
			version("3", "shop:1.2", wrote("rancher", t0, madeFields), wrote("kubectl-set", t0, resourcesFields)),
			"kubectl-set", false,
		},
		{
			"a missed write by a controller in the same second", version("1", "shop:1.0", create),
			version("3", "shop:1.1", create, wrote("argocd-controller", hour, resourcesFields), wrote("k3s", hour, annotationFields)),
			"argocd-controller", true,
		},
		{
			"missed writes by two managers in the same second", version("1", "shop:1.0", create),
			version("3", "shop:1.1", create, wrote("kubectl-edit", hour, resourcesFields), wrote("kubectl-set", hour, resourcesFields)),
			"", false,
		},
		{
			"two managers in the last second, neither newer", version("3", "shop:1.1", create, wrote("kubectl-edit", hour, resourcesFields), wrote("kubectl-set", hour, resourcesFields)),
			version("4", "shop:1.2", create, wrote("kubectl-edit", hour, resourcesFields), wrote("kubectl-set", hour, resourcesFields)),
			"", false,
		},
	} {
		for _, reversed := range []bool{false, true} {
			before, after := tc.before.DeepCopy(), tc.after.DeepCopy()
			if reversed {
				for _, u := range []*unstructured.Unstructured{before, after} {
					entries := u.GetManagedFields()
					for i, j := 0, len(entries)-1; i < j; i, j = i+1, j-1 {
						entries[i], entries[j] = entries[j], entries[i]
					}
					u.SetManagedFields(entries)
				}
			}
			if got, sure := changedBy(before, after); got != tc.want || sure != tc.sure {
				t.Errorf("%s (reversed %v): %q (sure %v), want %q (sure %v)", tc.name, reversed, got, sure, tc.want, tc.sure)
			}
		}
	}

	// A Deployment the watch delivers made, after a relist, with a later
	// write in the same second: its creator made it.
	log := NewLog(10)
	r := NewRecorder(nil, log, zerolog.Nop())
	r.handler(watched[0]).OnAdd(version("2", "shop:1.1", create, wrote("kubectl-set", t0, resourcesFields)), false)
	// As it is made it has its creator's entry only, whenever that is from.
	r.handler(watched[0]).OnAdd(version("1", "shop:1.0", wrote("kubectl-create", t0.Add(-time.Minute), madeFields)), false)
	got, _ := log.Query(Filter{}, 10)
	if len(got) != 2 || got[0].Manager != "kubectl-create" || got[1].Manager != "kubectl-create" {
		t.Errorf("created: %+v", got)
	}
}
