// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package helm_test

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/strvals"
	"sigs.k8s.io/yaml"
)

// The Argo CD example renders the chart with its parameters, as Argo CD
// passes them to helm template with --set. As it is, it sets none, so its
// sync fails with the chart's message saying what to set rather than
// deploying a KubeGlass anyone can use; with the parameters its comments
// give, or with local mode for a trial, it syncs.
func TestArgoCDExampleRenders(t *testing.T) {
	raw, err := os.ReadFile("../argocd/application.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := render(t, argoCDValues(t, raw)); err == nil || !strings.Contains(err.Error(), "is required when config.authMode is impersonation") {
		t.Errorf("as it is, the example must fail and say what to set: err = %v", err)
	}

	given := regexp.MustCompile(`(?m)^( *)# ((?:parameters:|  - name: |    value: ).*)$`).ReplaceAll(raw, []byte("$1$2"))
	values := argoCDValues(t, given)
	if values["config"] == nil || values["networkPolicy"] == nil {
		t.Fatalf("the example's comments give no parameters for trustedProxies and ingressFrom: %v", values)
	}
	out, err := render(t, values)
	if err != nil {
		t.Fatalf("with the parameters its comments give, the example doesn't render, so it can't sync: %v", err)
	}
	if !strings.Contains(file(out, "configmap.yaml"), `KUBEGLASS_AUTH_MODE: "impersonation"`) {
		t.Errorf("the example renders no ConfigMap in impersonation mode:\n%s", file(out, "configmap.yaml"))
	}

	if _, err := render(t, map[string]any{"config": map[string]any{"authMode": "local"}}); err != nil {
		t.Errorf("the trial the example describes, local mode, doesn't render: %v", err)
	}
}

// argoCDValues is the values an Argo CD Application in raw gives the chart.
func argoCDValues(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var app struct {
		Spec struct {
			Source struct {
				Path string `json:"path"`
				Helm struct {
					ValueFiles []string `json:"valueFiles"`
					Parameters []struct {
						Name  string `json:"name"`
						Value string `json:"value"`
					} `json:"parameters"`
				} `json:"helm"`
			} `json:"source"`
		} `json:"spec"`
	}
	if err := yaml.Unmarshal(raw, &app); err != nil {
		t.Fatal(err)
	}
	src := app.Spec.Source
	if src.Path != "deploy/helm/kubeglass" {
		t.Fatalf("the example renders %s, not this chart", src.Path)
	}
	for _, f := range src.Helm.ValueFiles {
		if f != "values.yaml" {
			t.Fatalf("the example reads %s; render it here too", f)
		}
	}
	values := map[string]any{}
	for _, p := range src.Helm.Parameters {
		if err := strvals.ParseInto(p.Name+"="+p.Value, values); err != nil {
			t.Fatalf("parameter %s: %v", p.Name, err)
		}
	}
	return values
}
