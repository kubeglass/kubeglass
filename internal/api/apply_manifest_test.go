// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func TestReadManifest(t *testing.T) {
	t.Parallel()
	text := strings.Join([]string{
		"# leading comment", // 1
		"apiVersion: v1",    // 2
		"kind: ConfigMap",
		"metadata: {name: a}",
		"---", // 5
		"# only a comment",
		"--- # with a comment", // 7
		"apiVersion: v1",       // 8
		"kind: List",
		"items:",
		"  - {apiVersion: v1, kind: ConfigMap, metadata: {name: b}}",
		"  - {apiVersion: v1, kind: Secret, metadata: {name: c}}",
		"---", // 13
		`{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "d"}, "data": {"n": "1"}}`, // 14
		"---",
		"apiVersion: v1", // 16
		"kind: ConfigMap",
		"metadata:",
		"  name: e",
		" bad: indent",
		"---",
		"- just",
		"- a list",
		"---",
	}, "\n")
	objs := readManifest(text)
	type got struct {
		doc, line int
		item      int
		name, err string
	}
	var summary []got
	for _, o := range objs {
		g := got{doc: o.document, line: o.line, item: -1, err: o.err}
		if o.item != nil {
			g.item = *o.item
		}
		if o.obj != nil {
			g.name = o.obj.GetName()
		}
		if o.errLine > 0 {
			g.line = o.errLine
		}
		summary = append(summary, g)
	}
	want := []got{
		{doc: 0, line: 2, item: -1, name: "a"},
		{doc: 1, line: 8, item: 0, name: "b"},
		{doc: 1, line: 8, item: 1, name: "c"},
		{doc: 2, line: 14, item: -1, name: "d"},
	}
	if len(summary) != 6 {
		t.Fatalf("got %d objects, want 6: %+v", len(summary), summary)
	}
	for i, w := range want {
		if summary[i] != w {
			t.Errorf("object %d = %+v, want %+v", i, summary[i], w)
		}
	}
	// The parser places this error on the mapping the bad line breaks.
	if s := summary[4]; s.doc != 3 || s.line != 19 || !strings.HasPrefix(s.err, "line 19: ") {
		t.Errorf("YAML error = %+v, want document 3 with the error on line 19", s)
	}
	if s := summary[5]; s.doc != 4 || !strings.Contains(s.err, "not an object") {
		t.Errorf("list document = %+v, want an error", s)
	}
	// JSON numbers stay integers, as the API server expects.
	if n, _, _ := unstructured.NestedString(objs[3].obj.Object, "data", "n"); n != "1" {
		t.Errorf("data.n = %q", n)
	}
	if len(readManifest("# nothing\n---\n\n")) != 0 {
		t.Error("a manifest of comments should hold no objects")
	}
}

// applyFake answers Server-Side Apply like the API server, roughly: an
// apply creates the object or merges its top-level fields into the live
// one, and a dry run returns the result without storing it.
type applyFake struct {
	dyn  *fakedynamic.FakeDynamicClient
	mu   sync.Mutex
	fail map[string]error
	// calls are "<resource> <namespace>/<name>", in order.
	calls   []string
	options []metav1.PatchOptions
	patches [][]byte
}

