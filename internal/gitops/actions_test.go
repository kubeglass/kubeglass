// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

// Sync, rollback, stop and last-sync tests on objects decoded from JSON, as
// the dynamic client decodes what the API server sends: integers are int64,
// never float64.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	fake "k8s.io/client-go/dynamic/fake"
	fakecs "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// fromJSON decodes doc as the dynamic client decodes an API response.
func fromJSON(t *testing.T, doc string) *unstructured.Unstructured {
	t.Helper()
	obj := &unstructured.Unstructured{}
	if err := obj.UnmarshalJSON([]byte(doc)); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	return obj
}

// patches returns the merge patches sent through dc, decoded.
func patches(t *testing.T, dc *fake.FakeDynamicClient) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, a := range dc.Actions() {
		p, ok := a.(k8stesting.PatchAction)
		if !ok {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(p.GetPatch(), &m); err != nil {
			t.Fatalf("decode patch: %v", err)
		}
		out = append(out, m)
	}
	return out
}

func argoWith(t *testing.T, docs ...string) (*ArgoCDProvider, *fake.FakeDynamicClient) {
	t.Helper()
	objs := make([]runtime.Object, 0, len(docs))
	for _, d := range docs {
		objs = append(objs, fromJSON(t, d))
	}
	dc := newArgoDC(objs...)
	return NewArgoCDProvider(dc, fakecs.NewSimpleClientset(), "argocd"), dc
}

func fluxWith(t *testing.T, docs ...string) (*FluxProvider, *fake.FakeDynamicClient) {
	t.Helper()
	objs := make([]runtime.Object, 0, len(docs))
	for _, d := range docs {
		objs = append(objs, fromJSON(t, d))
	}
	dc := newFluxDC(objs...)
	return NewFluxProvider(dc, fakecs.NewSimpleClientset(), "flux-system"), dc
}

// shopApp is an Argo CD Application with three deploys, oldest first, as
// Argo CD keeps status.history. syncPolicy is spliced in.
func shopApp(syncPolicy string) string {
	return `{
  "apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
  "metadata": {"name": "shop", "namespace": "argocd"},
  "spec": {
    "project": "default",
    "source": {"repoURL": "https://github.com/org/shop", "path": "deploy", "targetRevision": "main"},
    "destination": {"server": "https://kubernetes.default.svc", "namespace": "shop"},
    "syncPolicy": ` + syncPolicy + `
  },
  "status": {
    "history": [
      {"id": 0, "revision": "aaaa", "deployedAt": "2026-10-01T10:00:00Z",
       "source": {"repoURL": "https://github.com/org/shop", "path": "deploy", "targetRevision": "main"},
       "initiatedBy": {"automated": true}},
      {"id": 1, "revision": "bbbb", "deployedAt": "2026-10-02T10:00:00Z",
       "source": {"repoURL": "https://github.com/org/shop", "path": "deploy", "targetRevision": "main",
                  "helm": {"parameters": [{"name": "replicas", "value": "3"}]}},
       "initiatedBy": {"username": "maria"}},
      {"id": 2, "revision": "cccc", "deployedAt": "2026-10-03T10:00:00Z",
       "source": {"repoURL": "https://github.com/org/shop", "path": "deploy", "targetRevision": "main"},
       "initiatedBy": {"automated": true}}
    ],
    "operationState": {"phase": "Succeeded", "finishedAt": "2026-10-03T10:00:05Z"}
  }
}`
}

func TestArgoCD_GetSyncHistory_ReadsIDsFromJSON(t *testing.T) {
	t.Parallel()
	p, _ := argoWith(t, shopApp(`{}`))

	entries, err := p.GetSyncHistory(context.Background(), "argocd", "shop", "")
	if err != nil {
		t.Fatal(err)
	}
	var got []int64
	for _, e := range entries {
		got = append(got, e.ID)
	}
	if !reflect.DeepEqual(got, []int64{0, 1, 2}) {
		t.Errorf("ids = %v, want [0 1 2]", got)
	}
	if entries[1].InitiatedBy != "maria" || entries[2].InitiatedBy != "automated" {
		t.Errorf("initiatedBy = %q, %q", entries[1].InitiatedBy, entries[2].InitiatedBy)
	}
	if want := time.Date(2026, 10, 2, 10, 0, 0, 0, time.UTC); !entries[1].DeployedAt.Equal(want) {
		t.Errorf("deployedAt = %v, want %v", entries[1].DeployedAt, want)
	}
}

