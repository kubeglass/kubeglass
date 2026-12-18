// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

func TestChangesShowOnlyWhatTheUserMayList(t *testing.T) {
	t.Parallel()
	const cluster = "changes-test-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	now := time.Now()
	log.Add(changes.Change{Time: now.Add(-3 * time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api"})
	log.Add(changes.Change{Time: now.Add(-2 * time.Minute), Action: "updated", Resource: "secrets", Kind: "Secret", Namespace: "payments", Name: "stripe"})
	log.Add(changes.Change{Time: now.Add(-time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", Automatic: true})

	cs := fake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = review.Spec.ResourceAttributes.Namespace == "shop"
		return true, review, nil
	})
	h := NewChangesHandler(nil, mgr)
	get := func(query string) ChangesResponse {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/changes"+query, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, User: "alice", Clientset: cs}))
		rec := httptest.NewRecorder()
		h.handleList(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body)
		}
		var body struct{ Data ChangesResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	got := get("")
	if got.Total != 1 || got.Changes[0].Name != "api" || got.Changes[0].Automatic {
		t.Fatalf("alice may list in shop only, and automatic changes are left out: %+v", got)
	}
	if got.Since.IsZero() {
		t.Fatal("since is missing")
	}
	if got := get("?automatic=true&namespace=shop"); got.Total != 2 {
		t.Fatalf("with automatic: %+v", got)
	}
	if got := get("?after=" + now.Add(-150*time.Second).UTC().Format(time.RFC3339)); got.Total != 0 {
		t.Fatalf("after: %+v", got)
	}

	// Nothing says what the recorder couldn't watch until it has looked.
	if got := get(""); got.Unrecorded != nil {
		t.Fatalf("unrecorded before the recorder looked: %v", got.Unrecorded)
	}
	log.SetRecorded([]string{"deployments", "secrets"}, nil)
	if got := get(""); len(got.Unrecorded) != 2 {
		t.Fatalf("unrecorded: %v", got.Unrecorded)
	}
	if got := get("?resource=secrets"); len(got.Unrecorded) != 1 || got.Unrecorded[0] != "secrets" {
		t.Fatalf("unrecorded of one kind: %v", got.Unrecorded)
	}
	if got := get("?resource=configmaps"); got.Unrecorded != nil {
		t.Fatalf("configmaps are recorded: %v", got.Unrecorded)
	}

	// Whether the cluster's own records were read yet.
	if got := get(""); got.History != nil {
		t.Fatalf("history before anything reads it: %+v", got.History)
	}
	log.SetHistory(changes.HistoryReading, nil, nil)
	if got := get(""); got.History == nil || got.History.State != "reading" {
		t.Fatalf("history while reading: %+v", got.History)
	}
	log.SetHistory(changes.HistoryDone, []string{"replicasets"}, nil)
	if got := get(""); got.History == nil || got.History.State != "done" || len(got.History.Unread) != 1 {
		t.Fatalf("history when read: %+v", got.History)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/changes?after=yesterday", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster}))
	rec := httptest.NewRecorder()
	h.handleList(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("a bad time: %d", rec.Code)
	}
}

// With credentials limited to some namespaces, a kind recorded in some of
// them is unrecorded in the others only, and the cluster's records read in
// some are unread in the others. Only namespaces the user may list the kind
// in are named.
func TestChangesSayWhichNamespacesAreRecorded(t *testing.T) {
	t.Parallel()
	const cluster = "changes-scoped-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	var left []string
	for i := range 30 {
		left = append(left, fmt.Sprintf("team-%02d", i))
	}
	log.SetRecorded([]string{"secrets"}, []changes.Partly{{Resource: "deployments", Namespaces: []string{"pay", "shop"}, LeftOut: left, LeftOutCount: len(left)}})
	log.SetHistory(changes.HistoryDone, nil, []changes.Partly{{Resource: "replicasets", Namespaces: []string{"shop"}}})
	// Alice may list everything but in pay and team-29.
	cs := fake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		ns := review.Spec.ResourceAttributes.Namespace
		review.Status.Allowed = ns != "pay" && ns != "team-29"
		return true, review, nil
	})
	h := NewChangesHandler(nil, mgr)
	get := func(query string) ChangesResponse {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/changes"+query, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, User: "alice", Clientset: cs}))
		rec := httptest.NewRecorder()
		h.handleList(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body)
		}
		var body struct{ Data ChangesResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	all := get("")
	if !slices.Equal(all.Unrecorded, []string{"secrets"}) || len(all.PartlyRecorded) != 1 {
		t.Fatalf("for the cluster: unrecorded %v, partly %+v", all.Unrecorded, all.PartlyRecorded)
	}
	if p := all.PartlyRecorded[0]; !slices.Equal(p.Namespaces, []string{"shop"}) || len(p.LeftOut) != 25 || p.LeftOutCount != 30 {
		t.Errorf("deployments for the cluster: %+v", p)
	}
	if all.History == nil || len(all.History.Unread) != 0 || len(all.History.PartlyRead) != 1 {
		t.Errorf("history for the cluster: %+v", all.History)
	}

	shop := get("?namespace=shop")
	if !slices.Equal(shop.Unrecorded, []string{"secrets"}) || shop.History == nil || len(shop.History.Unread) != 0 {
		t.Errorf("in shop: unrecorded %v, history %+v", shop.Unrecorded, shop.History)
	}
	if p := shop.PartlyRecorded[0]; !slices.Equal(p.Namespaces, []string{"shop"}) || len(p.LeftOut) != 0 || p.LeftOutCount != 30 {
		t.Errorf("deployments in shop: %+v", p)
	}
	if p := shop.History.PartlyRead[0]; !slices.Equal(p.Namespaces, []string{"shop"}) {
		t.Errorf("replicasets in shop: %+v", p)
	}
	web := get("?namespace=web")
	if !slices.Equal(web.Unrecorded, []string{"secrets", "deployments"}) || web.History == nil || !slices.Equal(web.History.Unread, []string{"replicasets"}) {
		t.Errorf("in web: unrecorded %v, history %+v", web.Unrecorded, web.History)
	}
	if p := web.PartlyRecorded[0]; len(p.Namespaces) != 0 || len(p.LeftOut) != 0 {
		t.Errorf("deployments in web: %+v", p)
	}
	if p := get("?namespace=team-28").PartlyRecorded[0]; !slices.Equal(p.LeftOut, []string{"team-28"}) || len(p.Namespaces) != 0 {
		t.Errorf("a namespace left out: %+v", p)
	}
	if p := get("?namespace=pay").PartlyRecorded[0]; len(p.Namespaces) != 0 {
		t.Errorf("named pay to a user who may not list there: %+v", p)
	}
	if got := get("?namespace=web&resource=deployments"); !slices.Equal(got.Unrecorded, []string{"deployments"}) || len(got.PartlyRecorded) != 1 {
		t.Errorf("deployments in web: %+v", got)
	}
	if got := get("?namespace=web&resource=configmaps"); got.Unrecorded != nil || got.PartlyRecorded != nil {
		t.Errorf("configmaps are recorded: %+v", got)
	}
}

// The timeline has the changes the user may see, among its other entries,
// newest first, with automatic ones only when asked for.
func TestTimelineHasTheChangesTheUserMaySee(t *testing.T) {
	t.Parallel()
	const cluster = "timeline-test-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	now := time.Now()
	log.Add(changes.Change{Time: now.Add(-3 * time.Hour), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "old"})
	log.Add(changes.Change{Time: now.Add(-3 * time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api"})
	log.Add(changes.Change{Time: now.Add(-2 * time.Minute), Action: "deleted", Resource: "secrets", Kind: "Secret", Namespace: "payments", Name: "stripe"})
	log.Add(changes.Change{Time: now.Add(-time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", Automatic: true})

	cs := fake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = review.Spec.ResourceAttributes.Namespace == "shop"
		return true, review, nil
	})
	h := NewTimelineHandler(k8s.NewTestKubeManager(cs, nil), mgr)
	get := func(query string) TimelineResponse {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/timeline"+query, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, User: "bob", Clientset: cs}))
		rec := httptest.NewRecorder()
		h.handleTimeline(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body)
		}
		var body struct{ Data TimelineResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	got := get("")
	if len(got.Entries) != 1 || got.Entries[0].Source != TimelineSourceChange || got.Entries[0].Change == nil || got.Entries[0].Change.Name != "api" || got.Entries[0].Change.Automatic {
		t.Fatalf("entries = %+v, want the one change in shop in the last hour", got.Entries)
	}
	if got.ChangesSince.IsZero() {
		t.Error("changesSince is unset")
	}
	if got = get("?automatic=true&window=6h"); len(got.Entries) != 3 || !got.Entries[0].Change.Automatic || got.Entries[2].Change.Name != "old" {
		t.Errorf("entries = %+v, want the automatic one first and the old one last", got.Entries)
	}
	if got = get("?kind=Secret"); len(got.Entries) != 0 {
		t.Errorf("entries = %+v, want none: the user may not list Secrets in payments", got.Entries)
	}

	// ReplicaSets read in shop only are unread in payments.
	log.SetHistory(changes.HistoryDone, nil, []changes.Partly{{Resource: "replicasets", Namespaces: []string{"shop"}}})
	if h := get("?namespace=shop").ChangesHistory; h == nil || len(h.Unread) != 0 {
		t.Errorf("history in shop: %+v", h)
	}
	if h := get("?namespace=payments").ChangesHistory; h == nil || !slices.Equal(h.Unread, []string{"replicasets"}) {
		t.Errorf("history in payments: %+v", h)
	}
}

func TestRevertUndoesARecordedChangeOnce(t *testing.T) {
	t.Parallel()
	const cluster = "revert-test-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	containers := func(image string) string {
		return `{"spec":{"template":{"spec":{"containers":[{"name":"app","image":"` + image + `"}]}}}}`
	}
	c := log.Add(changes.Change{
		Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api",
		Revertible: true,
		Undo:       &changes.Undo{Patch: json.RawMessage(containers("shop:1.0")), Expect: json.RawMessage(containers("shop:1.1"))},
	})
	secret := log.Add(changes.Change{Action: "updated", Resource: "secrets", Kind: "Secret", Namespace: "shop", Name: "db", NoRevert: changes.NoRevertSecret})

	deploy := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{"name": "api", "namespace": "shop", "resourceVersion": "5"},
		"spec": map[string]any{"replicas": int64(2), "template": map[string]any{"spec": map[string]any{"containers": []any{
			map[string]any{"name": "app", "image": "shop:1.1"},
		}}}},
	}}
	dyn := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), deploy.DeepCopy())
	h := NewChangesHandler(nil, mgr)
	post := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, Dynamic: dyn}))
		mux := http.NewServeMux()
		h.RegisterRoutes(mux)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}
	revert := func(id uint64, query string) *httptest.ResponseRecorder {
		return post("/api/v1/namespaces/shop/deployments/api/revert?group=apps&change=" + strconv.FormatUint(id, 10) + query)
	}

	if rec := revert(c.ID, "&dryRun=true"); rec.Code != http.StatusOK {
		t.Fatalf("dry run: %d %s", rec.Code, rec.Body)
	}
	if got, _ := log.Get(c.ID); got.Reverted {
		t.Fatal("a dry run must not mark the change reverted")
	}
	// The fake client saves dry runs, so start again from the object as it was.
	dyn = dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), deploy.DeepCopy())
	rec := revert(c.ID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("revert: %d %s", rec.Code, rec.Body)
	}
	var body struct{ Data RevertResponse }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if img, _, _ := unstructured.NestedSlice(body.Data.After, "spec", "template", "spec", "containers"); img[0].(map[string]any)["image"] != "shop:1.0" {
		t.Fatalf("after: %+v", body.Data.After)
	}
	if got, _ := log.Get(c.ID); !got.Reverted {
		t.Fatal("the change should be marked reverted")
	}
	if rec := revert(c.ID, ""); rec.Code != http.StatusConflict {
		t.Fatalf("a second revert: %d", rec.Code)
	}
	if rec := post("/api/v1/namespaces/shop/secrets/db/revert?change=" + strconv.FormatUint(secret.ID, 10)); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("a Secret value change: %d", rec.Code)
	}
	if rec := post("/api/v1/namespaces/shop/deployments/web/revert?group=apps&change=" + strconv.FormatUint(c.ID, 10)); rec.Code != http.StatusNotFound {
		t.Fatalf("a change to another object: %d", rec.Code)
	}

	// A change whose fields changed again since is refused, with the fields.
	again := log.Add(changes.Change{
		Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api",
		Revertible: true,
		Undo:       &changes.Undo{Patch: json.RawMessage(containers("shop:0.9")), Expect: json.RawMessage(containers("shop:1.1"))},
	})
	rec = revert(again.ID, "")
	if rec.Code != http.StatusConflict {
		t.Fatalf("changed since: %d %s", rec.Code, rec.Body)
	}
	var conflict changedSinceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &conflict); err != nil || conflict.Error != "changed_since" || len(conflict.Paths) != 1 {
		t.Fatalf("conflict body: %s", rec.Body)
	}
}