func newApplyFake(t *testing.T, objs ...runtime.Object) (*applyFake, http.Handler) {
	t.Helper()
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	f := &applyFake{
		dyn: fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme, map[schema.GroupVersionResource]string{
			{Version: "v1", Resource: "configmaps"}: "ConfigMapList",
		}, objs...),
		fail: map[string]error{},
	}
	f.dyn.PrependReactor("patch", "*", func(action k8stesting.Action) (bool, runtime.Object, error) {
		pa := action.(k8stesting.PatchActionImpl)
		if pa.PatchType != types.ApplyPatchType {
			return false, nil, nil
		}
		f.mu.Lock()
		f.calls = append(f.calls, pa.Resource.Resource+" "+pa.Namespace+"/"+pa.Name)
		f.options = append(f.options, pa.PatchOptions)
		f.patches = append(f.patches, pa.Patch)
		err := f.fail[pa.Name]
		f.mu.Unlock()
		if err != nil {
			return true, nil, err
		}
		applied := &unstructured.Unstructured{}
		if err := json.Unmarshal(pa.Patch, &applied.Object); err != nil {
			return true, nil, err
		}
		tracker := f.dyn.Tracker()
		result := applied
		live, getErr := tracker.Get(pa.Resource, pa.Namespace, pa.Name)
		if getErr == nil {
			// As the dynamic client returns it.
			merged := &unstructured.Unstructured{}
			if err := scheme.Convert(live, merged, nil); err != nil {
				return true, nil, err
			}
			for k, v := range applied.Object {
				if k != "metadata" {
					merged.Object[k] = v
				}
			}
			if labels := applied.GetLabels(); labels != nil {
				merged.SetLabels(labels)
			}
			result = merged
		}
		if applied.GetKind() == "CustomResourceDefinition" {
			_ = unstructured.SetNestedSlice(result.Object, []any{map[string]any{"type": "Established", "status": "True"}}, "status", "conditions")
		}
		if len(pa.PatchOptions.DryRun) == 0 {
			if getErr == nil {
				err = tracker.Update(pa.Resource, result, pa.Namespace)
			} else {
				err = tracker.Create(pa.Resource, result, pa.Namespace)
			}
		}
		return true, result, err
	})

	h := &Handler{
		kubeManager:      k8s.NewTestKubeManager(fake.NewSimpleClientset(), f.dyn),
		config:           testConfig(),
		logger:           zerolog.Nop(),
		rbacCacheEntries: make(map[string]*rbacCacheEntry),
		stopCh:           make(chan struct{}),
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	return f, mux
}

func (f *applyFake) stored(t *testing.T, gvr schema.GroupVersionResource, namespace, name string) bool {
	t.Helper()
	_, err := f.dyn.Tracker().Get(gvr, namespace, name)
	return err == nil
}

func applyManifest(t *testing.T, router http.Handler, query, namespace, manifest string) (int, ApplyResponse) {
	t.Helper()
	body, _ := json.Marshal(ApplyResourceRequest{YAML: manifest, Namespace: namespace})
	rec := apiPost(t, router, "/api/v1/apply"+query, string(body))
	var out struct {
		Error string        `json:"error"`
		Data  ApplyResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
	return rec.Code, out.Data
}

func actions(resp ApplyResponse) []string {
	out := make([]string, len(resp.Results))
	for i, r := range resp.Results {
		out[i] = r.Action
	}
	return out
}

const widgetCRD = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.example.com
spec:
  group: example.com
  scope: Namespaced
  names: {plural: widgets, singular: widget, kind: Widget}
  versions:
    - name: v1
      served: true
      storage: true
      schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}