func TestArgoCD_Rollback_SyncsTheChosenEntryAsArgoCDDoes(t *testing.T) {
	t.Parallel()
	p, dc := argoWith(t, shopApp(`{"syncOptions": ["CreateNamespace=true"]}`))

	result, err := p.RollbackApplication(context.Background(), "argocd", "shop", "", RollbackOptions{ID: 1, InitiatedBy: "alice"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Revision != "bbbb" {
		t.Errorf("result revision = %q, want bbbb", result.Revision)
	}

	sent := patches(t, dc)
	if len(sent) != 1 {
		t.Fatalf("patches = %v, want one", sent)
	}
	op := sent[0]["operation"].(map[string]any)
	sync := op["sync"].(map[string]any)
	want := map[string]any{
		"revision": "bbbb",
		"source": map[string]any{
			"repoURL": "https://github.com/org/shop", "path": "deploy", "targetRevision": "main",
			"helm": map[string]any{"parameters": []any{map[string]any{"name": "replicas", "value": "3"}}},
		},
		"syncOptions":  []any{"CreateNamespace=true"},
		"syncStrategy": map[string]any{"apply": map[string]any{}},
	}
	if !reflect.DeepEqual(sync, want) {
		t.Errorf("sync = %v\nwant %v", sync, want)
	}
	if user := op["initiatedBy"].(map[string]any)["username"]; user != "alice" {
		t.Errorf("initiatedBy.username = %v, want alice", user)
	}
}

func TestArgoCD_Rollback_PrunesOnlyWhenAsked(t *testing.T) {
	t.Parallel()
	p, dc := argoWith(t, shopApp(`{}`))

	if _, err := p.RollbackApplication(context.Background(), "argocd", "shop", "", RollbackOptions{ID: 0, Prune: true}); err != nil {
		t.Fatal(err)
	}
	sync := patches(t, dc)[0]["operation"].(map[string]any)["sync"].(map[string]any)
	if sync["prune"] != true || sync["revision"] != "aaaa" {
		t.Errorf("sync = %v, want prune and revision aaaa", sync)
	}
	if user := patches(t, dc)[0]["operation"].(map[string]any)["initiatedBy"].(map[string]any)["username"]; user != "kubeglass" {
		t.Errorf("initiatedBy.username = %v, want kubeglass when no user is named", user)
	}
}

func TestArgoCD_Rollback_MultiSource(t *testing.T) {
	t.Parallel()
	p, dc := argoWith(t, `{
  "apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
  "metadata": {"name": "multi", "namespace": "argocd"},
  "spec": {"sources": [{"repoURL": "https://charts.example.com", "chart": "web", "targetRevision": "1.4.0"},
                       {"repoURL": "https://github.com/org/values", "targetRevision": "main", "ref": "values"}]},
  "status": {"history": [
    {"id": 7, "deployedAt": "2026-10-01T10:00:00Z", "revisions": ["1.3.0", "1111"],
     "sources": [{"repoURL": "https://charts.example.com", "chart": "web", "targetRevision": "1.3.0"},
                 {"repoURL": "https://github.com/org/values", "targetRevision": "main", "ref": "values"}]},
    {"id": 8, "deployedAt": "2026-10-02T10:00:00Z", "revisions": ["1.4.0", "2222"],
     "sources": [{"repoURL": "https://charts.example.com", "chart": "web", "targetRevision": "1.4.0"},
                 {"repoURL": "https://github.com/org/values", "targetRevision": "main", "ref": "values"}]}
  ]}
}`)

	history, err := p.GetSyncHistory(context.Background(), "argocd", "multi", "")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(history[0].Revisions, []string{"1.3.0", "1111"}) || history[0].Source != "https://charts.example.com" {
		t.Errorf("history[0] = %+v, want its revisions and first source", history[0])
	}

	if _, err := p.RollbackApplication(context.Background(), "argocd", "multi", "", RollbackOptions{ID: 7}); err != nil {
		t.Fatal(err)
	}
	sync := patches(t, dc)[0]["operation"].(map[string]any)["sync"].(map[string]any)
	if !reflect.DeepEqual(sync["revisions"], []any{"1.3.0", "1111"}) {
		t.Errorf("revisions = %v", sync["revisions"])
	}
	sources, _ := sync["sources"].([]any)
	if len(sources) != 2 || sources[0].(map[string]any)["targetRevision"] != "1.3.0" {
		t.Errorf("sources = %v, want deploy 7's", sync["sources"])
	}
	if _, ok := sync["revision"]; ok {
		t.Errorf("revision = %v, want none for a multi-source app", sync["revision"])
	}
}

func TestArgoCD_Rollback_Refusals(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name, doc string
		id        int64
		want      string
	}{
		{"auto-sync on", shopApp(`{"automated": {"prune": true, "selfHeal": true}}`), 1, "Auto-sync is on for shop, so Argo CD would sync it straight back to main"},
		{"empty automated", shopApp(`{"automated": {}}`), 1, "Auto-sync is on"},
		{"no such entry", shopApp(`{}`), 9, "has no deploy 9"},
		{"operation running", strings.Replace(shopApp(`{}`), `"status": {`, `"operation": {"sync": {"revision": "dddd"}}, "status": {`, 1), 1, "Another operation is running"},
		{"no source recorded", `{"apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
		  "metadata": {"name": "old", "namespace": "argocd"}, "spec": {},
		  "status": {"history": [{"id": 1, "revision": "abcd", "deployedAt": "2019-01-01T00:00:00Z"}]}}`, 1, "doesn't record its source"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			p, dc := argoWith(t, tc.doc)
			name := fromJSON(t, tc.doc).GetName()
			_, err := p.RollbackApplication(context.Background(), "argocd", name, "", RollbackOptions{ID: tc.id})
			var refused *RefusedError
			if !errors.As(err, &refused) || !strings.Contains(refused.Reason, tc.want) {
				t.Fatalf("err = %v, want a refusal saying %q", err, tc.want)
			}
			if sent := patches(t, dc); len(sent) != 0 {
				t.Errorf("patched %v after refusing", sent)
			}
		})
	}
}

