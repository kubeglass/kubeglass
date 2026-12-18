// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package helm_test

import (
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/config"
)

// config.basePath sets KubeGlass's base path, routes it at the Ingress,
// and goes into the redirect URI the chart works out; the probes stay at
// the root of the pod.
func TestChart_BasePath(t *testing.T) {
	v := oidcValues()
	v["config"].(map[string]any)["basePath"] = "/kubeglass/"
	out := mustRender(t, v)

	cm := file(out, "configmap.yaml")
	for _, want := range []string{
		`KUBEGLASS_BASE_PATH: "/kubeglass"`,
		`KUBEGLASS_OIDC_REDIRECT_URL: "https://kubeglass.example.com/kubeglass/auth/callback"`,
	} {
		if !strings.Contains(cm, want) {
			t.Errorf("ConfigMap lacks %s:\n%s", want, cm)
		}
	}
	if ing := file(out, "ingress.yaml"); !strings.Contains(ing, "- path: /kubeglass\n") {
		t.Errorf("the Ingress doesn't route /kubeglass:\n%s", ing)
	}
	dep := file(out, "deployment.yaml")
	for _, want := range []string{"path: /healthz", "path: /readyz"} {
		if !strings.Contains(dep, want) {
			t.Errorf("the probes moved: no %s in\n%s", want, dep)
		}
	}
	notes := file(out, "NOTES.txt")
	for _, want := range []string{
		"https://kubeglass.example.com/kubeglass/\n",
		"https://kubeglass.example.com/kubeglass/auth/callback",
		"https://kubeglass.example.com/kubeglass/sign-in",
		`"http://localhost:8090/kubeglass"`,
	} {
		if !strings.Contains(notes, want) {
			t.Errorf("NOTES lack %s:\n%s", want, notes)
		}
	}
}

// A path of its own at the Ingress stays as it is.
func TestChart_BasePathKeepsOtherIngressPaths(t *testing.T) {
	out := mustRender(t, map[string]any{
		"config": map[string]any{"authMode": "local", "basePath": "/kubeglass"},
		"ingress": map[string]any{
			"enabled": true,
			"hosts":   []any{map[string]any{"host": "tools.example.com", "paths": []any{map[string]any{"path": "/kubeglass/", "pathType": "Prefix"}}}},
		},
	})
	if ing := file(out, "ingress.yaml"); !strings.Contains(ing, "- path: /kubeglass/\n") {
		t.Errorf("the Ingress path changed:\n%s", ing)
	}
}

func TestChart_NoBasePathByDefault(t *testing.T) {
	out := mustRender(t, map[string]any{"config": map[string]any{"authMode": "local"}, "ingress": map[string]any{"enabled": true}})
	if cm := file(out, "configmap.yaml"); strings.Contains(cm, "KUBEGLASS_BASE_PATH") {
		t.Errorf("the default ConfigMap sets a base path:\n%s", cm)
	}
	if ing := file(out, "ingress.yaml"); !strings.Contains(ing, "- path: /\n") {
		t.Errorf("the default Ingress doesn't route /:\n%s", ing)
	}
}

func TestChart_BasePathSchema(t *testing.T) {
	for _, bad := range []string{"kubeglass", "/kube glass", "//kubeglass", "/kubeglass?x=1", "https://tools.example.com/kubeglass", "/..", "/a/./b"} {
		if _, err := render(t, map[string]any{"config": map[string]any{"authMode": "local", "basePath": bad}}); err == nil {
			t.Errorf("the schema accepted basePath %q", bad)
		}
	}
	for _, good := range []string{"", "/", "/kubeglass", "/kubeglass/", "/tools/kubeglass"} {
		if _, err := render(t, map[string]any{"config": map[string]any{"authMode": "local", "basePath": good}}); err != nil {
			t.Errorf("the schema refused basePath %q: %v", good, err)
		}
	}
}

// The schema took "/.." and "/a/./b", which the server refuses at start, so
// helm install left a pod in a crash loop. Each case goes through Helm's
// own schema validation, as helm install does, and through the server's
// check: they agree.
func TestChart_BasePathSchemaAgreesWithTheServer(t *testing.T) {
	cases := []string{
		"", "/", "/kubeglass", "/kubeglass/", "/tools/kubeglass", "/a/b/", "/v1.2", "/.well-known", "/a.", "/.a.", "/...", "/..../x", "/-", "/~", "/_",
		"/.", "/..", "/./", "/../", "/a/./b", "/a/../b", "/kubeglass/..", "/../kubeglass",
		"//", "/kubeglass//", "/a//b", "kubeglass", "/a b", "/a%20", "/ü", "/kubeglass?x=1", "/kubeglass#x",
	}
	for _, path := range cases {
		_, serverErr := config.NormalizeBasePath(path)
		_, chartErr := render(t, map[string]any{"config": map[string]any{"authMode": "local", "basePath": path}})
		if (serverErr == nil) != (chartErr == nil) {
			t.Errorf("basePath %q: the server says %v, the chart's schema %v", path, serverErr, chartErr)
		}
		if chartErr != nil && !strings.Contains(chartErr.Error(), "basePath") {
			t.Errorf("basePath %q: the chart failed for another reason: %v", path, chartErr)
		}
	}
}