`

func TestApplyManifest_Order(t *testing.T) {
	t.Parallel()
	f, router := newApplyFake(t)
	manifest := strings.Join([]string{
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: settings, namespace: shop}\ndata: {a: '1'}",
		"apiVersion: example.com/v1\nkind: Widget\nmetadata: {name: blue}\nspec: {size: 3}",
		widgetCRD,
		"apiVersion: v1\nkind: Namespace\nmetadata: {name: shop}",
		"apiVersion: v1\nkind: Service\nmetadata: {name: web}\nspec: {ports: [{port: 80}]}",
	}, "\n---\n")

	code, resp := applyManifest(t, router, "", "team-a", manifest)
	if code != http.StatusOK || resp.Failed != 0 {
		t.Fatalf("status %d, results %+v", code, resp.Results)
	}
	wantCalls := []string{
		"namespaces /shop",
		"customresourcedefinitions /widgets.example.com",
		"configmaps shop/settings",
		"widgets team-a/blue",
		"services team-a/web",
	}
	if strings.Join(f.calls, "\n") != strings.Join(wantCalls, "\n") {
		t.Errorf("apply order:\n%s\nwant:\n%s", strings.Join(f.calls, "\n"), strings.Join(wantCalls, "\n"))
	}
	// Results stay in the manifest's order.
	var kinds []string
	for _, r := range resp.Results {
		kinds = append(kinds, r.Kind)
	}
	if got := strings.Join(kinds, ","); got != "ConfigMap,Widget,CustomResourceDefinition,Namespace,Service" {
		t.Errorf("result order = %s", got)
	}
	if got := strings.Join(actions(resp), ","); got != "created,created,created,created,created" {
		t.Errorf("actions = %s", got)
	}
	svc := resp.Results[4]
	if svc.Namespace != "team-a" || !svc.NamespaceDefaulted {
		t.Errorf("Service without a namespace = %+v, want team-a, defaulted", svc)
	}
	if r := resp.Results[0]; r.NamespaceDefaulted || r.Namespace != "shop" {
		t.Errorf("ConfigMap with a namespace = %+v", r)
	}
	if r := resp.Results[3]; r.Namespace != "" || r.NamespaceDefaulted {
		t.Errorf("Namespace object got namespace %q", r.Namespace)
	}
	for _, o := range f.options {
		if o.FieldManager != "kubeglass" || o.FieldValidation != metav1.FieldValidationStrict || len(o.DryRun) != 0 || o.Force == nil || *o.Force {
			t.Errorf("patch options = %+v", o)
		}
	}
	if !f.stored(t, schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}, "team-a", "blue") {
		t.Error("the Widget was not stored")
	}
}

func TestApplyManifest_PartialFailure(t *testing.T) {
	t.Parallel()
	f, router := newApplyFake(t)
	f.fail["bad"] = apierrors.NewInvalid(schema.GroupKind{Kind: "ConfigMap"}, "bad", nil)
	manifest := strings.Join([]string{
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: one}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: bad}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: broken\n bad: indent",
		"kind: ConfigMap\nmetadata: {name: no-version}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: two}",
	}, "\n---\n")

	code, resp := applyManifest(t, router, "", "", manifest)
	if code != http.StatusOK {
		t.Fatalf("status %d, want 200 when some objects were applied", code)
	}
	if got := strings.Join(actions(resp), ","); got != "created,error,error,error,created" || resp.Failed != 3 {
		t.Fatalf("actions = %s, failed = %d", got, resp.Failed)
	}
	if r := resp.Results[1]; r.Reason != string(metav1.StatusReasonInvalid) || !strings.Contains(r.Message, `ConfigMap "bad" is invalid`) {
		t.Errorf("API error = %+v, want the API server's message", r)
	}
	if r := resp.Results[2]; r.Line != 12 || !strings.HasPrefix(r.Message, "line 12: ") {
		t.Errorf("YAML error = %+v, want line 12", r)
	}
	if r := resp.Results[3]; r.Message != "apiVersion and kind are required" {
		t.Errorf("missing apiVersion = %+v", r)
	}
	if !f.stored(t, schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, "default", "two") {
		t.Error("the object after the failures was not applied")
	}

	// Nothing applied: 422, with the results.
	body, _ := json.Marshal(ApplyResourceRequest{YAML: "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: bad}"})
	rec := apiPost(t, router, "/api/v1/apply", string(body))
	var failed struct {
		Error   string        `json:"error"`
		Message string        `json:"message"`
		Data    ApplyResponse `json:"data"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &failed)
	if rec.Code != http.StatusUnprocessableEntity || failed.Error != "apply_failed" || !strings.Contains(failed.Message, "is invalid") || len(failed.Data.Results) != 1 {
		t.Errorf("all failed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestApplyManifest_DryRun(t *testing.T) {
	t.Parallel()
	existing := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "settings", Namespace: "default", ResourceVersion: "7"}, Data: map[string]string{"a": "1"}}
	same := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "same", Namespace: "default"}, Data: map[string]string{"k": "v"}}
	f, router := newApplyFake(t, existing, same)
	manifest := strings.Join([]string{
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: settings}\ndata: {a: '2'}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: same}\ndata: {k: v}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: fresh}",
		"apiVersion: v1\nkind: Namespace\nmetadata: {name: new-ns}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: inside, namespace: new-ns}",
		widgetCRD,
		"apiVersion: example.com/v1\nkind: Widget\nmetadata: {name: blue}",
	}, "\n---\n")

	code, resp := applyManifest(t, router, "?dryRun=true", "", manifest)
	if code != http.StatusOK || !resp.DryRun {
		t.Fatalf("status %d, dryRun %v", code, resp.DryRun)
	}
	if got := strings.Join(actions(resp), ","); got != "configured,unchanged,created,created,skipped,created,skipped" {
		t.Fatalf("actions = %s", got)
	}
	settings := resp.Results[0]
	if settings.Before["data"].(map[string]any)["a"] != "1" || settings.After["data"].(map[string]any)["a"] != "2" {
		t.Errorf("before/after = %v / %v", settings.Before["data"], settings.After["data"])
	}
	if resp.Results[1].Before != nil || resp.Results[2].After != nil {
		t.Error("only objects that would change carry before and after")
	}
	if !strings.Contains(resp.Results[4].Message, `namespace "new-ns" is created by this manifest`) ||
		!strings.Contains(resp.Results[6].Message, `CustomResourceDefinition "widgets.example.com"`) {
		t.Errorf("skip messages: %q, %q", resp.Results[4].Message, resp.Results[6].Message)
	}
	for _, o := range f.options {
		if len(o.DryRun) != 1 || o.DryRun[0] != metav1.DryRunAll {
			t.Errorf("patch without dry run: %+v", o)
		}
	}
	if f.stored(t, schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, "default", "fresh") {
		t.Error("a dry run stored an object")
	}
}

