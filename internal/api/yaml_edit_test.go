// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	utiljson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/yaml"
)

var deploymentsGVR = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}

func editDeployment() *appsv1.Deployment {
	return &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", ResourceVersion: "10", Labels: map[string]string{"app": "web"}},
		Spec: appsv1.DeploymentSpec{
			Replicas: ptr.To[int32](3),
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}},
				Spec: corev1.PodSpec{Containers: []corev1.Container{
					{Name: "web", Image: "nginx:1.26", Env: []corev1.EnvVar{{Name: "MODE", Value: "a"}}},
					{Name: "sidecar", Image: "busybox:1.36"},
				}},
			},
		},
		Status: appsv1.DeploymentStatus{ObservedGeneration: 1, Replicas: 3},
	}
}

func toMap(t *testing.T, obj any) map[string]any {
	t.Helper()
	m, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func toYAML(t *testing.T, obj map[string]any) string {
	t.Helper()
	b, err := yaml.Marshal(obj)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func containersOf(m map[string]any) []any {
	c, _, _ := unstructured.NestedSlice(m, "spec", "template", "spec", "containers")
	return c
}

func setImage(m map[string]any, container, image string) {
	c := containersOf(m)
	for _, x := range c {
		if x.(map[string]any)["name"] == container {
			x.(map[string]any)["image"] = image
		}
	}
	_ = unstructured.SetNestedSlice(m, c, "spec", "template", "spec", "containers")
}

func imageOf(m map[string]any, container string) any {
	for _, x := range containersOf(m) {
		if x.(map[string]any)["name"] == container {
			return x.(map[string]any)["image"]
		}
	}
	return nil
}

// The patch for a changed image holds that container and nothing the
// server set, so a status write in between can't make it fail.
func TestEditPatch_SendsOnlyWhatChanged(t *testing.T) {
	t.Parallel()
	base := toMap(t, editDeployment())
	edited := runtime.DeepCopyJSON(base)
	setImage(edited, "web", "nginx:1.27")

	patch, pt, smp, err := editPatch(base, edited, patchSchema(appsv1.SchemeGroupVersion.WithKind("Deployment")))
	if err != nil {
		t.Fatal(err)
	}
	if pt != types.StrategicMergePatchType || smp == nil {
		t.Fatalf("patch type = %s, want a strategic merge patch for a Deployment", pt)
	}
	s := string(patch)
	for _, want := range []string{`"image":"nginx:1.27"`, `"name":"web"`} {
		if !strings.Contains(s, want) {
			t.Errorf("patch %s lacks %s", s, want)
		}
	}
	for _, unwanted := range []string{"resourceVersion", "replicas", "busybox", "status", "MODE"} {
		if strings.Contains(s, unwanted) {
			t.Errorf("patch %s has %q, which the edit didn't change", s, unwanted)
		}
	}

	// A custom resource takes a JSON merge patch.
	crBase := map[string]any{"apiVersion": "example.com/v1", "kind": "Widget", "metadata": map[string]any{"name": "w", "resourceVersion": "4"}, "spec": map[string]any{"size": int64(1), "color": "red"}}
	crEdited := runtime.DeepCopyJSON(crBase)
	crEdited["spec"].(map[string]any)["size"] = int64(2)
	patch, pt, _, err = editPatch(crBase, crEdited, patchSchema(schema.GroupVersionKind{Group: "example.com", Version: "v1", Kind: "Widget"}))
	if err != nil {
		t.Fatal(err)
	}
	if pt != types.MergePatchType || string(patch) != `{"spec":{"size":2}}` {
		t.Errorf("custom resource patch = %s %s, want a merge patch of spec.size", pt, patch)
	}
	if !emptyPatch([]byte(" {} ")) || emptyPatch(patch) {
		t.Error("emptyPatch is wrong")
	}
}

func TestEditConflicts(t *testing.T) {
	t.Parallel()
	schema := patchSchema(appsv1.SchemeGroupVersion.WithKind("Deployment"))
	base := toMap(t, editDeployment())

	t.Run("status and resourceVersion don't collide", func(t *testing.T) {
		edited := runtime.DeepCopyJSON(base)
		setImage(edited, "web", "nginx:1.27")
		live := runtime.DeepCopyJSON(base)
		live["status"].(map[string]any)["replicas"] = int64(4)
		live["metadata"].(map[string]any)["resourceVersion"] = "11"
		if _, fields := editConflicts(base, edited, live, schema); len(fields) != 0 {
			t.Errorf("fields = %v, want none", fields)
		}
	})

	t.Run("another container's change doesn't collide", func(t *testing.T) {
		edited := runtime.DeepCopyJSON(base)
		setImage(edited, "web", "nginx:1.27")
		live := runtime.DeepCopyJSON(base)
		setImage(live, "sidecar", "busybox:1.37")
		if _, fields := editConflicts(base, edited, live, schema); len(fields) != 0 {
			t.Errorf("fields = %v, want none", fields)
		}
	})

	t.Run("the same field changed both ways collides", func(t *testing.T) {
		edited := runtime.DeepCopyJSON(base)
		_ = unstructured.SetNestedField(edited, int64(5), "spec", "replicas")
		setImage(edited, "web", "nginx:1.27")
		live := runtime.DeepCopyJSON(base)
		_ = unstructured.SetNestedField(live, int64(4), "spec", "replicas")
		_, fields := editConflicts(base, edited, live, schema)
		if !slices.Equal(fields, []string{"spec.replicas"}) {
			t.Errorf("fields = %v, want [spec.replicas]", fields)
		}
		// Both setting the same value is no conflict.
		_ = unstructured.SetNestedField(live, int64(5), "spec", "replicas")
		if _, fields := editConflicts(base, edited, live, schema); len(fields) != 0 {
			t.Errorf("fields = %v, want none for the same value", fields)
		}
	})

	t.Run("a removed container the edit changed collides", func(t *testing.T) {
		edited := runtime.DeepCopyJSON(base)
		setImage(edited, "sidecar", "busybox:1.37")
		live := runtime.DeepCopyJSON(base)
		_ = unstructured.SetNestedSlice(live, containersOf(live)[:1], "spec", "template", "spec", "containers")
		_, fields := editConflicts(base, edited, live, schema)
		if !slices.Equal(fields, []string{"spec.template.spec.containers[name=sidecar]"}) {
			t.Errorf("fields = %v, want the sidecar container", fields)
		}
	})

	t.Run("labels with dots read as people write them", func(t *testing.T) {
		edited := runtime.DeepCopyJSON(base)
		edited["metadata"].(map[string]any)["labels"].(map[string]any)["app.kubernetes.io/name"] = "a"
		live := runtime.DeepCopyJSON(base)
		live["metadata"].(map[string]any)["labels"].(map[string]any)["app.kubernetes.io/name"] = "b"
		_, fields := editConflicts(base, edited, live, schema)
		if !slices.Equal(fields, []string{`metadata.labels["app.kubernetes.io/name"]`}) {
			t.Errorf("fields = %v", fields)
		}
	})
}

// Moving an edit onto the current version keeps the user's other changes
// and the current values where both changed.
func TestRebaseEdit(t *testing.T) {
	t.Parallel()
	schema := patchSchema(appsv1.SchemeGroupVersion.WithKind("Deployment"))
	base := toMap(t, editDeployment())
	edited := runtime.DeepCopyJSON(base)
	_ = unstructured.SetNestedField(edited, int64(5), "spec", "replicas")
	setImage(edited, "web", "nginx:1.27")
	live := runtime.DeepCopyJSON(base)
	_ = unstructured.SetNestedField(live, int64(4), "spec", "replicas")
	setImage(live, "sidecar", "busybox:1.37")

	colliding, _ := editConflicts(base, edited, live, schema)
	rebased, _, err := rebaseEdit(base, edited, live, colliding, schema)
	if err != nil {
		t.Fatal(err)
	}
	if r, _, _ := unstructured.NestedInt64(rebased, "spec", "replicas"); r != 4 {
		t.Errorf("replicas = %d, want the current 4", r)
	}
	if imageOf(rebased, "web") != "nginx:1.27" || imageOf(rebased, "sidecar") != "busybox:1.37" {
		t.Errorf("images = %v, %v; want the edit's web image and the current sidecar image", imageOf(rebased, "web"), imageOf(rebased, "sidecar"))
	}

	// An edit that removed a container someone changed puts it back.
	edited = runtime.DeepCopyJSON(base)
	_ = unstructured.SetNestedSlice(edited, containersOf(edited)[:1], "spec", "template", "spec", "containers")
	_ = unstructured.SetNestedField(edited, int64(5), "spec", "replicas")
	live = runtime.DeepCopyJSON(base)
	setImage(live, "sidecar", "busybox:1.37")
	colliding, fields := editConflicts(base, edited, live, schema)
	if !slices.Equal(fields, []string{"spec.template.spec.containers[name=sidecar]"}) {
		t.Fatalf("fields = %v", fields)
	}
	rebased, _, err = rebaseEdit(base, edited, live, colliding, schema)
	if err != nil {
		t.Fatal(err)
	}
	if imageOf(rebased, "sidecar") != "busybox:1.37" {
		t.Errorf("sidecar image = %v, want the current one kept", imageOf(rebased, "sidecar"))
	}
	if r, _, _ := unstructured.NestedInt64(rebased, "spec", "replicas"); r != 5 {
		t.Errorf("replicas = %d, want the edit's 5", r)
	}
}

// patches records the patches the fake dynamic client receives.
func patches(t *testing.T, h *Handler) *[]k8stesting.PatchAction {
	t.Helper()
	fake, ok := h.kubeManager.DynamicClient().(*fakedynamic.FakeDynamicClient)
	if !ok {
		t.Fatal("not a fake dynamic client")
	}
	var got []k8stesting.PatchAction
	// The fake can't merge a strategic merge patch into an unstructured
	// object, so this does, as the API server would; a dry run saves nothing.
	fake.PrependReactor("patch", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		p := a.(k8stesting.PatchActionImpl)
		got = append(got, p)
		if p.GetPatchType() != types.StrategicMergePatchType {
			return false, nil, nil
		}
		cur, err := fake.Tracker().Get(p.GetResource(), p.GetNamespace(), p.GetName())
		if err != nil {
			return true, nil, err
		}
		kinds, _, err := clientgoscheme.Scheme.ObjectKinds(cur)
		if err != nil {
			return true, nil, err
		}
		typed, err := clientgoscheme.Scheme.New(kinds[0])
		if err != nil {
			return true, nil, err
		}
		curMap, err := runtime.DefaultUnstructuredConverter.ToUnstructured(cur)
		if err != nil {
			return true, nil, err
		}
		curMap["apiVersion"], curMap["kind"] = kinds[0].GroupVersion().String(), kinds[0].Kind
		before, _ := json.Marshal(curMap)
		after, err := strategicpatch.StrategicMergePatch(before, p.GetPatch(), typed)
		if err != nil {
			return true, nil, err
		}
		out := &unstructured.Unstructured{}
		if err := out.UnmarshalJSON(after); err != nil {
			return true, nil, err
		}
		if len(p.PatchOptions.DryRun) == 0 {
			if err := fake.Tracker().Update(p.GetResource(), out, p.GetNamespace()); err != nil {
				return true, nil, err
			}
		}
		return true, out, nil
	})
	return &got
}

func editBody(t *testing.T, base, edited, extra map[string]any) string {
	t.Helper()
	body := map[string]any{"yaml": toYAML(t, edited), "base": toYAML(t, base)}
	for k, v := range extra {
		body[k] = v
	}
	return mustJSON(t, body)
}

// A controller writing status between load and save doesn't fail the edit:
// it is a patch of the user's change.
func TestApplyYAMLEdit_PatchesDuringStatusWrites(t *testing.T) {
	t.Parallel()
	d := editDeployment()
	h, router := testAPIRouter(t, d)
	got := patches(t, h)

	rec := apiGet(t, router, "/api/v1/namespaces/shop/deployments/web?group=apps")
	requireStatus(t, rec, http.StatusOK)
	base := decodeObject(t, rec.Body.Bytes())
	edited := runtime.DeepCopyJSON(base)
	setImage(edited, "web", "nginx:1.27")

	// The deployment controller writes status meanwhile.
	client := h.kubeManager.DynamicClient().Resource(deploymentsGVR).Namespace("shop")
	live, err := client.Get(context.Background(), "web", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_ = unstructured.SetNestedField(live.Object, int64(2), "status", "observedGeneration")
	if _, err := client.Update(context.Background(), live, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}

	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps&dryRun=true", editBody(t, base, edited, nil))
	requireStatus(t, rec, http.StatusOK)
	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps", editBody(t, base, edited, nil))
	requireStatus(t, rec, http.StatusOK)

	if len(*got) != 2 {
		t.Fatalf("patches = %d, want a dry run and the save", len(*got))
	}
	for i, p := range *got {
		if p.GetPatchType() != types.StrategicMergePatchType {
			t.Errorf("patch %d type = %s, want strategic merge", i, p.GetPatchType())
		}
		if s := string(p.GetPatch()); strings.Contains(s, "resourceVersion") || !strings.Contains(s, "nginx:1.27") {
			t.Errorf("patch %d = %s, want the image without a resourceVersion", i, s)
		}
	}
	if dry := (*got)[0].(k8stesting.PatchActionImpl); len(dry.PatchOptions.DryRun) == 0 || len((*got)[1].(k8stesting.PatchActionImpl).PatchOptions.DryRun) != 0 {
		t.Error("the first patch isn't a dry run, or the second is")
	}
	saved, err := client.Get(context.Background(), "web", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if imageOf(saved.Object, "web") != "nginx:1.27" || imageOf(saved.Object, "sidecar") != "busybox:1.36" {
		t.Errorf("saved images = %v, %v", imageOf(saved.Object, "web"), imageOf(saved.Object, "sidecar"))
	}
}

// A field the user changed that someone else changed too is named, with the
// current version and the user's other changes moved onto it; nothing is
// saved until the user picks. Overwrite saves the user's values.
func TestApplyYAMLEdit_Conflict(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, editDeployment())
	got := patches(t, h)

	rec := apiGet(t, router, "/api/v1/namespaces/shop/deployments/web?group=apps")
	base := decodeObject(t, rec.Body.Bytes())
	edited := runtime.DeepCopyJSON(base)
	_ = unstructured.SetNestedField(edited, int64(5), "spec", "replicas")
	setImage(edited, "web", "nginx:1.27")

	client := h.kubeManager.DynamicClient().Resource(deploymentsGVR).Namespace("shop")
	live, _ := client.Get(context.Background(), "web", metav1.GetOptions{})
	_ = unstructured.SetNestedField(live.Object, int64(4), "spec", "replicas")
	if _, err := client.Update(context.Background(), live, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}

	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps", editBody(t, base, edited, nil))
	requireStatus(t, rec, http.StatusConflict)
	var conflict struct {
		Error   string         `json:"error"`
		Message string         `json:"message"`
		Fields  []string       `json:"fields"`
		Live    map[string]any `json:"live"`
		Rebased map[string]any `json:"rebased"`
	}
	if err := utiljson.Unmarshal(rec.Body.Bytes(), &conflict); err != nil {
		t.Fatal(err)
	}
	if conflict.Error != ErrCodeEditConflict || !slices.Equal(conflict.Fields, []string{"spec.replicas"}) {
		t.Fatalf("conflict = %s %v, want edit_conflict on spec.replicas", conflict.Error, conflict.Fields)
	}
	if conflict.Message != "web changed since you opened it: spec.replicas" {
		t.Errorf("message = %q", conflict.Message)
	}
	if r, _, _ := unstructured.NestedInt64(conflict.Rebased, "spec", "replicas"); r != 4 || imageOf(conflict.Rebased, "web") != "nginx:1.27" {
		t.Errorf("rebased = replicas %d image %v, want 4 and the edit's image", r, imageOf(conflict.Rebased, "web"))
	}
	if _, has := conflict.Live["metadata"].(map[string]any)["managedFields"]; has {
		t.Error("live has managedFields")
	}
	if len(*got) != 0 {
		t.Fatalf("a conflict sent %d patches", len(*got))
	}

	// Asked for, the same answer comes without a conflict.
	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps", editBody(t, base, edited, map[string]any{"rebase": true}))
	requireStatus(t, rec, http.StatusOK)
	var rebase struct {
		Data EditRebase `json:"data"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &rebase)
	if !slices.Equal(rebase.Data.Fields, []string{"spec.replicas"}) || rebase.Data.Rebased == nil {
		t.Errorf("rebase = %+v", rebase.Data)
	}

	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps", editBody(t, base, edited, map[string]any{"overwrite": true}))
	requireStatus(t, rec, http.StatusOK)
	saved, _ := client.Get(context.Background(), "web", metav1.GetOptions{})
	if r, _, _ := unstructured.NestedInt64(saved.Object, "spec", "replicas"); r != 5 {
		t.Errorf("replicas after overwrite = %d, want 5", r)
	}
}

// A patch leaves the Secret values the user didn't touch out, and sends
// the one they changed.
func TestApplyYAMLEdit_SecretValues(t *testing.T) {
	t.Parallel()
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"},
		Data:       map[string][]byte{"password": []byte("hunter2"), "user": []byte("app")},
	}
	h, router := testAPIRouter(t, secret)
	got := patches(t, h)

	rec := apiGet(t, router, "/api/v1/namespaces/default/secrets/db")
	base := decodeObject(t, rec.Body.Bytes())
	edited := runtime.DeepCopyJSON(base)
	edited["data"].(map[string]any)["user"] = "YWRtaW4=" // admin
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml", editBody(t, base, edited, nil))
	requireStatus(t, rec, http.StatusOK)
	if len(*got) != 1 {
		t.Fatalf("patches = %d", len(*got))
	}
	if s := string((*got)[0].GetPatch()); s != `{"data":{"user":"YWRtaW4="}}` {
		t.Errorf("patch = %s, want only the changed value", s)
	}
	if d := decodeObject(t, rec.Body.Bytes())["data"].(map[string]any); d["password"] != "REDACTED" {
		t.Errorf("response data = %v, want values hidden", d)
	}
	if data := secretData(t, h, "db"); data["password"] != "aHVudGVyMg==" || data["user"] != "YWRtaW4=" {
		t.Errorf("data = %v", data)
	}

	// The values editor reads the values; someone changing another key in
	// between doesn't collide with its change, the same key does.
	other := secretWith(t, h, "password", "c2VjcmV0") // secret
	shownBase := runtime.DeepCopyJSON(other)
	shownEdited := runtime.DeepCopyJSON(other)
	shownEdited["data"].(map[string]any)["user"] = "cm9vdA==" // root
	secretWith(t, h, "password", "bmV3")                      // new
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml", editBody(t, shownBase, shownEdited, nil))
	requireStatus(t, rec, http.StatusOK)
	secretWith(t, h, "user", "b3RoZXI=")                      // other
	shownEdited["data"].(map[string]any)["user"] = "YWdhaW4=" // again
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml", editBody(t, shownBase, shownEdited, nil))
	requireStatus(t, rec, http.StatusConflict)
	if strings.Contains(rec.Body.String(), "b3RoZXI=") || !strings.Contains(rec.Body.String(), "data.user") {
		t.Errorf("conflict body = %s, want data.user named and no values", rec.Body.String())
	}

	// A new key with the placeholder as its value has no value to keep.
	edited = runtime.DeepCopyJSON(base)
	edited["data"].(map[string]any)["token"] = "REDACTED"
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml", editBody(t, base, edited, nil))
	requireStatus(t, rec, http.StatusUnprocessableEntity)
	if !strings.Contains(rec.Body.String(), "token") {
		t.Errorf("body = %s, want the key named", rec.Body.String())
	}
}

// secretWith sets one value of the Secret db, as someone else would, and
// returns the Secret as it is then.
func secretWith(t *testing.T, h *Handler, key, value string) map[string]any {
	t.Helper()
	client := h.kubeManager.DynamicClient().Resource(schema.GroupVersionResource{Version: "v1", Resource: "secrets"}).Namespace("default")
	cur, err := client.Get(context.Background(), "db", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	cur.Object["data"].(map[string]any)[key] = value
	updated, err := client.Update(context.Background(), cur, metav1.UpdateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	updated.SetManagedFields(nil)
	return updated.Object
}

func TestApplyYAMLEdit_Refusals(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, editDeployment())
	rec := apiGet(t, router, "/api/v1/namespaces/shop/deployments/web?group=apps")
	base := decodeObject(t, rec.Body.Bytes())

	renamed := runtime.DeepCopyJSON(base)
	renamed["kind"] = "StatefulSet"
	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps", editBody(t, base, renamed, nil))
	requireStatus(t, rec, http.StatusUnprocessableEntity)
	if !strings.Contains(rec.Body.String(), ErrCodeEditIdentity) || !strings.Contains(rec.Body.String(), "kind") {
		t.Errorf("body = %s, want the kind change named", rec.Body.String())
	}

	// A value of the wrong type is named as the API server names it for a
	// whole object, not as "unrecognized type: int32" for a patch.
	wrong := runtime.DeepCopyJSON(base)
	wrong["spec"].(map[string]any)["replicas"] = "three"
	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps&dryRun=true", editBody(t, base, wrong, nil))
	requireStatus(t, rec, http.StatusBadRequest)
	var typed ErrorResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &typed)
	if !strings.Contains(typed.Detail, "cannot unmarshal string into Go struct field") || !strings.Contains(typed.Detail, "spec.replicas of type int32") {
		t.Errorf("detail = %q, want the field and its type named", typed.Detail)
	}

	body := mustJSON(t, map[string]any{"base": toYAML(t, base), "yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: [3\n"})
	rec = apiPut(t, router, "/api/v1/namespaces/shop/deployments/web/yaml?group=apps", body)
	requireStatus(t, rec, http.StatusUnprocessableEntity)
	var e ErrorResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &e)
	if e.Error != ErrCodeInvalidYAML || !strings.Contains(e.Detail, "line") {
		t.Errorf("error = %+v, want invalid_yaml naming the line", e)
	}
}