// Helm keeps a release's history in Secrets, so its changes show to whoever
// may list Secrets in its namespace, and are rolled back with Helm.
func TestHelmChangesShowToWhoMayListSecrets(t *testing.T) {
	t.Parallel()
	const cluster = "helm-changes-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	now := time.Now()
	added := log.Seed([]changes.Change{
		{Time: now.Add(-time.Hour), Action: "updated", Group: changes.HelmGroup, Resource: changes.HelmResource, Kind: changes.HelmKind, Namespace: "shop", Name: "web", Source: changes.SourceHelm, Revision: 2, NoRevert: changes.NoRevertHelm},
		{Time: now.Add(-2 * time.Hour), Action: "updated", Group: changes.HelmGroup, Resource: changes.HelmResource, Kind: changes.HelmKind, Namespace: "payments", Name: "api", Source: changes.SourceHelm, Revision: 4, NoRevert: changes.NoRevertHelm},
		{Time: now.Add(-3 * time.Hour), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "web", Source: changes.SourceReplicaSets, Revision: 3},
	})
	cs := fake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		attrs := review.Spec.ResourceAttributes
		review.Status.Allowed = attrs.Resource == "secrets" && attrs.Group == "" && attrs.Namespace == "shop"
		return true, review, nil
	})
	h := NewChangesHandler(nil, mgr)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/changes", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, User: "carol", Clientset: cs}))
	rec := httptest.NewRecorder()
	h.handleList(rec, req)
	var body struct{ Data ChangesResponse }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if got := body.Data.Changes; len(got) != 1 || got[0].Kind != changes.HelmKind || got[0].Name != "web" || got[0].Source != changes.SourceHelm {
		t.Fatalf("changes = %+v, want the release carol may list Secrets for", got)
	}

	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	revert := httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/helmreleases/web/revert?group=helm.sh&change="+strconv.FormatUint(added[0].ID, 10), nil)
	revert = revert.WithContext(k8s.WithClients(revert.Context(), &k8s.Clients{Context: cluster}))
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, revert)
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), "Helm") {
		t.Fatalf("reverting a release: %d %s", rec.Code, rec.Body)
	}
}