func TestArgoCD_Rollback_AllowedWhenAutomatedIsDisabled(t *testing.T) {
	t.Parallel()
	p, _ := argoWith(t, shopApp(`{"automated": {"enabled": false}}`))
	if _, err := p.RollbackApplication(context.Background(), "argocd", "shop", "", RollbackOptions{ID: 1}); err != nil {
		t.Fatalf("err = %v, want a rollback: automated.enabled is false", err)
	}
}

func TestArgoCD_ParseApp_AutoSyncAndOperationPhase(t *testing.T) {
	t.Parallel()
	p, _ := argoWith(t)
	app := p.parseArgoApp(fromJSON(t, shopApp(`{"automated": {}}`)))
	if !app.AutoSync || app.OperationPhase != "Succeeded" {
		t.Errorf("autoSync = %v, operationPhase = %q", app.AutoSync, app.OperationPhase)
	}
	if manual := p.parseArgoApp(fromJSON(t, shopApp(`{}`))); manual.AutoSync {
		t.Error("autoSync = true without syncPolicy.automated")
	}
}

func TestArgoCD_Sync_RecordsWhoAsked(t *testing.T) {
	t.Parallel()
	p, dc := argoWith(t, shopApp(`{}`))
	if _, err := p.SyncApplication(context.Background(), "argocd", "shop", "", SyncOptions{InitiatedBy: "alice as bob"}); err != nil {
		t.Fatal(err)
	}
	initiatedBy := patches(t, dc)[0]["operation"].(map[string]any)["initiatedBy"].(map[string]any)
	if initiatedBy["username"] != "alice as bob" || initiatedBy["automated"] != false {
		t.Errorf("initiatedBy = %v", initiatedBy)
	}
}

