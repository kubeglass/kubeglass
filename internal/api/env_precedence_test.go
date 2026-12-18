// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func envFromConfigMap(name string) corev1.EnvFromSource {
	return corev1.EnvFromSource{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: name}}}
}

func podEnv(t *testing.T, h *Handler, container string) []ResolvedEnvVar {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/env?container="+container, nil)
	h.HandlePodEnv(rec, withPathValues(req, map[string]string{"namespace": "shop", "name": "web-1"}))
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data ResolvedEnvResponse }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Data.Env
}

// The container gets an env entry over any envFrom value, and of envFrom
// sources the last one with a key (core/v1 Container.EnvFrom); the list
// showed every value as if each applied, in an order that changed.
func TestHandlePodEnv_Precedence(t *testing.T) {
	t.Parallel()
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1"},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Name:    "app",
			EnvFrom: []corev1.EnvFromSource{envFromConfigMap("cm-a"), envFromConfigMap("cm-b"), envFromConfigMap("gone-1"), envFromConfigMap("gone-2")},
			Env:     []corev1.EnvVar{{Name: "DUP", Value: "first"}, {Name: "DUP", Value: "inline"}},
		}}},
	}
	cmA := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "cm-a"}, Data: map[string]string{"DUP": "from-a", "ONLY": "from-a"}}
	cmB := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "cm-b"}, Data: map[string]string{"ONLY": "from-b"}}
	h := testAPIHandler(t, pod, cmA, cmB)

	type row struct {
		Name, Value, Detail, By string
		Overridden              bool
	}
	want := []row{
		{"(error)", "failed to resolve configmap: gone-1", "configmap/gone-1", "", false},
		{"(error)", "failed to resolve configmap: gone-2", "configmap/gone-2", "", false},
		{"DUP", "inline", "inline", "", false},
		{"DUP", "from-a", "configmap/cm-a:DUP", "inline", true},
		{"DUP", "first", "inline", "inline", true},
		{"ONLY", "from-b", "configmap/cm-b:ONLY", "", false},
		{"ONLY", "from-a", "configmap/cm-a:ONLY", "configmap/cm-b:ONLY", true},
	}
	// Map order and an unstable sort changed the order between loads.
	for range 20 {
		var got []row
		for _, e := range podEnv(t, h, "app") {
			got = append(got, row{e.Name, e.Value, e.SourceDetail, e.OverriddenBy, e.Overridden})
		}
		if len(got) != len(want) {
			t.Fatalf("rows:\n%v\nwant:\n%v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("row %d = %+v, want %+v\nall: %v", i, got[i], want[i], got)
			}
		}
	}
}

// The kubelet skips an optional configMapKeyRef or secretKeyRef whose
// ConfigMap, Secret or key isn't there, so an envFrom value of that name
// stays: the entry was shown as the value the container gets ("" or a
// lookup error) and the envFrom value as overridden.
func TestHandlePodEnv_OptionalRefThatFindsNothing(t *testing.T) {
	t.Parallel()
	optional := true
	cmRef := func(name, key string) *corev1.EnvVarSource {
		return &corev1.EnvVarSource{ConfigMapKeyRef: &corev1.ConfigMapKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: name}, Key: key, Optional: &optional}}
	}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1"},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Name: "app",
			EnvFrom: []corev1.EnvFromSource{
				envFromConfigMap("cm-a"),
				{SecretRef: &corev1.SecretEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: "sec-a"}}},
			},
			Env: []corev1.EnvVar{
				{Name: "DUP", ValueFrom: cmRef("cm-gone", "DUP")},
				{Name: "ONLY", ValueFrom: cmRef("cm-a", "NOPE")},
				{Name: "TOKEN", ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: "sec-gone"}, Key: "TOKEN", Optional: &optional}}},
			},
		}}},
	}
	cmA := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "cm-a"}, Data: map[string]string{"DUP": "from-a", "ONLY": "x"}}
	secA := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "sec-a"}, Data: map[string][]byte{"TOKEN": []byte("t")}}
	h := testAPIHandler(t, pod, cmA, secA)

	type row struct {
		Name, Detail      string
		Overridden, Unset bool
	}
	var got []row
	for _, e := range podEnv(t, h, "app") {
		got = append(got, row{e.Name, e.SourceDetail, e.Overridden, e.Unset})
	}
	want := []row{
		{"DUP", "configmap/cm-a:DUP", false, false},
		{"DUP", "configmap/cm-gone:DUP", false, true},
		{"ONLY", "configmap/cm-a:ONLY", false, false},
		{"ONLY", "configmap/cm-a:NOPE", false, true},
		{"TOKEN", "secret/sec-a:TOKEN", false, false},
		{"TOKEN", "secret/sec-gone:TOKEN", false, true},
	}
	if len(got) != len(want) {
		t.Fatalf("rows:\n%v\nwant:\n%v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("row %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}
