// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func obj(m map[string]any) *unstructured.Unstructured { return &unstructured.Unstructured{Object: m} }

func deployment(image string, replicas int64, annotations, status map[string]any) *unstructured.Unstructured {
	return obj(map[string]any{
		"apiVersion": "apps/v1",
		"kind":       "Deployment",
		"metadata": map[string]any{
			"name": "api", "namespace": "shop", "resourceVersion": "42",
			"labels":      map[string]any{"app.kubernetes.io/name": "api"},
			"annotations": annotations,
		},
		"spec": map[string]any{
			"replicas": replicas,
			"template": map[string]any{"spec": map[string]any{"containers": []any{
				map[string]any{"name": "app", "image": image},
				map[string]any{"name": "proxy", "image": "envoy:1.30"},
			}}},
		},
		"status": status,
	})
}

func TestDiffNamesContainersAndSkipsBookkeeping(t *testing.T) {
	before := deployment("shop:1.0", 2, map[string]any{"deployment.kubernetes.io/revision": "3"}, map[string]any{"readyReplicas": int64(2)})
	after := deployment("shop:1.1", 3, map[string]any{"deployment.kubernetes.io/revision": "4", "kubernetes.io/change-cause": "release 1.1"}, map[string]any{"readyReplicas": int64(1)})
	after.SetResourceVersion("43")

	got, truncated := Diff(before, after, false)
	want := []FieldChange{
		{Path: "metadata.annotations[kubernetes.io/change-cause]", New: "release 1.1"},
		{Path: "spec.replicas", Old: "2", New: "3"},
		{Path: "spec.template.spec.containers[app].image", Old: "shop:1.0", New: "shop:1.1"},
	}
	if truncated || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v (truncated %v), want %+v", got, truncated, want)
	}
}

func TestDiffStatusOnlyIsNoChange(t *testing.T) {
	before := deployment("shop:1.0", 2, nil, map[string]any{"readyReplicas": int64(2)})
	after := deployment("shop:1.0", 2, map[string]any{"deployment.kubernetes.io/revision": "4"}, map[string]any{"readyReplicas": int64(0)})
	if got, _ := Diff(before, after, false); len(got) != 0 {
		t.Fatalf("status and bookkeeping changed nothing, got %+v", got)
	}
}

func TestDiffNeverKeepsSecretValues(t *testing.T) {
	secret := func(data map[string]any) *unstructured.Unstructured {
		return obj(map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": map[string]any{"name": "db"}, "type": "Opaque", "data": data})
	}
	got, _ := Diff(secret(map[string]any{"password": "b2xk", "tls.key": "a2V5"}), secret(map[string]any{"password": "bmV3", "user": "YWRtaW4="}), true)
	want := []FieldChange{{Path: "data.password"}, {Path: "data.user"}, {Path: "data[tls.key]"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestDiffCreatedAndClipped(t *testing.T) {
	cm := obj(map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "cfg"}, "data": map[string]any{"app.conf": strings.Repeat("x", 1000)}})
	got, _ := Diff(nil, cm, false)
	if len(got) != 1 || got[0].Path != "data[app.conf]" || got[0].Old != "" || len(got[0].New) > maxValue+len("…") {
		t.Fatalf("got %+v", got)
	}
}

func TestDiffTruncates(t *testing.T) {
	data := map[string]any{}
	for i := range maxFields + 10 {
		data[strings.Repeat("k", i+1)] = "v"
	}
	cm := obj(map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "cfg"}, "data": data})
	got, truncated := Diff(nil, cm, false)
	if len(got) != maxFields || !truncated {
		t.Fatalf("got %d fields, truncated %v", len(got), truncated)
	}
}