// A change to an object deleted and made again since is refused, as the
// undo is for the object that is gone.
func TestRevertRefusesAnObjectMadeAgain(t *testing.T) {
	t.Parallel()
	const cluster = "revert-replaced-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	spec := func(image string) string {
		return `{"spec":{"template":{"spec":{"containers":[{"name":"app","image":"` + image + `"}]}}}}`
	}
	c := log.Add(changes.Change{
		Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", UID: "old-uid",
		Revertible: true, Undo: &changes.Undo{Patch: json.RawMessage(spec("shop:1.0")), Expect: json.RawMessage(spec("shop:1.1"))},
	})
	deploy := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{"name": "api", "namespace": "shop", "uid": "new-uid", "resourceVersion": "5"},
		"spec":     map[string]any{"template": map[string]any{"spec": map[string]any{"containers": []any{map[string]any{"name": "app", "image": "shop:1.1"}}}}},
	}}
	dyn := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), deploy)
	mux := http.NewServeMux()
	NewChangesHandler(nil, mgr).RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/deployments/api/revert?group=apps&change="+strconv.FormatUint(c.ID, 10), nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, Dynamic: dyn}))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"replaced"`) {
		t.Fatalf("revert of the old object's change: %d %s", rec.Code, rec.Body)
	}
	if got, _ := log.Get(c.ID); got.Reverted {
		t.Fatal("marked reverted")
	}
}