func TestArgoCD_TerminateSync_SetsTerminatingAsArgoCDDoes(t *testing.T) {
	t.Parallel()
	running := `{
  "apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
  "metadata": {"name": "shop", "namespace": "argocd"},
  "spec": {},
  "operation": {"sync": {"revision": "cccc"}, "initiatedBy": {"username": "maria"}},
  "status": {"operationState": {"phase": "Running", "message": "one more hook", "operation": {"sync": {"revision": "cccc"}}}}
}`
	p, dc := argoWith(t, running)

	if err := p.TerminateSync(context.Background(), "argocd", "shop", ""); err != nil {
		t.Fatal(err)
	}
	sent := patches(t, dc)
	if len(sent) != 1 {
		t.Fatalf("patches = %v", sent)
	}
	if _, ok := sent[0]["operation"]; ok {
		t.Errorf("patch %v touches operation; Argo CD leaves it for the controller", sent[0])
	}
	if !reflect.DeepEqual(sent[0]["status"], map[string]any{"operationState": map[string]any{"phase": "Terminating"}}) {
		t.Errorf("patch = %v, want the phase set to Terminating", sent[0])
	}

	obj, err := dc.Resource(argoAppGVR).Namespace("argocd").Get(context.Background(), "shop", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if phase := nestedString(obj.Object, "status", "operationState", "phase"); phase != "Terminating" {
		t.Errorf("phase = %q, want Terminating", phase)
	}
	if obj.Object["operation"] == nil {
		t.Error("operation was cleared")
	}

	// Again, while it stops: nothing more to do.
	if err := p.TerminateSync(context.Background(), "argocd", "shop", ""); err != nil {
		t.Errorf("second stop: %v", err)
	}
}

func TestArgoCD_TerminateSync_RefusesWithoutARunningSync(t *testing.T) {
	t.Parallel()
	p, dc := argoWith(t, shopApp(`{}`))
	err := p.TerminateSync(context.Background(), "argocd", "shop", "")
	var refused *RefusedError
	if !errors.As(err, &refused) {
		t.Fatalf("err = %v, want a refusal", err)
	}
	if len(patches(t, dc)) != 0 {
		t.Error("patched an application with no running sync")
	}
}

const suspendedKustomization = `{
  "apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
  "metadata": {"name": "web", "namespace": "flux-system"},
  "spec": {"suspend": true, "path": "./deploy", "sourceRef": {"kind": "GitRepository", "name": "repo"}},
  "status": {"conditions": [{"type": "Ready", "status": "Unknown", "reason": "Progressing", "lastTransitionTime": "2026-10-10T08:00:00Z"}]}
}`

func TestFlux_TerminateSync_RefusesAndLeavesSuspendAlone(t *testing.T) {
	t.Parallel()
	p, dc := fluxWith(t, suspendedKustomization)

	err := p.TerminateSync(context.Background(), "flux-system", "web", "")
	var refused *RefusedError
	if !errors.As(err, &refused) || !strings.Contains(refused.Reason, "flux suspend kustomization web -n flux-system") {
		t.Fatalf("err = %v, want a refusal that says how to suspend", err)
	}
	if sent := patches(t, dc); len(sent) != 0 {
		t.Errorf("patches = %v, want none", sent)
	}
	obj, err := dc.Resource(fluxKustomizationGVR).Namespace("flux-system").Get(context.Background(), "web", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if suspended, _, _ := unstructured.NestedBool(obj.Object, "spec", "suspend"); !suspended {
		t.Error("the suspended Kustomization was resumed")
	}
}

func TestFlux_Force_HelmReleaseSetsForceAtToRequestedAt(t *testing.T) {
	t.Parallel()
	p, dc := fluxWith(t, `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
	  "metadata": {"name": "podinfo", "namespace": "apps"}, "spec": {"chart": {"spec": {"chart": "podinfo"}}}}`)

	if _, err := p.SyncApplication(context.Background(), "apps", "podinfo", "", SyncOptions{Force: true}); err != nil {
		t.Fatal(err)
	}
	annotations := patches(t, dc)[0]["metadata"].(map[string]any)["annotations"].(map[string]any)
	requested, forced := annotations["reconcile.fluxcd.io/requestedAt"], annotations["reconcile.fluxcd.io/forceAt"]
	if requested == nil || requested != forced {
		t.Errorf("annotations = %v, want forceAt equal to requestedAt", annotations)
	}
	if len(annotations) != 2 {
		t.Errorf("annotations = %v, want only requestedAt and forceAt", annotations)
	}
}

func TestFlux_Sync_WithoutForceSetsOnlyRequestedAt(t *testing.T) {
	t.Parallel()
	p, dc := fluxWith(t, `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
	  "metadata": {"name": "podinfo", "namespace": "apps"}, "spec": {}}`)
	if _, err := p.SyncApplication(context.Background(), "apps", "podinfo", "", SyncOptions{}); err != nil {
		t.Fatal(err)
	}
	annotations := patches(t, dc)[0]["metadata"].(map[string]any)["annotations"].(map[string]any)
	if _, ok := annotations["reconcile.fluxcd.io/forceAt"]; ok || len(annotations) != 1 {
		t.Errorf("annotations = %v, want requestedAt only", annotations)
	}
}

func TestFlux_Force_KustomizationIsRefused(t *testing.T) {
	t.Parallel()
	p, dc := fluxWith(t, suspendedKustomization)
	_, err := p.SyncApplication(context.Background(), "flux-system", "web", "", SyncOptions{Force: true})
	var refused *RefusedError
	if !errors.As(err, &refused) || !strings.Contains(refused.Reason, "spec.force") {
		t.Fatalf("err = %v, want a refusal naming spec.force", err)
	}
	if len(patches(t, dc)) != 0 {
		t.Error("patched after refusing")
	}
}

// Flux's controllers don't reconcile a suspended object, and flux
// reconcile refuses one, so Sync now and Refresh say so rather than that
// they started.
func TestFlux_Sync_RefusedWhileSuspended(t *testing.T) {
	t.Parallel()
	suspendedHelmRelease := `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
	  "metadata": {"name": "podinfo", "namespace": "apps"}, "spec": {"suspend": true, "chart": {"spec": {"chart": "podinfo"}}}}`
	for _, tc := range []struct{ doc, namespace, name, kind, want string }{
		{suspendedKustomization, "flux-system", "web", "", "flux resume kustomization web -n flux-system"},
		{suspendedHelmRelease, "apps", "podinfo", "HelmRelease", "flux resume helmrelease podinfo -n apps"},
	} {
		p, dc := fluxWith(t, tc.doc)
		_, err := p.SyncApplication(context.Background(), tc.namespace, tc.name, tc.kind, SyncOptions{})
		var refused *RefusedError
		if !errors.As(err, &refused) || !strings.Contains(refused.Reason, "suspended") || !strings.Contains(refused.Reason, tc.want) {
			t.Errorf("sync %s: err = %v, want a refusal that says it is suspended and %q", tc.name, err, tc.want)
		}
		if err := p.RefreshApplication(context.Background(), tc.namespace, tc.name, tc.kind, false); !errors.As(err, &refused) {
			t.Errorf("refresh %s: err = %v, want the same refusal", tc.name, err)
		}
		if sent := patches(t, dc); len(sent) != 0 {
			t.Errorf("%s: patches = %v, want none", tc.name, sent)
		}
	}
}

func TestFlux_LastSyncedAtComesFromStatus(t *testing.T) {
	t.Parallel()
	p, _ := fluxWith(t)
	at := func(s string) *time.Time {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return &v
	}

	ks := p.parseFluxKustomization(fromJSON(t, `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
	  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
	  "status": {"lastAppliedRevision": "main@sha1:abc1234",
	    "conditions": [{"type": "Ready", "status": "True", "message": "Applied revision: main@sha1:abc1234", "lastTransitionTime": "2026-10-11T09:30:00Z"}]}}`))
	if ks.LastSyncedAt == nil || !ks.LastSyncedAt.Equal(*at("2026-10-11T09:30:00Z")) {
		t.Errorf("kustomization lastSyncedAt = %v, want the Ready condition's time", ks.LastSyncedAt)
	}

	failing := p.parseFluxKustomization(fromJSON(t, `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
	  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
	  "status": {"lastAppliedRevision": "main@sha1:abc1234",
	    "conditions": [{"type": "Ready", "status": "False", "reason": "BuildFailed", "lastTransitionTime": "2026-10-11T10:00:00Z"}]}}`))
	if failing.LastSyncedAt != nil {
		t.Errorf("lastSyncedAt = %v for a Kustomization that isn't Ready, want none", failing.LastSyncedAt)
	}

	hr := p.parseFluxHelmRelease(fromJSON(t, `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
	  "metadata": {"name": "podinfo", "namespace": "apps"}, "spec": {},
	  "status": {"history": [
	      {"version": 3, "status": "deployed", "chartVersion": "6.5.4", "lastDeployed": "2026-10-11T08:00:00Z"},
	      {"version": 2, "status": "superseded", "chartVersion": "6.5.3", "lastDeployed": "2026-10-09T08:00:00Z"}],
	    "conditions": [{"type": "Ready", "status": "True", "lastTransitionTime": "2026-10-01T00:00:00Z"}]}}`))
	if hr.LastSyncedAt == nil || !hr.LastSyncedAt.Equal(*at("2026-10-11T08:00:00Z")) {
		t.Errorf("helmrelease lastSyncedAt = %v, want the latest release's lastDeployed", hr.LastSyncedAt)
	}
}

// While Flux reconciles an object it marks Reconciling True and Ready
// Unknown with reason Progressing: kustomize-controller for the whole
// apply, helm-controller while it installs or upgrades, up to the
// release's timeout.
func TestFlux_ReconcileInProgressIsProgressing(t *testing.T) {
	t.Parallel()
	const reconciling = `"conditions": [
	  {"type": "Reconciling", "status": "True", "reason": "Progressing", "message": "Reconciliation in progress"},
	  {"type": "Ready", "status": "Unknown", "reason": "Progressing", "message": "Reconciliation in progress"}]`
	for _, tc := range []struct {
		name, doc string
		sync      SyncStatus
		health    HealthStatus
	}{
		{"Kustomization", `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
		  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
		  "status": {` + reconciling + `}}`, SyncStatusUnknown, HealthStatusProgessing},
		// A new revision Flux is applying is no drift from Git yet.
		{"Kustomization applying a new revision", `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
		  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
		  "status": {"lastAppliedRevision": "main@sha1:aaaa", "lastAttemptedRevision": "main@sha1:bbbb", ` + reconciling + `}}`, SyncStatusUnknown, HealthStatusProgessing},
		{"HelmRelease upgrading", `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
		  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
		  "status": {"conditions": [
		    {"type": "Reconciling", "status": "True", "reason": "Progressing", "message": "Running 'upgrade' action with timeout of 5m0s"},
		    {"type": "Ready", "status": "Unknown", "reason": "Progressing", "message": "Running 'upgrade' action with timeout of 5m0s"}]}}`, SyncStatusUnknown, HealthStatusProgessing},
		{"Reconciling without a Ready condition yet", `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
		  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
		  "status": {"conditions": [{"type": "Reconciling", "status": "True", "reason": "Progressing"}]}}`, SyncStatusUnknown, HealthStatusProgessing},
		// A failed upgrade Flux retries failed: Ready False wins.
		{"HelmRelease retrying a failed upgrade", `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
		  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {},
		  "status": {"conditions": [
		    {"type": "Reconciling", "status": "True", "reason": "ProgressingWithRetry"},
		    {"type": "Ready", "status": "False", "reason": "UpgradeFailed"}]}}`, SyncStatusOutOfSync, HealthStatusDegraded},
		{"suspended while reconciling", `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
		  "metadata": {"name": "web", "namespace": "flux-system"}, "spec": {"suspend": true},
		  "status": {` + reconciling + `}}`, SyncStatusUnknown, HealthStatusSuspended},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			p, _ := fluxWith(t, tc.doc)
			app, err := p.GetApplication(context.Background(), "flux-system", "web", "")
			if err != nil {
				t.Fatal(err)
			}
			if app.SyncStatus != tc.sync || app.HealthStatus != tc.health {
				t.Errorf("sync %s, health %s; want %s, %s", app.SyncStatus, app.HealthStatus, tc.sync, tc.health)
			}
		})
	}
}