// Adding a list item that has a name is one change, its value, not one
// for its name as well ("LOG_LEVEL in nginx: (none) → LOG_LEVEL").
func TestDiffAddsANamedItemOnce(t *testing.T) {
	t.Parallel()
	pod := func(env, pullSecrets []any) *unstructured.Unstructured {
		u := deployment("shop:1.0", 2, nil, nil)
		containers, _, _ := unstructured.NestedSlice(u.Object, "spec", "template", "spec", "containers")
		app := containers[0].(map[string]any)
		if env != nil {
			app["env"] = env
		}
		_ = unstructured.SetNestedSlice(u.Object, containers, "spec", "template", "spec", "containers")
		if pullSecrets != nil {
			_ = unstructured.SetNestedSlice(u.Object, pullSecrets, "spec", "template", "spec", "imagePullSecrets")
		}
		return u
	}
	env := func(kv ...string) []any {
		var out []any
		for i := 0; i < len(kv); i += 2 {
			item := map[string]any{"name": kv[i]}
			if kv[i+1] != "" {
				item["value"] = kv[i+1]
			}
			out = append(out, item)
		}
		return out
	}
	for _, tc := range []struct {
		name          string
		before, after *unstructured.Unstructured
		want          string
	}{
		{
			"an env var", pod(env("A", "1"), nil), pod(env("A", "1", "LOG_LEVEL", "info"), nil),
			"spec.template.spec.containers[app].env[LOG_LEVEL].value: \"\" → \"info\"",
		},
		{
			"an env var removed", pod(env("A", "1", "LOG_LEVEL", "info"), nil), pod(env("A", "1"), nil),
			"spec.template.spec.containers[app].env[LOG_LEVEL].value: \"info\" → \"\"",
		},
		{
			"an item with only a name", pod(nil, nil), pod(nil, []any{map[string]any{"name": "regcred"}}),
			"spec.template.spec.imagePullSecrets[regcred]: \"\" → \"regcred\"",
		},
		{
			"a name-only item given a value", pod(env("FOO", ""), nil), pod(env("FOO", "bar"), nil),
			"spec.template.spec.containers[app].env[FOO].value: \"\" → \"bar\"",
		},
	} {
		fields, _ := Diff(tc.before, tc.after, false)
		var got []string
		for _, f := range fields {
			got = append(got, fmt.Sprintf("%s: %q → %q", f.Path, f.Old, f.New))
		}
		if strings.Join(got, "; ") != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}

// An empty map or list given fields, or left empty, is one change, the
// fields', not a removal of the map besides ("resources of nginx removed;
// Memory limit of nginx set to 64Mi" for kubectl set resources).
func TestDiffEmptyMapOrListGivenFields(t *testing.T) {
	t.Parallel()
	with := func(edit func(app, pod map[string]any)) *unstructured.Unstructured {
		u := deployment("shop:1.0", 2, nil, nil)
		containers, _, _ := unstructured.NestedSlice(u.Object, "spec", "template", "spec", "containers")
		pod, _, _ := unstructured.NestedMap(u.Object, "spec", "template", "spec")
		edit(containers[0].(map[string]any), pod)
		pod["containers"] = containers
		_ = unstructured.SetNestedMap(u.Object, pod, "spec", "template", "spec")
		return u
	}
	set := func(key string, v any) func(app, pod map[string]any) {
		return func(app, _ map[string]any) { app[key] = v }
	}
	limits := map[string]any{"limits": map[string]any{"memory": "64Mi"}}
	for _, tc := range []struct {
		name          string
		before, after *unstructured.Unstructured
		want          string
	}{
		{
			"limits set", with(set("resources", map[string]any{})), with(set("resources", limits)),
			"spec.template.spec.containers[app].resources.limits.memory: \"\" → \"64Mi\"",
		},
		{
			"limits removed", with(set("resources", limits)), with(set("resources", map[string]any{})),
			"spec.template.spec.containers[app].resources.limits.memory: \"64Mi\" → \"\"",
		},
		{
			"an empty map within", with(set("resources", map[string]any{"limits": map[string]any{}})), with(set("resources", limits)),
			"spec.template.spec.containers[app].resources.limits.memory: \"\" → \"64Mi\"",
		},
		{
			"the pod's security context", with(func(_, pod map[string]any) { pod["securityContext"] = map[string]any{} }),
			with(func(_, pod map[string]any) { pod["securityContext"] = map[string]any{"runAsNonRoot": true} }),
			"spec.template.spec.securityContext.runAsNonRoot: \"\" → \"true\"",
		},
		{
			"an empty list given items", with(set("args", []any{})), with(set("args", []any{"--verbose"})),
			"spec.template.spec.containers[app].args[0]: \"\" → \"--verbose\"",
		},
		{
			// With nothing under it on the other side, the empty map going is the change.
			"an empty map removed", with(set("resources", map[string]any{})), with(set("resources", nil)),
			"spec.template.spec.containers[app].resources: \"{}\" → \"null\"",
		},
	} {
		fields, _ := Diff(tc.before, tc.after, false)
		var got []string
		for _, f := range fields {
			got = append(got, fmt.Sprintf("%s: %q → %q", f.Path, f.Old, f.New))
		}
		if strings.Join(got, "; ") != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}
