// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// A Secret read with its values is marked no-store, so neither the ETag
// middleware nor the browser keeps it; the redacted one may be cached.
func TestGetSecret_ValuesAreNotCached(t *testing.T) {
	t.Parallel()
	secret := &corev1.Secret{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"},
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "shop"},
		Data:       map[string][]byte{"password": []byte("hunter2")},
	}
	_, r := testAPIRouter(t, secret)
	rec := apiGet(t, r, "/api/v1/namespaces/shop/secrets/db?showValues=true")
	requireStatus(t, rec, http.StatusOK)
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q with showValues, want no-store", got)
	}
	rec = apiGet(t, r, "/api/v1/namespaces/shop/secrets/db")
	requireStatus(t, rec, http.StatusOK)
	if got := rec.Header().Get("Cache-Control"); got == "no-store" {
		t.Error("the redacted Secret is no-store too")
	}
}