func TestArgoCD_Sync_RefusedWhileAnotherOperationRuns(t *testing.T) {
	t.Parallel()
	running := strings.Replace(shopApp(`{}`), `"status": {`, `"operation": {"sync": {"revision": "dddd"}, "initiatedBy": {"username": "maria"}}, "status": {`, 1)
	p, dc := argoWith(t, running)

	_, err := p.SyncApplication(context.Background(), "argocd", "shop", "", SyncOptions{Revision: "eeee", Prune: true})
	var refused *RefusedError
	if !errors.As(err, &refused) || refused.Reason != "Another operation is running on shop. Wait for it to finish, or stop it, and sync again." {
		t.Fatalf("err = %v, want Argo CD's refusal", err)
	}
	if sent := patches(t, dc); len(sent) != 0 {
		t.Errorf("patched %v into the running operation", sent)
	}
}

// multiShop is a multi-source Application: a chart, and a Git repository
// its values come from.
const multiShop = `{
  "apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
  "metadata": {"name": "shop", "namespace": "argocd"},
  "spec": {
    "sources": [
      {"repoURL": "https://charts.example.com", "chart": "shop", "targetRevision": "2.1.0", "helm": {"valueFiles": ["$values/shop/prod.yaml"]}},
      {"repoURL": "https://github.com/org/values", "path": "shop", "targetRevision": "main", "ref": "values"}
    ],
    "destination": {"server": "https://kubernetes.default.svc", "namespace": "shop"}
  },
  "status": {"sync": {"status": "Synced", "revisions": ["2.1.0", "4f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39"]}}
}`

