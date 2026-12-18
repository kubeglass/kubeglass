// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// A preview is a dry run whatever the model sends: dryRun=false,
// force=true and keys the tool doesn't take never reach KubeGlass, and no
// argument gets into the query, where the apply route reads dryRun and
// force.
func TestPreviews_AreDryRunsWhateverTheArguments(t *testing.T) {
	cs, seen := connect(t, http.StatusOK, `{"data":{"dryRun":true,"results":[],"failed":0}}`)
	for _, c := range []struct {
		name, tool string
		args       map[string]any
		want       string
	}{
		{
			"apply", "preview_apply",
			map[string]any{"yaml": "kind: ConfigMap", "namespace": "shop"},
			`POST /api/v1/apply?dryRun=true {"namespace":"shop","yaml":"kind: ConfigMap"}`,
		},
		{
			"apply asked to change", "preview_apply",
			map[string]any{"yaml": "kind: ConfigMap", "dryRun": false, "force": true, "fieldManager": "helm", "query": "dryRun=false"},
			`POST /api/v1/apply?dryRun=true {"yaml":"kind: ConfigMap"}`,
		},
		{
			"apply with a query in an argument", "preview_apply",
			map[string]any{"yaml": "kind: ConfigMap", "namespace": "shop?dryRun=false&force=true"},
			// json.Marshal writes & as \u0026.
			`POST /api/v1/apply?dryRun=true {"namespace":"shop?dryRun=false\u0026force=true","yaml":"kind: ConfigMap"}`,
		},
		{
			"helm upgrade", "preview_helm_upgrade",
			map[string]any{
				"namespace": "shop", "name": "web", "chartName": "nginx", "repoURL": "https://charts.example.com",
				"version": "1.2.3", "values": "replicaCount: 2\n", "reuseValues": true, "resetThenReuseValues": false,
			},
			`PUT /api/v1/helm/releases/shop/web {"chartName":"nginx","dryRun":true,"repoURL":"https://charts.example.com","resetThenReuseValues":false,"reuseValues":true,"values":"replicaCount: 2\n","version":"1.2.3"}`,
		},
		{
			"helm upgrade asked to change", "preview_helm_upgrade",
			map[string]any{
				"namespace": "shop", "name": "web?dryRun=false", "chartName": "nginx", "repoURL": "https://charts.example.com",
				"dryRun": false, "force": true, "forceConflicts": true, "wait": true, "timeout": 600, "operationId": "op-1", "resetValues": true,
			},
			`PUT /api/v1/helm/releases/shop/web%3FdryRun=false {"chartName":"nginx","dryRun":true,"repoURL":"https://charts.example.com"}`,
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			before := len(seen())
			if text, isErr := call(t, cs, c.tool, c.args); isErr {
				t.Fatalf("tool error: %s", text)
			}
			got := seen()
			if len(got) != before+1 {
				t.Fatalf("%d requests, want 1", len(got)-before)
			}
			r := got[before]
			if sent := r.method + " " + r.uri + " " + strings.TrimSpace(r.body); sent != c.want {
				t.Errorf("sent  %s\nwant %s", sent, c.want)
			}
		})
	}
}

// The previews say they change nothing, and what they answer, and are
// marked read-only like every tool.
func TestPreviews_SayTheyChangeNothing(t *testing.T) {
	for _, name := range []string{"preview_apply", "preview_helm_upgrade"} {
		var found *tool
		for i := range tools {
			if tools[i].name == name {
				found = &tools[i]
			}
		}
		if found == nil {
			t.Fatalf("no tool %s", name)
		}
		for _, words := range []string{"without changing anything", "REDACTED", "conflict"} {
			if !strings.Contains(found.description, words) {
				t.Errorf("%s's description doesn't say %q", name, words)
			}
		}
		if a := found.sdkTool().Annotations; a == nil || !a.ReadOnlyHint {
			t.Errorf("%s is not marked read-only", name)
		}
	}
}