func TestApplyManifest_Secrets(t *testing.T) {
	t.Parallel()
	secret := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "creds", Namespace: "default"}, Data: map[string][]byte{"password": []byte("hunter2")}}
	f, router := newApplyFake(t, secret)
	// The value as KubeGlass shows it: the live one is kept.
	manifest := "apiVersion: v1\nkind: Secret\nmetadata: {name: creds, labels: {team: a}}\ndata: {password: REDACTED}"
	code, resp := applyManifest(t, router, "?dryRun=true", "", manifest)
	if code != http.StatusOK || resp.Results[0].Action != applyConfigured {
		t.Fatalf("status %d, %+v", code, resp.Results)
	}
	for _, o := range []map[string]any{resp.Results[0].Before, resp.Results[0].After} {
		if v := o["data"].(map[string]any)["password"]; v != "REDACTED" {
			t.Errorf("Secret value in the response: %v", v)
		}
	}
	f.mu.Lock()
	var sent struct {
		Data map[string]string `json:"data"`
	}
	_ = json.Unmarshal(f.patches[0], &sent)
	f.mu.Unlock()
	if sent.Data["password"] != "aHVudGVyMg==" {
		t.Errorf("sent password %q, want the live value", sent.Data["password"])
	}

	// A REDACTED value for a key the Secret doesn't have is refused.
	code, resp = applyManifest(t, router, "", "", "apiVersion: v1\nkind: Secret\nmetadata: {name: other}\ndata: {token: REDACTED}")
	if code != http.StatusUnprocessableEntity || !strings.Contains(resp.Results[0].Message, `"token" is still REDACTED`) {
		t.Errorf("status %d, %+v", code, resp.Results)
	}
}

// A Secret value that is the hash a Helm release's manifest shows in its
// place, copied from there, is refused as a REDACTED one is: applying it
// would write the hash as the value. The message says how to save a
// value that has that form.
func TestSecretValueHashIsRefused(t *testing.T) {
	t.Parallel()
	secret := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"}, Data: map[string][]byte{"password": []byte("hunter2")}}
	hashed := "apiVersion: v1\nkind: Secret\nmetadata: {name: db, namespace: default}\nstringData: {password: 'sha256:0c6e7b1f0a42'}\n"

	f, router := newApplyFake(t, secret)
	code, resp := applyManifest(t, router, "", "", hashed)
	const want = `The value of "password" has the form of the hash KubeGlass shows in place of a Secret value, as in a Helm release's manifest ` +
		`(sha256: and 12 hex digits), so it isn't saved. Enter the value. If that is the value, give it base64-encoded under data, which isn't checked.`
	if code != http.StatusUnprocessableEntity || resp.Results[0].Message != want {
		t.Errorf("apply: status %d, %+v", code, resp.Results)
	}
	f.mu.Lock()
	if len(f.patches) != 0 {
		t.Errorf("apply sent %s", f.patches[0])
	}
	f.mu.Unlock()

	h, api := testAPIRouter(t, secret)
	body, _ := json.Marshal(map[string]string{"yaml": hashed})
	rec := apiPut(t, api, "/api/v1/namespaces/default/secrets/db/yaml", string(body))
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), `\"password\" has the form of the hash`) {
		t.Errorf("save: %d %s", rec.Code, rec.Body.String())
	}
	base := decodeObject(t, apiGet(t, api, "/api/v1/namespaces/default/secrets/db").Body.Bytes())
	edited := runtime.DeepCopyJSON(base)
	edited["stringData"] = map[string]any{"password": "sha256:0c6e7b1f0a42"}
	rec = apiPut(t, api, "/api/v1/namespaces/default/secrets/db/yaml", editBody(t, base, edited, nil))
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), `\"password\" has the form of the hash`) {
		t.Errorf("edit: %d %s", rec.Code, rec.Body.String())
	}
	if data := secretData(t, h, "db"); data["password"] != "aHVudGVyMg==" {
		t.Errorf("password = %v, want it kept", data["password"])
	}
}

