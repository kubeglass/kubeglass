// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	metadatafake "k8s.io/client-go/metadata/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"
)

var t0 = time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)

// entry is a managed-fields entry by manager at at; with template it owns
// the pod template's containers.
func entry(manager string, at time.Time, template bool) metav1.ManagedFieldsEntry {
	fields := `{"f:metadata":{"f:labels":{}}}`
	if template {
		fields = `{"f:spec":{"f:template":{"f:spec":{"f:containers":{}}}}}`
	}
	t := metav1.NewTime(at)
	return metav1.ManagedFieldsEntry{Manager: manager, Operation: metav1.ManagedFieldsOperationUpdate, Time: &t, FieldsType: "FieldsV1", FieldsV1: metav1.NewFieldsV1(fields)}
}

func podTemplate(image string, extra map[string]any) map[string]any {
	labels := map[string]any{"app": "api"}
	for k, v := range extra {
		labels[k] = v
	}
	return map[string]any{
		"metadata": map[string]any{"labels": labels, "creationTimestamp": nil},
		"spec": map[string]any{"containers": []any{
			map[string]any{"name": "app", "image": image},
		}},
	}
}

func workloadObject(kind, name, image string, created time.Time, writes ...metav1.ManagedFieldsEntry) *unstructured.Unstructured {
	u := obj(map[string]any{
		"apiVersion": "apps/v1", "kind": kind,
		"metadata": map[string]any{"name": name, "namespace": "shop", "uid": "uid-" + name, "resourceVersion": "9", "creationTimestamp": created.Format(time.RFC3339)},
		"spec":     map[string]any{"replicas": int64(2), "template": podTemplate(image, nil)},
	})
	u.SetManagedFields(writes)
	return u
}

func ownedByController(u *unstructured.Unstructured, kind, name string) {
	yes := true
	u.SetOwnerReferences([]metav1.OwnerReference{{APIVersion: "apps/v1", Kind: kind, Name: name, UID: types.UID("uid-" + name), Controller: &yes}})
}

// replicaSet is one of name's ReplicaSets, made at made, for revisions
// (the current one first), last scaled at scaled.
func replicaSet(owner, hash, image string, made, scaled time.Time, cause string, revisions ...string) *unstructured.Unstructured {
	annotations := map[string]any{revisionAnnotation: revisions[0]}
	if len(revisions) > 1 {
		annotations[revisionHistoryAnnotation] = strings.Join(revisions[1:], ",")
	}
	if cause != "" {
		annotations[changeCauseAnnotation] = cause
	}
	u := obj(map[string]any{
		"apiVersion": "apps/v1", "kind": "ReplicaSet",
		"metadata": map[string]any{"name": owner + "-" + hash, "namespace": "shop", "uid": "uid-rs-" + hash, "creationTimestamp": made.Format(time.RFC3339), "annotations": annotations},
		"spec":     map[string]any{"template": podTemplate(image, map[string]any{"pod-template-hash": hash})},
	})
	ownedByController(u, "Deployment", owner)
	if !scaled.IsZero() {
		at := metav1.NewTime(scaled)
		u.SetManagedFields([]metav1.ManagedFieldsEntry{{Manager: "k3s", Operation: metav1.ManagedFieldsOperationUpdate, Time: &at}})
	}
	return u
}

func controllerRevision(ownerKind, owner, image string, revision int64, made time.Time) *unstructured.Unstructured {
	tmpl := podTemplate(image, nil)
	tmpl["$patch"] = "replace"
	u := obj(map[string]any{
		"apiVersion": "apps/v1", "kind": "ControllerRevision",
		"metadata": map[string]any{"name": fmt.Sprintf("%s-%d", owner, revision), "namespace": "shop", "creationTimestamp": made.Format(time.RFC3339)},
		"revision": revision,
		"data":     map[string]any{"spec": map[string]any{"template": tmpl}},
	})
	ownedByController(u, ownerKind, owner)
	return u
}

func historyClient(objs ...runtime.Object) dynamic.Interface {
	return dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds(), objs...)
}

func byRevision(list []Change, resource, name string) map[int64]Change {
	out := map[int64]Change{}
	for _, c := range list {
		if c.Resource == resource && c.Name == name && c.Action == "updated" {
			out[c.Revision] = c
		}
	}
	return out
}

func find(list []Change, action, kind, name string) (Change, bool) {
	for _, c := range list {
		if c.Action == action && c.Kind == kind && c.Name == name {
			return c, true
		}
	}
	return Change{}, false
}

// A Deployment's ReplicaSets give each revision: what it changed from the
// one before, when, and for the newest, who and how to undo it.
func TestHistoryReadsADeploymentsRolloutsFromItsReplicaSets(t *testing.T) {
	// api: created with 1.0, set to 1.1, rolled back to 1.0 (the first
	// ReplicaSet again), then set to 1.2.
	api := workloadObject("Deployment", "api", "shop:1.2", t0,
		entry("kubectl-create", t0, true), entry("kubectl-set", t0.Add(2*time.Hour), true), entry("kubectl-label", t0.Add(2*time.Hour+time.Second), false))
	// old: made long ago; its first ReplicaSets are gone.
	old := workloadObject("Deployment", "old", "old:5", t0.Add(-60*24*time.Hour))
	client := historyClient(
		api, old,
		replicaSet("api", "a1", "shop:1.0", t0, t0.Add(150*time.Minute), "", "3", "1"),
		replicaSet("api", "b2", "shop:1.1", t0.Add(time.Hour), t0.Add(90*time.Minute), "deploy 1.1", "2"),
		replicaSet("api", "c3", "shop:1.2", t0.Add(2*time.Hour+2*time.Second), time.Time{}, "deploy 1.1", "4"),
		replicaSet("old", "d4", "old:4", t0.Add(-time.Hour), time.Time{}, "", "4"),
		replicaSet("old", "e5", "old:5", t0.Add(3*time.Hour), time.Time{}, "", "5"),
		replicaSet("gone", "f6", "gone:1", t0, time.Time{}, "", "1"),
	)
	h := &history{client: client, since: t0.Add(-24 * time.Hour), logger: zerolog.Nop()}
	got := h.read(context.Background())

	for i := 1; i < len(got); i++ {
		if got[i].Time.After(got[i-1].Time) {
			t.Fatalf("not newest first: %v before %v", got[i-1].Time, got[i].Time)
		}
	}
	created, ok := find(got, "created", "Deployment", "api")
	if !ok || !created.Time.Equal(t0) || created.Manager != "kubectl-create" || created.Source != SourceMetadata || created.UID != "uid-api" {
		t.Fatalf("created = %+v", created)
	}
	revs := byRevision(got, "deployments", "api")
	if _, ok := revs[1]; ok || len(revs) != 3 {
		t.Fatalf("the first revision is the creation, not an update: %+v", revs)
	}
	image := func(c Change) string {
		for _, f := range c.Fields {
			if f.Path == "spec.template.spec.containers[app].image" {
				return f.Old + " -> " + f.New
			}
		}
		return fmt.Sprintf("no image in %+v", c.Fields)
	}
	r2, r3, r4 := revs[2], revs[3], revs[4]
	if !r2.Time.Equal(t0.Add(time.Hour)) || image(r2) != "shop:1.0 -> shop:1.1" || len(r2.Fields) != 1 || r2.Cause != "deploy 1.1" || r2.Manager != "" || r2.NoRevert != NoRevertSuperseded {
		t.Errorf("revision 2 = %+v", r2)
	}
	// The rollback brought back the first ReplicaSet: it rolled out when
	// the one before was scaled down.
	if !r3.Time.Equal(t0.Add(90*time.Minute)) || image(r3) != "shop:1.1 -> shop:1.0" || r3.Cause != "" || !r3.TimeEstimated {
		t.Errorf("revision 3 = %+v", r3)
	}
	if r2.TimeEstimated || r4.TimeEstimated {
		t.Errorf("a ReplicaSet made for its revision dates it: %+v %+v", r2, r4)
	}
	if !r4.Time.Equal(t0.Add(2*time.Hour+2*time.Second)) || image(r4) != "shop:1.0 -> shop:1.2" || r4.Manager != "kubectl-set" || r4.Source != SourceReplicaSets {
		t.Errorf("revision 4 = %+v", r4)
	}
	if !r4.Revertible || r4.Undo == nil || r4.Cause != "deploy 1.1" {
		t.Errorf("the newest revision can be undone: %+v", r4)
	}
	for _, c := range got {
		for _, f := range c.Fields {
			if strings.Contains(f.Path, "pod-template-hash") {
				t.Errorf("the ReplicaSet's hash label isn't a change: %+v", c)
			}
		}
		if c.Name == "gone" {
			t.Errorf("a ReplicaSet without its Deployment: %+v", c)
		}
	}

	// old's first revision on record changed from one that is gone.
	oldRevs := byRevision(got, "deployments", "old")
	if r := oldRevs[4]; !r.FieldsUnknown || len(r.Fields) != 0 || r.NoRevert != NoRevertUnknown || !r.Time.Equal(t0.Add(-time.Hour)) {
		t.Errorf("old revision 4 = %+v", r)
	}
	if r := oldRevs[5]; image(r) != "old:4 -> old:5" {
		t.Errorf("old revision 5 = %+v", r)
	}
	if _, ok := find(got, "created", "Deployment", "old"); ok {
		t.Error("old was created before the history starts")
	}

	// Only what is newer than since, and still the step from the one before.
	h.since = t0.Add(30 * time.Minute)
	got = h.read(context.Background())
	if _, ok := find(got, "created", "Deployment", "api"); ok {
		t.Error("created before since")
	}
	if r := byRevision(got, "deployments", "api")[2]; image(r) != "shop:1.0 -> shop:1.1" {
		t.Errorf("revision 2 after since = %+v", r)
	}

	// A big cluster's history is cut to the newest.
	defer func(n int) { maxSeeded = n }(maxSeeded)
	maxSeeded = 2
	if got = h.read(context.Background()); len(got) != 2 || got[0].Name != "old" || got[1].Revision != 4 {
		t.Errorf("capped: %+v", got)
	}
}

