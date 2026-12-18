// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

func decodeObject(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var resp struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode: %v; body = %s", err, body)
	}
	return resp.Data
}

// The detail endpoint returns an object that can be edited and applied back:
// apiVersion and kind are set, and managedFields are left out.
func TestGetAnyResource_ReturnsEditableObject(t *testing.T) {
	t.Parallel()
	dep := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{
		Name: "web", Namespace: "default",
		ManagedFields: []metav1.ManagedFieldsEntry{{Manager: "kubectl"}},
	}}
	hpa := &autoscalingv2.HorizontalPodAutoscaler{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"}}
	role := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "viewer"}}
	_, router := testAPIRouter(t, dep, hpa, role)

	for path, kind := range map[string]string{
		"/api/v1/namespaces/default/deployments/web":              "Deployment",
		"/api/v1/namespaces/default/horizontalpodautoscalers/web": "HorizontalPodAutoscaler", // used to be "unsupported"
		"/api/v1/cluster/clusterroles/viewer":                     "ClusterRole",
	} {
		rec := apiGet(t, router, path)
		requireStatus(t, rec, http.StatusOK)
		obj := decodeObject(t, rec.Body.Bytes())
		if obj["kind"] != kind || obj["apiVersion"] == nil {
			t.Errorf("%s: kind=%v apiVersion=%v, want %s with an apiVersion", path, obj["kind"], obj["apiVersion"], kind)
		}
		if mf := obj["metadata"].(map[string]any)["managedFields"]; mf != nil {
			t.Errorf("%s: managedFields = %v, want none", path, mf)
		}
	}
	requireStatus(t, apiGet(t, router, "/api/v1/cluster/deployments/web"), http.StatusBadRequest) // namespaced
}

func secretData(t *testing.T, h *Handler, name string) map[string]any {
	t.Helper()
	got, err := h.kubeManager.DynamicClient().Resource(schema.GroupVersionResource{Version: "v1", Resource: "secrets"}).
		Namespace("default").Get(context.Background(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return got.Object["data"].(map[string]any)
}

// Secrets are shown with every value as "REDACTED". Saving the manifest after
// changing a label used to replace each value with the bytes "REDACTED"
// decodes to; the live values must be kept.
func TestApplyYAML_SecretKeepsRedactedValues(t *testing.T) {
	t.Parallel()
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"},
		Data:       map[string][]byte{"password": []byte("hunter2"), "user": []byte("app")},
	}
	h, router := testAPIRouter(t, secret)

	rec := apiGet(t, router, "/api/v1/namespaces/default/secrets/db")
	requireStatus(t, rec, http.StatusOK)
	shown := decodeObject(t, rec.Body.Bytes())
	if d := shown["data"].(map[string]any); d["password"] != "REDACTED" || d["user"] != "REDACTED" {
		t.Fatalf("data shown = %v, want every value REDACTED", d)
	}

	// Edit a label and one value; save what the editor shows.
	shown["metadata"].(map[string]any)["labels"] = map[string]any{"team": "data"}
	shown["data"].(map[string]any)["user"] = "YWRtaW4=" // admin
	body, _ := json.Marshal(map[string]string{"yaml": mustJSON(t, shown)})
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml", string(body))
	requireStatus(t, rec, http.StatusOK)
	// The saved object comes back to the editor; its values stay hidden too.
	if d := decodeObject(t, rec.Body.Bytes())["data"].(map[string]any); d["password"] != "REDACTED" {
		t.Errorf("save response data = %v, want values REDACTED", d)
	}
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml?dryRun=true", string(body))
	requireStatus(t, rec, http.StatusOK)
	if d := decodeObject(t, rec.Body.Bytes())["data"].(map[string]any); d["password"] != "REDACTED" {
		t.Errorf("dry-run response data = %v, want values REDACTED", d)
	}

	data := secretData(t, h, "db")
	// The fake dynamic client stores []byte values as base64 strings.
	if data["password"] != "aHVudGVyMg==" {
		t.Errorf("password = %v, want the original value kept (aHVudGVyMg==)", data["password"])
	}
	if data["user"] != "YWRtaW4=" {
		t.Errorf("user = %v, want the edited value YWRtaW4=", data["user"])
	}

	// A new key can't be "REDACTED": there's nothing to restore.
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml",
		`{"yaml":"apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\ndata:\n  password: REDACTED\n  token: REDACTED\n"}`)
	requireStatus(t, rec, http.StatusUnprocessableEntity)
	if data := secretData(t, h, "db"); data["token"] != nil {
		t.Errorf("token = %v after a rejected save, want no change", data["token"])
	}
}

// kubectl apply keeps a copy of the applied Secret, values included, in an
// annotation. It is shown redacted, and saving it back unchanged keeps the
// live copy so kubectl's next three-way diff stays right.
func TestSecretLastAppliedIsRedactedAndKept(t *testing.T) {
	t.Parallel()
	const applied = `{"apiVersion":"v1","kind":"Secret","metadata":{"name":"db","namespace":"default"},"stringData":{"password":"hunter2"}}`
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name: "db", Namespace: "default",
			Annotations: map[string]string{"kubectl.kubernetes.io/last-applied-configuration": applied},
		},
		Data: map[string][]byte{"password": []byte("hunter2")},
	}
	h, router := testAPIRouter(t, secret)

	for _, path := range []string{"/api/v1/namespaces/default/secrets/db", "/api/v1/objects/_core/v1/secrets?namespace=default"} {
		rec := apiGet(t, router, path)
		requireStatus(t, rec, http.StatusOK)
		if body := rec.Body.String(); strings.Contains(body, "hunter2") {
			t.Errorf("GET %s shows the value through the last-applied annotation: %s", path, body)
		}
	}

	rec := apiGet(t, router, "/api/v1/namespaces/default/secrets/db")
	shown := decodeObject(t, rec.Body.Bytes())
	shown["metadata"].(map[string]any)["labels"] = map[string]any{"team": "data"}
	body, _ := json.Marshal(map[string]string{"yaml": mustJSON(t, shown)})
	rec = apiPut(t, router, "/api/v1/namespaces/default/secrets/db/yaml", string(body))
	requireStatus(t, rec, http.StatusOK)
	if strings.Contains(rec.Body.String(), "hunter2") {
		t.Errorf("save response shows the value: %s", rec.Body.String())
	}

	got, err := h.kubeManager.DynamicClient().Resource(schema.GroupVersionResource{Version: "v1", Resource: "secrets"}).
		Namespace("default").Get(context.Background(), "db", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if a := got.GetAnnotations()["kubectl.kubernetes.io/last-applied-configuration"]; a != applied {
		t.Errorf("saved last-applied = %s, want the live copy kept", a)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