// An update that added a field that holds other fields, such as a
// ConfigMap's data, is undone by removing the field. Once another tool
// has added to it, that would remove what the tool added too, so the
// revert is refused. One that added a key to a field that was there
// removes that key only, and goes through.
func TestRevertRefusesToRemoveAFieldAnotherToolAddedTo(t *testing.T) {
	t.Parallel()
	const cluster = "revert-added-field-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	configMap := func(name string, data map[string]any) *unstructured.Unstructured {
		u := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "ConfigMap",
			"metadata": map[string]any{"name": name, "namespace": "shop", "uid": "uid-" + name, "resourceVersion": "5"},
		}}
		if data != nil {
			u.Object["data"] = data
		}
		return u
	}
	mux := http.NewServeMux()
	NewChangesHandler(nil, mgr).RegisterRoutes(mux)
	revert := func(c changes.Change, now *unstructured.Unstructured) (*httptest.ResponseRecorder, dynamic.Interface) {
		t.Helper()
		dyn := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), now.DeepCopy())
		req := httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/configmaps/"+c.Name+"/revert?change="+strconv.FormatUint(c.ID, 10), nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, Dynamic: dyn}))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec, dyn
	}
	refused := func(what string, c changes.Change, now *unstructured.Unstructured, path string) {
		t.Helper()
		rec, dyn := revert(c, now)
		var body changedSinceResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != http.StatusConflict || body.Error != "changed_since" || !slices.Equal(body.Paths, []string{path}) {
			t.Fatalf("%s: %d %s, want changed_since naming %s", what, rec.Code, rec.Body, path)
		}
		got, err := dyn.Resource(schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}).Namespace("shop").Get(t.Context(), c.Name, metav1.GetOptions{})
		if err != nil || !reflect.DeepEqual(got.Object["data"], now.Object["data"]) {
			t.Fatalf("%s: a refused revert changed the object: %v %v", what, got, err)
		}
		if got, _ := log.Get(c.ID); got.Reverted {
			t.Fatalf("%s: marked reverted", what)
		}
	}
	reverted := func(what string, c changes.Change, now *unstructured.Unstructured) map[string]any {
		t.Helper()
		rec, _ := revert(c, now)
		var body struct{ Data RevertResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", what, rec.Code, rec.Body)
		}
		return body.Data.After
	}
	undo := func(patch, expect string) *changes.Undo {
		return &changes.Undo{Patch: json.RawMessage(patch), Expect: json.RawMessage(expect)}
	}

	// The update added data to a ConfigMap that had none.
	added := log.Add(changes.Change{
		Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "added", UID: "uid-added",
		Revertible: true, Undo: undo(`{"data":null}`, `{"data":{"y":"2"}}`),
	})
	refused("data added, then data.z by another tool", added, configMap("added", map[string]any{"y": "2", "z": "3"}), "data.z")
	if after := reverted("data added, nothing since", added, configMap("added", map[string]any{"y": "2"})); after["data"] != nil {
		t.Errorf("after the revert data is %v, want none", after["data"])
	}

	// The update added data.y to data that was there.
	key := log.Add(changes.Change{
		Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "key", UID: "uid-key",
		Revertible: true, Undo: undo(`{"data":{"y":null}}`, `{"data":{"y":"2"}}`),
	})
	after := reverted("data.y added, then data.z by another tool", key, configMap("key", map[string]any{"x": "1", "y": "2", "z": "3"}))
	if want := map[string]any{"x": "1", "z": "3"}; !reflect.DeepEqual(after["data"], want) {
		t.Errorf("after the revert data is %v, want %v", after["data"], want)
	}

	// curl's updates fold once it has updated the object three times. These
	// add data, remove it and add it again, and their undo removes data.
	t0 := time.Now().Add(-time.Hour)
	add := func(n int, u *changes.Undo) changes.Change {
		return log.Add(changes.Change{
			Time: t0.Add(time.Duration(n) * time.Minute), Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "folded", UID: "uid-folded", Manager: "curl",
			Fields:     []changes.FieldChange{{Path: "metadata.labels.n", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}},
			Revertible: true, Undo: u,
		})
	}
	for n := range 3 {
		add(n, undo(fmt.Sprintf(`{"metadata":{"labels":{"n":"%d"}}}`, n), fmt.Sprintf(`{"metadata":{"labels":{"n":"%d"}}}`, n+1)))
	}
	add(3, undo(`{"data":null}`, `{"data":{"y":"2"}}`))
	add(4, undo(`{"data":{"y":"2"}}`, `{"data":null}`))
	folded := add(5, undo(`{"data":null}`, `{"data":{"w":"4"}}`))
	if !folded.Automatic || folded.Count != 3 || !folded.Revertible || string(folded.Undo.Patch) != `{"data":null}` {
		t.Fatalf("folded: %+v", folded)
	}
	refused("a fold that added data, then data.z by another tool", folded, configMap("folded", map[string]any{"w": "4", "z": "3"}), "data.z")
}