// StatefulSets and DaemonSets keep their revisions as ControllerRevisions.
func TestHistoryReadsControllerRevisions(t *testing.T) {
	db := workloadObject("StatefulSet", "db", "pg:16", t0, entry("helm", t0, true), entry("kubectl-rollout", t0.Add(3*time.Hour), true))
	agent := workloadObject("DaemonSet", "agent", "agent:2", t0, entry("kubectl-create", t0, true), entry("kubectl-set", t0.Add(time.Hour), true))
	client := historyClient(db, agent,
		// db went pg:16 -> pg:17 -> back to pg:16, whose ControllerRevision
		// was given the new number.
		controllerRevision("StatefulSet", "db", "pg:17", 2, t0.Add(time.Hour)),
		controllerRevision("StatefulSet", "db", "pg:16", 3, t0),
		controllerRevision("DaemonSet", "agent", "agent:1", 1, t0),
		controllerRevision("DaemonSet", "agent", "agent:2", 2, t0.Add(time.Hour+time.Second)),
	)
	h := &history{client: client, since: t0.Add(-24 * time.Hour), logger: zerolog.Nop()}
	got := h.read(context.Background())

	agentRevs := byRevision(got, "daemonsets", "agent")
	if r := agentRevs[2]; len(r.Fields) != 1 || r.Fields[0].Old != "agent:1" || r.Fields[0].New != "agent:2" || r.Manager != "kubectl-set" || r.Source != SourceControllerRevisions || !r.Revertible {
		t.Errorf("agent revision 2 = %+v", r)
	}
	if _, ok := agentRevs[1]; ok {
		t.Error("agent's first revision is its creation")
	}
	dbRevs := byRevision(got, "statefulsets", "db")
	// The one brought back rolled out when the template was last written.
	if r := dbRevs[3]; !r.Time.Equal(t0.Add(3*time.Hour)) || r.Manager != "kubectl-rollout" || len(r.Fields) != 1 || r.Fields[0].Old != "pg:17" || r.Fields[0].New != "pg:16" {
		t.Errorf("db revision 3 = %+v", r)
	}
	// Revision 2 changed from the one now numbered 3, which no record says.
	if r := dbRevs[2]; !r.FieldsUnknown || !r.Time.Equal(t0.Add(time.Hour)) {
		t.Errorf("db revision 2 = %+v", r)
	}
	for _, c := range got {
		for _, f := range c.Fields {
			if strings.Contains(f.Path, "$patch") {
				t.Errorf("the patch directive isn't a field: %+v", c)
			}
		}
	}
}

// ConfigMaps and Secrets pods read: when each was created and last written.
func TestHistoryReadsWhenConfigWasWritten(t *testing.T) {
	api := workloadObject("Deployment", "api", "shop:1", t0.Add(-60*24*time.Hour))
	unstructured.SetNestedField(api.Object, []any{
		map[string]any{"name": "cfg", "configMap": map[string]any{"name": "api-config"}},
		map[string]any{"name": "creds", "secret": map[string]any{"secretName": "api-creds"}},
		map[string]any{"name": "token", "secret": map[string]any{"secretName": "api-token"}},
		map[string]any{"name": "kube-api-access", "projected": map[string]any{"sources": []any{
			map[string]any{"configMap": map[string]any{"name": "kube-root-ca.crt"}},
			map[string]any{"serviceAccountToken": map[string]any{"path": "token"}},
		}}},
	}, "spec", "template", "spec", "volumes")
	cron := obj(map[string]any{
		"apiVersion": "batch/v1", "kind": "CronJob",
		"metadata": map[string]any{"name": "report", "namespace": "shop"},
		"spec": map[string]any{"jobTemplate": map[string]any{"spec": map[string]any{"template": map[string]any{"spec": map[string]any{
			"containers": []any{map[string]any{"name": "r", "envFrom": []any{map[string]any{"configMapRef": map[string]any{"name": "report-config"}}}}},
		}}}}},
	})
	config := func(kind, name, typ string, created time.Time, writes ...metav1.ManagedFieldsEntry) *unstructured.Unstructured {
		u := obj(map[string]any{"apiVersion": "v1", "kind": kind, "metadata": map[string]any{"name": name, "namespace": "shop", "uid": "uid-" + name, "creationTimestamp": created.Format(time.RFC3339)}})
		if typ != "" {
			u.Object["type"] = typ
		}
		u.SetManagedFields(writes)
		return u
	}
	client := historyClient(api, cron,
		config("ConfigMap", "api-config", "", t0, entry("kubectl-client-side-apply", t0, false), entry("kubectl-edit", t0.Add(time.Hour), false)),
		config("ConfigMap", "report-config", "", t0.Add(-60*24*time.Hour), entry("helm", t0.Add(2*time.Hour), false)),
		config("ConfigMap", "kube-root-ca.crt", "", t0, entry("k3s", t0.Add(time.Hour), false)),
		config("ConfigMap", "unused", "", t0, entry("kubectl-edit", t0.Add(time.Hour), false)),
		// Written in the second it was created: only created.
		config("Secret", "api-creds", "Opaque", t0, entry("kubectl-create", t0.Add(time.Second), false)),
		config("Secret", "api-token", "kubernetes.io/service-account-token", t0, entry("k3s", t0.Add(time.Hour), false)),
	)
	h := &history{client: client, since: t0.Add(-24 * time.Hour), logger: zerolog.Nop()}
	got := h.read(context.Background())

	var names []string
	for _, c := range got {
		names = append(names, c.Action+" "+c.Kind+"/"+c.Name+" by "+c.Manager)
		if c.Kind == "ConfigMap" || c.Kind == "Secret" {
			if c.Source != SourceMetadata || len(c.Fields) != 0 || (c.Action == "updated") != c.FieldsUnknown || c.Revertible {
				t.Errorf("a config change from metadata: %+v", c)
			}
			if c.Action == "updated" && c.NoRevert != NoRevertUnknown {
				t.Errorf("why it can't be undone: %+v", c)
			}
		}
	}
	want := "updated ConfigMap/report-config by helm, updated ConfigMap/api-config by kubectl-edit, " +
		"created ConfigMap/api-config by kubectl-client-side-apply, created Secret/api-creds by kubectl-create"
	if strings.Join(names, ", ") != want {
		t.Errorf("got %s\nwant %s", strings.Join(names, ", "), want)
	}
}

