// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"strings"
	"testing"
)

func TestMergeKeepsTheFileAndItsComments(t *testing.T) {
	content := []byte(`# Our team's extensions.
actions:
  # Dashboards
  - name: Grafana
    kinds: [Deployment]
    url: https://grafana.example.com/d/abc?var-app={name}
aliases:
  cert: certificates.cert-manager.io # cert-manager
`)
	add := File{
		Actions: []Action{{Name: "Pod logs", Kinds: Strings{"pods"}, Command: "kubectl logs -f {name}", Key: "Ctrl-L"}},
		Hotkeys: map[string]Hotkey{"Shift-1": {Command: ":dp", Description: "View deployments"}, "Shift-0": {Command: ":pods"}},
		Aliases: map[string]string{"pp": "pods"},
	}
	out, err := Merge(content, add)
	if err != nil {
		t.Fatal(err)
	}
	text := string(out)
	for _, want := range []string{"# Our team's extensions.", "# Dashboards", "# cert-manager", "kinds: [Deployment]", "- name: Pod logs", "kinds: [pods]", `Shift-0: ":pods"`, "Shift-1:", `command: ":dp"`, "pp: pods"} {
		if !strings.Contains(text, want) {
			t.Errorf("merged file lacks %q:\n%s", want, text)
		}
	}
	if strings.Index(text, "name: Grafana") > strings.Index(text, "name: Pod logs") {
		t.Errorf("the new action should come after the old:\n%s", text)
	}
	f, problems := Parse(out)
	if len(problems) > 0 || len(f.Actions) != 2 || len(f.Hotkeys) != 2 || len(f.Aliases) != 2 {
		t.Errorf("parsed back: %+v %+v\n%s", f, problems, text)
	}
}

func TestMergeIntoNothing(t *testing.T) {
	for _, content := range []string{"", "actions:\n"} {
		out, err := Merge([]byte(content), File{Aliases: map[string]string{"pp": "pods"}, Actions: []Action{{Name: "x", Kinds: Strings{"*"}, Command: "echo {name}"}}})
		if err != nil {
			t.Fatal(err)
		}
		f, problems := Parse(out)
		if len(problems) > 0 || f.Aliases["pp"] != "pods" || len(f.Actions) != 1 || f.Actions[0].Kinds[0] != "*" {
			t.Errorf("from %q: %+v %+v\n%s", content, f, problems, out)
		}
	}
	if _, err := Merge([]byte("- a\n- b\n"), File{}); err == nil {
		t.Error("a list isn't an extensions file")
	}
}