// The store keeps automatic changes apart and loads the latest of each
// kind, with when the newest it left out happened; a folded change saved
// again replaces itself.
func TestTheChangeStoreLoadsTheLatestOfEachKind(t *testing.T) {
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	p := NewChangeStore(s, zerolog.Nop())
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	undo := &changes.Undo{Patch: json.RawMessage(`{"data":{"a":"1"}}`)}
	var list []changes.Change
	for i := range 3 {
		list = append(list, changes.Change{ID: uint64(i + 1), Time: t0.Add(time.Duration(i) * time.Minute), Action: "updated", Name: "cfg", Undo: undo, Revertible: true})
	}
	p.SaveAll("prod", list)
	scaled := changes.Change{ID: 4, Time: t0, Action: "updated", Name: "api", Automatic: true}
	p.Save("prod", scaled)
	scaled.Count, scaled.Until = 2, t0.Add(time.Minute)
	p.Save("prod", scaled)
	p.Save("prod", changes.Change{ID: 5, Time: t0.Add(2 * time.Minute), Action: "updated", Name: "api", Automatic: true})

	got, dropped := p.Load("prod", 2, 1)
	if len(got) != 3 || got[0].ID != 2 || got[1].ID != 3 || got[2].ID != 5 {
		t.Fatalf("loaded %+v", got)
	}
	if got[0].Undo == nil || string(got[0].Undo.Patch) != `{"data":{"a":"1"}}` {
		t.Fatalf("the undo wasn't kept: %+v", got[0].Undo)
	}
	if !dropped.People.Equal(t0) || !dropped.Automatic.Equal(t0) {
		t.Fatalf("dropped %+v", dropped)
	}
	if all, _ := p.Load("prod", 10, 10); len(all) != 5 || all[1].ID != 4 || all[1].Count != 2 {
		t.Fatalf("the folded change was saved twice or not replaced: %+v", all)
	}
}