// helmRecords stores releases as Helm does, and gives the metadata of
// their Secrets, made at each release's time.
func helmRecords(t *testing.T, releases ...*rv1.Release) *HelmClients {
	t.Helper()
	helm, _ := helmRecordsIn(t, fake.NewClientset(), releases...)
	return helm
}

// helmRecordsIn is helmRecords, in cs.
func helmRecordsIn(t *testing.T, cs *fake.Clientset, releases ...*rv1.Release) (*HelmClients, *fake.Clientset) {
	t.Helper()
	var metas []runtime.Object
	for _, rel := range releases {
		key := fmt.Sprintf("sh.helm.release.v1.%s.v%d", rel.Name, rel.Version)
		rel.Labels = map[string]string{"name": rel.Name, "owner": "helm", "status": string(rel.Info.Status), "version": fmt.Sprint(rel.Version)}
		if err := driver.NewSecrets(cs.CoreV1().Secrets(rel.Namespace)).Create(key, rel); err != nil {
			t.Fatal(err)
		}
		metas = append(metas, &metav1.PartialObjectMetadata{
			TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"},
			ObjectMeta: metav1.ObjectMeta{Name: key, Namespace: rel.Namespace, Labels: rel.Labels, CreationTimestamp: metav1.NewTime(rel.Info.LastDeployed)},
		})
	}
	scheme := metadatafake.NewTestScheme()
	if err := metav1.AddMetaToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	return &HelmClients{Metadata: metadatafake.NewSimpleMetadataClient(scheme, metas...), Secrets: cs.CoreV1()}, cs
}

func helmRelease(name string, version int, chartVersion string, at time.Time, status common.Status, values map[string]any) *rv1.Release {
	return &rv1.Release{
		Name: name, Namespace: "shop", Version: version, Config: values,
		Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "podinfo", Version: chartVersion}},
		Info:  &rv1.Info{LastDeployed: at, Status: status, Description: "Upgrade complete"},
	}
}

// Helm's release records give each revision of a release: the chart and
// values it changed.
func TestHistoryReadsHelmReleases(t *testing.T) {
	rollback := helmRelease("web", 3, "6.5.0", t0.Add(2*time.Hour), common.StatusDeployed, map[string]any{"replicaCount": int64(1)})
	rollback.Info.RollbackRevision, rollback.Info.Description = 1, "Rollback to 1"
	helm := helmRecords(t,
		helmRelease("web", 1, "6.5.0", t0, common.StatusSuperseded, map[string]any{"replicaCount": int64(1)}),
		helmRelease("web", 2, "6.7.0", t0.Add(time.Hour), common.StatusSuperseded, map[string]any{"replicaCount": int64(2), "image": map[string]any{"tag": "6.7.0"}}),
		rollback,
		helmRelease("old", 1, "1.0.0", t0.Add(-60*24*time.Hour), common.StatusDeployed, nil),
	)
	h := &history{client: historyClient(), helm: helm, since: t0.Add(-24 * time.Hour), logger: zerolog.Nop()}
	got := h.read(context.Background())
	if len(got) != 3 {
		t.Fatalf("want web's three revisions, got %+v", got)
	}
	for _, c := range got {
		if c.Kind != HelmKind || c.Group != HelmGroup || c.Resource != HelmResource || c.Source != SourceHelm || c.Manager != "helm" || c.NoRevert != NoRevertHelm || c.Revertible {
			t.Errorf("a Helm change: %+v", c)
		}
		if g, r := Access(c); g != "" || r != "secrets" {
			t.Errorf("seeing a release's changes takes listing Secrets, not %s/%s", g, r)
		}
	}
	installed, upgraded, rolledBack := got[2], got[1], got[0]
	if installed.Action != "created" || installed.Revision != 1 || !installed.Time.Equal(t0) {
		t.Errorf("install = %+v", installed)
	}
	fields := func(c Change) string {
		var out []string
		for _, f := range c.Fields {
			out = append(out, f.Path+": "+f.Old+" -> "+f.New)
		}
		return strings.Join(out, "; ")
	}
	if upgraded.Action != "updated" || upgraded.Revision != 2 || fields(upgraded) != "chart: podinfo-6.5.0 -> podinfo-6.7.0; values.image.tag:  -> ; values.replicaCount:  -> " || upgraded.Cause != "" {
		t.Errorf("upgrade = %+v (%s)", upgraded, fields(upgraded))
	}
	if rolledBack.Revision != 3 || rolledBack.Cause != "Rollback to 1" || rolledBack.RollbackTo != 1 || fields(rolledBack) != "chart: podinfo-6.7.0 -> podinfo-6.5.0; values.image.tag:  -> ; values.replicaCount:  -> " {
		t.Errorf("rollback = %+v (%s)", rolledBack, fields(rolledBack))
	}
	if upgraded.RollbackTo != 0 || installed.RollbackTo != 0 {
		t.Errorf("only the rollback goes back to a revision: %+v, %+v", upgraded, installed)
	}
}

// Helm 3 wrote no rollback revision; its description says it.
func TestHelmRollbackFromTheDescription(t *testing.T) {
	t.Parallel()
	rel := helmRelease("web", 4, "6.5.0", t0, common.StatusDeployed, nil)
	rel.Info.Description = "Rollback to 2"
	if rev := summarize(rel); rev.rollback != 2 {
		t.Errorf("rollback = %d, want 2", rev.rollback)
	}
	rel.Info.Description = "Upgrade complete"
	if rev := summarize(rel); rev.rollback != 0 {
		t.Errorf("an upgrade went back to %d", rev.rollback)
	}
}

// A release's values can hold passwords: a change names the values that
// changed and never keeps them, in the log, the store or the API.
func TestHistoryNeverKeepsHelmValues(t *testing.T) {
	values := func(password string) map[string]any {
		return map[string]any{"postgresql": map[string]any{"auth": map[string]any{"password": password}}, "replicaCount": int64(1)}
	}
	helm := helmRecords(t,
		helmRelease("db", 1, "1.0.0", t0, common.StatusSuperseded, values("0ld-s3cr3t")),
		helmRelease("db", 2, "1.0.0", t0.Add(time.Hour), common.StatusDeployed, values("n3w-s3cr3t")),
	)
	p := &jsonPersister{}
	l := NewLog(10)
	l.onAdd = func(c Change) { p.Save("prod", c) }
	l.Seed((&history{client: historyClient(), helm: helm, since: t0.Add(-time.Hour), logger: zerolog.Nop()}).read(context.Background()))
	got, _ := l.Query(Filter{}, 10)
	if len(got) != 2 || len(got[0].Fields) != 1 || got[0].Fields[0].Path != "values.postgresql.auth.password" {
		t.Fatalf("got %+v", got)
	}
	served, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, kept := range []string{string(served), p.saved.String()} {
		if strings.Contains(kept, "s3cr3t") {
			t.Fatalf("a value was kept: %s", kept)
		}
	}
}

// jsonPersister keeps what it is given as JSON, with the undo, as the store does.
type jsonPersister struct{ saved strings.Builder }

func (p *jsonPersister) Save(_ string, c Change) {
	b, _ := json.Marshal(struct {
		Change
		Undo *Undo `json:"undo,omitempty"`
	}{c, c.Undo})
	p.saved.Write(b)
}