func TestArgoCD_ParseApp_MultiSource(t *testing.T) {
	t.Parallel()
	p, _ := argoWith(t)
	app := p.parseArgoApp(fromJSON(t, multiShop))

	if app.RepoURL != "https://charts.example.com" || app.Chart != "shop" || app.TargetRef != "2.1.0" || app.SourceType != "helm" {
		t.Errorf("first source = %q %q %q %q, want the chart's", app.RepoURL, app.Chart, app.TargetRef, app.SourceType)
	}
	if app.Revision != "2.1.0" {
		t.Errorf("revision = %q, want the first source's", app.Revision)
	}
	want := []AppSource{
		{RepoURL: "https://charts.example.com", Chart: "shop", TargetRef: "2.1.0", SourceType: "helm", Revision: "2.1.0"},
		{RepoURL: "https://github.com/org/values", Path: "shop", TargetRef: "main", SourceType: "git", Ref: "values", Revision: "4f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39"},
	}
	if !reflect.DeepEqual(app.Sources, want) {
		t.Errorf("sources = %+v\nwant %+v", app.Sources, want)
	}

	single := p.parseArgoApp(fromJSON(t, shopApp(`{}`)))
	if single.Sources != nil || single.RepoURL != "https://github.com/org/shop" || single.Path != "deploy" {
		t.Errorf("single-source app = %+v, want its source and no list", single)
	}
}