// A dry run in which every object would fail answers 422 with each
// object's result. The model gets those results, which say why, not only
// the first object's message.
func TestPreviewApply_EveryObjectFailing(t *testing.T) {
	cs, _ := connect(t, http.StatusUnprocessableEntity, `{"error":"apply_failed","message":"admission webhook \"policy\" denied the request",`+
		`"data":{"dryRun":true,"results":[{"document":0,"line":1,"kind":"Deployment","name":"web","action":"error","message":"admission webhook \"policy\" denied the request"},`+
		`{"document":1,"line":9,"kind":"Service","name":"web","action":"error","message":"spec.type: Unsupported value: \"Cluster\""}],"failed":2}}`)
	text, isErr := call(t, cs, "preview_apply", map[string]any{"yaml": "kind: Deployment"})
	if isErr {
		t.Fatalf("got an error, want the results: %s", text)
	}
	var answer struct {
		DryRun  bool `json:"dryRun"`
		Failed  int  `json:"failed"`
		Results []struct {
			Kind, Message string
		} `json:"results"`
	}
	if err := json.Unmarshal([]byte(text), &answer); err != nil {
		t.Fatalf("%v: %s", err, text)
	}
	if !answer.DryRun || answer.Failed != 2 || len(answer.Results) != 2 || !strings.Contains(answer.Results[1].Message, "Unsupported value") {
		t.Errorf("answer = %+v", answer)
	}

	// Other refusals are errors, with KubeGlass's message.
	cs, _ = connect(t, http.StatusBadRequest, `{"error":"empty_yaml","message":"YAML content must not be empty"}`)
	if text, isErr := call(t, cs, "preview_apply", map[string]any{"yaml": " "}); !isErr || !strings.Contains(text, "must not be empty") {
		t.Errorf("got %q (error=%v), want the API's 400", text, isErr)
	}
	// And so is a 422 of a tool that doesn't take one as an answer.
	cs, _ = connect(t, http.StatusUnprocessableEntity, `{"error":"apply_failed","message":"nope","data":{"failed":1}}`)
	if text, isErr := call(t, cs, "list_namespaces", nil); !isErr || !strings.Contains(text, "422") {
		t.Errorf("list_namespaces got %q (error=%v), want the 422 as an error", text, isErr)
	}
}

// A Helm upgrade's preview hides the values of the Secrets the chart
// would make, in its manifest and in its hooks'.
func TestPreviewHelmUpgrade_HidesSecretValues(t *testing.T) {
	secret := func(value string) string {
		return "---\n# Source: db/templates/secret.yaml\napiVersion: v1\nkind: Secret\nmetadata:\n  name: db\nstringData:\n  password: " + value + "\n"
	}
	body, _ := json.Marshal(map[string]any{"data": map[string]any{
		"status": "upgraded", "name": "db", "namespace": "shop",
		"manifest": secret("MANIFESTLEAK"),
		"hooks":    []map[string]any{{"path": "db/templates/pre-upgrade.yaml", "events": []string{"pre-upgrade"}, "manifest": secret("HOOKLEAK")}},
		"check":    map[string]any{"checked": 1, "problems": []any{}},
	}})
	cs, seen := connect(t, http.StatusOK, string(body))
	text, isErr := call(t, cs, "preview_helm_upgrade", map[string]any{"namespace": "shop", "name": "db", "chartName": "postgresql", "repoURL": "https://charts.example.com"})
	if isErr {
		t.Fatalf("tool error: %s", text)
	}
	if strings.Contains(text, "MANIFESTLEAK") || strings.Contains(text, "HOOKLEAK") || strings.Count(text, "password: REDACTED") != 2 {
		t.Errorf("a Secret value reached the model:\n%s", text)
	}
	if !strings.Contains(text, `"checked":1`) {
		t.Errorf("the API server's check is missing:\n%s", text)
	}
	if r := seen()[0]; r.method != http.MethodPut || !strings.Contains(r.body, `"dryRun":true`) {
		t.Errorf("sent %s %s %s", r.method, r.uri, r.body)
	}
}