// A folded change that can't be undone says why after a restart, and a
// revert of it is refused with that reason.
func TestAFoldedChangeSaysWhyItCantBeUndoneAfterARestart(t *testing.T) {
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	const cluster = "revert-folded-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	log := changes.NewManager(t.Context(), noClient, NewChangeStore(s, zerolog.Nop()), zerolog.Nop()).Use(cluster)
	t0 := time.Now().Add(-time.Hour)
	add := func(n int, patch, expect string) changes.Change {
		return log.Add(changes.Change{
			Time: t0.Add(time.Duration(n) * time.Minute), Action: "updated", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "uid-cfg", Manager: "curl",
			Fields:     []changes.FieldChange{{Path: "data.x", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}},
			Revertible: true, Undo: &changes.Undo{Patch: json.RawMessage(patch), Expect: json.RawMessage(expect)},
		})
	}
	for n := range 3 {
		add(n, `{"data":{"x":"1"}}`, `{"data":{"x":"2"}}`)
	}
	// The fourth removes data, the fifth sets it again.
	add(3, `{"data":{"x":"1"}}`, `{"data":null}`)
	folded := add(4, `{"data":null}`, `{"data":{"y":"2"}}`)
	if !folded.Automatic || folded.Count != 2 || folded.NoRevert != changes.NoRevertFolded {
		t.Fatalf("folded: %+v", folded)
	}

	// Started again, from the store.
	mgr := changes.NewManager(t.Context(), noClient, NewChangeStore(s, zerolog.Nop()), zerolog.Nop())
	if got, ok := mgr.Use(cluster).Get(folded.ID); !ok || got.Revertible || got.NoRevert != changes.NoRevertFolded {
		t.Fatalf("after a restart: %+v (%v)", got, ok)
	}
	mux := http.NewServeMux()
	NewChangesHandler(nil, mgr).RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/configmaps/cfg/revert?change="+strconv.FormatUint(folded.ID, 10), nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster}))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var body struct{ Error, Message string }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusUnprocessableEntity || body.Error != "not_revertible" || !strings.Contains(body.Message, "a later one set it again") {
		t.Fatalf("revert: %d %s", rec.Code, rec.Body)
	}
}