func TestArgoCD_Rollback_RefusalNamesTheFirstSourcesTarget(t *testing.T) {
	t.Parallel()
	doc := strings.Replace(multiShop, `"destination":`, `"syncPolicy": {"automated": {}}, "source": {"repoURL": "https://ignored.example.com", "targetRevision": "old"}, "destination":`, 1)
	p, _ := argoWith(t, doc)
	_, err := p.RollbackApplication(context.Background(), "argocd", "shop", "", RollbackOptions{ID: 1})
	if err == nil || !strings.Contains(err.Error(), "straight back to 2.1.0") {
		t.Errorf("err = %v, want the first source's target, which Argo CD uses over spec.source", err)
	}
}

// helmReleaseV2 is a helm-controller v2 HelmRelease: no lastAppliedRevision,
// its releases in status.history, newest first, the latest one failed.
const helmReleaseV2 = `{
  "apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
  "metadata": {"name": "podinfo", "namespace": "apps"},
  "spec": {"chart": {"spec": {"chart": "podinfo", "version": "6.x", "sourceRef": {"kind": "HelmRepository", "name": "podinfo"}}}},
  "status": {
    "lastAttemptedRevision": "6.6.0",
    "history": [
      {"name": "podinfo", "namespace": "apps", "version": 4, "status": "failed", "chartName": "podinfo", "chartVersion": "6.6.0", "lastDeployed": "2026-10-11T09:00:00Z"},
      {"name": "podinfo", "namespace": "apps", "version": 3, "status": "deployed", "chartName": "podinfo", "chartVersion": "6.5.4", "lastDeployed": "2026-10-10T09:00:00Z"},
      {"name": "podinfo", "namespace": "apps", "version": 2, "status": "superseded", "chartName": "podinfo", "chartVersion": "6.5.3", "lastDeployed": "2026-10-08T09:00:00Z"}
    ],
    "conditions": [{"type": "Ready", "status": "False", "reason": "UpgradeFailed", "lastTransitionTime": "2026-10-11T09:01:00Z"}]
  }
}`