// What the recorder sees and what the cluster's records say are one
// change each, however often the records are read.
func TestSeededChangesAreNotTwiceInTheLog(t *testing.T) {
	seeded := Change{
		Time: t0, Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api",
		UID: "uid-api", Source: SourceReplicaSets, Revision: 4, Revertible: true, Undo: &Undo{Patch: []byte(`{}`), Expect: []byte(`{}`)},
		Fields: []FieldChange{{Path: "spec.template.spec.containers[app].image", Old: "1", New: "2"}},
	}
	config := Change{Time: t0.Add(-time.Hour), Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "uid-cfg", Source: SourceMetadata, FieldsUnknown: true}
	l := NewLog(100)
	if added := l.Seed([]Change{seeded, config}); len(added) != 2 {
		t.Fatalf("added %+v", added)
	}
	// Read again: the same changes, and the revision worked out the same
	// way or another (a revision's time can be an estimate).
	again := seeded
	again.Time = t0.Add(time.Minute)
	if added := l.Seed([]Change{again, config}); len(added) != 0 {
		t.Fatalf("read again: added %+v", added)
	}
	// A later revision means this one can't be undone any more.
	superseded := seeded
	superseded.Revertible, superseded.NoRevert, superseded.Undo = false, NoRevertSuperseded, nil
	l.Seed([]Change{superseded})
	if got, _ := l.Query(Filter{Name: "api"}, 10); len(got) != 1 || got[0].Revertible || got[0].NoRevert != NoRevertSuperseded {
		t.Fatalf("not brought up to date: %+v", got)
	}

	// The recorder saw a rollout the records tell of too: the update to
	// the Deployment is the new ReplicaSet.
	l = NewLog(100)
	l.Seed([]Change{seeded})
	recorded := l.Add(Change{
		Time: t0.Add(-2 * time.Second), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", UID: "uid-api", Manager: "kubectl-set",
		Fields: []FieldChange{{Path: "spec.template.spec.containers[app].image", Old: "1", New: "2"}},
	})
	if got, _ := l.Query(Filter{}, 10); len(got) != 1 || got[0].ID != recorded.ID || got[0].Revision != 4 {
		t.Fatalf("the recorded change takes the seeded one's place, with its revision: %+v", got)
	}
	if added := l.Seed([]Change{seeded}); len(added) != 0 {
		t.Fatalf("seeded again after the recorder saw it: %+v", added)
	}
	// A scale at the same time isn't the rollout.
	l.Add(Change{Time: t0, Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", Fields: []FieldChange{{Path: "spec.replicas", Old: "2", New: "3"}}})
	if got, total := l.Query(Filter{}, 10); total != 2 {
		t.Fatalf("a scale isn't a revision: %+v", got)
	}
	// Another object of the same name, made later, is another change.
	other := seeded
	other.UID, other.Time = "uid-api-2", t0.Add(24*time.Hour)
	if added := l.Seed([]Change{other}); len(added) != 1 {
		t.Fatalf("a new object with the same name: %+v", added)
	}
}

// A log loaded from the store leaves out a seeded change the recorder saw
// as well, or that was saved twice.
func TestLogFromTheStoreDropsSeededTwins(t *testing.T) {
	seeded := Change{
		ID: 1, Time: t0, Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", UID: "u", Source: SourceReplicaSets, Revision: 2,
		Fields: []FieldChange{{Path: "spec.template.spec.containers[app].image"}},
	}
	twice := seeded
	twice.ID = 3
	recorded := Change{
		ID: 2, Time: t0.Add(time.Second), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api",
		Fields: []FieldChange{{Path: "spec.template.spec.containers[app].image"}},
	}
	other := Change{ID: 4, Time: t0.Add(-time.Hour), Action: "created", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", Source: SourceMetadata}
	l := NewLogFrom(10, []Change{other, seeded, recorded, twice}, nil)
	got, _ := l.Query(Filter{}, 10)
	if len(got) != 2 || got[0].ID != 2 || got[1].ID != 4 {
		t.Fatalf("got %+v", got)
	}
	if c := l.Add(Change{}); c.ID != 5 {
		t.Fatalf("IDs go on from the highest loaded: %d", c.ID)
	}
}

// Seeded changes are older than what the recorder sees: they go in their
// place, so lists stay newest first and the change before a time is the
// latest one.
func TestSeededChangesKeepTheLogInTimeOrder(t *testing.T) {
	l := NewLog(4)
	l.Add(Change{Time: t0.Add(3 * time.Hour), Name: "recorded"})
	l.Seed([]Change{
		{Time: t0.Add(2 * time.Hour), Name: "b", Source: SourceMetadata, Action: "created"},
		{Time: t0, Name: "a", Source: SourceMetadata, Action: "created"},
		{Time: t0.Add(4 * time.Hour), Name: "skewed", Source: SourceMetadata, Action: "created"},
	})
	got, _ := l.Query(Filter{}, 10)
	var names []string
	for _, c := range got {
		names = append(names, c.Name)
	}
	if strings.Join(names, " ") != "skewed recorded b a" {
		t.Fatalf("order: %v", names)
	}
	before := func(c Change) bool { return c.Time.Before(t0.Add(150 * time.Minute)) }
	if c, ok := l.LatestAllowed(before, func(Change) bool { return true }); !ok || c.Name != "b" {
		t.Fatalf("latest before: %+v", c)
	}
	// What allow refuses doesn't hide an older one it lets through.
	if c, ok := l.LatestAllowed(before, func(c Change) bool { return c.Name != "b" }); !ok || c.Name != "a" {
		t.Fatalf("latest before: %+v", c)
	}
	// Full, a change older than all the log holds isn't added, and a new
	// one drops the oldest.
	if added := l.Seed([]Change{{Time: t0.Add(-time.Hour), Name: "older", Source: SourceMetadata, Action: "created"}}); len(added) != 0 {
		t.Fatalf("added %+v to a full log", added)
	}
	l.Add(Change{Time: t0.Add(5 * time.Hour), Name: "new"})
	if got, total := l.Query(Filter{}, 10); total != 4 || got[0].Name != "new" || got[3].Name != "b" {
		t.Fatalf("after a new change: %+v", got)
	}
	// Many more: the oldest go, in order.
	for i := range 20 {
		l.Add(Change{Time: t0.Add(time.Duration(6+i) * time.Hour), Name: fmt.Sprint(i)})
	}
	if got, total := l.Query(Filter{}, 10); total != 4 || got[0].Name != "19" || got[3].Name != "16" {
		t.Fatalf("after many: %+v", got)
	}
}

// A seeded rollout can be undone: Revert goes back to the revision
// before, as a rollback does, and refuses once the template changed again.
func TestRevertUndoesASeededRollout(t *testing.T) {
	api := workloadObject("Deployment", "api", "shop:1.1", t0, entry("kubectl-set", t0.Add(time.Hour), true))
	client := historyClient(api,
		replicaSet("api", "a1", "shop:1.0", t0, t0.Add(time.Hour), "", "1"),
		replicaSet("api", "b2", "shop:1.1", t0.Add(time.Hour), time.Time{}, "", "2"),
	)
	got := (&history{client: client, since: t0.Add(-time.Hour), logger: zerolog.Nop()}).read(context.Background())
	c := byRevision(got, "deployments", "api")[2]
	if !c.Revertible {
		t.Fatalf("the newest revision should be revertible: %+v", c)
	}
	var expect map[string]any
	if err := json.Unmarshal(c.Undo.Expect, &expect); err != nil {
		t.Fatal(err)
	}
	if tmpl, _, _ := unstructured.NestedMap(expect, "spec", "template"); tmpl["spec"] == nil {
		t.Fatalf("the undo expects the whole template: %s", c.Undo.Expect)
	}

	ctx := context.Background()
	before, after, err := Revert(ctx, client, c, false)
	if err != nil {
		t.Fatal(err)
	}
	if image(t, before, "app") != "shop:1.1" || image(t, after, "app") != "shop:1.0" {
		t.Fatalf("before %s, after %s", image(t, before, "app"), image(t, after, "app"))
	}
	if labels, _, _ := unstructured.NestedStringMap(after.Object, "spec", "template", "metadata", "labels"); labels["pod-template-hash"] != "" || labels["app"] != "api" {
		t.Errorf("template labels after the revert: %v", labels)
	}
	if r, _, _ := unstructured.NestedInt64(after.Object, "spec", "replicas"); r != 2 {
		t.Errorf("a revert only touches the template: replicas %d", r)
	}

	// Now the template is 1.0, not what the revision made.
	_, _, err = Revert(ctx, client, c, false)
	var since *ChangedSinceError
	if !errors.As(err, &since) || len(since.Paths) != 1 || since.Paths[0] != "spec.template.spec.containers[app].image" {
		t.Fatalf("revert after the template changed: %v", err)
	}
}

// On a first start the log has what the cluster's records hold, and a
// restart adds only what is new since.
func TestManagerSeedsTheLogOnceAcrossRestarts(t *testing.T) {
	created := time.Now().Add(-48 * time.Hour).Truncate(time.Second)
	rollout := time.Now().Add(-time.Hour).Truncate(time.Second)
	// The cluster as it is on each start: on the second, a third revision
	// rolled out while KubeGlass wasn't running.
	revisions := 2
	newClient := func(string) (dynamic.Interface, error) {
		images := []string{"shop:1.0", "shop:1.1", "shop:1.2"}
		at := []time.Time{created, rollout, rollout.Add(30 * time.Minute)}
		objects := []runtime.Object{workloadObject("Deployment", "api", images[revisions-1], created)}
		for i := range revisions {
			objects = append(objects, replicaSet("api", fmt.Sprintf("h%d", i), images[i], at[i], time.Time{}, "", fmt.Sprint(i+1)))
		}
		return historyClient(objects...), nil
	}
	p := &memPersister{saved: map[string][]Change{}, keep: 30 * 24 * time.Hour}

	var lastLog *Log
	start := func(want int) []Change {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		log := NewManager(ctx, newClient, p, zerolog.Nop()).Use("prod")
		lastLog = log
		deadline := time.Now().Add(5 * time.Second)
		for {
			got, total := log.Query(Filter{}, 10)
			if total >= want && log.History().State == HistoryDone {
				return got
			}
			if time.Now().After(deadline) {
				t.Fatalf("not seeded: %+v", got)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	first := start(2)
	if len(first) != 2 || first[0].Revision != 2 || first[1].Action != "created" {
		t.Fatalf("first start: %+v", first)
	}
	if h := lastLog.History(); h.State != HistoryDone || len(h.Unread) != 0 {
		t.Fatalf("history = %+v, want done with nothing unread", h)
	}
	revisions = 3
	second := start(3)
	if len(second) != 3 || second[0].Revision != 3 || second[1].ID != first[0].ID || second[2].ID != first[1].ID {
		t.Fatalf("second start: %+v, want revision 3 on top of %+v", second, first)
	}
	if second[1].Revertible || second[1].NoRevert != NoRevertSuperseded {
		t.Errorf("revision 2 can't be undone once revision 3 is out: %+v", second[1])
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.batches != 2 {
		t.Errorf("saved in %d batches, want one per start", p.batches)
	}
	ids := map[uint64]int{}
	for _, c := range p.saved["prod"] {
		ids[c.ID]++
	}
	if len(ids) != 3 {
		t.Fatalf("saved %v, want three changes", ids)
	}
}

// While it runs, the recorder reads a release's history again each time
// Helm writes one of its records, which it doesn't record otherwise.
func TestRecorderReadsAHelmReleaseWhenHelmWritesIt(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	helm := helmRecords(t, helmRelease("web", 1, "6.5.0", start, common.StatusDeployed, nil))
	client := historyClient()
	log := NewLog(100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewRecorder(client, log, zerolog.Nop()).WithHistory(24*time.Hour, helm).Run(ctx)
	if got := waitFor(t, log, 1); got[0].Action != "created" || got[0].Kind != HelmKind {
		t.Fatalf("on start: %+v", got)
	}

	// helm upgrade writes the new revision's record.
	upgrade := helmRelease("web", 2, "6.7.0", time.Now(), common.StatusPendingUpgrade, nil)
	upgrade.Labels = map[string]string{"name": "web", "owner": "helm", "status": "pending-upgrade", "version": "2"}
	if err := driver.NewSecrets(helm.Secrets.Secrets("shop")).Create("sh.helm.release.v1.web.v2", upgrade); err != nil {
		t.Fatal(err)
	}
	record := obj(map[string]any{
		"apiVersion": "v1", "kind": "Secret", "type": "helm.sh/release.v1",
		"metadata": map[string]any{"name": "sh.helm.release.v1.web.v2", "namespace": "shop", "labels": map[string]any{"name": "web", "owner": "helm", "status": "pending-upgrade", "version": "2"}},
		"data":     map[string]any{"release": "H4sI"},
	})
	if _, err := client.Resource(gvrSecrets).Namespace("shop").Create(ctx, record, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	got := waitFor(t, log, 2)
	if c := got[0]; c.Revision != 2 || c.Action != "updated" || len(c.Fields) != 1 || c.Fields[0].New != "podinfo-6.7.0" {
		t.Fatalf("after the upgrade: %+v", got)
	}
	for _, c := range got {
		if c.Kind == "Secret" {
			t.Fatalf("Helm's record is not a change of its own: %+v", c)
		}
	}
}

// A Deployment deleted and applied again from the same manifest has the
// same name and a new UID: a change to the old one isn't undone on it.
func TestRevertRefusesAReplacedObject(t *testing.T) {
	api := workloadObject("Deployment", "api", "shop:1.1", t0, entry("kubectl-set", t0.Add(time.Hour), true))
	objects := []runtime.Object{
		api,
		replicaSet("api", "a1", "shop:1.0", t0, t0.Add(time.Hour), "", "1"),
		replicaSet("api", "b2", "shop:1.1", t0.Add(time.Hour), time.Time{}, "", "2"),
	}
	c := byRevision((&history{client: historyClient(objects...), since: t0.Add(-time.Hour), logger: zerolog.Nop()}).read(context.Background()), "deployments", "api")[2]
	if !c.Revertible || c.UID != "uid-api" {
		t.Fatalf("change = %+v", c)
	}
	again := workloadObject("Deployment", "api", "shop:1.1", t0.Add(2*time.Hour))
	again.SetUID("uid-api-again")
	client := historyClient(again)
	if _, _, err := Revert(context.Background(), client, c, false); !errors.Is(err, ErrReplaced) {
		t.Fatalf("revert on the new object: %v", err)
	}
	now, err := client.Resource(gvrDeployments).Namespace("shop").Get(context.Background(), "api", metav1.GetOptions{})
	if err != nil || image(t, now, "app") != "shop:1.1" {
		t.Fatalf("the new object was changed: %v", err)
	}
}

// Once the recorder sees an object deleted, its earlier changes can't be
// undone (their undo is for the object that is gone), and its deletion can.
func TestRecorderMarksADeletedObjectsChanges(t *testing.T) {
	api := workloadObject("Deployment", "api", "shop:1.0", t0)
	client := historyClient(api)
	l := NewLog(100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewRecorder(client, l, zerolog.Nop()).Run(ctx)
	time.Sleep(300 * time.Millisecond)

	updated := workloadObject("Deployment", "api", "shop:1.1", t0)
	updated.SetResourceVersion("10")
	if _, err := client.Resource(gvrDeployments).Namespace("shop").Update(ctx, updated, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := waitFor(t, l, 1); !got[0].Revertible || got[0].UID != "uid-api" {
		t.Fatalf("update = %+v", got[0])
	}
	if err := client.Resource(gvrDeployments).Namespace("shop").Delete(ctx, "api", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	got := waitFor(t, l, 2)
	if got[0].Action != "deleted" || !got[0].Revertible {
		t.Errorf("the deletion can be undone: %+v", got[0])
	}
	if got[1].Revertible || got[1].NoRevert != NoRevertDeleted || got[1].Undo != nil {
		t.Errorf("the update to the deleted object: %+v", got[1])
	}
}

func rollout(at time.Time, rev int64, from, to, source string) Change {
	return Change{
		Time: at, Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", UID: "uid-api",
		Source: source, Revision: rev, Fields: []FieldChange{{Path: "spec.template.spec.containers[app].image", Old: from, New: to}},
	}
}

// kubectl rollout undo sets the template an earlier rollout set. It is a
// rollout of its own, after the one before it: it doesn't take the
// earlier one's place, it gets the revision the controller gives it, and
// both stay after a restart.
func TestARollbackIsNotTheRolloutItGoesBackTo(t *testing.T) {
	l := NewLog(100)
	l.Seed([]Change{rollout(t0, 2, "nginx:alpine", "nginx:stable-alpine", SourceReplicaSets)})
	l.Add(rollout(t0.Add(time.Hour), 0, "nginx:stable-alpine", "nginx:alpine", ""))
	l.SetRevision("uid-api", 3, t0.Add(time.Hour))
	// The undo's update keeps the Deployment's revision; the controller
	// numbers it a moment later.
	l.Add(rollout(t0.Add(2*time.Hour), 0, "nginx:alpine", "nginx:stable-alpine", ""))
	l.SetRevision("uid-api", 4, t0.Add(2*time.Hour))
	revisions := func(list []Change) string {
		var out []string
		for _, c := range list {
			out = append(out, fmt.Sprintf("%d%s", c.Revision, c.Source))
		}
		return strings.Join(out, " ")
	}
	got, _ := l.Query(Filter{}, 10)
	if want := "4 3 2" + SourceReplicaSets; revisions(got) != want {
		t.Fatalf("revisions %q, want %q", revisions(got), want)
	}

	// After a restart, with the log from the store and the records read again.
	slices.Reverse(got)
	l = NewLogFrom(100, got, nil)
	l.Seed([]Change{
		rollout(t0, 2, "nginx:alpine", "nginx:stable-alpine", SourceReplicaSets),
		rollout(t0.Add(2*time.Hour), 4, "nginx:alpine", "nginx:stable-alpine", SourceReplicaSets),
	})
	if got, _ := l.Query(Filter{}, 10); revisions(got) != "4 3 2"+SourceReplicaSets {
		t.Fatalf("after a restart: %q", revisions(got))
	}
}

// Two rollouts a few seconds apart are two changes, each matched to its
// own revision, whether the recorder learned the revisions or not.
func TestTwinsAreMatchedByRevisionAndContent(t *testing.T) {
	// The recorder saw both and learned their revisions.
	l := NewLog(100)
	a := l.Add(rollout(t0, 4, "1.0", "1.1", ""))
	b := l.Add(rollout(t0.Add(20*time.Second), 5, "1.1", "1.2", ""))
	if added := l.Seed([]Change{rollout(t0.Add(time.Second), 4, "1.0", "1.1", SourceReplicaSets), rollout(t0.Add(21*time.Second), 5, "1.1", "1.2", SourceReplicaSets)}); len(added) != 0 {
		t.Fatalf("both rollouts were seen: added %+v", added)
	}
	if got, _ := l.Query(Filter{}, 10); len(got) != 2 || got[0].ID != b.ID || got[1].ID != a.ID {
		t.Fatalf("got %+v", got)
	}

	// The recorder saw revision 4 without learning its number (KubeGlass
	// stopped), and CI rolled out revision 5 forty seconds later.
	l = NewLog(100)
	seen := l.Add(rollout(t0, 0, "1.0", "1.1", ""))
	added := l.Seed([]Change{rollout(t0.Add(time.Second), 4, "1.0", "1.1", SourceReplicaSets), rollout(t0.Add(41*time.Second), 5, "1.1", "1.2", SourceReplicaSets)})
	if len(added) != 1 || added[0].Revision != 5 {
		t.Fatalf("revision 5 is a change of its own: added %+v", added)
	}
	if c, _ := l.Get(seen.ID); c.Revision != 4 {
		t.Fatalf("the change seen is revision 4: %+v", c)
	}

	// The other way round: revision 5 was read first, then the recorder
	// sees revision 6 within the minute.
	l = NewLog(100)
	l.Seed([]Change{rollout(t0, 5, "1.1", "1.2", SourceReplicaSets)})
	l.Add(rollout(t0.Add(30*time.Second), 0, "1.2", "1.3", ""))
	if got, total := l.Query(Filter{}, 10); total != 2 || got[1].Revision != 5 || got[0].Revision != 0 {
		t.Fatalf("a later rollout took the read one's place: %+v", got)
	}
}

// A laptop that slept sees the rollouts made meanwhile when it wakes, long
// after they were made: they are still one change each.
func TestTwinsMatchAcrossALateDelivery(t *testing.T) {
	// Deployment: the Deployment already has its revision when the
	// recorder sees the change, so the change has it too.
	l := NewLog(100)
	l.Add(rollout(t0.Add(3*time.Hour), 7, "1.0", "1.1", ""))
	if added := l.Seed([]Change{rollout(t0, 7, "1.0", "1.1", SourceReplicaSets)}); len(added) != 0 {
		t.Fatalf("seen three hours late: added %+v", added)
	}

	// StatefulSet: no revision on the object, so what the rollout set says it.
	sts := func(at time.Time, rev int64, to, source string) Change {
		c := rollout(at, rev, "pg:16", to, source)
		c.Resource, c.Kind, c.Name, c.UID = "statefulsets", "StatefulSet", "db", "uid-db"
		return c
	}
	l = NewLog(100)
	l.Add(sts(t0.Add(2*time.Hour), 0, "pg:17", ""))
	if added := l.Seed([]Change{sts(t0, 3, "pg:17", SourceControllerRevisions)}); len(added) != 0 {
		t.Fatalf("a StatefulSet's rollout seen late: added %+v", added)
	}
	if added := l.Seed([]Change{sts(t0.Add(time.Hour), 4, "pg:18", SourceControllerRevisions)}); len(added) != 1 {
		t.Fatalf("another rollout of it: added %+v", added)
	}

	// Config: the recorder notes when the field manager wrote it.
	l = NewLog(100)
	l.Add(Change{
		Time: t0.Add(45 * time.Minute), Written: t0, Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "uid-cfg",
		Fields: []FieldChange{{Path: "data.LOG_LEVEL", Old: "info", New: "debug"}},
	})
	if added := l.Seed([]Change{{Time: t0, Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "uid-cfg", Source: SourceMetadata, FieldsUnknown: true}}); len(added) != 0 {
		t.Fatalf("a config write seen late: added %+v", added)
	}

	// And after a restart, from the store.
	saved, _ := l.Query(Filter{}, 10)
	again := NewLogFrom(100, saved, nil)
	if added := again.Seed([]Change{{Time: t0, Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "uid-cfg", Source: SourceMetadata, FieldsUnknown: true}}); len(added) != 0 {
		t.Fatalf("after a restart: added %+v", added)
	}
}

// Of two read rollouts that set the same (a toggle back and forth), the
// one closest in time is the twin of what the recorder saw.
func TestTwinsPickTheClosest(t *testing.T) {
	l := NewLog(100)
	l.Seed([]Change{rollout(t0, 2, "1.0", "1.1", SourceReplicaSets), rollout(t0.Add(2*time.Hour), 4, "1.0", "1.1", SourceReplicaSets)})
	l.Add(rollout(t0.Add(2*time.Hour+5*time.Second), 0, "1.0", "1.1", ""))
	got, _ := l.Query(Filter{}, 10)
	if len(got) != 2 || got[0].Source != "" || got[0].Revision != 4 || got[1].Revision != 2 {
		t.Fatalf("got %+v", got)
	}
}

// The recorder learns a rollout's revision from the Deployment: right
// after the change as the controller numbers it, or in the same update.
func TestRecorderLearnsARolloutsRevision(t *testing.T) {
	deploy := func(image, rev, rv string) *unstructured.Unstructured {
		u := workloadObject("Deployment", "api", image, t0)
		u.SetAnnotations(map[string]string{revisionAnnotation: rev})
		u.SetResourceVersion(rv)
		return u
	}
	client := historyClient(deploy("shop:1.0", "3", "1"))
	l := NewLog(100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewRecorder(client, l, zerolog.Nop()).Run(ctx)
	time.Sleep(300 * time.Millisecond)
	res := client.Resource(gvrDeployments).Namespace("shop")
	update := func(u *unstructured.Unstructured) {
		t.Helper()
		if _, err := res.Update(ctx, u, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}

	update(deploy("shop:1.1", "3", "2")) // kubectl set image
	update(deploy("shop:1.1", "4", "3")) // the controller numbers it
	deadline := time.Now().Add(5 * time.Second)
	for {
		if got, _ := l.Query(Filter{}, 10); len(got) == 1 && got[0].Revision == 4 {
			break
		}
		if time.Now().After(deadline) {
			got, _ := l.Query(Filter{}, 10)
			t.Fatalf("revision not learned: %+v", got)
		}
		time.Sleep(20 * time.Millisecond)
	}
	update(deploy("shop:1.2", "5", "4")) // both at once, as after a relist
	if got := waitFor(t, l, 2); got[0].Revision != 5 || got[0].Fields[0].New != "shop:1.2" {
		t.Fatalf("got %+v", got[0])
	}
	// Numbered in an update that changes something else too.
	update(deploy("shop:1.3", "5", "5"))
	withLabel := deploy("shop:1.3", "6", "6")
	withLabel.SetLabels(map[string]string{"team": "shop"})
	update(withLabel)
	got := waitFor(t, l, 4)
	if got[0].Revision != 0 || got[1].Revision != 6 || got[1].Fields[0].New != "shop:1.3" {
		t.Fatalf("got %+v", got[:2])
	}
}

// Once the recorder sees a later rollout, the newest revision read from
// the records can't be undone by going back to the one before it.
func TestARolloutSeenSupersedesTheReadOne(t *testing.T) {
	l := NewLog(100)
	var saved []Change
	l.onUpdate = func(c Change) { saved = append(saved, c) }
	read := rollout(t0, 4, "1.0", "1.1", SourceReplicaSets)
	read.Revertible, read.Undo = true, &Undo{Patch: []byte(`{}`), Expect: []byte(`{}`)}
	l.Seed([]Change{read})
	l.Add(rollout(t0.Add(time.Hour), 0, "1.1", "1.2", ""))
	got, _ := l.Query(Filter{}, 10)
	if c := got[1]; c.Revertible || c.NoRevert != NoRevertSuperseded || c.Undo != nil {
		t.Fatalf("the read revision: %+v", c)
	}
	if len(saved) != 1 || saved[0].NoRevert != NoRevertSuperseded {
		t.Fatalf("not saved: %+v", saved)
	}
	// A change that doesn't touch the pod template isn't a rollout.
	l = NewLog(100)
	l.Seed([]Change{read})
	scale := rollout(t0.Add(time.Hour), 0, "", "", "")
	scale.Fields = []FieldChange{{Path: "spec.replicas", Old: "1", New: "2"}}
	l.Add(scale)
	if got, _ := l.Query(Filter{}, 10); !got[1].Revertible {
		t.Fatalf("a scale superseded the revision: %+v", got[1])
	}
}

// A StatefulSet rolled back twice to ControllerRevisions made long ago:
// they are renumbered, and the newest still changed from the one before.
func TestHistoryKeepsOldControllerRevisionsARollbackRenumbered(t *testing.T) {
	db := workloadObject("StatefulSet", "db", "pg:15", t0.Add(-90*24*time.Hour), entry("kubectl-rollout", t0.Add(-time.Hour), true))
	client := historyClient(db,
		controllerRevision("StatefulSet", "db", "pg:15", 5, t0.Add(-90*24*time.Hour)), // first revision, rolled back to last
		controllerRevision("StatefulSet", "db", "pg:16", 4, t0.Add(-80*24*time.Hour)), // second, rolled back to before
		controllerRevision("StatefulSet", "db", "pg:17", 3, t0.Add(-24*time.Hour)),
	)
	got := (&history{client: client, since: t0.Add(-30 * 24 * time.Hour), logger: zerolog.Nop()}).read(context.Background())
	r := byRevision(got, "statefulsets", "db")[5]
	if len(r.Fields) != 1 || r.Fields[0].Old != "pg:16" || r.Fields[0].New != "pg:15" || r.Manager != "kubectl-rollout" || !r.Time.Equal(t0.Add(-time.Hour)) {
		t.Fatalf("revision 5 = %+v, want pg:16 -> pg:15 at the rollback", r)
	}
}

// A workload none of whose revisions is recent has no change to tell: the
// history keeps none of its pod templates while it reads the rest. One
// with a recent revision keeps the one before it, listed first or last.
func TestHistoryKeepsNoRevisionsOfAWorkloadWithoutARecentOne(t *testing.T) {
	long := t0.Add(-90 * 24 * time.Hour)
	objs := []*unstructured.Unstructured{
		workloadObject("Deployment", "quiet", "app:2", long),
		workloadObject("Deployment", "busy", "app:2", long, entry("kubectl-set", t0, true)),
		workloadObject("Deployment", "late", "app:2", long, entry("kubectl-set", t0, true)),
		workloadObject("StatefulSet", "db", "pg:16", long),
	}
	workloads := map[string]*workload{}
	client := historyClient(
		replicaSet("quiet", "q1", "app:1", t0.Add(-80*24*time.Hour), time.Time{}, "", "1"),
		replicaSet("quiet", "q2", "app:2", t0.Add(-60*24*time.Hour), time.Time{}, "", "2"),
		replicaSet("busy", "a1", "app:1", t0.Add(-80*24*time.Hour), time.Time{}, "", "1"),
		replicaSet("busy", "b2", "app:2", t0, time.Time{}, "", "2"),
		replicaSet("late", "a2", "app:2", t0, time.Time{}, "", "2"),
		replicaSet("late", "b1", "app:1", t0.Add(-80*24*time.Hour), time.Time{}, "", "1"),
		controllerRevision("StatefulSet", "db", "pg:15", 1, t0.Add(-80*24*time.Hour)),
		controllerRevision("StatefulSet", "db", "pg:16", 2, t0.Add(-60*24*time.Hour)),
		objs[0], objs[1], objs[2], objs[3],
	)
	for _, u := range objs {
		kind := u.GetKind()
		workloads[string(u.GetUID())] = newWorkload(kind, strings.ToLower(kind)+"s", u)
	}
	h := &history{client: client, since: t0.Add(-30 * 24 * time.Hour), logger: zerolog.Nop()}
	rs, err := h.replicaSets(context.Background(), workloads)
	if err != nil {
		t.Fatal(err)
	}
	if revs, ok := rs["uid-quiet"]; ok {
		t.Errorf("quiet keeps %d revisions", len(revs))
	}
	for _, name := range []string{"busy", "late"} {
		if revs := rs["uid-"+name]; len(revs) != 2 {
			t.Errorf("%s keeps %d revisions, want its recent one and the one before", name, len(revs))
		}
	}
	cr, err := h.controllerRevisions(context.Background(), workloads)
	if err != nil {
		t.Fatal(err)
	}
	if revs, ok := cr["uid-db"]; ok {
		t.Errorf("db keeps %d revisions", len(revs))
	}

	got := h.read(context.Background())
	for _, name := range []string{"busy", "late"} {
		if r := byRevision(got, "deployments", name)[2]; len(r.Fields) != 1 || r.Fields[0].Old != "app:1" || r.Fields[0].New != "app:2" {
			t.Errorf("%s's rollout = %+v", name, r)
		}
	}
}

// When the revision before one was cleaned up (revisionHistoryLimit), the
// one before on record is older: what the revision changed isn't known.
func TestHistoryDoesNotDiffAcrossAGap(t *testing.T) {
	api := workloadObject("Deployment", "api", "shop:1.4", t0, entry("kubectl-set", t0.Add(3*time.Hour), true))
	client := historyClient(api,
		replicaSet("api", "a1", "shop:1.0", t0, time.Time{}, "", "1"),
		replicaSet("api", "d4", "shop:1.3", t0.Add(2*time.Hour), time.Time{}, "", "4"),
		replicaSet("api", "e5", "shop:1.4", t0.Add(3*time.Hour), time.Time{}, "", "5"),
	)
	revs := byRevision((&history{client: client, since: t0.Add(-time.Hour), logger: zerolog.Nop()}).read(context.Background()), "deployments", "api")
	if r := revs[4]; !r.FieldsUnknown || len(r.Fields) != 0 || r.Revertible || r.NoRevert != NoRevertUnknown {
		t.Errorf("revision 4, after a gap: %+v", r)
	}
	if r := revs[5]; r.FieldsUnknown || len(r.Fields) != 1 || r.Fields[0].Old != "shop:1.3" || !r.Revertible {
		t.Errorf("revision 5: %+v", r)
	}
}

// Only the newest changes are worked out: a Helm record, which holds the
// whole chart, is read only for a revision among them and the one before.
func TestHistoryReadsOnlyTheRecordsItNeeds(t *testing.T) {
	var releases []*rv1.Release
	for i, name := range []string{"a", "b", "c"} {
		at := t0.Add(time.Duration(i) * time.Hour)
		releases = append(releases,
			helmRelease(name, 1, "1.0.0", at, common.StatusSuperseded, nil),
			helmRelease(name, 2, "1.1.0", at.Add(time.Minute), common.StatusDeployed, nil))
	}
	helm, cs := helmRecordsIn(t, fake.NewClientset(), releases...)
	gets := 0
	cs.PrependReactor("get", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
		gets++
		return false, nil, nil
	})
	defer func(n int) { maxSeeded = n }(maxSeeded)
	maxSeeded = 1
	got := (&history{client: historyClient(), helm: helm, since: t0.Add(-time.Hour), logger: zerolog.Nop()}).read(context.Background())
	if len(got) != 1 || got[0].Name != "c" || got[0].Revision != 2 || got[0].Fields[0].New != "podinfo-1.1.0" {
		t.Fatalf("got %+v", got)
	}
	if gets != 2 {
		t.Fatalf("read %d records, want c's revision 2 and the one before", gets)
	}
}

// The kinds the recorder watches are read from its synced stores, not
// listed again; a manager that owns the pod template is still told by its
// trimmed managed fields.
func TestHistoryReadsWatchedKindsFromTheStores(t *testing.T) {
	api := workloadObject("Deployment", "api", "shop:1.1", t0, entry("kubectl-set", t0.Add(time.Hour), true), entry("kubectl-label", t0.Add(time.Hour), false))
	unstructured.SetNestedField(api.Object, []any{map[string]any{"name": "cfg", "configMap": map[string]any{"name": "api-config"}}}, "spec", "template", "spec", "volumes")
	cfg := obj(map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "api-config", "namespace": "shop", "uid": "uid-cfg", "creationTimestamp": t0.Format(time.RFC3339)}})
	cfg.SetManagedFields([]metav1.ManagedFieldsEntry{entry("kubectl-edit", t0.Add(2*time.Hour), false)})
	stores := map[storeKey]cache.Store{}
	for _, o := range []struct {
		gvr  schema.GroupVersionResource
		kind string
		u    *unstructured.Unstructured
	}{{gvrDeployments, "Deployment", api}, {gvrConfigMaps, "ConfigMap", cfg}} {
		store := cache.NewStore(cache.MetaNamespaceKeyFunc)
		u := o.u.DeepCopy()
		trim(o.kind, u)
		if err := store.Add(u); err != nil {
			t.Fatal(err)
		}
		stores[storeKey{gvr: o.gvr}] = store
	}
	// The client has the ReplicaSets but neither the Deployment nor the ConfigMap.
	client := historyClient(
		replicaSet("api", "a1", "shop:1.0", t0, t0.Add(time.Hour), "", "1"),
		replicaSet("api", "b2", "shop:1.1", t0.Add(time.Hour), time.Time{}, "", "2"),
	)
	h := &history{client: client, stores: stores, since: t0.Add(-time.Hour), logger: zerolog.Nop()}
	got := h.read(context.Background())
	if r := byRevision(got, "deployments", "api")[2]; r.Manager != "kubectl-set" || len(r.Fields) != 1 {
		t.Errorf("revision 2 = %+v", r)
	}
	if _, ok := find(got, "updated", "ConfigMap", "api-config"); !ok {
		t.Errorf("the ConfigMap in the store: %+v", got)
	}
	if len(h.unread) != 0 {
		t.Errorf("unread %v", h.unread)
	}
}

// What the identity may not list, or what didn't answer in time, is said
// to be unread rather than to have nothing in it.
func TestHistorySaysWhatItCouldNotRead(t *testing.T) {
	client := historyClient(workloadObject("Deployment", "api", "shop:1", t0))
	client.(*dynamicfake.FakeDynamicClient).PrependReactor("list", "replicasets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(gvrReplicaSets.GroupResource(), "", errors.New("no"))
	})
	h := &history{client: client, since: t0.Add(-time.Hour), logger: zerolog.Nop()}
	h.read(context.Background())
	if !slices.Equal(h.unread, []string{"replicasets"}) {
		t.Errorf("unread = %v", h.unread)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	h = &history{client: historyClient(), since: t0.Add(-time.Hour), logger: zerolog.Nop()}
	if got := h.read(ctx); len(got) != 0 || len(h.unread) == 0 {
		t.Errorf("after the context ended: %+v, unread %v", got, h.unread)
	}
}

// Helm's records are found with list on Secrets and read with get. When
// the API server refuses the get, as it did to the chart's role, the
// history says it couldn't read them rather than that no release changed.
func TestHistorySaysWhenItMayNotReadHelmRecords(t *testing.T) {
	for _, refusal := range []error{
		apierrors.NewForbidden(gvrSecrets.GroupResource(), "sh.helm.release.v1.web.v1", errors.New("no get")),
		apierrors.NewUnauthorized("the token expired"),
	} {
		helm, cs := helmRecordsIn(t, fake.NewClientset(), helmRelease("web", 1, "6.5.0", t0, common.StatusDeployed, nil))
		cs.PrependReactor("get", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, refusal
		})
		h := &history{client: historyClient(), helm: helm, since: t0.Add(-time.Hour), logger: zerolog.Nop()}
		if got := h.read(context.Background()); len(got) != 0 || !slices.Equal(h.unread, []string{HelmResource}) {
			t.Errorf("%v: got %+v, unread %v", refusal, got, h.unread)
		}
	}
}

// historyRead waits for the recorder to have read the cluster's records.
func historyRead(t *testing.T, l *Log) HistoryState {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if h := l.History(); h.State == HistoryDone {
			return h
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("the history wasn't read: %+v", l.History())
	return HistoryState{}
}

// A record Helm writes while the recorder runs, which it may not read, is
// said to be unread too.
func TestRecorderSaysWhenItMayNotReadARecordHelmWrote(t *testing.T) {
	helm, cs := helmRecordsIn(t, fake.NewClientset())
	var refuse atomic.Bool
	cs.PrependReactor("get", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
		if refuse.Load() {
			return true, nil, apierrors.NewForbidden(gvrSecrets.GroupResource(), "sh.helm.release.v1.web.v1", errors.New("no get"))
		}
		return false, nil, nil
	})
	client := historyClient()
	log := NewLog(100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewRecorder(client, log, zerolog.Nop()).WithHistory(24*time.Hour, helm).Run(ctx)
	if h := historyRead(t, log); len(h.Unread) != 0 {
		t.Fatalf("unread on start: %v", h.Unread)
	}

	refuse.Store(true)
	record := obj(map[string]any{
		"apiVersion": "v1", "kind": "Secret", "type": "helm.sh/release.v1",
		"metadata": map[string]any{"name": "sh.helm.release.v1.web.v1", "namespace": "shop", "labels": map[string]any{"name": "web", "owner": "helm", "status": "deployed", "version": "1"}},
		"data":     map[string]any{"release": "H4sI"},
	})
	if _, err := client.Resource(gvrSecrets).Namespace("shop").Create(ctx, record, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !slices.Equal(log.History().Unread, []string{HelmResource}) {
		if time.Now().After(deadline) {
			t.Fatalf("unread after a refused read: %+v", log.History())
		}
		time.Sleep(20 * time.Millisecond)
	}
	if h := log.History(); h.State != HistoryDone {
		t.Errorf("state = %q", h.State)
	}
}

// What a full log drops as soon as it is added is neither saved nor
// reported as added.
func TestChangesDroppedAtOnceAreNotSaved(t *testing.T) {
	l := NewLog(3)
	var added []Change
	var batches int
	l.onAdd = func(c Change) { added = append(added, c) }
	l.onSeed = func(a, _ []Change) { added = append(added, a...); batches++ }
	for i := 1; i <= 3; i++ {
		l.Add(Change{Time: t0.Add(time.Duration(i) * time.Hour), Name: fmt.Sprint(i)})
	}
	added = nil
	got := l.Seed([]Change{
		{Time: t0.Add(90 * time.Minute), Name: "kept", Source: SourceMetadata, Action: "created"},
		{Time: t0.Add(80 * time.Minute), Name: "dropped", Source: SourceMetadata, Action: "created"},
	})
	if len(got) != 1 || got[0].Name != "kept" || len(added) != 1 || added[0].Name != "kept" || batches != 1 {
		t.Fatalf("seed reported %+v, saved %+v in %d batches", got, added, batches)
	}
	added = nil
	// A change seen with a clock far behind, older than all the log holds.
	l.Add(Change{Time: t0, Name: "skewed"})
	if len(added) != 0 {
		t.Fatalf("saved %+v", added)
	}
}