func TestApplyManifest_ConflictAndForce(t *testing.T) {
	t.Parallel()
	f, router := newApplyFake(t)
	f.fail["web"] = &apierrors.StatusError{ErrStatus: metav1.Status{
		Status: metav1.StatusFailure, Code: http.StatusConflict, Reason: metav1.StatusReasonConflict,
		Message: `Apply failed with 1 conflict: conflict with "helm" using apps/v1: .spec.replicas`,
		Details: &metav1.StatusDetails{Causes: []metav1.StatusCause{{Type: metav1.CauseTypeFieldManagerConflict, Field: ".spec.replicas"}}},
	}}
	manifest := "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec: {replicas: 2}"
	_, resp := applyManifest(t, router, "", "", manifest)
	if r := resp.Results[0]; !r.Conflict || r.Reason != "Conflict" || !strings.Contains(r.Message, `conflict with "helm"`) {
		t.Errorf("conflict result = %+v", r)
	}
	delete(f.fail, "web")
	_, resp = applyManifest(t, router, "?force=true", "", manifest)
	f.mu.Lock()
	defer f.mu.Unlock()
	if last := f.options[len(f.options)-1]; resp.Results[0].Action != applyCreated || last.Force == nil || !*last.Force {
		t.Errorf("force: %+v, options %+v", resp.Results[0], last)
	}
}

func TestApplyManifest_BadRequests(t *testing.T) {
	t.Parallel()
	_, router := newApplyFake(t)
	for name, tc := range map[string]struct {
		body string
		want int
	}{
		"not json":      {`not json`, http.StatusBadRequest},
		"empty":         {`{"yaml":"  "}`, http.StatusBadRequest},
		"comments only": {`{"yaml":"# nothing\n---\n"}`, http.StatusBadRequest},
		"bad namespace": {`{"yaml":"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}","namespace":"Not_Valid"}`, http.StatusBadRequest},
		"bad name":      {`{"yaml":"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: ../x}"}`, http.StatusUnprocessableEntity},
	} {
		if rec := apiPost(t, router, "/api/v1/apply", tc.body); rec.Code != tc.want {
			t.Errorf("%s: status %d, want %d: %s", name, rec.Code, tc.want, rec.Body.String())
		}
	}
}

// A copy of an object (kubectl get -o yaml, renamed) creates a new one: what
// the API server set on the original would fail the create.
func TestApplyManifest_CopyOfAnotherObject(t *testing.T) {
	t.Parallel()
	existing := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "u-1", ResourceVersion: "7"}}
	f, router := newApplyFake(t, existing)
	meta := "  namespace: default\n  uid: u-1\n  resourceVersion: \"7\"\n  creationTimestamp: \"2026-01-01T00:00:00Z\"\n  generation: 1\n"
	manifest := "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web-copy\n" + meta + "---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web\n" + meta

	_, resp := applyManifest(t, router, "", "", manifest)
	if got := strings.Join(actions(resp), ","); got != "created,unchanged" {
		t.Fatalf("actions = %s", got)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	// Objects of one kind go together, in no set order: by name.
	sent := map[string]map[string]any{}
	for _, p := range f.patches {
		var o struct {
			Metadata map[string]any `json:"metadata"`
		}
		_ = json.Unmarshal(p, &o)
		name, _ := o.Metadata["name"].(string)
		sent[name] = o.Metadata
	}
	for _, k := range []string{"uid", "resourceVersion", "creationTimestamp", "generation"} {
		if _, ok := sent["web-copy"][k]; ok {
			t.Errorf("the copy was sent with metadata.%s", k)
		}
	}
	// The object that exists keeps them: a stale resourceVersion is a conflict, as with kubectl.
	if sent["web"]["resourceVersion"] != "7" || sent["web"]["uid"] != "u-1" {
		t.Errorf("the existing object lost its uid or resourceVersion: %v", sent["web"])
	}
}
