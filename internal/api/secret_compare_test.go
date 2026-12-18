// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Drift scans compare Secrets across clusters by a hash of each value; the
// values themselves never reach the answer.
func TestDriftListHashesSecretValues(t *testing.T) {
	t.Parallel()
	secret := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Secret",
		"metadata": map[string]any{"name": "db", "namespace": "shop"},
		"data":     map[string]any{"password": "aHVudGVyMg=="},
	}}
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{gvr: "SecretList"}, secret)
	h := &Handler{logger: zerolog.Nop()}

	for _, namespaces := range [][]string{nil, {"shop"}} {
		items, _, err := h.listResourcesForDrift(context.Background(), &k8s.Clients{Dynamic: dyn}, gvr, namespaces)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != 1 {
			t.Fatalf("namespaces %v: %d items, want 1", namespaces, len(items))
		}
		v, _ := items[0].Object["data"].(map[string]any)["password"].(string)
		if !strings.HasPrefix(v, "sha256:") {
			t.Errorf("namespaces %v: password = %q, want a hash", namespaces, v)
		}
	}
}