func TestFlux_HelmReleaseV2_RevisionAndHistoryFromStatusHistory(t *testing.T) {
	t.Parallel()
	p, _ := fluxWith(t, helmReleaseV2)

	app := p.parseFluxHelmRelease(fromJSON(t, helmReleaseV2))
	if app.Revision != "6.5.4" {
		t.Errorf("revision = %q, want 6.5.4, the release applied (6.6.0 failed)", app.Revision)
	}
	if want := time.Date(2026, 10, 10, 9, 0, 0, 0, time.UTC); app.LastSyncedAt == nil || !app.LastSyncedAt.Equal(want) {
		t.Errorf("lastSyncedAt = %v, want %v", app.LastSyncedAt, want)
	}

	history, err := p.GetSyncHistory(context.Background(), "apps", "podinfo", "")
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, e := range history {
		got = append(got, fmt.Sprintf("%d %s %s %s %s", e.ID, e.Revision, e.Message, e.Source, e.DeployedAt.Format(time.DateOnly)))
	}
	want := []string{
		"2 6.5.3 superseded podinfo 2026-10-08",
		"3 6.5.4 deployed podinfo 2026-10-10",
		"4 6.6.0 failed podinfo 2026-10-11",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("history = %q\nwant %q", got, want)
	}
}

func TestFlux_HelmReleaseV2_NeverAppliedFallsBackToLastAttempted(t *testing.T) {
	t.Parallel()
	doc := `{"apiVersion": "helm.toolkit.fluxcd.io/v2", "kind": "HelmRelease",
	  "metadata": {"name": "podinfo", "namespace": "apps"}, "spec": {},
	  "status": {"lastAttemptedRevision": "6.6.0",
	    "history": [{"version": 1, "status": "failed", "chartName": "podinfo", "chartVersion": "6.6.0", "lastDeployed": "2026-10-11T09:00:00Z"}]}}`
	p, _ := fluxWith(t, doc)

	app := p.parseFluxHelmRelease(fromJSON(t, doc))
	if app.Revision != "6.6.0" || app.LastSyncedAt != nil {
		t.Errorf("revision = %q, lastSyncedAt = %v; want the attempted revision and no sync", app.Revision, app.LastSyncedAt)
	}
	if v2beta1 := p.parseFluxHelmRelease(fromJSON(t, `{"apiVersion": "helm.toolkit.fluxcd.io/v2beta1", "kind": "HelmRelease",
	  "metadata": {"name": "podinfo", "namespace": "apps"}, "spec": {},
	  "status": {"lastAppliedRevision": "6.5.4", "lastAttemptedRevision": "6.6.0"}}`)); v2beta1.Revision != "6.5.4" {
		t.Errorf("v2beta1 revision = %q, want lastAppliedRevision", v2beta1.Revision)
	}
}
